import {
  createGeminiTimeoutError,
  extractEventFromMessage,
  isMockGeminiEnabled,
  resolveGeminiTimeoutMs,
} from '../../../lib/gemini.js';

// Gemini へ渡す抽出結果の取り決め（Structured Outputs ではなく JSON 指示 + こちら側での検証とする）
// - hasEvent: メッセージが予定・締め切り等の日時情報を含むかどうか
// - title: 予定のタイトル（必須・200文字まで）
// - allDay: 終日予定かどうか / date: 終日予定の開始日（YYYY-MM-DD）/ endDate: 連日終日予定の最終日（YYYY-MM-DD・単日なら null）
// - startDateTime / endDateTime: 時刻付き予定の開始・終了（ISO 8601・+09:00 付き）
// - location: 場所（任意）/ description: 説明文（任意）
// - keywords: タイトルから切り出した固有名詞的なキーワード（最大5件・任意）。似た予定の検出に使う

const TIMEZONE = 'Asia/Tokyo';
const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_KEYWORDS = 5;
const MAX_KEYWORD_LENGTH = 50;
const MAX_EVENTS_PER_MESSAGE = 10;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Date を JST の YYYY-MM-DD 文字列に変換する
 *
 * @param {Date} [date=new Date()] - 変換対象の日時
 * @returns {string} JST 基準の YYYY-MM-DD
 */
