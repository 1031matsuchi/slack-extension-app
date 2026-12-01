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

const MOCK_MODE = false; // true: モック動作 / false: Gemini API連携
const GEMINI_MODEL = 'gemini-3.8-flash';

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
    const geminiApiKey = props.getProperty('GEMINI_API_KEY');
    if (!MOCK_MODE && !geminiApiKey) {
      return buildErrorResponse(
        'スクリプトプロパティに GEMINI_API_KEY が設定されていません。',
        ['GEMINI_API_KEY is missing']
      );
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

    // 5. 予定の抽出（MOCK_MODE が false の場合は Gemini API で抽出）
    const eventsToRegister = MOCK_MODE
      ? createMockEvents()
      : extractEventsWithGemini(sheetData, geminiApiKey);

    // 6. 抽出した予定を Google カレンダーへ一括登録
    // 1件の登録失敗で全体が止まらないよう、1件ごとに try...catch で隔離する
    const registeredEvents = [];
    const errors = [];

        for (let i = 0; i < eventsToRegister.length; i++) {
      const ev = eventsToRegister[i];
      try {
        const title = typeof ev.title === 'string' ? ev.title.trim() : '';
        if (!title) {
          throw new Error('予定タイトルが空です');
        }

        // Date型（モック）か文字列 "YYYY-MM-DD"（Gemini）かを判定して Date に変換
        const startObj = ev.startDate instanceof Date ? ev.startDate : parseYmdDate(ev.startDate);
        if (!startObj) {
          throw new Error('開始日の形式が不正です: ' + ev.startDate);
        }

        const endObj = ev.endDate
          ? ev.endDate instanceof Date
            ? ev.endDate
            : parseYmdDate(ev.endDate)
          : null;

        const options = ev.description ? { description: String(ev.description) } : {};

        if (endObj && endObj.getTime() > startObj.getTime()) {
          // 複数日の終日予定は、終了日が排他仕様のため +1日 した Date を渡す
          const endExclusive = new Date(endObj.getFullYear(), endObj.getMonth(), endObj.getDate() + 1);
          calendar.createAllDayEvent(title, startObj, endExclusive, options);
        } else {
          calendar.createAllDayEvent(title, startObj, options);
        }

        registeredEvents.push({
          title: title,
          startDate: Utilities.formatDate(startObj, 'Asia/Tokyo', 'yyyy-MM-dd')
        });
      } catch (insertErr) {
        errors.push({
          title: ev && ev.title ? ev.title : '(名称不明)',
          reason: insertErr.message
        });
      }
    }

    const modeLabel = MOCK_MODE ? 'モック疎通成功' : 'AI抽出登録完了';
    return {
      success: errors.length === 0,
      message:
        errors.length === 0
          ? `予定の登録が完了しました（Excel 読取: ${sheetData.length} 行 / ${modeLabel}）。`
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
/**
 * Gemini API (gemini-3.8-flash) を呼び出し、Excel データから予定配列を抽出する
 *
 * @param {Array<Array<*>>} sheetData - Excel 先頭シートの二次元配列
 * @param {string} apiKey - スクリプトプロパティから取得した Gemini API キー
 * @returns {Array<Object>} 抽出された予定データの配列
 */
function extractEventsWithGemini(sheetData, apiKey) {
  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    GEMINI_MODEL +
    ':generateContent';
  const currentYear = new Date().getFullYear();
  const prompt = [
    'あなたは学校の年間行事予定Excelを解析するアシスタントです。',
    '以下の二次元配列データから、Googleカレンダーに登録すべき行事予定をすべて抽出してください。',
    '',
    '【ルール】',
    '- 年が省略されている場合（例: "4/8"）は、原則として ' + currentYear + ' 年度（4月〜翌年3月）として YYYY-MM-DD 形式に変換すること。',
    '- タイトルが空の行や、単なる見出し行（「月」「行事」など）は除外すること。',
    '- 必ず以下のJSON配列形式のみを出力すること。',
    '',
    '【出力JSON形式】',
    '[',
    '  {',
    '    "title": "行事名（文字列）",',
    '    "startDate": "YYYY-MM-DD",',
    '    "endDate": "YYYY-MM-DD",',
    '    "isAllDay": true,',
    '    "description": "対象学年や備考など（なければ空文字）"',
    '  }',
    ']',
    '',
    '【解析対象データ（二次元配列JSON）】',
    JSON.stringify(sheetData)
  ].join('\n');
  const requestBody = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      thinkingConfig: {
        thinkingLevel: 'minimal'
      }
    }
  };
  const response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': apiKey },
    payload: JSON.stringify(requestBody),
    muteHttpExceptions: true
  });
  const statusCode = response.getResponseCode();
  const responseText = response.getContentText();
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error('Gemini API エラー (HTTP ' + statusCode + '): ' + responseText);
  }
  const parsedApiRes = JSON.parse(responseText);
  const aiText =
    parsedApiRes &&
    parsedApiRes.candidates &&
    parsedApiRes.candidates[0] &&
    parsedApiRes.candidates[0].content &&
    parsedApiRes.candidates[0].content.parts &&
    parsedApiRes.candidates[0].content.parts[0] &&
    parsedApiRes.candidates[0].content.parts[0].text;
  if (!aiText) {
    throw new Error('Gemini API から有効なテキストが返却されませんでした。');
  }
  const events = JSON.parse(aiText);
  if (!Array.isArray(events)) {
    throw new Error('Gemini API の応答が配列形式ではありません。');
  }
  return events;
}
/**
 * "YYYY-MM-DD" 文字列を JST ローカルの Date オブジェクトに変換する
 *
 * @param {string} dateStr - "YYYY-MM-DD" 形式の文字列
 * @returns {Date | null} 変換された Date、不正な形式なら null
 */
function parseYmdDate(dateStr) {
  if (typeof dateStr !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}
