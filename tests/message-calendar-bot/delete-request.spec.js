import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import { submitDeleteRequestCallback } from '../../apps/message-calendar-bot/listeners/views/delete-request.js';

describe('message-calendar-bot delete-request view listener', () => {
  let fakeLogger;

  beforeEach(() => {
    fakeLogger = { warn: mock.fn(), error: mock.fn() };
  });

  it('should delegate delete-request modal submission to the service', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'requested' }));
    const args = { ack: mock.fn(), body: {}, view: {}, client: {}, logger: fakeLogger };

    await submitDeleteRequestCallback(args, { handleDeleteRequestSubmitFn: handleFn });

    assert.strictEqual(handleFn.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should catch and log error when the service throws', async () => {
    const handleFn = mock.fn(async () => {
      throw new Error('service exploded');
    });
    const args = { ack: mock.fn(), body: {}, view: {}, client: {}, logger: fakeLogger };

    await submitDeleteRequestCallback(args, { handleDeleteRequestSubmitFn: handleFn });

    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
  });
});
