# 個別要件定義書：年間行事予定インポーター（GAS Web アプリ）

- **対象サブシステム**: `gas/excel-calendar-importer/`
- **親文書**: [`REQUIREMENTS.md`](REQUIREMENTS.md)

---

## 1. 目的と位置づけ

年度初め等に配布される年間行事予定の Excel ファイル（表記揺れを含む）をブラウザからアップロードし、AI（Gemini）で予定情報を抽出して **複数の校内共有 Google カレンダー** へ一括登録するための独立した Web アプリケーションです。

---

## 2. 確定している方針・要件

| 項目 | 確定内容 |
| :--- | :--- |
| **実行基盤・配置** | Google Apps Script（GAS）Web アプリとして実装し、本リポジトリの `gas/excel-calendar-importer/` 配下にモノレポ同居する。 |
| **公開・認証方式（案B）** | チーム共通 Google アカウント（`akitacore.stamina@gmail.com`）で **「自分として実行」** 形式でデプロイし、アプリ画面側で **簡易パスコード認証** を行う。 |
| **登録先カレンダー** | 年度替わりやグループ切り替えに対応した **複数の校内共有 Google カレンダー** を対象とする（個人マイカレンダーは対象外）。 |
| **AI モデル方針** | **`gemini-3.8-flash`** を採用（思考レベル `thinkingLevel` を `minimal` または `low` に制御）。開発検証時に無料枠キーを使う場合は架空データのみ使用し、実データ入力は厳禁とする。 |
| **登録後の修正運用** | 取り込み後の予定変更・削除は原則として Google カレンダー上で手動修正する（Excel 再取り込みによる上書き機能は設けない）。 |

---

## 3. 業務フロー

1. 予定管理者が GAS Web アプリの URL を開き、簡易パスコードを入力して認証する。
2. 登録先の校内共有 Google カレンダーを選択し、年間行事予定 Excel ファイルをアップロードする。
3. システムが Excel 内容を AI で解析し、抽出された予定を対象カレンダーへ一括登録する。
4. 登録完了（およびエラー有無）の結果サマリーを画面に表示する。

---

## 4. 詳細仕様合意事項（Step 0 確定内容）

GAS 班（メンバー A・B）の要件確定に基づく詳細仕様およびフロント・サーバー間インターフェース定義です。

1. **対象ファイル・入力形式の前提**:
   - Excel（`.xlsx` / `.xls` / `.ods`）、`.csv`、`.pdf` 等を対象とし、最大ファイルサイズ上限は **5MB** とします。
   - ブラウザ側では文字化けの原因となるクライアントパースを行わず、ファイルを **Base64 文字列（＋MIME タイプ）のまま** サーバーへ送信し、Gemini API（`gemini-3.8-flash`）のドキュメント直接読込機能（`inlineData`）で解析・CSV 整形・予定抽出を行います。
2. **登録前プレビュー・手動修正画面の有無**:
   - MVP（Step 1〜2）では操作をシンプルに保つため、**「アップロード → 一括登録 → 結果サマリー表示（成功件数・失敗件数・エラー詳細）」** のフローを採用します。
   - 登録後の個別修正は基本方針通り Google カレンダー側で行います。
3. **カレンダー選択肢の管理方法**:
   - 画面の入力欄（または今後追加するプルダウン）から登録先の Google カレンダー ID を指定します。
4. **フロント（`index.html`）とサーバー（`code.gs`）のインターフェース契約**:
   - **呼び出し関数名**: `importCalendarEvents(payload)`
   - **引数（`payload`）**:
     ```javascript
     {
       passcode: "string",           // 簡易パスコード
       calendarId: "string",         // 登録先 Google カレンダー ID
       fileBase64: "string",         // ファイル本体の Base64 文字列
       mimeType: "string",           // ファイルの MIME タイプ（例: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet）
       fileName: "string"            // 元のファイル名（例: schedule.xlsx）
     }
     ```
   - **戻り値**:
     ```javascript
     {
       success: true,                // 全体処理の成否 (boolean)
       message: "string",            // 画面表示用メッセージ
       csvText: "開始日,終了日,行事名,終日フラグ,備考\n...", // Gemini が整形した UTF-8 CSV 文字列
       summary: {
         total: 2,                   // 対象予定件数
         successCount: 2,            // 登録成功件数
         failedCount: 0              // 登録失敗件数
       },
       registeredEvents: [           // 登録成功した予定一覧
         { title: "始業式", startDate: "2026-04-08" }
       ],
       errors: [                     // 失敗した予定・エラー詳細一覧
         { title: "行事名", reason: "エラー理由" }
       ]
     }
     ```
