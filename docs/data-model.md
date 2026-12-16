# データモデル

型定義は `src/shared/types.ts` に置き、サーバーとフロントで共用する。

## 保存先

| データ | 保存先 | 理由 |
|---|---|---|
| 問題セット（永続） | D1 `quizjam-db` | ルームをまたいで再利用する |
| 問題・解説・表紙の画像、早押しの問読み音声 | R2 `quizjam-images` | D1 の行サイズ制限を避け、長期キャッシュで配信する |
| ルーム進行状態（参加者・現在の問題・回答・スコア・ライブ設定） | ルームの Durable Object 内 SQLite | 1ルーム1オブジェクトで強い整合性。再起動後も復元できる |
| GM トークン・参加者トークン（ブラウザ側） | localStorage | リロード・再接続時に同じ GM／参加者として復帰する |

## 問題セット

```ts
interface QuestionSet {
  id: string;
  name: string;                // 企画名（タイトルスライドに表示）
  mode?: "anagram" | "buzzer" | "reading"; // 省略時 anagram。buzzer なら全問が早押し、reading なら全問が問読み
  coverImageUrl?: string;      // 表紙画像
  slideBackground?: string;    // 問題スライドの背景色（#rrggbb）。画像の地の色に合わせる用途
  introSlides?: IntroSlide[];  // 説明スライド。省略時は無し。20枚まで
  settings: QuestionSettings;
  questions: Question[];
}

/** ゲーム冒頭、タイトルの後に映す説明スライド */
interface IntroSlide {
  id: string;
  heading?: string;            // 100文字まで
  body?: string;               // 複数行可。1000文字まで
  imageUrl?: string;
}

interface QuestionSettings {
  timerMode: "fixed" | "afterFirstCorrect" | "none";
  timerSeconds: number;        // fixed: 制限秒数 / afterFirstCorrect: 最初の正解後の猶予秒数
  basePoints: number;          // 既定 100
  rankBonus: number[];         // 既定 [50, 30, 10]。空配列でボーナスなし
  wrongPenalty: number;        // 既定 0
  maxAttempts: number | null;  // 既定 3。null で無制限
  charsPerSecond: number;      // 既定 6。早押し・問読みの文字送り（文字/秒）。アナグラムでは使わない
}

interface Question {
  id: string;
  type: "anagram";             // 将来 "choice" などを追加
  prompt: string;              // 表示する問題文。画像に文字が描かれている場合は空にできる
  answers: string[];           // 正解候補（複数可）
  hint?: string;
  imageUrl?: string;           // 問題画像。GM・参加者画面で出題文の上に表示
  explanationImageUrl?: string; // 解説画像。問題結果画面でだけ表示する
  overrides?: Partial<QuestionSettings>;
  audio?: QuestionAudio;       // 問読み音声。早押し・問読みモードでだけ使う
  genre?: string;              // ジャンル制の早押しでだけ使う。前後の空白を除いた 1〜30 文字
}

/** 問読み音声と、問題文の各文字を出す時刻（quiz-tts の align・publish が作る） */
interface QuestionAudio {
  url: string;                 // /api/audio/<key>（R2）か https
  revealAtMs: number[];        // 問題文の各文字（コードポイント）を出す時刻。音声の頭（「問題！」の頭）からの ms
}

/** GM がゲーム中に上書きできる設定 */
type LiveSettings = QuestionSettings;
```

JSON インポート／エクスポートは `QuestionSet` から `id` を除いた形式（`QuestionSetInput`）を使う。

### バリデーション

API 受信時とインポート時に同じ検証を適用する。

- `name` は必須（前後空白を除いて1文字以上）
- `mode` は省略可。`"anagram"`・`"buzzer"`・`"reading"` のどれか。`"anagram"` は保存時に省略する
- `settings` は省略可。指定したキーだけ検証し、残りは既定値で補う。`timerMode` は3モードのいずれか、`timerSeconds` は 0 以上、`maxAttempts` は `null` か 1 以上、`charsPerSecond` は 1〜30 の整数
- `coverImageUrl` / `imageUrl` / `explanationImageUrl` は `/api/images/<key>` か `https://` で始まる 500 文字以内の URL
- `slideBackground` は `#rrggbb`
- `introSlides` は省略可。20件まで。各要素は `heading`（100文字以内）・`body`（1000文字以内）・`imageUrl` のいずれか1つが必須。`heading` / `body` / `prompt` は前後の空白を除いて保存し、空白だけなら無指定として扱う。`introSlides` が空なら保存時に省略する
- `introSlides[].id` が無ければサーバーが UUID を採番する
- `questions[].answers` は空でない文字列の配列（1件以上）
- `questions[].prompt` は `imageUrl` があれば空にできる。画像も出題文もない問題は拒否する（`explanationImageUrl` は出題文の代わりにならない）。`mode: "buzzer"` と `"reading"` では読み上げる文章が要るので、画像があっても `prompt` は必須
- `questions[].audio` は `mode: "buzzer"` と `"reading"` でだけ保存し、アナグラムでは落とす。`url` は `/api/audio/<key>` か `https://` で始まる 500 文字以内。`revealAtMs` は前後の空白を除いた `prompt` の文字数（コードポイント）と同じ長さで、0〜600000 の整数が前の要素以上で並ぶ
- `questions[].genre` は `mode: "buzzer"` でだけ保存し、ほかのモードでは落とす。前後の空白を除いて 1〜30 文字で、空白だけなら無指定として扱う。早押しで `genre` のある問題と無い問題が混ざっていたら拒否する。全問に付けた（ジャンル制の）セットはジャンルが 3 種類以上必要
- `questions[].judgeNote` は `mode: "buzzer"` でだけ保存し、ほかのモードでは落とす。GM の判定用端末にだけ出すメモ。前後の空白を除いて 1〜500 文字（改行可）で、空白だけなら無指定として扱う
- `questions[].id` が無ければサーバーが UUID を採番する