export const toJstDateString = (date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

/**
 * JST の曜日を日本語1文字で返す（プロンプトの基準日表示用）
 *
 * @param {Date} [date=new Date()] - 対象の日時
 * @returns {string} 曜日（日〜土）
 */
const toJstWeekday = (date = new Date()) =>
  new Intl.DateTimeFormat('ja-JP', { timeZone: TIMEZONE, weekday: 'short' }).format(date);

/**
 * YYYY-MM-DD 形式の文字列が実在する日付かどうかを判定する
 *
 * @param {string} value - 判定対象の文字列
 * @returns {boolean} 実在する日付であれば true
 */
const isValidDateString = (value) => {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

/**
 * Gemini へ渡す予定抽出プロンプトを構築する
 * 「来週金曜」「明日」などの相対表現は、リアクションが押された日（基準日・JST）で解釈させる
 *
 * @param {string} messageText - 解析対象の Slack メッセージ本文
 * @param {Date} [referenceDate=new Date()] - 基準日（通常はリアクションが押された日時）
 * @returns {string} Gemini へ送信するプロンプト
 */
export const buildExtractionPrompt = (messageText, referenceDate = new Date()) => {
  const referenceDateString = toJstDateString(referenceDate);
  const weekday = toJstWeekday(referenceDate);

  return [
    'あなたは Slack メッセージから予定情報を抽出するアシスタントです。',
    '以下のメッセージを読み、JSON オブジェクトだけを返してください。説明文やコードブロックは不要です。',
    '',
    `基準日（今日）: ${referenceDateString}（${weekday}・日本時間）`,
    '相対的な日付表現は基準日から解釈してください。例: 「明日」→基準日の翌日、「来週金曜」→基準日を含む週の次の週の金曜日、「今週末」→基準日を含む週の土曜日。',
    '',
    '抽出ルール:',
    '1. メッセージに日時付きの予定・締め切り・イベント情報が無い場合は {"hasEvent": false} だけを返してください。',
    '2. メッセージに独立した予定が複数ある場合（例: 複数行の予定表・お知らせ）は、すべての予定を events 配列に順番通り入れてください（最大10件）。ただし「12/20〜25 合宿」のような1つの連続した連日予定は分割せず1件にしてください。',
    '3. 【最重要】日付と時刻は、メッセージに書かれている値をそのまま使ってください。基準日（今日）で置き換えてはいけません。',
    '4. メッセージに「11/28日」のように具体的な月日がある場合は、その月日をそのまま使います。基準日は「明日」「来週」などの相対表現の解釈にだけ使います。',
    '5. 時刻は「12時」→12:00、「12時30分」→12:30 のように、分が書かれていなければ 00 分です。勝手に 30 分を足したり、現在時刻から決めたりしてはいけません。',
    '6. 「12時~13時」のように開始と終了が両方ある場合は、開始 12:00・終了 13:00 のように両方ともそのまま使います。',
    '7. 年が書かれていない場合は基準日の年を使います。ただし月日が基準日より前になる場合は翌年の日付とします（例: 基準日 2026-12-30 の「1/5」→2027-01-05）。',
    '8. 【重要】メッセージに時刻が書かれていない予定（日付だけの予定）は必ず終日予定とし、allDay を true、date に開始日（YYYY-MM-DD）、startDateTime と endDateTime は必ず null にしてください。時刻が無いのに勝手に 00:00 などの時刻を作ってはいけません。複数日にまたがる連日予定（例: 「12/20〜25」「12月20日〜25日」「12/28〜1/4」）の場合は、最終日を含む日付（例: 2026-12-25 や 2027-01-04）を endDate に入れてください。単日の終日予定は endDate を null にしてください。終了側の月が省略されている場合（例: 「12/20〜25」）は開始日と同じ月として解釈し、終了日が開始日より前の日になる場合（例: 「12/28〜1/4」）は翌月・翌年として解釈してください。',
    '9. 時刻付き予定は allDay を false にし、startDateTime / endDateTime を ISO 8601 形式（例: 2026-11-28T12:00:00+09:00）で入れ、date と endDate は null にしてください。時刻付きで日をまたぐ場合（例: 「12/20 18時〜12/22 12時」）もそのまま開始日時と終了日時を入れてください。',
    '10. 終了時刻が書かれていない場合は、開始時刻の1時間後を endDateTime としてください。',
    '11. 場所が書かれていれば location に入れてください（例: 「場所：公民館」→「公民館」、「体育館で」→「体育館」）。場所が無ければ null にしてください。',
    '12. タイトル・日時・場所以外の内容（持ち物、注意事項、連絡事項、参加者、URLなど）は、捨てずに description に入れてください。特記事項が無ければ null にしてください。',
    '13. title はイベント名など、予定の内容が分かる短い見出しにしてください（例: 「ダンスバトル」）。',
    '14. 全角数字（１２時）や全角の「〜」「～」も半角と同じ意味で読んでください。',
    '15. 最後に確認してください: 返却する日付・時刻が、メッセージに書かれた日付・時刻と一致していますか。一致していない場合は、メッセージの表記に合わせて修正してから返してください。',
    '16. タイトルから固有名詞的なキーワード（イベント名・団体名・場所名など、他の予定と区別できる言葉）を最大5件まで keywords に入れてください。例: 「ダンスバトル」→["ダンスバトル"]、「12/1 避難訓練 体育館」→["避難訓練", "体育館"]。タイトルと同じ言葉でも構いません。思い付かなければ空配列にしてください。',
    '',
    '例1（時刻付き1件）: メッセージ「11/28日 12時~13時 ダンスバトル 場所：公民館」、基準日 2026-11-27 の場合 → {"hasEvent": true, "events": [{"title": "ダンスバトル", "allDay": false, "date": null, "endDate": null, "startDateTime": "2026-11-28T12:00:00+09:00", "endDateTime": "2026-11-28T13:00:00+09:00", "location": "公民館", "description": null, "keywords": ["ダンスバトル"]}]}',
    '例2（連日終日）: メッセージ「12月20日〜25日 冬休み合宿」、基準日 2026-12-08 の場合 → {"hasEvent": true, "events": [{"title": "冬休み合宿", "allDay": true, "date": "2026-12-20", "endDate": "2026-12-25", "startDateTime": null, "endDateTime": null, "location": null, "description": null, "keywords": ["冬休み合宿"]}]}',
    '例3（複数行の予定）: メッセージ「11/9 12:10〜 訓練\\n11/11 担任不在」、基準日 2026-11-05 の場合 → {"hasEvent": true, "events": [{"title": "訓練", "allDay": false, "date": null, "endDate": null, "startDateTime": "2026-11-09T12:10:00+09:00", "endDateTime": "2026-11-09T13:10:00+09:00", "location": null, "description": null, "keywords": ["訓練"]}, {"title": "担任不在", "allDay": true, "date": "2026-11-11", "endDate": null, "startDateTime": null, "endDateTime": null, "location": null, "description": null, "keywords": ["担任不在"]}]}',
    '',
    '返却する JSON の形式:',
    '{"hasEvent": true, "events": [{"title": "ダンスバトル", "allDay": false, "date": null, "endDate": null, "startDateTime": "2026-11-28T12:00:00+09:00", "endDateTime": "2026-11-28T13:00:00+09:00", "location": "公民館", "description": null, "keywords": ["ダンスバトル"]}]}',
    '',
    '解析対象のメッセージ:',
    messageText,
  ].join('\n');
};

/**
 * Gemini の抽出結果を検証・正規化する（AI の出力をそのまま信じず、こちら側で最終チェックする）
 * 不正な値がある場合は Error を投げ、呼び出し元がユーザーへ案内を出す
 *
 * @param {object} raw - Gemini が返した JSON オブジェクト
 * @returns {object} 正規化された予定データ（hasEvent が false の場合は { hasEvent: false }）
 */
export const normalizeExtractedEvent = (raw) => {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Gemini API の応答が予定データの形式ではありません。');
  }

  // 予定でないメッセージはそのまま返す（呼び出し元が案内メッセージを出す）
  if (raw.hasEvent === false) {
    return { hasEvent: false };
  }

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) {
    throw new Error('Gemini API の応答に予定のタイトルが含まれていません。');
  }

  const location = typeof raw.location === 'string' && raw.location.trim() ? raw.location.trim() : null;
  const description =
    typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim().slice(0, MAX_DESCRIPTION_LENGTH)
      : null;
  // キーワードは文字列の配列だけを受け付け、空文字・重複を除いて最大5件までにする（無ければ空配列）
  const keywords = Array.isArray(raw.keywords)
    ? [
        ...new Set(
          raw.keywords
            .filter((item) => typeof item === 'string' && item.trim())
            .map((item) => item.normalize('NFKC').trim().slice(0, MAX_KEYWORD_LENGTH)),
        ),
      ].slice(0, MAX_KEYWORDS)
    : [];

  const normalized = {
    hasEvent: true,
    title: title.slice(0, MAX_TITLE_LENGTH),
    allDay: false,
    date: null,
    endDate: null,
    startDateTime: null,
    endDateTime: null,
    location,
    description,
    keywords,
  };

  // 終日予定: allDay が true、または date があり開始時刻が無い場合
  // AI が allDay: true と同時に startDateTime に 00:00:00 を入れてしまうケースでも終日として扱う
  if (raw.allDay === true || (raw.date && !raw.startDateTime)) {
    const resolvedDate =
      typeof raw.date === 'string' && raw.date.trim()
        ? raw.date.trim()
        : raw.startDateTime && !Number.isNaN(Date.parse(raw.startDateTime))
          ? toJstDateString(new Date(raw.startDateTime))
          : '';
    if (!isValidDateString(resolvedDate)) {
      throw new Error(`Gemini API の応答の日付が不正です: ${raw.date}`);
    }
    normalized.allDay = true;
    normalized.date = resolvedDate;
    // 連日予定の最終日（inclusive）。不正な日付文字列ならエラー、開始日以前なら単日扱い（null）に正規化する
    if (raw.endDate !== undefined && raw.endDate !== null && raw.endDate !== '') {
      if (!isValidDateString(raw.endDate)) {
        throw new Error(`Gemini API の応答の終了日が不正です: ${raw.endDate}`);
      }
      if (raw.endDate > resolvedDate) {
        normalized.endDate = raw.endDate;
      }
    }
    return normalized;
  }

  // 時刻付き予定: 開始日時の必須チェック
  if (!raw.startDateTime || Number.isNaN(Date.parse(raw.startDateTime))) {
    throw new Error('Gemini API の応答に有効な開始日時が含まれていません。');
  }
  const start = new Date(raw.startDateTime);
  normalized.startDateTime = start.toISOString();

  // 終了日時は、省略・不正・開始以前の場合は開始の1時間後で補完する
  let end = raw.endDateTime ? new Date(raw.endDateTime) : null;
  if (!end || Number.isNaN(end.getTime()) || end <= start) {
    end = new Date(start.getTime() + 60 * 60 * 1000);
  }
  normalized.endDateTime = end.toISOString();

  return normalized;
};

