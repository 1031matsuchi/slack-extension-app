/**
 * 年間行事予定インポーター（GAS Web アプリ）バックエンド
 *
 * 【全体の処理フロー】
 * 1. doGet()                : ブラウザアクセス時に画面（aa.html）を表示する
 * 2. importCalendarEvents() : 画面から送信されたファイル（Base64）を Gemini API (gemini-3.8-flash) で解析し、
 *                             重複チェック（checkOnly: true）または Google カレンダーへの一括登録（checkOnly: false）を行う
 * 3. getAvailableCalendars(): 登録先カレンダー選択プルダウン用に、アクセス可能なカレンダー一覧を返す
 */

/**
 * 使用する Gemini モデル名（要件定義書準拠）
 * ※ モデル名を一箇所に定義しておくことで、将来のバージョンアップ時にここだけ変更すれば済みます
 */
const GEMINI_MODEL = 'gemini-3.8-flash';

/**
 * Web アプリの GET リクエストハンドラー
 * ユーザーが GAS のウェブアプリ URL にアクセスしたとき、Google 側から自動的に最初に呼ばれます。
 *
 * @returns {GoogleAppsScript.HTML.HtmlOutput} ブラウザに表示する画面 HTML
 */
function doGet() {
  // 'aa' はプロジェクト内の aa.html を指します（拡張子 .html は省略して指定するのが GAS のルールです）
  return HtmlService.createHtmlOutputFromFile('aa')
    .setTitle('行事予定カレンダー自動登録')
    // スマホやタブレットでも文字が小さくならないよう画面幅に合わせるメタタグを追加
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * アクセス中のユーザー（URL を開いている人）が操作可能な Google カレンダー一覧を返却する
 * appsscript.json の executeAs: "USER_ACCESSING" により、実行者自身のカレンダー一覧が取得されます。
 *
 * @returns {{ success: boolean, message: string, accountLabel: string, calendars: Array<{ id: string, name: string, isPrimary: boolean }> }}
 */
function getAvailableCalendars() {
  try {
    // URL を開いているユーザー自身のマイカレンダーと、共有・サブカレンダーを取得する
    const allCalendars = CalendarApp.getAllCalendars() || [];
    const calendars = [];
    let primaryAccountId = '';

    for (let i = 0; i < allCalendars.length; i++) {
      const cal = allCalendars[i];
      const calId = cal.getId();

      // Google 既定の読み取り専用カレンダー（日本の祝日・誕生日など）は登録不可のため一覧から除外する
      if (
        calId &&
        (calId.endsWith('#holiday@group.v.calendar.google.com') ||
          calId.endsWith('#contacts@group.v.calendar.google.com'))
      ) {
        continue;
      }

      // isMyPrimaryCalendar() が true ならアクセス中ユーザー本人のメインカレンダー
      const isPrimary = typeof cal.isMyPrimaryCalendar === 'function' ? cal.isMyPrimaryCalendar() : false;
      if (isPrimary && !primaryAccountId) {
        primaryAccountId = calId;
      }

      calendars.push({
        id: calId,
        name: cal.getName() || calId,
        isPrimary: isPrimary
      });
    }

    // 自分自身のカレンダー（isPrimary: true）を先頭に並べ、その後ろにサブ・共有カレンダーを名前順で並べる
    calendars.sort(function (a, b) {
      if (a.isPrimary !== b.isPrimary) {
        return a.isPrimary ? -1 : 1;
      }
      // 同じグループ内は五十音・アルファベット順（日本語ロケール）でソート
      return a.name.localeCompare(b.name, 'ja');
    });

    // どのアカウントのカレンダーを表示しているか画面側で確認できるようラベルを返す
    let accountLabel = primaryAccountId;
    if (!accountLabel && typeof Session !== 'undefined' && typeof Session.getActiveUser === 'function') {
      accountLabel = Session.getActiveUser().getEmail() || '';
    }

    return {
      success: true,
      message: `カレンダーを ${calendars.length} 件取得しました。`,
      accountLabel: accountLabel,
      calendars: calendars
    };
  } catch (error) {
    return {
      success: false,
      message: 'カレンダー一覧の取得に失敗しました: ' + error.message,
      accountLabel: '',
      calendars: []
    };
  }
}

/**
 * 年間行事予定の解析・重複チェック・登録を行うメインエントリポイント
 * 画面側（aa.html）の google.script.run.importCalendarEvents(payload) から呼び出されます。
 *
 * 【2段階の呼び出し方】
 * - 1回目（解析時）: checkOnly: true, calendarId なし → Gemini で予定抽出＋ファイル内重複チェック
 * - 2回目（モーダル確認時）: checkOnly: true, events あり, calendarId あり → AI を再呼び出しせずカレンダー重複チェック
 * - 3回目（本登録時）: checkOnly: false, events あり, calendarId あり → Google カレンダーへ一括登録
 *
 * @param {Object} payload - 画面から送信される入力データ
 * @param {string} [payload.calendarId] - 登録先 Google カレンダー ID（checkOnly 時の初回解析では省略可）
 * @param {string} [payload.fileBase64] - アップロードされたファイル本体の Base64 文字列
 * @param {string} [payload.mimeType] - アップロードされたファイルの MIME タイプ
 * @param {string} [payload.fileName] - アップロードされたファイル名
 * @param {Array<Object>} [payload.events] - （再解析スキップ用）画面で確認・編集済みの予定配列
 * @param {string} [payload.csvText] - （再解析スキップ用）事前生成済みの CSV 文字列
 * @param {boolean} [payload.checkOnly=false] - true のとき登録はせず重複チェックのみ実施
 * @param {boolean} [payload.skipDuplicates=true] - true のとき重複予定をスキップして新規予定のみ登録
 * @returns {Object} 画面側へ返す統一フォーマットの結果オブジェクト
 */
function importCalendarEvents(payload) {
  // 想定外のエラーが起きても画面側でメッセージ表示できるよう、処理全体を try...catch で囲む
  try {
    // 1. リクエストデータ（payload）がオブジェクトとして届いているか確認
    if (!payload || typeof payload !== 'object') {
      return buildErrorResponse('リクエストデータが不正です。', ['payload is missing or invalid']);
    }

    const checkOnly = Boolean(payload.checkOnly);
    // skipDuplicates が明示的に false でない限り、安全のため既定で「重複をスキップ」にする
    const skipDuplicates = payload.skipDuplicates !== false;

    // 2. スクリプトプロパティから GEMINI_API_KEY を取得
    // API キーをソースコードに直接書くと Git 等で漏洩するため、必ず GAS のスクリプトプロパティに保存して読み取る
    // （※ 簡易パスコード認証は今後最初のモーダルとして実装予定）
    const props = PropertiesService.getScriptProperties();
    const providedEvents = Array.isArray(payload.events) && payload.events.length > 0 ? payload.events : null;
    const geminiApiKey = props.getProperty('GEMINI_API_KEY');
    const resolvedModel = (props.getProperty('GEMINI_MODEL') || GEMINI_MODEL).trim();

    // 新規ファイル解析（providedEvents がない場合）のみ API キーが必須
    if (!providedEvents && !geminiApiKey) {
      return buildErrorResponse(
        'スクリプトプロパティに GEMINI_API_KEY が設定されていません。',
        ['GEMINI_API_KEY is missing']
      );
    }

    // 3. 入力データのチェック
    // checkOnly: true の初回解析時はまだカレンダーを選んでいないため、calendarId が空でも許可する
    const calendarId = typeof payload.calendarId === 'string' ? payload.calendarId.trim() : '';
    if (!checkOnly && !calendarId) {
      return buildErrorResponse('登録先 Google カレンダーを選択してください。', ['calendarId is required']);
    }

    // Data URL 形式（"data:...;base64,XXXX"）が来た場合でも純粋な Base64 部分だけを取り出す
    const cleanBase64 = extractPureBase64(payload.fileBase64);
    const rawTextContent = typeof payload.textContent === 'string' ? payload.textContent.trim() : '';

    if (!providedEvents && !cleanBase64 && !rawTextContent) {
      return buildErrorResponse(
        'ファイルデータが見つかりませんでした。ファイルを選択して再度お試しください。',
        ['fileBase64, textContent, and events are empty']
      );
    }

    const fileName = typeof payload.fileName === 'string' ? payload.fileName.trim() : '';
    const resolvedMimeType = resolveMimeType(payload.mimeType, fileName);

    // 4. Google カレンダーの取得とアクセス権限の確認（calendarId が指定されている場合のみ）
    let calendar = null;
    if (calendarId) {
      try {
        calendar = CalendarApp.getCalendarById(calendarId);
      } catch (calErr) {
        return buildErrorResponse('カレンダー取得中にエラーが発生しました: ' + calErr.message, [calErr.message]);
      }

      // ID のスペルミスや編集権限不足のときは null が返るため、分かりやすいメッセージで止める
      if (!calendar) {
        return buildErrorResponse(
          '指定されたカレンダーが見つかりません。カレンダー ID と共有権限を確認してください。',
          ['Calendar not found: ' + calendarId]
        );
      }
    }

    // 5. 予定データの取得
    // すでに画面で確認・編集済みの events が渡された場合は Gemini API を再実行せずそのまま使う（高速＆API節約）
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
            mimeType: resolvedMimeType,
            fileName: fileName,
            textContent: rawTextContent,
            modelName: resolvedModel
          },
          geminiApiKey
        );

    const rawEvents = extracted.events;
    const csvText = extracted.csvText;

    // 6. 登録前バリデーション（日付・タイトル形式）と既存カレンダー・ファイル内の重複チェック
    const checkResult = checkDuplicatesAgainstCalendar(calendar, rawEvents);
    const duplicates = checkResult.duplicates;
    const validEvents = checkResult.validEvents;
    const invalidErrors = checkResult.invalidErrors;

    // 各予定に「重複しているか」のフラグを素早く付けられるよう、検索用マップを作る
    const dupMap = {};
    for (let d = 0; d < duplicates.length; d++) {
      const dup = duplicates[d];
      dupMap[dup.startDate + '||' + normalizeEventTitle(dup.title)] = dup;
    }

    // 【重要】GAS の google.script.run は、戻り値の中に Date オブジェクトが含まれると通信エラーで null になる仕様があります
    // そのため、画面側へ返す配列では日付を必ず文字列（"YYYY-MM-DD"）に変換してから返します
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

    // 重複チェックのみモード（checkOnly: true）の場合は、カレンダーへ書き込まずチェック結果だけを返す
    if (checkOnly) {
      const checkMessage = buildDuplicateCheckMessage(
        duplicates,
        checkResult.uniqueEvents.length,
        Boolean(calendar)
      );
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

    // 7. Google カレンダーへの一括登録実行（二重登録を防ぐため、重複予定は絶対に登録しない）
    const registeredEvents = [];
    const errors = invalidErrors.slice();

    // 重複予定をエラー配列へ追加する共通整形
    const duplicateErrors = duplicates.map(function (dup) {
      return {
        title: dup.title,
        reason: '重複エラー: ' + dup.reason
      };
    });

    // skipDuplicates が false（厳格モード）かつ重複がある場合は、1件も登録せずエラーで即座に中止する
    if (!skipDuplicates && duplicates.length > 0) {
      const abortErrors = errors.concat(duplicateErrors);
      return {
        success: false,
        checkedOnly: false,
        hasDuplicates: true,
        message: `重複エラー: すでに登録済み、またはデータ内で重複している予定が ${duplicates.length} 件あるため登録を中止しました（二重登録防止のため 1 件も登録していません）。`,
        csvText: csvText,
        extractedEvents: serializableEvents,
        duplicates: duplicates,
        summary: {
          total: rawEvents.length,
          newCount: checkResult.uniqueEvents.length,
          duplicateCount: duplicates.length,
          successCount: 0,
          skippedCount: duplicates.length,
          failedCount: abortErrors.length
        },
        registeredEvents: [],
        errors: abortErrors
      };
    }

    // 重複のない uniqueEvents のみを登録対象にする
    const eventsToRegister = checkResult.uniqueEvents;
    const skippedCount = duplicates.length;
    let insertFailureCount = 0;

    // 1件の登録失敗で他の予定の登録まで止まらないよう、1件ごとに try...catch で隔離する
    // また GAS の「短時間にサービス calendar を実行した回数が多すぎます」を防ぐため、200ms 間隔＋自動リトライを行う
    for (let i = 0; i < eventsToRegister.length; i++) {
      const item = eventsToRegister[i];
      if (i > 0 && typeof Utilities !== 'undefined' && typeof Utilities.sleep === 'function') {
        Utilities.sleep(200);
      }
      try {
        createCalendarEventWithRetry(calendar, item);

        registeredEvents.push({
          title: item.title,
          startDate: item.startYmd
        });
      } catch (insertErr) {
        insertFailureCount++;
        errors.push({
          title: item.title,
          reason: insertErr.message
        });
      }
    }

    // 重複していた予定もエラー一覧へ加え、画面側で赤色のエラーバナーとして必ず気付けるようにする
    for (let d = 0; d < duplicateErrors.length; d++) {
      errors.push(duplicateErrors[d]);
    }

    const sourceLabel = fileName || '入力データ';
    let finalMessage = '';
    if (errors.length === 0) {
      finalMessage = `予定の登録が完了しました（対象: ${sourceLabel} / 新規登録: ${registeredEvents.length} 件）。`;
    } else if (duplicates.length > 0 && insertFailureCount === 0 && invalidErrors.length === 0) {
      finalMessage =
        registeredEvents.length > 0
          ? `重複エラー: 重複していた ${duplicates.length} 件は二重登録防止のため登録しませんでした（重複以外の予定は ${registeredEvents.length} 件登録しました）。`
          : `重複エラー: 対象の予定はすべてすでに登録済みまたは重複しているため登録できませんでした（重複: ${duplicates.length} 件）。`;
    } else {
      finalMessage = `一部の予定登録に失敗しました（登録成功: ${registeredEvents.length} 件 / 失敗・重複エラー: ${errors.length} 件）。重複スキップが ON のまま再度「登録を実行する」を押すと未登録分だけ登録できます。`;
    }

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
    // 予期せぬエラーを捕捉し、画面側で赤色バナーとして安全に表示できるようにする
    return buildErrorResponse('システムエラーが発生しました: ' + error.message, [error.stack || error.message]);
  }
}

