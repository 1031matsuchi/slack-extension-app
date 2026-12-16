import { google } from 'googleapis';
import { prisma } from './prisma.js';

const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar';
const DEFAULT_TIMEZONE = 'Asia/Tokyo';

/**
 * 設定値が有効（未設定・空文字・YOUR_ プレースホルダーでない）か判定する
 *
 * @param {string | undefined} value - 検証対象の環境変数値
 * @returns {boolean} 有効な値であれば true
 */
const isValidEnvValue = (value) => {
  if (!value || typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('YOUR_')) {
    return false;
  }
  return true;
};

/**
 * Google Calendar API 1回あたりの既定の制限時間（ミリ秒）。
 * googleapis は既定ではタイムアウトが無く、応答が止まると呼び出し元が無言で固まるため上限を設ける
 * （`GOOGLE_API_TIMEOUT_MS` で変更可能）
 */
export const DEFAULT_GOOGLE_API_TIMEOUT_MS = 20000;

/**
 * Google Calendar API 1回あたりの制限時間（ミリ秒）を決める（env.GOOGLE_API_TIMEOUT_MS → 既定値の優先順）
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] - 環境変数オブジェクト
 * @returns {number} 制限時間（ミリ秒）。不正な値は既定値に置き換える
 */
export const resolveGoogleApiTimeoutMs = (env = process.env) => {
  const ms = Number(env?.GOOGLE_API_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_GOOGLE_API_TIMEOUT_MS;
};

/**
 * Google Calendar API クライアントを生成する（案A: サービスアカウント認証）
 * 環境変数が未設定またはプレースホルダーの場合は null を返し、他 Bot への影響を隔離する
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] - 環境変数オブジェクト
 * @returns {import('googleapis').calendar_v3.Calendar | null} Calendar クライアント、または未設定時は null
 */
export function createCalendarClient(env = process.env) {
  const email = env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const rawPrivateKey = env.GOOGLE_PRIVATE_KEY;

  if (!isValidEnvValue(email) || !isValidEnvValue(rawPrivateKey)) {
    return null;
  }

  // .env 等でエスケープされた "\n" を実際の改行コードへ復元する
  const privateKey = rawPrivateKey.replace(/\\n/g, '\n');

  const auth = new google.auth.JWT({
    email: email.trim(),
    key: privateKey,
    scopes: [CALENDAR_SCOPE],
  });

  // Google API 呼び出し1回あたりの制限時間。googleapis 既定では制限が無く、通信が止まると
  // 呼び出し元が無言で固まるため、ここで上限を設ける（以降の全 API 呼び出しに適用される）
  google.options({ timeout: resolveGoogleApiTimeoutMs(env) });

  return google.calendar({ version: 'v3', auth });
}

/**
 * 指定ワークスペースの Google カレンダー設定を DB から取得する
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<object | null>} 設定レコード、または未設定・DB未接続時は null
 */
export async function getWorkspaceCalendarConfig(workspaceId, prismaClient = prisma) {
  if (!prismaClient || !workspaceId) {
    return null;
  }
  return prismaClient.workspaceCalendarConfig.findUnique({
    where: { workspaceId },
  });
}

const DEFAULT_CALENDAR_APP_NAME = 'message-calendar-bot';
const REMINDER_CALENDAR_APP_NAME = 'calendar-reminder-bot';

/**
 * カレンダー管理のスコープとなるアプリ名を正規化する（未指定時は message-calendar-bot）
 *
 * @param {string | undefined} appName - Slack アプリ名
 * @returns {string} 正規化されたアプリ名
 */
const resolveCalendarAppName = (appName) =>
  typeof appName === 'string' && appName.trim() ? appName.trim() : DEFAULT_CALENDAR_APP_NAME;

/**
 * 指定 Bot・ワークスペースのカレンダー（workspace_calendars テーブル）の行だけを一覧で取得する
 * Bot ごとに appName で完全に分離されており、他 Bot の設定とは共有しない
 * 従来の単一カレンダー設定へのフォールバックは行わない（管理画面で編集対象を正確に表示するため）
 * Prisma Client 未生成の古い環境では空配列を返す
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @param {object} [options={}] - 絞り込みオプション
 * @param {string} [options.appName='message-calendar-bot'] - 対象の Slack アプリ名
 * @returns {Promise<Array<{ googleCalendarId: string, label: string, isDefault: boolean }>>} カレンダーの行一覧
 */
export async function getWorkspaceCalendarRows(workspaceId, prismaClient = prisma, options = {}) {
  if (!workspaceId) {
    return [];
  }

  // Prisma Client 未生成の古い環境では findMany が無くても落ちないよう任意参照する
  const workspaceCalendarModel = prismaClient?.workspaceCalendar;
  if (!workspaceCalendarModel) {
    return [];
  }

  const appName = resolveCalendarAppName(options?.appName);
  const rows = await workspaceCalendarModel.findMany({
    where: { appName, workspaceId },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  });
  return rows.map((row) => ({
    googleCalendarId: row.googleCalendarId,
    label: row.label,
    isDefault: row.isDefault,
  }));
}

/**
 * 指定 Bot・ワークスペースのカレンダー（workspace_calendars）を1件保存する（追加・更新共通）
 * appName + workspaceId + googleCalendarId の組み合わせで一意。既定にする場合は同じ Bot 内の他のカレンダーの既定を外す
 * Prisma Client 未生成の古い環境では分かりやすいエラーを投げる（管理画面で対処方法を案内するため）
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {object} calendarData - 保存するカレンダー情報
 * @param {string} [calendarData.appName='message-calendar-bot'] - 対象の Slack アプリ名
 * @param {string} calendarData.googleCalendarId - Google カレンダーID
 * @param {string} calendarData.label - 表示名
 * @param {boolean} [calendarData.isDefault=false] - 既定のカレンダーにするか
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<object>} 保存したレコード
 */
export async function upsertWorkspaceCalendar(workspaceId, calendarData, prismaClient = prisma) {
  if (!prismaClient) {
    throw new Error('DATABASE_URL が未設定のため、カレンダーを保存できません。');
  }
  if (!workspaceId) {
    throw new Error('workspaceId が指定されていません。');
  }
  const googleCalendarId = calendarData?.googleCalendarId?.trim();
  if (!googleCalendarId) {
    throw new Error('Google カレンダーIDが指定されていません。');
  }
  const label = calendarData?.label?.trim();
  if (!label) {
    throw new Error('表示名（label）が指定されていません。');
  }
  const appName = resolveCalendarAppName(calendarData?.appName);
  const isDefault = calendarData?.isDefault === true;

  // Prisma Client 未生成の古い環境では workspaceCalendar が無くても落ちないよう先に検査する
  const workspaceCalendarModel = prismaClient.workspaceCalendar;
  if (!workspaceCalendarModel) {
    throw new Error(
      'Prisma Client が古いためカレンダーを保存できません。npx prisma generate --config prisma7.config.ts を実行してください。',
    );
  }

  // 既定にする場合は同じ Bot 内の他カレンダーの既定を外す（既定は Bot ごとに1件だけ）
  if (isDefault) {
    await workspaceCalendarModel.updateMany({
      where: { appName, workspaceId, isDefault: true },
      data: { isDefault: false },
    });
  }

  return workspaceCalendarModel.upsert({
    where: { appName_workspaceId_googleCalendarId: { appName, workspaceId, googleCalendarId } },
    create: { appName, workspaceId, googleCalendarId, label, isDefault },
    update: { label, isDefault },
  });
}

/**
 * 指定 Bot・ワークスペースのカレンダー（workspace_calendars）を1件削除する
 * 既定のカレンダーを削除した場合は、同じ Bot 内の残りのうち最も古いものを既定に昇格させる
 * DB未接続・Prisma Client 未生成の古い環境では 0 を返す
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string} googleCalendarId - 削除する Google カレンダーID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @param {object} [options={}] - 絞り込みオプション
 * @param {string} [options.appName='message-calendar-bot'] - 対象の Slack アプリ名
 * @returns {Promise<number>} 削除した件数
 */
export async function deleteWorkspaceCalendar(workspaceId, googleCalendarId, prismaClient = prisma, options = {}) {
  if (!workspaceId || !googleCalendarId) {
    return 0;
  }
  const workspaceCalendarModel = prismaClient?.workspaceCalendar;
  if (!workspaceCalendarModel) {
    return 0;
  }

  const appName = resolveCalendarAppName(options?.appName);
  const target = await workspaceCalendarModel.findUnique({
    where: { appName_workspaceId_googleCalendarId: { appName, workspaceId, googleCalendarId } },
  });
  const result = await workspaceCalendarModel.deleteMany({ where: { appName, workspaceId, googleCalendarId } });
  if (result.count > 0 && target?.isDefault) {
    const oldest = await workspaceCalendarModel.findFirst({
      where: { appName, workspaceId },
      orderBy: { createdAt: 'asc' },
    });
    if (oldest) {
      await workspaceCalendarModel.update({ where: { id: oldest.id }, data: { isDefault: true } });
    }
  }
  return result.count;
}

/**
 * 🗓️ リアクション時に使う登録先カレンダーの一覧を取得する（message-calendar-bot 用）
 * message-calendar-bot 専用の行（appName = 'message-calendar-bot'）のみを返す
 * 従来の単一カレンダー設定へのフォールバックは無い（2026-12-01 に廃止）
 * 無ければ空配列を返す（呼び出し元が設定案内を出す）
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<Array<{ googleCalendarId: string, label: string, isDefault: boolean }>>} 登録先カレンダー一覧
 */
export async function getRegistrationCalendars(workspaceId, prismaClient = prisma) {
  return getWorkspaceCalendarRows(workspaceId, prismaClient, { appName: DEFAULT_CALENDAR_APP_NAME });
}

/**
 * リマインド配信および App Home 予定閲覧の対象となるカレンダー一覧を取得する（calendar-reminder-bot 用）
 * 1) calendar-reminder-bot 専用の行（appName = 'calendar-reminder-bot'）を返す
 * 2) 未登録（0件）の場合のみ、旧 workspace_calendar_configs の単一設定を後方互換として返す
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<Array<{ googleCalendarId: string, label: string, isDefault: boolean }>>} リマインド対象カレンダー一覧
 */
export async function getReminderCalendars(workspaceId, prismaClient = prisma) {
  if (!workspaceId) {
    return [];
  }

  const rows = await getWorkspaceCalendarRows(workspaceId, prismaClient, { appName: REMINDER_CALENDAR_APP_NAME });
  if (rows.length > 0) {
    return rows;
  }

  // 未移行のワークスペース向け後方互換フォールバック
  const legacyConfig = await getWorkspaceCalendarConfig(workspaceId, prismaClient);
  const legacyCalendarId = legacyConfig?.googleCalendarId?.trim();
  if (!legacyCalendarId) {
    return [];
  }

  return [
    {
      googleCalendarId: legacyCalendarId,
      label: '既定のカレンダー',
      isDefault: true,
    },
  ];
}

/**
 * ワークスペースの Google カレンダー設定（カレンダーIDや通知先チャンネル）を保存・更新する
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {object} configData - 更新する設定値
 * @param {string} [configData.googleCalendarId] - Google カレンダーID
 * @param {string} [configData.reminderChannelId] - リマインド通知先 Slack チャンネルID
 * @param {string} [configData.updatedByUserId] - 更新した Slack ユーザーID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<object>} 保存・更新された設定レコード
 */
export async function upsertWorkspaceCalendarConfig(workspaceId, configData, prismaClient = prisma) {
  if (!prismaClient) {
    throw new Error('DATABASE_URL が未設定のため、設定を保存できません。');
  }
  if (!workspaceId) {
    throw new Error('workspaceId が指定されていません。');
  }

  const updateFields = {};
  if (configData.googleCalendarId !== undefined) {
    updateFields.googleCalendarId = configData.googleCalendarId;
  }
  if (configData.reminderChannelId !== undefined) {
    updateFields.reminderChannelId = configData.reminderChannelId;
  }
  if (configData.updatedByUserId !== undefined) {
    updateFields.updatedByUserId = configData.updatedByUserId;
  }

  return prismaClient.workspaceCalendarConfig.upsert({
    where: { workspaceId },
    create: {
      workspaceId,
      googleCalendarId: configData.googleCalendarId ?? '',
      reminderChannelId: configData.reminderChannelId ?? null,
      updatedByUserId: configData.updatedByUserId ?? null,
    },
    update: updateFields,
  });
}

/**
 * 日付を日本標準時（JST）の YYYY-MM-DD 形式へ変換する
 * すでに YYYY-MM-DD 形式の文字列が渡された場合はそのまま返す
 *
 * @param {Date | string} [targetDate=new Date()] - 対象日時または YYYY-MM-DD 文字列
 * @returns {string} JST 基準の YYYY-MM-DD 文字列
 */
export const formatJstDateString = (targetDate = new Date()) => {
  if (typeof targetDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(targetDate.trim())) {
    return targetDate.trim();
  }
  const baseDate = targetDate instanceof Date ? targetDate : new Date(targetDate);
  if (Number.isNaN(baseDate.getTime())) {
    throw new Error('無効な日付が指定されました。');
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DEFAULT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(baseDate);
};

/**
 * YYYY-MM-DD 形式の日付文字列に指定日数を加算（負数で減算）した文字列を返す
 * Google Calendar API の終日イベント終了日計算や App Home の前日・翌日切替に使用する
 *
 * @param {string} dateStr - 'YYYY-MM-DD' 形式の日付
 * @param {number} [days=1] - 加算する日数（前日は -1）
 * @returns {string} 'YYYY-MM-DD' 形式の計算結果
 */
export const shiftJstDateString = (dateStr, days = 1) => {
  const [year, month, day] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
};

const addDaysToDateString = shiftJstDateString;

/**
 * 複数カレンダーから集約した予定配列を「終日予定 → 時間指定予定（開始時刻昇順）」に並び替える
 * 元の配列は破壊せず、新しい配列を返す
 *
 * @param {Array<object>} events - Google Calendar イベント配列
 * @returns {Array<object>} ソート済みのイベント配列
 */
export const sortCalendarEvents = (events) => {
  if (!Array.isArray(events)) {
    return [];
  }
  return [...events].sort((a, b) => {
    const aIsAllDay = Boolean(a?.start?.date && !a?.start?.dateTime);
    const bIsAllDay = Boolean(b?.start?.date && !b?.start?.dateTime);
    if (aIsAllDay && !bIsAllDay) {
      return -1;
    }
    if (!aIsAllDay && bIsAllDay) {
      return 1;
    }
    if (aIsAllDay && bIsAllDay) {
      return (a.summary ?? '').localeCompare(b.summary ?? '', 'ja');
    }
    const aMs = Date.parse(a?.start?.dateTime ?? '');
    const bMs = Date.parse(b?.start?.dateTime ?? '');
    if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
      return aMs - bMs;
    }
    return (a.summary ?? '').localeCompare(b.summary ?? '', 'ja');
  });
};

/**
 * 予定データから Google Calendar API 用のイベントリソースを構築する
 *
 * @param {object} eventData - 予定データ
 * @param {string} eventData.title - 予定のタイトル
 * @param {string} [eventData.description] - 予定の説明
 * @param {string} [eventData.location] - 予定の場所
 * @param {boolean} [eventData.allDay] - 終日イベントフラグ
 * @param {string} [eventData.date] - 終日イベントの日付 (YYYY-MM-DD)
 * @param {string} [eventData.endDate] - 終日イベントの終了日 (YYYY-MM-DD)
 * @param {string} [eventData.startDateTime] - 開始日時 (ISO 8601)
 * @param {string} [eventData.endDateTime] - 終了日時 (ISO 8601)
 * @returns {object} Google Calendar API events.insert 用の requestBody
 */
export function buildGoogleEventResource(eventData) {
  if (!eventData?.title) {
    throw new Error('予定のタイトル（title）は必須です。');
  }

  const isAllDay = Boolean(eventData.allDay || (eventData.date && !eventData.startDateTime));

  if (isAllDay) {
    if (!eventData.date) {
      throw new Error('終日イベントには日付（date: YYYY-MM-DD）が必要です。');
    }
    // アプリ内部の endDate は「最終日を含む（inclusive）」形式のため、
    // Google Calendar API の排他的終了日（翌日指定）へ +1日 変換する
    const inclusiveEndDate =
      eventData.endDate && eventData.endDate > eventData.date ? eventData.endDate : eventData.date;
    const exclusiveEndDate = addDaysToDateString(inclusiveEndDate, 1);

    return {
      summary: eventData.title,
      description: eventData.description ?? undefined,
      ...(eventData.location ? { location: eventData.location } : {}),
      start: { date: eventData.date },
      end: { date: exclusiveEndDate },
    };
  }

  if (!eventData.startDateTime) {
    throw new Error('時間指定イベントには開始日時（startDateTime）が必要です。');
  }

  // 終了日時が省略された場合は開始の1時間後をデフォルトにする
  const endDateTime =
    eventData.endDateTime || new Date(new Date(eventData.startDateTime).getTime() + 60 * 60 * 1000).toISOString();

  return {
    summary: eventData.title,
    description: eventData.description ?? undefined,
    ...(eventData.location ? { location: eventData.location } : {}),
    start: { dateTime: eventData.startDateTime, timeZone: DEFAULT_TIMEZONE },
    end: { dateTime: endDateTime, timeZone: DEFAULT_TIMEZONE },
  };
}

/**
 * ワークスペースのカレンダー設定と Google Calendar クライアントを検証して返す内部ヘルパー
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {object} options - DI用オプション
 * @returns {Promise<{ calendar: object, calendarId: string }>}
 */
async function resolveCalendarContext(workspaceId, options = {}) {
  const calendar = options.calendarClient ?? createCalendarClient(options.env);
  if (!calendar) {
    throw new Error('Google サービスアカウント認証情報が設定されていません。');
  }

  // 呼び出し元が登録先カレンダーを指定した場合は DB の既定設定よりそちらを優先する（複数カレンダー選択用）
  if (options.googleCalendarId) {
    return { calendar, calendarId: options.googleCalendarId };
  }

  const db = options.prismaClient === undefined ? prisma : options.prismaClient;
  const config = await getWorkspaceCalendarConfig(workspaceId, db);
  if (!config?.googleCalendarId) {
    throw new Error(
      'このワークスペースには Google カレンダーが設定されていません。アプリのホーム画面から設定してください。',
    );
  }

  return { calendar, calendarId: config.googleCalendarId };
}

/**
 * Google Calendar API エラーをユーザー向けの分かりやすいメッセージへ変換する
 *
 * @param {Error & { code?: number, status?: number }} error - Google API からのエラー
 * @returns {Error} 変換後のエラー
 */
const wrapGoogleApiError = (error) => {
  const status = error?.code ?? error?.status ?? error?.response?.status;
  if (status === 403 || status === 404) {
    return new Error(
      'Google カレンダーへアクセスできません。カレンダーIDが正しいか、サービスアカウントに編集権限で共有されているか確認してください。',
    );
  }
  // 通信の制限時間切れ（google.options の timeout による中断）は、そのままでは英語の文言になるため日本語に直す
  if (/timeout|timed out|aborted due to timeout/i.test(error?.message ?? '')) {
    return new Error('Google カレンダーへの通信がタイムアウトしました。しばらく待ってから再度お試しください。');
  }
  return error;
};

/**
 * 指定の Google カレンダーID にサービスアカウントがアクセスできるか確認する
 * 個人カレンダーの登録時に、ID の誤りや未共有を保存前に検出するための検証用
 * 取得できればカレンダーの表示名（summary）とタイムゾーンを返す
 *
 * @param {string} calendarId - 確認する Google カレンダーID
 * @param {object} [options={}] - DI用オプション（calendarClient, env）
 * @returns {Promise<{ id: string, summary: string, timeZone: string }>} カレンダー情報
 */
export async function fetchCalendarInfo(calendarId, options = {}) {
  const trimmedId = calendarId?.trim();
  if (!trimmedId) {
    throw new Error('Google カレンダーIDが指定されていません。');
  }
  const calendar = options.calendarClient ?? createCalendarClient(options.env);
  if (!calendar) {
    throw new Error('Google サービスアカウント認証情報が設定されていません。');
  }
  try {
    const response = await calendar.calendars.get({ calendarId: trimmedId });
    return {
      id: response.data.id,
      summary: response.data.summary,
      timeZone: response.data.timeZone,
    };
  } catch (error) {
    throw wrapGoogleApiError(error);
  }
}

/**
 * 単発の予定をワークスペースの Google カレンダーへ登録する（アプリ①用）
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {object} eventData - 登録する予定データ
 * @param {object} [options={}] - DI用オプション（calendarClient, prismaClient, env, googleCalendarId）
 * @param {string} [options.googleCalendarId] - 登録先カレンダーID（指定時はワークスペースの既定設定より優先）
 * @returns {Promise<object>} 登録された Google Calendar イベントデータ
 */
export async function insertEvent(workspaceId, eventData, options = {}) {
  const { calendar, calendarId } = await resolveCalendarContext(workspaceId, options);
  const requestBody = buildGoogleEventResource(eventData);

  try {
    const response = await calendar.events.insert({
      calendarId,
      requestBody,
    });
    return response.data;
  } catch (error) {
    throw wrapGoogleApiError(error);
  }
}

/**
 * ワークスペースの Google カレンダーから指定の予定を削除する（message-calendar-bot 用）
 * 削除対象は Bot 経由で登録した予定とし、googleEventId は登録記録（calendar_event_registrations）から取得する
 * 既に削除済み（404 / 410）の場合はエラーにせず { alreadyDeleted: true } を返し、削除処理を冪等にする
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string} googleEventId - 削除する Google カレンダーイベントID
 * @param {object} [options={}] - DI用オプション（calendarClient, prismaClient, env, googleCalendarId）
 * @param {string} [options.googleCalendarId] - 削除対象のカレンダーID（登録記録のものを指定する）
 * @returns {Promise<object>} 削除結果（Google API の応答、または { alreadyDeleted: true }）
 */
export async function deleteEvent(workspaceId, googleEventId, options = {}) {
  if (!googleEventId) {
    throw new Error('削除する予定のID（googleEventId）が指定されていません。');
  }

  const { calendar, calendarId } = await resolveCalendarContext(workspaceId, options);

  try {
    const response = await calendar.events.delete({
      calendarId,
      eventId: googleEventId,
    });
    return response?.data ?? { deleted: true };
  } catch (error) {
    const status = error?.code ?? error?.status ?? error?.response?.status;
    // カレンダー側で既に削除されている場合は二重削除をエラーにしない
    if (status === 404 || status === 410) {
      return { alreadyDeleted: true };
    }
    throw wrapGoogleApiError(error);
  }
}

/**
 * 指定日（JST 基準の 00:00:00 〜 23:59:59）の予定一覧を Google カレンダーから取得する（アプリ③用）
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {Date | string} [targetDate=new Date()] - 取得対象の日付
 * @param {object} [options={}] - DI用オプション（calendarClient, prismaClient, env）
 * @returns {Promise<Array<object>>} 予定オブジェクトの配列
 */
export async function getUpcomingEvents(workspaceId, targetDate = new Date(), options = {}) {
  const { calendar, calendarId } = await resolveCalendarContext(workspaceId, options);

  // 日本標準時（+09:00）における対象日の YYYY-MM-DD を算出する
  const baseDate = targetDate instanceof Date ? targetDate : new Date(targetDate);
  const jstDateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: DEFAULT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(baseDate);

  const timeMin = `${jstDateStr}T00:00:00+09:00`;
  const timeMax = `${jstDateStr}T23:59:59+09:00`;

  try {
    const response = await calendar.events.list({
      calendarId,
      timeMin,
      timeMax,
      singleEvents: true,
      orderBy: 'startTime',
      timeZone: DEFAULT_TIMEZONE,
    });
    return response.data?.items ?? [];
  } catch (error) {
    throw wrapGoogleApiError(error);
  }
}

/**
 * 指定した複数 Google カレンダーから対象日（JST 00:00:00 〜 23:59:59）の予定を集約取得する
 * 1つのカレンダーで権限エラーや通信エラーが起きても他カレンダーの取得を継続する（Fault Isolation）
 * 取得した各イベントには取得元の識別用として calendarId と calendarLabel を付与し、終日→時間順で返す
 *
 * @param {Array<{ googleCalendarId: string, label?: string }>} calendars - 取得対象のカレンダー一覧
 * @param {Date | string} [targetDate=new Date()] - 対象日（Date または 'YYYY-MM-DD'）
 * @param {object} [options={}] - DI用オプション（calendarClient, env）
 * @returns {Promise<{ events: Array<object>, errors: Array<{ googleCalendarId: string, label: string, message: string }> }>} 集約予定とカレンダー単位のエラー一覧
 */
export async function getEventsForDateByCalendarIds(calendars, targetDate = new Date(), options = {}) {
  if (!Array.isArray(calendars) || calendars.length === 0) {
    return { events: [], errors: [] };
  }

  const calendar = options.calendarClient ?? createCalendarClient(options.env);
  if (!calendar) {
    throw new Error('Google サービスアカウント認証情報が設定されていません。');
  }

  const jstDateStr = formatJstDateString(targetDate);
  const timeMin = `${jstDateStr}T00:00:00+09:00`;
  const timeMax = `${jstDateStr}T23:59:59+09:00`;

  const aggregatedEvents = [];
  const errors = [];

  for (const cal of calendars) {
    const calendarId = cal?.googleCalendarId?.trim();
    if (!calendarId) {
      continue;
    }
    const calendarLabel = cal?.label?.trim() || calendarId;
    try {
      const response = await calendar.events.list({
        calendarId,
        timeMin,
        timeMax,
        singleEvents: true,
        orderBy: 'startTime',
        timeZone: DEFAULT_TIMEZONE,
      });
      for (const item of response.data?.items ?? []) {
        aggregatedEvents.push({
          ...item,
          calendarId,
          calendarLabel,
        });
      }
    } catch (error) {
      const wrapped = wrapGoogleApiError(error);
      errors.push({
        googleCalendarId: calendarId,
        label: calendarLabel,
        message: wrapped.message,
      });
    }
  }

  return {
    events: sortCalendarEvents(aggregatedEvents),
    errors,
  };
}

/**
 * タイトルを比較用に正規化する（全角→半角・前後空白除去・連続空白の圧縮・小文字化）
 * 「ダンスバトル」と「ダンスバトル 」や全角表記・空白揺れの違いを同一タイトルとして扱うため
 *
 * @param {string} title - 比較対象のタイトル
 * @returns {string} 正規化したタイトル
 */
const normalizeTitleForComparison = (title) =>
  typeof title === 'string' ? title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() : '';

/**
 * 予定の開始・終了をミリ秒（UNIX 時刻）に変換する
 * 抽出データ（startDateTime / endDateTime / date）と Google API の予定（start.dateTime / start.date）の両方に対応する
 * 終日は date の 00:00〜翌日 00:00 として扱う。読めない場合は null を返す
 *
 * @param {object} eventLike - 予定データ
 * @param {boolean} isStart - true なら開始、false なら終了
 * @returns {number | null} ミリ秒、または読めない場合は null
 */
const getEventBoundaryMs = (eventLike, isStart) => {
  const startValue = eventLike?.startDateTime ?? eventLike?.start?.dateTime;
  const endValue = eventLike?.endDateTime ?? eventLike?.end?.dateTime;
  if (startValue || endValue) {
    const value = isStart ? startValue : endValue;
    if (!value) {
      return null;
    }
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  const dateValue = eventLike?.date ?? eventLike?.start?.date;
  if (!dateValue) {
    return null;
  }
  const dayMs = Date.parse(`${dateValue}T00:00:00+09:00`);
  if (Number.isNaN(dayMs)) {
    return null;
  }
  if (isStart) {
    return dayMs;
  }
  // 終了側は Google API の end.date（排他的終了日）を使う。無ければ翌日 00:00
  const endDateValue = eventLike?.end?.date;
  if (endDateValue) {
    const endMs = Date.parse(`${endDateValue}T00:00:00+09:00`);
    return Number.isNaN(endMs) ? dayMs + 24 * 60 * 60 * 1000 : endMs;
  }
  return dayMs + 24 * 60 * 60 * 1000;
};

/**
 * タイトルからキーワードを切り出す（Gemini の keywords が無い場合の代替手段）
 * 漢字・ひらがな・カタカナ・英数字の連続を切り出し、数字だけのものと1文字のものは除く
 * （「12/1 避難訓練」の「12」だけでは他の予定と誤って一致するため）
 *
 * @param {string} title - 予定のタイトル
 * @returns {Array<string>} キーワード（最大5件・正規化済み）
 */
export const extractKeywordsFromTitle = (title) => {
  if (typeof title !== 'string') {
    return [];
  }
  const tokens =
    title
      .normalize('NFKC')
      .trim()
      .toLowerCase()
      .match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FCa-z0-9]+/gu) ?? [];
  return [...new Set(tokens.filter((token) => token.length >= 2 && !/^\d+$/.test(token)))].slice(0, 5);
};