/**
 * Gemini の抽出結果（複数予定配列 `events` または従来の単一予定オブジェクト）を検証・正規化する
 * モック応答や旧形式の単一オブジェクトも配列へ吸収して後方互換を保つ
 *
 * @param {object} raw - Gemini が返した JSON オブジェクト
 * @returns {{ hasEvent: boolean, events: Array<object> }} 正規化された予定一覧
 */
export const normalizeExtractedEvents = (raw) => {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Gemini API の応答が予定データの形式ではありません。');
  }

  if (raw.hasEvent === false) {
    return { hasEvent: false, events: [] };
  }

  if (Array.isArray(raw.events)) {
    const items = raw.events.slice(0, MAX_EVENTS_PER_MESSAGE);
    if (items.length === 0) {
      return { hasEvent: false, events: [] };
    }
    const events = items.map((item) => normalizeExtractedEvent({ ...item, hasEvent: true }));
    return { hasEvent: true, events };
  }

  // 旧形式（単一オブジェクト）もそのまま 1 件の配列として受け入れる
  const single = normalizeExtractedEvent(raw);
  if (!single.hasEvent) {
    return { hasEvent: false, events: [] };
  }
  return { hasEvent: true, events: [single] };
};

/**
 * メッセージ中の「11月28日」「11/28」のような明示的な月日表記を探すための正規表現
 * 全角数字（１１月２８日）にも対応する。時刻の「12時」には反応しない
 */
