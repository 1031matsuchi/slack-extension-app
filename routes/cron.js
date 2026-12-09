import crypto from 'node:crypto';
import { pollExternalNotifications } from '../apps/calendar-reminder-bot/services/external-notify-service.js';
import { REMINDER_SLOT, sendDailyReminders } from '../apps/calendar-reminder-bot/services/reminder-service.js';
import { prisma } from '../lib/prisma.js';
import { isValidConfigValue } from '../lib/slack-app-factory.js';

/**
 * JSON レスポンスを送信するヘルパー
 *
 * @param {import('node:http').ServerResponse} res - HTTP レスポンス
 * @param {number} statusCode - HTTP ステータスコード
 * @param {object} payload - 返却する JSON データ
 */
const sendJson = (res, statusCode, payload) => {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
};

/**
 * リクエスト URL のクエリパラメータから slot と mode を安全に解析する
 * - slot: 'morning'（当日分） | 'evening'（翌日分） | null（JST 現在時刻で自動判定）
 * - mode: 'all'（既定：両方実行） | 'reminder'（予定リマインドのみ） | 'external'（外部通知巡回のみ）
 *
 * @param {string | undefined} rawUrl - リクエスト URL
 * @returns {{ slot: 'morning' | 'evening' | null, mode: 'all' | 'reminder' | 'external' }}
 */
const parseCronQuery = (rawUrl) => {
  try {
    const parsed = new URL(rawUrl || '/cron/remind', 'http://localhost');
    const rawSlot = parsed.searchParams.get('slot');
    const rawMode = parsed.searchParams.get('mode');
    const slot = rawSlot === REMINDER_SLOT.MORNING || rawSlot === REMINDER_SLOT.EVENING ? rawSlot : null;
    const mode = rawMode === 'reminder' || rawMode === 'external' ? rawMode : 'all';
    return { slot, mode };
  } catch {
    return { slot: null, mode: 'all' };
  }
};

/**
 * リクエストヘッダーから Cron シークレットを抽出してタイミングセーフに検証する
 *
 * @param {import('node:http').IncomingMessage} req - HTTP リクエスト
 * @param {string} expectedSecret - 環境変数 CRON_SECRET の値
 * @returns {boolean} 認証に成功した場合は true
 */
const verifyCronSecret = (req, expectedSecret) => {
  const authHeader = req.headers?.authorization ?? '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const headerSecret = typeof req.headers?.['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'].trim() : '';
  const provided = bearerToken || headerSecret;

  if (!provided) {
    return false;
  }

  const expectedBuf = Buffer.from(expectedSecret.trim());
  const providedBuf = Buffer.from(provided);
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
};

/**
 * 指定ワークスペース用の calendar-reminder-bot トークンを取得して Slack へメッセージを投稿する
 * カレンダーリマインドおよび外部アプリ連携通知の両方で共通利用する
 *
 * @param {object} params - 投稿パラメータ
 * @param {string} params.workspaceId - Slack ワークスペースID
 * @param {string} params.channelId - 投稿先チャンネルID
 * @param {string} params.text - 投稿テキスト
 * @param {import('@prisma/client').PrismaClient} params.prismaClient - PrismaClient
 * @param {NodeJS.ProcessEnv} params.env - 環境変数
 * @param {Function} params.fetchFn - fetch 関数
 */
async function postReminderToSlack({ workspaceId, channelId, text, prismaClient, env, fetchFn }) {
  // OAuth 配布時は DB からワークスペース専用の botToken を取得し、ローカル開発時は環境変数にフォールバックする
  const installation = await prismaClient.slackInstallation.findUnique({
    where: {
      appName_workspaceId: {
        appName: 'calendar-reminder-bot',
        workspaceId,
      },
    },
  });

  const botToken =
    installation?.botToken ??
    (isValidConfigValue(env.CALENDAR_REMINDER_BOT_BOT_TOKEN) ? env.CALENDAR_REMINDER_BOT_BOT_TOKEN.trim() : null);

  if (!botToken) {
    throw new Error(`calendar-reminder-bot の Bot トークンが見つかりません (workspaceId=${workspaceId})`);
  }

  const response = await fetchFn('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${botToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      channel: channelId,
      text,
    }),
  });

  if (!response.ok) {
    throw new Error(`Slack API リクエストが失敗しました (status=${response.status})`);
  }

  const result = await response.json();
  if (!result?.ok) {
    throw new Error(`Slack chat.postMessage エラー: ${result?.error ?? 'unknown_error'}`);
  }
}

