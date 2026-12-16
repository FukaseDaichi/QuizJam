import type { Answer, BuzzerState, LeaderboardEntry, LiveSettings, Participant, Phase, QuestionSet, QuestionSetMode, QuestionSettings } from "../shared/types";
import { resolveSettings } from "../shared/defaults";
import { isCorrect } from "../shared/normalize";
import { isFullyVoiced, playbackPositionMs, promptLength, readingEndsAt, readsAloud, revealedCount, type RevealTimeline } from "../shared/buzzer";
import { genreCounts, genresOf, isGenreSet, OFF_SPECIALTY_MULTIPLIER, SPECIALTY_COUNT, type GenreCount } from "../shared/genre";
import type { BuzzerView, ErrorCode, GenreSelectView, IntroSlideView, IntroView, JudgeView, MyAnswerStatus, QuestionResultView, QuestionView, Role } from "../shared/messages";

export interface EngineState {
  roomCode: string;
  phase: Phase;
  questionSet: QuestionSet | null;
  currentIndex: number;
  /** intro フェーズで映しているスライド。0 がタイトル、1..n が introSlides[n-1] */
  introIndex: number;
  carryOverScores: boolean;
  questionStartedAt: number | null;
  deadlineAt: number | null;
  participants: Record<string, Participant>;
  answers: Answer[];
  /** GM による設定の上書き。ゲームをまたいで保持する */
  settingsOverride: Partial<LiveSettings>;
  /** 早押し・問読みモードで出題中にだけ持つ（読み上げの進み具合。問読みでは queue などは空のまま）。それ以外は null */
  buzzer: BuzzerState | null;
  /** 出題した問題の位置（出題順）。ジャンル制で未出題を数えるのに使う */
  asked: number[];
  /** ジャンル選択中だけ持つ。選ぶ人の参加者 ID。それ以外は null */
  genrePick: { pickerId: string } | null;
  /** 今の問題をサーバーがランダムで決めたか */
  randomGenre: boolean;
}

export type AnswerOutcome =
  | { kind: "correct"; correctRank: number; points: number; deadlineAt: number | null; deadlineJustSet: boolean }
  | { kind: "wrong"; remainingAttempts: number | null; points: number }
  | { kind: "rejected"; code: ErrorCode };

export type NextOutcome =
  | { kind: "intro"; intro: IntroView }
  | { kind: "question"; question: QuestionView }
  | { kind: "genreSelect"; select: GenreSelectView }
  | { kind: "final"; entries: LeaderboardEntry[] };

export type PickOutcome =
  | { kind: "question"; question: QuestionView }
  | { kind: "rejected"; code: ErrorCode };

export type BuzzOutcome =
  | { kind: "accepted"; position: number }          // キュー内の順番（1 が回答中）
  | { kind: "rejected"; code: ErrorCode };

export type SpecialtyOutcome =
  | { kind: "accepted"; participant: Participant }
  | { kind: "rejected"; code: ErrorCode };

export type JudgeOutcome =
  | { kind: "correct"; participantId: string; points: number; multiplier: number; result: QuestionResultView }
  | { kind: "wrong"; participantId: string; points: number }
  | { kind: "rejected"; code: ErrorCode };   // 判定対象が回答中の人と違う（二度押しなど）

export class GameEngine {
  private constructor(private s: EngineState, private rng: () => number) {}

  static create(roomCode: string, rng: () => number = Math.random): GameEngine {
    return new GameEngine({
      roomCode,
      phase: "lobby",
      questionSet: null,
      currentIndex: 0,
      introIndex: 0,
      carryOverScores: false,
      questionStartedAt: null,
      deadlineAt: null,
      participants: {},
      answers: [],
      settingsOverride: {},
      buzzer: null,
      asked: [],
      genrePick: null,
      randomGenre: false,
    }, rng);
  }

