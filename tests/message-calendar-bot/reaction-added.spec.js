import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import { reactionAddedCallback } from '../../apps/message-calendar-bot/listeners/events/reaction-added.js';

describe('message-calendar-bot reaction_added listener', () => {
  let fakeLogger;
  let baseArgs;

  beforeEach(() => {
    fakeLogger = {
      warn: mock.fn(),
      error: mock.fn(),
    };
    baseArgs = {
      event: {
        reaction: 'spiral_calendar_pad',
        user: 'U_REACTOR',
        event_ts: '1795728000',
        item: { type: 'message', channel: 'C123', ts: '1700000000.000100' },
      },
      context: { teamId: 'W_TEAM_1' },
      client: {},
      logger: fakeLogger,
    };
  });

  it('should delegate trigger reaction to the registration service', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'registered' }));

    await reactionAddedCallback(baseArgs, { handleReactionAddedFn: handleFn });

    assert.strictEqual(handleFn.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should delegate the spiral_calendar alias reaction (🗓️) to the registration service', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'registered' }));
    const args = { ...baseArgs, event: { ...baseArgs.event, reaction: 'spiral_calendar' } };

    await reactionAddedCallback(args, { handleReactionAddedFn: handleFn });

    assert.strictEqual(handleFn.mock.callCount(), 1);
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should ignore other calendar reactions (📅 / 📆) without calling the service', async () => {
    for (const ignoredReaction of ['calendar', 'date', 'tear_off_calendar']) {
      const handleFn = mock.fn(async () => ({ outcome: 'registered' }));
      const args = { ...baseArgs, event: { ...baseArgs.event, reaction: ignoredReaction } };

      await reactionAddedCallback(args, { handleReactionAddedFn: handleFn });

      assert.strictEqual(handleFn.mock.callCount(), 0, `${ignoredReaction} should be ignored`);
    }
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should ignore non-trigger reactions without calling the service', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'registered' }));
    const args = { ...baseArgs, event: { ...baseArgs.event, reaction: 'thumbsup' } };

    await reactionAddedCallback(args, { handleReactionAddedFn: handleFn });

    assert.strictEqual(handleFn.mock.callCount(), 0);
    assert.strictEqual(fakeLogger.error.mock.callCount(), 0);
  });

  it('should ignore reactions on non-message items', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'registered' }));
    const args = { ...baseArgs, event: { ...baseArgs.event, item: { type: 'file' } } };

    await reactionAddedCallback(args, { handleReactionAddedFn: handleFn });

    assert.strictEqual(handleFn.mock.callCount(), 0);
  });

  it('should warn when required identifiers are missing', async () => {
    const handleFn = mock.fn(async () => ({ outcome: 'registered' }));
    const args = {
      event: { reaction: 'spiral_calendar_pad', item: { type: 'message' } },
      context: {},
      client: {},
      logger: fakeLogger,
    };

    await reactionAddedCallback(args, { handleReactionAddedFn: handleFn });

    assert.strictEqual(fakeLogger.warn.mock.callCount(), 1);
    assert.strictEqual(handleFn.mock.callCount(), 0);
  });

  it('should catch and log error when the service throws', async () => {
    const handleFn = mock.fn(async () => {
      throw new Error('service exploded');
    });

    await reactionAddedCallback(baseArgs, { handleReactionAddedFn: handleFn });

    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
  });

  it('should catch and log error when unexpected exception occurs', async () => {
    const throwingEvent = {
      get item() {
        throw new Error('Unexpected payload error');
      },
    };

    await reactionAddedCallback(
      {
        event: throwingEvent,
        context: { teamId: 'W_TEAM_1' },
        logger: fakeLogger,
      },
      {},
    );

    assert.strictEqual(fakeLogger.error.mock.callCount(), 1);
  });
});
