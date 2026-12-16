# 通信プロトコル

入室・ルーム作成・問題セット CRUD・画像・問読み音声は HTTP JSON API。WebSocket はゲーム進行の双方向通信に限定する。
メッセージ型は `src/shared/messages.ts` に置き、サーバーとフロントで共用する。

## HTTP API

| メソッド・パス | 認証 | 内容 |
|---|---|---|
| `GET /api/health` | なし | 死活確認 |
| `POST /api/admin/verify` | 管理者 | 合言葉の検証。管理画面のログインに使う |
| `GET /api/question-sets` | なし | 問題セット一覧（`QuestionSetSummary[]`） |
| `GET /api/question-sets/:id` | なし | 問題セット取得 |
| `POST /api/question-sets` | 管理者 | 作成。本文は `QuestionSetInput` |
| `PUT /api/question-sets/:id` | 管理者 | 更新 |
| `DELETE /api/question-sets/:id` | 管理者 | 削除 |
| `POST /api/images` | 管理者 | 画像アップロード。本文は画像バイナリ、`Content-Type` で形式を判定。`{ key, url }` を返す |
| `GET /api/images/:key` | なし | 画像配信（長期キャッシュ） |
| `DELETE /api/images/:key` | 管理者 | 画像削除 |
| `POST /api/audio` | 管理者 | 早押しの問読み音声のアップロード。本文は mp3（`Content-Type: audio/mpeg`、2MB まで）。キーは本文の SHA-256 ＋ `.mp3` で、同じキーがあれば保存せずに 200、新しければ 201 で `{ key, url }` を返す |
| `GET /api/audio/:key` | なし | 問読み音声の配信（長期キャッシュ）。キーは mp3 のハッシュ形式だけ受け付ける |
| `POST /api/rooms` | なし | ルーム作成。`{ roomCode, gmToken }` を返す。コード衝突時は再試行する |
| `GET /api/rooms/:code` | なし | ルームの存在確認（404 なら無い） |
| `POST /api/rooms/:code/join` | なし | 入室。`{ nickname }` を送り `{ participantId, participantToken, roomCode }` を返す |
| `POST /api/rooms/:code/judge-pair` | なし（ペアリングコード） | 判定用端末のペアリング。`{ pairCode }`（QR の URL のフラグメントのコード）を送り `{ judgeToken }` を返す。コードは 1 回だけ使え、発行から 5 分で切れる。一致しない・期限切れ・使用済みは 403 `{ error: "pair_invalid" }`、ルームが無ければ 404。成功すると前の判定用トークンを無効にし、つながっている判定用端末に `judgeRevoked` を送って閉じ、GM に `judgeStatus`（`paired: true`）を送る。本文が JSON のオブジェクトでなければ（`null` など）403 `pair_invalid` |
| `GET /ws/room/:code?token=…` | GM／参加者／判定用トークン | WebSocket 接続 |

管理者認証は `Authorization: Bearer <ADMIN_PASSPHRASE>`。失敗は 401。
ルーム関連は Worker が該当ルームの Durable Object（ルームコードから `idFromName`）へ転送する。

## WebSocket

- 接続先: `wss://<host>/ws/room/<roomCode>?token=<gmToken | judgeToken | participantToken>`
- Durable Object がトークンを検証し、GM・判定用端末（`judge`）・参加者のどれかを接続に紐付ける。無効なら 401。
- 役割は `gm` / `judge` / `player`。`judge` は GM の手元の端末で、早押しの現在の問題の答えと判定メモが見え、送れるのは `judge` メッセージだけ（他は `forbidden`）。
- Durable Object は WebSocket Hibernation API を使い、メッセージがない間はスリープする。
- 接続直後にサーバーが `state` を送り、クライアントはそれで画面を復元する。
- 参加者が接続すると `connected: true` になり、同じ参加者のソケットがすべて閉じると `connected: false` になる。

## メッセージ形式

全メッセージは `{ type: string, ...payload }` の JSON。

### クライアント → サーバー

