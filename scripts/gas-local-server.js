import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { config } from 'dotenv';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..');
const gasDir = path.join(rootDir, 'gas', 'excel-calendar-importer');

const DEFAULT_PORT = 3100;
const MAX_BODY_BYTES = 15 * 1024 * 1024;

/**
 * Node.js 側で UrlFetchApp.fetch を同期実行するための子プロセス用スクリプト
 * GAS の UrlFetchApp.fetch は同期関数であるため、execFileSync 経由で fetch を待機します。
 */
const FETCH_WORKER_CODE = [
  "let data = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => { data += chunk; });",
  "process.stdin.on('end', async () => {",
  '  try {',
  '    const req = JSON.parse(data);',
  '    const opts = req.opts || {};',
  '    const res = await fetch(req.url, {',
  "      method: (opts.method || 'GET').toUpperCase(),",
  '      headers: opts.headers || {},',
  '      body: opts.payload,',
  '      signal: AbortSignal.timeout(90000),',
  '    });',
  '    const text = await res.text();',
  '    process.stdout.write(JSON.stringify({ status: res.status, text }));',
  '  } catch (err) {',
  '    process.stderr.write(err.message || String(err));',
  '    process.exit(1);',
  '  }',
  '});',
].join('\n');

/**
 * ブラウザ側（aa.html）へ注入する疑似 google.script.run スクリプト
 * 画面側からの関数呼び出しをローカルサーバーの POST /api/gas へ転送します。
 */
const INJECTED_GAS_CLIENT_SCRIPT = `<script>
(function () {
  function createRunner(onSuccess, onFailure) {
    return new Proxy({}, {
      get: function (_target, prop) {
        if (prop === 'withSuccessHandler') {
          return function (fn) { return createRunner(fn, onFailure); };
        }
        if (prop === 'withFailureHandler') {
          return function (fn) { return createRunner(onSuccess, fn); };
        }
        return function () {
          const args = Array.prototype.slice.call(arguments);
          const controller = new AbortController();
          const timerId = setTimeout(function () { controller.abort(); }, 150000);
          fetch('/api/gas', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fnName: String(prop), args: args }),
            signal: controller.signal
          })
            .then(function (r) {
              clearTimeout(timerId);
              return r.json().then(function (body) {
                if (!r.ok || body.error) {
                  throw new Error(body.error || ('HTTP ' + r.status));
                }
                return body.result;
              });
            })
            .then(function (result) {
              if (typeof onSuccess === 'function') onSuccess(result);
            })
            .catch(function (err) {
              clearTimeout(timerId);
              const msg = err && err.name === 'AbortError'
                ? new Error('処理がタイムアウトしました（150秒）。ターミナルのログを確認してください。')
                : err;
              if (typeof onFailure === 'function') onFailure(msg);
              else console.error('GAS Local Error:', msg);
            });
        };
      }
    });
  }
  window.google = { script: { run: createRunner(null, null) } };
})();
</script>`;

/**
 * ローカル確認用のインメモリ Google カレンダーストアを生成する
 * サーバー稼働中、登録された予定をメモリに保持することで重複チェックの挙動も検証できます。
 *
 * @returns {object} カレンダー一覧・取得・追加を管理するストアオブジェクト
 */
const createInMemoryCalendarStore = () => {
  const calendars = [
    {
      id: 'shared@group.calendar.google.com',
      name: '【ローカル仮】校内共有行事カレンダー',
      isPrimary: false,
      events: [],
    },
    {
      id: 'primary',
      name: '【ローカル仮】マイカレンダー',
      isPrimary: true,
      events: [],
    },
  ];

  const toCalendarApi = (cal) => ({
    getId: () => cal.id,
    getName: () => cal.name,
    isMyPrimaryCalendar: () => cal.isPrimary,
    getEvents: (start, endExclusive) => {
      const startMs = start.getTime();
      const endMs = endExclusive.getTime();
      return cal.events
        .filter((ev) => ev.endDate.getTime() > startMs && ev.startDate.getTime() < endMs)
        .map((ev) => ({
          getTitle: () => ev.title,
          isAllDayEvent: () => true,
          getAllDayStartDate: () => new Date(ev.startDate.getTime()),
          getAllDayEndDate: () => new Date(ev.endDate.getTime()),
          getStartTime: () => new Date(ev.startDate.getTime()),
          getEndTime: () => new Date(ev.endDate.getTime()),
        }));
    },
    createAllDayEvent: (title, startDate, endOrOptions) => {
      const endDate =
        endOrOptions instanceof Date
          ? new Date(endOrOptions.getFullYear(), endOrOptions.getMonth(), endOrOptions.getDate())
          : new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + 1);

      cal.events.push({
        title,
        startDate: new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate()),
        endDate,
      });
      console.log(`[Calendar:${cal.name}] 予定を仮登録しました -> ${title}`);
    },
  });

  return {
    getAllCalendars: () => calendars.map(toCalendarApi),
    getCalendarById: (id) => {
      const found = calendars.find((c) => c.id === id);
      return found ? toCalendarApi(found) : null;
    },
  };
};

/**
 * Node.js 上で GAS の Utilities.sleep(ms) を再現するための同期スリープ
 *
 * @param {number} ms - 待機時間（ミリ秒）
 */
const sleepSync = (ms) => {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  }
};

