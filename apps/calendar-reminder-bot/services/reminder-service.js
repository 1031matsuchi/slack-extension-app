import { getUpcomingEvents, getWorkspaceCalendarRows } from '../../../lib/google-calendar.js';
import { prisma } from '../../../lib/prisma.js';

const DEFAULT_TIMEZONE = 'Asia/Tokyo';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Date または日付文字列を安全に Date オブジェクトへ変換する
 *
 * @param {Date | string} [value=new Date()] - 変換対象の日時
 * @returns {Date} 変換後の Date オブジェクト
 */
const toDateObject = (value = new Date()) => (value instanceof Date ? value : new Date(value));

/**
 * 指定日時に日数を加算した新しい Date オブジェクトを返す（翌日分の算出用）
 *
 * @param {Date | string} baseDate - 基準日時
 * @param {number} days - 加算する日数
 * @returns {Date} 加算後の Date オブジェクト
 */
const addDays = (baseDate, days) => new Date(toDateObject(baseDate).getTime() + days * MS_PER_DAY);

/**
 * 日時を JST 基準の「MM/DD」形式へ変換する（リマインド見出し用）
 * Render 等のサーバーは UTC で動作するため、必ず Asia/Tokyo を明示する
 *
 * @param {Date | string} date - 対象日時
 * @returns {string} MM/DD 形式の文字列（例: 12/08）
 */