  static fromSnapshot(state: EngineState, rng: () => number = Math.random): GameEngine {
    // 旧スナップショットには settingsOverride / introIndex / buzzer / buzzer.positionMs / asked / genrePick / randomGenre が無い
    return new GameEngine({
      ...structuredClone(state),
      settingsOverride: structuredClone(state.settingsOverride ?? {}),
      introIndex: state.introIndex ?? 0,
      buzzer: state.buzzer ? { ...structuredClone(state.buzzer), positionMs: state.buzzer.positionMs ?? 0, sittingOut: state.buzzer.sittingOut ?? [] } : null,
      asked: state.asked ?? [],
      genrePick: state.genrePick ?? null,
      randomGenre: state.randomGenre ?? false,
    }, rng);
  }

  snapshot(): EngineState {
    return structuredClone(this.s);
  }

  get phase(): Phase { return this.s.phase; }
  get deadlineAt(): number | null { return this.s.deadlineAt; }
  get roomCode(): string { return this.s.roomCode; }
  get questionSet(): QuestionSet | null { return this.s.questionSet; }
  get currentIndex(): number { return this.s.currentIndex; }
  get introIndex(): number { return this.s.introIndex; }
  get mode(): QuestionSetMode { return this.s.questionSet?.mode ?? "anagram"; }
  private get isBuzzer(): boolean { return this.mode === "buzzer"; }
  /** 問読み: 問題文を読み上げ、参加者は文字で答える（判定は自動） */
  private get isReading(): boolean { return this.mode === "reading"; }
  get isGenreMode(): boolean { return !!this.s.questionSet && isGenreSet(this.s.questionSet); }

  /** ジャンル制のセットを読み込み中（lobby 以外）なら、ジャンルごとの残り問題数。それ以外は null */
  genres(): GenreCount[] | null {
    if (!this.s.questionSet || this.s.phase === "lobby" || !this.isGenreMode) return null;
    return genreCounts(this.s.questionSet.questions, this.s.asked);
  }

  genreSelectView(): GenreSelectView | null {
    const pick = this.s.genrePick;
    if (this.s.phase !== "genreSelect" || !pick || !this.s.questionSet) return null;
    return { picker: { participantId: pick.pickerId, nickname: this.s.participants[pick.pickerId]?.nickname ?? "?" }, genres: this.genres()! };
  }

  // ---- participants ----
  addParticipant(id: string, nickname: string): Participant {
    const existing = this.s.participants[id];
    const p: Participant = existing
      ? { ...existing, nickname, connected: true }
      : { id, nickname, score: 0, connected: true };
    this.s.participants[id] = p;
    return { ...p };
  }

  setConnected(id: string, connected: boolean): Participant | null {
    const p = this.s.participants[id];
    if (!p) return null;
    p.connected = connected;
    return { ...p };
  }

  getParticipant(id: string): Participant | null {
    const p = this.s.participants[id];
    return p ? { ...p } : null;
  }

  participants(): Participant[] {
    return Object.values(this.s.participants).map((p) => ({ ...p }));
  }

  /**
   * ジャンル制の得意ジャンル選び（1 人 1 回）。個数は min(SPECIALTY_COUNT, 残りのあるジャンルの数)。
   * 出題中に選んだ人は、その問題は見送って次の問題から押せる
   */
  chooseSpecialties(participantId: string, genres: string[]): SpecialtyOutcome {
    if (!this.isGenreMode || this.s.phase === "lobby" || this.s.phase === "finalResult") return { kind: "rejected", code: "invalid_state" };
    const p = this.s.participants[participantId];
    if (!p) return { kind: "rejected", code: "forbidden" };
    if (p.specialties) return { kind: "rejected", code: "specialties_already_set" };
    const left = this.genres()!.filter((g) => g.remaining > 0).map((g) => g.genre);
    if (genres.length !== Math.min(SPECIALTY_COUNT, left.length) || new Set(genres).size !== genres.length || !genres.every((g) => left.includes(g))) {
      return { kind: "rejected", code: "bad_specialties" };
    }
    p.specialties = [...genres];
    if (this.s.phase === "question" && this.s.buzzer) this.s.buzzer.sittingOut.push(participantId);
    return { kind: "accepted", participant: { ...p, specialties: [...genres] } };
  }

  // ---- GM live controls ----
  adjustScore(id: string, delta: number): Participant | null {
    const p = this.s.participants[id];
    if (!p) return null;
    p.score += delta;
    return { ...p };
  }

