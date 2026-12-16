import type { BuzzerStatus, Question, QuestionSetMode } from "./types";

/** 表示済み文字数を求めるのに必要な情報。サーバーの BuzzerState とクライアントの BuzzerView の両方が満たす */
export interface RevealTimeline {
  status: BuzzerStatus;
  readingStartedAt: number | null;
  revealedChars: number;
  positionMs: number;
  promptLength: number;
  charsPerSecond: number;
  /** 音声付きの問題だけ。各文字を出す再生位置 (ms)。あれば charsPerSecond の代わりに使う */
  revealAtMs?: number[];
}

/** 文字数はコードポイント単位。サロゲートペア（絵文字など）を途中で切らない */
export function promptLength(prompt: string): number {
  return Array.from(prompt).length;
}

/** 問題文を GM 画面に一文字ずつ出す（読み上げる）モードか。早押しと問読み */
export function readsAloud(mode: QuestionSetMode | undefined): boolean {
  return mode === "buzzer" || mode === "reading";
}

/** 読み上げるモードで全問に問読み音声があるか（タイトルスライドに「音声付き」と出す） */
export function isFullyVoiced(mode: QuestionSetMode | undefined, questions: Pick<Question, "audio">[]): boolean {
  return readsAloud(mode) && questions.length > 0 && questions.every((q) => !!q.audio);
}

/** 時刻 now の音声の再生位置 (ms)。reading: 区間の起点 + 経過。ready / paused: 区間の起点のまま */
export function playbackPositionMs(t: RevealTimeline, now: number): number {
  if (t.status !== "reading" || t.readingStartedAt === null) return t.positionMs;
  return t.positionMs + Math.max(0, now - t.readingStartedAt);
}

/**
 * 時刻 now に表示済みであるべき文字数。
 * reading: 音声付きなら再生位置までに表示時刻が来た文字の数、それ以外は区間の起点 + 経過秒 × 文字/秒（切り捨て）。
 * ready / paused: 区間の起点のまま。
 * サーバーとクライアントが同じ式を使うので、押された瞬間の位置が全員で揃う
 */
export function revealedCount(t: RevealTimeline, now: number): number {
  const base = Math.min(t.revealedChars, t.promptLength);
  if (t.status !== "reading" || t.readingStartedAt === null) return base;
  if (t.revealAtMs) {
    const pos = playbackPositionMs(t, now);
    let n = 0;
    while (n < t.revealAtMs.length && t.revealAtMs[n] <= pos) n++;
    // 再開で再生位置を文字の頭まで戻しても、出ていた文字は消さない
    return Math.min(t.promptLength, Math.max(base, n));
  }
  const elapsed = Math.max(0, now - t.readingStartedAt);
  return Math.min(t.promptLength, base + Math.floor((elapsed * t.charsPerSecond) / 1000));
}

/**
 * 読み上げ中の問題文が最後の文字まで出る時刻。reading でなければ null。
 * 音声付きなら最後の文字の表示時刻、それ以外は残りの文字数 ÷ 文字/秒（切り上げ）。問読みモードの締切の起点に使う
 */
export function readingEndsAt(t: RevealTimeline): number | null {
  if (t.status !== "reading" || t.readingStartedAt === null) return null;
  if (t.revealAtMs) {
    const last = t.revealAtMs.length > 0 ? t.revealAtMs[t.revealAtMs.length - 1] : 0;
    return t.readingStartedAt + Math.max(0, last - t.positionMs);
  }
  const left = Math.max(0, t.promptLength - Math.min(t.revealedChars, t.promptLength));
  return t.readingStartedAt + Math.ceil((left * 1000) / t.charsPerSecond);
}