const EXPLICIT_DATE_PATTERNS = [/([０-９\d]{1,2})月([０-９\d]{1,2})日/g, /([０-９\d]{1,2})\/([０-９\d]{1,2})/g];

/**
 * 全角数字を半角数字に直す（「１２」→「12」）。月日の照合を半角・全角どちらでも行うため
 *
 * @param {string} text - 変換対象の文字列
 * @returns {string} 半角数字に直した文字列
 */
const toHalfWidthDigits = (text) => text.replace(/[０-９]/g, (digit) => String('０１２３４５６７８９'.indexOf(digit)));

/**
 * メッセージに明示的な月日が「1種類だけ」書かれている場合に、その月日（"月-日"）を返す
 * 月日が複数種類ある場合や、月日が無い場合（「明日」などの相対表現だけの場合）は null を返す
 * AI の抽出結果がメッセージの月日と食い違っていないか照合するための安全網
 *
 * @param {string} messageText - 解析対象の Slack メッセージ本文
 * @returns {string | null} 月日が1種類だけの場合 "月-日"（例: "11-28"）、それ以外は null
 */
const findSingleExplicitMonthDay = (messageText) => {
  const found = new Set();
  for (const pattern of EXPLICIT_DATE_PATTERNS) {
    for (const match of messageText.matchAll(pattern)) {
      found.add(`${Number(toHalfWidthDigits(match[1]))}-${Number(toHalfWidthDigits(match[2]))}`);
    }
  }
  return found.size === 1 ? [...found][0] : null;
};

/**
 * 抽出結果の日付が、メッセージに明記された月日と一致しているか確認する
 * メッセージに月日が1種類だけ書かれているのに、抽出結果の月日が違う場合は
 * 誤った日付でカレンダー登録してしまうため、食い違いの内容を返す
 * 一致している場合や、照合できない場合（月日が複数・無し・予定でない）は null を返す
 *
 * @param {string} messageText - 解析対象の Slack メッセージ本文
 * @param {object} event - 正規化された予定データ
 * @returns {object | null} 食い違いがある場合 { explicitMonth, explicitDay, month, day }、それ以外は null
 */