  removeParticipant(id: string, now: number): Participant | null {
    const p = this.s.participants[id];
    if (!p) return null;
    delete this.s.participants[id];
    this.s.answers = this.s.answers.filter((a) => a.participantId !== id);
    // ジャンルを選ぶ人が消えたら、待たずにランダムで開く
    if (this.s.phase === "genreSelect" && this.s.genrePick?.pickerId === id) this.openRandomGenre(now);
    const b = this.s.buzzer;
    if (b) {
      const wasAnswering = b.status === "paused" && b.queue[0] === id;
      b.queue = b.queue.filter((x) => x !== id);
      b.lockedOut = b.lockedOut.filter((x) => x !== id);
      b.sittingOut = b.sittingOut.filter((x) => x !== id);
      // 回答中の人が消えたら不正解と同じように次へ回す（減点はしない）
      if (wasAnswering) this.resumeIfQueueEmpty(now);
    }
    return { ...p };
  }

  settingsOverride(): Partial<LiveSettings> {
    return { ...this.s.settingsOverride };
  }

  /** ライブ設定を丸ごと置き換える。送られなかったキーは上書きが解除される */
  setSettingsOverride(override: Partial<LiveSettings>): Partial<LiveSettings> {
    this.s.settingsOverride = { ...override };
    return this.settingsOverride();
  }

  /**
   * 出題中にライブ設定が変わったとき、現在の問題の締切を新しいタイマーモードに合わせ直す。
   * - none: 締切を消す
   * - fixed: 締切が無ければ「今＋秒数」で開始。すでに動いている締切は動かさない
   * - afterFirstCorrect: 締切が無く、すでに正解者がいれば「今＋秒数」で開始。正解者がいなければ最初の正解を待つ
   */
  reconcileDeadline(now: number): { changed: boolean; deadlineAt: number | null } {
    const before = this.s.deadlineAt;
    if (this.s.phase !== "question" || !this.s.questionSet || this.isBuzzer) return { changed: false, deadlineAt: before };
    const settings = this.settings();
    let after: number | null;
    if (this.isReading) after = this.readingDeadline(before, now);
    else if (settings.timerMode === "none") after = null;
    else if (settings.timerMode === "fixed") after = before ?? now + settings.timerSeconds * 1000;
    else after = before ?? (this.correctCount() > 0 ? now + settings.timerSeconds * 1000 : null);
    this.s.deadlineAt = after;
    return { changed: after !== before, deadlineAt: after };
  }

  // ---- game flow ----
  /** 問題セットを読み込み、タイトルスライド（intro フェーズ）から始める。第1問は next() で開く */
  start(set: QuestionSet, carryOverScores: boolean): IntroView {
    if (set.questions.length === 0) throw new Error("question set is empty");
    this.s.questionSet = structuredClone(set);
    this.s.carryOverScores = carryOverScores;
    this.s.answers = [];
    this.s.asked = [];
    this.s.genrePick = null;
    this.s.randomGenre = false;
    for (const p of Object.values(this.s.participants)) delete p.specialties;
    if (!carryOverScores) {
      for (const p of Object.values(this.s.participants)) p.score = 0;
    }
    this.s.phase = "intro";
    this.s.introIndex = 0;
    this.s.currentIndex = 0;
    this.s.questionStartedAt = null;
    this.s.deadlineAt = null;
    return this.introView()!;
  }

  introView(): IntroView | null {
    const set = this.s.questionSet;
    if (!set || this.s.phase !== "intro") return null;
    const slides = set.introSlides ?? [];
    const i = this.s.introIndex;
    const slide: IntroSlideView = i === 0
      ? { kind: "title", name: set.name, coverImageUrl: set.coverImageUrl, questionCount: set.questions.length, settings: this.settings(0), mode: this.mode, audio: isFullyVoiced(set.mode, set.questions), ...(this.isGenreMode ? { genreCount: genresOf(set.questions).length } : {}) }
      : { kind: "slide", heading: slides[i - 1].heading, body: slides[i - 1].body, imageUrl: slides[i - 1].imageUrl };
    return { index: i, total: 1 + slides.length, slide };
  }

