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

/**
 * 指定ワークスペースで利用できる Google カレンダーの一覧を取得する（message-calendar-bot 用）
 * 優先順: 1) workspace_calendars テーブルの行（isDefault 降順・作成日昇順）
 *          2) 行が無い場合は従来の workspace_calendar_configs の単一カレンダーを既定として返す
 * どちらも無い場合は空配列を返す（呼び出し元が設定案内を出す）
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<Array<{ googleCalendarId: string, label: string, isDefault: boolean }>>} カレンダー一覧
 */
export async function getWorkspaceCalendars(workspaceId, prismaClient = prisma) {
  if (!workspaceId) {
    return [];
  }

  // 新テーブルに登録があればそちらを正とする（Prisma Client 未生成の古い環境では findMany が無くても落ちないよう任意参照する）
  const workspaceCalendarModel = prismaClient?.workspaceCalendar;
  if (workspaceCalendarModel) {
    const rows = await workspaceCalendarModel.findMany({
      where: { workspaceId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
    if (rows.length > 0) {
      return rows.map((row) => ({
        googleCalendarId: row.googleCalendarId,
        label: row.label,
        isDefault: row.isDefault,
      }));
    }
  }

  // 後方互換: 従来の単一カレンダー設定だけがあるワークスペースはそれを既定の1件として扱う
  const config = await getWorkspaceCalendarConfig(workspaceId, prismaClient);
  if (config?.googleCalendarId) {
    return [{ googleCalendarId: config.googleCalendarId, label: '既定のカレンダー', isDefault: true }];
  }

  return [];
}

/**
 * 指定ユーザーの個人 Google カレンダー登録を取得する（message-calendar-bot 用）
 * 1ユーザー1件。未登録・DB未接続・Prisma Client 未生成の古い環境では null を返す
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string} userId - Slack ユーザーID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<{ googleCalendarId: string, label: string, isDefault: boolean } | null>} 個人カレンダー、または未登録時は null
 */
export async function getUserCalendar(workspaceId, userId, prismaClient = prisma) {
  if (!workspaceId || !userId) {
    return null;
  }

  // Prisma Client 未生成の古い環境では userCalendar が無くても落ちないよう任意参照する
  const userCalendarModel = prismaClient?.userCalendar;
  if (!userCalendarModel) {
    return null;
  }

  const row = await userCalendarModel.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
  });
  if (!row) {
    return null;
  }

  return { googleCalendarId: row.googleCalendarId, label: row.label, isDefault: true };
}

/**
 * 📅 リアクション時に使う登録先カレンダーの一覧を取得する（message-calendar-bot 用）
 * 優先順: 1) リアクションしたユーザーの個人カレンダー（1件）
 *          2) 個人カレンダーが無ければワークスペースのカレンダー一覧（getWorkspaceCalendars と同じ）
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string} [userId] - 📅 を付けた Slack ユーザーID（未指定時はワークスペースのカレンダーのみ）
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<Array<{ googleCalendarId: string, label: string, isDefault: boolean }>>} 登録先カレンダー一覧
 */
export async function getRegistrationCalendars(workspaceId, userId, prismaClient = prisma) {
  const personal = await getUserCalendar(workspaceId, userId, prismaClient);
  if (personal) {
    return [personal];
  }
  return getWorkspaceCalendars(workspaceId, prismaClient);
}

/**
 * 指定の Google カレンダーID がワークスペース内で他のユーザーに個人カレンダーとして登録済みか調べる
 * 他人のカレンダーを自分のものとして登録する「横取り」を防ぐための検査用
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string} googleCalendarId - 調べる Google カレンダーID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<object | null>} 登録レコード（userId を含む）、または未登録時は null
 */
export async function findUserCalendarByCalendarId(workspaceId, googleCalendarId, prismaClient = prisma) {
  if (!workspaceId || !googleCalendarId) {
    return null;
  }
  const userCalendarModel = prismaClient?.userCalendar;
  if (!userCalendarModel) {
    return null;
  }
  return userCalendarModel.findFirst({
    where: { workspaceId, googleCalendarId },
  });
}

/**
 * ユーザーの個人 Google カレンダーを保存・更新する（1ユーザー1件で上書き）
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string} userId - 登録する Slack ユーザーID
 * @param {object} calendarData - 保存する値
 * @param {string} calendarData.googleCalendarId - 本人の Google カレンダーID
 * @param {string} [calendarData.label] - 表示名（空の場合は「マイカレンダー」）
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<object>} 保存・更新された登録レコード
 */
export async function upsertUserCalendar(workspaceId, userId, calendarData, prismaClient = prisma) {
  if (!prismaClient) {
    throw new Error('DATABASE_URL が未設定のため、設定を保存できません。');
  }
  if (!workspaceId || !userId) {
    throw new Error('workspaceId と userId が指定されていません。');
  }
  const googleCalendarId = calendarData?.googleCalendarId?.trim();
  if (!googleCalendarId) {
    throw new Error('Google カレンダーIDが指定されていません。');
  }
  const label = calendarData?.label?.trim() || 'マイカレンダー';

  // Prisma Client が古い（generate 未実行）と userCalendar が無く、意味不明な TypeError になるため先に検出する
  if (!prismaClient.userCalendar) {
    throw new Error(
      'Prisma Client が古いため個人カレンダーを保存できません。npx prisma generate --config prisma7.config.ts を実行してください。',
    );
  }

  return prismaClient.userCalendar.upsert({
    where: { workspaceId_userId: { workspaceId, userId } },
    create: { workspaceId, userId, googleCalendarId, label },
    update: { googleCalendarId, label },
  });
}

/**
 * ユーザーの個人 Google カレンダー登録を解除する（行が無くてもエラーにしない）
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string} userId - 解除する Slack ユーザーID
 * @param {import('@prisma/client').PrismaClient | null} [prismaClient=prisma] - PrismaClient
 * @returns {Promise<number>} 削除した件数（0 または 1）
 */
export async function deleteUserCalendar(workspaceId, userId, prismaClient = prisma) {
  if (!prismaClient || !workspaceId || !userId) {
    return 0;
  }
  const userCalendarModel = prismaClient?.userCalendar;
  if (!userCalendarModel) {
    return 0;
  }
  const result = await userCalendarModel.deleteMany({
    where: { workspaceId, userId },
  });
  return result.count;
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
 * YYYY-MM-DD 形式の日付文字列に指定日数を加算した文字列を返す
 * Google Calendar API の終日イベント終了日（排他的）を計算するために使用する
 *
 * @param {string} dateStr - 'YYYY-MM-DD' 形式の日付
 * @param {number} [days=1] - 加算する日数
 * @returns {string} 'YYYY-MM-DD' 形式の計算結果
 */
const addDaysToDateString = (dateStr, days = 1) => {
  const [year, month, day] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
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
    // Google Calendar API の終日イベントは終了日が排他的（翌日指定）のため +1日 する
    const endDate = eventData.endDate || addDaysToDateString(eventData.date, 1);

    return {
      summary: eventData.title,
      description: eventData.description ?? undefined,
      ...(eventData.location ? { location: eventData.location } : {}),
      start: { date: eventData.date },
      end: { date: endDate },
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
 * タイトルを比較用に正規化する（全角→半角・前後空白除去・小文字化）
 * 「ダンスバトル」と「ダンスバトル 」や全角表記の違いを同一タイトルとして扱うため
 *
 * @param {string} title - 比較対象のタイトル
 * @returns {string} 正規化したタイトル
 */
const normalizeTitleForComparison = (title) =>
  typeof title === 'string' ? title.normalize('NFKC').trim().toLowerCase() : '';

/**
 * 新規登録しようとしている予定と「同じ内容」の予定を対象カレンダーから探す
 * 判定: 時間が重なっている かつ タイトルが一致するもの（最大3件）
 * 登録前の重複確認（MC-06）に使う
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {object} eventData - 新規登録する予定データ
 * @param {object} [options={}] - DI用オプション（calendarClient, prismaClient, env, googleCalendarId）
 * @returns {Promise<Array<object>>} 似た予定の配列（{ id, title, start, end, htmlLink }）
 */
export async function findSimilarEvents(workspaceId, eventData, options = {}) {
  const { calendar, calendarId } = await resolveCalendarContext(workspaceId, options);

  // 検索する時間範囲: 時刻付きは開始〜終了、終日はその日の 00:00〜翌日 00:00
  const isAllDay = Boolean(eventData?.allDay || (eventData?.date && !eventData?.startDateTime));
  let timeMin;
  let timeMax;
  if (isAllDay) {
    if (!eventData?.date) {
      return [];
    }
    timeMin = `${eventData.date}T00:00:00+09:00`;
    timeMax = `${addDaysToDateString(eventData.date, 1)}T00:00:00+09:00`;
  } else {
    if (!eventData?.startDateTime) {
      return [];
    }
    timeMin = eventData.startDateTime;
    timeMax =
      eventData.endDateTime || new Date(new Date(eventData.startDateTime).getTime() + 60 * 60 * 1000).toISOString();
  }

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
    return (response.data?.items ?? [])
      .filter((item) => item?.summary && normalizeTitleForComparison(item.summary) === wantedTitle)
      .slice(0, 3)
      .map((item) => ({
        id: item.id,
        title: item.summary,
        start: item.start,
        end: item.end,
        htmlLink: item.htmlLink,
      }));
  } catch (error) {
    throw wrapGoogleApiError(error);
  }
}
