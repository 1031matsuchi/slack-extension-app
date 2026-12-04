/**
 * 年間行事予定インポーター（GAS Web アプリ）バックエンド
 *
 * 画面（aa.html）から受け取ったファイル（Base64）を Gemini API (gemini-3.8-flash) に直接渡し、
 * 整形された CSV テキストの生成・登録前重複チェック・Google カレンダーへの一括登録を行います。
 */

/**
 * 使用する Gemini モデル名（要件定義書準拠）
 */
const GEMINI_MODEL = 'gemini-3.8-flash';

/**
 * Web アプリの GET リクエストハンドラー
 * アクセス時に aa.html を画面として返却します。
 *
 * @returns {GoogleAppsScript.HTML.HtmlOutput} 画面 HTML
 */
function doGet() {
  return HtmlService.createHtmlOutputFromFile('aa')
    .setTitle('行事予定カレンダー自動登録')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * スクリプトプロパティの APP_PASSCODE と入力パスコードを照合する共通ヘルパー
 *
 * @param {string} passcode - 画面で入力された簡易パスコード
 * @returns {{ ok: boolean, props: GoogleAppsScript.Properties.Properties, message?: string, reason?: string }}
 */
function verifyPasscode(passcode) {
  const props = PropertiesService.getScriptProperties();
  const expectedPasscode = props.getProperty('APP_PASSCODE');
  if (!expectedPasscode) {
    return {
      ok: false,
      props: props,
      message: 'スクリプトプロパティに APP_PASSCODE が設定されていません。',
      reason: 'APP_PASSCODE is missing'
    };
  }
  if (!passcode || String(passcode).trim() !== expectedPasscode) {
    return {
      ok: false,
      props: props,
      message: 'パスコードが正しくありません。',
      reason: 'Invalid passcode'
    };
  }
  return { ok: true, props: props };
}

/**
 * パスコード認証後、実行アカウントがアクセス可能な Google カレンダー一覧を返却する
 * 画面側（aa.html）のプルダウン選択肢として使用する。
 *
 * @param {string} passcode - 画面で入力された簡易パスコード
 * @returns {{ success: boolean, message: string, calendars: Array<{ id: string, name: string, isPrimary: boolean }> }}
 */
function getAvailableCalendars(passcode) {
  try {
    const auth = verifyPasscode(passcode);
    if (!auth.ok) {
      return {
        success: false,
        message: auth.message,
        calendars: []
      };
    }

    const allCalendars = CalendarApp.getAllCalendars() || [];
    const calendars = allCalendars.map(function (cal) {
      const isPrimary = typeof cal.isMyPrimaryCalendar === 'function' ? cal.isMyPrimaryCalendar() : false;
      return {
        id: cal.getId(),
        name: cal.getName() || cal.getId(),
        isPrimary: isPrimary
      };
    });

    // 共有カレンダー（isPrimary: false）を先に、マイカレンダーを後ろに並べる
    calendars.sort(function (a, b) {
      if (a.isPrimary !== b.isPrimary) {
        return a.isPrimary ? 1 : -1;
      }
      return a.name.localeCompare(b.name, 'ja');
    });

    return {
      success: true,
      message: `カレンダーを ${calendars.length} 件取得しました。登録先を選択してください。`,
      calendars: calendars
    };
  } catch (error) {
    return {
      success: false,
      message: 'カレンダー一覧の取得に失敗しました: ' + error.message,
      calendars: []
    };
  }
}

/**
 * 年間行事予定の取り込み・重複チェック処理エントリポイント
 * 画面側（aa.html）の google.script.run から呼び出されます。
 *
 * - checkOnly: true の場合はカレンダーへ登録せず、重複チェック結果のメッセージ・重複一覧・抽出予定を返却します。
 * - checkOnly: false（既定）の場合は登録前に重複チェックを行い、確認済みの予定を登録します。
 *
 * @param {Object} payload - 画面から送信される入力データ
 * @param {string} payload.passcode - 画面で入力された簡易パスコード
 * @param {string} payload.calendarId - 登録先 Google カレンダー ID
 * @param {string} [payload.fileBase64] - アップロードされたファイル本体の Base64 文字列
 * @param {string} [payload.mimeType] - アップロードされたファイルの MIME タイプ
 * @param {string} [payload.fileName] - アップロードされたファイル名
 * @param {Array<Object>} [payload.events] - （再解析スキップ用）画面で確認・編集済みの予定配列
 * @param {string} [payload.csvText] - （再解析スキップ用）事前生成済みの CSV 文字列
 * @param {boolean} [payload.checkOnly=false] - true のとき登録前重複チェックのみ実施
 * @param {boolean} [payload.skipDuplicates=true] - true のとき重複予定をスキップして登録
 * @returns {Object} 処理結果サマリー（success, checkedOnly, hasDuplicates, message, csvText, extractedEvents, duplicates, summary, registeredEvents, errors）
 */
function importCalendarEvents(payload) {
  try {
    // 1. リクエストデータ（payload）の基本チェック
    if (!payload || typeof payload !== 'object') {
      return buildErrorResponse('リクエストデータが不正です。', ['payload is missing or invalid']);
    }

    const checkOnly = Boolean(payload.checkOnly);
    const skipDuplicates = payload.skipDuplicates !== false;

    // 2. 簡易パスコード検証（スクリプトプロパティ APP_PASSCODE の設定必須）
    const auth = verifyPasscode(payload.passcode);
    if (!auth.ok) {
      return buildErrorResponse(auth.message, [auth.reason]);
    }

    const providedEvents = Array.isArray(payload.events) && payload.events.length > 0 ? payload.events : null;
    const geminiApiKey = auth.props.getProperty('GEMINI_API_KEY');
    if (!providedEvents && !geminiApiKey) {
      return buildErrorResponse(
        'スクリプトプロパティに GEMINI_API_KEY が設定されていません。',
        ['GEMINI_API_KEY is missing']
      );
    }

    // 3. 登録先カレンダー ID・入力データのチェック
    const calendarId = typeof payload.calendarId === 'string' ? payload.calendarId.trim() : '';
    if (!calendarId) {
      return buildErrorResponse('登録先 Google カレンダー ID を指定してください。', ['calendarId is required']);
    }

    const cleanBase64 = extractPureBase64(payload.fileBase64);
    if (!providedEvents && !cleanBase64) {
      return buildErrorResponse(
        'ファイルデータが見つかりませんでした。ファイルを選択して再度お試しください。',
        ['fileBase64 and events are empty']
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

    // 5. Gemini API（または画面で確認・編集済みの予定配列）から予定と CSV を取得
    const extracted = providedEvents
      ? {
          csvText:
            typeof payload.csvText === 'string' && payload.csvText
              ? payload.csvText
              : buildCsvFromEvents(providedEvents),
          events: providedEvents
        }
      : extractEventsWithGemini(
          {
            fileBase64: cleanBase64,
            mimeType: resolvedMimeType
          },
          geminiApiKey
        );

    const rawEvents = extracted.events;
    const csvText = extracted.csvText;

    // 6. 登録前バリデーションと既存カレンダーとの重複チェック
    const checkResult = checkDuplicatesAgainstCalendar(calendar, rawEvents);
    const duplicates = checkResult.duplicates;
    const validEvents = checkResult.validEvents;
    const invalidErrors = checkResult.invalidErrors;

    // 重複行の判定を素早く引けるようマップを作成し、抽出結果へ重複情報（note）を付与する
    const dupMap = {};
    for (let d = 0; d < duplicates.length; d++) {
      const dup = duplicates[d];
      dupMap[dup.startDate + '||' + normalizeEventTitle(dup.title)] = dup;
    }

    // GAS の google.script.run 戻り値に Date オブジェクトを含めると通信エラーになるため、文字列のみで返却する
    const serializableEvents = validEvents.map(function (item) {
      const matchedDup = dupMap[item.startYmd + '||' + item.normTitle];
      return {
        title: item.title,
        startDate: item.startYmd,
        endDate: item.endYmd,
        isAllDay: true,
        description: item.description,
        isDuplicate: Boolean(matchedDup),
        note: matchedDup ? matchedDup.reason : item.description
      };
    });

    // 重複チェックのみモードの場合はカレンダーへ登録せずに結果を返す
    if (checkOnly) {
      const checkMessage = buildDuplicateCheckMessage(duplicates, checkResult.uniqueEvents.length, true);
      return {
        success: invalidErrors.length === 0,
        checkedOnly: true,
        hasDuplicates: duplicates.length > 0,
        message:
          invalidErrors.length === 0
            ? checkMessage
            : checkMessage + '（形式不正が ' + invalidErrors.length + ' 件あります）',
        csvText: csvText,
        extractedEvents: serializableEvents,
        duplicates: duplicates,
        summary: {
          total: rawEvents.length,
          newCount: checkResult.uniqueEvents.length,
          duplicateCount: duplicates.length,
          successCount: 0,
          skippedCount: 0,
          failedCount: invalidErrors.length
        },
        registeredEvents: [],
        errors: invalidErrors
      };
    }

    // 7. 登録実行（skipDuplicates が true なら重複をスキップして新規予定のみ登録）
    const eventsToRegister = skipDuplicates ? checkResult.uniqueEvents : validEvents;
    const skippedCount = skipDuplicates ? duplicates.length : 0;

    const registeredEvents = [];
    const errors = invalidErrors.slice();

    for (let i = 0; i < eventsToRegister.length; i++) {
      const item = eventsToRegister[i];
      try {
        const options = item.description ? { description: item.description } : {};
        if (item.endObj && item.endObj.getTime() > item.startObj.getTime()) {
          // 複数日の終日予定は、終了日が排他仕様のため +1日 した Date を渡す
          const endExclusive = new Date(item.endObj.getFullYear(), item.endObj.getMonth(), item.endObj.getDate() + 1);
          calendar.createAllDayEvent(item.title, item.startObj, endExclusive, options);
        } else {
          calendar.createAllDayEvent(item.title, item.startObj, options);
        }

        registeredEvents.push({
          title: item.title,
          startDate: item.startYmd
        });
      } catch (insertErr) {
        errors.push({
          title: item.title,
          reason: insertErr.message
        });
      }
    }

    const sourceLabel = fileName || '入力データ';
    const baseSuccessMsg =
      errors.length === 0
        ? `予定の登録が完了しました（対象: ${sourceLabel} / 新規登録: ${registeredEvents.length} 件）。`
        : '一部の予定登録に失敗しました。エラー詳細を確認してください。';

    const finalMessage =
      duplicates.length > 0 && errors.length === 0
        ? baseSuccessMsg + ' ' + buildDuplicateCheckMessage(duplicates, registeredEvents.length, false, skipDuplicates)
        : baseSuccessMsg;

    return {
      success: errors.length === 0,
      checkedOnly: false,
      hasDuplicates: duplicates.length > 0,
      message: finalMessage,
      csvText: csvText,
      extractedEvents: serializableEvents,
      duplicates: duplicates,
      summary: {
        total: rawEvents.length,
        newCount: checkResult.uniqueEvents.length,
        duplicateCount: duplicates.length,
        successCount: registeredEvents.length,
        skippedCount: skippedCount,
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
 * 登録前に、対象 Google カレンダーの既存予定および入力データ内の重複をチェックする
 * API コール回数を抑えるため、対象期間の既存予定をループ外で 1 回だけ一括取得して照合します。
 *
 * @param {GoogleAppsScript.Calendar.Calendar} calendar - 対象の Google カレンダー
 * @param {Array<Object>} rawEvents - 抽出された予定リスト
 * @returns {{ validEvents: Array<Object>, uniqueEvents: Array<Object>, duplicates: Array<Object>, invalidErrors: Array<Object> }}
 */
function checkDuplicatesAgainstCalendar(calendar, rawEvents) {
  const validEvents = [];
  const invalidErrors = [];

  let minStart = null;
  let maxEnd = null;

  for (let i = 0; i < rawEvents.length; i++) {
    const ev = rawEvents[i];
    const title = ev && typeof ev.title === 'string' ? ev.title.trim() : '';
    if (!title) {
      invalidErrors.push({ title: '(名称不明)', reason: '予定タイトルが空です' });
      continue;
    }

    const startObj = ev.startDate instanceof Date ? ev.startDate : parseYmdDate(ev.startDate);
    if (!startObj) {
      invalidErrors.push({ title: title, reason: '開始日の形式が不正です: ' + ev.startDate });
      continue;
    }

    const parsedEnd = ev.endDate
      ? ev.endDate instanceof Date
        ? ev.endDate
        : parseYmdDate(ev.endDate)
      : null;
    const endObj = parsedEnd && parsedEnd.getTime() >= startObj.getTime() ? parsedEnd : startObj;

    const startYmd = formatYmd(startObj);
    const endYmd = formatYmd(endObj);

    if (!minStart || startObj.getTime() < minStart.getTime()) {
      minStart = new Date(startObj.getFullYear(), startObj.getMonth(), startObj.getDate());
    }
    if (!maxEnd || endObj.getTime() > maxEnd.getTime()) {
      maxEnd = new Date(endObj.getFullYear(), endObj.getMonth(), endObj.getDate());
    }

    validEvents.push({
      title: title,
      normTitle: normalizeEventTitle(title),
      startObj: startObj,
      endObj: endObj,
      startYmd: startYmd,
      endYmd: endYmd,
      description: ev.description ? String(ev.description) : ''
    });
  }

  // 既存カレンダー上の予定を (日付||正規化タイトル) のマップへ格納
  const existingKeys = {};
  if (minStart && maxEnd && typeof calendar.getEvents === 'function') {
    const maxEndExclusive = new Date(maxEnd.getFullYear(), maxEnd.getMonth(), maxEnd.getDate() + 1);
    const existingEvents = calendar.getEvents(minStart, maxEndExclusive) || [];

    for (let j = 0; j < existingEvents.length; j++) {
      const calEv = existingEvents[j];
      const calTitle = typeof calEv.getTitle === 'function' ? calEv.getTitle() : '';
      const normCalTitle = normalizeEventTitle(calTitle);
      if (!normCalTitle) continue;

      const isAllDay = typeof calEv.isAllDayEvent === 'function' && calEv.isAllDayEvent();
      const evStart =
        isAllDay && typeof calEv.getAllDayStartDate === 'function'
          ? calEv.getAllDayStartDate()
          : calEv.getStartTime();
      const evEnd =
        isAllDay && typeof calEv.getAllDayEndDate === 'function'
          ? calEv.getAllDayEndDate()
          : calEv.getEndTime();

      if (!evStart) continue;

      const dayCursor = new Date(evStart.getFullYear(), evStart.getMonth(), evStart.getDate());
      const endLimit = evEnd ? evEnd.getTime() : dayCursor.getTime() + 1;

      // 複数日予定の各日を登録（無限ループ防止のため最大 366 日で上限）
      for (let d = 0; d < 366; d++) {
        const ymd = formatYmd(dayCursor);
        existingKeys[ymd + '||' + normCalTitle] = true;
        dayCursor.setDate(dayCursor.getDate() + 1);
        if (dayCursor.getTime() >= endLimit) {
          break;
        }
      }
    }
  }

  // 新規予定リストを先頭から確認し、既存カレンダー重複および同一入力内の重複を検出
  const uniqueEvents = [];
  const duplicates = [];
  const seenInputKeys = {};

  for (let k = 0; k < validEvents.length; k++) {
    const item = validEvents[k];
    const spanDays = enumerateSpanYmd(item.startObj, item.endObj);

    let dupSource = null;
    for (let s = 0; s < spanDays.length; s++) {
      const key = spanDays[s] + '||' + item.normTitle;
      if (existingKeys[key]) {
        dupSource = 'calendar';
        break;
      }
      if (seenInputKeys[key]) {
        dupSource = 'input';
        break;
      }
    }

    if (dupSource) {
      duplicates.push({
        title: item.title,
        startDate: item.startYmd,
        endDate: item.endYmd,
        source: dupSource,
        reason:
          dupSource === 'calendar'
            ? `カレンダーに同じ予定「${item.title}」(${item.startYmd}) が既に存在します`
            : `アップロードデータ内に同じ予定「${item.title}」(${item.startYmd}) が重複しています`
      });
    } else {
      for (let s = 0; s < spanDays.length; s++) {
        seenInputKeys[spanDays[s] + '||' + item.normTitle] = true;
      }
      uniqueEvents.push(item);
    }
  }

  return {
    validEvents: validEvents,
    uniqueEvents: uniqueEvents,
    duplicates: duplicates,
    invalidErrors: invalidErrors
  };
}

/**
 * 重複チェック結果のわかりやすい通知メッセージを組み立てる
 *
 * @param {Array<Object>} duplicates - 検出された重複リスト
 * @param {number} targetCount - 新規登録対象（または登録完了）件数
 * @param {boolean} checkedOnly - チェックのみ実行か
 * @param {boolean} [skipped=true] - 重複をスキップしたか
 * @returns {string} 画面表示用メッセージ
 */
function buildDuplicateCheckMessage(duplicates, targetCount, checkedOnly, skipped) {
  if (duplicates.length === 0) {
    return checkedOnly
      ? `✅ 重複チェック完了: 重複する予定はありませんでした（全 ${targetCount} 件を登録できます）。`
      : '';
  }

  const previewItems = duplicates.slice(0, 3).map(function (d) {
    return `[${d.startDate}] ${d.title}`;
  });
  const suffix = duplicates.length > 3 ? ` ほか ${duplicates.length - 3} 件` : '';
  const listText = previewItems.join(', ') + suffix;

  if (checkedOnly) {
    return `⚠️ 重複チェック結果: 重複している予定が ${duplicates.length} 件見つかりました（${listText}）。重複を除いた新規予定は ${targetCount} 件です。`;
  }
  if (skipped !== false) {
    return `⚠️ 重複していた ${duplicates.length} 件は登録をスキップしました（${listText}）。`;
  }
  return `⚠️ 重複していた ${duplicates.length} 件も含めて登録しました（${listText}）。`;
}

/**
 * タイトルの表記揺れ（全角半角スペースや大文字小文字）を吸収して比較用に正規化する
 *
 * @param {string} title - 予定タイトル
 * @returns {string} 正規化後のタイトル
 */
function normalizeEventTitle(title) {
  return String(title || '')
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 開始日から終了日までの YYYY-MM-DD 配列を列挙する（上限 366 日）
 *
 * @param {Date} startObj - 開始日
 * @param {Date} endObj - 終了日
 * @returns {Array<string>} YYYY-MM-DD の配列
 */
function enumerateSpanYmd(startObj, endObj) {
  const days = [];
  const cursor = new Date(startObj.getFullYear(), startObj.getMonth(), startObj.getDate());
  const endTime = endObj.getTime();
  for (let i = 0; i < 366; i++) {
    days.push(formatYmd(cursor));
    if (cursor.getTime() >= endTime) {
      break;
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return days;
}

/**
 * Date オブジェクトを Asia/Tokyo 基準の YYYY-MM-DD 文字列に整形する
 *
 * @param {Date} dateObj - 対象の日付
 * @returns {string} YYYY-MM-DD 形式の文字列
 */
function formatYmd(dateObj) {
  return Utilities.formatDate(dateObj, 'Asia/Tokyo', 'yyyy-MM-dd');
}

/**
 * Gemini API (gemini-3.8-flash / v1beta) を呼び出し、
 * アップロードされたファイルを解析して「整形済み CSV 文字列」と「予定配列」の両方を抽出する
 *
 * @param {Object} inputData - 入力ファイルデータ
 * @param {string} inputData.fileBase64 - Base64 エンコード済みファイル本体
 * @param {string} inputData.mimeType - ファイルの MIME タイプ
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
    '添付されたファイル（Excel/CSV/PDF/画像等）の内容を正確に読み取り、Googleカレンダー登録用の予定データと、整理されたCSV文字列の両方を生成してください。',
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

  const requestBody = {
    contents: [
      {
        parts: [
          {
            inlineData: {
              mimeType: inputData.mimeType,
              data: inputData.fileBase64
            }
          },
          { text: prompt }
        ]
      }
    ],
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
  if (lowerName.endsWith('.png')) {
    return 'image/png';
  }
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lowerName.endsWith('.webp')) {
    return 'image/webp';
  }
  if (typeof mimeType === 'string' && mimeType.trim() && mimeType !== 'application/octet-stream') {
    return mimeType.trim();
  }
  return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
}

/**
 * 予定オブジェクト配列から CSV 文字列を生成する
 *
 * @param {Array<Object>} events - 予定配列
 * @returns {string} CSV 文字列
 */
function buildCsvFromEvents(events) {
  const header = '開始日,終了日,行事名,終日フラグ,備考';
  const rows = events.map(function (ev) {
    const start = ev.startDate instanceof Date ? formatYmd(ev.startDate) : (ev.startDate || '');
    const end = ev.endDate instanceof Date ? formatYmd(ev.endDate) : (ev.endDate || start);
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
 * 共通のエラーレスポンスオブジェクトを生成するヘルパー関数
 *
 * @param {string} message - 画面に表示するエラーメッセージ
 * @param {Array<string>} reasons - エラー詳細理由の配列
 * @returns {Object} 統一フォーマットのエラーレスポンス
 */
function buildErrorResponse(message, reasons) {
  return {
    success: false,
    checkedOnly: false,
    hasDuplicates: false,
    message: message,
    csvText: '',
    extractedEvents: [],
    duplicates: [],
    summary: {
      total: 0,
      newCount: 0,
      duplicateCount: 0,
      successCount: 0,
      skippedCount: 0,
      failedCount: reasons.length
    },
    registeredEvents: [],
    errors: reasons.map(function (reason) {
      return { reason: reason };
    })
  };
}
