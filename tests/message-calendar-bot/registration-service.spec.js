import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import {
  ACTION_CANCEL_REGISTRATION,
  ACTION_CONFIRM_KEEP,
  ACTION_CONFIRM_REPLACE,
  ACTION_DELETE_EVENT,
  ACTION_SELECT_CALENDAR,
  handleDeleteEvent,
  handleReactionAdded,
  handleSelectCalendar,
  handleSimilarConfirmation,
  parseActionValue,
} from '../../apps/message-calendar-bot/services/registration-service.js';

const TIMED_EVENT = {
  hasEvent: true,
  title: '架空テスト会議',
  allDay: false,
  date: null,
  startDateTime: '2026-12-01T15:00:00+09:00',
  endDateTime: '2026-12-01T16:00:00+09:00',
  location: '会議室',
  description: '架空のテスト予定です',
};

const SINGLE_CALENDAR = [
  { googleCalendarId: 'team-cal@group.calendar.google.com', label: '全体行事', isDefault: true },
];

describe('message-calendar-bot registration service', () => {
  let fakeLogger;
  let fakeClient;
  let fakePrisma;

  beforeEach(() => {
    fakeLogger = { warn: mock.fn(), error: mock.fn() };
    fakeClient = {
      reactions: {
        get: mock.fn(async () => ({
          message: { text: '明日15時から架空テスト会議をします', reactions: [] },
        })),
        add: mock.fn(async () => ({})),
        remove: mock.fn(async () => ({})),
      },
      conversations: {
        history: mock.fn(async () => ({ messages: [{ text: '明日15時から架空テスト会議をします' }] })),
      },
      chat: { postMessage: mock.fn(async () => ({ ts: '1700000001.000200' })) },
      users: { info: mock.fn(async () => ({ user: { is_primary_owner: false } })) },
    };
    fakePrisma = {
      calendarEventRegistration: {
        findFirst: mock.fn(async () => null),
        create: mock.fn(async (params) => ({ id: 1, ...params.data })),
        findUnique: mock.fn(async () => null),
        update: mock.fn(async (params) => ({ id: params.where.id, ...params.data })),
      },
      workspaceCalendar: {
        findMany: mock.fn(async () => []),
      },
    };
  });

  const baseEventArgs = (overrides = {}) => ({
    event: {
      reaction: 'calendar',
      user: 'U_REACTOR',
      event_ts: '1795728000',
      item: { type: 'message', channel: 'C123', ts: '1700000000.000100' },
      ...overrides,
    },
    body: { team_id: 'W_TEAM_1' },
    context: { teamId: 'W_TEAM_1' },
    client: fakeClient,
    logger: fakeLogger,
  });

  const baseDeps = (overrides = {}) => ({
    extractEventFn: mock.fn(async () => ({ ...TIMED_EVENT })),
    getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
    insertEventFn: mock.fn(async () => ({ id: 'evt_1', htmlLink: 'https://calendar.google.com/event?eid=1' })),
    prismaClient: fakePrisma,
    ...overrides,
  });

  it('should register to the single calendar, save a record, add ✅ and post a completion message', async () => {
    const deps = baseDeps();

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'registered');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 1);
    assert.strictEqual(
      deps.insertEventFn.mock.calls[0].arguments[2].googleCalendarId,
      SINGLE_CALENDAR[0].googleCalendarId,
    );
    assert.strictEqual(fakePrisma.calendarEventRegistration.create.mock.callCount(), 1);
    assert.strictEqual(fakeClient.reactions.add.mock.calls[0].arguments[0].name, 'white_check_mark');
    const completion = fakeClient.chat.postMessage.mock.calls[0].arguments[0];
    const deleteButton = completion.blocks[1].elements[0];
    assert.strictEqual(deleteButton.action_id, ACTION_DELETE_EVENT);
    const payload = parseActionValue(deleteButton.value);
    assert.strictEqual(payload.googleEventId, 'evt_1');
    assert.strictEqual(payload.registrantUserId, 'U_REACTOR');
  });

  it('should pass the reactor user ID to the calendar resolver and register to the personal calendar', async () => {
    const personalCalendar = [
      { googleCalendarId: 'mine@group.calendar.google.com', label: 'マイカレンダー', isDefault: true },
    ];
    const deps = baseDeps({ getCalendarsFn: mock.fn(async () => personalCalendar) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'registered');
    // 反応者の userId が渡され、個人カレンダー優先の解決ができること
    assert.deepEqual(deps.getCalendarsFn.mock.calls[0].arguments, ['W_TEAM_1', 'U_REACTOR', fakePrisma]);
    assert.strictEqual(
      deps.insertEventFn.mock.calls[0].arguments[2].googleCalendarId,
      'mine@group.calendar.google.com',
    );
  });

  it('should not crash when extraction fails while the calendar lookup also rejects', async () => {
    const deps = baseDeps({
      extractEventFn: mock.fn(async () => {
        throw new Error('Gemini overloaded');
      }),
      getCalendarsFn: mock.fn(async () => {
        throw new Error('DB down');
      }),
    });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    // 抽出エラーの案内を返し、カレンダー取得の拒否が未処理のまま残らないこと
    assert.strictEqual(result.outcome, 'extraction-error');
    assert.match(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text, /読み取り中にエラー/);
  });

  it('should skip registration when an active record already exists', async () => {
    fakePrisma.calendarEventRegistration.findFirst = mock.fn(async () => ({ id: 1, status: 'registered' }));
    const deps = baseDeps();

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'duplicate');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
  });

  it('should skip registration when ✅ is already on the message', async () => {
    fakeClient.reactions.get = mock.fn(async () => ({
      message: { text: '明日15時から会議', reactions: [{ name: 'white_check_mark', count: 1 }] },
    }));
    const deps = baseDeps();

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'duplicate');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
  });

  it('should post calendar selection buttons when multiple calendars exist', async () => {
    const calendars = [
      { googleCalendarId: 'cal-a@group.calendar.google.com', label: '全体行事', isDefault: true },
      { googleCalendarId: 'cal-b@group.calendar.google.com', label: '部活', isDefault: false },
    ];
    const deps = baseDeps({ getCalendarsFn: mock.fn(async () => calendars) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'awaiting-calendar-selection');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    const posted = fakeClient.chat.postMessage.mock.calls[0].arguments[0];
    assert.strictEqual(posted.blocks[1].elements.length, 2);
    assert.strictEqual(posted.blocks[1].elements[0].action_id, ACTION_SELECT_CALENDAR);
    const payload = parseActionValue(posted.blocks[1].elements[1].value);
    assert.strictEqual(payload.calendarId, 'cal-b@group.calendar.google.com');
    assert.strictEqual(payload.event.title, '架空テスト会議');
  });

  it('should guide setup when no calendar is configured', async () => {
    const deps = baseDeps({ getCalendarsFn: mock.fn(async () => []) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'no-calendar');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    assert.match(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text, /ホーム画面/);
  });

  it('should reply in thread when the message has no event', async () => {
    const deps = baseDeps({ extractEventFn: mock.fn(async () => ({ hasEvent: false })) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'no-event');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    assert.match(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text, /見つかりませんでした/);
  });

  it('should reply in thread and log when extraction fails', async () => {
    const deps = baseDeps({
      extractEventFn: mock.fn(async () => {
        throw new Error('Gemini down');
      }),
    });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'extraction-error');
    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
  });

  it('should ignore non-trigger reactions', async () => {
    const deps = baseDeps();

    const result = await handleReactionAdded(baseEventArgs({ reaction: 'eyes' }), deps);

    assert.strictEqual(result.outcome, 'ignored-reaction');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    assert.strictEqual(fakeClient.reactions.get.mock.callCount(), 0);
  });

  it('should ignore the second concurrent run for the same message', async () => {
    let releaseGate;
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    const deps = baseDeps({
      extractEventFn: mock.fn(async () => {
        await gate;
        return { ...TIMED_EVENT };
      }),
    });

    const first = handleReactionAdded(baseEventArgs(), deps);
    const second = await handleReactionAdded(baseEventArgs(), deps);
    assert.strictEqual(second.outcome, 'ignored-in-flight');
    releaseGate();
    const firstResult = await first;
    assert.strictEqual(firstResult.outcome, 'registered');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 1);
  });

  it('should register the chosen calendar when a selection button is pressed', async () => {
    const calendars = [
      { googleCalendarId: 'cal-a@group.calendar.google.com', label: '全体行事', isDefault: true },
      { googleCalendarId: 'cal-b@group.calendar.google.com', label: '部活', isDefault: false },
    ];
    const registerFn = mock.fn(async () => ({ registrationId: 2, googleEventId: 'evt_2' }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'select-calendar',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      calendarId: 'cal-b@group.calendar.google.com',
      event: { ...TIMED_EVENT },
    });

    const result = await handleSelectCalendar(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_OTHER' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        getCalendarsFn: mock.fn(async () => calendars),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'registered');
    assert.strictEqual(registerFn.mock.calls[0].arguments[0].calendar.label, '部活');
    assert.strictEqual(respond.mock.calls[0].arguments[0].replace_original, true);
  });

  it('should let the registrant delete the event and remove ✅', async () => {
    fakePrisma.calendarEventRegistration.findUnique = mock.fn(async () => ({
      id: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
      status: 'registered',
    }));
    const deleteEventFn = mock.fn(async () => ({ deleted: true }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'delete-event',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    });

    const result = await handleDeleteEvent(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_REACTOR' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      { deleteEventFn, prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'deleted');
    assert.strictEqual(deleteEventFn.mock.callCount(), 1);
    assert.strictEqual(fakePrisma.calendarEventRegistration.update.mock.calls[0].arguments[0].data.status, 'deleted');
    assert.strictEqual(fakeClient.reactions.remove.mock.calls[0].arguments[0].name, 'white_check_mark');
    assert.strictEqual(respond.mock.calls[0].arguments[0].replace_original, true);
  });

  it('should forbid deletion by a user who is neither the registrant nor the primary owner', async () => {
    const deleteEventFn = mock.fn(async () => ({ deleted: true }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'delete-event',
      registrationId: null,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    });

    const result = await handleDeleteEvent(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      { deleteEventFn, prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'forbidden');
    assert.strictEqual(deleteEventFn.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].response_type, 'ephemeral');
  });

  it('should let the primary owner delete the event', async () => {
    fakeClient.users.info = mock.fn(async () => ({ user: { is_primary_owner: true } }));
    const deleteEventFn = mock.fn(async () => ({ deleted: true }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'delete-event',
      registrationId: null,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    });

    const result = await handleDeleteEvent(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_OWNER' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      { deleteEventFn, prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'deleted');
    assert.strictEqual(deleteEventFn.mock.callCount(), 1);
  });

  it('should ask for confirmation when a similar event already exists', async () => {
    const similar = [
      {
        id: 'old_1',
        title: '架空テスト会議',
        start: { dateTime: '2026-12-01T15:00:00+09:00' },
        end: { dateTime: '2026-12-01T16:00:00+09:00' },
      },
    ];
    const deps = baseDeps({ findSimilarEventsFn: mock.fn(async () => similar) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'awaiting-similar-confirmation');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    const posted = fakeClient.chat.postMessage.mock.calls[0].arguments[0];
    assert.match(posted.text, /似た予定/);
    assert.strictEqual(posted.blocks[1].elements.length, 3);
    assert.strictEqual(posted.blocks[1].elements[0].action_id, ACTION_CONFIRM_REPLACE);
    assert.strictEqual(posted.blocks[1].elements[1].action_id, ACTION_CONFIRM_KEEP);
    assert.strictEqual(posted.blocks[1].elements[2].action_id, ACTION_CANCEL_REGISTRATION);
    const payload = parseActionValue(posted.blocks[1].elements[0].value);
    assert.strictEqual(payload.kind, 'confirm-similar');
    assert.deepEqual(payload.similarEventIds, ['old_1']);
  });

  it('should register anyway when the similar-event check fails', async () => {
    const deps = baseDeps({
      findSimilarEventsFn: mock.fn(async () => {
        throw new Error('Calendar API down');
      }),
    });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'registered');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.warn.mock.callCount(), 1);
  });

  it('should ask for confirmation after calendar selection when a similar event exists', async () => {
    const calendars = [
      { googleCalendarId: 'cal-a@group.calendar.google.com', label: '全体行事', isDefault: true },
      { googleCalendarId: 'cal-b@group.calendar.google.com', label: '部活', isDefault: false },
    ];
    const similar = [
      {
        id: 'old_1',
        title: '架空テスト会議',
        start: { dateTime: '2026-12-01T15:00:00+09:00' },
        end: { dateTime: '2026-12-01T16:00:00+09:00' },
      },
    ];
    const registerFn = mock.fn(async () => ({ registrationId: 2, googleEventId: 'evt_2' }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'select-calendar',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      calendarId: 'cal-b@group.calendar.google.com',
      event: { ...TIMED_EVENT },
    });

    const result = await handleSelectCalendar(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_OTHER' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        getCalendarsFn: mock.fn(async () => calendars),
        findSimilarEventsFn: mock.fn(async () => similar),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'awaiting-similar-confirmation');
    assert.strictEqual(registerFn.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].replace_original, true);
    assert.match(respond.mock.calls[0].arguments[0].text, /似た予定/);
  });

  it('should delete the old event and register the new one when replace is confirmed by the reactor', async () => {
    fakePrisma.calendarEventRegistration.findMany = mock.fn(async () => [
      {
        id: 5,
        channelId: 'C123',
        messageTs: '1700000000.000100',
        googleEventId: 'old_1',
        status: 'registered',
      },
    ]);
    const deleteEventFn = mock.fn(async () => ({ deleted: true }));
    const registerFn = mock.fn(async () => ({ registrationId: 3, googleEventId: 'evt_3' }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'confirm-similar',
      choice: 'replace',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      calendarId: SINGLE_CALENDAR[0].googleCalendarId,
      similarEventIds: ['old_1'],
      event: { ...TIMED_EVENT },
    });

    const result = await handleSimilarConfirmation(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_REACTOR' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        deleteEventFn,
        getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'replaced');
    assert.strictEqual(deleteEventFn.mock.callCount(), 1);
    assert.strictEqual(deleteEventFn.mock.calls[0].arguments[1], 'old_1');
    assert.strictEqual(fakePrisma.calendarEventRegistration.update.mock.calls[0].arguments[0].data.status, 'deleted');
    assert.strictEqual(fakeClient.reactions.remove.mock.calls[0].arguments[0].name, 'white_check_mark');
    assert.strictEqual(registerFn.mock.callCount(), 1);
    assert.match(respond.mock.calls[0].arguments[0].text, /削除しました/);
    assert.strictEqual(respond.mock.calls[0].arguments[0].replace_original, true);
  });

  it('should register without deleting when keep is confirmed', async () => {
    const deleteEventFn = mock.fn(async () => ({ deleted: true }));
    const registerFn = mock.fn(async () => ({ registrationId: 3, googleEventId: 'evt_3' }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'confirm-similar',
      choice: 'keep',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      calendarId: SINGLE_CALENDAR[0].googleCalendarId,
      similarEventIds: ['old_1'],
      event: { ...TIMED_EVENT },
    });

    const result = await handleSimilarConfirmation(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_OTHER' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        deleteEventFn,
        getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'registered');
    assert.strictEqual(deleteEventFn.mock.callCount(), 0);
    assert.strictEqual(registerFn.mock.callCount(), 1);
  });

  it('should cancel registration without deleting or registering', async () => {
    const deleteEventFn = mock.fn(async () => ({ deleted: true }));
    const registerFn = mock.fn(async () => ({ registrationId: 3, googleEventId: 'evt_3' }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'confirm-similar',
      choice: 'cancel',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      calendarId: SINGLE_CALENDAR[0].googleCalendarId,
      similarEventIds: ['old_1'],
      event: { ...TIMED_EVENT },
    });

    const result = await handleSimilarConfirmation(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_OTHER' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        deleteEventFn,
        getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'cancelled');
    assert.strictEqual(deleteEventFn.mock.callCount(), 0);
    assert.strictEqual(registerFn.mock.callCount(), 0);
    assert.match(respond.mock.calls[0].arguments[0].text, /中止しました/);
  });

  it('should forbid replace when the clicker is neither the reactor nor the primary owner', async () => {
    const deleteEventFn = mock.fn(async () => ({ deleted: true }));
    const registerFn = mock.fn(async () => ({ registrationId: 3, googleEventId: 'evt_3' }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'confirm-similar',
      choice: 'replace',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      calendarId: SINGLE_CALENDAR[0].googleCalendarId,
      similarEventIds: ['old_1'],
      event: { ...TIMED_EVENT },
    });

    const result = await handleSimilarConfirmation(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        deleteEventFn,
        getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'forbidden');
    assert.strictEqual(deleteEventFn.mock.callCount(), 0);
    assert.strictEqual(registerFn.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].response_type, 'ephemeral');
  });
});
