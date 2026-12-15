import { GoogleGenAI } from '@google/genai';

// gemini-2.5-flash は 2026-12-01 に自動切替となるため、Gemini 3系の軽量モデルを採用する
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

/**
 * Gemini 呼び出しの既定の制限時間（ミリ秒）。
 * SDK 既定では過負荷時（429/5xx）に最大5回・最大60秒間隔でリトライするため、制限が無いと
 * 1分以上固まる。抽出全体の予算としてもこの値を使う（`GEMINI_TIMEOUT_MS` で変更可能）
 */
export const DEFAULT_GEMINI_TIMEOUT_MS = 30000;
/** 過負荷時（429/5xx）のリトライ回数の既定値（初回呼び出しを含む試行回数）。1回のリトライだけ許可する */
export const DEFAULT_GEMINI_MAX_ATTEMPTS = 2;
/** リトライ間隔の上限（秒）。SDK 既定の 60 秒では復旧待ちが長すぎるため 10 秒に絞る */
export const DEFAULT_GEMINI_RETRY_MAX_DELAY_S = 10;

/**
 * Gemini 呼び出しの制限時間（ミリ秒）を決める（options.timeoutMs → env.GEMINI_TIMEOUT_MS → 既定値の優先順）
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] - 環境変数オブジェクト
 * @param {object} [options={}] - 呼び出し元オプション
 * @returns {number} 制限時間（ミリ秒）。不正な値は既定値に置き換える
 */
export const resolveGeminiTimeoutMs = (env = process.env, options = {}) => {
  const candidate = options.timeoutMs ?? env?.GEMINI_TIMEOUT_MS;
  const ms = typeof candidate === 'string' ? Number(candidate) : candidate;
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_GEMINI_TIMEOUT_MS;
};

/**
 * Gemini 呼び出しの試行回数（初回を含む）を決める（options.maxAttempts → env.GEMINI_MAX_ATTEMPTS → 既定値の優先順）
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] - 環境変数オブジェクト
 * @param {object} [options={}] - 呼び出し元オプション
 * @returns {number} 試行回数（1〜5に収める）。不正な値は既定値に置き換える
 */
export const resolveGeminiMaxAttempts = (env = process.env, options = {}) => {
  const candidate = options.maxAttempts ?? env?.GEMINI_MAX_ATTEMPTS;
  const attempts = typeof candidate === 'string' ? Number(candidate) : candidate;
  if (!Number.isFinite(attempts)) {
    return DEFAULT_GEMINI_MAX_ATTEMPTS;
  }
  return Math.min(5, Math.max(1, Math.floor(attempts)));
};

/**
 * 制限時間切れのときに利用者へ返すエラーを作る
 * スレッドへの案内文としてもそのまま使われるため、原因と次の行動を具体的に書く
 *
 * @param {number} timeoutMs - 制限時間（ミリ秒）
 * @returns {Error} タイムアウトエラー
 */
export const createGeminiTimeoutError = (timeoutMs) =>
  new Error(
    `Gemini API の応答がタイムアウトしました（${Math.round(timeoutMs / 1000)}秒）。` +
      '無料枠が混み合っている可能性があります。しばらく待ってから再度お試しください。',
  );

/**
 * エラーが AbortSignal による中断かどうかを判定する
 * SDK は中断時に AbortError を投げるが、ラップされて message にしか残らない場合もあるため両方を見る
 *
 * @param {unknown} error - 判定対象のエラー
 * @returns {boolean} 中断によるものであれば true
 */
const isAbortError = (error) =>
  error?.name === 'AbortError' || error?.cause?.name === 'AbortError' || /abort/i.test(error?.message ?? '');

const MOCK_DEFAULT_EVENT = {
  hasEvent: true,
  title: '【モック】テスト予定',
  allDay: true,
  date: '2026-12-01',
  endDate: null,
  startDateTime: null,
  endDateTime: null,
  description: 'MOCK_GEMINI=true による固定ダミー応答です',
  keywords: ['テスト予定'],
};

/**
 * MOCK_GEMINI が有効（'true'）かどうかを判定する
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] - 環境変数オブジェクト
 * @param {object} [options={}] - 呼び出し元オプション（mockGemini で明示上書き可能）
 * @returns {boolean} モックモードが有効であれば true
 */
export const isMockGeminiEnabled = (env = process.env, options = {}) => {
  if (typeof options.mockGemini === 'boolean') {
    return options.mockGemini;
  }
  return (
    String(env?.MOCK_GEMINI ?? '')
      .trim()
      .toLowerCase() === 'true'
  );
};

/**
 * 使用する Gemini モデル名を決定する（options.model → env.GEMINI_MODEL → 既定値の優先順）
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] - 環境変数オブジェクト
 * @param {object} [options={}] - 呼び出し元オプション
 * @returns {string} Gemini モデル名
 */
export const resolveGeminiModel = (env = process.env, options = {}) => {
  const candidate = options.model ?? env?.GEMINI_MODEL;
  if (typeof candidate === 'string' && candidate.trim() && !candidate.includes('YOUR_')) {
    return candidate.trim();
  }
  return DEFAULT_GEMINI_MODEL;
};

/**
 * Gemini API クライアントを生成する
 * API キーが未設定またはプレースホルダー（YOUR_）の場合は null を返し、他 Bot への影響を隔離する
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] - 環境変数オブジェクト
 * @returns {GoogleGenAI | null} GoogleGenAI インスタンス、または未設定時は null
 */
export function createGeminiClient(env = process.env) {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim() || apiKey.includes('YOUR_')) {
    return null;
  }
  return new GoogleGenAI({ apiKey: apiKey.trim() });
}

