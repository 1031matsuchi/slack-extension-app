import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..');
const codeGsPath = path.join(rootDir, 'gas', 'excel-calendar-importer', 'code.gs');
const aaHtmlPath = path.join(rootDir, 'gas', 'excel-calendar-importer', 'aa.html');

/**
 * code.gs を Node.js の vm サンドボックス上で読み込み、外部 API と GAS サービスをモックして実行できるようにする
 *
 * @param {object} [overrides={}] - UrlFetchApp や Utilities 等のモック上書き設定
 * @returns {object} code.gs のグローバル関数が定義されたサンドボックスオブジェクト
 */
const loadGasCodeSandbox = (overrides = {}) => {
  const source = readFileSync(codeGsPath, 'utf8');
  const sandbox = {
    HtmlService: {
      createHtmlOutputFromFile: () => ({
        setTitle: () => ({ addMetaTag: () => ({}) }),
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (key) => {
          if (key === 'GEMINI_API_KEY') return 'dummy-api-key';
          if (key === 'GEMINI_MODEL') return 'gemini-3.8-flash';
          return null;
        },
      }),
    },
    CalendarApp: {
      getAllCalendars: () => [],
      getCalendarById: () => null,
    },
    Utilities: {
      formatDate: (d) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      sleep: () => {},
      base64Decode: (b64) => Array.from(Buffer.from(b64, 'base64')),
      base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
      newBlob: (bytes, _mime, name) => ({
        getName: () => name || '',
        getBytes: () => bytes,
        getDataAsString: (charset) => Buffer.from(bytes).toString(charset === 'Shift_JIS' ? 'utf8' : 'utf8'),
      }),
      ...overrides.Utilities,
    },
    UrlFetchApp: {
      fetch: () => {
        throw new Error('UrlFetchApp.fetch mock not configured');
      },
      ...overrides.UrlFetchApp,
    },
    XmlService: overrides.XmlService,
    Logger: { log: () => {} },
    Array,
    Boolean,
    Date,
    Error,
    JSON,
    Math,
    Number,
    Object,
    RegExp,
    String,
    console,
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox;
};

/**
 * aa.html 内のインラインスクリプトを読み込み、UI ユーティリティ関数をテスト可能にする
 *
 * @returns {object} aa.html のスクリプト関数が定義されたサンドボックス
 */
const loadHtmlScriptSandbox = () => {
  const html = readFileSync(aaHtmlPath, 'utf8');
  const scriptMatch = /<script>([\s\S]*?)<\/script>\s*<\/body>/i.exec(html);
  assert.ok(scriptMatch, 'aa.html からスクリプトブロックを取得できること');

  const noop = () => {};
  const makeStubEl = () => {
    const classes = new Set();
    return {
      classList: {
        add: (...cls) => {
          for (const c of cls) classes.add(c);
        },
        remove: (...cls) => {
          for (const c of cls) classes.delete(c);
        },
        toggle: (c, force) =>
          force === undefined
            ? classes.has(c)
              ? classes.delete(c)
              : classes.add(c)
            : force
              ? classes.add(c)
              : classes.delete(c),
        contains: (c) => classes.has(c),
      },
      addEventListener: noop,
      focus: noop,
      textContent: '',
      value: '',
      innerHTML: '',
      files: [],
      disabled: false,
      checked: false,
    };
  };
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeStubEl());
    return elements.get(id);
  };

  const sandbox = {
    document: {
      getElementById: getEl,
      createElement: () => makeStubEl(),
      head: { appendChild: noop },
    },
    window: {},
    URL: { createObjectURL: noop, revokeObjectURL: noop },
    Image: class {},
    Array,
    Boolean,
    Date,
    Error,
    JSON,
    Map,
    Math,
    Number,
    Object,
    Promise,
    RegExp,
    Set,
    String,
    TextDecoder,
    Uint8Array,
    setTimeout,
    clearTimeout,
  };

  vm.createContext(sandbox);
  vm.runInContext(scriptMatch[1], sandbox);
  return sandbox;
};

