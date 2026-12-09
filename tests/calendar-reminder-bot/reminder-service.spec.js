import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import {
  formatJapaneseDate,
  formatReminderMessage,
  REMINDER_SLOT,
  resolveReminderTargetDate,
  sendDailyReminders,
  shouldSendReminder,
} from '../../apps/calendar-reminder-bot/services/reminder-service.js';

describe('calendar-reminder-bot reminder-service', () => {
  it('should resolve morning (today) and evening (tomorrow) target dates in JST', () => {
    // 2026-12-08 は火曜日（平日）
    const morning = resolveReminderTargetDate('2026-12-08T08:00:00+09:00');
    assert.strictEqual(morning.slot, REMINDER_SLOT.MORNING);
    assert.strictEqual(morning.isTomorrow, false);
    assert.strictEqual(morning.targetDateStr, '2026-12-08');
    assert.strictEqual(morning.isWeekend, false);
    assert.strictEqual(formatJapaneseDate(morning.targetDateStr), '2026年12月8日（火）');

    const evening = resolveReminderTargetDate('2026-12-08T18:00:00+09:00');
    assert.strictEqual(evening.slot, REMINDER_SLOT.EVENING);
    assert.strictEqual(evening.isTomorrow, true);
    assert.strictEqual(evening.targetDateStr, '2026-12-09');
    assert.strictEqual(evening.isWeekend, false);
    assert.strictEqual(formatJapaneseDate(evening.targetDateStr), '2026年12月9日（水）');

    // slot 明示指定は時刻より優先される
    const forcedEvening = resolveReminderTargetDate('2026-12-08T08:00:00+09:00', REMINDER_SLOT.EVENING);
    assert.strictEqual(forcedEvening.targetDateStr, '2026-12-09');
    assert.strictEqual(forcedEvening.isTomorrow, true);
  });

  it('should enforce weekend 0-event suppression across the full Fri-Mon matrix (REM-06)', () => {
    // 2026-12-04(金), 05(土), 06(日), 07(月)
    const cases = [
      {
        label: '金曜18時(対象=土) 0件',
        now: '2026-12-04T18:00:00+09:00',
        slot: REMINDER_SLOT.EVENING,
        events: [],
        expectSend: false,
      },
      {
        label: '土曜8時(対象=土) 0件',
        now: '2026-12-05T08:00:00+09:00',
        slot: REMINDER_SLOT.MORNING,
        events: [],
        expectSend: false,
      },
      {
        label: '土曜18時(対象=日) 0件',
        now: '2026-12-05T18:00:00+09:00',
        slot: REMINDER_SLOT.EVENING,
        events: [],
        expectSend: false,
      },
      {
        label: '日曜8時(対象=日) 0件',
        now: '2026-12-06T08:00:00+09:00',
        slot: REMINDER_SLOT.MORNING,
        events: [],
        expectSend: false,
      },
      {
        label: '日曜18時(対象=月) 0件',
        now: '2026-12-06T18:00:00+09:00',
        slot: REMINDER_SLOT.EVENING,
        events: [],
        expectSend: true,
      },
      {
        label: '土曜8時(対象=土) 1件あり',
        now: '2026-12-05T08:00:00+09:00',
        slot: REMINDER_SLOT.MORNING,
        events: [{ summary: '部活試合' }],
        expectSend: true,
      },
      {
        label: '月曜8時(対象=月) 0件',
        now: '2026-12-07T08:00:00+09:00',
        slot: REMINDER_SLOT.MORNING,
        events: [],
        expectSend: true,
      },
    ];

    for (const c of cases) {
      const target = resolveReminderTargetDate(c.now, c.slot);
      assert.strictEqual(shouldSendReminder(c.events, target.isWeekend), c.expectSend, c.label);
    }
  });

  it('should sort all-day events first then timed events and include calendar labels', () => {
    const emptyToday = formatReminderMessage([], { targetDateStr: '2026-12-08', isTomorrow: false });
    assert(emptyToday.includes('本日の予定（2026年12月8日（火））'));
    assert(emptyToday.includes('本日の予定はありません。'));

    const emptyTomorrow = formatReminderMessage([], { targetDateStr: '2026-12-09', isTomorrow: true });
    assert(emptyTomorrow.includes('明日の予定（2026年12月9日（水））'));
    assert(emptyTomorrow.includes('明日の予定はありません。'));

    const text = formatReminderMessage(
      [
        {
          summary: '職員会議',
          start: { dateTime: '2026-12-08T15:00:00+09:00' },
          end: { dateTime: '2026-12-08T16:00:00+09:00' },
          calendarLabel: '職員室',
          location: '会議室',
        },
        { summary: '期末考査', start: { date: '2026-12-08' }, calendarLabel: '全体行事' },
        {
          summary: '朝礼',
          start: { dateTime: '2026-12-08T08:30:00+09:00' },
          calendarLabel: '全体行事',
        },
      ],
      { targetDateStr: '2026-12-08', isTomorrow: false },
    );

    const lines = text.split('\n');
    assert(lines[1].includes('【終日】 期末考査'));
    assert(lines[2].includes('08:30 朝礼'));
    assert(lines[3].includes('15:00〜16:00 職員会議 （場所: 会議室）'));
    // カレンダータグは UI に表示しないこと
    assert(!text.includes('[全体行事]'));
    assert(!text.includes('[職員室]'));

    // 無効な文字列や Invalid Date を渡しても例外にならず日付表示を省略すること
    const invalidStrMsg = formatReminderMessage([], '2026年12月9日（水）');
    assert(invalidStrMsg.includes('📅 *本日の予定*'));
    const invalidDateMsg = formatReminderMessage([], new Date('invalid'));
    assert(invalidDateMsg.includes('📅 *本日の予定*'));
  });

  it('should skip weekend 0-event workspaces and isolate failures across workspaces', async () => {
    const postMessage = mock.fn(async (workspaceId) => {
      if (workspaceId === 'W_FAIL') {
        throw new Error('Slack API error');
      }
    });

    const fakePrisma = {
      workspaceCalendarConfig: {
        findMany: mock.fn(async () => [
          { workspaceId: 'W_SKIP_WEEKEND', reminderChannelId: 'C1' },
          { workspaceId: 'W_HAS_EVENT', reminderChannelId: 'C2' },
          { workspaceId: 'W_FAIL', reminderChannelId: 'C3' },
          { workspaceId: 'W_NO_CAL', reminderChannelId: 'C4' },
        ]),
      },
    };

    const getReminderCalendarsFn = mock.fn(async (workspaceId) => {
      if (workspaceId === 'W_NO_CAL') {
        return [];
      }
      return [{ googleCalendarId: `${workspaceId}@group.calendar.google.com`, label: '全体行事' }];
    });

    const getEventsFn = mock.fn(async (calendars) => {
      if (calendars[0].googleCalendarId.startsWith('W_SKIP_WEEKEND')) {
        return { events: [], errors: [] };
      }
      return {
        events: [{ summary: '土曜公開授業', start: { date: '2026-12-05' }, calendarLabel: '全体行事' }],
        errors: [],
      };
    });

    // 2026-12-05（土）8:00 JST
    const summary = await sendDailyReminders({
      postMessage,
      now: '2026-12-05T08:00:00+09:00',
      slot: REMINDER_SLOT.MORNING,
      prismaClient: fakePrisma,
      getReminderCalendarsFn,
      getEventsForDateByCalendarIdsFn: getEventsFn,
    });

    assert.strictEqual(summary.total, 4);
    assert.strictEqual(summary.succeeded, 1);
    assert.strictEqual(summary.skipped, 2); // W_SKIP_WEEKEND と W_NO_CAL
    assert.strictEqual(summary.failed, 1); // W_FAIL
    assert.strictEqual(summary.isWeekend, true);
    assert.strictEqual(postMessage.mock.callCount(), 2); // W_HAS_EVENT と W_FAIL のみ試行
  });

  it('should throw error when prismaClient or postMessage is missing', async () => {
    await assert.rejects(() => sendDailyReminders({ prismaClient: null, postMessage: () => {} }), /DATABASE_URL/);
    await assert.rejects(() => sendDailyReminders({ prismaClient: {} }), /postMessage/);
  });
});