/**
 * 1件の予定を「通知（リマインド）なし」で Google カレンダーへ登録する
 * （予定の作成後にデフォルト通知を解除する構成とし、通知解除失敗時に予定が二重作成されないよう処理を分離しています）
 *
 * @param {GoogleAppsScript.Calendar.Calendar} calendar - 登録先 Google カレンダー
 * @param {Object} item - 検証済みの予定データ
 */
function createCalendarEventWithRetry(calendar, item) {
  const options = item.description ? { description: item.description } : {};

  // 1. 予定そのものを作成する（GAS の短時間レート制限時のみ自動待機してリトライ）
  const createdEvent = runWithCalendarRateLimitRetry(function () {
    if (item.endObj && item.endObj.getTime() > item.startObj.getTime()) {
      // 【重要】GAS の createAllDayEvent(title, start, end) は「終了日を含まない（排他仕様）」ため、
      // 例えば 5/1〜5/2 の2日間を登録するには終了日として 5/3（+1日）の Date を渡す必要があります
      const endExclusive = new Date(item.endObj.getFullYear(), item.endObj.getMonth(), item.endObj.getDate() + 1);
      return calendar.createAllDayEvent(item.title, item.startObj, endExclusive, options);
    }
    // 単日の終日予定
    return calendar.createAllDayEvent(item.title, item.startObj, options);
  });

  // 2. カレンダー側のデフォルト通知（リマインド）が自動付与されないよう、登録直後にすべての通知を解除する
  // 連続 API 呼び出しによるレート制限を避けるため、100ms 待機してから解除処理を実行する
  if (createdEvent && typeof createdEvent.removeAllReminders === 'function') {
    if (typeof Utilities !== 'undefined' && typeof Utilities.sleep === 'function') {
      Utilities.sleep(100);
    }
    try {
      runWithCalendarRateLimitRetry(function () {
        createdEvent.removeAllReminders();
      });
    } catch (remErr) {
      // 予定本体はすでに登録済みのため、エラーにして二重登録を誘発しないようログ記録に留める
      if (typeof Logger !== 'undefined' && typeof Logger.log === 'function') {
        Logger.log('リマインダー解除に失敗しました（予定自体は登録済み）: ' + item.title + ' / ' + remErr.message);
      }
    }
  }
}

/**
 * Google カレンダーの短時間レート制限エラー時のみ自動で待機してリトライする共通ヘルパー
 *
 * @param {Function} fn - 実行するカレンダー操作関数
 * @returns {*} 関数の戻り値
 */
function runWithCalendarRateLimitRetry(fn) {
  const retryDelaysMs = [1500, 3000, 5000];

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (isCalendarRateLimitError(err) && attempt < retryDelaysMs.length) {
        if (typeof Utilities !== 'undefined' && typeof Utilities.sleep === 'function') {
          Utilities.sleep(retryDelaysMs[attempt]);
        }
        continue;
      }
      throw err;
    }
  }
}

/**
 * Google カレンダー（CalendarApp）の短時間アクセス上限エラーかどうかを判定する
 *
 * @param {Error | string} err - キャッチした例外
 * @returns {boolean} レート制限エラーであれば true
 */
function isCalendarRateLimitError(err) {
  const msg = String(err && err.message ? err.message : err).toLowerCase();
  return (
    msg.includes('短時間に') ||
    msg.includes('too many times') ||
    msg.includes('utilities.sleep') ||
    msg.includes('rate limit') ||
    msg.includes('quota')
  );
}

/**
 * 登録前に、対象 Google カレンダーの既存予定および入力データ内の重複をチェックする
 * API コール回数を抑えて高速化するため、対象期間の既存予定をループ外で 1 回だけ一括取得して照合します。
 *
 * @param {GoogleAppsScript.Calendar.Calendar | null} calendar - 対象の Google カレンダー（未選択時は null）
 * @param {Array<Object>} rawEvents - 抽出された予定リスト
 * @returns {{ validEvents: Array<Object>, uniqueEvents: Array<Object>, duplicates: Array<Object>, invalidErrors: Array<Object> }}
 */