/**
 * 新規登録する予定のキーワードを決める（Gemini の keywords があればそれを、無ければタイトルから切り出す）
 *
 * @param {object} eventData - 新規登録する予定データ
 * @returns {Array<string>} キーワード（正規化済み）
 */
const getEventKeywords = (eventData) => {
  const fromGemini = Array.isArray(eventData?.keywords)
    ? eventData.keywords
        .filter((item) => typeof item === 'string' && item.trim())
        .map((item) => item.normalize('NFKC').trim().toLowerCase())
        .filter((item) => item.length >= 2)
    : [];
  const unique = [...new Set(fromGemini)];
  return unique.length > 0 ? unique.slice(0, 5) : extractKeywordsFromTitle(eventData?.title);
};

/**
 * 新規登録しようとしている予定と重複・類似する既存予定を対象カレンダーから探す
 * 全件走査のうえ、完全一致を先頭に優先して最大3件返す（MC-06 の登録前チェック用）:
 *   1) 完全一致（isExactMatch: true）: 開始・終了日時が一致（exactTimeMatches）かつタイトルが一致するもの（自動スキップ対象）
 *   2) 時間帯重複（isTimeOverlap: true）: タイトルが異なっていても時間帯が重なっているもの（確認表示対象）
 *   3) キーワード一致: 固有名詞的なキーワードが1つ以上一致し、開始が前後2日以内にあるもの（確認表示対象）
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {object} eventData - 新規登録する予定データ（keywords / 連日終日の endDate を持つ場合はそれらも使う）
 * @param {object} [options={}] - DI用オプション（calendarClient, prismaClient, env, googleCalendarId）
 * @returns {Promise<Array<object>>} 重複・類似予定の配列（{ id, title, start, end, htmlLink, matchedKeywords, isExactMatch, isTimeOverlap }）
 */
