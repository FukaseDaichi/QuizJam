import { DurableObject } from "cloudflare:workers";
import type { Env } from "../worker/env";
import { GameEngine, type EngineState } from "./GameEngine";
import { parseClientMessage, type ClientMessage, type QuestionResultView, type ServerMessage, type StateMessage, type SettingsView, type ErrorCode } from "../shared/messages";
import { getQuestionSet } from "../worker/questionSets";
import type { LiveSettings } from "../shared/types";
import { randomToken } from "../worker/token";

/** judge は接続に使ったトークンを持つ。新しい端末をペアリングすると古いトークンの接続は無効になる */
type Attachment = { role: "gm" } | { role: "judge"; token: string } | { role: "player"; participantId: string };

const CLEANUP_AFTER_MS = 24 * 60 * 60 * 1000;
/** 判定用端末のペアリングコードの有効期間 */
const JUDGE_PAIR_TTL_MS = 5 * 60_000;

export class Room extends DurableObject<Env> {
  private engine: GameEngine | null = null;
  private gmToken: string | null = null;
  private judgeToken: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, participant_id TEXT NOT NULL)`);
      const snap = this.kvGet("snapshot");
      if (snap) this.engine = GameEngine.fromSnapshot(JSON.parse(snap) as EngineState);
      this.gmToken = this.kvGet("gmToken");
      this.judgeToken = this.kvGet("judgeToken");
    });
  }

  // ---- storage helpers ----
  private kvGet(key: string): string | null {
    const rows = this.ctx.storage.sql.exec("SELECT value FROM kv WHERE key = ?", key).toArray() as { value: string }[];
    return rows[0]?.value ?? null;
  }
  private kvSet(key: string, value: string): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", key, value);
  }
  private save(): void {
    if (this.engine) this.kvSet("snapshot", JSON.stringify(this.engine.snapshot()));
  }

  // ---- HTTP (internal, called by the Worker) ----
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/init") return this.handleInit(request);
    if (url.pathname === "/exists") {
      return this.engine ? Response.json({ roomCode: this.engine.roomCode }) : Response.json({ error: "not_found" }, { status: 404 });
    }
    if (request.method === "POST" && url.pathname === "/join") return this.handleJoin(request);
    if (request.method === "POST" && url.pathname === "/judge-pair") return this.handleJudgePair(request);
    if (url.pathname === "/ws") return this.handleWebSocket(request, url);
    return Response.json({ error: "not_found" }, { status: 404 });
  }

  private async handleInit(request: Request): Promise<Response> {
    if (this.engine) return Response.json({ error: "already_initialized" }, { status: 409 });
    const { roomCode, gmToken } = (await request.json()) as { roomCode: string; gmToken: string };
    this.engine = GameEngine.create(roomCode);
    this.gmToken = gmToken;
    this.kvSet("gmToken", gmToken);
    this.save();
    await this.scheduleCleanup();
    return Response.json({ roomCode });
  }

  private async handleJoin(request: Request): Promise<Response> {
    if (!this.engine) return Response.json({ error: "not_found" }, { status: 404 });
    const body = (await request.json().catch(() => ({}))) as { nickname?: unknown };
    const base = typeof body.nickname === "string" ? body.nickname.trim().slice(0, 20) : "";
    if (!base) return Response.json({ error: "nickname_required" }, { status: 400 });
    // 同名が居たら「名前 (2)」「名前 (3)」… と番号を付けて区別する（仕様 §4.4）
    const taken = new Set(this.engine.participants().map((p) => p.nickname));
    let nickname = base;
    for (let n = 2; taken.has(nickname); n++) nickname = `${base} (${n})`;
    const participantId = crypto.randomUUID();
    const participantToken = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
    this.ctx.storage.sql.exec("INSERT INTO tokens (token, participant_id) VALUES (?, ?)", participantToken, participantId);
    const participant = this.engine.addParticipant(participantId, nickname);
    this.save();
    this.broadcast({ type: "participantJoined", participant });
    this.broadcast({ type: "leaderboard", entries: this.engine.leaderboard() });
    return Response.json({ participantId, participantToken, roomCode: this.engine.roomCode });
  }

  /** QR のペアリングコードを判定用トークンに引き換える。コードは 1 回だけ使え、新しいトークンで前の端末を切る */
  private async handleJudgePair(request: Request): Promise<Response> {
    if (!this.engine) return Response.json({ error: "not_found" }, { status: 404 });
    const parsed: unknown = await request.json().catch(() => null);
    const pairCode = typeof parsed === "object" && parsed !== null ? (parsed as { pairCode?: unknown }).pairCode : undefined;
    const stored = this.kvGet("judgePair");
    const pair = stored ? (JSON.parse(stored) as { code: string; expiresAt: number }) : null;
    if (!pair || typeof pairCode !== "string" || pairCode !== pair.code || Date.now() >= pair.expiresAt) {
      return Response.json({ error: "pair_invalid" }, { status: 403 });
    }
    this.ctx.storage.sql.exec("DELETE FROM kv WHERE key = 'judgePair'");
    const judgeToken = randomToken();
    this.judgeToken = judgeToken;
    this.kvSet("judgeToken", judgeToken);
    for (const sock of this.ctx.getWebSockets("role:judge")) {
      this.send(sock, { type: "judgeRevoked" });
      try { sock.close(4001, "judge revoked"); } catch { /* already closed */ }
    }
    // このペアリングコードが使われたことを GM に知らせる（QR の表示を閉じる合図）
    this.sendToGm({ type: "judgeStatus", connected: this.judgeConnected(), paired: true });
    return Response.json({ judgeToken });
  }

  private handleWebSocket(request: Request, url: URL): Response {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    if (!this.engine) return Response.json({ error: "not_found" }, { status: 404 });
    const token = url.searchParams.get("token") ?? "";
    const attachment = this.resolveToken(token);
    if (!attachment) return Response.json({ error: "unauthorized" }, { status: 401 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const tags = attachment.role === "player" ? ["role:player", `pid:${attachment.participantId}`] : [`role:${attachment.role}`];
    this.ctx.acceptWebSocket(server, tags);
    server.serializeAttachment(attachment);

    if (attachment.role === "player") {
      const p = this.engine.setConnected(attachment.participantId, true);
      this.save();
      if (p) this.broadcast({ type: "participantJoined", participant: p }, server);
    }
    if (attachment.role === "judge") this.sendToGm({ type: "judgeStatus", connected: true });
    server.send(JSON.stringify(this.stateFor(attachment)));
    return new Response(null, { status: 101, webSocket: client });
  }

  private resolveToken(token: string): Attachment | null {
    if (!token) return null;
    if (this.gmToken && token === this.gmToken) return { role: "gm" };
    if (this.judgeToken && token === this.judgeToken) return { role: "judge", token };
    const rows = this.ctx.storage.sql.exec("SELECT participant_id FROM tokens WHERE token = ?", token).toArray() as { participant_id: string }[];
    return rows[0] ? { role: "player", participantId: rows[0].participant_id } : null;
  }

  // ---- WebSocket handlers (hibernation API) ----
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (!this.engine) return;
    const attachment = ws.deserializeAttachment() as Attachment;
    const msg = typeof raw === "string" ? parseClientMessage(raw) : null;
    if (!msg) return this.sendError(ws, "bad_message", "メッセージを解釈できません");
    // 置き換えられた判定用端末の接続からは何も受け付けない
    if (attachment.role === "judge" && !this.isCurrentJudge(attachment)) return this.sendError(ws, "forbidden", this.errorText("forbidden"));
    try {
      await this.dispatch(ws, attachment, msg);
    } catch (e) {
      console.error("dispatch failed", e);
      this.sendError(ws, "invalid_state", "操作を実行できません");
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment | null;
    if (attachment?.role === "player" && this.engine) {
      const stillConnected = this.ctx.getWebSockets(`pid:${attachment.participantId}`).filter((w) => w !== ws).length > 0;
      if (!stillConnected) {
        const p = this.engine.setConnected(attachment.participantId, false);
        this.save();
        if (p) this.broadcast({ type: "participantLeft", participant: p });
      }
    }
    if (attachment?.role === "judge") this.sendToGm({ type: "judgeStatus", connected: this.judgeConnected(ws) });
    try { ws.close(code, reason); } catch { /* already closed */ }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011, "error");
  }

  private async dispatch(ws: WebSocket, attachment: Attachment, msg: ClientMessage): Promise<void> {
    const engine = this.engine!;
    const now = Date.now();

    if (msg.type === "answer") {
      if (attachment.role !== "player") return this.sendError(ws, "forbidden", "GMは回答できません");
      const outcome = engine.submitAnswer(attachment.participantId, msg.text, now);
      if (outcome.kind === "rejected") return this.sendError(ws, outcome.code, this.errorText(outcome.code));
      this.save();
      if (outcome.kind === "correct") {
        const p = engine.getParticipant(attachment.participantId)!;
        this.send(ws, { type: "answerResult", correct: true, correctRank: outcome.correctRank, remainingAttempts: null, points: outcome.points });
        this.broadcast({ type: "someoneCorrect", participantId: p.id, nickname: p.nickname, correctRank: outcome.correctRank, points: outcome.points });
        if (outcome.deadlineJustSet && outcome.deadlineAt !== null) {
          this.broadcast({ type: "deadlineSet", deadlineAt: outcome.deadlineAt });
          await this.ctx.storage.setAlarm(outcome.deadlineAt);
          this.kvSet("alarmKind", "deadline");
        }
      } else {
        this.send(ws, { type: "answerResult", correct: false, correctRank: null, remainingAttempts: outcome.remainingAttempts, points: outcome.points });
      }
      this.broadcast({ type: "leaderboard", entries: engine.leaderboard() });
      if (engine.allParticipantsDone()) await this.closeQuestion(now);
      return;
    }

    if (msg.type === "buzz") {
      if (attachment.role !== "player") return this.sendError(ws, "forbidden", "GMは早押しできません");
      const outcome = engine.buzz(attachment.participantId, now);
      if (outcome.kind === "rejected") return this.sendError(ws, outcome.code, this.errorText(outcome.code));
      this.save();
      this.broadcastBuzzer();
      return;
    }

    if (msg.type === "chooseSpecialties") {
      if (attachment.role !== "player") return this.sendError(ws, "forbidden", "GMは得意ジャンルを選べません");
      const outcome = engine.chooseSpecialties(attachment.participantId, msg.genres);
      if (outcome.kind === "rejected") return this.sendError(ws, outcome.code, this.errorText(outcome.code));
      this.save();
      this.broadcast({ type: "specialtiesChosen", participant: outcome.participant });
      this.broadcastBuzzer();   // 出題中なら sittingOut が変わる
      return;
    }

    if (msg.type === "pickGenre") {
      if (attachment.role === "judge") return this.sendError(ws, "forbidden", this.errorText("forbidden"));
      const outcome = engine.pickGenre(attachment.role === "gm" ? "gm" : { participantId: attachment.participantId }, msg.genre, now);
      if (outcome.kind === "rejected") return this.sendError(ws, outcome.code, this.errorText(outcome.code));
      this.save();
      await this.announceQuestion();
      return;
    }

    // 判定用端末が送れるのは judge だけ。それ以外の GM 操作は GM だけ
    if (attachment.role !== "gm" && !(attachment.role === "judge" && msg.type === "judge")) {
      return this.sendError(ws, "forbidden", "GMのみ操作できます");
    }

    switch (msg.type) {
      case "start": {
        if (engine.phase !== "lobby" && engine.phase !== "finalResult") return this.sendError(ws, "invalid_state", "開始できる状態ではありません");
        const set = await getQuestionSet(this.env.DB, msg.questionSetId);
        if (!set || set.questions.length === 0) return this.sendError(ws, "question_set_not_found", "問題セットが見つかりません");
        const intro = engine.start(set, msg.carryOverScores);
        this.save();
        // start は参加者の得意ジャンルなどを初期化するので、まず役割ごとの全状態を配って前のゲームの表示を置き換えさせる
        this.broadcastState();
        this.broadcast({ type: "introStarted", intro });
        this.broadcast({ type: "leaderboard", entries: engine.leaderboard() });
        // 開始で初めて「実際に効く設定」が決まるので配る（GM 管理パネルの表示用）
        this.broadcast({ type: "settingsUpdated", settings: this.settingsView() });
        // ジャンル制でなければ null。古いクライアントはこの未知の type で再読み込みされる
        this.broadcast({ type: "genreUpdated", genres: engine.genres() });
        this.sendJudgeInfo();
        // intro には締切が無い。第1問に入るときに armDeadline する
        await this.scheduleCleanup();
        return;
      }
      case "close": {
        if (engine.phase !== "question") return this.sendError(ws, "invalid_state", "出題中ではありません");
        await this.closeQuestion(now);
        return;
      }
      case "next": {
        if (engine.phase !== "intro" && engine.phase !== "questionResult") return this.sendError(ws, "invalid_state", "次へ進める状態ではありません");
        const r = engine.next(now);
        this.save();
        if (r.kind === "intro") {
          this.broadcast({ type: "introStarted", intro: r.intro });
        } else if (r.kind === "question") {
          await this.announceQuestion();
        } else if (r.kind === "genreSelect") {
          this.broadcast({ type: "genreSelectStarted", select: r.select });
          await this.scheduleCleanup();
        } else {
          this.broadcast({ type: "finalResult", entries: r.entries });
          await this.scheduleCleanup();
        }
        return;
      }
      case "finish": {
        if (engine.phase !== "question" && engine.phase !== "questionResult" && engine.phase !== "genreSelect") return this.sendError(ws, "invalid_state", "途中終了できる状態ではありません");
        const entries = engine.finish();
        this.save();
        this.broadcast({ type: "finalResult", entries });
        this.sendJudgeInfo();
        await this.scheduleCleanup();
        return;
      }
      case "endGame": {
        engine.endGame();
        this.save();
        this.broadcastState();
        this.sendJudgeInfo();
        await this.scheduleCleanup();
        return;
      }
      case "updateSettings": {
        // 早押しの読み上げ中なら起点を取り直してから速さを変え、表示済みの位置が飛ばないようにする
        engine.rebaseReading(now);
        engine.setSettingsOverride(msg.settings);
        // 出題中ならタイマーモードの変更を今の問題の締切に反映し、アラームを張り直す
        const dl = engine.reconcileDeadline(now);
        this.save();
        if (dl.changed) {
          this.broadcast({ type: "deadlineSet", deadlineAt: dl.deadlineAt });
          await this.armDeadline(dl.deadlineAt);
        }
        this.broadcast({ type: "settingsUpdated", settings: this.settingsView() });
        this.broadcastBuzzer();
        return;
      }
      case "adjustScore": {
        if (!engine.adjustScore(msg.participantId, msg.delta)) return this.sendError(ws, "participant_not_found", this.errorText("participant_not_found"));
        this.save();
        this.broadcast({ type: "leaderboard", entries: engine.leaderboard() });
        return;
      }
      case "kick": {
        const phaseBefore = engine.phase;
        const removed = engine.removeParticipant(msg.participantId, now);
        if (!removed) return this.sendError(ws, "participant_not_found", this.errorText("participant_not_found"));
        this.ctx.storage.sql.exec("DELETE FROM tokens WHERE participant_id = ?", removed.id);
        this.save();
        for (const sock of this.ctx.getWebSockets(`pid:${removed.id}`)) {
          this.send(sock, { type: "kicked" });
          try { sock.close(4000, "kicked"); } catch { /* already closed */ }
        }
        this.broadcast({ type: "participantRemoved", participant: removed });
        this.broadcast({ type: "leaderboard", entries: engine.leaderboard() });
        // 選ぶ人が消えるとエンジンがランダムで問題を開く
        if (phaseBefore === "genreSelect" && engine.phase === "question") await this.announceQuestion();
        else this.broadcastBuzzer();
        if (engine.allParticipantsDone()) await this.closeQuestion(now);
        return;
      }
      case "startReading": {
        if (engine.buzzerView()?.status !== "ready") return this.sendError(ws, "invalid_state", "読み上げを開始できる状態ではありません");
        engine.startReading(now);
        this.save();
        this.broadcastBuzzer();
        // 問読みモードは読み上げ開始で締切が決まる（読み終わり＋秒数）
        if (engine.mode === "reading") {
          this.broadcast({ type: "deadlineSet", deadlineAt: engine.deadlineAt });
          await this.armDeadline(engine.deadlineAt);
        }
        return;
      }
      case "issueJudgePairing": {
        const code = randomToken();
        const expiresAt = now + JUDGE_PAIR_TTL_MS;
        // 前のコードは上書きで捨てる。つながっている判定用端末はまだ切らない（読み取られた時に切る）
        this.kvSet("judgePair", JSON.stringify({ code, expiresAt }));
        this.send(ws, { type: "judgePairing", url: `/judge/${engine.roomCode}#pair=${code}`, expiresAt });
        return;
      }
      case "judge": {
        const view = engine.buzzerView();
        if (!view || view.status !== "paused" || view.queue.length === 0) return this.sendError(ws, "invalid_state", "回答中の参加者がいません");
        const outcome = engine.judge(msg.participantId, msg.correct, now);
        // 判定対象が回答中の人と違う（二度押しで次の人に回った後など）なら何もしない
        if (outcome.kind === "rejected") return this.sendError(ws, outcome.code, "回答中の参加者が変わりました");
        this.save();
        const answerer = engine.getParticipant(outcome.participantId);
        if (outcome.kind === "correct") {
          const mult = outcome.multiplier === 2 ? { multiplier: 2 } : {};   // 2 倍のときだけ載せる
          this.sendToParticipant(outcome.participantId, { type: "answerResult", correct: true, correctRank: 1, remainingAttempts: null, points: outcome.points, ...mult });
          if (answerer) this.broadcast({ type: "someoneCorrect", participantId: answerer.id, nickname: answerer.nickname, correctRank: 1, points: outcome.points, ...mult });
          await this.afterClose(outcome.result);
          return;
        }
        this.sendToParticipant(outcome.participantId, { type: "answerResult", correct: false, correctRank: null, remainingAttempts: 0, points: outcome.points });
        this.broadcastBuzzer();
        this.broadcast({ type: "leaderboard", entries: engine.leaderboard() });
        if (engine.allParticipantsDone()) await this.closeQuestion(now);
        return;
      }
    }
  }

  /** 問題が開いた後の配信（next とジャンル選択、選ぶ人の退出で共通） */
  private async announceQuestion(): Promise<void> {
    const engine = this.engine!;
    this.broadcastQuestionStarted();
    this.broadcast({ type: "genreUpdated", genres: engine.genres() });
    // 問題ごとの上書きで効く設定が変わりうる
    this.broadcast({ type: "settingsUpdated", settings: this.settingsView() });
    this.broadcastBuzzer();
    this.sendJudgeInfo();
    await this.armDeadline(engine.currentQuestionView()!.deadlineAt);
  }

  private async closeQuestion(now: number): Promise<void> {
    await this.afterClose(this.engine!.closeQuestion(now));
  }

  /** 問題が閉じた後の配信。エンジン側で閉じ済みの結果を受け取る */
  private async afterClose(result: QuestionResultView): Promise<void> {
    this.save();
    this.broadcast({ type: "questionClosed", result });
    this.broadcast({ type: "leaderboard", entries: this.engine!.leaderboard() });
    this.sendJudgeInfo();
    await this.scheduleCleanup();
  }

  private async armDeadline(deadlineAt: number | null): Promise<void> {
    if (deadlineAt === null) { await this.scheduleCleanup(); return; }
    await this.ctx.storage.setAlarm(deadlineAt);
    this.kvSet("alarmKind", "deadline");
  }

  private async scheduleCleanup(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + CLEANUP_AFTER_MS);
    this.kvSet("alarmKind", "cleanup");
  }

  async alarm(): Promise<void> {
    const kind = this.kvGet("alarmKind");
    const engine = this.engine;
    if (kind === "deadline" && engine && engine.phase === "question" && engine.deadlineAt !== null) {
      await this.closeQuestion(Math.max(Date.now(), engine.deadlineAt));
      return;
    }
    if (kind === "cleanup") {
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(1001, "room expired"); } catch { /* ignore */ } }
      await this.ctx.storage.deleteAll();
      this.engine = null;
      this.gmToken = null;
      this.judgeToken = null;
    }
  }

  // ---- messaging ----
  private settingsView(): SettingsView {
    const engine = this.engine!;
    const effective: LiveSettings | null = engine.questionSet ? engine.settings() : null;
    return { override: engine.settingsOverride(), effective, mode: engine.questionSet ? engine.mode : null };
  }

  private stateFor(attachment: Attachment): StateMessage {
    const engine = this.engine!;
    const me = attachment.role === "player" ? engine.getParticipant(attachment.participantId) : null;
    return {
      type: "state",
      role: attachment.role,
      serverTime: Date.now(),
      roomCode: engine.roomCode,
      phase: engine.phase,
      participants: engine.participants(),
      leaderboard: engine.leaderboard(),
      intro: engine.introView(),
      question: engine.currentQuestionView(attachment.role),
      questionResult: engine.questionResult(),
      me: me ? { ...me, status: engine.myStatus(me.id) } : null,
      questionSetName: engine.questionSet?.name ?? null,
      correctCount: engine.correctCount(),
      settings: this.settingsView(),
      buzzer: engine.buzzerView(),
      genres: engine.genres(),
      genreSelect: engine.genreSelectView(),
      judge: attachment.role === "judge" ? engine.judgeView() : null,
      judgeConnected: attachment.role === "gm" && this.judgeConnected(),
    };
  }

  private broadcastState(): void {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.role === "judge" && !this.isCurrentJudge(att)) continue;
      this.send(ws, this.stateFor(att));
    }
  }

  /** 早押しモードでは参加者に問題文を送らないので、役割ごとに中身を変えて配る */
  private broadcastQuestionStarted(): void {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      this.send(ws, { type: "questionStarted", question: this.engine!.currentQuestionView(att.role)! });
    }
  }

  /** 早押しモードで出題中なら現在の早押し状態を全員に配る。それ以外は何もしない */
  private broadcastBuzzer(): void {
    const buzzer = this.engine!.buzzerView();
    if (buzzer) this.broadcast({ type: "buzzerUpdated", buzzer });
  }

  /** 判定用端末が 1 台でもつながっているか。切断処理中のソケットは except で外す */
  private judgeConnected(except?: WebSocket): boolean {
    return this.ctx.getWebSockets("role:judge").some((w) => w !== except && w.readyState === WebSocket.OPEN);
  }

  /** 答えと判定メモは判定用端末にだけ送る（broadcast に載せない） */
  private sendJudgeInfo(): void {
    const judge = this.engine!.judgeView();
    for (const sock of this.ctx.getWebSockets("role:judge")) {
      if (this.isCurrentJudge(sock.deserializeAttachment() as Attachment)) this.send(sock, { type: "judgeInfo", judge });
    }
  }

  /** 判定用端末の接続が、いま有効なトークンでつながったものか */
  private isCurrentJudge(attachment: Attachment): boolean {
    return attachment.role === "judge" && this.judgeToken !== null && attachment.token === this.judgeToken;
  }

  private sendToGm(msg: ServerMessage): void {
    for (const sock of this.ctx.getWebSockets("role:gm")) this.send(sock, msg);
  }

  private sendToParticipant(participantId: string, msg: ServerMessage): void {
    for (const sock of this.ctx.getWebSockets(`pid:${participantId}`)) this.send(sock, msg);
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    try { ws.send(JSON.stringify(msg)); } catch (e) { console.warn("send failed", e); }
  }

  private broadcast(msg: ServerMessage, except?: WebSocket): void {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(data); } catch (e) { console.warn("broadcast failed", e); }
    }
  }

  private sendError(ws: WebSocket, code: ErrorCode, message: string): void {
    this.send(ws, { type: "error", code, message });
  }

  private errorText(code: ErrorCode): string {
    switch (code) {
      case "not_in_question": return "いまは回答できません";
      case "deadline_passed": return "時間切れです";
      case "already_correct": return "すでに正解しています";
      case "no_attempts_left": return "回答回数の上限に達しました";
      case "forbidden": return "権限がありません";
      case "question_set_not_found": return "問題セットが見つかりません";
      case "participant_not_found": return "参加者が見つかりません";
      case "invalid_state": return "操作を実行できません";
      case "bad_message": return "メッセージを解釈できません";
      case "not_reading": return "まだ読み上げが始まっていません";
      case "locked_out": return "この問題はもう押せません";
      case "already_buzzed": return "すでに押しています";
      case "genre_unavailable": return "そのジャンルは選べません";
      case "specialties_required": return "先に得意ジャンルを選んでください";
      case "sitting_out": return "次の問題から参加できます";
      case "specialties_already_set": return "得意ジャンルは変更できません";
      case "bad_specialties": return "得意ジャンルの選び方が正しくありません";
    }
  }
}