function checkDuplicatesAgainstCalendar(calendar, rawEvents) {
  const validEvents = [];
  const invalidErrors = [];

  // 既存予定を一括取得する範囲（最も早い開始日〜最も遅い終了日）を計算するための変数
  let minStart = null;
  let maxEnd = null;

  // ステップ1: 各予定のタイトルと日付形式をチェックし、有効な予定と不備のある予定を振り分ける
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

    // 終了日が未指定または開始日より前の場合は、開始日と同じ日（単日予定）として扱う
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

  // ステップ2: カレンダーが選択されている場合、対象期間の既存予定を1回で取得し「日付||タイトル」の検索マップを作る
  const existingKeys = {};
  if (calendar && minStart && maxEnd && typeof calendar.getEvents === 'function') {
    // カレンダー側のタイムゾーン差で境界日の既存予定を取り漏らさないよう、前後1日ずつ広げて取得する
    const fetchStart = new Date(minStart.getFullYear(), minStart.getMonth(), minStart.getDate() - 1);
    const maxEndExclusive = new Date(maxEnd.getFullYear(), maxEnd.getMonth(), maxEnd.getDate() + 2);
    const existingEvents = calendar.getEvents(fetchStart, maxEndExclusive) || [];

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
      const normalizedEnd =
        isAllDay && evEnd ? new Date(evEnd.getFullYear(), evEnd.getMonth(), evEnd.getDate()) : evEnd;
      const endLimit = normalizedEnd ? normalizedEnd.getTime() : dayCursor.getTime() + 1;

      // 複数日にまたがる既存予定も各日すべてを検索キーに登録する（無限ループ防止のため最大 366 日で打ち切り）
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

  // ステップ3: 新規予定リストを先頭から確認し、「カレンダー上の既存予定との重複」および「同じファイル内の重複」を検出する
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
      // 重複がなかった予定は「見た済み」に登録し、新規登録候補配列へ追加する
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
 * 確認モーダル／解析結果用の重複チェック通知メッセージを組み立てる
 *
 * @param {Array<Object>} duplicates - 検出された重複リスト
 * @param {number} targetCount - 新規登録対象件数
 * @param {boolean} hasCalendar - カレンダーが選択済みか
 * @returns {string} 画面表示用メッセージ
 */
function buildDuplicateCheckMessage(duplicates, targetCount, hasCalendar) {
  if (duplicates.length === 0) {
    return hasCalendar === false
      ? `✅ 解析完了: ${targetCount} 件の予定を抽出しました（ファイル内重複なし）。内容を確認後「Googleカレンダーへ一括登録」で登録先を選んでください。`
      : `✅ 重複チェック完了: 選択したカレンダーに重複する予定はありませんでした（全 ${targetCount} 件を登録できます）。`;
  }

  // メッセージが長くなりすぎないよう、先頭3件の名前を挙げて残りは「ほか N 件」とまとめる
  const previewItems = duplicates.slice(0, 3).map(function (d) {
    return `[${d.startDate}] ${d.title}`;
  });
  const suffix = duplicates.length > 3 ? ` ほか ${duplicates.length - 3} 件` : '';
  const listText = previewItems.join(', ') + suffix;

  return `⚠️ 重複チェック結果: 重複している予定が ${duplicates.length} 件見つかりました（${listText}）。重複を除いた新規予定は ${targetCount} 件です。`;
}

/**
 * タイトルの表記揺れ（全角半角・空白・英字の大文字小文字）を吸収して比較用に正規化する
 * 例: "PTA　総会（１）" と "pta 総会(1)" を同じ予定として判定できるようにする
 *
 * @param {string} title - 予定タイトル
 * @returns {string} 正規化後のタイトル
 */
function normalizeEventTitle(title) {
  return String(title || '')
    .normalize('NFKC')
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 開始日から終了日までの YYYY-MM-DD 配列を列挙する（安全のため上限 366 日）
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
 * Date オブジェクトをローカル暦日基準の "YYYY-MM-DD" 文字列に整形する
 * （parseYmdDate の new Date(y, m - 1, d) と同じ基準で揃えることで時差ズレを防ぎます）
 *
 * @param {Date} dateObj - 対象の日付
 * @returns {string} YYYY-MM-DD 形式の文字列
 */
function formatYmd(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Gemini API (gemini-3.8-flash / v1beta) を呼び出し、
 * あらゆる形式の入力ファイル（画像・PDF・Excel・CSV・Word・テキスト等）から
 * 毎回一貫した「予定配列」を抽出し、あわせて CSV 文字列を生成する
 *
 * @param {Object} inputData - 入力ファイルデータ
 * @param {string} [inputData.fileBase64] - Base64 エンコード済みファイル本体
 * @param {string} [inputData.mimeType] - ファイルの MIME タイプ
 * @param {string} [inputData.fileName] - 元のファイル名
 * @param {string} [inputData.textContent] - 事前抽出・デコード済みのテキスト本文
 * @param {string} [inputData.modelName] - 使用する Gemini モデル名
 * @param {string} apiKey - スクリプトプロパティから取得した Gemini API キー
 * @returns {{ csvText: string, events: Array<Object> }} CSV 文字列と予定配列
 */
function extractEventsWithGemini(inputData, apiKey) {
  const modelName = inputData.modelName || GEMINI_MODEL;
  // Gemini REST API v1beta の generateContent エンドポイント
  const url =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    modelName +
    ':generateContent';

  const resolvedInput = prepareGeminiInputParts(inputData);
  const currentYear = new Date().getFullYear();
  const prompt = [
    'あなたは学校の年間行事予定ファイルを解析するアシスタントです。',
    '添付された資料（Excel/CSV/PDF/画像/文書/テキスト等）の内容を正確に読み取り、Googleカレンダー登録用の予定データ配列を抽出してください。',
    '',
    '【ルール】',
    '- 資料内の全シート・全ページ・全月（4月〜翌年3月）・全行および全列を隅々まで順番に確認すること。**予定が 100 件〜200 件以上ある場合でも、先頭の数件や代表的な数件だけで打ち切ったり要約・省略したりせず、具体的な日付が付いているすべての行事を 1 件ずつ漏らさず出力すること。**',
    '- 【重要】表の一番下の欄（各月の最終日・31日行より下にある、具体的な日付セルと紐づいていない月内補足・欄外備考行）はカレンダー登録対象外のため抽出しないこと。',
    '- 行事名の先頭に「・」「•」などの箇条書き記号が付いている場合は、記号を取り除いて行事名だけを title にすること（先頭に「・」を残さないこと）。',
    '- 日付列に年が明記されている場合（例: "2028-04-01"）はその年をそのまま使用し、年が省略されている場合（例: "4/8"）のみ原則として ' +
      currentYear +
      ' 年度（4月〜翌年3月）として YYYY-MM-DD 形式に変換すること。',
    '- 複数日にわたる長期の予定（例: "(～7/21)"、夏休み・冬休み・春休み・定期考査・実習・研修など）は、開始日（startDate）から終了日（endDate）までの期間として正確に抽出すること。2か月以上にわたり終了月が開始月より小さい場合（例: 11月〜翌年1月、12月〜翌年1月）も、年をまたいで翌年の endDate として抽出すること。',
    '- 「休館」や「前期試験」など、連続する複数日に同じ行事名が並んでいる場合は、1日ずつの別予定ではなく連続した1つの期間予定（startDate〜endDate）としてまとめて抽出すること。',
    '- 【重要】「情報技術者 科目A免除(1/2)」のように括弧内に「～」「〜」「-」などの期間記号が付いていない「(数字/数字)」表記は、日付（1月2日など）ではなく「回数（例: 全2回中の1回目）」として扱い、title にそのまま残してその行の日付だけの単日予定（startDate = endDate）として抽出すること。「(～5/26)」のように「～」「〜」等が付いている場合だけを終了日（期間）として扱うこと。',
    '- 1つのセル内に改行や「・」区切りで複数行事が書かれている場合は個別の予定に分け、タイトルが空のセルや見出し行（「年間行事予定」「月」「行事」など）は除外すること。',
    '- 必ず以下の JSON 配列形式のみを出力すること。',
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
    ']'
  ].join('\n');

  const parts = resolvedInput.parts.concat([{ text: prompt }]);

  // 毎回同じ件数・同じ内容で抽出できるよう temperature: 0 と seed: 42 で出力のブレを抑えます
  const generationConfig = {
    // AI の挨拶文などを防ぎ、プログラムで確実に読める JSON だけを返させる設定
    responseMimeType: 'application/json',
    // ランダム性を抑え、同じファイルを何度読み込んでも同じ結果になるようにする
    temperature: 0,
    seed: 42,
    // 164件超の大量予定でも出力途中で切れないよう上限を大きく確保する
    maxOutputTokens: 65536,
    // スキーマ（配列と各プロパティの型）を強制し、カンマ抜けや引用符崩れによる JSON パースエラーを防ぐ
    responseSchema: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          startDate: { type: 'STRING' },
          endDate: { type: 'STRING' },
          isAllDay: { type: 'BOOLEAN' },
          description: { type: 'STRING' }
        },
        required: ['title', 'startDate', 'endDate']
      }
    }
  };

  if (resolvedInput.hasBinaryMedia) {
    generationConfig.mediaResolution = 'MEDIA_RESOLUTION_HIGH';
  }

  if (modelName.indexOf('3.') !== -1) {
    generationConfig.thinkingConfig = {
      // 画像・PDF は最高精度で読み取るため high、テキスト時は漏れ防止のため medium を指定する
      thinkingLevel: resolvedInput.hasBinaryMedia ? 'high' : 'medium'
    };
  }

  const requestBody = {
    contents: [{ parts: parts }],
    generationConfig: generationConfig
  };

  // JSON の形式崩れが起きた場合も 1 回だけ自動で再解析できるよう、最大 2 回まで試行する
  const maxJsonAttempts = 2;
  let result = null;
  for (let jsonAttempt = 0; jsonAttempt < maxJsonAttempts; jsonAttempt++) {
    // モデル固有オプションが未対応だった場合のフォールバックも含めてリクエスト送信する
    const responseText = sendGeminiGenerateContentRequest(url, apiKey, requestBody);

    // Gemini API のレスポンス JSON から生成テキスト部分を取り出す
    const parsedApiRes = JSON.parse(responseText);
    const candidate = parsedApiRes && parsedApiRes.candidates && parsedApiRes.candidates[0];
    const finishReason = candidate && candidate.finishReason;
    const aiText = extractTextFromGeminiCandidate(candidate);

    if (!aiText) {
      const reasonDetail = finishReason ? '（終了理由: ' + finishReason + '）' : '';
      throw new Error('Gemini API から有効なテキストが返却されませんでした' + reasonDetail + '。');
    }

    // 出力上限で途中切れしている場合は再試行しても同じ結果になりやすいため、原因が分かるメッセージで案内する
    if (finishReason === 'MAX_TOKENS') {
      throw new Error(
        'AI の出力が長すぎて途中で途切れました。ファイルを分割する（例: 学期ごと）か空白行を減らして再度お試しください。'
      );
    }

    try {
      result = parseGeminiJsonPayload(aiText);
      break;
    } catch (parseErr) {
      if (jsonAttempt + 1 < maxJsonAttempts) {
        if (typeof Utilities !== 'undefined' && typeof Utilities.sleep === 'function') {
          Utilities.sleep(1000);
        }
        continue;
      }
      throw new Error(
        'AI の解析結果（JSON形式）の読み取りに失敗しました。もう一度「読み込みを実行」をお試しください。（詳細: ' +
          parseErr.message +
          '）'
      );
    }
  }

  // 標準の JSON 配列が返ってきた場合は、サーバー内で CSV 文字列も組み立てて返す
  const rawList = Array.isArray(result) ? result : result && Array.isArray(result.events) ? result.events : null;
  if (!rawList) {
    throw new Error('Gemini API の応答に events 配列が含まれていません。');
  }

  // AI がプロンプトの除外指示をすり抜けて表最下部の欄外注記を拾った場合に備え、後処理でも安全に除外する
  // また、「(1/2)」など「～」の付かない回数表記を単日予定へ補正し、連続する同名の予定（休館等）は1つの期間予定に連結する
  const filteredEvents = mergeConsecutiveSameEvents(
    normalizeCountNotationEvents(filterExcludedBottomMemoEvents(rawList))
  );

  return {
    csvText:
      !Array.isArray(result) && typeof result.csvText === 'string' && result.csvText
        ? result.csvText
        : buildCsvFromEvents(filteredEvents),
    events: filteredEvents
  };
}

/**
 * Gemini API へリクエストを送信し、モデルが mediaResolution / thinkingConfig / seed / temperature 等に
 * 非対応で HTTP 400 を返した場合のみ段階的にオプションを落として安全に再送信する
 *
 * @param {string} url - Gemini API エンドポイント URL
 * @param {string} apiKey - Gemini API キー
 * @param {Object} requestBody - リクエストボディ
 * @returns {string} 成功時のレスポンス本文
 */
function sendGeminiGenerateContentRequest(url, apiKey, requestBody) {
  let activeBody = requestBody;

  for (let fallbackStep = 0; fallbackStep < 6; fallbackStep++) {
    try {
      return fetchGeminiWithRetry(url, {
        method: 'post',
        contentType: 'application/json',
        // API キーを URL ではなくヘッダーで送ることで、ログ等へのキー露出を防ぐ
        headers: { 'x-goog-api-key': apiKey },
        payload: JSON.stringify(activeBody),
        muteHttpExceptions: true
      });
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      const isBadRequest = msg.indexOf('HTTP 400') !== -1;
      if (!isBadRequest) {
        throw err;
      }

      const nextGenConfig = Object.assign({}, activeBody.generationConfig);
      let changed = false;

      if (
        nextGenConfig.mediaResolution &&
        (msg.indexOf('mediaResolution') !== -1 || msg.indexOf('media_resolution') !== -1)
      ) {
        delete nextGenConfig.mediaResolution;
        changed = true;
      } else if (nextGenConfig.seed !== undefined && msg.indexOf('seed') !== -1) {
        delete nextGenConfig.seed;
        changed = true;
      } else if (nextGenConfig.temperature !== undefined && msg.indexOf('temperature') !== -1) {
        delete nextGenConfig.temperature;
        changed = true;
      } else if (
        nextGenConfig.thinkingConfig &&
        (msg.indexOf('thinkingConfig') !== -1 ||
          msg.indexOf('thinkingLevel') !== -1 ||
          msg.indexOf('thinking_level') !== -1 ||
          msg.indexOf('Thinking') !== -1)
      ) {
        const curLevel = nextGenConfig.thinkingConfig.thinkingLevel;
        if (curLevel === 'high') {
          nextGenConfig.thinkingConfig = { thinkingLevel: 'medium' };
        } else if (curLevel === 'medium') {
          nextGenConfig.thinkingConfig = { thinkingLevel: 'low' };
        } else {
          delete nextGenConfig.thinkingConfig;
        }
        changed = true;
      }

      if (!changed) {
        throw err;
      }
      activeBody = Object.assign({}, activeBody, { generationConfig: nextGenConfig });
    }
  }
}

/**
 * Gemini レスポンス候補から、思考パート（thought: true）を除いた本文テキストをすべて連結して取り出す
 * 複数パートに分割されて返された場合でも先頭だけにならず全件結合できます。
 *
 * @param {Object} candidate - Gemini API レスポンスの candidate オブジェクト
 * @returns {string} 連結されたテキスト文字列
 */
function extractTextFromGeminiCandidate(candidate) {
  const parts =
    candidate && candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
  const textChunks = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part && !part.thought && typeof part.text === 'string' && part.text) {
      textChunks.push(part.text);
    }
  }
  return textChunks.join('');
}