| type | 送信者 | payload | 内容 |
|---|---|---|---|
| `answer` | 参加者 | `{ text }` | 回答送信 |
| `start` | GM | `{ questionSetId, carryOverScores }` | ゲーム開始。`lobby` か `finalResult` のときのみ。参加者の得意ジャンルを初期化するので、全員に役割ごとの `state` を送り直してから `introStarted` などを送る |
| `close` | GM | なし | 現在の問題を手動締切 |
| `next` | GM | なし | 次へ。`intro` 中は次の説明スライドか第1問へ、`questionResult` 中は次の問題か最終結果へ（ジャンル制では正解者がジャンルを選ぶ `genreSelect` へ進むこともある） |
| `endGame` | GM | なし | ルームをロビーに戻す |
| `updateSettings` | GM | `{ settings: Partial<LiveSettings> }` | ライブ設定の上書き全体。送った内容で置き換え、`{}` で解除。`timerMode` は3モードのいずれか、`timerSeconds` は正の整数、`maxAttempts` は正の整数か `null`、`basePoints` / `wrongPenalty` は 0 以上の整数、`rankBonus` は 0 以上の整数の配列（20個まで）、`charsPerSecond` は 1〜30 の整数。出題中なら締切を合わせ直し、変われば `deadlineSet` を送る。早押し・問読みの読み上げ中なら区間の起点を取り直してから適用し（問読み音声のある問題では取り直さない）、`buzzerUpdated` を送る。問読みの読み上げ中は固定カウントダウンの締切を「読み終わり＋秒数」で取り直す |
| `adjustScore` | GM | `{ participantId, delta }` | 参加者の点数を加減 |
| `kick` | GM | `{ participantId }` | 参加者を退出させる |
| `startReading` | GM | なし | 読み上げ（文字送り）開始。`question` かつ早押し・問読みモードかつ `ready` のときだけ。問読み音声があれば再生位置 0（「問題！」の頭）から。問読みモードでは続けて `deadlineSet` を送る |
| `buzz` | 参加者 | なし | 早押し。受理は `buzzerUpdated` の `queue` で分かる |
| `judge` | GM・判定用端末 | `{ participantId, correct: boolean }` | 回答中の参加者を判定。`participantId` が回答中の人（キューの先頭）と違えば `invalid_state`（ボタンの二度押しで次の人まで判定されないため） |
| `chooseSpecialties` | 参加者 | `{ genres: string[] }` | ジャンル制の得意ジャンルの決定（1 人 1 回）。個数は 2（残りのあるジャンルが 2 つ未満ならその数）。3 つ以上はパーサーが `bad_message` で弾き、足りない・重複・存在しない・問題が尽きたジャンルは `bad_specialties`、2 回目は `specialties_already_set`。ジャンル制でない・ロビー・最終結果では `invalid_state`。GM は `forbidden` |
| `pickGenre` | 選ぶ人・GM | `{ genre: string \| null }` | `genreSelect` 中のジャンル指定。指定したジャンルの未出題から無作為に 1 問を開く。選ぶ人は文字列だけ送れる（本人以外・`null` は `forbidden`）。GM は任意のジャンルか、`null`（ランダムで決める）。残り 0 のジャンル・存在しないジャンルは `genre_unavailable`。`genreSelect` 以外では `invalid_state` |
| `finish` | GM | なし | 途中終了。`question`・`questionResult`・`genreSelect` のとき最終結果へ進む（`finalResult` を送る）。それ以外は `invalid_state` |
| `issueJudgePairing` | GM | なし | 判定用端末のペアリング QR を発行する。サーバーは `judgePairing` を GM にだけ返す。参加者・判定用端末は `forbidden` |

参加者からの GM 操作、GM からの `answer` は `forbidden` エラーになる。判定用端末（`judge`）が送れるのは `judge` だけで、`pickGenre` を含む他のメッセージはすべて `forbidden`。新しい端末のペアリングで置き換えられた判定用端末の接続からのメッセージも、`judge` を含めて `forbidden`。

### サーバー → クライアント