  protected openQuestion(index: number, now: number): void {
    const settings = this.settings(index);
    this.s.currentIndex = index;
    this.s.asked.push(index);
    this.s.genrePick = null;
    this.s.phase = "question";
    this.s.questionStartedAt = now;
    if (readsAloud(this.mode)) {
      // 早押し・問読みは GM の「読み上げ開始」を待つ。問読みの締切は読み上げ開始で決まる
      this.s.deadlineAt = null;
      this.s.buzzer = { status: "ready", readingStartedAt: null, revealedChars: 0, positionMs: 0, queue: [], lockedOut: [], sittingOut: [] };
    } else {
      this.s.deadlineAt = settings.timerMode === "fixed" ? now + settings.timerSeconds * 1000 : null;
      this.s.buzzer = null;
    }
  }

  settings(index = this.s.currentIndex): QuestionSettings {
    if (!this.s.questionSet) throw new Error("no question set");
    return { ...resolveSettings(this.s.questionSet, index), ...this.s.settingsOverride };
  }

  /**
   * 早押しモードでは参加者に問題文・ヒント・問読み音声を渡さない（スマホはボタン専用機）。
   * 問読みモードでは問題文と音声を渡さない（GM 画面と読み上げで出題する）。ヒントは渡し、読み上げ開始まで画面側で隠す
   */
  currentQuestionView(role: Role = "gm"): QuestionView | null {
    const set = this.s.questionSet;
    if (!set || (this.s.phase !== "question" && this.s.phase !== "questionResult")) return null;
    const q = set.questions[this.s.currentIndex];
    const hidden = readsAloud(this.mode) && role !== "gm";
    const genreMode = this.isGenreMode;
    return {
      index: this.s.currentIndex,
      total: set.questions.length,
      number: genreMode ? this.s.asked.length : this.s.currentIndex + 1,
      genre: genreMode ? q.genre : undefined,
      randomGenre: genreMode ? this.s.randomGenre : undefined,
      mode: this.mode,
      prompt: hidden ? "" : q.prompt,
      hint: this.isBuzzer && role !== "gm" ? undefined : q.hint,
      imageUrl: q.imageUrl,
      background: set.slideBackground,
      deadlineAt: this.s.deadlineAt,
      maxAttempts: this.settings().maxAttempts,
      audio: readsAloud(this.mode) && role === "gm" ? q.audio : undefined,
    };
  }

  /** 判定端末向け。早押しで出題中のときだけ、今の問題の答えと判定メモを渡す */
  judgeView(): JudgeView | null {
    const set = this.s.questionSet;
    if (!set || !this.isBuzzer || this.s.phase !== "question") return null;
    const q = set.questions[this.s.currentIndex];
    const view = this.currentQuestionView()!;
    return {
      questionNumber: view.number,
      total: view.total,
      ...(q.genre !== undefined && this.isGenreMode ? { genre: q.genre } : {}),
      prompt: q.prompt,
      answers: q.answers,
      ...(q.judgeNote !== undefined ? { judgeNote: q.judgeNote } : {}),
      ...(q.audio ? { revealAtMs: q.audio.revealAtMs } : {}),
    };
  }

  private answersFor(index: number): Answer[] {
    return this.s.answers.filter((a) => a.questionIndex === index);
  }

  myStatus(participantId: string): MyAnswerStatus | null {
    if (!this.s.questionSet || this.s.phase === "lobby" || this.s.phase === "intro" || this.s.phase === "finalResult") return null;
    const mine = this.answersFor(this.s.currentIndex).filter((a) => a.participantId === participantId);
    const correct = mine.find((a) => a.correct);
    return { attemptsUsed: mine.length, correct: !!correct, correctRank: correct?.correctRank ?? null };
  }