/**
 * 入力データの形式（事前テキスト・Office ZIP・テキストファイル・画像・PDF）に応じて
 * Gemini API へ渡す最適な parts 配列を組み立てる
 *
 * @param {Object} inputData - 入力ファイルデータ
 * @returns {{ parts: Array<Object>, hasBinaryMedia: boolean }}
 */
function prepareGeminiInputParts(inputData) {
  const parts = [];
  let hasBinaryMedia = false;

  // 1. フロント側で文字化け対策や表展開済みのテキストがある場合はテキストパートとして渡す
  if (typeof inputData.textContent === 'string' && inputData.textContent.trim()) {
    const label = inputData.fileName ? '【ファイル名: ' + inputData.fileName + '】\n' : '';
    parts.push({ text: label + inputData.textContent.trim() });
    return {
      parts: parts,
      hasBinaryMedia: false
    };
  }

  // 2. Base64 ファイルデータがある場合は、可能ならサーバー側でテキスト/Office/メディアに最適展開する
  const cleanBase64 = extractPureBase64(inputData.fileBase64);
  if (cleanBase64) {
    const extracted = tryExtractStructuredContentFromBase64(
      cleanBase64,
      inputData.mimeType || '',
      inputData.fileName || ''
    );
    if (extracted && extracted.text) {
      const fileLabel = inputData.fileName ? '【ファイル名: ' + inputData.fileName + '】\n' : '';
      parts.push({ text: fileLabel + extracted.text });
      return {
        parts: parts,
        hasBinaryMedia: false
      };
    }

    // Excel 内に文字セルがなく画像だけが貼り付けられていた場合は、抽出した画像を解析に回す
    if (extracted && Array.isArray(extracted.images) && extracted.images.length > 0) {
      for (let m = 0; m < extracted.images.length; m++) {
        parts.push({
          inlineData: {
            mimeType: extracted.images[m].mimeType,
            data: extracted.images[m].base64
          }
        });
      }
      hasBinaryMedia = true;
      return {
        parts: parts,
        hasBinaryMedia: hasBinaryMedia
      };
    }

    parts.push({
      inlineData: {
        mimeType: inputData.mimeType || 'application/octet-stream',
        data: cleanBase64
      }
    });
    hasBinaryMedia = true;
  }

  return {
    parts: parts,
    hasBinaryMedia: hasBinaryMedia
  };
}