| type | 宛先 | payload | 内容 |
|---|---|---|---|
| `state` | 接続者本人（`start`・`endGame` 時は全員） | 下記 | 現在の全状態。接続・再接続時に送る |
| `participantJoined` | 全員 | `{ participant }` | 入室または再接続 |
| `participantLeft` | 全員 | `{ participant }` | 切断（`connected: false`） |
| `participantRemoved` | 全員 | `{ participant }` | キックで削除 |
| `kicked` | キックされた本人 | なし | 直後にサーバーがソケットを閉じる（code 4000） |
| `settingsUpdated` | 全員 | `{ settings: SettingsView }` | ライブ設定の変更。出題のたび（`start` / `next`）にも送り、実際に効く設定を知らせる |
| `introStarted` | 全員 | `{ intro: IntroView }` | タイトル・説明スライドの表示。`start` と `intro` 中の `next` で送る |
| `questionStarted` | 全員 | `{ question: QuestionView }` | 出題（ジャンル制ではジャンルの指定・キックによるランダム開始でも送る）。早押しモードでは参加者向けの `prompt` は空、`hint` は無し（問題文は GM にだけ届く）。問読みモードでは参加者向けの `prompt` は空（`hint` は届く） |
| `buzzerUpdated` | 全員 | `{ buzzer: BuzzerView }` | 早押し・問読みの読み上げ状態の変化。出題直後・`startReading`・`buzz`・`judge`（不正解）・キューに居た人のキック・`updateSettings` で送る |
| `deadlineSet` | 全員 | `{ deadlineAt }` | 締切時刻が決まった・消えたとき（正解者トリガー、ライブ設定のタイマー変更、問読みの読み上げ開始）。`null` は締切なし |
| `answerResult` | 回答者本人 | `{ correct, correctRank, remainingAttempts, points, multiplier? }` | 回答判定結果。正解時の `remainingAttempts` は `null`。`multiplier` は得意ジャンル以外で 2 倍のときだけ載る（`2`） |
| `someoneCorrect` | 全員 | `{ participantId, nickname, correctRank, points, multiplier? }` | GM 画面のポップアップ用。`multiplier` は `answerResult` と同じ |
| `leaderboard` | 全員 | `{ entries: LeaderboardEntry[] }` | 入室・回答・スコア調整・キック・締切のたびに送る |
| `questionClosed` | 全員 | `{ result: QuestionResultView }` | 問題終了。正解候補・解説画像（あれば）・正解者一覧（正解順） |
| `finalResult` | 全員 | `{ entries }` | 最終順位表。`finish` でも送る |
| `genreUpdated` | 全員 | `{ genres: GenreCount[] \| null }` | ジャンルごとの残り問題数。`start`（ジャンル制でなければ `null`）と、問題が開くたびに送る。古いクライアントはこの未知の type を受けて再読み込みされる |
| `genreSelectStarted` | 全員 | `{ select: GenreSelectView }` | ジャンル選択の場面。`questionResult` 中の `next` で正解者が選ぶ人になるときに送る |
| `specialtiesChosen` | 全員 | `{ participant }` | 得意ジャンルの決定。`specialties` を含む参加者を送る。出題中なら続けて `buzzerUpdated`（見送りの変化）を送る |
| `judgePairing` | GM | `{ url: string, expiresAt: number }` | `issueJudgePairing` への返答。QR にする URL（`/judge/:roomCode#pair=<コード>`）と有効期限（ミリ秒）。コードは 1 回だけ使え、発行から 5 分で切れる。新しく発行すると前のコードは捨てる |
| `judgeStatus` | GM | `{ connected: boolean; paired?: true }` | 判定用端末の接続・切断の通知。`connected` は判定用端末がまだ 1 台でもつながっているか。ペアリングコードが使われた直後にだけ `paired: true` を付けて送る（GM 画面はこれで QR を閉じる。新しい端末が後で接続したときは `paired` 無し） |
| `judgeInfo` | judge | `{ judge: JudgeView \| null }` | 判定用端末への、現在の問題の答え合わせ情報。問題が開いたとき・閉じたとき・`start`・`finish`・`endGame` の後に送る。早押しの出題中以外は `null` |
| `judgeRevoked` | judge | なし | 新しい QR が読み取られて判定用トークンが無効になるとき、切られる端末にだけ送る。送ってから接続を閉じる |
| `error` | 本人 | `{ code, message }` | 拒否理由。`message` は日本語の表示用文言 |

