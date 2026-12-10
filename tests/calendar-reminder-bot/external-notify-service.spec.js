import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import {
  fetchExternalSource,
  formatExternalNotificationMessage,
  MAX_BODY_LENGTH,
  MAX_ITEMS_PER_POLL,
  MAX_TITLE_LENGTH,
  parseExternalNotifySources,
  pollExternalNotifications,
  validateAndNormalizePayload,
} from '../../apps/calendar-reminder-bot/services/external-notify-service.js';

describe('calendar-reminder-bot external-notify-service', () => {
  it('should parse EXTERNAL_NOTIFY_SOURCES safely and reject non-https or invalid entries', () => {
    assert.deepEqual(parseExternalNotifySources({}), []);
    assert.deepEqual(parseExternalNotifySources({ EXTERNAL_NOTIFY_SOURCES: 'YOUR_JSON' }), []);
    assert.deepEqual(parseExternalNotifySources({ EXTERNAL_NOTIFY_SOURCES: '{broken json' }), []);

    const sources = parseExternalNotifySources({
      EXTERNAL_NOTIFY_SOURCES: JSON.stringify([
        { id: 'insecure', url: 'http://example.com/notify' },
        { id: 'missing-url' },
        { id: 'club-app', url: 'https://club.example.com/api/notifications', workspaceIds: ['W1'] },
        { id: 'notice-app', url: 'https://notice.example.com/feed' },
      ]),
    });

    assert.strictEqual(sources.length, 2);
    assert.strictEqual(sources[0].id, 'club-app');
    assert.deepEqual(sources[0].workspaceIds, ['W1']);
    assert.strictEqual(sources[1].id, 'notice-app');
    assert.strictEqual(sources[1].workspaceIds, null);
  });

  it('should validate and normalize payload according to EXT-04 constraints', () => {
    assert.strictEqual(validateAndNormalizePayload(null).valid, false);
    assert.strictEqual(validateAndNormalizePayload({ items: [] }).valid, false);
    assert.strictEqual(validateAndNormalizePayload({ appName: 'App', items: 'not-array' }).valid, false);

    // 15件のアイテムを投入し、最大10件制限・文字数上限・URL検証・カテゴリ正規化を確認する
    const rawItems = Array.from({ length: 15 }, (_, index) => ({
      id: `evt-${index + 1}`,
      title: index === 0 ? 'あ'.repeat(150) : `お知らせ ${index + 1}`,
      body: index === 0 ? 'い'.repeat(1200) : '本文です',
      url:
        index === 0
          ? 'https://example.com/detail'
          : index === 1
            ? 'http://insecure.example.com'
            : 'javascript:alert(1)',
      category: index === 0 ? 'urgent' : index === 1 ? 'warning' : 'unknown',
    }));

    const result = validateAndNormalizePayload({ appName: '部活連絡アプリ', items: rawItems });
    assert.strictEqual(result.valid, true);
    assert.strictEqual(result.items.length, MAX_ITEMS_PER_POLL);
    assert.strictEqual(result.items[0].title.length, MAX_TITLE_LENGTH);
    assert.strictEqual(result.items[0].body.length, MAX_BODY_LENGTH);
    assert.strictEqual(result.items[0].url, 'https://example.com/detail');
    assert.strictEqual(result.items[0].category, 'urgent');
    // http:// と javascript: は除外される
    assert.strictEqual(result.items[1].url, null);
    assert.strictEqual(result.items[1].category, 'warning');
    assert.strictEqual(result.items[2].url, null);
    assert.strictEqual(result.items[2].category, 'info');

    // id が 128 文字を超えるアイテムは除外される
    const overIdResult = validateAndNormalizePayload({
      appName: 'テストアプリ',
      items: [{ id: 'x'.repeat(129), title: 'タイトル', body: '本文' }],
    });
    assert.strictEqual(overIdResult.valid, true);
    assert.strictEqual(overIdResult.items.length, 0);
  });

  it('should format notification message with category icons and optional url', () => {
    const urgentMsg = formatExternalNotificationMessage('災害情報', {
      title: '休校のお知らせ',
      body: '本日は臨時休校です。',
      category: 'urgent',
      url: 'https://school.example.com/news/1',
    });
    assert(urgentMsg.startsWith('🚨 *[災害情報] 休校のお知らせ*'));
    assert(urgentMsg.includes('🔗 https://school.example.com/news/1'));

    const infoMsg = formatExternalNotificationMessage('図書館', {
      title: '新着図書',
      body: '10冊入りました。',
      category: 'info',
      url: null,
    });
    assert(infoMsg.startsWith('ℹ️ *[図書館] 新着図書*'));
    assert(!infoMsg.includes('🔗'));
  });

  it('should abort and throw timeout error when external source hangs (EXT-03)', async () => {
    const hangingFetch = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    await assert.rejects(
      () =>
        fetchExternalSource(
          { id: 'slow', url: 'https://slow.example.com/api' },
          { fetchFn: hangingFetch, timeoutMs: 30 },
        ),
      /タイムアウトしました/,
    );
  });

  it('should isolate source timeouts, deduplicate sent items via DB, and post new items', async () => {
    const sentLogs = new Set(['good-app:W1:evt-already-sent']);
    const fakePrisma = {
      workspaceCalendarConfig: {
        findMany: mock.fn(async () => [
          { workspaceId: 'W1', reminderChannelId: 'C1' },
          { workspaceId: 'W2', reminderChannelId: 'C2' },
        ]),
      },
      externalNotificationLog: {
        findUnique: mock.fn(async ({ where }) => {
          const key = `${where.sourceId_workspaceId_externalEventId.sourceId}:${where.sourceId_workspaceId_externalEventId.workspaceId}:${where.sourceId_workspaceId_externalEventId.externalEventId}`;
          return sentLogs.has(key) ? { id: 1 } : null;
        }),
        create: mock.fn(async ({ data }) => {
          sentLogs.add(`${data.sourceId}:${data.workspaceId}:${data.externalEventId}`);
          return { id: 2, ...data };
        }),
      },
    };

    const postMessage = mock.fn(async () => {});
    const fetchFn = mock.fn(async (url, { signal }) => {
      if (url.includes('slow.example.com')) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return {
        ok: true,
        json: async () => ({
          appName: '連絡アプリ',
          items: [
            { id: 'evt-already-sent', title: '既通知', body: '送済み', category: 'info' },
            { id: 'evt-new-1', title: '新着連絡', body: '明日の持ち物', category: 'warning' },
          ],
        }),
      };
    });

    const env = {
      EXTERNAL_NOTIFY_SOURCES: JSON.stringify([
        { id: 'slow-app', url: 'https://slow.example.com/api' },
        { id: 'good-app', url: 'https://good.example.com/api', workspaceIds: ['W1'] },
      ]),
    };

    const summary = await pollExternalNotifications({
      postMessage,
      env,
      prismaClient: fakePrisma,
      fetchFn,
      timeoutMs: 30,
    });

    assert.strictEqual(summary.sourcesTotal, 2);
    assert.strictEqual(summary.sourcesFailed, 1); // slow-app のみ失敗
    assert.strictEqual(summary.skippedDuplicateCount, 1); // W1 の evt-already-sent をスキップ
    assert.strictEqual(summary.notifiedCount, 1); // W1 の evt-new-1 のみ投稿（W2 は workspaceIds 外）
    assert.strictEqual(postMessage.mock.callCount(), 1);
    assert.strictEqual(postMessage.mock.calls[0].arguments[0], 'W1');
    assert.strictEqual(postMessage.mock.calls[0].arguments[1], 'C1');
    assert(postMessage.mock.calls[0].arguments[2].includes('新着連絡'));
    assert.strictEqual(fakePrisma.externalNotificationLog.create.mock.callCount(), 1);
  });

  it('should return immediately without touching DB when no sources are configured', async () => {
    const summary = await pollExternalNotifications({
      postMessage: mock.fn(async () => {}),
      env: {},
      prismaClient: null,
    });
    assert.deepEqual(summary, {
      sourcesTotal: 0,
      sourcesFailed: 0,
      notifiedCount: 0,
      skippedDuplicateCount: 0,
      errors: [],
    });
  });
});