/**
 * Base64 データからテキスト系ファイルや ZIP ベース Office ファイル（.xlsx/.ods/.docx/.pptx）を解析し、
 * 抽出できたテキストまたは埋め込み画像を返す（GAS 標準 API が使えない環境では安全に null を返す）
 *
 * @param {string} base64 - 純粋な Base64 文字列
 * @param {string} mimeType - MIME タイプ
 * @param {string} fileName - ファイル名
 * @returns {{ text?: string, images?: Array<{ mimeType: string, base64: string }> } | null}
 */
function tryExtractStructuredContentFromBase64(base64, mimeType, fileName) {
  if (typeof Utilities === 'undefined' || typeof Utilities.base64Decode !== 'function') {
    return null;
  }

  try {
    const bytes = Utilities.base64Decode(base64);
    const lowerName = (fileName || '').toLowerCase();
    const lowerMime = (mimeType || '').toLowerCase();

    // テキスト系ファイル（CSV/TSV/TXT/HTML/ICS/XML/JSON/SVG 等）は文字コードを自動判定してテキスト化する
    if (isTextLikeFile(lowerMime, lowerName)) {
      const text = decodeBytesSmart(bytes);
      return text && text.trim() ? { text: text } : null;
    }

    // ZIP 形式の Office ファイル（.xlsx / .xlsm / .ods / .docx / .pptx）は解凍して XML から全セル・本文を抽出する
    const isZipMagic = bytes.length >= 4 && (bytes[0] & 0xff) === 0x50 && (bytes[1] & 0xff) === 0x4b;
    if (
      (isZipMagic || isZipOfficeFile(lowerMime, lowerName)) &&
      typeof Utilities.unzip === 'function' &&
      typeof Utilities.newBlob === 'function'
    ) {
      const blob = Utilities.newBlob(bytes, 'application/zip', fileName || 'archive.zip');
      const unzippedBlobs = Utilities.unzip(blob);
      const entryMap = {};
      for (let i = 0; i < unzippedBlobs.length; i++) {
        const entry = unzippedBlobs[i];
        const entryName = String(entry.getName() || '').replace(/\\/g, '/');
        entryMap[entryName] = entry;
      }

      if (entryMap['xl/workbook.xml'] || hasEntryPrefix(entryMap, 'xl/worksheets/')) {
        return parseXlsxArchive(entryMap);
      }
      if (entryMap['content.xml']) {
        const odsText = parseOdsContentXml(entryMap['content.xml'].getDataAsString('UTF-8'));
        return odsText ? { text: odsText } : null;
      }
      if (entryMap['word/document.xml']) {
        const docxText = parseDocxDocumentXml(entryMap['word/document.xml'].getDataAsString('UTF-8'));
        return docxText ? { text: docxText } : null;
      }
      if (hasEntryPrefix(entryMap, 'ppt/slides/')) {
        const pptxText = parsePptxArchive(entryMap);
        return pptxText ? { text: pptxText } : null;
      }
    }
  } catch (extractErr) {
    if (typeof Logger !== 'undefined' && typeof Logger.log === 'function') {
      Logger.log('サーバー側構造化テキスト抽出をスキップして通常送信します: ' + extractErr.message);
    }
  }

  return null;
}

/**
 * テキストとして直接デコードすべきファイル形式かどうかを判定する
 *
 * @param {string} lowerMime - 小文字化した MIME タイプ
 * @param {string} lowerName - 小文字化したファイル名
 * @returns {boolean} テキスト系なら true
 */
function isTextLikeFile(lowerMime, lowerName) {
  if (lowerMime.indexOf('text/') === 0) return true;
  if (
    lowerMime === 'application/json' ||
    lowerMime === 'application/xml' ||
    lowerMime === 'text/xml' ||
    lowerMime === 'application/ics' ||
    lowerMime === 'image/svg+xml'
  ) {
    return true;
  }
  return /\.(csv|tsv|txt|md|log|ics|ical|html|htm|xml|json|yaml|yml|rtf|svg)$/i.test(lowerName);
}

/**
 * ZIP ベースの Office ファイルかどうかを判定する
 *
 * @param {string} lowerMime - 小文字化した MIME タイプ
 * @param {string} lowerName - 小文字化したファイル名
 * @returns {boolean} Office ZIP 系なら true
 */
function isZipOfficeFile(lowerMime, lowerName) {
  if (/\.(xlsx|xlsm|ods|docx|pptx)$/i.test(lowerName)) return true;
  return (
    lowerMime.indexOf('spreadsheetml') !== -1 ||
    lowerMime.indexOf('wordprocessingml') !== -1 ||
    lowerMime.indexOf('presentationml') !== -1 ||
    lowerMime.indexOf('opendocument') !== -1
  );
}

/**
 * 指定プレフィックスのファイルが ZIP エントリマップに存在するか確認する
 *
 * @param {Object} entryMap - ZIP 内ファイルパスと Blob のマップ
 * @param {string} prefix - 検索するパスプレフィックス
 * @returns {boolean}
 */
function hasEntryPrefix(entryMap, prefix) {
  const keys = Object.keys(entryMap);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].indexOf(prefix) === 0) return true;
  }
  return false;
}

/**
 * バイト配列を UTF-8 でデコードし、文字化け（置換文字 U+FFFD）が多い場合は Shift_JIS で再デコードする
 *
 * @param {Array<number>} bytes - バイト配列
 * @returns {string} デコードされた文字列
 */
function decodeBytesSmart(bytes) {
  const blob = Utilities.newBlob(bytes);
  const utf8Text = blob.getDataAsString('UTF-8');
  // UTF-8 で読めない日本語 Shift-JIS ファイルは置換文字（\uFFFD）が混入するため自動切替する
  if (utf8Text.indexOf('\uFFFD') !== -1) {
    try {
      const sjisText = blob.getDataAsString('Shift_JIS');
      if (sjisText && sjisText.indexOf('\uFFFD') === -1) {
        return sjisText;
      }
    } catch (_err) {
      // Shift_JIS デコード非対応時は UTF-8 結果をそのまま返す
    }
  }
  return utf8Text;
}

/**
 * 解凍済みの .xlsx / .xlsm アーカイブから全シートのセル内容（日付シリアル変換済み）を抽出する
 * 文字セルが空で埋め込み画像だけが存在する場合は、画像配列を返却して画像解析に回します。
 *
 * @param {Object} entryMap - ZIP 内エントリマップ
 * @returns {{ text?: string, images?: Array<{ mimeType: string, base64: string }> } | null}
 */
function parseXlsxArchive(entryMap) {
  if (typeof XmlService === 'undefined' || typeof XmlService.parse !== 'function') {
    return null;
  }

  const sharedStrings = entryMap['xl/sharedStrings.xml']
    ? parseXlsxSharedStrings(entryMap['xl/sharedStrings.xml'].getDataAsString('UTF-8'))
    : [];
  const dateStyleFlags = entryMap['xl/styles.xml']
    ? parseXlsxDateStyles(entryMap['xl/styles.xml'].getDataAsString('UTF-8'))
    : [];
  const sheetEntries = resolveXlsxSheetEntries(entryMap);

  const outputSections = [];
  for (let s = 0; s < sheetEntries.length; s++) {
    const sheetInfo = sheetEntries[s];
    const sheetEntry = entryMap[sheetInfo.path];
    if (!sheetEntry) continue;

    const sheetText = parseXlsxWorksheetXml(
      sheetEntry.getDataAsString('UTF-8'),
      sharedStrings,
      dateStyleFlags
    );
    if (sheetText) {
      outputSections.push('=== シート: ' + sheetInfo.name + ' ===\n' + sheetText);
    }
  }

  const combinedText = outputSections.join('\n\n').trim();
  if (combinedText) {
    return { text: combinedText };
  }

  // Excel シートにテキストがなく画像だけ貼り付けられているケースに備え、埋め込み画像を救出する
  const mediaImages = [];
  const entryNames = Object.keys(entryMap).sort();
  for (let i = 0; i < entryNames.length; i++) {
    const name = entryNames[i];
    if (name.indexOf('xl/media/') !== 0) continue;
    const resolvedMime = resolveMimeType('', name);
    if (resolvedMime.indexOf('image/') === 0 && typeof Utilities.base64Encode === 'function') {
      mediaImages.push({
        mimeType: resolvedMime,
        base64: Utilities.base64Encode(entryMap[name].getBytes())
      });
    }
    if (mediaImages.length >= 6) break;
  }

  return mediaImages.length > 0 ? { images: mediaImages } : null;
}

/**
 * xl/sharedStrings.xml から共有文字列の配列を取り出す
 *
 * @param {string} xmlText - sharedStrings.xml の文字列
 * @returns {Array<string>}
 */
function parseXlsxSharedStrings(xmlText) {
  const strings = [];
  const doc = XmlService.parse(xmlText);
  const root = doc.getRootElement();
  const children = root.getChildren();
  for (let i = 0; i < children.length; i++) {
    if (children[i].getName() === 'si') {
      strings.push(collectXmlTextRecursive(children[i]).replace(/\r?\n/g, ' ').trim());
    }
  }
  return strings;
}

/**
 * xl/styles.xml から各スタイル番号（cellXfs の index）が日付書式かどうかの配列を作る
 *
 * @param {string} xmlText - styles.xml の文字列
 * @returns {Array<boolean>}
 */