  submitAnswer(participantId: string, text: string, now: number): AnswerOutcome {
    if (this.s.phase !== "question" || !this.s.questionSet) return { kind: "rejected", code: "not_in_question" };
    if (this.isBuzzer) return { kind: "rejected", code: "not_in_question" };
    const p = this.s.participants[participantId];
    if (!p) return { kind: "rejected", code: "forbidden" };
    // 問読みは読み上げが始まるまで答えられない（まだ何も出ていない）
    if (this.isReading && this.s.buzzer?.status === "ready") return { kind: "rejected", code: "not_reading" };
    if (this.s.deadlineAt !== null && now >= this.s.deadlineAt) return { kind: "rejected", code: "deadline_passed" };

    const idx = this.s.currentIndex;
    const settings = this.settings(idx);
    const current = this.answersFor(idx);
    const mine = current.filter((a) => a.participantId === participantId);
    if (mine.some((a) => a.correct)) return { kind: "rejected", code: "already_correct" };
    if (settings.maxAttempts !== null && mine.length >= settings.maxAttempts) {
      return { kind: "rejected", code: "no_attempts_left" };
    }

    const q = this.s.questionSet.questions[idx];
    const correct = isCorrect(text, q.answers);
    if (correct) {
      const correctRank = current.filter((a) => a.correct).length + 1;
      const points = settings.basePoints + (settings.rankBonus[correctRank - 1] ?? 0);
      p.score += points;
      this.s.answers.push({ questionIndex: idx, participantId, text, correct: true, submittedAt: now, correctRank, points });
      let deadlineJustSet = false;
      if (settings.timerMode === "afterFirstCorrect" && this.s.deadlineAt === null) {
        this.s.deadlineAt = now + settings.timerSeconds * 1000;
        deadlineJustSet = true;
      }
      return { kind: "correct", correctRank, points, deadlineAt: this.s.deadlineAt, deadlineJustSet };
    }

    const points = settings.wrongPenalty === 0 ? 0 : -settings.wrongPenalty;
    p.score += points;
    this.s.answers.push({ questionIndex: idx, participantId, text, correct: false, submittedAt: now, correctRank: null, points });
    const remainingAttempts = settings.maxAttempts === null ? null : settings.maxAttempts - (mine.length + 1);
    return { kind: "wrong", remainingAttempts, points };
  }

  closeQuestion(now: number): QuestionResultView {
    if (this.s.phase !== "question") throw new Error("not in question phase");
    this.s.phase = "questionResult";
    this.s.buzzer = null;
    if (this.s.deadlineAt === null || this.s.deadlineAt > now) this.s.deadlineAt = now;
    return this.questionResult()!;
  }

  questionResult(): QuestionResultView | null {
    if (this.s.phase !== "questionResult" || !this.s.questionSet) return null;
    const idx = this.s.currentIndex;
    const settings = this.settings(idx);
    const q = this.s.questionSet.questions[idx];
    const results = this.answersFor(idx)
      .filter((a) => a.correct)
      .sort((a, b) => a.correctRank! - b.correctRank!)
      .map((a) => ({
        participantId: a.participantId,
        nickname: this.s.participants[a.participantId]?.nickname ?? "?",
        correctRank: a.correctRank!,
        points: a.points ?? settings.basePoints + (settings.rankBonus[a.correctRank! - 1] ?? 0),
        ...(a.multiplier === OFF_SPECIALTY_MULTIPLIER ? { multiplier: a.multiplier } : {}),
      }));
    return { answers: [...q.answers], explanationImageUrl: q.explanationImageUrl, results };
  }

  next(now: number): NextOutcome {
    if (!this.s.questionSet) throw new Error("no question set");
    if (this.s.phase === "intro") {
      const slideCount = (this.s.questionSet.introSlides ?? []).length;
      if (this.s.introIndex < slideCount) {
        this.s.introIndex += 1;
        return { kind: "intro", intro: this.introView()! };
      }
      if (this.isGenreMode) this.openRandomGenre(now);
      else this.openQuestion(0, now);
      return { kind: "question", question: this.currentQuestionView()! };
    }
    if (this.s.phase !== "questionResult") throw new Error("not in intro or questionResult phase");
    if (this.isGenreMode) return this.nextGenre(now);
    const nextIndex = this.s.currentIndex + 1;
    if (nextIndex >= this.s.questionSet.questions.length) {
      this.s.phase = "finalResult";
      this.s.deadlineAt = null;
      this.s.questionStartedAt = null;
      return { kind: "final", entries: this.leaderboard() };
    }
    this.openQuestion(nextIndex, now);
    return { kind: "question", question: this.currentQuestionView()! };
  }

