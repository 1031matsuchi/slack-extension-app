/**
 * 年間行事予定インポーター（バックエンド
 *
 * Step 1: 固定のモック予定データを用いて、画面（index.html）〜サーバー（code.gs）〜
 * Google カレンダー登録の一気通貫疎通を確認するための実装です。
 */

/**
 * Step 1 用モック切替フラグ
 * ※ Step 2 で Gemini API（gemini-3.8-flash）連携を実装する際に切り替えます。
 */
const MOCK_MODE = true;//falseに変えると本番ロジックに切り替え

/**
 * doGet()関数（画面表示処理）
 * アクセス時に index.html を画面としてかえす
 * 
 * @returns {GoogleAppsScript.HTML.HtmlOutput} 画面 HTML
 */
function doGet() {
  //ファイルを読み込んでブラウザ表示用のオブジェクトを作成して返す
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('年間行事予定インポーター')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * 年間行事予定の取り込み処理
 * 画面側（index.html）の google.script.run から呼び出されます。
 *
 * 想定外の例外が発生しても画面側でエラーメッセージを表示できるよう、
 * 処理全体を try...catch で囲み、統一フォーマットのオブジェクトを返却します。
 *
 * @param {Object} payload - 画面から送信される入力データ
 * @param {string} payload.passcode - 画面で入力された簡易パスコード
 * @param {string} payload.calendarId - 登録先 Google カレンダー ID
 * @param {Array<Array<*>>} [payload.sheetData] - クライアント側で読み取った Excel 先頭シートの二次元配列
 * @returns {Object} 処理結果サマリー（success, message, summary, registeredEvents, errors）
 */
//画面から送られてくるデータを受け取ってカレンダー登録を行う
function importCalendarEvents(payload) {
  try {
    // 1. リクエストデータ（payload）の基本チェック
    if (!payload || typeof payload !== 'object') {
      return buildErrorResponse('リクエストデータが不正です。', ['payload is missing or invalid']);
    }

    // 2. 簡易パスコード検証
    // 機密情報をコードに直書きしないため、GAS のスクリプトプロパティ（APP_PASSCODE）から取得する。
    // ※ 開発初期の疎通テスト用フォールバックとして 'test1234' を設定しているが、本番デプロイ前に必ずプロパティを設定すること。
    const props = PropertiesService.getScriptProperties();
    const expectedPasscode = props.getProperty('APP_PASSCODE') || 'test0000';

    if (!payload.passcode || String(payload.passcode).trim() !== expectedPasscode) {
      return buildErrorResponse('パスコードが正しくありません。', ['Invalid passcode']);
    }

    // 3. 登録先カレンダー ID・Excel データの入力チェック
    const calendarId = typeof payload.calendarId === 'string' ? payload.calendarId.trim() : '';
    if (!calendarId) {
      return buildErrorResponse('登録先 Google カレンダー ID を指定してください。', ['calendarId is required']);
    }

    const sheetData = Array.isArray(payload.sheetData) ? payload.sheetData : [];
    if (sheetData.length === 0) {
      return buildErrorResponse('Excel ファイルから行データを読み取れませんでした。', ['sheetData is empty']);
    }

    // 4. Google カレンダーの取得とアクセス権限の確認
    let calendar;
    try {
      calendar = CalendarApp.getCalendarById(calendarId);
    } catch (calErr) {
      return buildErrorResponse('カレンダー取得中にエラーが発生しました: ' + calErr.message, [calErr.message]);
    }

    if (!calendar) {
      return buildErrorResponse(
        '指定されたカレンダーが見つかりません。カレンダー ID と共有権限を確認してください。',
        ['Calendar not found: ' + calendarId]
      );
    }

    // 5. 予定の抽出（Step 1 では MOCK_MODE で固定ダミー予定を返却）
    const eventsToRegister = MOCK_MODE ? createMockEvents() : [];

    // 6. 抽出した予定を Google カレンダーへ一括登録
    // 1件の登録失敗で全体が止まらないよう、1件ごとに try...catch で隔離する
    const registeredEvents = [];
    const errors = [];

    for (let i = 0; i < eventsToRegister.length; i++) {
      const ev = eventsToRegister[i];
      try {
        if (ev.isAllDay) {
          calendar.createAllDayEvent(ev.title, ev.startDate);
        } else {
          calendar.createEvent(ev.title, ev.startDate, ev.endDate);
        }
        registeredEvents.push({
          title: ev.title,
          startDate: Utilities.formatDate(ev.startDate, 'Asia/Tokyo', 'yyyy-MM-dd')
        });
      } catch (insertErr) {
        errors.push({
          title: ev.title,
          reason: insertErr.message
        });
      }
    }

    return {
      success: errors.length === 0,
      message:
        errors.length === 0
          ? `予定の登録が完了しました（Excel 読取: ${sheetData.length} 行 / モック疎通成功）。`
          : '一部の予定登録に失敗しました。エラー詳細を確認してください。',
      summary: {
        total: eventsToRegister.length,
        successCount: registeredEvents.length,
        failedCount: errors.length
      },
      registeredEvents: registeredEvents,
      errors: errors
    };
  } catch (error) {
    // 想定外のシステム例外を捕捉し、画面側へ安全にエラー内容を返す
    return buildErrorResponse('システムエラーが発生しました: ' + error.message, [error.stack || error.message]);
  }
}

/**
 * Step 1 疎通テスト用のダミー予定データを生成する
 *
 * @returns {Array<Object>} ダミー予定の配列
 */
function createMockEvents() {
  const year = new Date().getFullYear();
  return [
    {
      title: '【疎通テスト】始業式',
      startDate: new Date(year, 3, 8), // 4月8日（JavaScript の月は 0 始まり）
      isAllDay: true
    },
    {
      title: '【疎通テスト】新入生対面式',
      startDate: new Date(year, 3, 9), // 4月9日
      isAllDay: true
    }
  ];
}

/**
 * 共通のエラーレスポンスオブジェクトを生成するヘルパー関数
 *
 * @param {string} message - 画面に表示するエラーメッセージ
 * @param {Array<string>} reasons - エラー詳細理由の配列
 * @returns {Object} 統一フォーマットのエラーレスポンス
 */
function buildErrorResponse(message, reasons) {
  return {
    success: false,
    message: message,
    summary: {
      total: 0,
      successCount: 0,
      failedCount: reasons.length
    },
    registeredEvents: [],
    errors: reasons.map(function (reason) {
      return { reason: reason };
    })
  };
}