function parseXlsxDateStyles(xmlText) {
  const doc = XmlService.parse(xmlText);
  const root = doc.getRootElement();
  const ns = root.getNamespace();

  // カスタム数値書式（numFmtId >= 164）が日付書式かどうかを調べる
  const customDateFmtIds = {};
  const numFmtsEl = root.getChild('numFmts', ns);
  if (numFmtsEl) {
    const numFmtList = numFmtsEl.getChildren();
    for (let i = 0; i < numFmtList.length; i++) {
      const fmtEl = numFmtList[i];
      const idAttr = fmtEl.getAttribute('numFmtId');
      const codeAttr = fmtEl.getAttribute('formatCode');
      const fmtId = idAttr ? Number(idAttr.getValue()) : -1;
      const fmtCode = codeAttr ? String(codeAttr.getValue()).toLowerCase() : '';
      // 書式文字から引用符内テキストを除外した上で、年月日記号（y/m/d）を含むものを日付と判定する
      const stripped = fmtCode.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '');
      if (fmtId >= 0 && /[ymd]/.test(stripped)) {
        customDateFmtIds[fmtId] = true;
      }
    }
  }

  const flags = [];
  const cellXfsEl = root.getChild('cellXfs', ns);
  if (cellXfsEl) {
    const xfs = cellXfsEl.getChildren();
    for (let j = 0; j < xfs.length; j++) {
      const numFmtAttr = xfs[j].getAttribute('numFmtId');
      const numFmtId = numFmtAttr ? Number(numFmtAttr.getValue()) : 0;
      const isBuiltinDate = (numFmtId >= 14 && numFmtId <= 22) || (numFmtId >= 45 && numFmtId <= 47);
      flags.push(Boolean(isBuiltinDate || customDateFmtIds[numFmtId]));
    }
  }
  return flags;
}

/**
 * xl/workbook.xml とリレーションからシート名と XML パス一覧を解決する
 *
 * @param {Object} entryMap - ZIP エントリマップ
 * @returns {Array<{ name: string, path: string }>}
 */
function resolveXlsxSheetEntries(entryMap) {
  const relTargets = {};
  if (entryMap['xl/_rels/workbook.xml.rels']) {
    const relDoc = XmlService.parse(entryMap['xl/_rels/workbook.xml.rels'].getDataAsString('UTF-8'));
    const relChildren = relDoc.getRootElement().getChildren();
    for (let i = 0; i < relChildren.length; i++) {
      const rIdAttr = relChildren[i].getAttribute('Id');
      const targetAttr = relChildren[i].getAttribute('Target');
      if (rIdAttr && targetAttr) {
        const target = String(targetAttr.getValue()).replace(/^\/+/, '');
        relTargets[rIdAttr.getValue()] = target.indexOf('xl/') === 0 ? target : 'xl/' + target;
      }
    }
  }

  const sheets = [];
  if (entryMap['xl/workbook.xml']) {
    const wbDoc = XmlService.parse(entryMap['xl/workbook.xml'].getDataAsString('UTF-8'));
    const wbRoot = wbDoc.getRootElement();
    const sheetsEl = wbRoot.getChild('sheets', wbRoot.getNamespace());
    if (sheetsEl) {
      const sheetNodes = sheetsEl.getChildren();
      for (let j = 0; j < sheetNodes.length; j++) {
        const nameAttr = sheetNodes[j].getAttribute('name');
        const name = nameAttr ? nameAttr.getValue() : 'Sheet' + (j + 1);
        const attrs = sheetNodes[j].getAttributes();
        let targetPath = '';
        for (let a = 0; a < attrs.length; a++) {
          if (attrs[a].getName() === 'id') {
            targetPath = relTargets[attrs[a].getValue()] || '';
            break;
          }
        }
        if (!targetPath) {
          targetPath = 'xl/worksheets/sheet' + (j + 1) + '.xml';
        }
        sheets.push({ name: name, path: targetPath });
      }
    }
  }

  if (sheets.length === 0) {
    const keys = Object.keys(entryMap).sort();
    for (let k = 0; k < keys.length; k++) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(keys[k])) {
        sheets.push({ name: 'Sheet' + (sheets.length + 1), path: keys[k] });
      }
    }
  }
  return sheets;
}

/**
 * 1つの Excel シート XML（xl/worksheets/sheet*.xml）をタブ区切りの行テキストへ変換する
 *
 * @param {string} xmlText - シート XML 文字列
 * @param {Array<string>} sharedStrings - 共有文字列配列
 * @param {Array<boolean>} dateStyleFlags - 日付書式フラグ配列
 * @returns {string} 整形済みテキスト
 */
function parseXlsxWorksheetXml(xmlText, sharedStrings, dateStyleFlags) {
  const doc = XmlService.parse(xmlText);
  const root = doc.getRootElement();
  const ns = root.getNamespace();
  const sheetDataEl = root.getChild('sheetData', ns);
  if (!sheetDataEl) return '';

  const rows = sheetDataEl.getChildren();
  const lines = [];

  for (let r = 0; r < rows.length; r++) {
    const rowEl = rows[r];
    const rowNumAttr = rowEl.getAttribute('r');
    const rowNum = rowNumAttr ? rowNumAttr.getValue() : String(r + 1);
    const cells = rowEl.getChildren();
    const cellTokens = [];

    for (let c = 0; c < cells.length; c++) {
      const cellEl = cells[c];
      const refAttr = cellEl.getAttribute('r');
      const cellRef = refAttr ? refAttr.getValue() : '';
      const typeAttr = cellEl.getAttribute('t');
      const cellType = typeAttr ? typeAttr.getValue() : '';
      const styleAttr = cellEl.getAttribute('s');
      const styleIdx = styleAttr ? Number(styleAttr.getValue()) : -1;

      let valueText = '';
      if (cellType === 'inlineStr') {
        const isEl = cellEl.getChild('is', ns);
        valueText = isEl ? collectXmlTextRecursive(isEl) : '';
      } else {
        const vEl = cellEl.getChild('v', ns);
        const rawVal = vEl ? vEl.getText() : '';
        if (cellType === 's') {
          const strIdx = Number(rawVal);
          valueText = !isNaN(strIdx) && sharedStrings[strIdx] !== undefined ? sharedStrings[strIdx] : '';
        } else if (cellType === 'b') {
          valueText = rawVal === '1' ? 'TRUE' : 'FALSE';
        } else if (rawVal !== '' && !cellType && styleIdx >= 0 && dateStyleFlags[styleIdx]) {
          // 日付書式が設定された数値シリアル値は、AI が確実に読める YYYY-MM-DD へ変換する
          const serial = Number(rawVal);
          valueText = !isNaN(serial) ? excelSerialToYmd(serial) || rawVal : rawVal;
        } else {
          valueText = rawVal;
        }
      }

      const cleaned = String(valueText || '')
        .replace(/\r?\n/g, ' / ')
        .replace(/\t/g, ' ')
        .trim();
      if (cleaned) {
        // セル座標（例: A5:入学式）を添えることで、結合セルや横並びカレンダーの列位置をAIが正確に把握できるようにする
        cellTokens.push((cellRef ? cellRef + ':' : '') + cleaned);
      }
    }

    if (cellTokens.length > 0) {
      lines.push('行' + rowNum + ': ' + cellTokens.join(' | '));
    }
  }

  return lines.join('\n');
}

/**
 * Excel の日付シリアル値（1900年1月1日基準）を "YYYY-MM-DD" 文字列に変換する
 *
 * @param {number} serial - Excel 日付シリアル値
 * @returns {string} YYYY-MM-DD 文字列（妥当範囲外は空文字）
 */
