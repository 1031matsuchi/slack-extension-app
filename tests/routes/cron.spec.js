import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { REMINDER_SLOT } from '../../apps/calendar-reminder-bot/services/reminder-service.js';
import { handleCronRemindRequest } from '../../routes/cron.js';

const createMockRes = () => {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
    },
    end(chunk) {
      this.body = chunk;
    },
  };
  return res;
};

describe('routes/cron handleCronRemindRequest', () => {
  it('should return 503 when CRON_SECRET is not configured', async () => {
    const res = createMockRes();
    await handleCronRemindRequest({ headers: {} }, res, { env: {} });

    assert.strictEqual(res.statusCode, 503);
  });

  it('should return 401 when authorization header does not match CRON_SECRET', async () => {
    const res = createMockRes();
    await handleCronRemindRequest({ headers: { authorization: 'Bearer wrong-secret' } }, res, {
      env: { CRON_SECRET: 'super-secret' },
    });

    assert.strictEqual(res.statusCode, 401);
  });

  it('should execute both sendDailyReminders and pollExternalNotifications and return 200 when Bearer token is valid', async () => {
    const res = createMockRes();
    const sendRemindersMock = mock.fn(async () => ({
      total: 2,
      succeeded: 2,
      skipped: 0,
      failed: 0,
      errors: [],
    }));
    const pollExternalMock = mock.fn(async () => ({
      sourcesTotal: 1,
      sourcesFailed: 0,
      notifiedCount: 1,
      skippedDuplicateCount: 0,
      errors: [],
    }));

    await handleCronRemindRequest(
      { url: '/cron/remind?slot=evening', headers: { authorization: 'Bearer super-secret' } },
      res,
      {
        env: { CRON_SECRET: 'super-secret' },
        prismaClient: {},
        sendDailyReminders: sendRemindersMock,
        pollExternalNotifications: pollExternalMock,
      },
    );

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(sendRemindersMock.mock.callCount(), 1);
    assert.strictEqual(sendRemindersMock.mock.calls[0].arguments[0].slot, REMINDER_SLOT.EVENING);
    assert.strictEqual(pollExternalMock.mock.callCount(), 1);
    const parsed = JSON.parse(res.body);
    assert.strictEqual(parsed.status, 'ok');
    assert.strictEqual(parsed.summary.succeeded, 2);
    assert.strictEqual(parsed.externalSummary.notifiedCount, 1);
  });

  it('should return 500 when sendDailyReminders throws an exception and no external sources ran', async () => {
    const res = createMockRes();
    const sendRemindersMock = mock.fn(async () => {
      throw new Error('DB connection error');
    });

    await handleCronRemindRequest({ headers: { 'x-cron-secret': 'super-secret' } }, res, {
      env: { CRON_SECRET: 'super-secret' },
      prismaClient: {},
      sendDailyReminders: sendRemindersMock,
    });

    assert.strictEqual(res.statusCode, 500);
    const parsed = JSON.parse(res.body);
    assert(parsed.error.includes('DB connection error'));
  });

  it('should isolate reminder failure so external notifications still execute (207 partial_error)', async () => {
    const res = createMockRes();
    const sendRemindersMock = mock.fn(async () => {
      throw new Error('Calendar DB failed');
    });
    const pollExternalMock = mock.fn(async () => ({
      sourcesTotal: 1,
      sourcesFailed: 0,
      notifiedCount: 2,
      skippedDuplicateCount: 0,
      errors: [],
    }));

    await handleCronRemindRequest({ url: '/cron/remind', headers: { authorization: 'Bearer super-secret' } }, res, {
      env: { CRON_SECRET: 'super-secret' },
      prismaClient: {},
      sendDailyReminders: sendRemindersMock,
      pollExternalNotifications: pollExternalMock,
    });

    assert.strictEqual(res.statusCode, 207);
    assert.strictEqual(pollExternalMock.mock.callCount(), 1);
    const parsed = JSON.parse(res.body);
    assert.strictEqual(parsed.status, 'partial_error');
    assert.strictEqual(parsed.externalSummary.notifiedCount, 2);
  });

  it('should isolate external notification failure so calendar reminders still succeed (207 partial_error)', async () => {
    const res = createMockRes();
    const sendRemindersMock = mock.fn(async () => ({
      total: 1,
      succeeded: 1,
      skipped: 0,
      failed: 0,
      errors: [],
    }));
    const pollExternalMock = mock.fn(async () => {
      throw new Error('External DB failed');
    });

    await handleCronRemindRequest({ url: '/cron/remind', headers: { authorization: 'Bearer super-secret' } }, res, {
      env: { CRON_SECRET: 'super-secret' },
      prismaClient: {},
      sendDailyReminders: sendRemindersMock,
      pollExternalNotifications: pollExternalMock,
    });

    assert.strictEqual(res.statusCode, 207);
    const parsed = JSON.parse(res.body);
    assert.strictEqual(parsed.status, 'partial_error');
    assert.strictEqual(parsed.summary.succeeded, 1);
  });

  it('should honor mode=reminder and mode=external query parameters', async () => {
    const sendRemindersMock = mock.fn(async () => ({ total: 0, succeeded: 0, skipped: 0, failed: 0, errors: [] }));
    const pollExternalMock = mock.fn(async () => ({
      sourcesTotal: 0,
      sourcesFailed: 0,
      notifiedCount: 0,
      skippedDuplicateCount: 0,
      errors: [],
    }));

    const res1 = createMockRes();
    await handleCronRemindRequest(
      { url: '/cron/remind?mode=reminder&slot=morning', headers: { authorization: 'Bearer super-secret' } },
      res1,
      {
        env: { CRON_SECRET: 'super-secret' },
        prismaClient: {},
        sendDailyReminders: sendRemindersMock,
        pollExternalNotifications: pollExternalMock,
      },
    );
    assert.strictEqual(res1.statusCode, 200);
    assert.strictEqual(sendRemindersMock.mock.callCount(), 1);
    assert.strictEqual(pollExternalMock.mock.callCount(), 0);

    const res2 = createMockRes();
    await handleCronRemindRequest(
      { url: '/cron/remind?mode=external', headers: { authorization: 'Bearer super-secret' } },
      res2,
      {
        env: { CRON_SECRET: 'super-secret' },
        prismaClient: {},
        sendDailyReminders: sendRemindersMock,
        pollExternalNotifications: pollExternalMock,
      },
    );
    assert.strictEqual(res2.statusCode, 200);
    assert.strictEqual(sendRemindersMock.mock.callCount(), 1);
    assert.strictEqual(pollExternalMock.mock.callCount(), 1);
  });
});