const findExplicitDateMismatch = (messageText, event) => {
  if (!event?.hasEvent) {
    return null;
  }
  const explicit = findSingleExplicitMonthDay(messageText);
  if (!explicit) {
    return null;
  }
  const eventDateString = event.allDay ? event.date : toJstDateString(new Date(event.startDateTime));
  const [, month, day] = eventDateString.split('-').map(Number);
  if (`${month}-${day}` === explicit) {
    return null;
  }
  const [explicitMonth, explicitDay] = explicit.split('-');
  return { explicitMonth, explicitDay, month, day };
};

/**
 * メッセージ本文に時刻表現（「12時」「12:00」「午前」「午後」「AM」「PM」「夜」等）が含まれるか判定する
 * 時刻が一切書かれていないメッセージに対して AI が勝手に 00:00〜01:00 を補完する誤動作を防ぐための安全網
 *
 * @param {string} messageText - 解析対象の Slack メッセージ本文
 * @returns {boolean} 時刻表現が含まれていれば true
 */
const hasExplicitTimeExpression = (messageText) =>
  /([0-9０-９]{1,2}\s*時)|([0-9０-９]{1,2}\s*[:：]\s*[0-9０-９]{2})|([0-9０-９]\s*(?:am|pm)\b)|(\b(?:am|pm)\b)|(正午|午前|午後|深夜|未明|早朝|朝|昼|夕方|夜)/i.test(
    messageText,
  );

/**
 * Date を JST の HH:MM 文字列に変換する
 *
 * @param {Date} date - 変換対象の日時
 * @returns {string} JST 基準の HH:MM
 */
const toJstHourMinute = (date) =>
  new Intl.DateTimeFormat('ja-JP', {
    timeZone: TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);

/**
 * メッセージに時刻が一切書かれていないのに、AI が 00:00 開始の時刻付き予定として返した場合に終日予定へ補正する
 * （例: 「12/30 忘年会」が 00:00〜01:00 になってしまう現象を防止する）
 *
 * @param {string} messageText - 解析対象の Slack メッセージ本文
 * @param {object} event - 正規化済みの予定データ
 * @returns {object} 必要なら終日予定へ補正した予定データ
 */
const coerceAllDayWhenNoTimeMentioned = (messageText, event) => {
  if (!event?.hasEvent || event.allDay || !event.startDateTime) {
    return event;
  }
  if (hasExplicitTimeExpression(messageText)) {
    return event;
  }
  const start = new Date(event.startDateTime);
  if (Number.isNaN(start.getTime()) || toJstHourMinute(start) !== '00:00') {
    return event;
  }
  const startDate = toJstDateString(start);
  let endDate = null;
  if (event.endDateTime) {
    const end = new Date(event.endDateTime);
    if (!Number.isNaN(end.getTime())) {
      // 終了がちょうど翌日以降の 00:00 の場合は排他的終了とみなして 1 ミリ秒前（前日）を最終日にする
      const adjustedEnd = toJstHourMinute(end) === '00:00' ? new Date(end.getTime() - 1) : end;
      const candidateEndDate = toJstDateString(adjustedEnd);
      if (candidateEndDate > startDate) {
        endDate = candidateEndDate;
      }
    }
  }
  return {
    ...event,
    allDay: true,
    date: startDate,
    endDate,
    startDateTime: null,
    endDateTime: null,
  };
};

/**
 * 複数行メッセージから、指定された予定に対応する行のテキストを推定して返す
 * 複数予定がある場合に「1行目には時刻があるが2行目には時刻が無い」ケースで、
 * 2行目だけ正しく時刻なし（終日補正対象）と判定できるようにするために使う
 *
 * @param {string} messageText - メッセージ全文
 * @param {object} event - 対象の予定データ
 * @returns {string} 対応する行テキスト（特定できない場合はメッセージ全文）
 */
const findRelevantLineForEvent = (messageText, event) => {
  const lines = messageText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= 1) {
    return messageText;
  }

  // タイトルまたは日付（月/日）が含まれる行を優先して探す
  const startDate = event.allDay ? event.date : event.startDateTime ? toJstDateString(new Date(event.startDateTime)) : null;
  const [, month, day] = startDate ? startDate.split('-').map(Number) : [];
  const matchedLine = lines.find((line) => {
    if (event.title && line.includes(event.title)) {
      return true;
    }
    if (month && day) {
      const half = toHalfWidthDigits(line);
      const dateRegex = new RegExp(`(?:0?${month}[/月]0?${day}(?:日)?)(?!\\d)`);
      return dateRegex.test(half);
    }
    return false;
  });

  return matchedLine ?? messageText;
};

