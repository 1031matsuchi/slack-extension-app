# Bot 班（メンバー C・D）開発進め方プラン

- **対象サブシステム**: Slack 予定登録 Bot（`apps/message-calendar-bot/`）
- **参照すべき要件定義書**: [`docs/specs/message-calendar-bot-requirements.md`](../specs/message-calendar-bot-requirements.md)
- **採用モデル・UI 方針**: `gemini-3.5-flash-lite`（日常開発は `MOCK_GEMINI=true`、タイムアウト制御あり）、GUI ファースト（スラッシュコマンド禁止）、DB 管理の複数共有カレンダー＋既定設定・`✅` 付与・重複登録防止・類似予定確認・Slack 上での予定削除＆削除依頼モーダル

---

## 1. メンバー別 担当ファイル分担（コンフリクト防止）

リスナー（Slack とのやり取り）とサービス（AI・カレンダー・DB ロジック）を明確に分離します。

| 担当 | 担当ディレクトリ | 担当領域 |
| :--- | :--- | :--- |
| **メンバー C** | `apps/message-calendar-bot/listeners/`<br>`apps/message-calendar-bot/manifest.json`<br>`tests/message-calendar-bot/`（リスナーテスト） | `📅`/`📆`/`🗓️` リアクション検知（`reaction-added.js`）、カレンダー選択・類似予定確認・予定削除・削除依頼ボタン（`actions/`）、削除依頼モーダル（`views/`）、`✅` スタンプ付与、スレッド返信 |
| **メンバー D** | `apps/message-calendar-bot/services/`<br>`tests/message-calendar-bot/`（サービステスト） | `lib/gemini.js` 呼び出し（プロンプト・JSON 検証・キーワード抽出）、`lib/google-calendar.js` 連携（複数共有カレンダー・既定自動登録・類似予定検索）、重複登録チェック、削除権限チェック（登録者本人 / Primary Owner） |

---

## 2. ステップ別 進め方

### Step 0：ローカル環境準備 ＆ 未確定事項（TBD）の確定（完了済み）
1. **ローカル環境のセットアップ・最新同期**（詳細は [`README.md`](../../README.md) 第 4 章参照）:
   - `npm install`、XAMPP MySQL 起動、`npx prisma migrate deploy --config prisma7.config.ts`、`npx prisma generate --config prisma7.config.ts`
   - 自分専用の個人テスト用 Slack App（Socket Mode）を作成し、`.env` に `MESSAGE_CALENDAR_BOT_BOT_TOKEN` / `MESSAGE_CALENDAR_BOT_APP_TOKEN` を設定（※ OAuth 用 `*_CLIENT_ID` 等は `YOUR_...` のままにする）。
   - `.env` に **`MOCK_GEMINI=true`** およびタイムアウト設定（`GEMINI_TIMEOUT_MS=30000`, `GEMINI_MAX_ATTEMPTS=2`, `GOOGLE_API_TIMEOUT_MS=20000`）を設定し、`npm run dev` で起動することを確認する。
2. **メンバー C・D ＋ リーダーでの TBD 確定**（[`docs/specs/message-calendar-bot-requirements.md`](../specs/message-calendar-bot-requirements.md) へ反映済み）：
   - [x] 複数共有カレンダーの DB 物理設計（`WorkspaceCalendar` / `CalendarEventRegistration` を `20261127120000_message_calendar_bot` で追加済み・旧単一設定へのフォールバック廃止）
   - [x] Gemini へ渡すプロンプトと抽出 JSON スキーマ（`event-extraction.js` に実装済み：`title` / 日時 / `location` / `description` / `keywords`）
   - [x] カレンダー選択・既定自動登録・類似予定確認・完了通知・削除・削除依頼モーダルの UI と文面
   - [x] 同一メッセージ重複判定キー（`workspaceId` + `channelId` + `messageTs` かつ `status='registered'` または `✅`）と削除後の再登録仕様

