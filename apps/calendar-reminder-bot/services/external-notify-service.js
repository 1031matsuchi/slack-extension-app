import { prisma } from '../../../lib/prisma.js';

export const DEFAULT_EXTERNAL_TIMEOUT_MS = 5000;
export const MAX_ITEMS_PER_POLL = 10;
export const MAX_EXTERNAL_ID_LENGTH = 128;
export const MAX_TITLE_LENGTH = 100;
export const MAX_BODY_LENGTH = 1000;

const CATEGORY_ICONS = {
  info: 'ℹ️',
  warning: '⚠️',
  urgent: '🚨',
};

/**
 * 文字列が安全な https:// URL かどうかを検証する（SSRF・javascript: スキーム防止）
 *
 * @param {unknown} value - 検証対象の URL 値
 * @returns {string | null} 有効な https:// URL 文字列、不正な場合は null
 */
const parseHttpsUrl = (value) => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
};

/**
 * 環境変数 EXTERNAL_NOTIFY_SOURCES（JSON 配列）を安全にパースして有効な巡回ソース一覧を返す（EXT-02）
 * 未設定・プレースホルダー・不正 JSON・http:// 等の不正エントリは落とさず除外・スキップする
 *
 * 想定フォーマット例:
 * [{"id":"club-app","url":"https://example.com/api/notifications","workspaceIds":["T123"]}]
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] - 環境変数オブジェクト
 * @returns {Array<{ id: string, url: string, workspaceIds: Array<string> | null, authHeader: string | null }>}
 */
export function parseExternalNotifySources(env = process.env) {
  const raw = env?.EXTERNAL_NOTIFY_SOURCES;
  if (typeof raw !== 'string') {
    return [];
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('YOUR_')) {
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  const sources = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const url = parseHttpsUrl(entry.url);
    if (!id || !url) {
      continue;
    }
    const workspaceIds = Array.isArray(entry.workspaceIds)
      ? entry.workspaceIds.filter((wid) => typeof wid === 'string' && wid.trim()).map((wid) => wid.trim())
      : null;
    const authHeader = typeof entry.authHeader === 'string' && entry.authHeader.trim() ? entry.authHeader.trim() : null;

    sources.push({
      id,
      url,
      workspaceIds: workspaceIds && workspaceIds.length > 0 ? workspaceIds : null,
      authHeader,
    });
  }

  return sources;
}

/**
 * 外部アプリ API が返却した JSON ペイロードを標準仕様（EXT-04）に沿って検証・正規化する
 * - 必須: appName（非空文字列）、items（配列、先頭最大 10 件まで処理）
 * - 各 item: id（1〜128文字）、title（必須・100文字上限）、body（必須・1,000文字上限）
 * - 任意: url（https:// のみ許可）、category（info / warning / urgent）、publishedAt
 *
 * @param {unknown} rawJson - 外部 API のレスポンス JSON
 * @returns {{ valid: true, appName: string, items: Array<object> } | { valid: false, reason: string }}
 */
export function validateAndNormalizePayload(rawJson) {
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    return { valid: false, reason: 'レスポンスが JSON オブジェクトではありません。' };
  }

  const appName = typeof rawJson.appName === 'string' ? rawJson.appName.trim() : '';
  if (!appName) {
    return { valid: false, reason: 'appName が指定されていません。' };
  }

  if (!Array.isArray(rawJson.items)) {
    return { valid: false, reason: 'items が配列ではありません。' };
  }

  // 1回の巡回で処理する件数は上限 10 件に制限してスパム・過負荷を防ぐ
  const limitedItems = rawJson.items.slice(0, MAX_ITEMS_PER_POLL);
  const normalizedItems = [];

  for (const item of limitedItems) {
    if (!item || typeof item !== 'object') {
      continue;
    }

    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || id.length > MAX_EXTERNAL_ID_LENGTH) {
      continue;
    }

    const rawTitle = typeof item.title === 'string' ? item.title.trim() : '';
    const rawBody = typeof item.body === 'string' ? item.body.trim() : '';
    if (!rawTitle || !rawBody) {
      continue;
    }

    const title = rawTitle.slice(0, MAX_TITLE_LENGTH);
    const body = rawBody.slice(0, MAX_BODY_LENGTH);
    const url = parseHttpsUrl(item.url);
    const category = Object.hasOwn(CATEGORY_ICONS, item.category) ? item.category : 'info';
    const publishedAt =
      typeof item.publishedAt === 'string' && item.publishedAt.trim() ? item.publishedAt.trim() : null;

    normalizedItems.push({
      id,
      title,
      body,
      url,
      category,
      publishedAt,
    });
  }

  return {
    valid: true,
    appName,
    items: normalizedItems,
  };
}

/**
 * 外部アプリ通知アイテム 1 件を Slack 投稿用テキストへ整形する
 *
 * @param {string} appName - 送信元アプリ名
 * @param {object} item - 正規化済み通知アイテム
 * @returns {string} Slack 投稿用テキスト
 */
export function formatExternalNotificationMessage(appName, item) {
  const icon = CATEGORY_ICONS[item?.category] ?? CATEGORY_ICONS.info;
  const lines = [`${icon} *[${appName}] ${item.title}*`, item.body];
  if (item.url) {
    lines.push(`🔗 ${item.url}`);
  }
  return lines.join('\n');
}