/**
 * Slack メッセージ本文から予定情報（複数件対応）を抽出する
 * Gemini 呼び出し（lib/gemini.js）と正規化を組み合わせた、Bot 側の入口関数
 * 抽出は最大2回呼ぶ（初回＋日付の再抽出）ため、1回ごとの制限ではなく抽出全体で1つの予算
 * （既定30秒・`GEMINI_TIMEOUT_MS` で変更可能）を共有し、予算切れはタイムアウトエラーとして返す
 *
 * @param {string} messageText - 解析対象の Slack メッセージ本文
 * @param {object} [options={}] - DI用オプション（referenceDate, env, mockGemini, extractFn, timeoutMs）
 * @param {Date} [options.referenceDate] - 相対日付の基準日（既定: 現在日時）
 * @param {Function} [options.extractFn] - Gemini 呼び出し関数の差し替え（テスト用）
 * @param {number} [options.timeoutMs] - 抽出全体の制限時間（ミリ秒）。未指定時は env.GEMINI_TIMEOUT_MS → 既定30秒
 * @returns {Promise<{ hasEvent: boolean, events: Array<object> }>} 正規化された予定一覧
 */
export const extractEventsFromText = async (messageText, options = {}) => {
  if (!messageText || typeof messageText !== 'string' || !messageText.trim()) {
    throw new Error('解析対象のメッセージが空です。');
  }

  const trimmedText = messageText.trim();
  const env = options.env ?? process.env;
  const referenceDate = options.referenceDate ?? new Date();
  const prompt = buildExtractionPrompt(trimmedText, referenceDate);
  const extractFn = options.extractFn ?? extractEventFromMessage;

  // 初回と再抽出で別々の制限を付けると最悪 2 倍の時間固まるため、1つのタイマーで全体を区切る
  const timeoutMs = resolveGeminiTimeoutMs(env, options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  // 抽出関数は signal を無視する実装の可能性もあるため、こちら側でも予算切れで打ち切る
  const withSharedTimeout = (promise) => {
    let onAbort;
    const timeoutPromise = new Promise((_, reject) => {
      if (controller.signal.aborted) {
        reject(createGeminiTimeoutError(timeoutMs));
        return;
      }
      onAbort = () => reject(createGeminiTimeoutError(timeoutMs));
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (onAbort) {
        controller.signal.removeEventListener('abort', onAbort);
      }
    });
  };

  try {
    const raw = await withSharedTimeout(
      extractFn(trimmedText, {
        ...options,
        prompt,
        signal: controller.signal,
        timeoutMs,
      }),
    );

    let normalizedList = normalizeExtractedEvents(raw);

    // モックモード（MOCK_GEMINI=true）は固定ダミーを返すため、日付の照合・再抽出は行わない
    const mockEnabled = isMockGeminiEnabled(env, options);
    let mismatch =
      mockEnabled || normalizedList.events.length !== 1
        ? null
        : findExplicitDateMismatch(trimmedText, normalizedList.events[0]);

    // 単一予定で日付の食い違いがあった場合は1回だけ抽出し直す
    if (mismatch) {
      const retryPrompt =
        `${prompt}\n\n【修正指示】前回の抽出で日付を間違えました。` +
        `メッセージに書かれた日付は ${mismatch.explicitMonth}/${mismatch.explicitDay} です。` +
        'この日付をそのまま使って、もう一度抽出してください。';
      const retryRaw = await withSharedTimeout(
        extractFn(trimmedText, {
          ...options,
          prompt: retryPrompt,
          signal: controller.signal,
          timeoutMs,
        }),
      );
      normalizedList = normalizeExtractedEvents(retryRaw);
      mismatch =
        normalizedList.events.length === 1 ? findExplicitDateMismatch(trimmedText, normalizedList.events[0]) : null;
    }

    // それでも食い違う場合は、誤った日付で登録しないようエラーにする
    if (mismatch) {
      throw new Error(
        `メッセージの日付（${mismatch.explicitMonth}/${mismatch.explicitDay}）と抽出結果の日付（${mismatch.month}/${mismatch.day}）が一致しません。`,
      );
    }

    // メッセージ（または該当行）に時刻が書かれていないのに AI が 00:00 開始で返した場合は終日予定へ補正する
    if (!mockEnabled && normalizedList.hasEvent) {
      normalizedList = {
        hasEvent: true,
        events: normalizedList.events.map((event) =>
          coerceAllDayWhenNoTimeMentioned(findRelevantLineForEvent(trimmedText, event), event),
        ),
      };
    }

    return normalizedList;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Slack メッセージ本文から先頭1件の予定情報を抽出する（後方互換ラッパー）
 *
 * @param {string} messageText - 解析対象の Slack メッセージ本文
 * @param {object} [options={}] - DI用オプション
 * @returns {Promise<object>} 正規化された予定データ（予定が無い場合は { hasEvent: false }）
 */
export const extractEventFromText = async (messageText, options = {}) => {
  const result = await extractEventsFromText(messageText, options);
  if (!result.hasEvent || result.events.length === 0) {
    return { hasEvent: false };
  }
  return result.events[0];
};

/**
 * Slack メッセージオブジェクトから本文テキストを取り出す
 * text が空のブロック専用メッセージにも対応するため、blocks からも拾う
 *
 * @param {object} message - Slack のメッセージオブジェクト
 * @returns {string} メッセージ本文（取得できない場合は空文字）
 */
export const extractMessageText = (message) => {
  if (!message || typeof message !== 'object') {
    return '';
  }
  if (typeof message.text === 'string' && message.text.trim()) {
    return message.text.trim();
  }

  // ブロック専用メッセージ（text が空）の場合は各ブロックのテキストを連結する
  const blockTexts = (message.blocks ?? [])
    .flatMap((block) => {
      const candidates = [block?.text?.text, ...(block?.fields ?? []).map((field) => field?.text)];
      return candidates.filter((text) => typeof text === 'string' && text.trim());
    })
    .map((text) => text.trim());
  return blockTexts.join('\n');
};

/**
 * 予定データをスレッド返信用の1行サマリーに整形する
 *
 * @param {object} event - 正規化された予定データ
 * @returns {string} 表示用サマリー（例: 📅 文化祭準備 / 12月1日（火）終日）
 */
export const formatEventSummary = (event) => {
  if (!event?.title) {
    return '(タイトルなし)';
  }
  // 場所が分かればサマリーにも付けて、抽出内容をひと目で確認できるようにする
  const locationSuffix = event.location ? ` 場所：${event.location}` : '';
  if (event.allDay && event.date) {
    const dateRange = event.endDate && event.endDate > event.date ? `${event.date}〜${event.endDate}` : event.date;
    return `📅 ${event.title}（${dateRange} 終日）${locationSuffix}`;
  }
  if (event.startDateTime) {
    const start = new Date(event.startDateTime);
    const startDateString = toJstDateString(start);
    const startTimeString = new Intl.DateTimeFormat('ja-JP', {
      timeZone: TIMEZONE,
      hour: '2-digit',
      minute: '2-digit',
    }).format(start);
    // 時刻付き予定で日をまたぐ場合は終了日と終了時刻も表示する
    if (event.endDateTime) {
      const end = new Date(event.endDateTime);
      if (!Number.isNaN(end.getTime())) {
        const endDateString = toJstDateString(end);
        if (endDateString !== startDateString) {
          const endTimeString = new Intl.DateTimeFormat('ja-JP', {
            timeZone: TIMEZONE,
            hour: '2-digit',
            minute: '2-digit',
          }).format(end);
          return `📅 ${event.title}（${startDateString} ${startTimeString}〜${endDateString} ${endTimeString}）${locationSuffix}`;
        }
      }
    }
    return `📅 ${event.title}（${startDateString} ${startTimeString}〜）${locationSuffix}`;
  }
  return `📅 ${event.title}${locationSuffix}`;
};
