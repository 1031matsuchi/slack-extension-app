import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import {
  createGeminiClient,
  DEFAULT_GEMINI_MAX_ATTEMPTS,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_TIMEOUT_MS,
  extractEventFromMessage,
  generateText,
  resolveGeminiMaxAttempts,
  resolveGeminiModel,
  resolveGeminiTimeoutMs,
} from '../../lib/gemini.js';

describe('gemini', () => {
  it('should return null from createGeminiClient when API key is missing or placeholder', () => {
    assert.strictEqual(createGeminiClient({}), null);
    assert.strictEqual(createGeminiClient({ GEMINI_API_KEY: 'YOUR_GEMINI_API_KEY' }), null);
  });

  it('should create Gemini client when valid API key is provided', () => {
    const client = createGeminiClient({ GEMINI_API_KEY: 'AIzaSyFakeKeyForTest' });
    assert.ok(client);
  });

  it('should resolve model from options, GEMINI_MODEL env, or default gemini-3.5-flash-lite', () => {
    assert.strictEqual(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
    assert.strictEqual(resolveGeminiModel({}), 'gemini-3.5-flash-lite');
    assert.strictEqual(resolveGeminiModel({ GEMINI_MODEL: 'gemini-3.8-flash' }), 'gemini-3.8-flash');
    assert.strictEqual(
      resolveGeminiModel({ GEMINI_MODEL: 'gemini-3.8-flash' }, { model: 'custom-model' }),
      'custom-model',
    );
  });

  it('should return mock JSON without calling external API when MOCK_GEMINI=true', async () => {
    const generateContentMock = mock.fn();
    const fakeAiClient = { models: { generateContent: generateContentMock } };

    const result = await extractEventFromMessage('明日のテスト予定', {
      env: { MOCK_GEMINI: 'true' },
      aiClient: fakeAiClient,
    });

    assert.strictEqual(generateContentMock.mock.callCount(), 0);
    assert.strictEqual(result.hasEvent, true);
    assert(result.title.includes('モック'));
  });

  it('should send prompt via generateText with resolved model and thinkingLevel', async () => {
    const generateContentMock = mock.fn(async () => ({ text: 'hello from gemini' }));
    const fakeAiClient = { models: { generateContent: generateContentMock } };

    const result = await generateText('テストプロンプト', {
      env: { GEMINI_MODEL: 'gemini-3.5-flash-lite' },
      thinkingLevel: 'minimal',
      aiClient: fakeAiClient,
    });

    assert.strictEqual(result, 'hello from gemini');
    assert.strictEqual(generateContentMock.mock.callCount(), 1);
    const callArgs = generateContentMock.mock.calls[0].arguments[0];
    assert.strictEqual(callArgs.model, 'gemini-3.5-flash-lite');
    assert.strictEqual(callArgs.config.thinkingConfig.thinkingLevel, 'minimal');
  });

  it('should parse JSON response in extractEventFromMessage interface', async () => {
    const fakeResponse = { title: '定例MTG' };
    const fakeAiClient = {
      models: {
        generateContent: mock.fn(async () => ({ text: JSON.stringify(fakeResponse) })),
      },
    };

    const result = await extractEventFromMessage('明日の定例MTG', {
      env: {},
      aiClient: fakeAiClient,
    });
    assert.deepEqual(result, fakeResponse);
  });

  it('should throw error when message text is empty or API key is missing (non-mock)', async () => {
    await assert.rejects(() => extractEventFromMessage('   ', { env: {} }), /空です/);
    await assert.rejects(() => extractEventFromMessage('テスト予定', { env: {} }), /GEMINI_API_KEY/);
  });

  it('should throw error when Gemini returns invalid JSON', async () => {
    const fakeAiClient = {
      models: {
        generateContent: mock.fn(async () => ({ text: 'not-valid-json' })),
      },
    };

    await assert.rejects(
      () => extractEventFromMessage('会議', { env: {}, aiClient: fakeAiClient }),
      /JSON として解析できませんでした/,
    );
  });

  it('should resolve timeout and max attempts from options, env, or defaults', () => {
    assert.strictEqual(DEFAULT_GEMINI_TIMEOUT_MS, 30000);
    assert.strictEqual(DEFAULT_GEMINI_MAX_ATTEMPTS, 2);
    assert.strictEqual(resolveGeminiTimeoutMs({}), 30000);
    assert.strictEqual(resolveGeminiTimeoutMs({ GEMINI_TIMEOUT_MS: '5000' }), 5000);
    assert.strictEqual(resolveGeminiTimeoutMs({ GEMINI_TIMEOUT_MS: '5000' }, { timeoutMs: 8000 }), 8000);
    assert.strictEqual(resolveGeminiTimeoutMs({ GEMINI_TIMEOUT_MS: 'not-a-number' }), 30000);
    assert.strictEqual(resolveGeminiTimeoutMs({}, { timeoutMs: 0 }), 30000);
    assert.strictEqual(resolveGeminiMaxAttempts({}), 2);
    assert.strictEqual(resolveGeminiMaxAttempts({ GEMINI_MAX_ATTEMPTS: '4' }), 4);
    assert.strictEqual(resolveGeminiMaxAttempts({}, { maxAttempts: 9 }), 5);
    assert.strictEqual(resolveGeminiMaxAttempts({}, { maxAttempts: 0 }), 1);
    assert.strictEqual(resolveGeminiMaxAttempts({ GEMINI_MAX_ATTEMPTS: 'x' }), 2);
  });

  it('should reject with a timeout error when the API call hangs', async () => {
    // signal を無視して永遠に返さない実装でも、こちら側の制限時間で打ち切れること
    const hangingClient = {
      models: { generateContent: mock.fn(() => new Promise(() => {})) },
    };

    const startedAt = Date.now();
    await assert.rejects(
      () => generateText('テストプロンプト', { env: {}, aiClient: hangingClient, timeoutMs: 50 }),
      /タイムアウトしました（0秒）/,
    );
    assert(Date.now() - startedAt < 2000);
  });

  it('should pass bounded retry options and an abort signal to the SDK', async () => {
    const generateContentMock = mock.fn(async () => ({ text: 'hello from gemini' }));
    const fakeAiClient = { models: { generateContent: generateContentMock } };

    await generateText('テストプロンプト', { env: {}, aiClient: fakeAiClient });

    const callArgs = generateContentMock.mock.calls[0].arguments[0];
    assert.strictEqual(callArgs.config.httpOptions.retryOptions.attempts, 2);
    assert.strictEqual(callArgs.config.httpOptions.retryOptions.maxDelay, 10);
    assert.ok(callArgs.config.httpOptions.timeout > 0);
    assert.ok(callArgs.config.abortSignal instanceof AbortSignal);
  });

  it('should reject immediately when the passed abort signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const generateContentMock = mock.fn(async () => ({ text: 'hello from gemini' }));
    const fakeAiClient = { models: { generateContent: generateContentMock } };

    await assert.rejects(
      () =>
        generateText('テストプロンプト', {
          env: {},
          aiClient: fakeAiClient,
          signal: controller.signal,
          timeoutMs: 30000,
        }),
      /タイムアウトしました（30秒）/,
    );
    assert.strictEqual(generateContentMock.mock.callCount(), 0);
  });
});