```ts
interface StateMessage {
  type: "state";
  role: "gm" | "judge" | "player";
  serverTime: number;              // クライアントの時計補正に使う
  roomCode: string;
  phase: Phase;
  participants: Participant[];
  leaderboard: LeaderboardEntry[];
  intro: IntroView | null;               // タイトル・説明スライド表示中のみ
  question: QuestionView | null;         // 出題中・結果表示中のみ
  questionResult: QuestionResultView | null;   // 結果表示中のみ
  me: (Participant & { status: MyAnswerStatus | null }) | null;   // 参加者のみ
  questionSetName: string | null;
  correctCount: number;            // 現在の問題の正解者数
  settings: SettingsView;          // GM の上書きと、実際に効く設定。mode に出題形式（未読込なら null）
  buzzer: BuzzerView | null;       // 早押し・問読みモードで出題中のみ
  genres: GenreCount[] | null;     // ジャンル制のときだけ。ジャンルごとの残り問題数（{ genre, remaining }）
  genreSelect: GenreSelectView | null;   // genreSelect フェーズのみ
  judge: JudgeView | null;         // judge の接続にだけ中身が入る。他は null
  judgeConnected: boolean;         // 判定用端末が接続中か。GM にだけ意味がある（他は false）
}

// 判定用端末にだけ送る。早押しの現在の問題の答え合わせ用
interface JudgeView {
  questionNumber: number; total: number;
  genre?: string;
  prompt: string;
  answers: string[];
  judgeNote?: string;              // 問題の判定メモ
  revealAtMs?: number[];
}

interface QuestionView {
  index: number; total: number;
  number: number;                  // 第 n 問（1 始まり）。ジャンル制では出題した数、それ以外は index + 1
  genre?: string;                  // ジャンル制のときだけ
  randomGenre?: boolean;           // ジャンル制で、サーバーがランダムで決めた問題
  mode: "anagram" | "buzzer" | "reading";   // 画面の出し分け
  prompt: string; hint?: string; imageUrl?: string;
  background?: string;             // 問題セットの slideBackground
  deadlineAt: number | null;
  maxAttempts: number | null;
  audio?: { url: string; revealAtMs: number[] };   // 早押し・問読みの問読み音声。GM にだけ送る
}

interface QuestionResultView {
  answers: string[];
  explanationImageUrl?: string;    // 問題の解説画像。出題中の QuestionView には含めない
  results: { participantId: string; nickname: string; correctRank: number; points: number; multiplier?: number }[];   // multiplier は得意以外で 2 倍のときだけ
}

/** ジャンル選択の場面。選ぶ人と、ジャンルごとの残り問題数（問題セットの並びで最初に現れた順） */
interface GenreSelectView {
  picker: { participantId: string; nickname: string };
  genres: { genre: string; remaining: number }[];
}

interface IntroView {
  index: number;                   // 0 がタイトル
  total: number;                   // 1 + introSlides.length
  slide:
    | { kind: "title"; name: string; coverImageUrl?: string; questionCount: number; settings: QuestionSettings; mode: "anagram" | "buzzer" | "reading"; audio: boolean; genreCount?: number }   // audio: 早押し・問読みで全問に問読み音声がある / genreCount: ジャンル制のときだけ
    | { kind: "slide"; heading?: string; body?: string; imageUrl?: string };
}

/** 早押しモードの出題中の状態。表示済み文字数はクライアントも revealedCount()（shared/buzzer.ts）で求める */
interface BuzzerView {
  status: "ready" | "reading" | "paused";
  readingStartedAt: number | null;
  revealedChars: number;
  positionMs: number;                                    // 区間の起点での問読み音声の再生位置 (ms)。音声付きの問題でだけ使う
  promptLength: number;                                  // 参加者は本文を受け取らないので長さだけ
  charsPerSecond: number;                                // 今効いている速さ
  queue: { participantId: string; nickname: string }[];  // 先頭が回答中
  lockedOut: string[];
  sittingOut: string[];                                  // ジャンル制で、この問題を見送る人（出題中に得意ジャンルを決めた人）
}
```

