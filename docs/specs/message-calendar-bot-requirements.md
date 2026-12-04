# 個別要件定義書：Slack 予定登録 Bot（`message-calendar-bot`）

- **対象サブシステム**: `apps/message-calendar-bot/`
- **親文書**: [`REQUIREMENTS.md`](REQUIREMENTS.md)

---

## 1. 目的と位置づけ

Slack の日常的なやり取りの中で投稿されたイベント告知や締め切り情報に対し、利用者がリアクションを付与することで AI（Gemini）が予定を抽出し、ワークスペースごとに設定された共有 Google カレンダーへ登録・管理する Slack Bot です。

---

## 2. 確定している方針・要件（MVP：Must）

| 要件ID | 項目 | 確定内容 |
| :--- | :--- | :--- |
| **MC-01** | **起動トリガー** | Slack 投稿に対する `📅` / `📆` リアクション付与（`reaction_added`）を起点とする。 |
| **MC-02** | **AI モデル方針** | **`gemini-3.5-flash-lite`** を採用（環境変数 `GEMINI_MODEL` で切替可能）。日常開発・テスト時は `MOCK_GEMINI=true` で動作させる。 |
| **MC-03** | **登録先カレンダー選択** | 静的ファイル（`config/calendars.json`）管理は不採用とし、**ワークスペース単位で DB 管理されたカレンダー** を対象に、Slack 上のボタン等で登録先を選択できること。 |
| **MC-04** | **重複登録防止・完了表示** | 同一メッセージからの重複登録を防止し、登録完了時には元メッセージへ `✅` スタンプを付与すること。 |
| **MC-05** | **Slack 上での予定削除** | Bot 経由で登録した予定について、**登録者本人またはワークスペース管理者（Primary Owner）** が Slack 上の操作から予定を削除できること（MVP に含む）。 |

---

## 3. 次期フェーズ要件（Should / Could）

- **行事キーワード類似予定検知・削除依頼ワークフロー（旧 `REQ-08`）**:
  - 類似する行事予定がすでに登録されていないかキーワードで検知し、先行登録者へ削除依頼を送るワークフローは MVP 対象外とし、次期フェーズで検討する。

---

## 4. 確定した詳細仕様（Phase 1 確定）

Bot 班（メンバー C・D）にて確定した MVP の詳細仕様を以下に定義します。

### 4.1 複数カレンダーの DB 物理設計（`MC-03`）
- **方針**: 既存の `WorkspaceCalendarConfig`（リマインド通知先チャンネル等）には手を加えず、複数カレンダー管理用の新規テーブル **`WorkspaceCalendar`（`workspace_calendars`）** を作成する（他 Bot `calendar-reminder-bot` への影響を隔離するため）。
- **主なカラム**:
  - `id`（主キー・自動採番）
  - `workspaceId`（Slack ワークスペース ID）
  - `label`（ボタン表示用のわかりやすい名称。例: 「全体」「1年」）
  - `googleCalendarId`（連携先の Google カレンダー ID）
  - `createdAt` / `updatedAt`

### 4.2 Gemini プロンプト・Structured Outputs スキーマ・日時補完ルール（`MC-02`）
- **出力方式**: `@google/genai` の Structured Outputs（`responseMimeType: 'application/json'` ＋ `responseSchema`）を用いて出力構造を固定する。
- **抽出 JSON スキーマ**:

| キー名 | 型 | 必須 | 説明 |
| :--- | :--- | :---: | :--- |
| `hasEvent` | `boolean` | 必須 | メッセージに予定・締切が含まれるか（雑談や日時特定不可なら `false`） |
| `title` | `string \| null` | 予定あり時 | 予定のタイトル |
| `allDay` | `boolean` | 必須 | 時刻指定のない終日予定なら `true`、時刻指定ありなら `false` |
| `date` | `string \| null` | 終日予定時 | 終日予定の開始日（`YYYY-MM-DD`） |
| `endDate` | `string \| null` | 任意 | 複数日にまたがる終日予定の最終日（その日を含む `YYYY-MM-DD`、単日なら `null`） |
| `startDateTime` | `string \| null` | 時間指定時 | 開始日時（ISO 8601・JST: `YYYY-MM-DDTHH:mm:ss+09:00`） |
| `endDateTime` | `string \| null` | 任意 | 終了日時（ISO 8601・JST、記載がなければ `null`） |
| `location` | `string \| null` | 任意 | 場所・教室・会議室・URL など（記載がなければ `null`） |
| `description` | `string \| null` | 任意 | 補足説明・元メッセージの要約 |