/**
 * Date オブジェクトを Asia/Tokyo 基準の YYYY-MM-DD 文字列へ変換する
 *
 * @param {Date} dateObj - 対象の日付
 * @returns {string} 整形された日付文字列
 */
const formatYmdJst = (dateObj) => {
  const yyyy = dateObj.getFullYear();
  const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
  const dd = String(dateObj.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
};

/**
 * code.gs を Node.js の vm サンドボックス上で読み込み、指定された関数を実行する
 * 毎回最新の code.gs を読み込むため、編集後にサーバーを再起動せずリロードで反映されます。
 *
 * @param {string} fnName - 実行する GAS 関数名
 * @param {Array<*>} args - 関数へ渡す引数配列
 * @param {object} calendarStore - インメモリ仮カレンダーストア
 * @param {NodeJS.ProcessEnv} env - 環境変数オブジェクト
 * @returns {*} 関数の戻り値
 */
const executeGasFunction = (fnName, args, calendarStore, env) => {
  const codeSource = readFileSync(path.join(gasDir, 'code.gs'), 'utf8');

  const sandbox = {
    HtmlService: {
      createHtmlOutputFromFile: () => ({
        setTitle: () => ({ addMetaTag: () => ({}) }),
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (key) => env[key] || null,
      }),
    },
    CalendarApp: calendarStore,
    Utilities: {
      formatDate: (dateObj) => formatYmdJst(dateObj),
      sleep: (ms) => {
        console.log(`[GAS Local] リトライ待機中: ${ms}ms`);
        sleepSync(ms);
      },
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        console.log(`[GAS Local] 外部 API 呼び出し中: ${url}`);
        try {
          const stdout = execFileSync(process.execPath, ['-e', FETCH_WORKER_CODE], {
            input: JSON.stringify({ url, opts }),
            encoding: 'utf8',
            maxBuffer: 10 * 1024 * 1024,
            timeout: 95000,
          });
          const parsed = JSON.parse(stdout);
          console.log(`[GAS Local] 外部 API 応答受信: HTTP ${parsed.status}`);
          return {
            getResponseCode: () => parsed.status,
            getContentText: () => parsed.text,
          };
        } catch (err) {
          const detail = String(err.stderr || err.message || err);
          if (err.code === 'ETIMEDOUT' || detail.toLowerCase().includes('timeout')) {
            throw new Error(
              'Gemini API からの応答がタイムアウトしました（90秒）。ファイル内の空白行を減らすか、少し待ってから再実行してください。',
            );
          }
          throw new Error(`外部 API 通信に失敗しました: ${detail}`);
        }
      },
    },
    Array,
    Boolean,
    Date,
    Error,
    JSON,
    Number,
    Object,
    RegExp,
    String,
    console,
  };

  vm.createContext(sandbox);
  vm.runInContext(codeSource, sandbox);

  if (typeof sandbox[fnName] !== 'function') {
    throw new Error(`code.gs に指定された関数が見つかりません: ${fnName}`);
  }

  return sandbox[fnName](...(Array.isArray(args) ? args : []));
};

/**
 * HTTP リクエストボディを UTF-8 文字列として読み取る
 *
 * @param {http.IncomingMessage} req - HTTP リクエスト
 * @returns {Promise<string>} リクエストボディ文字列
 */
const readRequestBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error('リクエストサイズが上限（15MB）を超えています。'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

/**
 * GAS ローカル確認用 HTTP サーバーを生成する
 *
 * @param {object} [options={}] - 環境変数等の上書きオプション
 * @returns {http.Server} HTTP サーバーインスタンス
 */
export const createGasLocalServer = (options = {}) => {
  const env = options.env || process.env;
  const calendarStore = options.calendarStore || createInMemoryCalendarStore();

  return http.createServer(async (req, res) => {
    const reqPath = new URL(req.url || '/', 'http://localhost').pathname;

    if (req.method === 'GET' && reqPath === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && reqPath === '/') {
      try {
        const html = readFileSync(path.join(gasDir, 'aa.html'), 'utf8');
        const injectedHtml = html.includes('</head>')
          ? html.replace('</head>', `${INJECTED_GAS_CLIENT_SCRIPT}\n</head>`)
          : `${INJECTED_GAS_CLIENT_SCRIPT}\n${html}`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(injectedHtml);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`aa.html の読み込みに失敗しました: ${err.message}`);
      }
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/gas') {
      const startedAt = Date.now();
      try {
        const rawBody = await readRequestBody(req);
        const body = JSON.parse(rawBody || '{}');
        console.log(`[GAS Local] 実行開始: ${body.fnName}`);
        const result = executeGasFunction(body.fnName, body.args, calendarStore, env);
        console.log(`[GAS Local] 実行完了: ${body.fnName} (${Date.now() - startedAt}ms)`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ result }));
      } catch (err) {
        console.error('GAS ローカル実行エラー:', err);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message || String(err) }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });
};

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  config();
  const port = Number(process.env.GAS_LOCAL_PORT) || DEFAULT_PORT;
  const server = createGasLocalServer();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`ポート ${port} はすでに使用中です。起動済みのサーバーを停止するか、別ポートを指定してください。`);
    } else {
      console.error('サーバー起動エラー:', err.message);
    }
    process.exit(1);
  });
  server.listen(port, () => {
    console.log(`GAS ローカル確認サーバーを起動しました: http://localhost:${port}`);
    console.log('※ 停止するには Ctrl + C を押してください。');
  });
}