/**
 * POST /cron/remind エンドポイントのリクエストハンドラー
 * cron-job.org 等の外部スケジューラーから朝夕（8:00 JST / 18:00 JST）に呼び出される
 * 「①カレンダーリマインド」と「②外部アプリ通知巡回」をそれぞれ独立した try...catch で実行し、
 * 片方が失敗してももう片方の配信を止めない（Fault Isolation）
 *
 * @param {import('node:http').IncomingMessage} req - HTTP リクエスト
 * @param {import('node:http').ServerResponse} res - HTTP レスポンス
 * @param {object} [options={}] - テスト時の DI 用オプション
 */
export async function handleCronRemindRequest(req, res, options = {}) {
  const env = options.env ?? process.env;
  const cronSecret = env.CRON_SECRET;

  if (!isValidConfigValue(cronSecret)) {
    sendJson(res, 503, { error: 'CRON_SECRET is not configured.' });
    return;
  }

  if (!verifyCronSecret(req, cronSecret)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const prismaClient = options.prismaClient === undefined ? prisma : options.prismaClient;
  const fetchFn = options.fetchFn ?? fetch;
  const sendRemindersFn = options.sendDailyReminders ?? sendDailyReminders;
  const pollExternalFn = options.pollExternalNotifications ?? pollExternalNotifications;
  const { slot, mode } = parseCronQuery(req.url);

  const postMessage = (workspaceId, channelId, text) =>
    postReminderToSlack({ workspaceId, channelId, text, prismaClient, env, fetchFn });

  const runReminder = mode === 'all' || mode === 'reminder';
  const runExternal = mode === 'all' || mode === 'external';

  let reminderSummary = null;
  let reminderError = null;
  let externalSummary = null;
  let externalError = null;

  // ① カレンダー予定リマインドの配信（独立 try...catch で外部通知と隔離）
  if (runReminder) {
    try {
      reminderSummary = await sendRemindersFn({
        postMessage,
        now: options.now,
        slot,
        prismaClient,
        calendarClient: options.calendarClient,
        targetDate: options.targetDate,
        env,
      });
    } catch (error) {
      console.error('Cron reminder execution failed:', error);
      reminderError = error.message;
    }
  }

  // ② 外部アプリ連携通知の巡回・配信（独立 try...catch でカレンダーリマインドと隔離）
  if (runExternal) {
    try {
      externalSummary = await pollExternalFn({
        postMessage,
        env,
        prismaClient,
        fetchFn,
        timeoutMs: options.externalTimeoutMs,
      });
    } catch (error) {
      console.error('Cron external notification execution failed:', error);
      externalError = error.message;
    }
  }

  const errors = [];
  if (reminderError) {
    errors.push(`reminder: ${reminderError}`);
  }
  if (externalError) {
    errors.push(`external: ${externalError}`);
  }

  if (errors.length === 0) {
    sendJson(res, 200, {
      status: 'ok',
      mode,
      slot,
      summary: reminderSummary,
      externalSummary,
    });
    return;
  }

  // 実行対象のうち一部でも実質成功していれば 207 (partial_error)、全失敗なら 500 を返す
  const reminderSucceeded = runReminder && !reminderError;
  const externalActuallyRanAndSucceeded =
    runExternal && !externalError && Boolean(externalSummary && externalSummary.sourcesTotal > 0);
  const statusCode = reminderSucceeded || externalActuallyRanAndSucceeded ? 207 : 500;

  sendJson(res, statusCode, {
    status: statusCode === 207 ? 'partial_error' : 'error',
    mode,
    slot,
    error: errors.join(' | '),
    summary: reminderSummary,
    externalSummary,
  });
}