  /** ジャンル制の questionResult から先へ。正解者が居ればその人にジャンルを選ばせる */
  private nextGenre(now: number): NextOutcome {
    const left = this.genres()!.filter((g) => g.remaining > 0);
    if (left.length === 0) {
      this.s.phase = "finalResult";
      this.s.deadlineAt = null;
      this.s.questionStartedAt = null;
      return { kind: "final", entries: this.leaderboard() };
    }
    if (left.length === 1) {
      this.openFromGenre(left[0].genre, now, false);
      return { kind: "question", question: this.currentQuestionView()! };
    }
    const pickerId = this.answersFor(this.s.currentIndex).find((a) => a.correct && this.s.participants[a.participantId])?.participantId;
    if (pickerId !== undefined) {
      this.s.phase = "genreSelect";
      this.s.genrePick = { pickerId };
      this.s.deadlineAt = null;
      return { kind: "genreSelect", select: this.genreSelectView()! };
    }
    this.openRandomGenre(now);
    return { kind: "question", question: this.currentQuestionView()! };
  }

  /** 残りのあるジャンルから無作為に 1 つ、そのジャンルの未出題から無作為に 1 問を開く */
  private openRandomGenre(now: number): void {
    const g = this.genres()!.filter((c) => c.remaining > 0).map((c) => c.genre);
    this.openFromGenre(g[Math.floor(this.rng() * g.length)], now, true);
  }

  private openFromGenre(genre: string, now: number, random: boolean): void {
    const qs = this.s.questionSet!.questions;
    const q = qs.map((x, i) => i).filter((i) => qs[i].genre === genre && !this.s.asked.includes(i));
    this.openQuestion(q[Math.floor(this.rng() * q.length)], now);
    this.s.randomGenre = random;
  }

  /** ジャンル選択。by が "gm" ならだれのジャンルでも、参加者なら選ぶ人本人だけ。genre が null は GM の「ランダムで決める」 */
  pickGenre(by: "gm" | { participantId: string }, genre: string | null, now: number): PickOutcome {
    const pick = this.s.genrePick;
    if (this.s.phase !== "genreSelect" || !pick) return { kind: "rejected", code: "invalid_state" };
    if (by !== "gm" && (by.participantId !== pick.pickerId || genre === null)) return { kind: "rejected", code: "forbidden" };
    if (genre === null) this.openRandomGenre(now);
    else {
      if (!this.genres()!.some((c) => c.genre === genre && c.remaining > 0)) return { kind: "rejected", code: "genre_unavailable" };
      this.openFromGenre(genre, now, false);
    }
    return { kind: "question", question: this.currentQuestionView()! };
  }

  /** GM による途中終了。出題中・結果表示中・ジャンル選択中から最終結果へ。スコアと回答はそのまま */
  finish(): LeaderboardEntry[] {
    const p = this.s.phase;
    if (p !== "question" && p !== "questionResult" && p !== "genreSelect") throw new Error("cannot finish in this phase");
    this.s.phase = "finalResult";
    this.s.buzzer = null;
    this.s.genrePick = null;
    this.s.deadlineAt = null;
    this.s.questionStartedAt = null;
    return this.leaderboard();
  }

  endGame(): void {
    this.s.genrePick = null;
    this.s.phase = "lobby";
    this.s.buzzer = null;
    this.s.introIndex = 0;
    this.s.deadlineAt = null;
    this.s.questionStartedAt = null;
    this.s.currentIndex = 0;
  }

  correctCount(): number {
    if (this.s.phase !== "question" && this.s.phase !== "questionResult") return 0;
    return this.answersFor(this.s.currentIndex).filter((a) => a.correct).length;
  }