describe('gas/excel-calendar-importer code.gs', () => {
  it('should send deterministic generationConfig (temperature 0, seed 42, MEDIA_RESOLUTION_HIGH, high thinking) for image analysis', () => {
    const capturedRequests = [];
    const mockEvents = Array.from({ length: 164 }, (_, idx) => {
      const day = String((idx % 28) + 1).padStart(2, '0');
      const month = String((Math.floor(idx / 28) % 12) + 1).padStart(2, '0');
      return {
        title: `・行事${idx + 1}`,
        startDate: `2026-${month}-${day}`,
        endDate: `2026-${month}-${day}`,
        isAllDay: true,
        description: '',
      };
    });

    const sandbox = loadGasCodeSandbox({
      UrlFetchApp: {
        fetch: (_url, opts) => {
          capturedRequests.push(JSON.parse(opts.payload));
          return {
            getResponseCode: () => 200,
            getContentText: () =>
              JSON.stringify({
                candidates: [
                  {
                    finishReason: 'STOP',
                    content: {
                      parts: [
                        { thought: true, text: 'internal thinking text' },
                        { text: JSON.stringify(mockEvents.slice(0, 80)).slice(0, -1) },
                        { text: `,${JSON.stringify(mockEvents.slice(80)).slice(1)}` },
                      ],
                    },
                  },
                ],
              }),
          };
        },
      },
    });

    const res = sandbox.importCalendarEvents({
      fileBase64: Buffer.from('fake-png-bytes').toString('base64'),
      mimeType: 'image/png',
      fileName: 'annual-schedule.png',
      checkOnly: true,
    });

    assert.strictEqual(res.success, true);
    // 先頭に「・」が付いた 164 件が削除されず、記号のみ除去されて全件抽出されること
    assert.strictEqual(res.extractedEvents.length, 164);
    assert.strictEqual(res.extractedEvents[0].title, '行事1');

    assert.strictEqual(capturedRequests.length, 1);
    const req = capturedRequests[0];
    assert.strictEqual(req.generationConfig.temperature, 0);
    assert.strictEqual(req.generationConfig.seed, 42);
    assert.strictEqual(req.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_HIGH');
    assert.strictEqual(req.generationConfig.maxOutputTokens, 65536);
    assert.strictEqual(req.generationConfig.thinkingConfig.thinkingLevel, 'high');
    assert.strictEqual(req.contents[0].parts.length, 2);
    assert.strictEqual(req.contents[0].parts[0].inlineData.mimeType, 'image/png');
  });

  it('should fallback cleanly when a model rejects mediaResolution with HTTP 400', () => {
    const capturedBodies = [];
    const sandbox = loadGasCodeSandbox({
      UrlFetchApp: {
        fetch: (_url, opts) => {
          const body = JSON.parse(opts.payload);
          capturedBodies.push(body);
          if (body.generationConfig.mediaResolution) {
            return {
              getResponseCode: () => 400,
              getContentText: () => '{"error":{"message":"Unknown name \\"mediaResolution\\""}}',
            };
          }
          return {
            getResponseCode: () => 200,
            getContentText: () =>
              JSON.stringify({
                candidates: [
                  {
                    finishReason: 'STOP',
                    content: {
                      parts: [
                        { text: JSON.stringify([{ title: '始業式', startDate: '2026-04-08', endDate: '2026-04-08' }]) },
                      ],
                    },
                  },
                ],
              }),
          };
        },
      },
    });

    const res = sandbox.importCalendarEvents({
      fileBase64: Buffer.from('fake-img').toString('base64'),
      mimeType: 'image/png',
      fileName: 'schedule.png',
      checkOnly: true,
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.extractedEvents.length, 1);
    assert.strictEqual(capturedBodies.length, 2);
    assert.strictEqual(capturedBodies[0].generationConfig.mediaResolution, 'MEDIA_RESOLUTION_HIGH');
    assert.strictEqual(capturedBodies[1].generationConfig.mediaResolution, undefined);
  });

  it('should step down thinkingLevel from high to medium and strip seed when model rejects them with HTTP 400', () => {
    const levels = [];
    const seeds = [];
    const sandbox = loadGasCodeSandbox({
      UrlFetchApp: {
        fetch: (_url, opts) => {
          const body = JSON.parse(opts.payload);
          levels.push(body.generationConfig.thinkingConfig?.thinkingLevel);
          seeds.push(body.generationConfig.seed);
          if (body.generationConfig.seed !== undefined) {
            return {
              getResponseCode: () => 400,
              getContentText: () => '{"error":{"message":"Unknown name \\"seed\\""}}',
            };
          }
          if (body.generationConfig.thinkingConfig?.thinkingLevel === 'high') {
            return {
              getResponseCode: () => 400,
              getContentText: () => '{"error":{"message":"Unsupported thinkingLevel high"}}',
            };
          }
          return {
            getResponseCode: () => 200,
            getContentText: () =>
              JSON.stringify({
                candidates: [
                  {
                    finishReason: 'STOP',
                    content: {
                      parts: [
                        { text: JSON.stringify([{ title: '始業式', startDate: '2026-04-08', endDate: '2026-04-08' }]) },
                      ],
                    },
                  },
                ],
              }),
          };
        },
      },
    });

    const res = sandbox.importCalendarEvents({
      fileBase64: Buffer.from('img').toString('base64'),
      mimeType: 'image/png',
      fileName: 'a.png',
      checkOnly: true,
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.extractedEvents.length, 1);
    assert.deepEqual(seeds, [42, undefined, undefined]);
    assert.deepEqual(levels, ['high', 'high', 'medium']);
  });

  it('should send textContent directly without inlineData and use thinkingLevel medium', () => {
    const capturedBodies = [];
    const sandbox = loadGasCodeSandbox({
      UrlFetchApp: {
        fetch: (_url, opts) => {
          capturedBodies.push(JSON.parse(opts.payload));
          return {
            getResponseCode: () => 200,
            getContentText: () =>
              JSON.stringify({
                candidates: [
                  {
                    finishReason: 'STOP',
                    content: {
                      parts: [
                        { text: JSON.stringify([{ title: '入学式', startDate: '2026-04-09', endDate: '2026-04-09' }]) },
                      ],
                    },
                  },
                ],
              }),
          };
        },
      },
    });

    const res = sandbox.importCalendarEvents({
      textContent: '=== シート: 2026 ===\n行1: A1:2026-04-09 | B1:入学式',
      mimeType: 'application/vnd.ms-excel',
      fileName: 'schedule.xls',
      checkOnly: true,
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.extractedEvents.length, 1);
    const req = capturedBodies[0];
    assert.strictEqual(req.generationConfig.mediaResolution, undefined);
    assert.strictEqual(req.generationConfig.thinkingConfig.thinkingLevel, 'medium');
    assert.strictEqual(req.contents[0].parts.length, 2);
    assert.ok(req.contents[0].parts[0].text.includes('2026-04-09'));
  });

  it('should convert Excel serial numbers accurately with excelSerialToYmd', () => {
    const sandbox = loadGasCodeSandbox();
    // 46120 in Excel 1900 date system corresponds to 2026-04-08
    assert.strictEqual(sandbox.excelSerialToYmd(46120), '2026-04-08');
    // 1 corresponds to 1900-01-01
    assert.strictEqual(sandbox.excelSerialToYmd(1), '1900-01-01');
  });

  it('should parse flexible date formats and reject invalid calendar dates in parseYmdDate', () => {
    const sandbox = loadGasCodeSandbox();
    assert.strictEqual(sandbox.formatYmd(sandbox.parseYmdDate('2026-4-8')), '2026-04-08');
    assert.strictEqual(sandbox.formatYmd(sandbox.parseYmdDate('2026/04/09')), '2026-04-09');
    assert.strictEqual(sandbox.formatYmd(sandbox.parseYmdDate('2026年12月1日')), '2026-12-01');
    assert.strictEqual(sandbox.parseYmdDate('2026-02-31'), null);
  });

  it('should exclude ※ bottom memo lines while keeping bullet-prefixed regular events', () => {
    const sandbox = loadGasCodeSandbox();
    const result = sandbox.filterExcludedBottomMemoEvents([
      { title: '・始業式', startDate: '2026-04-08', endDate: '2026-04-08' },
      { title: '• 入学式', startDate: '2026-04-09', endDate: '2026-04-09' },
      { title: '※予定は変更される場合があります', startDate: '2026-04-30', endDate: '2026-04-30' },
    ]);

    assert.strictEqual(result.length, 2);
    assert.strictEqual(result[0].title, '始業式');
    assert.strictEqual(result[1].title, '入学式');
  });
});

describe('gas/excel-calendar-importer aa.html batch merge', () => {
  it('should deduplicate overlapping tile events while preserving true intra-tile duplicates', () => {
    const sandbox = loadHtmlScriptSandbox();
    const merged = sandbox.mergeExtractedEventBatches([
      [
        { title: '始業式', startDate: '2026-04-08', endDate: '2026-04-08', description: '' },
        { title: '始業式', startDate: '2026-04-08', endDate: '2026-04-08', description: '2回目' },
        { title: 'テスト期間', startDate: '2026-06-10', endDate: '2026-06-10', description: '' },
      ],
      [
        // オーバーラップ領域で再取得された「始業式」（#1）は重複排除され、長い期間を持つ「テスト期間」が採用される
        { title: '始業式', startDate: '2026-04-08', endDate: '2026-04-08', description: '全学年' },
        { title: 'テスト期間', startDate: '2026-06-10', endDate: '2026-06-12', description: '前期中間' },
        { title: '体育祭', startDate: '2026-05-20', endDate: '2026-05-20', description: '' },
      ],
    ]);

    // 始業式 x2（元データ内重複）+ 体育祭 + テスト期間 = 4件
    assert.strictEqual(merged.length, 4);
    assert.strictEqual(merged[0].title, '始業式');
    assert.strictEqual(merged[0].isDuplicate, true);
    assert.strictEqual(merged[0].description, '全学年');
    assert.strictEqual(merged[1].title, '始業式');
    assert.strictEqual(merged[1].isDuplicate, true);
    assert.strictEqual(merged[2].title, '体育祭');
    assert.strictEqual(merged[2].isDuplicate, false);
    assert.strictEqual(merged[3].title, 'テスト期間');
    assert.strictEqual(merged[3].endDate, '2026-06-12');
    assert.strictEqual(merged[3].description, '前期中間');
  });

  it('should verify passcode, unlock mainContainer on 0000, and re-lock on lockApp', () => {
    const sandbox = loadHtmlScriptSandbox();
    const inputEl = sandbox.document.getElementById('passcodeInput');
    const errorEl = sandbox.document.getElementById('passcodeError');
    const modalEl = sandbox.document.getElementById('passcodeModal');
    const mainEl = sandbox.document.getElementById('mainContainer');

    errorEl.classList.add('hidden');
    mainEl.classList.add('blur-sm', 'pointer-events-none', 'select-none');

    // 誤ったパスコード時はエラーを表示し、入力値をリセットする
    inputEl.value = '1234';
    sandbox.verifyPasscode({ preventDefault: () => {} });
    assert.strictEqual(errorEl.classList.contains('hidden'), false);
    assert.strictEqual(inputEl.value, '');
    assert.strictEqual(modalEl.classList.contains('hidden'), false);
    assert.strictEqual(mainEl.classList.contains('blur-sm'), true);

    // 正しいパスコード "0000" でロック解除される
    inputEl.value = '0000';
    sandbox.verifyPasscode({ preventDefault: () => {} });
    assert.strictEqual(errorEl.classList.contains('hidden'), true);
    assert.strictEqual(modalEl.classList.contains('hidden'), true);
    assert.strictEqual(mainEl.classList.contains('blur-sm'), false);
    assert.strictEqual(mainEl.classList.contains('pointer-events-none'), false);

    // lockApp() で再びロック状態へ戻る
    sandbox.lockApp();
    assert.strictEqual(modalEl.classList.contains('hidden'), false);
    assert.strictEqual(mainEl.classList.contains('blur-sm'), true);
    assert.strictEqual(mainEl.classList.contains('pointer-events-none'), true);
    assert.strictEqual(inputEl.value, '');
  });
});