/**
 * 単一の外部アプリ API から 5 秒タイムアウト（AbortController）付きで通知 JSON を取得する（EXT-03）
 *
 * @param {{ id: string, url: string, authHeader?: string | null }} source - 巡回対象ソース
 * @param {object} [options={}] - DI・タイムアウト設定
 * @param {Function} [options.fetchFn=fetch] - fetch 関数
 * @param {number} [options.timeoutMs=DEFAULT_EXTERNAL_TIMEOUT_MS] - タイムアウト時間（ミリ秒）
 * @returns {Promise<unknown>} 取得した JSON
 */
export async function fetchExternalSource(source, { fetchFn = fetch, timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers = { Accept: 'application/json' };
    if (source.authHeader) {
      headers.Authorization = source.authHeader;
    }

    const response = await fetchFn(source.url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    return await response.json();
  } catch (error) {
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      throw new Error(`タイムアウトしました (${timeoutMs}ms)`);
    }
    throw error;
  } finally {
    // 正常終了・エラー時ともにタイマーを確実に解放し、プロセス終了の妨げにならないようにする
    clearTimeout(timerId);
  }
}

/**
 * ホワイトリスト登録済みの全外部アプリ API を巡回し、未通知アイテムのみを通知先チャンネルへ配信する（EXT-01〜05）
 * 1つのソース・1つのワークスペースでエラーやタイムアウトが発生しても他の処理を継続する（Fault Isolation）
 *
 * @param {object} params - 実行パラメータ
 * @param {Function} params.postMessage - Slack 投稿用コールバック (workspaceId, channelId, text) => Promise<void>
 * @param {NodeJS.ProcessEnv} [params.env=process.env] - DI用環境変数
 * @param {import('@prisma/client').PrismaClient | null} [params.prismaClient=prisma] - DI用 PrismaClient
 * @param {Function} [params.fetchFn=fetch] - DI用 fetch 関数
 * @param {number} [params.timeoutMs=DEFAULT_EXTERNAL_TIMEOUT_MS] - 1ソースあたりのタイムアウト時間（ミリ秒）
 * @returns {Promise<{ sourcesTotal: number, sourcesFailed: number, notifiedCount: number, skippedDuplicateCount: number, errors: Array<object> }>}
 */
export async function pollExternalNotifications({
  postMessage,
  env = process.env,
  prismaClient = prisma,
  fetchFn = fetch,
  timeoutMs = DEFAULT_EXTERNAL_TIMEOUT_MS,
} = {}) {
  const sources = parseExternalNotifySources(env);
  if (sources.length === 0) {
    return {
      sourcesTotal: 0,
      sourcesFailed: 0,
      notifiedCount: 0,
      skippedDuplicateCount: 0,
      errors: [],
    };
  }

  if (!prismaClient) {
    throw new Error('DATABASE_URL が未設定のため、外部アプリ通知履歴を参照できません。');
  }
  if (typeof postMessage !== 'function') {
    throw new Error('postMessage 関数が指定されていません。');
  }

  // 通知先チャンネルが設定済みの全ワークスペースを取得する（リマインド通知と同一チャンネルを使用）
  const configs = await prismaClient.workspaceCalendarConfig.findMany({
    where: {
      reminderChannelId: { not: null },
    },
  });

  let sourcesFailed = 0;
  let notifiedCount = 0;
  let skippedDuplicateCount = 0;
  const errors = [];

  for (const source of sources) {
    let normalized;
    try {
      const rawJson = await fetchExternalSource(source, { fetchFn, timeoutMs });
      normalized = validateAndNormalizePayload(rawJson);
      if (!normalized.valid) {
        throw new Error(`ペイロード形式が不正です: ${normalized.reason}`);
      }
    } catch (error) {
      sourcesFailed += 1;
      errors.push({
        sourceId: source.id,
        message: error.message,
      });
      continue;
    }

    // source.workspaceIds が指定されている場合は対象ワークスペースを限定する
    const targetConfigs = source.workspaceIds
      ? configs.filter((cfg) => cfg.workspaceId && source.workspaceIds.includes(cfg.workspaceId))
      : configs.filter((cfg) => Boolean(cfg.workspaceId && cfg.reminderChannelId));

    for (const config of targetConfigs) {
      if (!config.reminderChannelId) {
        continue;
      }
      for (const item of normalized.items) {
        try {
          // 既に同じ (sourceId, workspaceId, externalEventId) を通知済みなら重複スキップする（EXT-05）
          const existing = await prismaClient.externalNotificationLog.findUnique({
            where: {
              sourceId_workspaceId_externalEventId: {
                sourceId: source.id,
                workspaceId: config.workspaceId,
                externalEventId: item.id,
              },
            },
          });

          if (existing) {
            skippedDuplicateCount += 1;
            continue;
          }

          const text = formatExternalNotificationMessage(normalized.appName, item);
          await postMessage(config.workspaceId, config.reminderChannelId, text);

          // Slack 投稿が成功した後に送信済みログを記録する
          await prismaClient.externalNotificationLog.create({
            data: {
              sourceId: source.id,
              workspaceId: config.workspaceId,
              externalEventId: item.id,
              appName: normalized.appName,
              title: item.title,
            },
          });
          notifiedCount += 1;
        } catch (error) {
          errors.push({
            sourceId: source.id,
            workspaceId: config.workspaceId,
            externalEventId: item.id,
            message: error.message,
          });
        }
      }
    }
  }

  return {
    sourcesTotal: sources.length,
    sourcesFailed,
    notifiedCount,
    skippedDuplicateCount,
    errors,
  };
}