- **曖昧な日時（「明日」「来週金曜」等）の補完ルール**:
  1. Slack メッセージの投稿タイムスタンプ（`messageTs`）を日本時間（JST・曜日付き、例: `2026-12-03 (木) 12:00`）に変換し、「基準日時」としてプロンプトに埋め込む。
  2. 年が省略された日付（例: `1/15`）は、基準日時以降で最も近い未来の日付として解釈する。
  3. 開始時刻のみで終了時刻の記載がない場合は `endDateTime: null` とし、プログラム側（`lib/google-calendar.js`）で自動的に開始 +1 時間として補完する。
  4. 時刻の記載がない場合は終日予定（`allDay: true`）とする。複数日にまたがる終日予定は AI に見た目どおりの最終日（例: `12/10〜12/12` なら `endDate: "2026-12-12"`）を出力させ、Google Calendar API 用の排他的終了日（+1 日）への変換は JavaScript 側で行う。
  5. 予定が含まれない、または日時を特定できないメッセージは無理に推測せず `hasEvent: false` を返す。

### 4.3 Slack UI・操作フロー・必要スコープ（`MC-01`, `MC-04`, `MC-05`）
- **対象リアクション名**: `calendar`（📆） / `date`（📅）
- **確認・カレンダー選択 UI**:
  - チャンネル・スレッドを汚さないよう、**リアクションした本人にだけ見えるエフェメラルメッセージ（`chat.postEphemeral`）** で AI の抽出結果（タイトル・日時・場所等）と登録先カレンダー選択ボタン、およびキャンセルボタンを表示する。
  - ワークスペースに登録されているカレンダーが **1 件のみの場合でも必ず確認・選択ボタンを表示** し、誤リアクション防止と AI 抽出内容の目視確認を行う。
- **登録完了・削除 UI**:
  - 選択ボタン押下後、Google カレンダーへ登録し、元メッセージへ `✅`（`white_check_mark`）リアクションを付与する。
  - 確認用エフェメラルメッセージを削除し、**元メッセージのスレッドへ登録完了通知（タイトル・日時・場所・カレンダー名）と「🗑️ 予定を削除」ボタン** を投稿する（登録者本人または管理者が後から削除できるようにするため）。
- **エラー・準正常時の通知（エフェメラル通知）**:
  - 登録済みメッセージへの再リアクション: 「このメッセージはすでにカレンダーへ登録済みです」
  - 予定抽出不可（`hasEvent: false`）: 「メッセージから予定の日時を読み取れませんでした」
  - カレンダー未設定: 「連携先の Google カレンダーが設定されていません。App Home から設定してください」
  - 権限外の削除操作: 「予定を削除できるのは、登録した本人またはワークスペース管理者のみです」
- **追加が必要な Slack Bot スコープ**（`apps/message-calendar-bot/manifest.json` ＆ `index.js`）:
  - `reactions:write`: 登録完了時に元メッセージへ `✅` スタンプを付与するため
  - `users:read`: 予定削除時に操作ユーザーがワークスペース管理者（`is_primary_owner`）か判定するため

### 4.4 重複判定キー・削除後の再登録仕様（`MC-04`, `MC-05`）
- **登録履歴テーブル**: 新規テーブル **`RegisteredCalendarEvent`（`registered_calendar_events`）** を作成し、以下の項目を保持する。
  - `id`, `workspaceId`, `channelId`, `messageTs`, `googleCalendarId`, `googleEventId`, `registeredByUserId`, `deletedAt`, `createdAt`, `updatedAt`
- **重複判定ルール**:
  - `(workspaceId, channelId, messageTs)` が一致し、かつ **`deletedAt IS NULL`**（未削除）のレコードが存在する場合に登録済みと判定して重複登録を防止する。
- **削除と再登録の仕様**:
  - Slack 上から予定を削除する際は、Google カレンダーの予定を削除したうえで、履歴レコードの `deletedAt` に削除日時を記録する（**論理削除**）。
  - **削除後は同じメッセージからの再登録を許可** する（誤登録後に削除してやり直せるようにするため）。