  allParticipantsDone(): boolean {
    if (this.s.phase !== "question") return false;
    const active = Object.values(this.s.participants).filter((p) => p.connected);
    if (active.length === 0) return false;
    const b = this.isBuzzer ? this.s.buzzer : null;
    if (b && this.isGenreMode) {
      // 得意ジャンルを選んでいて、今の問題から参加している人だけが対象
      const eligible = active.filter((p) => p.specialties && !b.sittingOut.includes(p.id));
      return eligible.length > 0 && b.queue.length === 0 && eligible.every((p) => b.lockedOut.includes(p.id));
    }
    if (b) return b.queue.length === 0 && active.every((p) => b.lockedOut.includes(p.id));
    const settings = this.settings();
    return active.every((p) => {
      const st = this.myStatus(p.id)!;
      if (st.correct) return true;
      return settings.maxAttempts !== null && st.attemptsUsed >= settings.maxAttempts;
    });
  }

  // ---- buzzer mode ----
  private timeline(b: BuzzerState): RevealTimeline {
    const q = this.s.questionSet!.questions[this.s.currentIndex];
    return {
      status: b.status, readingStartedAt: b.readingStartedAt, revealedChars: b.revealedChars, positionMs: b.positionMs,
      promptLength: promptLength(q.prompt), charsPerSecond: this.settings().charsPerSecond, revealAtMs: q.audio?.revealAtMs,
    };
  }

  buzzerView(): BuzzerView | null {
    const b = this.s.buzzer;
    if (!b || this.s.phase !== "question" || !this.s.questionSet) return null;
    const t = this.timeline(b);
    return {
      status: t.status, readingStartedAt: t.readingStartedAt, revealedChars: t.revealedChars, positionMs: t.positionMs, promptLength: t.promptLength, charsPerSecond: t.charsPerSecond,
      queue: b.queue.map((id) => ({ participantId: id, nickname: this.s.participants[id]?.nickname ?? "?" })),
      lockedOut: [...b.lockedOut],
      sittingOut: [...b.sittingOut],
    };
  }

  /** GM の「読み上げ開始」。ready のときだけ。問読みモードではここで締切が決まる */
  startReading(now: number): BuzzerView {
    const b = this.s.buzzer;
    if (!b || this.s.phase !== "question" || b.status !== "ready") throw new Error("not ready to read");
    b.status = "reading";
    b.readingStartedAt = now;
    b.positionMs = 0;   // 音声は「問題！」の頭から
    if (this.isReading) this.s.deadlineAt = this.readingDeadline(this.s.deadlineAt, now);
    return this.buzzerView()!;
  }

  /**
   * 問読みモードの締切。読み上げ前は無し。
   * - fixed: 読み上げ中は「読み終わる時刻＋秒数」（読み上げ速度を変えたら取り直す）。読み終わった後は動いている締切を動かさない
   * - afterFirstCorrect: アナグラムと同じく最初の正解から数える
   * - none: 無し
   */
  private readingDeadline(before: number | null, now: number): number | null {
    const b = this.s.buzzer;
    if (!b || b.status === "ready") return null;
    const settings = this.settings();
    const secs = settings.timerSeconds * 1000;
    if (settings.timerMode === "none") return null;
    if (settings.timerMode === "afterFirstCorrect") return before ?? (this.correctCount() > 0 ? now + secs : null);
    const end = readingEndsAt(this.timeline(b));
    if (end !== null && end > now) return end + secs;
    return before ?? now + secs;
  }

  /**
   * 読み上げ中なら区間の起点を今に取り直す。charsPerSecond を変える直前に呼び、表示済みの位置が飛ばないようにする。
   * 音声付きの問題は速さが効かないので取り直さない（区間が変わると GM 画面が音声を流し直し、音が途切れる）
   */
  rebaseReading(now: number): void {
    const b = this.s.buzzer;
    if (!b || this.s.phase !== "question" || b.status !== "reading") return;
    if (this.timeline(b).revealAtMs) return;
    this.freezeAt(b, now);
    b.readingStartedAt = now;
  }

  /** 区間の起点（表示済み文字数と再生位置）を時刻 now の値にする */
  private freezeAt(b: BuzzerState, now: number): void {
    const t = this.timeline(b);
    b.revealedChars = revealedCount(t, now);
    b.positionMs = playbackPositionMs(t, now);
  }

