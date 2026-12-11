import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import {
  ACTION_CHECK_TODAY,
  ACTION_DELETE_SHARED_CALENDAR,
  ACTION_OPEN_REMINDER_CHANNEL,
  ACTION_OPEN_SETTINGS,
  ACTION_OPEN_SHARED_CALENDAR,
  ACTION_SELECT_SCHEDULE_DATE,
  ACTION_SHIFT_SCHEDULE_DATE_NEXT,
  ACTION_SHIFT_SCHEDULE_DATE_PREV,
  ACTION_SHIFT_SCHEDULE_DATE_TODAY,
  buildAppHomeView,
  buildReminderChannelModal,
  buildSettingsModal,
  buildSharedCalendarModal,
  registerSetupUiListeners,
  sendWelcomeSetupDm,
  VIEW_REMINDER_CHANNEL_MODAL,
  VIEW_SETTINGS_MODAL,
  VIEW_SHARED_CALENDAR_MODAL,
} from '../../lib/slack-setup-ui.js';

const createMockApp = () => {
  const handlers = {
    events: new Map(),
    actions: new Map(),
    views: new Map(),
  };
  return {
    handlers,
    event(name, fn) {
      handlers.events.set(name, fn);
    },
    action(id, fn) {
      handlers.actions.set(id, fn);
    },
    view(id, fn) {
      handlers.views.set(id, fn);
    },
  };
};

