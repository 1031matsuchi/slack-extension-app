import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import {
  ACTION_CANCEL_REGISTRATION,
  ACTION_CONFIRM_KEEP,
  ACTION_CONFIRM_REPLACE,
  ACTION_DELETE_EVENT,
  ACTION_REQUEST_DELETE,
  ACTION_SUBMIT_CALENDARS,
  BLOCK_CALENDAR_SELECT,
  buildActionValue,
  handleDeleteEvent,
  handleDeleteRequestSubmit,
  handleReactionAdded,
  handleRequestDelete,
  handleSelectCalendar,
  handleSimilarConfirmation,
  INPUT_CALENDAR_SELECT,
  LOADING_MESSAGE_TEXT,
  LOADING_REACTION,
  parseActionValue,
  VIEW_DELETE_REQUEST_MODAL,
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
      chat: {
        postMessage: mock.fn(async () => ({ ts: '1700000001.000200' })),
        update: mock.fn(async () => ({ ok: true })),
        postEphemeral: mock.fn(async () => ({})),
      },
      views: {
        open: mock.fn(async () => ({ ok: true })),
      },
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
      reaction: 'spiral_calendar_pad',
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
    // 処理中は 👀 を付けて完了時に解除し、✅ を付与すること
    assert.strictEqual(fakeClient.reactions.add.mock.calls[0].arguments[0].name, LOADING_REACTION);
    assert.strictEqual(fakeClient.reactions.add.mock.calls[1].arguments[0].name, 'white_check_mark');
    assert.strictEqual(fakeClient.reactions.remove.mock.calls[0].arguments[0].name, LOADING_REACTION);
    // スレッドへ仮メッセージを投稿し、完了時に chat.update で差し替えること
    assert.strictEqual(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text, LOADING_MESSAGE_TEXT);
    const completion = fakeClient.chat.update.mock.calls[0].arguments[0];
    assert.strictEqual(completion.ts, '1700000001.000200');
    // Google Workspace リンクプレビューが出ないよう unfurl を無効化していること
    assert.strictEqual(completion.unfurl_links, false);
    assert.strictEqual(completion.unfurl_media, false);
    const deleteButton = completion.blocks[1].elements[0];
    assert.strictEqual(deleteButton.action_id, ACTION_DELETE_EVENT);
    const payload = parseActionValue(deleteButton.value);
    assert.strictEqual(payload.googleEventId, 'evt_1');
    assert.strictEqual(payload.registrantUserId, 'U_REACTOR');
    // 削除ボタンと並んで削除依頼ボタンが出ること（見る人で振る舞いが変わる）
    const requestButton = completion.blocks[1].elements[1];
    assert.strictEqual(requestButton.action_id, ACTION_REQUEST_DELETE);
    assert.strictEqual(parseActionValue(requestButton.value).kind, 'request-delete');
  });

  it('should ignore non-spiral calendar reactions (calendar / date / tear_off_calendar)', async () => {
    const deps = baseDeps();

    for (const ignoredReaction of ['calendar', 'date', 'tear_off_calendar']) {
      const result = await handleReactionAdded(baseEventArgs({ reaction: ignoredReaction }), deps);
      assert.strictEqual(result.outcome, 'ignored-reaction', `${ignoredReaction} should be ignored`);
    }
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
  });

  it('should resolve registration calendars without the reactor user ID', async () => {
    const sharedCalendar = [
      { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
    ];
    const deps = baseDeps({ getCalendarsFn: mock.fn(async () => sharedCalendar) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'registered');
    // 登録先は共有カレンダー一本化のため、反応者の userId は解決に渡さない
    assert.deepEqual(deps.getCalendarsFn.mock.calls[0].arguments, ['W_TEAM_1', fakePrisma]);
    assert.strictEqual(
      deps.insertEventFn.mock.calls[0].arguments[2].googleCalendarId,
      'shared@group.calendar.google.com',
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

    // 抽出エラーの案内を返し、カレンダー取得の拒否が未処理のまま残らないこと（👀 も解除されること）
    assert.strictEqual(result.outcome, 'extraction-error');
    assert.match(fakeClient.chat.update.mock.calls[0].arguments[0].text, /読み取り中にエラー/);
    assert.strictEqual(fakeClient.reactions.remove.mock.calls[0].arguments[0].name, LOADING_REACTION);
  });

  it('should skip registration when an active record already exists', async () => {
    fakePrisma.calendarEventRegistration.findFirst = mock.fn(async () => ({
      id: 1,
      status: 'registered',
      title: 'ダンスバトル',
      registrantUserId: 'U08PWCP9K45',
      googleEventId: 'event-123',
      googleCalendarId: 'cal-1@group.calendar.google.com',
    }));
    const deps = baseDeps();

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'duplicate');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    // 無言で終えず、登録者と削除／削除依頼ボタンを載せた重複通知を返すこと
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 1);
    const params = fakeClient.chat.postMessage.mock.calls[0].arguments[0];
    const sectionText = params.blocks[0].text.text;
    assert.match(sectionText, /すでに登録済みです/);
    assert.match(sectionText, /ダンスバトル/);
    assert.match(sectionText, /<@U08PWCP9K45>/);
    const actionIds = params.blocks[1].elements.map((element) => element.action_id);
    assert.deepStrictEqual(actionIds, ['delete_registered_event', 'request_delete_event']);
  });

  it('should skip registration when ✅ is already on the message', async () => {
    fakeClient.reactions.get = mock.fn(async () => ({
      message: { text: '明日15時から会議', reactions: [{ name: 'white_check_mark', count: 1 }] },
    }));
    const deps = baseDeps();

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'duplicate');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 1);
    assert.match(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text, /すでに登録済みです/);
  });

  it('should post calendar selection buttons when multiple calendars exist and none is the default', async () => {
    const calendars = [
      { googleCalendarId: 'cal-a@group.calendar.google.com', label: '全体行事', isDefault: false },
      { googleCalendarId: 'cal-b@group.calendar.google.com', label: '部活', isDefault: false },
    ];
    const deps = baseDeps({ getCalendarsFn: mock.fn(async () => calendars) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'awaiting-calendar-selection');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    const posted = fakeClient.chat.update.mock.calls[0].arguments[0];
    // 10件以下の複数カレンダーはチェックボックス＋確定ボタンで複数選択できること
    const selector = posted.blocks[1].elements[0];
    assert.strictEqual(posted.blocks[1].block_id, BLOCK_CALENDAR_SELECT);
    assert.strictEqual(selector.type, 'checkboxes');
    assert.strictEqual(selector.action_id, INPUT_CALENDAR_SELECT);
    assert.strictEqual(selector.options.length, 2);
    assert.strictEqual(selector.options[1].value, 'cal-b@group.calendar.google.com');
    const submitButton = posted.blocks[2].elements[0];
    assert.strictEqual(submitButton.action_id, ACTION_SUBMIT_CALENDARS);
    const payload = parseActionValue(submitButton.value);
    assert.strictEqual(payload.kind, 'select-calendars');
    assert.strictEqual(payload.event.title, '架空テスト会議');
  });

  it('should auto-register to the workspace default calendar when multiple calendars exist', async () => {
    const calendars = [
      { googleCalendarId: 'cal-a@group.calendar.google.com', label: '全体行事', isDefault: true },
      { googleCalendarId: 'cal-b@group.calendar.google.com', label: '部活', isDefault: false },
    ];
    const deps = baseDeps({ getCalendarsFn: mock.fn(async () => calendars) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    // ワークスペースの既定があれば選ばずにそこへ自動登録される（選択ボタンは出ない）
    assert.strictEqual(result.outcome, 'registered');
    assert.strictEqual(
      deps.insertEventFn.mock.calls[0].arguments[2].googleCalendarId,
      'cal-a@group.calendar.google.com',
    );
  });

  it('should post an error and return calendars-timeout when the calendar fetch hangs', async () => {
    // カレンダー取得が永遠に返さなくても、制限時間で打ち切ってスレッドへ案内を出すこと
    const deps = baseDeps({
      getCalendarsFn: mock.fn(() => new Promise(() => {})),
      calendarsTimeoutMs: 50,
    });

    const startedAt = Date.now();
    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'calendars-timeout');
    assert(Date.now() - startedAt < 2000);
    const posted = fakeClient.chat.update.mock.calls[0].arguments[0];
    assert.match(posted.text, /登録先カレンダーの取得中にエラーが発生しました/);
  });

  it('should guide setup when no calendar is configured', async () => {
    const deps = baseDeps({ getCalendarsFn: mock.fn(async () => []) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'no-calendar');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    assert.match(fakeClient.chat.update.mock.calls[0].arguments[0].text, /ホーム画面/);
  });

  it('should reply in thread when the message has no event', async () => {
    const deps = baseDeps({ extractEventFn: mock.fn(async () => ({ hasEvent: false })) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'no-event');
    assert.strictEqual(deps.insertEventFn.mock.callCount(), 0);
    assert.match(fakeClient.chat.update.mock.calls[0].arguments[0].text, /見つかりませんでした/);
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

  it('should open the delete-request modal when a non-registrant requests deletion', async () => {
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'request-delete',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    });

    const result = await handleRequestDelete(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' }, actions: [{ value }], trigger_id: 'TRIG_1' },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'awaiting-delete-request');
    // メッセージ欄付きの依頼モーダルが開く（この時点ではまだ誰にも通知しない）
    assert.strictEqual(fakeClient.views.open.mock.callCount(), 1);
    const opened = fakeClient.views.open.mock.calls[0].arguments[0];
    assert.strictEqual(opened.view.callback_id, VIEW_DELETE_REQUEST_MODAL);
    assert.strictEqual(parseActionValue(opened.view.private_metadata).registrantUserId, 'U_REACTOR');
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 0);
    assert.strictEqual(respond.mock.callCount(), 0);
  });

  it('should guide the registrant to the delete button instead of requesting', async () => {
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'request-delete',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    });

    const result = await handleRequestDelete(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_REACTOR' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'self-request');
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].response_type, 'ephemeral');
    assert.match(respond.mock.calls[0].arguments[0].text, /削除する/);
  });

  it('should reject a delete request with an invalid value', async () => {
    const respond = mock.fn(async () => ({}));

    const result = await handleRequestDelete(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' }, actions: [{ value: 'not-json' }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {},
    );

    assert.strictEqual(result.outcome, 'invalid-value');
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 0);
  });

  it('should notify the registrant with the message when the delete-request modal is submitted', async () => {
    const payload = {
      kind: 'request-delete',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    };

    const result = await handleDeleteRequestSubmit(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' } },
        view: {
          private_metadata: JSON.stringify(payload),
          state: {
            values: {
              delete_request_message_block: {
                delete_request_message_input: { value: '日程が変更になったので削除をお願いします' },
              },
            },
          },
        },
        client: fakeClient,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'requested');
    // 全体チャット（スレッド）ではなく登録者本人の DM へ削除ボタン付きで送信する
    const posted = fakeClient.chat.postMessage.mock.calls[0].arguments[0];
    assert.strictEqual(posted.channel, 'U_REACTOR');
    assert.strictEqual(posted.thread_ts, undefined);
    assert.strictEqual(posted.unfurl_links, false);
    assert.strictEqual(posted.unfurl_media, false);
    assert.match(posted.text, /U_STRANGER/);
    assert.match(posted.text, /<#C123>/);
    assert.match(posted.text, /日程が変更になったので削除をお願いします/);
    const deleteButton = posted.blocks[1].elements[0];
    assert.strictEqual(deleteButton.action_id, ACTION_DELETE_EVENT);
    const deletePayload = parseActionValue(deleteButton.value);
    assert.strictEqual(deletePayload.kind, 'delete-event');
    assert.strictEqual(deletePayload.googleEventId, 'evt_1');
    // 依頼者本人にはこっそり（ephemeral）DM 通知完了を知らせる
    assert.strictEqual(fakeClient.chat.postEphemeral.mock.calls[0].arguments[0].user, 'U_STRANGER');
    assert.match(fakeClient.chat.postEphemeral.mock.calls[0].arguments[0].text, /DM に通知しました/);
  });

  it('should notify the registrant DM without a message line when the message is empty', async () => {
    const payload = {
      kind: 'request-delete',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    };

    const result = await handleDeleteRequestSubmit(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' } },
        view: {
          private_metadata: JSON.stringify(payload),
          state: {
            values: {
              delete_request_message_block: { delete_request_message_input: { value: '   ' } },
            },
          },
        },
        client: fakeClient,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'requested');
    const posted = fakeClient.chat.postMessage.mock.calls[0].arguments[0];
    assert.strictEqual(posted.channel, 'U_REACTOR');
    assert.strictEqual(posted.thread_ts, undefined);
    assert(!posted.text.includes('メッセージ:'));
  });

  it('should log error and notify requester ephemerally when sending delete-request DM fails', async () => {
    fakeClient.chat.postMessage = mock.fn(async () => {
      throw new Error('cant_dm_bot');
    });
    const payload = {
      kind: 'request-delete',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    };

    const result = await handleDeleteRequestSubmit(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' } },
        view: {
          private_metadata: JSON.stringify(payload),
          state: { values: {} },
        },
        client: fakeClient,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'dm-error');
    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
    assert.strictEqual(fakeClient.chat.postEphemeral.mock.calls[0].arguments[0].user, 'U_STRANGER');
    assert.match(fakeClient.chat.postEphemeral.mock.calls[0].arguments[0].text, /DM 送信に失敗しました/);
  });

  it('should DM the requester when the delete-request modal payload is invalid', async () => {
    const result = await handleDeleteRequestSubmit({
      ack: mock.fn(async () => ({})),
      body: { user: { id: 'U_STRANGER' } },
      view: { private_metadata: 'not-json', state: { values: {} } },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(result.outcome, 'invalid-value');
    // スレッドへの通知はせず、依頼者へ DM で知らせる
    assert.strictEqual(fakeClient.chat.postMessage.mock.calls[0].arguments[0].channel, 'U_STRANGER');
    assert.match(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text, /読み取れませんでした/);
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
    const posted = fakeClient.chat.update.mock.calls[0].arguments[0];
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
    assert.deepEqual(fakePrisma.calendarEventRegistration.findMany.mock.calls[0].arguments[0], {
      where: { workspaceId: 'W_TEAM_1', googleEventId: { in: ['old_1'] } },
    });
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

  it('should keep buildActionValue within Slack 2000-char limit even with very long fields', () => {
    const serialized = buildActionValue({
      kind: 'confirm-similar',
      choice: 'replace',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      calendarId: SINGLE_CALENDAR[0].googleCalendarId,
      similarEventIds: Array.from({ length: 30 }, (_, index) => `old_event_id_${index}_${'x'.repeat(20)}`),
      event: {
        ...TIMED_EVENT,
        title: `長いタイトル_${'あ'.repeat(800)}`,
        location: `長い場所_${'い'.repeat(800)}`,
        description: `長い説明_${'う'.repeat(1200)}`,
        keywords: ['キーワード1', 'キーワード2', 'キーワード3', 'キーワード4', 'キーワード5'],
      },
    });

    assert.ok(serialized.length <= 2000, `expected <= 2000 chars, got ${serialized.length}`);
    const parsed = parseActionValue(serialized);
    assert.strictEqual(parsed.kind, 'confirm-similar');
    assert.strictEqual(parsed.workspaceId, 'W_TEAM_1');
  });

  it('should forbid handleDeleteEvent when body.team.id does not match payload workspaceId', async () => {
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
      registrantUserId: 'U_REACTOR',
      title: '架空テスト会議',
    });

    const result = await handleDeleteEvent(
      {
        ack: mock.fn(async () => ({})),
        body: { team: { id: 'W_OTHER_TEAM' }, user: { id: 'U_REACTOR' }, actions: [{ value }] },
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

  it('should forbid handleSimilarConfirmation when body.team.id does not match payload workspaceId', async () => {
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
        body: { team: { id: 'W_OTHER_TEAM' }, user: { id: 'U_REACTOR' }, actions: [{ value }] },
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

  it('should forbid handleSelectCalendar when body.team.id does not match payload workspaceId', async () => {
    const registerFn = mock.fn(async () => ({ registrationId: 2, googleEventId: 'evt_2' }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'select-calendar',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      calendarId: SINGLE_CALENDAR[0].googleCalendarId,
      event: { ...TIMED_EVENT },
    });

    const result = await handleSelectCalendar(
      {
        ack: mock.fn(async () => ({})),
        body: { team: { id: 'W_OTHER_TEAM' }, user: { id: 'U_REACTOR' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'forbidden');
    assert.strictEqual(registerFn.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].response_type, 'ephemeral');
  });

  it('should fall back to postMessage when updating the loading message fails', async () => {
    fakeClient.chat.update = mock.fn(async () => {
      throw new Error('message_not_found');
    });
    const deps = baseDeps();

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'registered');
    // 1回目は読み込み中メッセージ、2回目は chat.update 失敗時のフォールバック完了通知
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 2);
    assert.strictEqual(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text, LOADING_MESSAGE_TEXT);
    assert.match(fakeClient.chat.postMessage.mock.calls[1].arguments[0].text, /登録しました/);
    assert.strictEqual(fakeClient.reactions.remove.mock.calls[0].arguments[0].name, LOADING_REACTION);
  });

  it('should register to multiple selected calendars from checkboxes and warn when none selected', async () => {
    const calendars = [
      { googleCalendarId: 'cal-a@group.calendar.google.com', label: '全体行事', isDefault: false },
      { googleCalendarId: 'cal-b@group.calendar.google.com', label: '部活', isDefault: false },
    ];
    const registerFn = mock.fn(async () => ({ registrationId: 1, googleEventId: 'evt_multi' }));
    const respond = mock.fn(async () => ({}));
    const value = buildActionValue({
      kind: 'select-calendars',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      event: { ...TIMED_EVENT },
    });

    // 1. 未選択のまま確定ボタンを押した場合は ephemeral で案内し、登録しないこと
    const emptyResult = await handleSelectCalendar(
      {
        ack: mock.fn(async () => ({})),
        body: {
          team: { id: 'W_TEAM_1' },
          user: { id: 'U_REACTOR' },
          actions: [{ value }],
          state: { values: { [BLOCK_CALENDAR_SELECT]: { [INPUT_CALENDAR_SELECT]: { selected_options: [] } } } },
        },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      { registerFn, getCalendarsFn: mock.fn(async () => calendars), prismaClient: fakePrisma },
    );
    assert.strictEqual(emptyResult.outcome, 'no-calendar-selected');
    assert.strictEqual(registerFn.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].response_type, 'ephemeral');

    // 2. 2つのカレンダーを選択して確定ボタンを押した場合は両方へ登録されること
    const multiResult = await handleSelectCalendar(
      {
        ack: mock.fn(async () => ({})),
        body: {
          team: { id: 'W_TEAM_1' },
          user: { id: 'U_REACTOR' },
          actions: [{ value }],
          state: {
            values: {
              [BLOCK_CALENDAR_SELECT]: {
                [INPUT_CALENDAR_SELECT]: {
                  selected_options: [
                    { value: 'cal-a@group.calendar.google.com' },
                    { value: 'cal-b@group.calendar.google.com' },
                  ],
                },
              },
            },
          },
        },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        findSimilarEventsFn: mock.fn(async () => []),
        getCalendarsFn: mock.fn(async () => calendars),
        prismaClient: fakePrisma,
      },
    );
    assert.strictEqual(multiResult.outcome, 'registered-multiple');
    assert.strictEqual(multiResult.results.length, 2);
    assert.strictEqual(registerFn.mock.callCount(), 2);
  });

  it('should auto-skip registration when an exact duplicate event already exists in handleReactionAdded', async () => {
    const insertEventFn = mock.fn(async () => ({ id: 'evt_should_not_create' }));
    const findSimilarEventsFn = mock.fn(async () => [
      {
        id: 'evt_existing',
        title: TIMED_EVENT.title,
        start: { dateTime: TIMED_EVENT.startDateTime },
        end: { dateTime: TIMED_EVENT.endDateTime },
        htmlLink: 'https://calendar.google.com/event?eid=evt_existing',
        matchedKeywords: [],
        isExactMatch: true,
      },
    ]);

    const result = await handleReactionAdded(
      {
        event: {
          reaction: 'spiral_calendar_pad',
          user: 'U_REACTOR',
          event_ts: '1700000001.000000',
          item: { type: 'message', channel: 'C123', ts: '1700000000.000999' },
        },
        context: { teamId: 'W_TEAM_1' },
        client: fakeClient,
        logger: fakeLogger,
      },
      {
        extractEventFn: mock.fn(async () => ({ ...TIMED_EVENT })),
        getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
        findSimilarEventsFn,
        insertEventFn,
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'exact-duplicate');
    assert.strictEqual(insertEventFn.mock.callCount(), 0);
    assert.strictEqual(fakeClient.chat.update.mock.callCount(), 1);
    assert(fakeClient.chat.update.mock.calls[0].arguments[0].text.includes('スキップ'));
  });

  it('should auto-skip registration when an exact duplicate event already exists in handleSelectCalendar', async () => {
    const registerFn = mock.fn(async () => ({ registrationId: 2, googleEventId: 'evt_2' }));
    const respond = mock.fn(async () => ({}));
    const findSimilarEventsFn = mock.fn(async () => [
      {
        id: 'evt_existing',
        title: TIMED_EVENT.title,
        start: { dateTime: TIMED_EVENT.startDateTime },
        end: { dateTime: TIMED_EVENT.endDateTime },
        htmlLink: 'https://calendar.google.com/event?eid=evt_existing',
        matchedKeywords: [],
        isExactMatch: true,
      },
    ]);
    const value = JSON.stringify({
      kind: 'select-calendar',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      calendarId: SINGLE_CALENDAR[0].googleCalendarId,
      event: { ...TIMED_EVENT },
    });

    const result = await handleSelectCalendar(
      {
        ack: mock.fn(async () => ({})),
        body: { team: { id: 'W_TEAM_1' }, user: { id: 'U_REACTOR' }, actions: [{ value }] },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        findSimilarEventsFn,
        getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'exact-duplicate');
    assert.strictEqual(registerFn.mock.callCount(), 0);
    assert.strictEqual(respond.mock.callCount(), 1);
    assert(respond.mock.calls[0].arguments[0].text.includes('スキップ'));
  });

  it('should post confirmation buttons when another event overlaps the same time slot with a different title', async () => {
    const insertEventFn = mock.fn(async () => ({ id: 'evt_should_wait' }));
    const findSimilarEventsFn = mock.fn(async () => [
      {
        id: 'evt_other',
        title: '別の会議',
        start: { dateTime: TIMED_EVENT.startDateTime },
        end: { dateTime: TIMED_EVENT.endDateTime },
        matchedKeywords: [],
        isExactMatch: false,
        isTimeOverlap: true,
      },
    ]);

    const result = await handleReactionAdded(
      {
        event: {
          reaction: 'spiral_calendar_pad',
          user: 'U_REACTOR',
          event_ts: '1700000001.000000',
          item: { type: 'message', channel: 'C123', ts: '1700000000.001000' },
        },
        context: { teamId: 'W_TEAM_1' },
        client: fakeClient,
        logger: fakeLogger,
      },
      {
        extractEventFn: mock.fn(async () => ({ ...TIMED_EVENT })),
        getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
        findSimilarEventsFn,
        insertEventFn,
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'awaiting-similar-confirmation');
    assert.strictEqual(insertEventFn.mock.callCount(), 0);
    assert.strictEqual(fakeClient.chat.update.mock.callCount(), 1);
    const sectionText = fakeClient.chat.update.mock.calls[0].arguments[0].blocks[0].text.text;
    assert(sectionText.includes('同じ時間帯に別の予定がすでに登録されています'));
    assert(sectionText.includes('同じ時間帯に重なっています'));
  });

  it('should register all extracted events when a message contains multiple events', async () => {
    let insertedCount = 0;
    const insertEventFn = mock.fn(async (_wsId, ev) => {
      insertedCount += 1;
      return { id: `evt_${insertedCount}`, summary: ev.title };
    });

    const result = await handleReactionAdded(
      {
        event: {
          reaction: 'spiral_calendar_pad',
          user: 'U_REACTOR',
          event_ts: '1700000001.000000',
          item: { type: 'message', channel: 'C123', ts: '1700000000.001001' },
        },
        context: { teamId: 'W_TEAM_1' },
        client: fakeClient,
        logger: fakeLogger,
      },
      {
        extractEventsFn: mock.fn(async () => ({
          hasEvent: true,
          events: [
            {
              hasEvent: true,
              title: '地殻変動対応訓練',
              allDay: false,
              date: null,
              endDate: null,
              startDateTime: '2026-11-09T12:10:00+09:00',
              endDateTime: '2026-11-09T13:10:00+09:00',
            },
            {
              hasEvent: true,
              title: '担任は病院休暇で不在',
              allDay: true,
              date: '2026-11-11',
              endDate: null,
              startDateTime: null,
              endDateTime: null,
            },
          ],
        })),
        getCalendarsFn: mock.fn(async () => SINGLE_CALENDAR),
        findSimilarEventsFn: mock.fn(async () => []),
        insertEventFn,
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'processed-multiple');
    assert.strictEqual(result.results.length, 2);
    assert.strictEqual(insertEventFn.mock.callCount(), 2);
    // 1件目は読み込み中メッセージを chat.update で差し替え、2件目は chat.postMessage で新規投稿する
    assert.strictEqual(fakeClient.chat.update.mock.callCount(), 1);
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 2);
  });

  it('should replace the selection message in place without calling respond twice when 1 calendar is selected', async () => {
    const calendars = [
      { googleCalendarId: 'cal-a@group.calendar.google.com', label: '全体行事', isDefault: false },
      { googleCalendarId: 'cal-b@group.calendar.google.com', label: '部活', isDefault: false },
    ];
    const insertEventFn = mock.fn(async () => ({ id: 'evt_single_sel', htmlLink: 'https://calendar.google.com/e/1' }));
    const respond = mock.fn(async () => ({}));
    const value = buildActionValue({
      kind: 'select-calendars',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      event: { ...TIMED_EVENT },
    });

    const result = await handleSelectCalendar(
      {
        ack: mock.fn(async () => ({})),
        body: {
          team: { id: 'W_TEAM_1' },
          user: { id: 'U_REACTOR' },
          message: { ts: '1700000001.000500' },
          actions: [{ value }],
          state: {
            values: {
              [BLOCK_CALENDAR_SELECT]: {
                [INPUT_CALENDAR_SELECT]: {
                  selected_options: [{ value: 'cal-a@group.calendar.google.com' }],
                },
              },
            },
          },
        },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        insertEventFn,
        findSimilarEventsFn: mock.fn(async () => []),
        getCalendarsFn: mock.fn(async () => calendars),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'registered');
    assert.strictEqual(fakeClient.chat.update.mock.callCount(), 1);
    assert.strictEqual(fakeClient.chat.update.mock.calls[0].arguments[0].ts, '1700000001.000500');
    assert.strictEqual(respond.mock.callCount(), 0);
  });

  it('should isolate failure on one calendar and continue registering remaining calendars', async () => {
    const calendars = [
      { googleCalendarId: 'cal-fail@group.calendar.google.com', label: '失敗カレンダー', isDefault: false },
      { googleCalendarId: 'cal-ok@group.calendar.google.com', label: '成功カレンダー', isDefault: false },
    ];
    const registerFn = mock.fn(async ({ calendar }) => {
      if (calendar.googleCalendarId === 'cal-fail@group.calendar.google.com') {
        throw new Error('403 Forbidden');
      }
      return { registrationId: 2, googleEventId: 'evt_ok' };
    });
    const respond = mock.fn(async () => ({}));
    const value = buildActionValue({
      kind: 'select-calendars',
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      reactorUserId: 'U_REACTOR',
      event: { ...TIMED_EVENT },
    });

    const result = await handleSelectCalendar(
      {
        ack: mock.fn(async () => ({})),
        body: {
          team: { id: 'W_TEAM_1' },
          user: { id: 'U_REACTOR' },
          actions: [{ value }],
          state: {
            values: {
              [BLOCK_CALENDAR_SELECT]: {
                [INPUT_CALENDAR_SELECT]: {
                  selected_options: [
                    { value: 'cal-fail@group.calendar.google.com' },
                    { value: 'cal-ok@group.calendar.google.com' },
                  ],
                },
              },
            },
          },
        },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      {
        registerFn,
        findSimilarEventsFn: mock.fn(async () => []),
        getCalendarsFn: mock.fn(async () => calendars),
        prismaClient: fakePrisma,
      },
    );

    assert.strictEqual(result.outcome, 'registered-multiple');
    assert.strictEqual(result.results[0].outcome, 'error');
    assert.strictEqual(result.results[1].outcome, 'registered');
    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
    assert.strictEqual(registerFn.mock.callCount(), 2);
  });

  it('should switch to multi_static_select when 11 or more calendars exist and guard empty labels', async () => {
    const calendars = Array.from({ length: 11 }, (_, idx) => ({
      googleCalendarId: `cal-${idx}@group.calendar.google.com`,
      label: idx === 0 ? '' : `カレンダー${idx}`,
      isDefault: false,
    }));
    const deps = baseDeps({ getCalendarsFn: mock.fn(async () => calendars) });

    const result = await handleReactionAdded(baseEventArgs(), deps);

    assert.strictEqual(result.outcome, 'awaiting-calendar-selection');
    const posted = fakeClient.chat.update.mock.calls[0].arguments[0];
    const selector = posted.blocks[1].elements[0];
    assert.strictEqual(selector.type, 'multi_static_select');
    assert.strictEqual(selector.options.length, 11);
    // 空ラベル時は googleCalendarId へフォールバックすること（plain_text の空文字 invalid_blocks 防止）
    assert.strictEqual(selector.options[0].text.text, 'cal-0@group.calendar.google.com');
  });

  it('should propagate source thread message ts through delete-request DM and update the thread message on deletion', async () => {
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
    const requestValue = JSON.stringify({
      kind: 'request-delete',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    });

    // 1. 元スレッドの完了メッセージ（ts: 1700000001.000200）で削除依頼ボタンを押す
    const reqResult = await handleRequestDelete(
      {
        ack: mock.fn(async () => ({})),
        body: {
          user: { id: 'U_STRANGER' },
          channel: { id: 'C123' },
          message: { ts: '1700000001.000200' },
          actions: [{ value: requestValue }],
          trigger_id: 'TRIG_DM_FLOW',
        },
        client: fakeClient,
        respond: mock.fn(async () => ({})),
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );
    assert.strictEqual(reqResult.outcome, 'awaiting-delete-request');
    const modalMetadata = fakeClient.views.open.mock.calls[0].arguments[0].view.private_metadata;

    // 2. 削除依頼モーダルを送信して登録者へ DM を送る
    const submitResult = await handleDeleteRequestSubmit(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' } },
        view: { private_metadata: modalMetadata, state: { values: {} } },
        client: fakeClient,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );
    assert.strictEqual(submitResult.outcome, 'requested');
    const dmDeleteButtonValue = fakeClient.chat.postMessage.mock.calls[0].arguments[0].blocks[1].elements[0].value;
    const dmDeletePayload = parseActionValue(dmDeleteButtonValue);
    assert.strictEqual(dmDeletePayload.sourceChannelId, 'C123');
    assert.strictEqual(dmDeletePayload.sourceMessageTs, '1700000001.000200');

    // 3. 登録者が DM（channel: D999）上の削除ボタンを押す
    const deleteEventFn = mock.fn(async () => ({ deleted: true }));
    const respond = mock.fn(async () => ({}));
    const deleteResult = await handleDeleteEvent(
      {
        ack: mock.fn(async () => ({})),
        body: {
          user: { id: 'U_REACTOR' },
          channel: { id: 'D999' },
          message: { ts: '1700000005.000999' },
          actions: [{ value: dmDeleteButtonValue }],
        },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      { deleteEventFn, prismaClient: fakePrisma },
    );

    assert.strictEqual(deleteResult.outcome, 'deleted');
    // 元メッセージの ✅ が外されること
    assert.strictEqual(fakeClient.reactions.remove.mock.callCount(), 1);
    assert.deepEqual(fakeClient.reactions.remove.mock.calls[0].arguments[0], {
      channel: 'C123',
      timestamp: '1700000000.000100',
      name: 'white_check_mark',
    });
    // DM メッセージは respond で差し替えられ、さらに元スレッドの完了メッセージも chat.update でボタン除去されること
    assert.strictEqual(respond.mock.calls[0].arguments[0].replace_original, true);
    assert.strictEqual(fakeClient.chat.update.mock.callCount(), 1);
    const updated = fakeClient.chat.update.mock.calls[0].arguments[0];
    assert.strictEqual(updated.channel, 'C123');
    assert.strictEqual(updated.ts, '1700000001.000200');
    assert.deepEqual(updated.blocks, []);
    assert.match(updated.text, /削除されました/);
  });

  it('should still succeed deletion even if updating the original thread message fails', async () => {
    fakeClient.chat.update = mock.fn(async () => {
      throw new Error('message_not_found');
    });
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
      sourceChannelId: 'C123',
      sourceMessageTs: '1700000001.000200',
    });

    const result = await handleDeleteEvent(
      {
        ack: mock.fn(async () => ({})),
        body: {
          user: { id: 'U_REACTOR' },
          channel: { id: 'D999' },
          message: { ts: '1700000005.000999' },
          actions: [{ value }],
        },
        client: fakeClient,
        respond: mock.fn(async () => ({})),
        logger: fakeLogger,
      },
      { deleteEventFn: mock.fn(async () => ({ deleted: true })), prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'deleted');
    assert.strictEqual(fakeLogger.warn.mock.callCount(), 1);
  });

  it('should block handleRequestDelete when the event is already deleted in DB', async () => {
    fakePrisma.calendarEventRegistration.findUnique = mock.fn(async () => ({
      id: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
      status: 'deleted',
    }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'request-delete',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    });

    const result = await handleRequestDelete(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' }, actions: [{ value }], trigger_id: 'TRIG_ALREADY' },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'already-deleted');
    assert.strictEqual(fakeClient.views.open.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].replace_original, true);
    assert.match(respond.mock.calls[0].arguments[0].text, /すでにカレンダーから削除されています/);
  });

  it('should not send DM in handleDeleteRequestSubmit when the event was deleted while modal was open', async () => {
    fakePrisma.calendarEventRegistration.findUnique = mock.fn(async () => ({
      id: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
      status: 'deleted',
    }));
    const payload = {
      kind: 'request-delete',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
      sourceChannelId: 'C123',
      sourceMessageTs: '1700000001.000200',
    };

    const result = await handleDeleteRequestSubmit(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_STRANGER' } },
        view: { private_metadata: JSON.stringify(payload), state: { values: {} } },
        client: fakeClient,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'already-deleted');
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 0);
    assert.strictEqual(fakeClient.chat.update.mock.callCount(), 1);
    assert.strictEqual(fakeClient.chat.postEphemeral.mock.callCount(), 1);
    assert.match(fakeClient.chat.postEphemeral.mock.calls[0].arguments[0].text, /すでに削除されている/);
  });

  it('should short-circuit handleDeleteEvent without calling Google Calendar when already deleted', async () => {
    fakePrisma.calendarEventRegistration.findUnique = mock.fn(async () => ({
      id: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
      status: 'deleted',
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

    assert.strictEqual(result.outcome, 'already-deleted');
    assert.strictEqual(deleteEventFn.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].replace_original, true);
  });

  it('should keep ✅ reaction when another active registration still exists on the same message', async () => {
    fakePrisma.calendarEventRegistration.findUnique = mock.fn(async () => ({
      id: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議1',
      registrantUserId: 'U_REACTOR',
      status: 'registered',
    }));
    // 同一メッセージに別の有効登録（id: 2）が残っている状態を模擬
    fakePrisma.calendarEventRegistration.findFirst = mock.fn(async () => ({
      id: 2,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_2',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議2',
      registrantUserId: 'U_REACTOR',
      status: 'registered',
    }));
    const value = JSON.stringify({
      kind: 'delete-event',
      registrationId: 1,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議1',
      registrantUserId: 'U_REACTOR',
    });

    const result = await handleDeleteEvent(
      {
        ack: mock.fn(async () => ({})),
        body: { user: { id: 'U_REACTOR' }, actions: [{ value }] },
        client: fakeClient,
        respond: mock.fn(async () => ({})),
        logger: fakeLogger,
      },
      { deleteEventFn: mock.fn(async () => ({ deleted: true })), prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'deleted');
    assert.strictEqual(fakeClient.reactions.remove.mock.callCount(), 0);
  });

  it('should scope findFirst fallback lookup by workspaceId when registrationId is absent', async () => {
    const value = JSON.stringify({
      kind: 'request-delete',
      registrationId: null,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_shared_cal',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    });

    await handleRequestDelete(
      {
        ack: mock.fn(async () => ({})),
        body: { team: { id: 'W_TEAM_1' }, user: { id: 'U_STRANGER' }, actions: [{ value }], trigger_id: 'TRIG_WS' },
        client: fakeClient,
        respond: mock.fn(async () => ({})),
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );

    assert.strictEqual(fakePrisma.calendarEventRegistration.findFirst.mock.callCount(), 1);
    assert.deepEqual(fakePrisma.calendarEventRegistration.findFirst.mock.calls[0].arguments[0].where, {
      workspaceId: 'W_TEAM_1',
      googleEventId: 'evt_shared_cal',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
    });
  });

  it('should forbid handleRequestDelete when DB registration belongs to another workspace', async () => {
    fakePrisma.calendarEventRegistration.findUnique = mock.fn(async () => ({
      id: 99,
      workspaceId: 'W_OTHER_TEAM',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_99',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '他ワークスペース予定',
      registrantUserId: 'U_OTHER',
      status: 'registered',
    }));
    const respond = mock.fn(async () => ({}));
    const value = JSON.stringify({
      kind: 'request-delete',
      registrationId: 99,
      workspaceId: 'W_TEAM_1',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_99',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '他ワークスペース予定',
      registrantUserId: 'U_OTHER',
    });

    const result = await handleRequestDelete(
      {
        ack: mock.fn(async () => ({})),
        body: { team: { id: 'W_TEAM_1' }, user: { id: 'U_STRANGER' }, actions: [{ value }], trigger_id: 'TRIG_FORBID' },
        client: fakeClient,
        respond,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );

    assert.strictEqual(result.outcome, 'forbidden');
    assert.strictEqual(fakeClient.views.open.mock.callCount(), 0);
    assert.strictEqual(respond.mock.calls[0].arguments[0].response_type, 'ephemeral');
  });

  it('should forbid handleDeleteRequestSubmit when payload or DB workspaceId does not match requester workspace', async () => {
    // 1. payload.workspaceId 不一致
    const mismatchPayload = {
      kind: 'request-delete',
      registrationId: 1,
      workspaceId: 'W_OTHER_TEAM',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
    };
    const res1 = await handleDeleteRequestSubmit(
      {
        ack: mock.fn(async () => ({})),
        body: { team: { id: 'W_TEAM_1' }, user: { id: 'U_STRANGER' } },
        view: { private_metadata: JSON.stringify(mismatchPayload), state: { values: {} } },
        client: fakeClient,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );
    assert.strictEqual(res1.outcome, 'forbidden');
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 0);

    // 2. DB 上の registration.workspaceId 不一致
    fakePrisma.calendarEventRegistration.findUnique = mock.fn(async () => ({
      id: 1,
      workspaceId: 'W_OTHER_TEAM',
      channelId: 'C123',
      messageTs: '1700000000.000100',
      googleEventId: 'evt_1',
      googleCalendarId: SINGLE_CALENDAR[0].googleCalendarId,
      title: '架空テスト会議',
      registrantUserId: 'U_REACTOR',
      status: 'registered',
    }));
    const dbMismatchPayload = { ...mismatchPayload, workspaceId: 'W_TEAM_1' };
    const res2 = await handleDeleteRequestSubmit(
      {
        ack: mock.fn(async () => ({})),
        body: { team: { id: 'W_TEAM_1' }, user: { id: 'U_STRANGER' } },
        view: { private_metadata: JSON.stringify(dbMismatchPayload), state: { values: {} } },
        client: fakeClient,
        logger: fakeLogger,
      },
      { prismaClient: fakePrisma },
    );
    assert.strictEqual(res2.outcome, 'forbidden');
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 0);
  });
});