  /** 参加者の早押し。受信順にキューへ。最初の1人で読み上げが止まる */
  buzz(participantId: string, now: number): BuzzOutcome {
    const b = this.s.buzzer;
    if (!b || !this.isBuzzer || this.s.phase !== "question") return { kind: "rejected", code: "not_in_question" };
    const me = this.s.participants[participantId];
    if (!me) return { kind: "rejected", code: "forbidden" };
    if (this.isGenreMode) {
      if (!me.specialties) return { kind: "rejected", code: "specialties_required" };
      if (b.sittingOut.includes(participantId)) return { kind: "rejected", code: "sitting_out" };
    }
    if (b.status === "ready") return { kind: "rejected", code: "not_reading" };
    if (b.lockedOut.includes(participantId)) return { kind: "rejected", code: "locked_out" };
    if (b.queue.includes(participantId)) return { kind: "rejected", code: "already_buzzed" };
    if (b.status === "reading") {
      this.freezeAt(b, now);
      b.readingStartedAt = null;
      b.status = "paused";
    }
    b.queue.push(participantId);
    return { kind: "accepted", position: b.queue.length };
  }

  /**
   * GM の判定。回答中（paused かつキューの先頭）の参加者に対して行う。
   * participantId が回答中の人と違えば拒否する（ボタンの二度押しで次の人まで判定されないため）
   */
  judge(participantId: string, correct: boolean, now: number): JudgeOutcome {
    const b = this.s.buzzer;
    if (!b || !this.isBuzzer || this.s.phase !== "question" || b.status !== "paused" || b.queue.length === 0) throw new Error("nobody is answering");
    if (b.queue[0] !== participantId) return { kind: "rejected", code: "invalid_state" };
    const p = this.s.participants[participantId];
    const idx = this.s.currentIndex;
    const settings = this.settings(idx);
    if (correct) {
      // ジャンル制は得意ジャンル以外の正解が 2 倍（不正解の減点は等倍）
      const off = this.isGenreMode && !p?.specialties?.includes(this.s.questionSet!.questions[idx].genre!);
      const multiplier = off ? OFF_SPECIALTY_MULTIPLIER : 1;
      const points = settings.basePoints * multiplier;
      if (p) p.score += points;
      this.s.answers.push({ questionIndex: idx, participantId, text: "", correct: true, submittedAt: now, correctRank: 1, points, ...(off ? { multiplier } : {}) });
      const result = this.closeQuestion(now);
      return { kind: "correct", participantId, points, multiplier, result };
    }
    const points = settings.wrongPenalty === 0 ? 0 : -settings.wrongPenalty;
    if (p) p.score += points;
    this.s.answers.push({ questionIndex: idx, participantId, text: "", correct: false, submittedAt: now, correctRank: null, points });
    b.queue.shift();
    b.lockedOut.push(participantId);
    this.resumeIfQueueEmpty(now);
    return { kind: "wrong", participantId, points };
  }

  /**
   * 回答者が居なくなったら続きから読み上げを再開する。残っていれば次の人が回答中のまま。
   * 音声付きなら、最後に出ていた文字の表示時刻まで再生位置を戻す（音の途中から始めない）。全文が出ていれば戻さない
   */
  private resumeIfQueueEmpty(now: number): void {
    const b = this.s.buzzer;
    if (!b || b.status !== "paused" || b.queue.length > 0) return;
    const t = this.timeline(b);
    if (t.revealAtMs && b.revealedChars < t.promptLength) {
      b.positionMs = b.revealedChars > 0 ? t.revealAtMs[b.revealedChars - 1] : 0;
    }
    b.status = "reading";
    b.readingStartedAt = now;
  }

  leaderboard(): LeaderboardEntry[] {
    // Array.prototype.sort は安定ソートなので、同点は入室順（挿入順）を保つ
    const sorted = Object.values(this.s.participants).sort((a, b) => b.score - a.score);
    const out: LeaderboardEntry[] = [];
    let rank = 0;
    let prevScore: number | null = null;
    sorted.forEach((p, i) => {
      if (p.score !== prevScore) { rank = i + 1; prevScore = p.score; }
      out.push({ participantId: p.id, nickname: p.nickname, score: p.score, rank });
    });
    return out;
  }
}