export async function findSimilarEvents(workspaceId, eventData, options = {}) {
  const { calendar, calendarId } = await resolveCalendarContext(workspaceId, options);

  // 検索する時間範囲: 新規予定の開始の前後2日（キーワード一致は前後2日まで見るため）
  const isAllDay = Boolean(eventData?.allDay || (eventData?.date && !eventData?.startDateTime));
  let newStartMs;
  let newEndMs;
  if (isAllDay) {
    if (!eventData?.date) {
      return [];
    }
    newStartMs = Date.parse(`${eventData.date}T00:00:00+09:00`);
    // 連日予定（endDate あり）の場合は最終日の翌日 00:00（排他的終了）までを期間とする
    const inclusiveEndDate =
      eventData.endDate && eventData.endDate > eventData.date ? eventData.endDate : eventData.date;
    const exclusiveEndDate = addDaysToDateString(inclusiveEndDate, 1);
    newEndMs = Date.parse(`${exclusiveEndDate}T00:00:00+09:00`);
  } else {
    if (!eventData?.startDateTime) {
      return [];
    }
    newStartMs = Date.parse(eventData.startDateTime);
    newEndMs = eventData.endDateTime ? Date.parse(eventData.endDateTime) : newStartMs + 60 * 60 * 1000;
  }
  if (Number.isNaN(newStartMs) || Number.isNaN(newEndMs)) {
    return [];
  }
  const twoDaysMs = 2 * 24 * 60 * 60 * 1000;
  const timeMin = new Date(newStartMs - twoDaysMs).toISOString();
  const timeMax = new Date(newEndMs + twoDaysMs).toISOString();

  try {
    const response = await calendar.events.list({
      calendarId,
      timeMin,
      timeMax,
      singleEvents: true,
      orderBy: 'startTime',
      timeZone: DEFAULT_TIMEZONE,
    });
    const wantedTitle = normalizeTitleForComparison(eventData.title);
    const wantedKeywords = getEventKeywords(eventData);
    const exactResults = [];
    const similarResults = [];
    for (const item of response.data?.items ?? []) {
      if (!item?.summary) {
        continue;
      }
      const itemStartMs = getEventBoundaryMs(item, true);
      const itemEndMs = getEventBoundaryMs(item, false);
      if (itemStartMs === null || itemEndMs === null) {
        continue;
      }
      const titleMatches = normalizeTitleForComparison(item.summary) === wantedTitle;
      const exactTimeMatches = itemStartMs === newStartMs && itemEndMs === newEndMs;
      const overlaps = itemStartMs < newEndMs && itemEndMs > newStartMs;
      const candidateKeywords = extractKeywordsFromTitle(item.summary);
      const matchedKeywords = wantedKeywords.filter((keyword) => candidateKeywords.includes(keyword));
      const withinTwoDays = Math.abs(itemStartMs - newStartMs) <= twoDaysMs;

      // 1) 完全一致（同じ日時・同じタイトル）: 途中のキーワード一致で打ち切られないよう別枠で確実に拾う
      if (titleMatches && exactTimeMatches) {
        exactResults.push({
          id: item.id,
          title: item.summary,
          start: item.start,
          end: item.end,
          htmlLink: item.htmlLink,
          matchedKeywords: [],
          isExactMatch: true,
          isTimeOverlap: true,
        });
        continue;
      }

      // 2) 確認対象（同じ時間帯に重なる予定、またはキーワード一致かつ前後2日以内の予定）
      //    タイトルが異なる予定でも同じ日の同じ時間帯に重なっていれば確認メッセージを出す
      if (overlaps || (matchedKeywords.length > 0 && withinTwoDays)) {
        similarResults.push({
          id: item.id,
          title: item.summary,
          start: item.start,
          end: item.end,
          htmlLink: item.htmlLink,
          matchedKeywords: titleMatches && overlaps ? [] : matchedKeywords,
          isExactMatch: false,
          isTimeOverlap: overlaps,
        });
      }
    }
    // 完全一致を先頭に優先して最大3件返す
    return [...exactResults, ...similarResults].slice(0, 3);
  } catch (error) {
    throw wrapGoogleApiError(error);
  }
}
