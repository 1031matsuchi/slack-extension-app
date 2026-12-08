import {
  formatJstDateString,
  getEventsForDateByCalendarIds,
  getReminderCalendars,
  shiftJstDateString,
  sortCalendarEvents,
} from '../../../lib/google-calendar.js';
import { prisma } from '../../../lib/prisma.js';

const JST_TIMEZONE = 'Asia/Tokyo';
const WEEKDAY_LABELS = ['日', '月', '火', '水', '木', '金', '土'];

/**
 * YYYY-MM-DD 形式の日付文字列から JST 基準の曜日・土日フラグ・表示用文字列を構築する
 * マシンのローカルタイムゾーンに依存しないよう UTC 日付として安全に曜日を計算する
 *
 * @param {string} dateStr - 'YYYY-MM-DD' 形式の日付文字列
 * @returns {{ targetDateStr: string, displayDateStr: string, dayOfWeek: number, isWeekend: boolean }}
 */
const buildDateMeta = (dateStr) => {
  const [year, month, day] = dateStr.split('-').map(Number);
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  const dayOfWeek = utcDate.getUTCDay();
  const weekdayLabel = WEEKDAY_LABELS[dayOfWeek];
  return {
    targetDateStr: dateStr,
    displayDateStr: `${year}年${month}月${day}日（${weekdayLabel}）`,
    dayOfWeek,
    isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
  };
};

/**
 * ISO 8601 日時文字列を JST の HH:MM 形式へ変換する
 *
 * @param {string | undefined} dateTimeStr - ISO 8601 日時文字列
 * @returns {string} 'HH:MM' 形式の時刻（変換不可時は空文字）
 */
const formatJstTime = (dateTimeStr) => {
  if (!dateTimeStr) {
    return '';
  }
  const date = new Date(dateTimeStr);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: JST_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
};

/**
 * 実行日時とスロット（morning / evening）からリマインド対象日と土日判定を解決する
 * - morning（または未指定で JST 12:00 未満）: 当日分（isTomorrow: false）
 * - evening（または未指定で JST 12:00 以降）: 翌日分（isTomorrow: true）
 *
 * @param {Date | string} [now=new Date()] - 基準となる現在日時
 * @param {'morning' | 'evening' | null} [slot=null] - 明示指定スロット（クエリパラメータ等）
 * @returns {{ slot: 'morning' | 'evening', isTomorrow: boolean, targetDateStr: string, displayDateStr: string, dayOfWeek: number, isWeekend: boolean }}
 */
export function resolveReminderTargetDate(now = new Date(), slot = null) {
  const baseDate = now instanceof Date ? now : new Date(now);
  const todayJst = formatJstDateString(baseDate);

  // Node.js の Intl は深夜 0 時を '24' として返す場合があるため % 24 で 0〜23 に正規化する
  const jstHour =
    Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: JST_TIMEZONE,
        hour: '2-digit',
        hour12: false,
      }).format(baseDate),
    ) % 24;

  const resolvedSlot = slot === 'morning' || slot === 'evening' ? slot : jstHour < 12 ? 'morning' : 'evening';
  const isTomorrow = resolvedSlot === 'evening';
  const targetDateStr = isTomorrow ? shiftJstDateString(todayJst, 1) : todayJst;

  return {
    slot: resolvedSlot,
    isTomorrow,
    ...buildDateMeta(targetDateStr),
  };
}

/**
 * リマインド通知を送信すべきかどうかを判定する（REM-06: 土日 0 件無通知ルール）
 * - 予定が 1 件以上ある場合: 曜日を問わず常に通知する（true）
 * - 予定が 0 件の場合: 対象日が平日（月〜金）なら通知し（true）、土日なら無通知（false）
 *
 * @param {Array<object>} events - 対象日の集約予定配列
 * @param {boolean} isWeekend - 対象日が土曜日または日曜日かどうか
 * @returns {boolean} 通知を送信する場合は true、無通知スキップする場合は false
 */
export function shouldSendReminder(events, isWeekend) {
  const hasEvents = Array.isArray(events) && events.length > 0;
  if (hasEvents) {
    return true;
  }
  return !isWeekend;
}

/**
 * 予定一覧を Slack 投稿用テキストへ整形する（REM-05）
 * 終日予定 → 時間指定予定（開始時刻昇順）にソートし、時刻・タイトル・取得元カレンダー名・場所を表示する
 *
 * @param {Array<object>} events - Google Calendar イベント配列
 * @param {object | Date | string} [optionsOrDate={}] - 整形オプション（{ targetDateStr, displayDateStr, isTomorrow }）または Date/文字列
 * @returns {string} Slack 投稿用テキスト
 */
