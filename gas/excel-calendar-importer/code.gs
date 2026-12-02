/**
 * 年間行事予定インポーター（GAS Web アプリ）バックエンド
 *
 * 画面（index.html）から受け取ったファイル（Base64）を Gemini API (gemini-3.8-flash) に直接渡し、
 * 整形された CSV テキストの生成と Google カレンダーへの一括登録を行います。
 */

/**
 * モック切替フラグ
 * true: モック動作 / false: Gemini API（gemini-3.8-flash）実連携
 */
const MOCK_MODE = false;

/**
 * 使用する Gemini モデル名（要件定義書準拠）
 */
const GEMINI_MODEL = 'gemini-3.8-flash';

/**
 * Web アプリの GET リクエストハンドラー
 * アクセス時に index.html を画面として返却します。
 *
 * @returns {GoogleAppsScript.HTML.HtmlOutput} 画面 HTML
 */
function doGet() {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('年間行事予定インポーター')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * 年間行事予定の取り込み処理エントリポイント
 * 画面側（index.html）の google.script.run から呼び出されます。
 *
 * 想定外の例外が発生しても画面側でエラーメッセージを表示できるよう、
 * 処理全体を try...catch で囲み、統一フォーマットのオブジェクトを返却します。
 *
 * @param {Object} payload - 画面から送信される入力データ
 * @param {string} payload.passcode - 画面で入力された簡易パスコード
 * @param {string} payload.calendarId - 登録先 Google カレンダー ID
 * @param {string} [payload.fileBase64] - アップロードされたファイル本体の Base64 文字列
 * @param {string} [payload.mimeType] - アップロードされたファイルの MIME タイプ
 * @param {string} [payload.fileName] - アップロードされたファイル名
 * @param {Array<Array<*>>} [payload.sheetData] - （テスト/互換用）二次元配列データ
 * @returns {Object} 処理結果サマリー（success, message, csvText, summary, registeredEvents, errors）
 */
function importCalendarEvents(payload) {
  try {
    // 1. リクエストデータ（payload）の基本チェック
    if (!payload || typeof payload !== 'object') {
      return buildErrorResponse('リクエストデータが不正です。', ['payload is missing or invalid']);
    }

    // 2. 簡易パスコード検証
    // 機密情報をコードに直書きしないため、GAS のスクリプトプロパティ（APP_PASSCODE）から取得する。
    // ※ 開発初期のテスト用フォールバックとして 'test0000' を設定しているが、本番デプロイ前に必ずプロパティを設定すること。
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

    // 3. 登録先カレンダー ID・入力ファイルデータのチェック
    const calendarId = typeof payload.calendarId === 'string' ? payload.calendarId.trim() : '';
    if (!calendarId) {
      return buildErrorResponse('登録先 Google カレンダー ID を指定してください。', ['calendarId is required']);
    }

    const cleanBase64 = extractPureBase64(payload.fileBase64);
    const sheetData = Array.isArray(payload.sheetData) ? payload.sheetData : [];
    if (!cleanBase64 && sheetData.length === 0) {
      return buildErrorResponse(
        'ファイルデータが見つかりませんでした。ファイルを選択して再度お試しください。',
        ['fileBase64 and sheetData are empty']
      );
    }

    const fileName = typeof payload.fileName === 'string' ? payload.fileName.trim() : '';
    const resolvedMimeType = resolveMimeType(payload.mimeType, fileName);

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

    // 5. Gemini API（またはモック）による CSV 変換＆予定抽出
    const extracted = MOCK_MODE
      ? createMockExtractedResult()
      : extractEventsWithGemini(
          {
            fileBase64: cleanBase64,
            mimeType: resolvedMimeType,
            fileName: fileName,
            sheetData: sheetData
          },
          geminiApiKey
        );

    const eventsToRegister = extracted.events;
    const csvText = extracted.csvText;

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

    const modeLabel = MOCK_MODE ? 'モック疎通成功' : 'AI抽出・CSV変換完了';
    const sourceLabel = fileName || 'サンプルデータ';
    return {
      success: errors.length === 0,
      message:
        errors.length === 0
          ? `予定の登録が完了しました（対象: ${sourceLabel} / ${modeLabel}）。`
          : '一部の予定登録に失敗しました。エラー詳細を確認してください。',
      csvText: csvText,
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
 * Gemini API (gemini-3.8-flash / v1beta) を呼び出し、
 * アップロードされたファイルを解析して「整形済み CSV 文字列」と「予定配列」の両方を抽出する
 *
 * @param {Object} inputData - 入力ファイルまたはテスト用配列
 * @param {string} inputData.fileBase64 - Base64 エンコード済みファイル本体
 * @param {string} inputData.mimeType - ファイルの MIME タイプ
 * @param {string} inputData.fileName - ファイル名
 * @param {Array<Array<*>>} inputData.sheetData - テスト用二次元配列
 * @param {string} apiKey - スクリプトプロパティから取得した Gemini API キー
 * @returns {{ csvText: string, events: Array<Object> }} CSV 文字列と予定配列
 */
function extractEventsWithGemini(inputData, apiKey) {
  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    GEMINI_MODEL +
    ':generateContent';

  const currentYear = new Date().getFullYear();
  const prompt = [
    'あなたは学校の年間行事予定ファイルを解析するアシスタントです。',
    '添付されたデータ（Excel/CSV/PDF等）の内容を正確に読み取り、Googleカレンダー登録用の予定データと、整理されたCSV文字列の両方を生成してください。',
    '',
    '【ルール】',
    '- 年が省略されている場合（例: "4/8"）は、原則として ' + currentYear + ' 年度（4月〜翌年3月）として YYYY-MM-DD 形式に変換すること。',
    '- タイトルが空の行や、単なる見出し行（「月」「行事」など）は除外すること。',
    '- 元のファイルを綺麗に正規化した UTF-8 CSV 文字列を csvText に出力すること（1行目はヘッダー: 開始日,終了日,行事名,終日フラグ,備考）。',
    '- CSV セル内にカンマや改行が含まれる場合はダブルクォーテーションで囲むこと。',
    '- 必ず以下の JSON オブジェクト形式のみを出力すること。',
    '',
    '【出力JSON形式】',
    '{',
    '  "csvText": "開始日,終了日,行事名,終日フラグ,備考\\n2026-04-08,2026-04-08,始業式,true,全学年",',
    '  "events": [',
    '    {',
    '      "title": "行事名（文字列）",',
    '      "startDate": "YYYY-MM-DD",',
    '      "endDate": "YYYY-MM-DD",',
    '      "isAllDay": true,',
    '      "description": "対象学年や備考など（なければ空文字）"',
    '    }',
    '  ]',
    '}'
  ].join('\n');

  // inlineData（ファイル直接送信）またはテキスト配列のどちらかで parts を組み立てる
  const parts = [];
  if (inputData.fileBase64) {
    parts.push({
      inlineData: {
        mimeType: inputData.mimeType,
        data: inputData.fileBase64
      }
    });
    parts.push({ text: prompt });
  } else {
    parts.push({
      text: prompt + '\n\n【解析対象データ（二次元配列JSON）】\n' + JSON.stringify(inputData.sheetData)
    });
  }

  const requestBody = {
    contents: [{ parts: parts }],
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
  const responseText = response.getContentText('UTF-8');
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

  const result = JSON.parse(aiText);

  // 配列のみ返された場合のフォールバック対応
  if (Array.isArray(result)) {
    return {
      csvText: buildCsvFromEvents(result),
      events: result
    };
  }

  if (!result || !Array.isArray(result.events)) {
    throw new Error('Gemini API の応答に events 配列が含まれていません。');
  }

  return {
    csvText: typeof result.csvText === 'string' && result.csvText ? result.csvText : buildCsvFromEvents(result.events),
    events: result.events
  };
}

/**
 * Data URL（"data:...;base64,XXXX"）から純粋な Base64 部分だけを抽出する
 *
 * @param {string} rawBase64 - 画面から受け取った Base64 または Data URL 文字列
 * @returns {string} 純粋な Base64 文字列（無効時は空文字）
 */
function extractPureBase64(rawBase64) {
  if (typeof rawBase64 !== 'string') return '';
  const trimmed = rawBase64.trim();
  if (!trimmed) return '';
  const commaIdx = trimmed.indexOf(',');
  if (trimmed.indexOf('data:') === 0 && commaIdx !== -1) {
    return trimmed.slice(commaIdx + 1);
  }
  return trimmed;
}

/**
 * ファイル名やブラウザ判定値から Gemini API 用の正確な MIME タイプを決定する
 * ブラウザ環境によって .xlsx 等の file.type が空や application/octet-stream になるのを防ぐ
 *
 * @param {string} mimeType - クライアントから送信された MIME タイプ
 * @param {string} fileName - 元のファイル名
 * @returns {string} Gemini API へ渡す MIME タイプ
 */
function resolveMimeType(mimeType, fileName) {
  const lowerName = (fileName || '').toLowerCase();
  if (lowerName.endsWith('.xlsx')) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  if (lowerName.endsWith('.xls')) {
    return 'application/vnd.ms-excel';
  }
  if (lowerName.endsWith('.ods')) {
    return 'application/vnd.oasis.opendocument.spreadsheet';
  }
  if (lowerName.endsWith('.csv')) {
    return 'text/csv';
  }
  if (lowerName.endsWith('.tsv') || lowerName.endsWith('.txt')) {
    return 'text/plain';
  }
  if (lowerName.endsWith('.pdf')) {
    return 'application/pdf';
  }
  if (typeof mimeType === 'string' && mimeType.trim() && mimeType !== 'application/octet-stream') {
    return mimeType.trim();
  }
  return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
}

/**
 * 予定オブジェクト配列からフォールバック用 CSV 文字列を生成する
 *
 * @param {Array<Object>} events - 予定配列
 * @returns {string} CSV 文字列
 */
function buildCsvFromEvents(events) {
  const header = '開始日,終了日,行事名,終日フラグ,備考';
  const rows = events.map(function (ev) {
    const start = ev.startDate instanceof Date ? Utilities.formatDate(ev.startDate, 'Asia/Tokyo', 'yyyy-MM-dd') : (ev.startDate || '');
    const end = ev.endDate instanceof Date ? Utilities.formatDate(ev.endDate, 'Asia/Tokyo', 'yyyy-MM-dd') : (ev.endDate || start);
    const cols = [start, end, ev.title || '', ev.isAllDay !== false ? 'true' : 'false', ev.description || ''];
    return cols
      .map(function (col) {
        const s = String(col);
        return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      })
      .join(',');
  });
  return [header].concat(rows).join('\n');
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

/**
 * 疎通テスト用のモック抽出結果を生成する
 *
 * @returns {{ csvText: string, events: Array<Object> }} モックの CSV 文字列と予定配列
 */
function createMockExtractedResult() {
  const year = new Date().getFullYear();
  const events = [
    {
      title: '【疎通テスト】始業式',
      startDate: new Date(year, 3, 8),
      isAllDay: true
    },
    {
      title: '【疎通テスト】新入生対面式',
      startDate: new Date(year, 3, 9),
      isAllDay: true
    }
  ];
  return {
    csvText: buildCsvFromEvents(events),
    events: events
  };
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
    csvText: '',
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