function excelSerialToYmd(serial) {
  if (typeof serial !== 'number' || isNaN(serial) || serial < 1 || serial > 100000) {
    return '';
  }
  // Excel は 1900年2月29日（シリアル60）が存在するバグ仕様を持つため、60未満は1日補正する
  const adjustedDays = Math.floor(serial) + (serial < 60 ? 1 : 0);
  const utcMs = Date.UTC(1899, 11, 30) + adjustedDays * 86400000;
  const d = new Date(utcMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * OpenDocument スプレッドシート（.ods）の content.xml からシートと行テキストを抽出する
 *
 * @param {string} xmlText - content.xml 文字列
 * @returns {string} 抽出された表テキスト
 */
function parseOdsContentXml(xmlText) {
  if (typeof XmlService === 'undefined' || typeof XmlService.parse !== 'function') {
    return '';
  }
  const doc = XmlService.parse(xmlText);
  const tables = collectElementsByLocalName(doc.getRootElement(), 'table');
  const sections = [];

  for (let t = 0; t < tables.length; t++) {
    const tableEl = tables[t];
    const nameAttr = findAttributeByLocalName(tableEl, 'name');
    const tableName = nameAttr ? nameAttr.getValue() : 'Sheet' + (t + 1);
    const rows = collectDirectChildrenByLocalName(tableEl, 'table-row');
    const lines = [];

    for (let r = 0; r < rows.length; r++) {
      const cells = collectDirectChildrenByLocalName(rows[r], 'table-cell');
      const cols = [];
      for (let c = 0; c < cells.length; c++) {
        const text = collectXmlTextRecursive(cells[c]).replace(/\s+/g, ' ').trim();
        const dateAttr = findAttributeByLocalName(cells[c], 'date-value');
        const cellVal = dateAttr && !text ? String(dateAttr.getValue()).slice(0, 10) : text;
        if (cellVal) {
          cols.push(cellVal);
        }
      }
      if (cols.length > 0) {
        lines.push('行' + (r + 1) + ': ' + cols.join(' | '));
      }
    }

    if (lines.length > 0) {
      sections.push('=== シート: ' + tableName + ' ===\n' + lines.join('\n'));
    }
  }
  return sections.join('\n\n');
}

/**
 * Word 文書（.docx）の word/document.xml から段落・テーブルテキストを抽出する
 *
 * @param {string} xmlText - document.xml 文字列
 * @returns {string} 抽出テキスト
 */
function parseDocxDocumentXml(xmlText) {
  if (typeof XmlService === 'undefined' || typeof XmlService.parse !== 'function') {
    return '';
  }
  const doc = XmlService.parse(xmlText);
  const paragraphs = collectElementsByLocalName(doc.getRootElement(), 'p');
  const lines = [];
  for (let i = 0; i < paragraphs.length; i++) {
    const text = collectXmlTextRecursive(paragraphs[i]).replace(/\s+/g, ' ').trim();
    if (text) {
      lines.push(text);
    }
  }
  return lines.join('\n');
}

/**
 * PowerPoint（.pptx）の各スライド XML からスライド番号順にテキストを抽出する
 *
 * @param {Object} entryMap - ZIP エントリマップ
 * @returns {string} スライドごとの抽出テキスト
 */
function parsePptxArchive(entryMap) {
  if (typeof XmlService === 'undefined' || typeof XmlService.parse !== 'function') {
    return '';
  }
  const slideNames = Object.keys(entryMap)
    .filter(function (name) {
      return /^ppt\/slides\/slide\d+\.xml$/i.test(name);
    })
    .sort(function (a, b) {
      const na = Number((/\d+/.exec(a) || [0])[0]);
      const nb = Number((/\d+/.exec(b) || [0])[0]);
      return na - nb;
    });

  const sections = [];
  for (let i = 0; i < slideNames.length; i++) {
    const doc = XmlService.parse(entryMap[slideNames[i]].getDataAsString('UTF-8'));
    const paras = collectElementsByLocalName(doc.getRootElement(), 'p');
    const lines = [];
    for (let p = 0; p < paras.length; p++) {
      const txt = collectXmlTextRecursive(paras[p]).replace(/\s+/g, ' ').trim();
      if (txt) lines.push(txt);
    }
    if (lines.length > 0) {
      sections.push('=== スライド ' + (i + 1) + ' ===\n' + lines.join('\n'));
    }
  }
  return sections.join('\n\n');
}

/**
 * XML 要素配下のすべてのテキストノードを再帰的に連結する
 *
 * @param {GoogleAppsScript.XML_Service.Element} element - XML 要素
 * @returns {string}
 */
function collectXmlTextRecursive(element) {
  if (!element) return '';
  let out = element.getText() || '';
  const children = element.getChildren();
  for (let i = 0; i < children.length; i++) {
    out += collectXmlTextRecursive(children[i]);
  }
  return out;
}

/**
 * XML 要素ツリーから指定したローカル名の要素を再帰的にすべて収集する
 *
 * @param {GoogleAppsScript.XML_Service.Element} element - 探索起点の XML 要素
 * @param {string} localName - 探す要素名
 * @returns {Array<GoogleAppsScript.XML_Service.Element>}
 */
function collectElementsByLocalName(element, localName) {
  const matched = [];
  if (!element) return matched;
  if (element.getName() === localName) {
    matched.push(element);
  }
  const children = element.getChildren();
  for (let i = 0; i < children.length; i++) {
    const sub = collectElementsByLocalName(children[i], localName);
    for (let j = 0; j < sub.length; j++) {
      matched.push(sub[j]);
    }
  }
  return matched;
}

/**
 * XML 要素の直下の子要素から指定ローカル名に一致するものを返す
 *
 * @param {GoogleAppsScript.XML_Service.Element} element - 親要素
 * @param {string} localName - 探す子要素名
 * @returns {Array<GoogleAppsScript.XML_Service.Element>}
 */
function collectDirectChildrenByLocalName(element, localName) {
  const matched = [];
  const children = element.getChildren();
  for (let i = 0; i < children.length; i++) {
    if (children[i].getName() === localName) {
      matched.push(children[i]);
    }
  }
  return matched;
}

/**
 * XML 要素の属性から名前空間に依存せずローカル名で属性を検索する
 *
 * @param {GoogleAppsScript.XML_Service.Element} element - XML 要素
 * @param {string} localName - 属性名
 * @returns {GoogleAppsScript.XML_Service.Attribute | null}
 */
function findAttributeByLocalName(element, localName) {
  const attrs = element.getAttributes();
  for (let i = 0; i < attrs.length; i++) {
    if (attrs[i].getName() === localName) {
      return attrs[i];
    }
  }
  return null;
}

/**
 * 連続する日付に同じタイトルの予定（例: 8/13・8/14・8/15 の「休館」）が入っている場合に、
 * 1日ずつの予定ではなく連続した 1 つの期間予定（8/13〜8/15）に連結する
 * ※ 同日重複（例: 同じ日に同じ予定が2件）は重複検知を残すため連結しません
 *
 * @param {Array<Object>} events - 予定配列
 * @returns {Array<Object>} 連続予定を連結した予定配列
 */
function mergeConsecutiveSameEvents(events) {
  const groupsByTitle = {};
  const titleKeys = [];
  const passthrough = [];

  for (let i = 0; i < (events || []).length; i++) {
    const ev = events[i];
    const normTitle = ev && typeof ev.title === 'string' ? normalizeEventTitle(ev.title) : '';
    const startObj = ev ? parseYmdDate(ev.startDate) : null;
    if (!normTitle || !startObj) {
      passthrough.push(ev);
      continue;
    }

    const parsedEnd = ev.endDate ? parseYmdDate(ev.endDate) : null;
    const endObj = parsedEnd && parsedEnd.getTime() >= startObj.getTime() ? parsedEnd : startObj;

    if (!groupsByTitle[normTitle]) {
      groupsByTitle[normTitle] = [];
      titleKeys.push(normTitle);
    }
    groupsByTitle[normTitle].push({
      raw: ev,
      startObj: startObj,
      endObj: endObj,
      firstIndex: i
    });
  }

  const mergedEntries = [];
  for (let g = 0; g < titleKeys.length; g++) {
    const group = groupsByTitle[titleKeys[g]];
    group.sort(function (a, b) {
      const diff = a.startObj.getTime() - b.startObj.getTime();
      return diff !== 0 ? diff : a.firstIndex - b.firstIndex;
    });

    let current = group[0];
    for (let k = 1; k < group.length; k++) {
      const nextItem = group[k];
      const nextDayTime = new Date(
        current.endObj.getFullYear(),
        current.endObj.getMonth(),
        current.endObj.getDate() + 1
      ).getTime();
      const nextStartTime = nextItem.startObj.getTime();
      const nextEndTime = nextItem.endObj.getTime();
      const currentStartTime = current.startObj.getTime();
      const currentEndTime = current.endObj.getTime();

      // 翌日につながる（または前日より後から開始して期間が伸びる）場合のみ連続予定とみなす
      const isConsecutive =
        nextStartTime === nextDayTime ||
        (nextStartTime > currentStartTime && nextStartTime <= nextDayTime && nextEndTime > currentEndTime);

      const descA = String(current.raw.description || '').trim();
      const descB = String(nextItem.raw.description || '').trim();
      const isDescCompatible = !descA || !descB || descA === descB;
      const isAllDaySame = (current.raw.isAllDay !== false) === (nextItem.raw.isAllDay !== false);

      if (isConsecutive && isDescCompatible && isAllDaySame) {
        if (nextEndTime > currentEndTime) {
          current.endObj = nextItem.endObj;
        }
        current.raw = Object.assign({}, current.raw, {
          startDate: formatYmd(current.startObj),
          endDate: formatYmd(current.endObj),
          description: descA || descB
        });
      } else {
        mergedEntries.push(current);
        current = nextItem;
      }
    }
    mergedEntries.push(current);
  }

  // 元の登場順を保ったまま返し、不正日付等の未処理要素も最後に残す
  mergedEntries.sort(function (a, b) {
    return a.firstIndex - b.firstIndex;
  });

  return mergedEntries
    .map(function (entry) {
      return entry.raw;
    })
    .concat(passthrough);
}

/**
 * 「～」等の期間記号が付いていない「(1/2)」「(2/2)」のような括弧表記を
 * AI が誤って終了日（1月2日・2月2日等）と解釈した場合に、元の開始日の単日予定へ補正する
 *
 * @param {Array<Object>} events - 予定配列
 * @returns {Array<Object>} 回数表記の誤認を補正した予定配列
 */
function normalizeCountNotationEvents(events) {
  return (events || []).map(function (ev) {
    if (!ev || typeof ev.title !== 'string') return ev;
    // 先頭に「～」「〜」「~」「-」等が付かない純粋な (M/D) / （M/D） パターンだけを回数候補とみなす
    const countMatch = /[（(]\s*(\d{1,2})\s*\/\s*(\d{1,2})\s*[)）]/.exec(ev.title);
    if (!countMatch || !ev.startDate || !ev.endDate || ev.startDate === ev.endDate) {
      return ev;
    }

    const parsedEnd = parseYmdDate(ev.endDate);
    if (!parsedEnd) return ev;

    const endMonth = parsedEnd.getMonth() + 1;
    const endDay = parsedEnd.getDate();
    if (endMonth === Number(countMatch[1]) && endDay === Number(countMatch[2])) {
      // 「～」なしで endDate が括弧内の数字（M/D）と一致しているため、AI の日付誤認と判断して単日へ戻す
      return Object.assign({}, ev, { endDate: ev.startDate });
    }
    return ev;
  });
}

/**
 * 表最下部の欄外注記（※から始まる日付未定メモ）が AI の抽出結果に紛れ込んだ場合に取り除く補助フィルタ
 * また、正規行事名の先頭に「・」「•」が付いてしまった場合は予定を消さずに先頭記号だけを除去して救済します。
 *
 * @param {Array<Object>} events - AI が抽出した予定配列
 * @returns {Array<Object>} 欄外注記を除外・整形した予定配列
 */
function filterExcludedBottomMemoEvents(events) {
  const cleaned = [];
  for (let i = 0; i < (events || []).length; i++) {
    const ev = events[i];
    if (!ev || typeof ev.title !== 'string') continue;
    const trimmedTitle = ev.title.trim();
    if (!trimmedTitle) continue;
    // 「※」で始まる行は欄外注記とみなして除外する
    if (/^※/.test(trimmedTitle)) continue;

    // 箇条書き記号「・」「•」が先頭に残っていても正規行事の可能性が高いため、記号だけ外して残す
    const normalizedTitle = trimmedTitle.replace(/^[・•\s]+/, '').trim();
    if (!normalizedTitle) continue;
    if (normalizedTitle !== ev.title) {
      cleaned.push(Object.assign({}, ev, { title: normalizedTitle }));
    } else {
      cleaned.push(ev);
    }
  }
  return cleaned;
}

/**
 * Gemini API が返却したテキストから JSON データを安全にパースする
 * 万が一 ```json ... ``` のコードブロック記号が含まれていた場合も取り除いてから JSON.parse します。
 *
 * @param {string} rawText - Gemini API の応答テキスト
 * @returns {Object | Array<Object>} パース後の JSON オブジェクトまたは配列
 */
function parseGeminiJsonPayload(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  return JSON.parse(cleaned);
}

/**
 * Gemini API へリクエストを送信し、一時的な高負荷（HTTP 429 / 500 / 502 / 503 / 504）の場合は
 * 待機時間（指数バックオフ）を挟んで自動リトライを行う
 *
 * @param {string} url - API エンドポイント URL
 * @param {Object} fetchOptions - UrlFetchApp.fetch のオプション
 * @param {number} [maxRetries=2] - 初回失敗後の最大リトライ回数（計3回試行）
 * @returns {string} 成功時のレスポンス本文（UTF-8）
 */
function fetchGeminiWithRetry(url, fetchOptions, maxRetries) {
  const retryLimit = typeof maxRetries === 'number' ? maxRetries : 2;
  // 一時的なサーバー混雑やレート制限など、時間を空ければ成功する可能性がある HTTP ステータスコード一覧
  const retryableCodes = { 429: true, 500: true, 502: true, 503: true, 504: true };

  for (let attempt = 0; attempt <= retryLimit; attempt++) {
    const response = UrlFetchApp.fetch(url, fetchOptions);
    const statusCode = response.getResponseCode();
    const responseText = response.getContentText('UTF-8');

    // HTTP 2xx なら成功としてレスポンス本文を返す
    if (statusCode >= 200 && statusCode < 300) {
      return responseText;
    }

    // リトライ対象エラーかつ試行回数が残っていれば、待機して再実行する
    const canRetry = retryableCodes[statusCode] && attempt < retryLimit;
    if (canRetry) {
      // 指数バックオフ：1回目リトライ前は 2秒（2000ms）、2回目リトライ前は 4秒（4000ms）待つ
      const waitMs = 2000 * Math.pow(2, attempt);
      if (typeof Utilities !== 'undefined' && typeof Utilities.sleep === 'function') {
        Utilities.sleep(waitMs);
      }
      continue;
    }

    // リトライをすべて使い切っても混雑していた場合は、利用者向けの分かりやすい日本語メッセージを出す
    if (retryableCodes[statusCode]) {
      throw new Error(
        `現在 AI サーバー（Gemini）が混雑しています（HTTP ${statusCode}）。少し時間を空けてから再度「解析を実行」をお試しください。`
      );
    }

    // 400（設定ミス）や 401/403（API キー不正）など、リトライしても直らないエラーは即座に失敗させる
    throw new Error('Gemini API エラー (HTTP ' + statusCode + '): ' + responseText);
  }
}

/**
 * Data URL（"data:...;base64,XXXX"）から純粋な Base64 部分だけを抽出する
 * FileReader.readAsDataURL で読み込むと先頭に "data:...;base64," が付くため、API に送る前に取り除きます。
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
 * Windows などの環境によっては .xlsx の file.type が空や application/octet-stream になるため、拡張子から補完します。
 *
 * @param {string} mimeType - クライアントから送信された MIME タイプ
 * @param {string} fileName - 元のファイル名
 * @returns {string} Gemini API へ渡す MIME タイプ
 */
function resolveMimeType(mimeType, fileName) {
  const lowerName = (fileName || '').toLowerCase();
  if (lowerName.endsWith('.xlsx') || lowerName.endsWith('.xlsm')) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  if (lowerName.endsWith('.xls')) {
    return 'application/vnd.ms-excel';
  }
  if (lowerName.endsWith('.ods')) {
    return 'application/vnd.oasis.opendocument.spreadsheet';
  }
  if (lowerName.endsWith('.docx')) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (lowerName.endsWith('.doc')) {
    return 'application/msword';
  }
  if (lowerName.endsWith('.pptx')) {
    return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  }
  if (lowerName.endsWith('.csv')) {
    return 'text/csv';
  }
  if (
    lowerName.endsWith('.tsv') ||
    lowerName.endsWith('.txt') ||
    lowerName.endsWith('.md') ||
    lowerName.endsWith('.log')
  ) {
    return 'text/plain';
  }
  if (lowerName.endsWith('.ics') || lowerName.endsWith('.ical')) {
    return 'text/calendar';
  }
  if (lowerName.endsWith('.html') || lowerName.endsWith('.htm')) {
    return 'text/html';
  }
  if (lowerName.endsWith('.xml')) {
    return 'application/xml';
  }
  if (lowerName.endsWith('.json')) {
    return 'application/json';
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
  if (lowerName.endsWith('.gif')) {
    return 'image/gif';
  }
  if (lowerName.endsWith('.bmp')) {
    return 'image/bmp';
  }
  if (lowerName.endsWith('.heic')) {
    return 'image/heic';
  }
  if (lowerName.endsWith('.heif')) {
    return 'image/heif';
  }
  if (lowerName.endsWith('.tif') || lowerName.endsWith('.tiff')) {
    return 'image/tiff';
  }
  if (lowerName.endsWith('.svg')) {
    return 'image/svg+xml';
  }
  if (typeof mimeType === 'string' && mimeType.trim() && mimeType !== 'application/octet-stream') {
    return mimeType.trim();
  }
  return 'application/octet-stream';
}

/**
 * 予定オブジェクト配列から CSV 文字列を生成する
 * カンマや改行を含むセルはダブルクォーテーションで囲み、CSV 形式が崩れないようにします。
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
 * "YYYY-MM-DD" 文字列を日本時間の Date オブジェクトに変換する
 *
 * 【注意点】new Date("2026-04-08") と直接書くと世界標準時（UTC）の 0:00 として解釈され、
 * 時差により前日・翌日へズレることがあるため、必ず年・月・日に分解して new Date(y, m - 1, d) で生成します。
 *
 * @param {string} dateStr - "YYYY-MM-DD" 形式の文字列
 * @returns {Date | null} 変換された Date、不正な形式なら null
 */
function parseYmdDate(dateStr) {
  if (typeof dateStr !== 'string') return null;
  // "2026-04-08" だけでなく "2026-4-8" / "2026/4/8" / "2026年4月8日" の表記揺れも救済する
  const match = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/.exec(dateStr.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  // JavaScript の月は 0 始まり（0 = 1月, 3 = 4月）のため、数値から 1 を引く
  const dateObj = new Date(y, m - 1, d);
  if (dateObj.getFullYear() !== y || dateObj.getMonth() !== m - 1 || dateObj.getDate() !== d) {
    return null;
  }
  return dateObj;
}

/**
 * 共通のエラーレスポンスオブジェクトを生成するヘルパー関数
 * どのエラーパターンでも画面側（aa.html）が同じ形式で安全に受け取れるように形を統一します。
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