export function formatReminderMessage(events, optionsOrDate = {}) {
  let isTomorrow = false;
  let displayDateStr = '';

  if (optionsOrDate instanceof Date || typeof optionsOrDate === 'string') {
    displayDateStr = buildDateMeta(formatJstDateString(optionsOrDate)).displayDateStr;
  } else if (optionsOrDate && typeof optionsOrDate === 'object') {
    isTomorrow = Boolean(optionsOrDate.isTomorrow);
    if (optionsOrDate.displayDateStr) {
      displayDateStr = optionsOrDate.displayDateStr;
    } else if (optionsOrDate.targetDateStr) {
      displayDateStr = buildDateMeta(optionsOrDate.targetDateStr).displayDateStr;
    }
  }

  const dayLabel = isTomorrow ? '明日' : '本日';
  const header = displayDateStr ? `📅 *${dayLabel}の予定（${displayDateStr}）*` : `📅 *${dayLabel}の予定*`;

  const sortedEvents = sortCalendarEvents(events);
  if (sortedEvents.length === 0) {
    return `${header}\n${dayLabel}の予定はありません。`;
  }

  const lines = sortedEvents.map((event) => {
    const isAllDay = Boolean(event?.start?.date && !event?.start?.dateTime);
    const timeLabel = isAllDay
      ? '【終日】'
      : `${formatJstTime(event?.start?.dateTime)}${event?.end?.dateTime ? `〜${formatJstTime(event.end.dateTime)}` : ''}`;
    const title = event?.summary || '(タイトルなし)';
    const calendarTag = event?.calendarLabel ? ` [${event.calendarLabel}]` : '';
    const locationTag = event?.location ? ` （場所: ${event.location}）` : '';
    const prefix = timeLabel ? `${timeLabel} ` : '';
    return `• ${prefix}${title}${calendarTag}${locationTag}`;
  });

  return `${header}\n${lines.join('\n')}`;
}

/**
 * リマインド通知先チャンネルが設定済みの全ワークスペースへ定時予定リマインドを配信する（Cron 実行用）
 * 1つのワークスペースや1つのカレンダーでエラーが発生しても他ワークスペースの配信を止めないよう隔離する（Fault Isolation）
 *
 * @param {object} params - 実行パラメータ
 * @param {Function} params.postMessage - Slack 投稿用コールバック (workspaceId, channelId, text) => Promise<void>
 * @param {Date | string} [params.now=new Date()] - 基準日時
 * @param {'morning' | 'evening' | null} [params.slot=null] - 配信スロット（morning=当日, evening=翌日）
 * @param {Date | string | null} [params.targetDate=null] - 対象日を直接固定する場合の日付（テスト・手動実行用）
 * @param {import('@prisma/client').PrismaClient | null} [params.prismaClient=prisma] - DI用 PrismaClient
 * @param {object} [params.calendarClient] - DI用 Google Calendar クライアント
 * @param {NodeJS.ProcessEnv} [params.env=process.env] - DI用環境変数
 * @param {Function} [params.getReminderCalendarsFn=getReminderCalendars] - DI用リマインド対象カレンダー取得関数
 * @param {Function} [params.getEventsForDateByCalendarIdsFn=getEventsForDateByCalendarIds] - DI用複数カレンダー予定集約関数
 * @returns {Promise<{ total: number, succeeded: number, skipped: number, failed: number, targetDate: string, isTomorrow: boolean, isWeekend: boolean, errors: Array<object> }>}
 */
export async function sendDailyReminders({
  postMessage,
  now = new Date(),
  slot = null,
  targetDate = null,
  prismaClient = prisma,
  calendarClient,
  env = process.env,
  getReminderCalendarsFn = getReminderCalendars,
  getEventsForDateByCalendarIdsFn = getEventsForDateByCalendarIds,
} = {}) {
  if (!prismaClient) {
    throw new Error('DATABASE_URL が未設定のため、リマインド対象を取得できません。');
  }
  if (typeof postMessage !== 'function') {
    throw new Error('postMessage 関数が指定されていません。');
  }

  // targetDate が明示指定された場合はその日付を対象とし、通常時は now + slot から解決する
  const targetInfo = targetDate
    ? { slot: slot ?? 'morning', isTomorrow: slot === 'evening', ...buildDateMeta(formatJstDateString(targetDate)) }
    : resolveReminderTargetDate(now, slot);

  // 通知先チャンネルが設定済みの全ワークスペースを取得する（複数共有カレンダー対応のため googleCalendarId の有無は問わない）
  const configs = await prismaClient.workspaceCalendarConfig.findMany({
    where: {
      reminderChannelId: { not: null },
    },
  });

  let succeeded = 0;
  let skipped = 0;
  const errors = [];

  for (const config of configs) {
    try {
      if (!config.workspaceId) {
        throw new Error('workspaceId が設定されていません。');
      }
      if (!config.reminderChannelId) {
        skipped += 1;
        continue;
      }

      const reminderCalendars = await getReminderCalendarsFn(config.workspaceId, prismaClient);
      if (reminderCalendars.length === 0) {
        skipped += 1;
        continue;
      }

      const { events, errors: calendarErrors } = await getEventsForDateByCalendarIdsFn(
        reminderCalendars,
        targetInfo.targetDateStr,
        { calendarClient, env },
      );

      // 対象カレンダーすべてが失敗し予定が 0 件だった場合はエラーとして記録する
      if (calendarErrors.length === reminderCalendars.length && events.length === 0) {
        throw new Error(calendarErrors.map((err) => `${err.label}: ${err.message}`).join(' / '));
      }

      // 土日 0 件無通知ルールの判定（REM-06）
      if (!shouldSendReminder(events, targetInfo.isWeekend)) {
        skipped += 1;
        continue;
      }

      const text = formatReminderMessage(events, targetInfo);
      await postMessage(config.workspaceId, config.reminderChannelId, text);
      succeeded += 1;
    } catch (error) {
      errors.push({
        workspaceId: config.workspaceId,
        message: error.message,
      });
    }
  }

  return {
    total: configs.length,
    succeeded,
    skipped,
    failed: errors.length,
    targetDate: targetInfo.targetDateStr,
    isTomorrow: targetInfo.isTomorrow,
    isWeekend: targetInfo.isWeekend,
    errors,
  };
}
