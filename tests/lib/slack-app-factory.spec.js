import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { createMultiModeSlackApp } from '../../lib/slack-app-factory.js';

describe('slack-app-factory', () => {
  it('should return null when neither OAuth nor Socket Mode credentials are configured', () => {
    const app = createMultiModeSlackApp(
      {
        appName: 'message-calendar-bot',
        scopes: ['chat:write'],
        registerListeners: mock.fn(),
      },
      {},
    );
    assert.strictEqual(app, null);
  });

  it('should initialize app in oauth mode when CLIENT_ID/CLIENT_SECRET/SIGNING_SECRET are set', () => {
    const registerMock = mock.fn();
    const fakeStore = {
      storeInstallation: mock.fn(),
      fetchInstallation: mock.fn(),
      deleteInstallation: mock.fn(),
    };

    const app = createMultiModeSlackApp(
      {
        appName: 'message-calendar-bot',
        scopes: ['chat:write', 'commands'],
        registerListeners: registerMock,
      },
      {
        NODE_ENV: 'test',
        MESSAGE_CALENDAR_BOT_CLIENT_ID: '123.456',
        MESSAGE_CALENDAR_BOT_CLIENT_SECRET: 'secret-value',
        MESSAGE_CALENDAR_BOT_SIGNING_SECRET: 'signing-secret',
        MESSAGE_CALENDAR_BOT_STATE_SECRET: 'state-secret',
      },
      { installationStore: fakeStore },
    );

    assert.ok(app);
    assert.strictEqual(app.name, 'message-calendar-bot');
    assert.strictEqual(app.mode, 'oauth');
    assert.strictEqual(typeof app.receiver?.requestListener, 'function');
    assert.deepStrictEqual(app.receiver.endpoints, ['/slack/message-calendar-bot/events']);
    assert.strictEqual(app.receiver.installPath, '/slack/message-calendar-bot/install');
    assert.strictEqual(app.receiver.installRedirectUriPath, '/slack/message-calendar-bot/oauth_redirect');
    assert.strictEqual(registerMock.mock.callCount(), 1);
  });

  it('should redirect to Slack OAuth authorize URL on GET /slack/<appName>/install', async () => {
    const fakeStore = {
      storeInstallation: mock.fn(),
      fetchInstallation: mock.fn(),
      deleteInstallation: mock.fn(),
    };

    const app = createMultiModeSlackApp(
      {
        appName: 'message-calendar-bot',
        scopes: ['chat:write'],
        registerListeners: mock.fn(),
      },
      {
        NODE_ENV: 'test',
        MESSAGE_CALENDAR_BOT_CLIENT_ID: '123.456',
        MESSAGE_CALENDAR_BOT_CLIENT_SECRET: 'secret-value',
        MESSAGE_CALENDAR_BOT_SIGNING_SECRET: 'signing-secret',
        MESSAGE_CALENDAR_BOT_STATE_SECRET: 'state-secret',
      },
      { installationStore: fakeStore },
    );

    const headers = {};
    const res = {
      statusCode: 0,
      setHeader(name, value) {
        headers[name.toLowerCase()] = value;
      },
      getHeader(name) {
        return headers[name.toLowerCase()];
      },
      writeHead(code, head = {}) {
        this.statusCode = code;
        for (const [k, v] of Object.entries(head)) {
          headers[k.toLowerCase()] = v;
        }
      },
      end() {},
    };

    const done = new Promise((resolve) => {
      res.end = () => resolve();
    });

    app.receiver.requestListener(
      { method: 'GET', url: '/slack/message-calendar-bot/install', headers: { host: 'example.onrender.com' } },
      res,
    );
    await done;

    assert.strictEqual(res.statusCode, 302);
    assert.match(String(headers.location ?? ''), /^https:\/\/slack\.com\/oauth\/v2\/authorize\?/);
  });

  it('should initialize app in socket mode when BOT_TOKEN/APP_TOKEN are set', () => {
    const registerMock = mock.fn();

    const app = createMultiModeSlackApp(
      {
        appName: 'calendar-reminder-bot',
        scopes: ['chat:write'],
        registerListeners: registerMock,
      },
      {
        NODE_ENV: 'test',
        CALENDAR_REMINDER_BOT_BOT_TOKEN: 'xoxb-test',
        CALENDAR_REMINDER_BOT_APP_TOKEN: 'xapp-test',
      },
    );

    assert.ok(app);
    assert.strictEqual(app.name, 'calendar-reminder-bot');
    assert.strictEqual(app.mode, 'socket');
    assert.strictEqual(registerMock.mock.callCount(), 1);
  });
});