describe('slack-setup-ui', () => {
  let fakeClient;
  let fakeLogger;

  beforeEach(() => {
    fakeClient = {
      views: {
        publish: mock.fn(async () => ({ ok: true })),
        open: mock.fn(async () => ({ ok: true })),
      },
      chat: {
        postMessage: mock.fn(async () => ({ ok: true })),
      },
    };
    fakeLogger = {
      error: mock.fn(),
    };
  });

  it('should build App Home view with reminder button when includeReminderOptions is true', () => {
    const view = buildAppHomeView({
      appName: 'calendar-reminder-bot',
      userId: 'U123',
      config: { googleCalendarId: 'cal@gmail.com', reminderChannelId: 'C999' },
      serviceAccountEmail: 'bot@project.iam.gserviceaccount.com',
      includeReminderOptions: true,
    });

    assert.strictEqual(view.type, 'home');
    const serialized = JSON.stringify(view);
    assert(serialized.includes('cal@gmail.com'));
    assert(serialized.includes('<#C999>'));
    assert(serialized.includes('bot@project.iam.gserviceaccount.com'));
    assert(serialized.includes(ACTION_OPEN_SETTINGS));
    assert(serialized.includes(ACTION_CHECK_TODAY));
  });

  it('should build settings modal with channel selector only when includeReminderChannel is true', () => {
    const modalWithoutChannel = buildSettingsModal({ config: null, includeReminderChannel: false });
    assert.strictEqual(modalWithoutChannel.blocks.length, 1);

    const modalWithChannel = buildSettingsModal({
      config: { googleCalendarId: 'cal@gmail.com', reminderChannelId: 'C100' },
      includeReminderChannel: true,
    });
    assert.strictEqual(modalWithChannel.blocks.length, 2);
    assert.strictEqual(modalWithChannel.blocks[1].element.type, 'conversations_select');
    assert.strictEqual(modalWithChannel.blocks[1].element.initial_conversation, 'C100');
  });

  it('should publish Home view on app_home_opened event', async () => {
    const app = createMockApp();
    const getConfigMock = mock.fn(async () => ({ googleCalendarId: 'cal@gmail.com' }));

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false },
      { getWorkspaceCalendarConfig: getConfigMock, env: { GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sa@example.com' } },
    );

    const handler = app.handlers.events.get('app_home_opened');
    await handler({
      event: { tab: 'home', user: 'U1' },
      context: { teamId: 'W1' },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(getConfigMock.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
  });

  it('should ack and open settings modal on ACTION_OPEN_SETTINGS', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const getConfigMock = mock.fn(async () => null);

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false },
      { getWorkspaceCalendarConfig: getConfigMock },
    );

    const handler = app.handlers.actions.get(ACTION_OPEN_SETTINGS);
    await handler({
      ack: ackMock,
      body: { trigger_id: 'TRIG_1', team: { id: 'W2' } },
      context: { teamId: 'W2' },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.open.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.open.mock.calls[0].arguments[0].trigger_id, 'TRIG_1');
  });

  it('should open the shared-calendar add modal from ACTION_OPEN_SETTINGS when includeSharedCalendars is true', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeSharedCalendars: true },
      { getWorkspaceCalendarConfig: mock.fn(async () => null) },
    );

    const handler = app.handlers.actions.get(ACTION_OPEN_SETTINGS);
    await handler({
      ack: ackMock,
      body: { trigger_id: 'TRIG_1', team: { id: 'W2' } },
      context: { teamId: 'W2' },
      client: fakeClient,
      logger: fakeLogger,
    });

    // 旧単一設定のモーダルではなく、共有カレンダー追加モーダルが開く
    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.open.mock.callCount(), 1);
    const opened = fakeClient.views.open.mock.calls[0].arguments[0].view;
    assert.strictEqual(opened.callback_id, VIEW_SHARED_CALENDAR_MODAL);
    assert.strictEqual(opened.title.text, '共有カレンダーを追加');
  });

  it('should ack, save config, and refresh Home view on modal submit', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const saveConfigMock = mock.fn(async () => ({}));
    const getConfigMock = mock.fn(async () => ({
      googleCalendarId: 'updated@gmail.com',
      reminderChannelId: 'C777',
    }));

    registerSetupUiListeners(
      app,
      { appName: 'calendar-reminder-bot', includeReminderOptions: true },
      {
        upsertWorkspaceCalendarConfig: saveConfigMock,
        getWorkspaceCalendarConfig: getConfigMock,
        getReminderCalendars: mock.fn(async () => []),
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_SETTINGS_MODAL);
    await handler({
      ack: ackMock,
      body: { team: { id: 'W3' }, user: { id: 'U3' } },
      context: { teamId: 'W3' },
      view: {
        state: {
          values: {
            calendar_id_block: { calendar_id_input: { value: 'updated@gmail.com' } },
            reminder_channel_block: { reminder_channel_select: { selected_conversation: 'C777' } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.strictEqual(saveConfigMock.mock.callCount(), 1);
    assert.deepEqual(saveConfigMock.mock.calls[0].arguments[1], {
      googleCalendarId: 'updated@gmail.com',
      updatedByUserId: 'U3',
      reminderChannelId: 'C777',
    });
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
  });

  it('should fetch today events and DM user on ACTION_CHECK_TODAY', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const getEventsMock = mock.fn(async () => [{ summary: '全体会議', start: { date: '2026-11-17' } }]);

    registerSetupUiListeners(
      app,
      { appName: 'calendar-reminder-bot', includeReminderOptions: true },
      { getUpcomingEvents: getEventsMock, targetDate: '2026-11-17T09:00:00+09:00' },
    );

    const handler = app.handlers.actions.get(ACTION_CHECK_TODAY);
    await handler({
      ack: ackMock,
      body: { user: { id: 'U9' }, team: { id: 'W9' } },
      context: { teamId: 'W9' },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 1);
    assert(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text.includes('全体会議'));
  });

  it('should log error when action handler throws exception', async () => {
    const app = createMockApp();
    const testError = new Error('views.open failed');
    fakeClient.views.open = mock.fn(async () => {
      throw testError;
    });

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false },
      { getWorkspaceCalendarConfig: mock.fn(async () => null) },
    );

    const handler = app.handlers.actions.get(ACTION_OPEN_SETTINGS);
    await handler({
      ack: mock.fn(async () => {}),
      body: { trigger_id: 'TRIG_ERR' },
      context: { teamId: 'W1' },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.calls[0].arguments[0], testError);
  });

  it('should send welcome setup DM on OAuth install and isolate fetch failures', async () => {
    const fetchMock = mock.fn(async () => ({ ok: true }));
    await sendWelcomeSetupDm({
      installation: { bot: { token: 'xoxb-new' }, user: { id: 'U_INSTALLER' } },
      appName: 'message-calendar-bot',
      fetchFn: fetchMock,
    });

    assert.strictEqual(fetchMock.mock.callCount(), 1);
    const body = JSON.parse(fetchMock.mock.calls[0].arguments[1].body);
    assert.strictEqual(body.channel, 'U_INSTALLER');
    assert(JSON.stringify(body.blocks).includes(ACTION_OPEN_SETTINGS));

    // 例外が起きても外へ投げないことを確認
    const failingFetch = mock.fn(async () => {
      throw new Error('Network error');
    });
    await assert.doesNotReject(() =>
      sendWelcomeSetupDm({
        installation: { bot: { token: 'xoxb-new' }, user: { id: 'U_INSTALLER' } },
        appName: 'message-calendar-bot',
        fetchFn: failingFetch,
      }),
    );
  });

  it('should build App Home view with a shared-calendars section when includeSharedCalendars is true', () => {
    const view = buildAppHomeView({
      appName: 'message-calendar-bot',
      userId: 'U123',
      config: { googleCalendarId: 'legacy@group.calendar.google.com' },
      serviceAccountEmail: 'bot@project.iam.gserviceaccount.com',
      includeSharedCalendars: true,
      sharedCalendars: [
        { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
        { googleCalendarId: 'club@group.calendar.google.com', label: '部活', isDefault: false },
      ],
    });

    const serialized = JSON.stringify(view);
    assert(serialized.includes('共有カレンダー'));
    assert(serialized.includes('shared@group.calendar.google.com'));
    assert(serialized.includes('全体行事'));
    assert(serialized.includes('★既定'));
    assert(serialized.includes(ACTION_OPEN_SHARED_CALENDAR));
    assert(serialized.includes(ACTION_DELETE_SHARED_CALENDAR));
  });

  it('should hide the legacy calendar status and settings button when includeSharedCalendars is true', () => {
    const view = buildAppHomeView({
      appName: 'message-calendar-bot',
      userId: 'U123',
      config: { googleCalendarId: 'legacy@group.calendar.google.com' },
      serviceAccountEmail: 'bot@project.iam.gserviceaccount.com',
      includeSharedCalendars: true,
      sharedCalendars: [{ googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true }],
    });

    const serialized = JSON.stringify(view);
    // 旧単一カレンダー設定は共有カレンダー一本化のため表示しない（フォールバックに見えて紛らわしいため）
    assert(!serialized.includes('連携中の Google カレンダーID'));
    assert(!serialized.includes('legacy@group.calendar.google.com'));
    assert(!serialized.includes(ACTION_OPEN_SETTINGS));
    // 共有カレンダー欄は表示される
    assert(serialized.includes('共有カレンダー'));
    assert(serialized.includes('shared@group.calendar.google.com'));
  });

  it('should show the default auto-registration hint when a default shared calendar exists', () => {
    const withDefault = buildAppHomeView({
      appName: 'message-calendar-bot',
      userId: 'U123',
      config: null,
      includeSharedCalendars: true,
      sharedCalendars: [
        { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
        { googleCalendarId: 'club@group.calendar.google.com', label: '部活', isDefault: false },
      ],
    });
    assert(JSON.stringify(withDefault).includes('自動で登録されます'));

    const withoutDefault = buildAppHomeView({
      appName: 'message-calendar-bot',
      userId: 'U123',
      config: null,
      includeSharedCalendars: true,
      sharedCalendars: [
        { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: false },
        { googleCalendarId: 'club@group.calendar.google.com', label: '部活', isDefault: false },
      ],
    });
    assert(JSON.stringify(withoutDefault).includes('選べます'));
  });

  it('should show only the add button when no shared calendar is registered', () => {
    const view = buildAppHomeView({
      appName: 'message-calendar-bot',
      userId: 'U123',
      config: null,
      includeSharedCalendars: true,
      sharedCalendars: [],
    });

    const serialized = JSON.stringify(view);
    assert(serialized.includes('未登録'));
    assert(serialized.includes(ACTION_OPEN_SHARED_CALENDAR));
    assert(!serialized.includes(ACTION_DELETE_SHARED_CALENDAR));
  });

  it('should hide the shared-calendars section when includeSharedCalendars is false', () => {
    const view = buildAppHomeView({
      appName: 'calendar-reminder-bot',
      userId: 'U123',
      config: null,
      includeSharedCalendars: false,
      sharedCalendars: [{ googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true }],
    });

    const serialized = JSON.stringify(view);
    assert(!serialized.includes('共有カレンダー'));
    assert(!serialized.includes(ACTION_OPEN_SHARED_CALENDAR));
  });

  it('should build shared-calendar modal for add and edit modes', () => {
    const addModal = buildSharedCalendarModal({ mode: 'add' });
    assert.strictEqual(addModal.callback_id, VIEW_SHARED_CALENDAR_MODAL);
    assert.strictEqual(addModal.title.text, '共有カレンダーを追加');
    assert(addModal.private_metadata.includes('"mode":"add"'));
    // 追加時はカレンダーIDの入力欄がある
    assert(addModal.blocks.some((block) => block.block_id === 'shared_calendar_id_block'));

    const editModal = buildSharedCalendarModal({
      mode: 'edit',
      calendar: { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
    });
    assert.strictEqual(editModal.title.text, '共有カレンダーを編集');
    assert(editModal.private_metadata.includes('"mode":"edit"'));
    // 編集時はカレンダーIDが入力欄ではなく表示のみになる
    assert(!editModal.blocks.some((block) => block.block_id === 'shared_calendar_id_block'));
    assert(JSON.stringify(editModal).includes('shared@group.calendar.google.com'));
    // 既定のカレンダーはチェックボックスの初期値に入る
    const defaultBlock = editModal.blocks.find((block) => block.block_id === 'shared_calendar_default_block');
    assert.strictEqual(defaultBlock.element.initial_options.length, 1);
  });

  it('should publish Home view with shared calendars on app_home_opened', async () => {
    const app = createMockApp();
    const getRowsMock = mock.fn(async () => [
      { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
    ]);

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeSharedCalendars: true },
      {
        getWorkspaceCalendarConfig: mock.fn(async () => null),
        getWorkspaceCalendarRows: getRowsMock,
        env: { GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sa@example.com' },
      },
    );

    const handler = app.handlers.events.get('app_home_opened');
    await handler({
      event: { tab: 'home', user: 'U1' },
      context: { teamId: 'W1' },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.deepEqual(getRowsMock.mock.calls[0].arguments, ['W1']);
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
    const published = fakeClient.views.publish.mock.calls[0].arguments[0].view;
    assert(JSON.stringify(published).includes('shared@group.calendar.google.com'));
  });

  it('should ack and open shared-calendar modal in add and edit modes', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const getRowsMock = mock.fn(async () => [
      { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
    ]);

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeSharedCalendars: true },
      { getWorkspaceCalendarRows: getRowsMock },
    );

    const handler = app.handlers.actions.get(ACTION_OPEN_SHARED_CALENDAR);

    // 追加モード
    await handler({
      ack: ackMock,
      body: { trigger_id: 'TRIG_ADD', team: { id: 'W2' }, actions: [{ value: JSON.stringify({ mode: 'add' }) }] },
      context: { teamId: 'W2' },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.open.mock.calls[0].arguments[0].view.title.text, '共有カレンダーを追加');

    // 編集モード（対象の行がモーダルに反映される）
    await handler({
      ack: ackMock,
      body: {
        trigger_id: 'TRIG_EDIT',
        team: { id: 'W2' },
        actions: [{ value: JSON.stringify({ mode: 'edit', calendarId: 'shared@group.calendar.google.com' }) }],
      },
      context: { teamId: 'W2' },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert.strictEqual(fakeClient.views.open.mock.calls[1].arguments[0].view.title.text, '共有カレンダーを編集');
    assert(JSON.stringify(fakeClient.views.open.mock.calls[1].arguments[0].view).includes('全体行事'));
  });

  it('should validate access, save shared calendar with the summary as label, and refresh Home view', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const fetchInfoMock = mock.fn(async () => ({
      id: 'shared@group.calendar.google.com',
      summary: '全体行事カレンダー',
      timeZone: 'Asia/Tokyo',
    }));
    const upsertMock = mock.fn(async () => ({}));

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeSharedCalendars: true },
      {
        fetchCalendarInfo: fetchInfoMock,
        upsertWorkspaceCalendar: upsertMock,
        getWorkspaceCalendarConfig: mock.fn(async () => null),
        getWorkspaceCalendarRows: mock.fn(async () => []),
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_SHARED_CALENDAR_MODAL);
    await handler({
      ack: ackMock,
      body: { team: { id: 'W3' }, user: { id: 'U3' } },
      context: { teamId: 'W3' },
      view: {
        private_metadata: JSON.stringify({ mode: 'add', calendarId: '' }),
        state: {
          values: {
            shared_calendar_id_block: { shared_calendar_id_input: { value: 'shared@group.calendar.google.com' } },
            shared_calendar_label_block: { shared_calendar_label_input: { value: '' } },
            shared_calendar_default_block: {
              shared_calendar_default_input: { selected_options: [{ value: 'is_default' }] },
            },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(fetchInfoMock.mock.callCount(), 1);
    // 表示名が空の場合は Google カレンダーの名前が使われる
    assert.deepEqual(upsertMock.mock.calls[0].arguments, [
      'W3',
      {
        googleCalendarId: 'shared@group.calendar.google.com',
        label: '全体行事カレンダー',
        isDefault: true,
        isRegistrationTarget: true,
        isReminderTarget: true,
      },
    ]);
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
  });

  it('should show an inline error and not save when the shared calendar is inaccessible', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const fetchInfoMock = mock.fn(async () => {
      throw new Error('Google カレンダーへアクセスできません。');
    });
    const upsertMock = mock.fn(async () => ({}));

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeSharedCalendars: true },
      {
        fetchCalendarInfo: fetchInfoMock,
        upsertWorkspaceCalendar: upsertMock,
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_SHARED_CALENDAR_MODAL);
    await handler({
      ack: ackMock,
      body: { team: { id: 'W3' }, user: { id: 'U3' } },
      context: { teamId: 'W3' },
      view: {
        private_metadata: JSON.stringify({ mode: 'add', calendarId: '' }),
        state: {
          values: {
            shared_calendar_id_block: { shared_calendar_id_input: { value: 'bad@group.calendar.google.com' } },
            shared_calendar_label_block: { shared_calendar_label_input: { value: '' } },
            shared_calendar_default_block: { shared_calendar_default_input: { selected_options: [] } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.calls[0].arguments[0].response_action, 'errors');
    assert.strictEqual(upsertMock.mock.callCount(), 0);
  });

  it('should save a shared-calendar edit without re-checking Google access', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const fetchInfoMock = mock.fn(async () => ({ id: 'shared@group.calendar.google.com', summary: '全体行事' }));
    const upsertMock = mock.fn(async () => ({}));

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeSharedCalendars: true },
      {
        fetchCalendarInfo: fetchInfoMock,
        upsertWorkspaceCalendar: upsertMock,
        getWorkspaceCalendarConfig: mock.fn(async () => null),
        getWorkspaceCalendarRows: mock.fn(async () => []),
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_SHARED_CALENDAR_MODAL);
    await handler({
      ack: ackMock,
      body: { team: { id: 'W3' }, user: { id: 'U3' } },
      context: { teamId: 'W3' },
      view: {
        private_metadata: JSON.stringify({ mode: 'edit', calendarId: 'shared@group.calendar.google.com' }),
        state: {
          values: {
            shared_calendar_label_block: { shared_calendar_label_input: { value: '全体行事（新）' } },
            shared_calendar_default_block: { shared_calendar_default_input: { selected_options: [] } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    // 編集時は ID が変わらないため Google へのアクセス確認はしない
    assert.strictEqual(fetchInfoMock.mock.callCount(), 0);
    assert.deepEqual(upsertMock.mock.calls[0].arguments, [
      'W3',
      {
        googleCalendarId: 'shared@group.calendar.google.com',
        label: '全体行事（新）',
        isDefault: false,
        isRegistrationTarget: true,
        isReminderTarget: true,
      },
    ]);
  });

  it('should delete a shared calendar, refresh Home view, and DM the user', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const deleteMock = mock.fn(async () => 1);

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeSharedCalendars: true },
      {
        deleteWorkspaceCalendar: deleteMock,
        getWorkspaceCalendarConfig: mock.fn(async () => null),
        getWorkspaceCalendarRows: mock.fn(async () => [
          { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
        ]),
        env: { GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sa@example.com' },
      },
    );

    const handler = app.handlers.actions.get(ACTION_DELETE_SHARED_CALENDAR);
    await handler({
      ack: ackMock,
      body: {
        team: { id: 'W4' },
        user: { id: 'U4' },
        actions: [{ value: JSON.stringify({ calendarId: 'shared@group.calendar.google.com' }) }],
      },
      context: { teamId: 'W4' },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.deepEqual(deleteMock.mock.calls[0].arguments, ['W4', 'shared@group.calendar.google.com']);
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 1);
    assert(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text.includes('全体行事'));
  });

  it('should log error and DM the user when shared-calendar save fails after ack', async () => {
    const app = createMockApp();
    const saveError = new Error('DB down');
    const upsertMock = mock.fn(async () => {
      throw saveError;
    });

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeSharedCalendars: true },
      {
        fetchCalendarInfo: mock.fn(async () => ({ id: 'shared@group.calendar.google.com', summary: '全体行事' })),
        upsertWorkspaceCalendar: upsertMock,
        getWorkspaceCalendarConfig: mock.fn(async () => null),
        getWorkspaceCalendarRows: mock.fn(async () => []),
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_SHARED_CALENDAR_MODAL);
    await handler({
      ack: mock.fn(async () => {}),
      body: { team: { id: 'W3' }, user: { id: 'U3' } },
      context: { teamId: 'W3' },
      view: {
        private_metadata: JSON.stringify({ mode: 'add', calendarId: '' }),
        state: {
          values: {
            shared_calendar_id_block: { shared_calendar_id_input: { value: 'shared@group.calendar.google.com' } },
            shared_calendar_label_block: { shared_calendar_label_input: { value: '全体行事' } },
            shared_calendar_default_block: { shared_calendar_default_input: { selected_options: [] } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.calls[0].arguments[0], saveError);
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 1);
    assert(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text.includes('保存に失敗しました'));
  });

  it('should render purpose badges, reminder-channel button, and datepicker schedule viewer when both flags are enabled', () => {
    const view = buildAppHomeView({
      appName: 'calendar-reminder-bot',
      userId: 'U123',
      config: { reminderChannelId: 'C555' },
      serviceAccountEmail: 'bot@project.iam.gserviceaccount.com',
      includeReminderOptions: true,
      includeSharedCalendars: true,
      sharedCalendars: [
        {
          googleCalendarId: 'all@group.calendar.google.com',
          label: '全体行事',
          isDefault: true,
          isRegistrationTarget: true,
          isReminderTarget: true,
        },
        {
          googleCalendarId: 'rem@group.calendar.google.com',
          label: '配信専用',
          isDefault: false,
          isRegistrationTarget: false,
          isReminderTarget: true,
        },
        {
          googleCalendarId: 'off@group.calendar.google.com',
          label: '休止中',
          isDefault: false,
          isRegistrationTarget: false,
          isReminderTarget: false,
        },
      ],
      selectedDate: '2026-12-08',
      scheduleEvents: [
        { summary: 'テスト終日', start: { date: '2026-12-08' }, calendarLabel: '全体行事' },
        {
          summary: '職員会議',
          start: { dateTime: '2026-12-08T15:00:00+09:00' },
          end: { dateTime: '2026-12-08T16:00:00+09:00' },
          calendarLabel: '配信専用',
          location: '会議室',
        },
      ],
      hasReminderCalendars: true,
    });

    const serialized = JSON.stringify(view);
    assert(serialized.includes(ACTION_OPEN_REMINDER_CHANNEL));
    assert(serialized.includes(ACTION_SELECT_SCHEDULE_DATE));
    assert(serialized.includes(ACTION_SHIFT_SCHEDULE_DATE_PREV));
    assert(serialized.includes(ACTION_SHIFT_SCHEDULE_DATE_TODAY));
    assert(serialized.includes(ACTION_SHIFT_SCHEDULE_DATE_NEXT));
    assert(serialized.includes('[追加対象] [リマインド対象]'));
    assert(serialized.includes('_対象外_'));
    assert(serialized.includes('【終日】 テスト終日'));
    assert(serialized.includes('15:00〜16:00 職員会議 （場所: 会議室）'));
    assert(!serialized.includes('テスト終日 [全体行事]'));
    assert(!serialized.includes('職員会議 [配信専用]'));
  });

  it('should build reminder-channel-only modal and save channel on submit', async () => {
    const modal = buildReminderChannelModal({ config: { reminderChannelId: 'C111' } });
    assert.strictEqual(modal.callback_id, VIEW_REMINDER_CHANNEL_MODAL);
    assert.strictEqual(modal.blocks.length, 1);
    assert.strictEqual(modal.blocks[0].element.initial_conversation, 'C111');

    const app = createMockApp();
    const saveConfigMock = mock.fn(async () => ({}));
    registerSetupUiListeners(
      app,
      { appName: 'calendar-reminder-bot', includeReminderOptions: true, includeSharedCalendars: true },
      {
        getWorkspaceCalendarConfig: mock.fn(async () => ({ reminderChannelId: 'C222' })),
        upsertWorkspaceCalendarConfig: saveConfigMock,
        getWorkspaceCalendarRows: mock.fn(async () => []),
        getReminderCalendars: mock.fn(async () => []),
        env: {},
      },
    );

    const openHandler = app.handlers.actions.get(ACTION_OPEN_REMINDER_CHANNEL);
    await openHandler({
      ack: mock.fn(async () => {}),
      body: { trigger_id: 'TRIG_CH', team: { id: 'W10' } },
      context: { teamId: 'W10' },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert.strictEqual(fakeClient.views.open.mock.calls[0].arguments[0].view.callback_id, VIEW_REMINDER_CHANNEL_MODAL);

    const submitHandler = app.handlers.views.get(VIEW_REMINDER_CHANNEL_MODAL);
    await submitHandler({
      ack: mock.fn(async () => {}),
      body: { team: { id: 'W10' }, user: { id: 'U10' } },
      context: { teamId: 'W10' },
      view: {
        state: {
          values: {
            reminder_channel_block: { reminder_channel_select: { selected_conversation: 'C222' } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert.deepEqual(saveConfigMock.mock.calls[0].arguments, [
      'W10',
      { reminderChannelId: 'C222', updatedByUserId: 'U10' },
    ]);
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
  });

  it('should save individual purpose checkboxes from shared-calendar modal', async () => {
    const editModal = buildSharedCalendarModal({
      mode: 'edit',
      calendar: {
        googleCalendarId: 'rem@group.calendar.google.com',
        label: '配信専用',
        isDefault: false,
        isRegistrationTarget: false,
        isReminderTarget: true,
      },
    });
    const purposeBlock = editModal.blocks.find((b) => b.block_id === 'shared_calendar_purpose_block');
    assert.strictEqual(purposeBlock.element.initial_options.length, 1);
    assert.strictEqual(purposeBlock.element.initial_options[0].value, 'is_reminder_target');

    const app = createMockApp();
    const upsertMock = mock.fn(async () => ({}));
    registerSetupUiListeners(
      app,
      { appName: 'calendar-reminder-bot', includeReminderOptions: true, includeSharedCalendars: true },
      {
        upsertWorkspaceCalendar: upsertMock,
        getWorkspaceCalendarConfig: mock.fn(async () => null),
        getWorkspaceCalendarRows: mock.fn(async () => []),
        getReminderCalendars: mock.fn(async () => []),
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_SHARED_CALENDAR_MODAL);
    await handler({
      ack: mock.fn(async () => {}),
      body: { team: { id: 'W20' }, user: { id: 'U20' } },
      context: { teamId: 'W20' },
      view: {
        private_metadata: JSON.stringify({ mode: 'edit', calendarId: 'rem@group.calendar.google.com' }),
        state: {
          values: {
            shared_calendar_label_block: { shared_calendar_label_input: { value: '配信専用' } },
            shared_calendar_default_block: { shared_calendar_default_input: { selected_options: [] } },
            shared_calendar_purpose_block: {
              shared_calendar_purpose_input: { selected_options: [{ value: 'is_reminder_target' }] },
            },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.deepEqual(upsertMock.mock.calls[0].arguments, [
      'W20',
      {
        googleCalendarId: 'rem@group.calendar.google.com',
        label: '配信専用',
        isDefault: false,
        isRegistrationTarget: false,
        isReminderTarget: true,
      },
    ]);
  });

  it('should update App Home schedule when datepicker or prev/today/next buttons are pressed', async () => {
    const app = createMockApp();
    const fetchEventsMock = mock.fn(async (_cals, dateStr) => ({
      events: [{ summary: `${dateStr}の予定`, start: { date: dateStr }, calendarLabel: '全体行事' }],
      errors: [],
    }));

    registerSetupUiListeners(
      app,
      { appName: 'calendar-reminder-bot', includeReminderOptions: true, includeSharedCalendars: true },
      {
        getWorkspaceCalendarConfig: mock.fn(async () => ({ reminderChannelId: 'C1' })),
        getWorkspaceCalendarRows: mock.fn(async () => [
          {
            googleCalendarId: 'all@group.calendar.google.com',
            label: '全体行事',
            isDefault: true,
            isRegistrationTarget: true,
            isReminderTarget: true,
          },
        ]),
        getReminderCalendars: mock.fn(async () => [
          { googleCalendarId: 'all@group.calendar.google.com', label: '全体行事' },
        ]),
        getEventsForDateByCalendarIds: fetchEventsMock,
        targetDate: '2026-12-08',
        env: {},
      },
    );

    // Datepicker で別日を選択
    const selectHandler = app.handlers.actions.get(ACTION_SELECT_SCHEDULE_DATE);
    await selectHandler({
      ack: mock.fn(async () => {}),
      body: { team: { id: 'W30' }, user: { id: 'U30' }, actions: [{ selected_date: '2026-12-10' }] },
      context: { teamId: 'W30' },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert(JSON.stringify(fakeClient.views.publish.mock.calls[0].arguments[0].view).includes('2026-12-10の予定'));

    // 「翌日 ▶」ボタンで 2026-12-11 を表示
    const nextHandler = app.handlers.actions.get(ACTION_SHIFT_SCHEDULE_DATE_NEXT);
    await nextHandler({
      ack: mock.fn(async () => {}),
      body: {
        team: { id: 'W30' },
        user: { id: 'U30' },
        actions: [{ value: JSON.stringify({ targetDate: '2026-12-11' }) }],
      },
      context: { teamId: 'W30' },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert(JSON.stringify(fakeClient.views.publish.mock.calls[1].arguments[0].view).includes('2026-12-11の予定'));

    // 「今日」ボタンで targetDate（2026-12-08）に戻る
    const todayHandler = app.handlers.actions.get(ACTION_SHIFT_SCHEDULE_DATE_TODAY);
    await todayHandler({
      ack: mock.fn(async () => {}),
      body: {
        team: { id: 'W30' },
        user: { id: 'U30' },
        actions: [{ value: JSON.stringify({ mode: 'today' }) }],
      },
      context: { teamId: 'W30' },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert(JSON.stringify(fakeClient.views.publish.mock.calls[2].arguments[0].view).includes('2026-12-08の予定'));
  });
});