### D1 スキーマ

```sql
CREATE TABLE question_sets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  data TEXT NOT NULL,            -- QuestionSet 全体の JSON（id を含む）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

一覧は `updated_at` の降順で返し、各行から `QuestionSetSummary`（id・名前・表紙 URL・問題数・更新時刻）を作る。

### 画像

- 受け付ける形式は PNG / JPEG / WebP / GIF、5MB まで。キーは `<uuid>.<拡張子>`。
- キーは内容ごとに一意なので、配信時は `Cache-Control: public, max-age=31536000, immutable` を付ける。
- ブラウザはアップロード前に長辺 1600px に縮小する。PNG は透過を保つため PNG のまま、GIF はアニメーションを保つためそのまま、それ以外は JPEG（品質 0.88）にする。縮小不要かつ 1.5MB 未満ならそのまま送る。

### 問読み音声

- 早押しの問読み音声（「問題！」＋間＋問題文の mp3）は画像と同じバケットに置く。mp3 だけ、2MB まで。キーは本文の SHA-256 ＋ `.mp3` なので、同じ音声を何度上げても増えない。配信は画像と同じく長期キャッシュ。
- 音声とタイミング表は quiz-tts の `align`・`publish` が作り、`question-sets/<セット名>.json` の各問に `audio` として書き込む。管理画面ではその JSON をインポートして保存する。

## ルーム状態（Durable Object 内）

```ts
interface EngineState {
  roomCode: string;            // 6文字。紛らわしい文字（0/O/1/I）を除いた英大文字と数字
  phase: "lobby" | "intro" | "question" | "questionResult" | "finalResult" | "genreSelect";
  questionSet: QuestionSet | null;   // 開始時に D1 から読み込んだコピー
  currentIndex: number;
  introIndex: number;          // intro 中のスライド。0 がタイトル、1..n が introSlides[n-1]
  carryOverScores: boolean;
  questionStartedAt: number | null;
  deadlineAt: number | null;   // 締切時刻 (UNIX ms)。afterFirstCorrect では最初の正解時に設定
  participants: Record<string, Participant>;
  answers: Answer[];
  settingsOverride: Partial<LiveSettings>;   // GM のライブ設定。ゲームをまたいで保持
  buzzer: BuzzerState | null;  // 早押し・問読みモードで出題中のみ。それ以外は null
  asked: number[];             // 出題した問題の位置（出題順）。ジャンル制で未出題を数えるのに使う
  genrePick: { pickerId: string } | null;   // genreSelect 中だけ。選ぶ人の参加者 ID
  randomGenre: boolean;        // 今の問題をサーバーがランダムで決めたか
}

/** 早押し・問読みモードの出題中の状態（問読みでは読み上げの進み具合だけを使い、queue・lockedOut・sittingOut は空のまま） */
interface BuzzerState {
  status: "ready" | "reading" | "paused";
  readingStartedAt: number | null;  // reading のとき、今の区間を読み始めたサーバー時刻 (UNIX ms)
  revealedChars: number;            // 区間の起点。止めたときまでに表示済みの文字数（コードポイント単位）
  positionMs: number;               // 区間の起点での問読み音声の再生位置 (ms)。音声付きの問題でだけ使う
  queue: string[];                  // 早押しキュー（参加者 ID、サーバー受信順）。先頭が回答中
  lockedOut: string[];              // この問題で不正解になり、押せなくなった参加者 ID
  sittingOut: string[];             // ジャンル制で、この問題を見送る参加者 ID（出題中に得意ジャンルを決めた人）
}

interface Participant {
  id: string;                  // 参加者トークンと紐付く
  nickname: string;
  score: number;
  connected: boolean;
  specialties?: string[];      // ジャンル制の得意ジャンル（2 つ。残りが少ないときはその数）。未選択は無し
}

interface Answer {
  questionIndex: number;
  participantId: string;
  text: string;                // 正規化前の原文
  correct: boolean;
  submittedAt: number;         // サーバー受信時刻 (UNIX ms)
  correctRank: number | null;  // 正解者の何番目か
  points?: number;             // 回答時に実際に加減した点数。設定をゲーム中に変えても結果表示を変えない
  multiplier?: number;         // 得意ジャンル以外の正解で掛けた倍率（ジャンル制のみ。2）
}
```

Durable Object の SQLite には次を保存する。

| テーブル | 内容 |
|---|---|
| `kv` | `snapshot`（`EngineState` の JSON）、`gmToken`、`judgeToken`（判定用端末のトークン。ルームに 1 つ）、`judgePair`（ペアリングコードと有効期限の JSON `{ code, expiresAt }`。1 回使うと消す）、`alarmKind`（`deadline` か `cleanup`） |
| `tokens` | 参加者トークン → 参加者 ID |

状態を変更するたびにスナップショットを書き戻し、オブジェクト起動時に復元する。旧スナップショットに `buzzer` が無ければ `null`、`buzzer.positionMs` が無ければ 0、`buzzer.sittingOut` が無ければ `[]`、`asked` が無ければ `[]`、`genrePick` が無ければ `null`、`randomGenre` が無ければ `false` として復元する。ゲーム開始で `asked`・`genrePick`・`randomGenre` と全員の `specialties` を消す。早押しの正解・不正解も `answers` に `text: ""` で記録する（正解は `correctRank: 1`、`points: basePoints`。不正解は `points: −wrongPenalty`）。
