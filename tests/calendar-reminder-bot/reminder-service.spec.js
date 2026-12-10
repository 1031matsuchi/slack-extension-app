import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import {
  formatReminderMessage,
  formatTwoDayReminderMessage,
  resolveReminderCalendarIds,
  sendDailyReminders,
} from '../../apps/calendar-reminder-bot/services/reminder-service.js';

describe('calendar-reminder-bot reminder-service', () => {
  it('should format empty and non-empty single-day events in simple format', () => {
    assert.strictEqual(formatReminderMessage([]), '本日の予定はありません。');

    const emptyWithDate = formatReminderMessage([], '2026-12-08T08:00:00+09:00');
    assert.strictEqual(emptyWithDate, '📅 本日（12/08）の予定\n本日の予定はありません。');

    const text = formatReminderMessage(
      [
        {
          summary: '午後MTG',
          start: { dateTime: '2026-12-08T14:00:00+09:00' },
          end: { dateTime: '2026-12-08T15:30:00+09:00' },
        },
        {
          summary: '文化祭準備',
          start: { date: '2026-12-08' },
          end: { date: '2026-12-09' },
        },
        {
          summary: '朝礼',
          start: { dateTime: '2026-12-08T09:00:00+09:00' },
          end: { dateTime: '2026-12-08T09:30:00+09:00' },
        },
      ],
      '2026-12-08T08:00:00+09:00',
    );

    assert.strictEqual(
      text,
      ['📅 本日（12/08）の予定', '• 終日 文化祭準備', '• 09:00〜09:30 朝礼', '• 14:00〜15:30 午後MTG'].join('\n'),
    );
  });

  it('should format two-day reminder message including empty day notices', () => {
    const text = formatTwoDayReminderMessage({
      todayDate: '2026-12-08T08:00:00+09:00',
      todayEvents: [
        {
          summary: '定例MTG',
          start: { dateTime: '2026-12-08T10:00:00+09:00' },
          end: { dateTime: '2026-12-08T11:00:00+09:00' },
        },
      ],
      tomorrowDate: '2026-12-09T08:00:00+09:00',
      tomorrowEvents: [],
    });

    assert.strictEqual(
      text,
      [
        '📅 本日（12/08）の予定',
        '• 10:00〜11:00 定例MTG',
        '',
        '📅 明日（12/09）の予定',
        '明日の予定はありません。',
      ].join('\n'),
    );
  });

  it('should prefer shared WorkspaceCalendar rows and fall back to legacy single config when empty', async () => {
    const sharedIds = await resolveReminderCalendarIds('W1', 'legacy@gmail.com', {}, async () => [
      { googleCalendarId: 'shared1@gmail.com' },
      { googleCalendarId: 'shared2@gmail.com' },
      { googleCalendarId: 'shared1@gmail.com' },
    ]);
    assert.deepStrictEqual(sharedIds, ['shared1@gmail.com', 'shared2@gmail.com']);

    const fallbackIds = await resolveReminderCalendarIds('W1', 'legacy@gmail.com', {}, async () => []);
    assert.deepStrictEqual(fallbackIds, ['legacy@gmail.com']);

    const noneIds = await resolveReminderCalendarIds('W1', '', {}, async () => []);
    assert.deepStrictEqual(noneIds, []);
  });

  it('should fetch today and tomorrow events across all shared calendars and post to Slack', async () => {
    const fakePrisma = {
      workspaceCalendarConfig: {
        findMany: mock.fn(async () => [{ workspaceId: 'W1', googleCalendarId: '', reminderChannelId: 'C1' }]),
      },
    };
    const getWorkspaceCalendarRowsFn = mock.fn(async () => [
      { googleCalendarId: 'cal-a@gmail.com' },
      { googleCalendarId: 'cal-b@gmail.com' },
    ]);
    const getUpcomingEventsFn = mock.fn(async (_workspaceId, date, options) => {
      const jstDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(date);
      if (jstDate === '2026-12-08' && options.googleCalendarId === 'cal-a@gmail.com') {
        return [{ summary: 'A予定', start: { dateTime: '2026-12-08T13:00:00+09:00' } }];
      }
      if (jstDate === '2026-12-08' && options.googleCalendarId === 'cal-b@gmail.com') {
        return [{ summary: 'B終日', start: { date: '2026-12-08' } }];
      }
      return [];
    });
    const postMessage = mock.fn(async () => { });

    const summary = await sendDailyReminders({
      postMessage,
      prismaClient: fakePrisma,
      targetDate: '2026-12-08T08:00:00+09:00',
      getUpcomingEventsFn,
      getWorkspaceCalendarRowsFn,
    });

    assert.strictEqual(summary.total, 1);
    assert.strictEqual(summary.succeeded, 1);
    assert.strictEqual(summary.failed, 0);
    assert.strictEqual(postMessage.mock.callCount(), 1);

    const [wsId, channelId, postedText] = postMessage.mock.calls[0].arguments;
    assert.strictEqual(wsId, 'W1');
    assert.strictEqual(channelId, 'C1');
    assert.strictEqual(
      postedText,
      [
        '📅 本日（12/08）の予定',
        '• 終日 B終日',
        '• 13:00 A予定',
        '',
        '📅 明日（12/09）の予定',
        '明日の予定はありません。',
      ].join('\n'),
    );
  });

  it('should post notice even when both today and tomorrow have zero events', async () => {
    const fakePrisma = {
      workspaceCalendarConfig: {
        findMany: mock.fn(async () => [
          { workspaceId: 'W1', googleCalendarId: 'legacy@gmail.com', reminderChannelId: 'C1' },
        ]),
      },
    };
    const postMessage = mock.fn(async () => { });

    const summary = await sendDailyReminders({
      postMessage,
      prismaClient: fakePrisma,
      targetDate: '2026-12-08T08:00:00+09:00',
      getUpcomingEventsFn: async () => [],
      getWorkspaceCalendarRowsFn: async () => [],
    });

    assert.strictEqual(summary.succeeded, 1);
    assert.strictEqual(postMessage.mock.callCount(), 1);
    const postedText = postMessage.mock.calls[0].arguments[2];
    assert(postedText.includes('本日の予定はありません。'));
    assert(postedText.includes('明日の予定はありません。'));
  });

  it('should isolate partial calendar failures and workspace failures without stopping other workspaces', async () => {
    const fakePrisma = {
      workspaceCalendarConfig: {
        findMany: mock.fn(async () => [
          { workspaceId: 'W1', googleCalendarId: '', reminderChannelId: 'C1' },
          { workspaceId: '', googleCalendarId: 'cal2@gmail.com', reminderChannelId: 'C2' },
          { workspaceId: 'W3', googleCalendarId: '', reminderChannelId: 'C3' },
        ]),
      },
    };
    const getWorkspaceCalendarRowsFn = mock.fn(async (workspaceId) => {
      if (workspaceId === 'W1') {
        return [{ googleCalendarId: 'ok@gmail.com' }, { googleCalendarId: 'broken@gmail.com' }];
      }
      return [];
    });
    const getUpcomingEventsFn = mock.fn(async (_workspaceId, _date, options) => {
      if (options.googleCalendarId === 'broken@gmail.com') {
        throw new Error('403 Forbidden');
      }
      return [{ summary: '正常カレンダー予定', start: { date: '2026-12-08' } }];
    });
    const postMessage = mock.fn(async () => { });

    const summary = await sendDailyReminders({
      postMessage,
      prismaClient: fakePrisma,
      targetDate: '2026-12-08T08:00:00+09:00',
      getUpcomingEventsFn,
      getWorkspaceCalendarRowsFn,
    });

    // W1 は一部カレンダー失敗でも成功、W2（workspaceId空）と W3（カレンダー未設定）は失敗として隔離
    assert.strictEqual(summary.total, 3);
    assert.strictEqual(summary.succeeded, 1);
    assert.strictEqual(summary.failed, 2);
    assert.strictEqual(postMessage.mock.callCount(), 1);
    assert(postMessage.mock.calls[0].arguments[2].includes('正常カレンダー予定'));
  });

  it('should throw error when prismaClient or postMessage is missing', async () => {
    await assert.rejects(() => sendDailyReminders({ prismaClient: null, postMessage: () => { } }), /DATABASE_URL/);
    await assert.rejects(() => sendDailyReminders({ prismaClient: {} }), /postMessage/);
  });
});