早押しの判定結果は `judge` を受けたサーバーが配る。正解なら回答者本人に `answerResult`（`correctRank: 1`）、全員に `someoneCorrect`、続けて `questionClosed` と `leaderboard`。不正解なら本人に `answerResult`（`remainingAttempts: 0`）、全員に `buzzerUpdated` と `leaderboard`。

タイトルの `settings` は第1問に実際に効く設定（GM のライブ上書きを含む）。

### エラーコード

| code | 状況 |
|---|---|
| `not_in_question` | 出題中以外の回答 |
| `deadline_passed` | 締切後の回答 |
| `already_correct` | 正解済みの再回答 |
| `no_attempts_left` | お手付き上限到達 |
| `forbidden` | 権限のない操作 |
| `invalid_state` | そのフェーズで行えない GM 操作（タイトル・説明スライド表示中の `close` など）、または内部エラー |
| `question_set_not_found` | 開始時に問題セットが無い、または問題が0件 |
| `participant_not_found` | スコア調整・キックの対象が居ない |
| `bad_message` | JSON として解釈できない、または未知の type・不正な payload |
| `not_reading` | 読み上げ開始前の早押し、問読みモードの読み上げ開始前の回答 |
| `locked_out` | 不正解後の早押し |
| `already_buzzed` | キューに居る人の再押し |
| `specialties_required` | ジャンル制で得意ジャンルが未選択の早押し |
| `sitting_out` | ジャンル制で、出題中に得意ジャンルを決めた人の、その問題での早押し |
| `specialties_already_set` | 得意ジャンルの選び直し |
| `bad_specialties` | 得意ジャンルの個数・重複・存在しない／問題が尽きたジャンル |
| `genre_unavailable` | 残り 0 または存在しないジャンルの指定 |

## タイマー

- サーバーが締切時刻 `deadlineAt`（UNIX ms）を配信し、クライアントは `state` の `serverTime` との差で自分の時計を補正して残り秒数（切り上げ）を描画する。
- 締切の確定はサーバー側で行う。Durable Object の Alarm で `deadlineAt` に起床し `questionClosed` を送る。クライアントの 0 秒表示は表示用にすぎない。
- Alarm は1つしか持てないため、`alarmKind` で用途を区別する。締切待ちのときは `deadline`、それ以外（ロビー・タイトル・説明スライド表示中・結果表示・ジャンル選択・締切なしの出題中（問読みの読み上げ開始前を含む）・早押しモードの出題中・最終結果）は24時間後の `cleanup` を設定する。
- `cleanup` の Alarm が発火すると全接続を閉じ、ストレージをすべて削除する。

## 再接続

- クライアントは切断を検知したら指数バックオフ（0.5秒から倍々、最大10秒）で再接続する。タブが再び表示されたときは即座に再接続する。
- サーバーが `state` を返すためクライアント側の差分管理は不要。
- GM のブラウザが切断してもゲームは止めない。タイマーはサーバーで動き続け、再接続すれば `state` で復元する。
- 早押し・問読みの問読み音声は `BuzzerView` だけから再生位置（`positionMs ＋ (補正したサーバーの今 − readingStartedAt)`）を求めて流すので、再接続後も続きから流れる。GM 画面を再読み込みしたときはブラウザの自動再生の制限で止まるので、GM 画面の「音声を有効にする」で流す。
- Durable Object が再起動しても状態は SQLite に保存済みで、接続者が再接続すれば継続する。

## エラー処理

| 状況 | 対応 |
|---|---|
| 存在しないルームコード・無効トークン | HTTP 404/401。画面に「ルームが見つかりません」 |
| 締切後・お手付き上限超過の回答 | `error` を本人に返し、スコアは変更しない |
| GM 以外からの GM 操作 | `forbidden` を返す |
| 不正な JSON・未知の type | `bad_message` を返し、接続は維持する |
| クライアントが知らない type のメッセージ | デプロイ前から開いていた古いビルドなので、ページを再読み込みして新しいビルドを取得する。reducer は未知のメッセージで状態を壊さない |
| 画面の描画中の例外 | 「画面の表示に失敗しました」と再読み込みボタンを出す。進行状況はサーバーにあるので再読み込みで復帰する |
| GM 操作中の例外 | `invalid_state` を返し、ログに出力する |
