import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import {
  ACTION_CHECK_TODAY,
  ACTION_OPEN_MY_CALENDAR,
  ACTION_OPEN_SETTINGS,
  ACTION_REMOVE_MY_CALENDAR,
  buildAppHomeView,
  buildMyCalendarModal,
  buildSettingsModal,
  registerSetupUiListeners,
  sendWelcomeSetupDm,
  VIEW_MY_CALENDAR_MODAL,
  VIEW_SETTINGS_MODAL,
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
      { upsertWorkspaceCalendarConfig: saveConfigMock, getWorkspaceCalendarConfig: getConfigMock, env: {} },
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

  it('should build App Home view with a my-calendar section when includeMyCalendar is true', () => {
    const view = buildAppHomeView({
      appName: 'message-calendar-bot',
      userId: 'U123',
      config: { googleCalendarId: 'shared@group.calendar.google.com' },
      serviceAccountEmail: 'bot@project.iam.gserviceaccount.com',
      includeMyCalendar: true,
      myCalendar: { googleCalendarId: 'mine@group.calendar.google.com', label: 'マイカレンダー' },
    });

    const serialized = JSON.stringify(view);
    assert(serialized.includes('あなたのカレンダー'));
    assert(serialized.includes('mine@group.calendar.google.com'));
    assert(serialized.includes('マイカレンダー'));
    assert(serialized.includes(ACTION_OPEN_MY_CALENDAR));
    assert(serialized.includes(ACTION_REMOVE_MY_CALENDAR));
  });

  it('should show only the register button when no my-calendar is set', () => {
    const view = buildAppHomeView({
      appName: 'message-calendar-bot',
      userId: 'U123',
      config: { googleCalendarId: 'shared@group.calendar.google.com' },
      includeMyCalendar: true,
      myCalendar: null,
    });

    const serialized = JSON.stringify(view);
    assert(serialized.includes('未設定'));
    assert(serialized.includes(ACTION_OPEN_MY_CALENDAR));
    assert(!serialized.includes(ACTION_REMOVE_MY_CALENDAR));
  });

  it('should hide the my-calendar section when includeMyCalendar is false', () => {
    const view = buildAppHomeView({
      appName: 'calendar-reminder-bot',
      userId: 'U123',
      config: { googleCalendarId: 'shared@group.calendar.google.com' },
      includeMyCalendar: false,
      myCalendar: { googleCalendarId: 'mine@group.calendar.google.com', label: 'マイカレンダー' },
    });

    const serialized = JSON.stringify(view);
    assert(!serialized.includes('あなたのカレンダー'));
    assert(!serialized.includes(ACTION_OPEN_MY_CALENDAR));
  });

  it('should build my-calendar modal with current values as initial values', () => {
    const modal = buildMyCalendarModal({
      myCalendar: { googleCalendarId: 'mine@group.calendar.google.com', label: 'マイカレンダー' },
    });

    assert.strictEqual(modal.callback_id, VIEW_MY_CALENDAR_MODAL);
    assert.strictEqual(modal.blocks.length, 2);
    assert.strictEqual(modal.blocks[0].element.initial_value, 'mine@group.calendar.google.com');
    assert.strictEqual(modal.blocks[1].element.initial_value, 'マイカレンダー');
  });

  it('should publish Home view with the user personal calendar on app_home_opened', async () => {
    const app = createMockApp();
    const getConfigMock = mock.fn(async () => ({ googleCalendarId: 'shared@group.calendar.google.com' }));
    const getUserCalendarMock = mock.fn(async () => ({
      googleCalendarId: 'mine@group.calendar.google.com',
      label: 'マイカレンダー',
      isDefault: true,
    }));

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeMyCalendar: true },
      {
        getWorkspaceCalendarConfig: getConfigMock,
        getUserCalendar: getUserCalendarMock,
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

    assert.deepEqual(getUserCalendarMock.mock.calls[0].arguments, ['W1', 'U1']);
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
    const published = fakeClient.views.publish.mock.calls[0].arguments[0].view;
    assert(JSON.stringify(published).includes('mine@group.calendar.google.com'));
  });

  it('should ack and open my-calendar modal on ACTION_OPEN_MY_CALENDAR', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const getUserCalendarMock = mock.fn(async () => ({
      googleCalendarId: 'mine@group.calendar.google.com',
      label: 'マイカレンダー',
      isDefault: true,
    }));

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeMyCalendar: true },
      { getUserCalendar: getUserCalendarMock },
    );

    const handler = app.handlers.actions.get(ACTION_OPEN_MY_CALENDAR);
    await handler({
      ack: ackMock,
      body: { trigger_id: 'TRIG_MY', team: { id: 'W2' }, user: { id: 'U2' } },
      context: { teamId: 'W2' },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.strictEqual(fakeClient.views.open.mock.callCount(), 1);
    const opened = fakeClient.views.open.mock.calls[0].arguments[0].view;
    assert.strictEqual(opened.callback_id, VIEW_MY_CALENDAR_MODAL);
    assert(JSON.stringify(opened).includes('mine@group.calendar.google.com'));
  });

  it('should validate access, save my-calendar, and refresh Home view on modal submit', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const fetchInfoMock = mock.fn(async () => ({
      id: 'mine@group.calendar.google.com',
      summary: 'マイカレンダー',
      timeZone: 'Asia/Tokyo',
    }));
    const findByCalendarIdMock = mock.fn(async () => null);
    const upsertMock = mock.fn(async () => ({}));
    const getConfigMock = mock.fn(async () => ({ googleCalendarId: 'shared@group.calendar.google.com' }));

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeMyCalendar: true },
      {
        fetchCalendarInfo: fetchInfoMock,
        findUserCalendarByCalendarId: findByCalendarIdMock,
        upsertUserCalendar: upsertMock,
        getWorkspaceCalendarConfig: getConfigMock,
        getUserCalendar: mock.fn(async () => null),
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_MY_CALENDAR_MODAL);
    await handler({
      ack: ackMock,
      body: { team: { id: 'W3' }, user: { id: 'U3' } },
      context: { teamId: 'W3' },
      view: {
        state: {
          values: {
            my_calendar_id_block: { my_calendar_id_input: { value: 'mine@group.calendar.google.com' } },
            my_calendar_label_block: { my_calendar_label_input: { value: 'マイカレンダー' } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(fetchInfoMock.mock.callCount(), 1);
    assert.strictEqual(fetchInfoMock.mock.calls[0].arguments[0], 'mine@group.calendar.google.com');
    assert.strictEqual(upsertMock.mock.callCount(), 1);
    assert.deepEqual(upsertMock.mock.calls[0].arguments, [
      'W3',
      'U3',
      { googleCalendarId: 'mine@group.calendar.google.com', label: 'マイカレンダー' },
    ]);
    // エラー無しの通常 ack（response_action なし）
    assert.deepEqual(ackMock.mock.calls[0].arguments, []);
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should show a modal error and not save when the calendar is not accessible', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const fetchInfoMock = mock.fn(async () => {
      throw new Error('Google カレンダーへアクセスできません。');
    });
    const upsertMock = mock.fn(async () => ({}));

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeMyCalendar: true },
      {
        fetchCalendarInfo: fetchInfoMock,
        findUserCalendarByCalendarId: mock.fn(async () => null),
        upsertUserCalendar: upsertMock,
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_MY_CALENDAR_MODAL);
    await handler({
      ack: ackMock,
      body: { team: { id: 'W3' }, user: { id: 'U3' } },
      context: { teamId: 'W3' },
      view: {
        state: {
          values: {
            my_calendar_id_block: { my_calendar_id_input: { value: 'nope@group.calendar.google.com' } },
            my_calendar_label_block: { my_calendar_label_input: { value: '' } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.deepEqual(ackMock.mock.calls[0].arguments[0], {
      response_action: 'errors',
      errors: { my_calendar_id_block: 'Google カレンダーへアクセスできません。' },
    });
    assert.strictEqual(upsertMock.mock.callCount(), 0);
  });

  it('should reject a calendar already registered by another user', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const upsertMock = mock.fn(async () => ({}));

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeMyCalendar: true },
      {
        fetchCalendarInfo: mock.fn(async () => ({ id: 'taken@group.calendar.google.com' })),
        findUserCalendarByCalendarId: mock.fn(async () => ({ userId: 'U_OTHER' })),
        upsertUserCalendar: upsertMock,
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_MY_CALENDAR_MODAL);
    await handler({
      ack: ackMock,
      body: { team: { id: 'W3' }, user: { id: 'U3' } },
      context: { teamId: 'W3' },
      view: {
        state: {
          values: {
            my_calendar_id_block: { my_calendar_id_input: { value: 'taken@group.calendar.google.com' } },
            my_calendar_label_block: { my_calendar_label_input: { value: '' } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.strictEqual(ackMock.mock.calls[0].arguments[0].response_action, 'errors');
    assert(ackMock.mock.calls[0].arguments[0].errors.my_calendar_id_block.includes('他のユーザーが登録済み'));
    assert.strictEqual(upsertMock.mock.callCount(), 0);
  });

  it('should log error when my-calendar save fails after ack', async () => {
    const app = createMockApp();
    const saveError = new Error('DB down');
    const upsertMock = mock.fn(async () => {
      throw saveError;
    });

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeMyCalendar: true },
      {
        fetchCalendarInfo: mock.fn(async () => ({ id: 'mine@group.calendar.google.com' })),
        findUserCalendarByCalendarId: mock.fn(async () => null),
        upsertUserCalendar: upsertMock,
        getWorkspaceCalendarConfig: mock.fn(async () => null),
        getUserCalendar: mock.fn(async () => null),
        env: {},
      },
    );

    const handler = app.handlers.views.get(VIEW_MY_CALENDAR_MODAL);
    await handler({
      ack: mock.fn(async () => {}),
      body: { team: { id: 'W3' }, user: { id: 'U3' } },
      context: { teamId: 'W3' },
      view: {
        state: {
          values: {
            my_calendar_id_block: { my_calendar_id_input: { value: 'mine@group.calendar.google.com' } },
            my_calendar_label_block: { my_calendar_label_input: { value: '' } },
          },
        },
      },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.calls[0].arguments[0], saveError);
    // 保存失敗はモーダルが閉じた後なので、ユーザーへ DM で知らせること
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 1);
    assert(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text.includes('保存に失敗しました'));
    assert(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text.includes('DB down'));
  });

  it('should remove my-calendar, refresh Home view, and DM the user on ACTION_REMOVE_MY_CALENDAR', async () => {
    const app = createMockApp();
    const ackMock = mock.fn(async () => {});
    const deleteMock = mock.fn(async () => 1);

    registerSetupUiListeners(
      app,
      { appName: 'message-calendar-bot', includeReminderOptions: false, includeMyCalendar: true },
      {
        deleteUserCalendar: deleteMock,
        getWorkspaceCalendarConfig: mock.fn(async () => ({ googleCalendarId: 'shared@group.calendar.google.com' })),
        getUserCalendar: mock.fn(async () => null),
        env: { GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sa@example.com' },
      },
    );

    const handler = app.handlers.actions.get(ACTION_REMOVE_MY_CALENDAR);
    await handler({
      ack: ackMock,
      body: { team: { id: 'W4' }, user: { id: 'U4' } },
      context: { teamId: 'W4' },
      client: fakeClient,
      logger: fakeLogger,
    });

    assert.strictEqual(ackMock.mock.callCount(), 1);
    assert.deepEqual(deleteMock.mock.calls[0].arguments, ['W4', 'U4']);
    assert.strictEqual(fakeClient.views.publish.mock.callCount(), 1);
    assert.strictEqual(fakeClient.chat.postMessage.mock.callCount(), 1);
    assert(fakeClient.chat.postMessage.mock.calls[0].arguments[0].text.includes('登録を解除しました'));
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
});
