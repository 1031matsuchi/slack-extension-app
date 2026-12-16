import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import {
  ACTION_DELETE_SHARED_CALENDAR,
  ACTION_OPEN_CALENDAR_MANAGER,
  ACTION_OPEN_REMINDER_CHANNEL,
  ACTION_OPEN_SETTINGS,
  ACTION_OPEN_SHARED_CALENDAR,
  ACTION_SELECT_SCHEDULE_DATE,
  buildAppHomeView,
  buildCalendarManagerModal,
  buildReminderChannelModal,
  buildServiceAccountEmailResponse,
  buildSettingsModal,
  buildSharedCalendarModal,
  buildWelcomeSetupDmPayload,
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
    commands: new Map(),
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
    command(name, fn) {
      handlers.commands.set(name, fn);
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
    // ホームタブをシンプルに保つため、事前準備手順やサービスアカウントのメールアドレスは表示しない
    assert(!serialized.includes('事前準備'));
    assert(!serialized.includes('bot@project.iam.gserviceaccount.com'));
    assert(serialized.includes(ACTION_OPEN_SETTINGS));
    assert(serialized.includes(ACTION_SELECT_SCHEDULE_DATE));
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
    assert.strictEqual(opened.title.text, 'カレンダーを追加');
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
      serviceAccountEmail: 'sa@project.iam.gserviceaccount.com',
      fetchFn: fetchMock,
    });

    assert.strictEqual(fetchMock.mock.callCount(), 1);
    const body = JSON.parse(fetchMock.mock.calls[0].arguments[1].body);
    assert.strictEqual(body.channel, 'U_INSTALLER');
    const serializedBlocks = JSON.stringify(body.blocks);
    assert(serializedBlocks.includes(ACTION_OPEN_SETTINGS));
    assert(serializedBlocks.includes('sa@project.iam.gserviceaccount.com'));
    assert(serializedBlocks.includes('/mc-email'));

    // 例外が起きても外へ投げないことを確認
    const failingFetch = mock.fn(async () => {
      throw new Error('Network error');
    });
    await assert.doesNotReject(() =>
      sendWelcomeSetupDm({
        installation: { bot: { token: 'xoxb-new' }, user: { id: 'U_INSTALLER' } },
        appName: 'message-calendar-bot',
        serviceAccountEmail: 'sa@project.iam.gserviceaccount.com',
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
    const sharedSection = view.blocks.find(
      (block) => block.type === 'section' && block.text?.text?.includes('*予定追加用カレンダー*'),
    );
    assert(sharedSection);
    // カレンダー一覧のテキストにはアドレスを表示せず表示名のみ表示する
    assert(!sharedSection.text.text.includes('shared@group.calendar.google.com'));
    assert(sharedSection.text.text.includes('全体行事'));
    assert(sharedSection.text.text.includes('★既定'));
    // ホームタブには「カレンダー設定の編集」ボタンのみを配置し、個別編集・削除ボタンはモーダル側へ集約する
    assert(serialized.includes(ACTION_OPEN_CALENDAR_MANAGER));
    assert(!serialized.includes(ACTION_OPEN_SHARED_CALENDAR));
    assert(!serialized.includes(ACTION_DELETE_SHARED_CALENDAR));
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
    // 予定追加用カレンダー欄は表示される
    assert(serialized.includes('予定追加用カレンダー'));
    assert(serialized.includes('全体行事'));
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
    assert(serialized.includes(ACTION_OPEN_CALENDAR_MANAGER));
    assert(!serialized.includes(ACTION_OPEN_SHARED_CALENDAR));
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
    assert(!serialized.includes('予定追加用カレンダー'));
    assert(!serialized.includes('リマインド対象カレンダー'));
    assert(!serialized.includes(ACTION_OPEN_CALENDAR_MANAGER));
    assert(!serialized.includes(ACTION_OPEN_SHARED_CALENDAR));
  });

  it('should build shared-calendar modal for add and edit modes', () => {
    const addModal = buildSharedCalendarModal({ mode: 'add' });
    assert.strictEqual(addModal.callback_id, VIEW_SHARED_CALENDAR_MODAL);
    assert.strictEqual(addModal.title.text, 'カレンダーを追加');
    assert(addModal.private_metadata.includes('"mode":"add"'));
    // 追加時はカレンダーIDの入力欄があり、削除ボタンは出ない
    assert(addModal.blocks.some((block) => block.block_id === 'shared_calendar_id_block'));
    assert(!JSON.stringify(addModal).includes(ACTION_DELETE_SHARED_CALENDAR));

    const editModal = buildSharedCalendarModal({
      mode: 'edit',
      calendar: { googleCalendarId: 'shared@group.calendar.google.com', label: '全体行事', isDefault: true },
    });
    assert.strictEqual(editModal.title.text, 'カレンダーを編集');
    assert(editModal.private_metadata.includes('"mode":"edit"'));
    // 編集時はカレンダーIDが入力欄ではなく表示のみになり、削除ボタンが配置される
    assert(!editModal.blocks.some((block) => block.block_id === 'shared_calendar_id_block'));
    assert(JSON.stringify(editModal).includes('shared@group.calendar.google.com'));
    assert(JSON.stringify(editModal).includes(ACTION_DELETE_SHARED_CALENDAR));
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

    assert.deepEqual(getRowsMock.mock.calls[0].arguments, ['W1', undefined, { appName: 'message-calendar-bot' }]);
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
    const published = fakeClient.views.publish.mock.calls[0].arguments[0].view;
    assert(JSON.stringify(published).includes('全体行事'));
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
    assert.strictEqual(fakeClient.views.open.mock.calls[0].arguments[0].view.title.text, 'カレンダーを追加');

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
    assert.strictEqual(fakeClient.views.open.mock.calls[1].arguments[0].view.title.text, 'カレンダーを編集');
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
    // 表示名が空の場合は Google カレンダーの名前が使われ、appName 付きで保存される
    assert.deepEqual(upsertMock.mock.calls[0].arguments, [
      'W3',
      {
        appName: 'message-calendar-bot',
        googleCalendarId: 'shared@group.calendar.google.com',
        label: '全体行事カレンダー',
        isDefault: true,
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
        appName: 'message-calendar-bot',
        googleCalendarId: 'shared@group.calendar.google.com',
        label: '全体行事（新）',
        isDefault: false,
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

    fakeClient.views.update = mock.fn(async () => ({ ok: true }));
    const handler = app.handlers.actions.get(ACTION_DELETE_SHARED_CALENDAR);
    await handler({
      ack: ackMock,
      body: {
        team: { id: 'W4' },
        user: { id: 'U4' },
        view: { id: 'V_EDIT_1', type: 'modal' },
        actions: [{ value: JSON.stringify({ calendarId: 'shared@group.calendar.google.com' }) }],
      },
      context: { teamId: 'W4' },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.deepEqual(deleteMock.mock.calls[0].arguments, [
      'W4',
      'shared@group.calendar.google.com',
      undefined,
      { appName: 'message-calendar-bot' },
    ]);
    assert.strictEqual(fakeClient.views.update.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.update.mock.calls[0].arguments[0].view_id, 'V_EDIT_1');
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

  it('should render reminder calendar section, reminder-channel button, and datepicker schedule viewer for calendar-reminder-bot', () => {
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
          isDefault: false,
        },
        {
          googleCalendarId: 'rem@group.calendar.google.com',
          label: '配信専用',
          isDefault: false,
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
    const headers = view.blocks.filter((block) => block.type === 'header').map((block) => block.text.text);
    assert.deepEqual(headers, ['予定の確認（2026-12-08）', '設定']);
    assert.strictEqual(view.blocks.filter((block) => block.type === 'divider').length, 1);
    assert(serialized.includes(ACTION_OPEN_REMINDER_CHANNEL));
    assert(serialized.includes(ACTION_SELECT_SCHEDULE_DATE));
    assert(serialized.includes('*リマインド対象カレンダー*'));
    assert(!serialized.includes('[追加対象]'));
    assert(!serialized.includes('[リマインド対象]'));
    assert(!serialized.includes('★既定'));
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

  it('should omit default checkbox and save with calendar-reminder-bot appName', async () => {
    const editModal = buildSharedCalendarModal({
      mode: 'edit',
      includeDefaultOption: false,
      calendar: {
        googleCalendarId: 'rem@group.calendar.google.com',
        label: '配信専用',
        isDefault: false,
      },
    });
    assert(!editModal.blocks.some((b) => b.block_id === 'shared_calendar_default_block'));
    assert(!editModal.blocks.some((b) => b.block_id === 'shared_calendar_purpose_block'));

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
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.deepEqual(upsertMock.mock.calls[0].arguments, [
      'W20',
      {
        appName: 'calendar-reminder-bot',
        googleCalendarId: 'rem@group.calendar.google.com',
        label: '配信専用',
        isDefault: false,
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
            isDefault: false,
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
  });

  it('should build calendar manager modal for populated and empty lists and handle 2-level modal flow', async () => {
    const emptyModal = buildCalendarManagerModal({ calendars: [], includeDefaultOption: false });
    assert.strictEqual(emptyModal.title.text, 'カレンダー設定');
    assert(JSON.stringify(emptyModal).includes('まだ登録されていません'));
    assert(JSON.stringify(emptyModal).includes(ACTION_OPEN_SHARED_CALENDAR));

    const populatedModal = buildCalendarManagerModal({
      calendars: [{ googleCalendarId: 'cal-1@group.calendar.google.com', label: '全体行事', isDefault: true }],
      includeDefaultOption: true,
    });
    assert(JSON.stringify(populatedModal).includes('全体行事 ★既定'));
    assert.strictEqual(populatedModal.blocks[0].accessory.action_id, ACTION_OPEN_SHARED_CALENDAR);

    const reminderModal = buildCalendarManagerModal({
      calendars: [{ googleCalendarId: 'cal-1@group.calendar.google.com', label: '全体行事', isDefault: true }],
      includeDefaultOption: false,
    });
    assert(!JSON.stringify(reminderModal).includes('★既定'));

    const app = createMockApp();
    fakeClient.views.push = mock.fn(async () => ({ ok: true }));
    fakeClient.views.update = mock.fn(async () => ({ ok: true }));
    const getRowsMock = mock.fn(async () => [
      { googleCalendarId: 'cal-1@group.calendar.google.com', label: '全体行事', isDefault: false },
    ]);
    const upsertMock = mock.fn(async () => ({}));

    registerSetupUiListeners(
      app,
      { appName: 'calendar-reminder-bot', includeReminderOptions: true, includeSharedCalendars: true },
      {
        getWorkspaceCalendarConfig: mock.fn(async () => null),
        getWorkspaceCalendarRows: getRowsMock,
        getReminderCalendars: mock.fn(async () => []),
        upsertWorkspaceCalendar: upsertMock,
        env: {},
      },
    );

    // 1. ホームタブ「カレンダー設定の編集」→ views.open で 1 階層目一覧モーダルを開く
    const openManagerHandler = app.handlers.actions.get(ACTION_OPEN_CALENDAR_MANAGER);
    await openManagerHandler({
      ack: mock.fn(async () => {}),
      body: { trigger_id: 'TRIG_MGR', team: { id: 'W40' } },
      context: { teamId: 'W40' },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert.strictEqual(fakeClient.views.open.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.open.mock.calls[0].arguments[0].view.title.text, 'カレンダー設定');

    // 2. 1 階層目モーダル内の「編集」→ views.push で 2 階層目編集モーダルを重ねる
    const openEditHandler = app.handlers.actions.get(ACTION_OPEN_SHARED_CALENDAR);
    await openEditHandler({
      ack: mock.fn(async () => {}),
      body: {
        trigger_id: 'TRIG_EDIT',
        team: { id: 'W40' },
        view: { id: 'V_MGR_1', type: 'modal' },
        actions: [{ value: JSON.stringify({ mode: 'edit', calendarId: 'cal-1@group.calendar.google.com' }) }],
      },
      context: { teamId: 'W40' },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert.strictEqual(fakeClient.views.push.mock.callCount(), 1);
    const pushedView = fakeClient.views.push.mock.calls[0].arguments[0].view;
    assert.strictEqual(pushedView.title.text, 'カレンダーを編集');
    assert(pushedView.private_metadata.includes('"parentViewId":"V_MGR_1"'));

    // 2-b. App Home（type: 'home'）の古いキャッシュ等から押された場合は views.push ではなく views.open を使う
    await openEditHandler({
      ack: mock.fn(async () => {}),
      body: {
        trigger_id: 'TRIG_HOME_OLD',
        team: { id: 'W40' },
        view: { id: 'V_HOME_1', type: 'home' },
        actions: [{ value: JSON.stringify({ mode: 'add' }) }],
      },
      context: { teamId: 'W40' },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert.strictEqual(fakeClient.views.push.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.open.mock.callCount(), 2);
    assert(fakeClient.views.open.mock.calls[1].arguments[0].view.private_metadata.includes('"parentViewId":null'));

    // 3. 2 階層目で保存すると 1 階層目一覧モーダル（V_MGR_1）とホームタブの両方が最新化される
    const submitHandler = app.handlers.views.get(VIEW_SHARED_CALENDAR_MODAL);
    await submitHandler({
      ack: mock.fn(async () => {}),
      body: { team: { id: 'W40' }, user: { id: 'U40' } },
      context: { teamId: 'W40' },
      view: {
        private_metadata: pushedView.private_metadata,
        state: {
          values: {
            shared_calendar_label_block: { shared_calendar_label_input: { value: '全体行事（更新）' } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert.strictEqual(fakeClient.views.update.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.update.mock.calls[0].arguments[0].view_id, 'V_MGR_1');
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);

    // 4. 編集時に表示名を空欄のまま保存した場合は calendarId へフォールバックする
    await submitHandler({
      ack: mock.fn(async () => {}),
      body: { team: { id: 'W40' }, user: { id: 'U40' } },
      context: { teamId: 'W40' },
      view: {
        private_metadata: pushedView.private_metadata,
        state: {
          values: {
            shared_calendar_label_block: { shared_calendar_label_input: { value: '   ' } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });
    assert.strictEqual(upsertMock.mock.calls[1].arguments[1].label, 'cal-1@group.calendar.google.com');
  });

  it('should build tailored welcome setup DM payloads for each bot and fallback', () => {
    const mcDm = buildWelcomeSetupDmPayload({
      appName: 'message-calendar-bot',
      serviceAccountEmail: 'bot@project.iam.gserviceaccount.com',
    });
    const mcText = JSON.stringify(mcDm);
    assert(mcText.includes('bot@project.iam.gserviceaccount.com'));
    assert(mcText.includes('設定と共有'));
    assert(mcText.includes('カレンダーの統合'));
    assert(mcText.includes('📅'));
    assert(mcText.includes('/mc-email'));
    assert(mcText.includes(ACTION_OPEN_SETTINGS));
    assert(!mcText.includes(ACTION_OPEN_REMINDER_CHANNEL));

    const crDm = buildWelcomeSetupDmPayload({
      appName: 'calendar-reminder-bot',
      serviceAccountEmail: 'bot@project.iam.gserviceaccount.com',
    });
    const crText = JSON.stringify(crDm);
    assert(crText.includes('bot@project.iam.gserviceaccount.com'));
    assert(crText.includes('通知先チャンネル'));
    assert(crText.includes('/cr-email'));
    assert(crText.includes(ACTION_OPEN_SETTINGS));
    assert(crText.includes(ACTION_OPEN_REMINDER_CHANNEL));

    const otherDm = buildWelcomeSetupDmPayload({
      appName: 'other-bot',
      serviceAccountEmail: 'YOUR_SERVICE_ACCOUNT_EMAIL',
    });
    const otherText = JSON.stringify(otherDm);
    assert(otherText.includes('GOOGLE_SERVICE_ACCOUNT_EMAIL が未設定です'));
    assert(otherText.includes(ACTION_OPEN_SETTINGS));
  });

  it('should respond ephemerally with service account email on slash command and isolate errors', async () => {
    // 1. message-calendar-bot の /mc-email 正常系
    const mcApp = createMockApp();
    const mcAck = mock.fn(async () => {});
    registerSetupUiListeners(
      mcApp,
      {
        appName: 'message-calendar-bot',
        includeReminderOptions: false,
        includeSharedCalendars: true,
        serviceAccountCommand: '/mc-email',
      },
      { env: { GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sa@project.iam.gserviceaccount.com' } },
    );

    const mcHandler = mcApp.handlers.commands.get('/mc-email');
    assert.ok(mcHandler);
    await mcHandler({ ack: mcAck, logger: fakeLogger });

    assert.strictEqual(mcAck.mock.callCount(), 1);
    const mcResponse = mcAck.mock.calls[0].arguments[0];
    assert.strictEqual(mcResponse.response_type, 'ephemeral');
    assert(mcResponse.text.includes('sa@project.iam.gserviceaccount.com'));
    assert(JSON.stringify(mcResponse.blocks).includes('sa@project.iam.gserviceaccount.com'));
    assert(JSON.stringify(mcResponse.blocks).includes('予定の変更'));

    // 2. calendar-reminder-bot の /cr-email（環境変数未設定時）
    const crApp = createMockApp();
    const crAck = mock.fn(async () => {});
    registerSetupUiListeners(
      crApp,
      {
        appName: 'calendar-reminder-bot',
        includeReminderOptions: true,
        includeSharedCalendars: true,
        serviceAccountCommand: '/cr-email',
      },
      { env: { GOOGLE_SERVICE_ACCOUNT_EMAIL: 'YOUR_SERVICE_ACCOUNT_EMAIL' } },
    );

    const crHandler = crApp.handlers.commands.get('/cr-email');
    assert.ok(crHandler);
    await crHandler({ ack: crAck, logger: fakeLogger });

    assert.strictEqual(crAck.mock.callCount(), 1);
    const crResponse = crAck.mock.calls[0].arguments[0];
    assert.strictEqual(crResponse.response_type, 'ephemeral');
    assert(crResponse.text.includes('未設定'));

    // 3. buildServiceAccountEmailResponse の calendar-reminder-bot 向け権限案内確認
    const crValidRes = buildServiceAccountEmailResponse({
      appName: 'calendar-reminder-bot',
      serviceAccountEmail: 'sa@project.iam.gserviceaccount.com',
    });
    assert(JSON.stringify(crValidRes.blocks).includes('予定の表示（すべての予定の詳細）'));

    // 4. 異常系: ack が例外をスローしてもクラッシュせず logger.error が呼ばれる
    const ackError = new Error('ack failed');
    const failingAck = mock.fn(async () => {
      throw ackError;
    });
    await mcHandler({ ack: failingAck, logger: fakeLogger });
    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.calls[0].arguments[0], ackError);
  });
});