/**
 * Gemini API へプロンプトを送信して応答テキストを取得する共通インターフェイス
 * MOCK_GEMINI=true の場合は外部 API 通信を行わず固定ダミー JSON 文字列を返却する
 * 過負荷時の無制限リトライで固まらないよう、制限時間（既定30秒）と試行回数（既定2回）を設ける
 *
 * @param {string} prompt - Gemini へ送信するプロンプト文字列
 * @param {object} [options={}] - DI用オプション（aiClient, env, model, thinkingLevel, mockGemini, config, timeoutMs, maxAttempts, signal）
 * @param {number} [options.timeoutMs] - 制限時間（ミリ秒）。未指定時は env.GEMINI_TIMEOUT_MS → 既定30秒
 * @param {number} [options.maxAttempts] - 試行回数（初回を含む）。未指定時は env.GEMINI_MAX_ATTEMPTS → 既定2回
 * @param {AbortSignal} [options.signal] - 呼び出し元が持つ中断シグナル（抽出全体の予算共有用）。未指定時はこの呼び出しだけのタイマーを作る
 * @returns {Promise<string>} Gemini API からの応答テキスト
 */
export async function generateText(prompt, options = {}) {
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('送信するプロンプトが空です。');
  }

  const env = options.env ?? process.env;

  // 日常開発・自動テスト時は外部通信せず固定ダミー JSON を返却して無料枠消費と実データ漏洩を防ぐ
  if (isMockGeminiEnabled(env, options)) {
    return JSON.stringify(options.mockResponse ?? MOCK_DEFAULT_EVENT);
  }

  const aiClient = options.aiClient ?? createGeminiClient(env);
  if (!aiClient) {
    throw new Error('GEMINI_API_KEY が設定されていないため、AI 解析を利用できません。');
  }

  const requestConfig = { ...(options.config ?? {}) };
  if (options.thinkingLevel) {
    requestConfig.thinkingConfig = {
      ...(requestConfig.thinkingConfig ?? {}),
      thinkingLevel: options.thinkingLevel,
    };
  }

  const timeoutMs = resolveGeminiTimeoutMs(env, options);
  const maxAttempts = resolveGeminiMaxAttempts(env, options);

  // 呼び出し元から AbortSignal が渡された場合はそれを使い（抽出全体の予算を共有する）、
  // 無ければこの呼び出しだけのタイマーを作る。SDK は abortSignal でリトライ列全体を止めるが、
  // 万が一 signal を無視する実装でもこちら側の Promise.race で打ち切る
  const externalSignal = options.signal;
  const controller = externalSignal ? null : new AbortController();
  const abortSignal = externalSignal ?? controller.signal;

  // 制限時間とリトライ回数を SDK 側にも伝える（呼び出し元指定の httpOptions があれば残す）
  const httpOptions = requestConfig.httpOptions ?? {};
  requestConfig.httpOptions = {
    ...httpOptions,
    timeout: timeoutMs,
    retryOptions: {
      ...(httpOptions.retryOptions ?? {}),
      attempts: maxAttempts,
      maxDelay: DEFAULT_GEMINI_RETRY_MAX_DELAY_S,
    },
  };
  requestConfig.abortSignal = abortSignal;

  // 既に中断されている場合は API を呼ばずに即タイムアウトにする
  // （タイムアウト用の Promise を作る前に弾く。作った後に弾くと誰も受け取らない拒否が残り、プロセスが落ちる）
  if (abortSignal.aborted) {
    throw createGeminiTimeoutError(timeoutMs);
  }

  let timer = null;
  let onAbort = null;
  const timeoutPromise = new Promise((_, reject) => {
    const fire = () => {
      controller?.abort();
      reject(createGeminiTimeoutError(timeoutMs));
    };
    if (controller) {
      timer = setTimeout(fire, timeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    } else {
      onAbort = fire;
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
  });

  try {
    const response = await Promise.race([
      aiClient.models.generateContent({
        model: resolveGeminiModel(env, options),
        contents: prompt.trim(),
        ...(Object.keys(requestConfig).length > 0 ? { config: requestConfig } : {}),
      }),
      timeoutPromise,
    ]);

    const rawText = response?.text;
    if (!rawText) {
      throw new Error('Gemini API から空のレスポンスが返されました。');
    }

    return rawText;
  } catch (error) {
    // SDK 側が AbortError を投げた場合も、利用者向けのタイムアウト文言にそろえる
    if (isAbortError(error)) {
      throw createGeminiTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (onAbort) {
      abortSignal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Slack メッセージから予定情報を抽出するためのインターフェイス（仮実装・最小骨組み）
 * 具体的なプロンプトおよび抽出項目は今後の要件定義で確定させる
 *
 * @param {string} text - 解析対象の Slack メッセージ本文
 * @param {object} [options={}] - DI用オプション（aiClient, env, model, thinkingLevel, mockGemini, prompt）
 * @returns {Promise<object>} 解析結果の JSON オブジェクト
 */
export async function extractEventFromMessage(text, options = {}) {
  if (!text || typeof text !== 'string' || !text.trim()) {
    throw new Error('解析対象のメッセージが空です。');
  }

  // 要件確定までは呼び出し元指定のプロンプト、または最小限の仮プロンプトを使用する
  const prompt = options.prompt ?? text.trim();
  const rawText = await generateText(prompt, {
    ...options,
    config: options.config ?? { responseMimeType: 'application/json' },
  });

  try {
    return JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Gemini API の応答を JSON として解析できませんでした: ${error.message}`);
  }
}
