import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { ACTION_OPEN_REMINDER_CHANNEL, ACTION_OPEN_SETTINGS } from '../../lib/slack-setup-ui.js';
import { buildWelcomeSetupDmPayload, sendWelcomeSetupDm } from '../../lib/slack-welcome-dm.js';

describe('slack-welcome-dm', () => {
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
});