const formatJstMonthDay = (date) => {
  const parts = new Intl.DateTimeFormat('ja-JP', {
    timeZone: DEFAULT_TIMEZONE,
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(toDateObject(date));
  const month = parts.find((part) => part.type === 'month')?.value ?? '';
  const day = parts.find((part) => part.type === 'day')?.value ?? '';
  return `${month}/${day}`;
};

/**
 * ISO 8601 日時文字列を JST 基準の「HH:MM」形式へ変換する
 *
 * @param {string} dateTime - ISO 8601 日時文字列
 * @returns {string} HH:MM 形式の文字列（不正値の場合は空文字）
 */
const formatJstTime = (dateTime) => {
  if (!dateTime || typeof dateTime !== 'string') {
    return '';
  }
  const parsed = new Date(dateTime);
  if (Number.isNaN(parsed.getTime())) {
    return '';
  }
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: DEFAULT_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(parsed);
};

/**
 * Google Calendar イベントの表示用時刻ラベル（「終日」または「HH:MM〜HH:MM」）を組み立てる
 *
 * @param {object} event - Google Calendar イベントオブジェクト
 * @returns {string} 表示用時刻ラベル（時刻情報が無い場合は空文字）
 */
const formatEventTimeRange = (event) => {
  const startDateTime = event?.start?.dateTime;
  const endDateTime = event?.end?.dateTime;

  if (startDateTime) {
    const startText = formatJstTime(startDateTime);
    const endText = formatJstTime(endDateTime);
    if (startText && endText) {
      return `${startText}〜${endText}`;
    }
    return startText;
  }

  // start.date のみを持つイベントは Google Calendar 仕様上の終日予定
  if (event?.start?.date) {
    return '終日';
  }

  return '';
};

/**
 * 複数カレンダーから集めた予定を「終日予定を先頭 → 開始時刻の昇順」に並べ替える
 *
 * @param {Array<object>} events - Google Calendar イベント配列
 * @returns {Array<object>} 並べ替え済みのイベント配列
 */
const sortEventsByStart = (events) =>
  [...events].sort((a, b) => {
    const aIsAllDay = Boolean(a?.start?.date && !a?.start?.dateTime);
    const bIsAllDay = Boolean(b?.start?.date && !b?.start?.dateTime);
    if (aIsAllDay !== bIsAllDay) {
      return aIsAllDay ? -1 : 1;
    }

    const aTime = Date.parse(a?.start?.dateTime ?? a?.start?.date ?? '');
    const bTime = Date.parse(b?.start?.dateTime ?? b?.start?.date ?? '');
    if (Number.isNaN(aTime) && Number.isNaN(bTime)) {
      return 0;
    }
    if (Number.isNaN(aTime)) {
      return 1;
    }
    if (Number.isNaN(bTime)) {
      return -1;
    }
    return aTime - bTime;
  });

/**
 * 1日分の予定一覧を Slack 投稿用のシンプル表示テキストへ変換する
 * App Home の「📅 今日の予定を今すぐ確認」ボタンからも共通利用される
 *
 * @param {Array<object>} events - Google Calendar イベント配列
 * @param {Date | string} [targetDate] - 見出しに表示する対象日（省略時は見出しなし）
 * @param {object} [options={}] - 表示オプション
 * @param {string} [options.label='本日'] - 見出し・0件メッセージに使う日付ラベル（例: '本日', '明日'）
 * @returns {string} Slack 投稿用テキスト
 */
export function formatReminderMessage(events, targetDate, options = {}) {
  const label = options.label ?? '本日';
  const header = targetDate ? `📅 ${label}（${formatJstMonthDay(targetDate)}）の予定` : '';

  if (!Array.isArray(events) || events.length === 0) {
    const emptyLine = `${label}の予定はありません。`;
    return header ? `${header}\n${emptyLine}` : emptyLine;
  }

  const lines = sortEventsByStart(events).map((event) => {
    const timeLabel = formatEventTimeRange(event);
    const title = event?.summary || '(タイトルなし)';
    return timeLabel ? `• ${timeLabel} ${title}` : `• ${title}`;
  });

  return header ? `${header}\n${lines.join('\n')}` : lines.join('\n');
}

/**
 * 当日＋翌日の2日分の予定をまとめて Slack 投稿用テキストへ変換する
 * 予定が0件の日もスキップせず「予定はありません。」と明示する
 *
 * @param {object} params - 2日分の予定データ
 * @param {Date | string} params.todayDate - 当日の基準日時
 * @param {Array<object>} params.todayEvents - 当日の予定配列
 * @param {Date | string} params.tomorrowDate - 翌日の基準日時
 * @param {Array<object>} params.tomorrowEvents - 翌日の予定配列
 * @returns {string} Slack 投稿用テキスト
 */
export function formatTwoDayReminderMessage({ todayDate, todayEvents, tomorrowDate, tomorrowEvents }) {
  const todaySection = formatReminderMessage(todayEvents, todayDate, { label: '本日' });
  const tomorrowSection = formatReminderMessage(tomorrowEvents, tomorrowDate, { label: '明日' });
  return `${todaySection}\n\n${tomorrowSection}`;
}

/**
 * リマインド対象とする Google カレンダーID 一覧を解決する
 * 新仕様の共有カレンダー（WorkspaceCalendar）を全件優先し、1件も無ければ旧単一設定へフォールバックする
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string | null | undefined} fallbackCalendarId - 旧 WorkspaceCalendarConfig.googleCalendarId
 * @param {import('@prisma/client').PrismaClient} prismaClient - PrismaClient
 * @param {Function} getCalendarRowsFn - 共有カレンダー一覧取得関数（DI用）
 * @returns {Promise<Array<string>>} 対象とする Google カレンダーID の配列（重複排除済み）
 */
export async function resolveReminderCalendarIds(
  workspaceId,
  fallbackCalendarId,
  prismaClient,
  getCalendarRowsFn = getWorkspaceCalendarRows,
) {
  const sharedRows = await getCalendarRowsFn(workspaceId, prismaClient);
  const sharedIds = Array.isArray(sharedRows)
    ? [...new Set(sharedRows.map((row) => row?.googleCalendarId?.trim()).filter(Boolean))]
    : [];

  if (sharedIds.length > 0) {
    return sharedIds;
  }

  if (typeof fallbackCalendarId === 'string' && fallbackCalendarId.trim()) {
    return [fallbackCalendarId.trim()];
  }

  return [];
}

/**
 * 複数の Google カレンダーから指定日の予定をまとめて取得する
 * 1つのカレンダー取得に失敗しても他カレンダーの予定を落とさないよう個別に隔離し、全件失敗時のみ例外を投げる
 *
 * @param {object} params - 取得パラメータ
 * @param {string} params.workspaceId - Slack ワークスペースID
 * @param {Array<string>} params.calendarIds - 取得対象の Google カレンダーID 一覧
 * @param {Date} params.targetDate - 取得対象日
 * @param {Function} params.getUpcomingEventsFn - 予定取得関数（DI用）
 * @param {object} [params.calendarClient] - Google Calendar クライアント（DI用）
 * @param {import('@prisma/client').PrismaClient} [params.prismaClient] - PrismaClient
 * @param {NodeJS.ProcessEnv} [params.env] - 環境変数
 * @returns {Promise<Array<object>>} 結合・時系列ソート済みの予定配列
 */
async function fetchEventsAcrossCalendars({
  workspaceId,
  calendarIds,
  targetDate,
  getUpcomingEventsFn,
  calendarClient,
  prismaClient,
  env,
}) {
  const results = await Promise.allSettled(
    calendarIds.map((googleCalendarId) =>
      getUpcomingEventsFn(workspaceId, targetDate, {
        googleCalendarId,
        calendarClient,
        prismaClient,
        env,
      }),
    ),
  );

  const collected = [];
  let firstError = null;
  let succeededCount = 0;

  for (const result of results) {
    if (result.status === 'fulfilled') {
      succeededCount += 1;
      if (Array.isArray(result.value)) {
        collected.push(...result.value);
      }
    } else if (!firstError) {
      firstError = result.reason;
    }
  }

  // 全カレンダーの取得に失敗した場合だけエラーとして呼び出し元（ワークスペース単位の隔離）へ通知する
  if (succeededCount === 0 && firstError) {
    throw firstError;
  }

  return sortEventsByStart(collected);
}

/**
 * リマインド設定済みのワークスペースを対象に、当日＋翌日の予定配信を行う（Cron 実行用）
 * 1つのワークスペースで失敗しても他ワークスペースの処理を止めないよう個別に try...catch で隔離している
 *
 * @param {object} params - 実行パラメータ
 * @param {Function} params.postMessage - Slack 投稿用コールバック (workspaceId, channelId, text) => Promise<void>
 * @param {import('@prisma/client').PrismaClient | null} [params.prismaClient=prisma] - DI用 PrismaClient
 * @param {object} [params.calendarClient] - DI用 Google Calendar クライアント
 * @param {Date | string} [params.targetDate=new Date()] - 配信の基準日時（当日）
 * @param {NodeJS.ProcessEnv} [params.env=process.env] - 環境変数
 * @param {Function} [params.getUpcomingEventsFn=getUpcomingEvents] - 予定取得関数（テストDI用）
 * @param {Function} [params.getWorkspaceCalendarRowsFn=getWorkspaceCalendarRows] - 共有カレンダー取得関数（テストDI用）
 * @returns {Promise<{ total: number, succeeded: number, failed: number, errors: Array<object> }>}
 */
export async function sendDailyReminders({
  postMessage,
  prismaClient = prisma,
  calendarClient,
  targetDate = new Date(),
  env = process.env,
  getUpcomingEventsFn = getUpcomingEvents,
  getWorkspaceCalendarRowsFn = getWorkspaceCalendarRows,
} = {}) {
  if (!prismaClient) {
    throw new Error('DATABASE_URL が未設定のため、リマインド対象を取得できません。');
  }
  if (typeof postMessage !== 'function') {
    throw new Error('postMessage 関数が指定されていません。');
  }

  // 共有カレンダー（WorkspaceCalendar）のみ設定しているワークスペースも対象に含めるため、
  // 通知先チャンネル（reminderChannelId）が設定されている全ワークスペースを取得する
  const configs = await prismaClient.workspaceCalendarConfig.findMany({
    where: {
      reminderChannelId: { not: null },
    },
  });

  const todayDate = toDateObject(targetDate);
  const tomorrowDate = addDays(todayDate, 1);

  const errors = [];
  for (const config of configs) {
    try {
      if (!config.workspaceId) {
        throw new Error('workspaceId が設定されていません。');
      }
      if (!config.reminderChannelId) {
        throw new Error('リマインド通知先チャンネルが設定されていません。');
      }

      const calendarIds = await resolveReminderCalendarIds(
        config.workspaceId,
        config.googleCalendarId,
        prismaClient,
        getWorkspaceCalendarRowsFn,
      );

      if (calendarIds.length === 0) {
        throw new Error('リマインド対象の Google カレンダーが設定されていません。');
      }

      // 当日分と翌日分を並行取得して待ち時間を短縮する
      const [todayEvents, tomorrowEvents] = await Promise.all([
        fetchEventsAcrossCalendars({
          workspaceId: config.workspaceId,
          calendarIds,
          targetDate: todayDate,
          getUpcomingEventsFn,
          calendarClient,
          prismaClient,
          env,
        }),
        fetchEventsAcrossCalendars({
          workspaceId: config.workspaceId,
          calendarIds,
          targetDate: tomorrowDate,
          getUpcomingEventsFn,
          calendarClient,
          prismaClient,
          env,
        }),
      ]);

      const text = formatTwoDayReminderMessage({
        todayDate,
        todayEvents,
        tomorrowDate,
        tomorrowEvents,
      });

      await postMessage(config.workspaceId, config.reminderChannelId, text);
    } catch (error) {
      errors.push({
        workspaceId: config.workspaceId,
        message: error.message,
      });
    }
  }

  return {
    total: configs.length,
    succeeded: configs.length - errors.length,
    failed: errors.length,
    errors,
  };
}