### Step 1：MVP ＋ 類似予定確認・削除依頼の実装と単体テスト（PR #11 で完了済み）
以下は PR #11 で実装および単体テスト（`tests/message-calendar-bot/`, `tests/lib/`）が完了しています。
- [x] **AI 抽出・登録サービス（`services/`）**: `event-extraction.js`（基準日解釈・日付照合・リトライ/タイムアウト制御）、`registration-service.js`（同時実行ロック・既定カレンダー自動登録・類似予定確認・削除権限チェック・削除依頼モーダル処理）。
- [x] **Slack リスナー（`listeners/`）**: `reaction-added.js`、`actions/calendar-actions.js`、`views/delete-request.js`、App Home 共有カレンダー管理 UI（`lib/slack-setup-ui.js`）。
- [x] **単体テスト**: `npm test` 全件 PASS を確認済み。

### Step 2：新設定での実連携・結合動作確認（現在のフェーズ）
1. `.env` を `MOCK_GEMINI=false` に変更し、開発用無料枠の `GEMINI_API_KEY`・`GEMINI_MODEL=gemini-3.5-flash-lite`・各種タイムアウト設定を有効にする。
2. **完全な架空のイベント告知メッセージ**（例：「来週金曜 15時から架空テスト会議を行います 場所：会議室A」）を使い、テスト用 Slack ワークスペースで以下を一通り結合検証する：
   - [ ] App Home からの共有カレンダー追加・編集・既定切替・削除
   - [ ] 既定カレンダー設定時の自動登録 vs 未設定（複数件）時のボタン選択
   - [ ] 同一メッセージへの再リアクション時の案内表示（無言にならないこと）
   - [ ] 類似予定（時間重複・キーワード一致）の検知と「前のを削除して登録」「このまま登録」「登録しない」の挙動
   - [ ] 登録者本人／Primary Owner による削除、および別ユーザーからの削除依頼モーダル送信
   - [ ] タイムアウト時・カレンダー未設定時・予定なしメッセージ時のスレッド案内文

> [!CAUTION]
> **無料枠 API キーでの検証時は、本物の学内連絡メッセージや生徒・教員の実名を含む投稿を絶対に入力しないでください。**

### Step 3：仕上げ ＆ 本番 OAuth 配布準備
- [ ] 不要な初期雛形（`apps/message-calendar-bot/listeners/messages/sample-message.js` 等）の存廃確認・整理。
- [ ] 本番 OAuth 配布モードでのインストール直後ウェルカム DM（「初期設定をはじめる」→ 共有カレンダー追加モーダル）と App Home 表示の最終確認。

---

## 3. 実装・PR 提出時の必須チェックリスト（`add-slack-listener` 準拠）

PR を出す前に、以下を必ず確認してください（詳細：[`.agents/skills/add-slack-listener/SKILL.md`](../../.agents/skills/add-slack-listener/SKILL.md)）：

- [ ] **ファイル命名**: すべてケバブケース（例：`select-calendar.js`）。
- [ ] **入口での `workspaceId` 変換**: Slack の `context?.teamId` / `body?.team?.id` をリスナー入口で `workspaceId` として受け取り、サービス層には `workspaceId` のみ渡しているか。
- [ ] **例外隔離と 3 秒ルール**: すべてのリスナーが `try...catch` + `logger.error(error)` で囲まれ、`actions` / `views` の冒頭で `await ack()` を呼んでいるか。
- [ ] **初学者向けコメント**: 処理の意図や JSDoc コメントを記載しているか。
- [ ] **Manifest 同期**: 追加したスコープ・イベント（例：`reactions:write` 等）を `apps/message-calendar-bot/manifest.json` および `apps/message-calendar-bot/index.js` の `SCOPES` に反映しているか。
- [ ] **単体テスト**: 正常系・異常系（例外時に `logger.error` が呼ばれること）の両方を `tests/message-calendar-bot/` に追加したか。
- [ ] **完了ゲート**: 変更ファイルの Biome チェックがエラー 0 件、かつ `npm test` が全件 PASS すること。
- [ ] **バディチェック**: ペアの相手（C ↔ D）の確認後にリーダーへ PR レビューを依頼したか。
