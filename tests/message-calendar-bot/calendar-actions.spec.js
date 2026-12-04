import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import {
  confirmSimilarCallback,
  deleteEventCallback,
  requestDeleteCallback,
  selectCalendarCallback,
} from '../../apps/message-calendar-bot/listeners/actions/calendar-actions.js';

describe('message-calendar-bot calendar action listeners', () => {
  let fakeLogger;

  beforeEach(() => {
    fakeLogger = { warn: mock.fn(), error: mock.fn() };
  });

  it('should delegate calendar selection to the service', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'registered' }));
    const args = { ack: mock.fn(), body: {}, client: {}, respond: mock.fn(), logger: fakeLogger };

    await selectCalendarCallback(args, { handleSelectCalendarFn: handleFn });

    assert.strictEqual(handleFn.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should delegate event deletion to the service', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'deleted' }));
    const args = { ack: mock.fn(), body: {}, client: {}, respond: mock.fn(), logger: fakeLogger };

    await deleteEventCallback(args, { handleDeleteEventFn: handleFn });

    assert.strictEqual(handleFn.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should delegate similar-event confirmation to the service', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'replaced' }));
    const args = { ack: mock.fn(), body: {}, client: {}, respond: mock.fn(), logger: fakeLogger };

    await confirmSimilarCallback(args, { handleSimilarConfirmationFn: handleFn });

    assert.strictEqual(handleFn.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should delegate delete requests to the service', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'requested' }));
    const args = { ack: mock.fn(), body: {}, client: {}, respond: mock.fn(), logger: fakeLogger };

    await requestDeleteCallback(args, { handleRequestDeleteFn: handleFn });

    assert.strictEqual(handleFn.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should catch and log error when the service throws', async () => {
    const handleFn = mock.fn(async () => {
      throw new Error('service exploded');
    });
    const args = { ack: mock.fn(), body: {}, client: {}, respond: mock.fn(), logger: fakeLogger };

    await selectCalendarCallback(args, { handleSelectCalendarFn: handleFn });
    await deleteEventCallback(args, { handleDeleteEventFn: handleFn });
    await requestDeleteCallback(args, { handleRequestDeleteFn: handleFn });

    assert.strictEqual(fakeLogger.error.mock.callCount(), 3);
  });
});
