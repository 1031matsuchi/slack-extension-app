import { deleteEvent, findSimilarEvents, getRegistrationCalendars, insertEvent } from '../../../lib/google-calendar.js';
import { prisma } from '../../../lib/prisma.js';
import { extractEventsFromText, extractMessageText, formatEventSummary } from './event-extraction.js';

// 📅 / 📆 リアクションを起点に予定登録・削除を行う Bot の中核フロー
// リスナー（Slack とのやり取り）と分離し、ここでは業務ロジックだけを扱う
// Slack の client への依存は引数で受け取り、Google カレンダー・DB・Gemini 呼び出しは DI 可能にしてある

/** 起動トリガーとなるリアクション名（📅 calendar / 📆 date・tear_off_calendar / 🗓️ spiral_calendar_pad・spiral_calendar） */
export const TRIGGER_REACTIONS = ['calendar', 'date', 'tear_off_calendar', 'spiral_calendar_pad', 'spiral_calendar'];

/** 登録完了時に元メッセージへ付与するリアクション名（✅） */
export const COMPLETED_REACTION = 'white_check_mark';

/** 読み込み中を示すために元メッセージへ一時付与するリアクション名（👀） */
export const LOADING_REACTION = 'eyes';

/** AI 解析・登録処理中にスレッドへ仮表示する読み込み中メッセージ */
export const LOADING_MESSAGE_TEXT = '⏳ 予定を読み込み中です...';

/** カレンダー選択ボタンの action_id（旧単一ボタン互換用） */
export const ACTION_SELECT_CALENDAR = 'select_calendar_for_registration';
/** 複数カレンダー選択チェックボックスの block_id */
export const BLOCK_CALENDAR_SELECT = 'calendar_select_block';
/** 複数カレンダー選択チェックボックスの action_id */
export const INPUT_CALENDAR_SELECT = 'calendar_select_checkboxes';
/** 複数カレンダー登録確定ボタンの action_id */
export const ACTION_SUBMIT_CALENDARS = 'submit_selected_calendars';
/** 予定削除ボタンの action_id */
export const ACTION_DELETE_EVENT = 'delete_registered_event';
/** 予定の削除依頼ボタンの action_id */
export const ACTION_REQUEST_DELETE = 'request_delete_event';
/** 削除依頼モーダルの callback_id */
export const VIEW_DELETE_REQUEST_MODAL = 'submit_delete_request_modal';
/** 削除依頼モーダルのメッセージ入力ブロックID */
const BLOCK_DELETE_REQUEST_MESSAGE = 'delete_request_message_block';
/** 削除依頼モーダルのメッセージ入力 action_id */
const INPUT_DELETE_REQUEST_MESSAGE = 'delete_request_message_input';
/** 似た予定の確認で「前のを削除して登録」ボタンの action_id */
export const ACTION_CONFIRM_REPLACE = 'confirm_replace_similar_event';
/** 似た予定の確認で「このまま登録する」ボタンの action_id */
export const ACTION_CONFIRM_KEEP = 'confirm_register_similar_anyway';
/** 似た予定の確認で「登録しない」ボタンの action_id */
export const ACTION_CANCEL_REGISTRATION = 'cancel_similar_registration';

// 同一メッセージへの同時リアクションで二重登録しないよう、処理中のキーをプロセス内で保持する
// キー: `${workspaceId}:${channelId}:${messageTs}`
const inFlightRegistrations = new Set();

/**
 * 各処理の所要時間を測るための開始時刻ヘルパー（遅い登録の原因切り分け用）
 * logger.debug で各ステップの経過時間を出すため、Date.now() の差分で計測する
 *
 * @returns {number} 計測開始時刻（ミリ秒）
 */
const startTimer = () => Date.now();

/**
 * startTimer() で取得した開始時刻からの経過時間を返す
 *
 * @param {number} startedAt - startTimer() の戻り値
 * @returns {number} 経過時間（ミリ秒）
 */
const elapsedMs = (startedAt) => Date.now() - startedAt;

/** 登録先カレンダー取得の制限時間（ミリ秒）。ローカル DB への問い合わせのため 15 秒で十分 */
const CALENDARS_FETCH_TIMEOUT_MS = 15000;

/**
 * Promise に制限時間を付ける。制限を超えたらエラーで打ち切る
 * （DB や外部 API の応答が止まっても、無言で固まらずスレッドへ案内を出せるようにする）
 * 元の処理は止められないため、後から完了しても結果は捨てられる
 *
 * @param {Promise} promise - 制限を付けたい処理
 * @param {number} ms - 制限時間（ミリ秒）
 * @param {string} message - 制限超過時のエラーメッセージ
 * @returns {Promise} 元の処理の結果、または制限超過時のエラー
 */
const withTimeout = (promise, ms, message) => {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
};

/**
 * 処理中の重複実行防止キーを組み立てる
 *
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string} channelId - Slack チャンネルID
 * @param {string} messageTs - 元メッセージのタイムスタンプ
 * @returns {string} ロック用キー
 */
const buildLockKey = (workspaceId, channelId, messageTs) => `${workspaceId}:${channelId}:${messageTs}`;

/**
 * 元メッセージへスレッド返信する（失敗しても呼び出し元の処理は止めない）
 *
 * @param {object} client - Slack WebClient
 * @param {string} channelId - 投稿先チャンネルID
 * @param {string} messageTs - スレッドの親メッセージ ts
 * @param {string} text - 返信テキスト
 * @param {object} [logger] - ロガー
 * @returns {Promise<void>}
 */
const postThreadReply = async (client, channelId, messageTs, text, logger) => {
  try {
    await client.chat.postMessage({ channel: channelId, thread_ts: messageTs, text });
  } catch (error) {
    logger?.warn?.(`スレッド返信に失敗しました: ${error.message}`);
  }
};

/**
 * 読み込み中インジケーターを開始する（元メッセージへの 👀 付与 ＋ スレッドへの仮メッセージ投稿）
 * どちらも補助表示のため、失敗してもメインの予定登録処理は止めない
 *
 * @param {object} params - Slack 送信パラメータ
 * @param {object} params.client - Slack WebClient
 * @param {string} params.channelId - チャンネルID
 * @param {string} params.messageTs - 元メッセージのタイムスタンプ
 * @param {object} [params.logger] - ロガー
 * @returns {Promise<{ loadingMessageTs: string | null, hasLoadingReaction: boolean }>}
 */
const startLoadingIndicator = async ({ client, channelId, messageTs, logger }) => {
  const [reactionAdded, postedMessage] = await Promise.all([
    (async () => {
      try {
        await client.reactions.add({ channel: channelId, timestamp: messageTs, name: LOADING_REACTION });
        return true;
      } catch (error) {
        logger?.warn?.(`👀 リアクションの付与に失敗しました: ${error.message}`);
        return false;
      }
    })(),
    (async () => {
      try {
        return await client.chat.postMessage({
          channel: channelId,
          thread_ts: messageTs,
          text: LOADING_MESSAGE_TEXT,
        });
      } catch (error) {
        logger?.warn?.(`読み込み中メッセージの投稿に失敗しました: ${error.message}`);
        return null;
      }
    })(),
  ]);

  return {
    loadingMessageTs: postedMessage?.ts ?? null,
    hasLoadingReaction: reactionAdded,
  };
};

/**
 * 仮投稿した読み込み中メッセージを本番メッセージへ差し替える（chat.update）
 * 仮メッセージが無い場合や更新に失敗した場合は、通常のスレッド返信（chat.postMessage）へフォールバックする
 *
 * @param {object} params - 送信パラメータ
 * @param {object} params.client - Slack WebClient
 * @param {string} params.channelId - チャンネルID
 * @param {string} params.messageTs - スレッドの親メッセージ ts
 * @param {string | null} [params.loadingMessageTs] - 差し替え対象の仮メッセージ ts
 * @param {string} params.text - 投稿テキスト
 * @param {Array<object>} [params.blocks] - Block Kit の blocks（任意）
 * @param {object} [params.logger] - ロガー
 * @param {boolean} [params.throwOnError=false] - true のとき最終的な投稿失敗を呼び出し元へ投げる
 * @returns {Promise<boolean>} chat.update で既存メッセージを差し替えられた場合は true、新規投稿にフォールバックした場合は false
 */
const replyOrUpdateLoading = async ({
  client,
  channelId,
  messageTs,
  loadingMessageTs,
  text,
  blocks,
  logger,
  throwOnError = false,
}) => {
  if (loadingMessageTs && typeof client?.chat?.update === 'function') {
    try {
      await client.chat.update({
        channel: channelId,
        ts: loadingMessageTs,
        text,
        ...(blocks ? { blocks } : {}),
        unfurl_links: false,
        unfurl_media: false,
      });
      return true;
    } catch (error) {
      logger?.warn?.(`読み込み中メッセージの更新に失敗したため新規投稿します: ${error.message}`);
    }
  }

  try {
    await client.chat.postMessage({
      channel: channelId,
      thread_ts: messageTs,
      text,
      ...(blocks ? { blocks } : {}),
      unfurl_links: false,
      unfurl_media: false,
    });
  } catch (error) {
    if (throwOnError) {
      throw error;
    }
    logger?.warn?.(`スレッド返信に失敗しました: ${error.message}`);
  }
  return false;
};

/**
 * 読み込み中インジケーター（👀 リアクション）を解除する（finally 用・失敗しても例外を投げない）
 *
 * @param {object} params - 解除パラメータ
 * @param {object} params.client - Slack WebClient
 * @param {string} params.channelId - チャンネルID
 * @param {string} params.messageTs - 元メッセージのタイムスタンプ
 * @param {boolean} params.hasLoadingReaction - 👀 を付与したかどうか
 * @param {object} [params.logger] - ロガー
 * @returns {Promise<void>}
 */
const clearLoadingReaction = async ({ client, channelId, messageTs, hasLoadingReaction, logger }) => {
  if (!hasLoadingReaction || typeof client?.reactions?.remove !== 'function') {
    return;
  }
  try {
    await client.reactions.remove({ channel: channelId, timestamp: messageTs, name: LOADING_REACTION });
  } catch (error) {
    logger?.warn?.(`👀 リアクションの解除に失敗しました: ${error.message}`);
  }
};

/**
 * Slack メッセージを取得する
 * reactions.get を優先し（メッセージ本文とリアクション一覧を1回で取得できる）、
 * 失敗時は conversations.history で代替する
 *
 * @param {object} client - Slack WebClient
 * @param {string} channelId - Slack チャンネルID
 * @param {string} messageTs - メッセージのタイムスタンプ
 * @returns {Promise<{ message: object, reactions: Array<object> }>} メッセージとリアクション一覧
 */
const fetchMessageWithReactions = async (client, channelId, messageTs) => {
  try {
    const response = await client.reactions.get({ channel: channelId, timestamp: messageTs });
    if (response?.message) {
      return { message: response.message, reactions: response.message.reactions ?? [] };
    }
  } catch {
    // reactions.get が使えない環境では history へフォールバックする
  }

  const history = await client.conversations.history({
    channel: channelId,
    latest: messageTs,
    inclusive: true,
    limit: 1,
  });
  const message = history?.messages?.[0] ?? null;
  return { message, reactions: message?.reactions ?? [] };
};

/**
 * 有効な登録記録（status=registered）を DB から探す（重複登録防止 MC-04）
 * DB 未接続・モデル未生成の場合は null を返し、✅ リアクションによる判定に任せる
 *
 * @param {object | null} prismaClient - PrismaClient（DI用）
 * @param {string} workspaceId - Slack ワークスペースID
 * @param {string} channelId - Slack チャンネルID
 * @param {string} messageTs - 元メッセージのタイムスタンプ
 * @returns {Promise<object | null>} 登録記録、または無ければ null
 */
const findActiveRegistration = async (prismaClient, workspaceId, channelId, messageTs) => {
  const model = prismaClient?.calendarEventRegistration;
  if (!model) {
    return null;
  }
  return model.findFirst({
    where: { workspaceId, channelId, messageTs, status: 'registered' },
  });
};

// Slack Block Kit の button.value は最大 2,000 文字の上限がある
const ACTION_VALUE_MAX_LENGTH = 2000;

/**
 * 指定フィールドの文字列を、JSON シリアライズ後の全体長が上限以内に収まるよう切り詰める
 * JSON エスケープ（改行・引用符等）による文字数増加も正確に扱うため二分探索で最大長を求める
 *
 * @param {object} target - 切り詰め対象のオブジェクト
 * @param {string} key - 切り詰め対象のキー名
 * @param {Function} serialize - 現在のペイロードを JSON 文字列化する関数
 * @param {number} maxLength - 許容する最大文字数
 */
const shrinkStringFieldToFit = (target, key, serialize, maxLength) => {
  const original = target?.[key];
  if (typeof original !== 'string' || original.length === 0 || serialize().length <= maxLength) {
    return;
  }
  // 空文字にしても上限を超える場合は空にして次のフィールドの縮小へ進む
  target[key] = '';
  if (serialize().length > maxLength) {
    return;
  }
  let low = 0;
  let high = original.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    target[key] = `${original.slice(0, mid)}…`;
    if (serialize().length <= maxLength) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  target[key] = low > 0 ? `${original.slice(0, low)}…` : '';
};

/**
 * カレンダー選択・確認ボタンの value に載せる JSON を作る
 * Slack の button.value は 2,000 文字までのため、説明文の事前切り詰めに併せて最終文字列長も必ず上限以内に収める
 *
 * @param {object} payload - ボタンに埋め込む情報
 * @returns {string} 2,000 文字以内の JSON 文字列
 */
export const buildActionValue = (payload) => {
  const trimmed = { ...payload };
  if (trimmed.event) {
    trimmed.event = { ...trimmed.event };
    if (trimmed.event.description && trimmed.event.description.length > 500) {
      trimmed.event.description = `${trimmed.event.description.slice(0, 500)}…`;
    }
    if (Array.isArray(trimmed.event.keywords)) {
      trimmed.event.keywords = [...trimmed.event.keywords];
    }
  }
  if (Array.isArray(trimmed.similarEventIds)) {
    trimmed.similarEventIds = [...trimmed.similarEventIds];
  }

  const serialize = () => JSON.stringify(trimmed);
  if (serialize().length <= ACTION_VALUE_MAX_LENGTH) {
    return serialize();
  }

  // 2,000 文字を超える場合は、優先度の低い項目から順に切り詰めて invalid_blocks を防ぐ
  if (trimmed.event) {
    shrinkStringFieldToFit(trimmed.event, 'description', serialize, ACTION_VALUE_MAX_LENGTH);
    shrinkStringFieldToFit(trimmed.event, 'location', serialize, ACTION_VALUE_MAX_LENGTH);
    while (
      Array.isArray(trimmed.event.keywords) &&
      trimmed.event.keywords.length > 0 &&
      serialize().length > ACTION_VALUE_MAX_LENGTH
    ) {
      trimmed.event.keywords.pop();
    }
    shrinkStringFieldToFit(trimmed.event, 'title', serialize, ACTION_VALUE_MAX_LENGTH);
  }
  while (
    Array.isArray(trimmed.similarEventIds) &&
    trimmed.similarEventIds.length > 0 &&
    serialize().length > ACTION_VALUE_MAX_LENGTH
  ) {
    trimmed.similarEventIds.pop();
  }

  return serialize();
};

/**
 * Slack アクションのリクエスト元ワークスペース ID（body.team.id）と操作対象の workspaceId が不一致かを判定する
 * マルチワークスペース環境で別ワークスペースのデータに対する改ざん・誤操作を防ぐための検証
 *
 * @param {object} body - Slack アクションのペイロード
 * @param {string | undefined} targetWorkspaceId - 操作対象のワークスペースID
 * @returns {boolean} リクエスト元と操作対象のワークスペースが明確に異なる場合は true
 */
const isWorkspaceMismatch = (body, targetWorkspaceId) => {
  const requestWorkspaceId = body?.team?.id ?? body?.user?.team_id;
  return Boolean(requestWorkspaceId && targetWorkspaceId && requestWorkspaceId !== targetWorkspaceId);
};

/**
 * アクションの value（JSON 文字列）を解析する
 *
 * @param {string} value - ボタンの value
 * @returns {object | null} 解析結果、または不正な場合は null
 */
export const parseActionValue = (value) => {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

/**
 * 複数カレンダー選択用の Block Kit を構築する（チェックボックス＋登録ボタン）
 * 10件以下は一覧性の高いチェックボックス、11件以上は Slack 上限（10件）に合わせて複数選択プルダウンにする
 *
 * @param {object} event - 正規化された予定データ
 * @param {Array<object>} calendars - 選択肢のカレンダー一覧
 * @param {object} base - ボタン value の共通情報
 * @returns {Array<object>} Block Kit の blocks
 */
const buildCalendarSelectBlocks = (event, calendars, base) => {
  const options = calendars.slice(0, 100).map((calendar) => ({
    text: {
      type: 'plain_text',
      text: String(calendar.label || calendar.googleCalendarId || 'カレンダー').slice(0, 75),
      emoji: true,
    },
    value: calendar.googleCalendarId,
  }));

  const selectorElement =
    options.length <= 10
      ? {
          type: 'checkboxes',
          action_id: INPUT_CALENDAR_SELECT,
          options,
        }
      : {
          type: 'multi_static_select',
          action_id: INPUT_CALENDAR_SELECT,
          placeholder: { type: 'plain_text', text: '登録先のカレンダーを選択（複数可）', emoji: true },
          options,
        };

  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `📅 予定を読み取りました。登録先のカレンダーを選んで「登録する」を押してください（複数選択可）。\n${formatEventSummary(event)}`,
      },
    },
    {
      type: 'actions',
      block_id: BLOCK_CALENDAR_SELECT,
      elements: [selectorElement],
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: '📅 選んだカレンダーに登録する', emoji: true },
          style: 'primary',
          action_id: ACTION_SUBMIT_CALENDARS,
          value: buildActionValue({ ...base, kind: 'select-calendars' }),
        },
      ],
    },
  ];
};

/**
 * YYYY-MM-DD 形式の日付文字列から 1 日前の YYYY-MM-DD を算出する
 * Google Calendar API の終日終了日（排他的・翌日指定）をアプリ表示用の最終日（inclusive）へ戻すために使う
 *
 * @param {string} dateString - YYYY-MM-DD 形式の日付
 * @returns {string | null} 1日前の YYYY-MM-DD（不正値の場合は null）
 */
const subtractOneDayFromDateString = (dateString) => {
  if (typeof dateString !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    return null;
  }
  const [year, month, day] = dateString.split('-').map(Number);
  const prev = new Date(Date.UTC(year, month - 1, day - 1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}-${String(prev.getUTCDate()).padStart(2, '0')}`;
};

/**
 * Google カレンダーから返された予定を、サマリー表示用の予定データへ変換する
 *
 * @param {object} item - findSimilarEvents が返した予定（{ id, title, start, end }）
 * @returns {object} formatEventSummary へ渡せる予定データ
 */
const toSummaryEvent = (item) => {
  if (item?.start?.date) {
    // Google API の end.date は排他的（翌日）なので 1 日戻し、開始日より後なら連日予定の最終日として扱う
    const inclusiveEndDate = subtractOneDayFromDateString(item?.end?.date);
    const endDate = inclusiveEndDate && inclusiveEndDate > item.start.date ? inclusiveEndDate : null;
    return { title: item.title, allDay: true, date: item.start.date, endDate };
  }
  return {
    title: item.title,
    allDay: false,
    startDateTime: item?.start?.dateTime ?? null,
    endDateTime: item?.end?.dateTime ?? null,
  };
};

/**
 * 完全一致の予定（同じ日時・同じタイトル）が見つかったときの重複スキップ通知用 Block Kit を構築する
 * 同じ予定の二重登録を防ぐため、確認ボタンは出さずに自動で弾いた旨を案内する
 *
 * @param {object} event - 新規登録しようとした予定データ
 * @param {Array<object>} exactEvents - findSimilarEvents が返した完全一致予定の一覧
 * @param {object} calendar - 登録先カレンダー
 * @returns {Array<object>} Block Kit の blocks
 */
const buildExactDuplicateBlocks = (event, exactEvents, calendar) => {
  const lines = [
    '⚠️ 同じ予定がすでにカレンダーに登録されているため、登録をスキップしました。',
    `対象カレンダー: ${calendar.label}`,
    `対象予定: ${formatEventSummary(event)}`,
    '登録済み:',
  ];
  for (const item of exactEvents) {
    const summary = formatEventSummary(toSummaryEvent(item));
    const link = item.htmlLink ? ` (<${item.htmlLink}|Google カレンダーで開く>)` : '';
    lines.push(`• ${summary}${link}`);
  }
  return [{ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } }];
};

/**
 * 似た予定が見つかったときの確認用 Block Kit を構築する
 * 新しい予定と、すでに登録済みの似た予定を並べ、3つの選択肢ボタンを出す
 *
 * @param {object} event - 新規登録する予定データ
 * @param {Array<object>} similarEvents - findSimilarEvents が返した似た予定の一覧
 * @param {object} base - ボタン value の共通情報
 * @returns {Array<object>} Block Kit の blocks
 */
const buildSimilarConfirmBlocks = (event, similarEvents, base) => {
  const isTimeOverlapOnly =
    similarEvents.length > 0 &&
    similarEvents.every((item) => item?.isTimeOverlap && (!item?.matchedKeywords || item.matchedKeywords.length === 0));
  const heading = isTimeOverlapOnly
    ? '⚠️ 同じ時間帯に別の予定がすでに登録されています。'
    : '⚠️ 似た予定がすでに登録されています。';
  const lines = [heading, `新: ${formatEventSummary(event)}`, '登録済み:'];
  for (const item of similarEvents) {
    const summary = formatEventSummary(toSummaryEvent(item));
    // キーワード一致・時間重複のどちらで検出されたか分かるよう理由を添える
    const reasonNote =
      item.matchedKeywords?.length > 0
        ? `（キーワード「${item.matchedKeywords.join('」「')}」が一致）`
        : item.isTimeOverlap
          ? '（同じ時間帯に重なっています）'
          : '';
    lines.push(`• ${summary}${reasonNote}`);
  }
  const elements = [
    {
      type: 'button',
      text: { type: 'plain_text', text: '🗑️ 前のを削除して登録', emoji: true },
      style: 'danger',
      action_id: ACTION_CONFIRM_REPLACE,
      value: buildActionValue({ ...base, kind: 'confirm-similar', choice: 'replace' }),
    },
    {
      type: 'button',
      text: { type: 'plain_text', text: 'このまま登録する', emoji: true },
      style: 'primary',
      action_id: ACTION_CONFIRM_KEEP,
      value: buildActionValue({ ...base, kind: 'confirm-similar', choice: 'keep' }),
    },
    {
      type: 'button',
      text: { type: 'plain_text', text: '登録しない', emoji: true },
      action_id: ACTION_CANCEL_REGISTRATION,
      value: buildActionValue({ ...base, kind: 'confirm-similar', choice: 'cancel' }),
    },
  ];
  return [
    { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
    { type: 'actions', elements },
  ];
};

/**
 * 似た予定を探す（失敗しても登録を止めない）
 * Google カレンダーへの検索に失敗した場合は警告ログを残し、空配列を返す
 *
 * @param {object} params - 検索パラメータ（workspaceId, event, calendar, logger）
 * @param {object} [deps={}] - DI用オプション（findSimilarEventsFn, calendarClient, prismaClient, env）
 * @returns {Promise<Array<object>>} 似た予定の一覧（無ければ空配列）
 */
const findSimilarEventsSafe = async ({ workspaceId, event, calendar, logger }, deps = {}) => {
  try {
    const findFn = deps.findSimilarEventsFn ?? findSimilarEvents;
    const db = deps.prismaClient === undefined ? prisma : deps.prismaClient;
    return await findFn(workspaceId, event, {
      calendarClient: deps.calendarClient,
      prismaClient: db,
      env: deps.env,
      googleCalendarId: calendar.googleCalendarId,
    });
  } catch (error) {
    logger?.warn?.(`似た予定の確認に失敗しました（確認なしで登録を続けます）: ${error.message}`);
    return [];
  }
};

/**
 * 登録完了メッセージ用の Block Kit を構築する（削除ボタン付き）
 *
 * @param {object} event - 正規化された予定データ
 * @param {object} calendar - 登録先カレンダー
 * @param {object} deletePayload - 削除ボタンに埋め込む情報
 * @param {string} [htmlLink] - Google カレンダーのイベント URL
 * @returns {Array<object>} Block Kit の blocks
 */
const buildCompletionBlocks = (event, calendar, deletePayload, htmlLink) => {
  const lines = [`✅ ${formatEventSummary(event)}`, `登録先: ${calendar.label}`];
  if (htmlLink) {
    lines.push(`<${htmlLink}|Google カレンダーで開く>`);
  }
  return [
    { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: '🗑️ この予定を削除する', emoji: true },
          style: 'danger',
          action_id: ACTION_DELETE_EVENT,
          value: buildActionValue({ ...deletePayload, kind: 'delete-event' }),
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: '🙏 削除を依頼する', emoji: true },
          action_id: ACTION_REQUEST_DELETE,
          value: buildActionValue({ ...deletePayload, kind: 'request-delete' }),
        },
      ],
    },
  ];
};

/**
 * 重複通知の Block Kit（登録済みの予定と削除ボタンを出す）
 * 似た予定の確認と同じく、登録者と「削除する／削除を依頼する」ボタンを載せる
 *
 * @param {object} registration - 有効な登録記録
 * @param {object} base - ボタンに埋め込む情報
 * @param {string} base.workspaceId - ワークスペースID
 * @param {string} base.channelId - チャンネルID
 * @param {string} base.messageTs - 元メッセージのタイムスタンプ
 * @returns {Array<object>} Block Kit の blocks
 */
const buildDuplicateNoticeBlocks = (registration, base) => {
  const title = registration?.title ?? '予定';
  const registrant = registration?.registrantUserId ? `<@${registration.registrantUserId}>` : '不明';
  const link = registration?.googleEventId
    ? `\n<https://calendar.google.com/calendar/u/0/r/eventedit/${registration.googleEventId}|Google カレンダーで開く>`
    : '';
  const deletePayload = {
    registrationId: registration?.id ?? null,
    workspaceId: base.workspaceId,
    channelId: base.channelId,
    messageTs: base.messageTs,
    googleEventId: registration?.googleEventId,
    googleCalendarId: registration?.googleCalendarId,
    title,
    registrantUserId: registration?.registrantUserId,
  };
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `:information_source: このメッセージはすでに登録済みです。\n${title}${link}\n登録者: ${registrant}`,
      },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: '🗑️ この予定を削除する', emoji: true },
          style: 'danger',
          action_id: ACTION_DELETE_EVENT,
          value: buildActionValue({ ...deletePayload, kind: 'delete-event' }),
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: '🙏 削除を依頼する', emoji: true },
          action_id: ACTION_REQUEST_DELETE,
          value: buildActionValue({ ...deletePayload, kind: 'request-delete' }),
        },
      ],
    },
  ];
};

/**
 * 抽出済みの予定を指定カレンダーへ登録し、完了処理（記録・✅・完了通知）を行う
 *
 * @param {object} params - 登録パラメータ
 * @param {string} params.workspaceId - Slack ワークスペースID
 * @param {string} params.channelId - Slack チャンネルID
 * @param {string} params.messageTs - 元メッセージのタイムスタンプ
 * @param {string} params.reactorUserId - 📅 リアクションを付けたユーザーID
 * @param {object} params.event - 正規化された予定データ
 * @param {object} params.calendar - 登録先カレンダー
 * @param {object} params.client - Slack WebClient
 * @param {object} [params.logger] - ロガー
 * @param {object} [deps={}] - DI用オプション（insertEventFn, prismaClient, calendarClient, env）
 * @returns {Promise<object>} 登録結果（registrationId / googleEventId を含む）
 */
export const registerToCalendar = async (
  { workspaceId, channelId, messageTs, reactorUserId, event, calendar, client, logger, loadingMessageTs = null },
  deps = {},
) => {
  const insertEventFn = deps.insertEventFn ?? insertEvent;
  const db = deps.prismaClient === undefined ? prisma : deps.prismaClient;

  // 1. Google カレンダーへ登録する
  const insertStartedAt = startTimer();
  const googleEvent = await insertEventFn(workspaceId, event, {
    calendarClient: deps.calendarClient,
    prismaClient: db,
    env: deps.env,
    googleCalendarId: calendar.googleCalendarId,
  });
  logger?.debug?.(`registerToCalendar: Google カレンダーへの登録 ${elapsedMs(insertStartedAt)}ms`);
  const googleEventId = googleEvent?.id;
  if (!googleEventId) {
    throw new Error('Google カレンダーへの登録結果にイベントIDが含まれていません。');
  }

  // 2. 登録記録を DB へ保存する（失敗しても削除ボタン経由で削除できるよう処理は続ける）
  let registrationId = null;
  const model = db?.calendarEventRegistration;
  if (model) {
    try {
      const record = await model.create({
        data: {
          workspaceId,
          channelId,
          messageTs,
          googleEventId,
          googleCalendarId: calendar.googleCalendarId,
          title: event.title,
          registrantUserId: reactorUserId,
          status: 'registered',
        },
      });
      registrationId = record?.id ?? null;
    } catch (error) {
      logger?.warn?.(`登録記録の保存に失敗しました（削除はボタン経由で可能です）: ${error.message}`);
    }
  }

  // 3. 元メッセージへ ✅ を付与する（失敗しても登録自体は完了扱いとする）
  // 4. スレッドへ削除ボタン付きの完了通知を投稿する（✅ と並行して行い、待ち時間を減らす）
  const addCheckPromise = (async () => {
    try {
      await client.reactions.add({ channel: channelId, timestamp: messageTs, name: COMPLETED_REACTION });
    } catch (error) {
      logger?.warn?.(`✅ リアクションの付与に失敗しました: ${error.message}`);
    }
  })();
  const deletePayload = {
    registrationId,
    workspaceId,
    channelId,
    messageTs,
    googleEventId,
    googleCalendarId: calendar.googleCalendarId,
    title: event.title,
    registrantUserId: reactorUserId,
  };
  const finishStartedAt = startTimer();
  const [, updatedInPlace] = await Promise.all([
    addCheckPromise,
    replyOrUpdateLoading({
      client,
      channelId,
      messageTs,
      loadingMessageTs,
      text: `✅ ${formatEventSummary(event)} を「${calendar.label}」に登録しました。`,
      blocks: buildCompletionBlocks(event, calendar, deletePayload, googleEvent?.htmlLink),
      logger,
      throwOnError: true,
    }),
  ]);
  logger?.debug?.(`registerToCalendar: ✅付与＋完了通知 ${elapsedMs(finishStartedAt)}ms`);

  return { registrationId, googleEventId, calendarId: calendar.googleCalendarId, updatedInPlace };
};

/**
 * 📅 / 📆 リアクション付与を起点とする予定登録フロー全体を実行する
 * 重複防止・Gemini 抽出・カレンダー選択（複数ある場合）・登録・✅付与までを行う
 *
 * @param {object} args - Slack Bolt イベントハンドラー引数
 * @param {object} args.event - reaction_added イベントペイロード
 * @param {object} [args.body] - リクエストボディ全体
 * @param {object} [args.context] - コンテキスト情報（teamId 等）
 * @param {object} args.client - Slack WebClient
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（extractEventFn, getCalendarsFn, insertEventFn, prismaClient, calendarClient, env）
 * @returns {Promise<object>} 処理結果（outcome を含む）
 */
export const handleReactionAdded = async ({ event, body, context, client, logger }, deps = {}) => {
  const reaction = event?.reaction;
  const workspaceId = context?.teamId ?? body?.team_id;
  const channelId = event?.item?.channel;
  const messageTs = event?.item?.ts;

  // 起動トリガー以外（通常のリアクション等）は何もしない
  if (!TRIGGER_REACTIONS.includes(reaction)) {
    return { outcome: 'ignored-reaction' };
  }
  if (event?.item?.type !== 'message') {
    return { outcome: 'ignored-item' };
  }
  if (!workspaceId || !channelId || !messageTs) {
    logger?.warn?.('reaction_added: 必要な識別子（workspaceId / channel / ts）が不足しています。');
    return { outcome: 'missing-identifiers' };
  }

  const db = deps.prismaClient === undefined ? prisma : deps.prismaClient;
  const lockKey = buildLockKey(workspaceId, channelId, messageTs);
  // 同一メッセージの同時処理による二重登録を防ぐ（同一プロセス内）
  if (inFlightRegistrations.has(lockKey)) {
    return { outcome: 'ignored-in-flight' };
  }
  inFlightRegistrations.add(lockKey);

  let loadingMessageTs = null;
  let hasLoadingReaction = false;
  try {
    const flowStartedAt = startTimer();
    // 1. 元メッセージを取得する（重複確認の DB 参照とは依存関係が無いため並行して行う）
    const fetchStartedAt = startTimer();
    const [{ message, reactions }, existing] = await Promise.all([
      fetchMessageWithReactions(client, channelId, messageTs),
      findActiveRegistration(db, workspaceId, channelId, messageTs),
    ]);
    logger?.debug?.(`reaction_added: メッセージ取得＋重複確認 ${elapsedMs(fetchStartedAt)}ms`);
    const messageText = extractMessageText(message);
    if (!messageText) {
      await postThreadReply(
        client,
        channelId,
        messageTs,
        'メッセージ本文が読み取れなかったため、予定を登録できませんでした。',
        logger,
      );
      return { outcome: 'empty-message' };
    }

    // 2. 重複登録を防止する（DB の有効な登録記録、または既に付与された ✅ のどちらかがあれば処理しない）
    //    無言で終えると「固まっている」ように見えるため、登録済みであることをスレッドへ返す
    //    登録記録がある場合は、似た予定の確認と同じく登録者と削除／削除依頼ボタンを出す
    const alreadyCompleted = reactions.some((item) => item?.name === COMPLETED_REACTION);
    if (existing || alreadyCompleted) {
      if (existing) {
        try {
          await client.chat.postMessage({
            channel: channelId,
            thread_ts: messageTs,
            text: 'このメッセージはすでに登録済みです。',
            blocks: buildDuplicateNoticeBlocks(existing, { workspaceId, channelId, messageTs }),
            unfurl_links: false,
            unfurl_media: false,
          });
        } catch (error) {
          logger?.warn?.(`重複通知の投稿に失敗しました: ${error.message}`);
        }
      } else {
        await postThreadReply(
          client,
          channelId,
          messageTs,
          'このメッセージはすでに登録済みです。登録内容を変更したい場合は、登録完了メッセージの「🗑️ この予定を削除する」ボタンで削除してから、再度 📅 を付けてください。',
          logger,
        );
      }
      return { outcome: 'duplicate' };
    }

    // AI 抽出に入る前に、処理中であることが分かるよう 👀 リアクションとスレッド仮メッセージを出す
    const loading = await startLoadingIndicator({ client, channelId, messageTs, logger });
    loadingMessageTs = loading.loadingMessageTs;
    hasLoadingReaction = loading.hasLoadingReaction;

    // 登録先カレンダーは Gemini 抽出と依存関係が無いため、抽出と並行して取得を開始する
    // 抽出が失敗して先に return しても未処理の拒否にならないよう、ここで catch を付けておく
    const reactorUserId = event?.user;
    const getCalendarsFn = deps.getCalendarsFn ?? getRegistrationCalendars;
    const calendarsPromise = getCalendarsFn(workspaceId, db);
    calendarsPromise.catch(() => {});

    // 3. Gemini で予定を抽出する（基準日はリアクションが押された日時・JST）
    //    複数行の予定表などにも対応するため、常に予定配列（extractedEvents）として扱う
    const eventTsSeconds = Number(event?.event_ts);
    const referenceDate = Number.isFinite(eventTsSeconds) ? new Date(eventTsSeconds * 1000) : new Date();
    let extractedEvents = [];
    const extractStartedAt = startTimer();
    try {
      if (deps.extractEventsFn) {
        const result = await deps.extractEventsFn(messageText, { referenceDate, env: deps.env });
        extractedEvents = result?.hasEvent && Array.isArray(result.events) ? result.events : [];
      } else if (deps.extractEventFn) {
        // 既存の単一予定 DI（テスト互換用）
        const single = await deps.extractEventFn(messageText, { referenceDate, env: deps.env });
        extractedEvents = single?.hasEvent ? [single] : [];
      } else {
        const result = await extractEventsFromText(messageText, { referenceDate, env: deps.env });
        extractedEvents = result?.hasEvent && Array.isArray(result.events) ? result.events : [];
      }
    } catch (error) {
      logger?.error?.(error);
      await replyOrUpdateLoading({
        client,
        channelId,
        messageTs,
        loadingMessageTs,
        text: `予定の読み取り中にエラーが発生しました。しばらく待ってから再度 📅 を付けてみてください。（${error.message}）`,
        logger,
      });
      return { outcome: 'extraction-error', error };
    }
    logger?.debug?.(`reaction_added: Gemini 抽出 ${elapsedMs(extractStartedAt)}ms（${extractedEvents.length}件）`);

    // 予定として読み取れなかった場合はその旨をスレッドへ返す（無言にしない）
    if (extractedEvents.length === 0) {
      await replyOrUpdateLoading({
        client,
        channelId,
        messageTs,
        loadingMessageTs,
        text: 'このメッセージからは予定として読み取れる日時が見つかりませんでした。日時が分かる形で投稿し直してから、再度 📅 を付けてみてください。',
        logger,
      });
      return { outcome: 'no-event' };
    }

    // 4. 登録先カレンダー（共有カレンダー）を取得する
    //    抽出と並行して取得を開始済み。DB の応答が止まっても無言で固まらないよう制限時間を付ける
    const calendarsStartedAt = startTimer();
    const calendarsTimeoutMs = deps.calendarsTimeoutMs ?? CALENDARS_FETCH_TIMEOUT_MS;
    let calendars;
    try {
      calendars = await withTimeout(
        calendarsPromise,
        calendarsTimeoutMs,
        '登録先カレンダーの取得がタイムアウトしました。',
      );
    } catch (error) {
      logger?.error?.(error);
      await replyOrUpdateLoading({
        client,
        channelId,
        messageTs,
        loadingMessageTs,
        text: `登録先カレンダーの取得中にエラーが発生しました。しばらく待ってから再度 📅 を付けてみてください。（${error.message}）`,
        logger,
      });
      return { outcome: 'calendars-timeout', error };
    }
    logger?.debug?.(`reaction_added: 登録先カレンダー取得 ${elapsedMs(calendarsStartedAt)}ms`);
    if (calendars.length === 0) {
      await replyOrUpdateLoading({
        client,
        channelId,
        messageTs,
        loadingMessageTs,
        text: '連携する Google カレンダーが設定されていません。アプリのホーム画面からカレンダーを設定してから、再度 📅 を付けてください。',
        logger,
      });
      return { outcome: 'no-calendar' };
    }

    // 5. 登録先が1件に決まる場合（カレンダー1件、またはワークスペースの既定カレンダーがある場合）は
    //    似た予定の確認を経て登録し、複数あり既定が無ければスレッドで選択ボタンを出す
    //    既定はワークスペースごとに Home の共有カレンダー欄で設定する（委員会用・学年全体用などの使い分け用）
    const targetCalendar = calendars.length === 1 ? calendars[0] : (calendars.find((cal) => cal.isDefault) ?? null);
    if (targetCalendar) {
      const results = [];
      for (const extractedItem of extractedEvents) {
        // 1件目の結果投稿で仮メッセージを chat.update で差し替え、外側の loadingMessageTs 自体をクリアする
        // （2件目以降の例外で外側 catch に入った際、1件目の正常メッセージを上書きしないため）
        const currentLoadingTs = loadingMessageTs;
        loadingMessageTs = null;
        try {
          const similarStartedAt = startTimer();
          const similar = await findSimilarEventsSafe(
            { workspaceId, event: extractedItem, calendar: targetCalendar, logger },
            deps,
          );
          logger?.debug?.(`reaction_added: 似た予定の検索 ${elapsedMs(similarStartedAt)}ms`);
          const exactMatches = similar.filter((item) => item?.isExactMatch);
          if (exactMatches.length > 0) {
            await replyOrUpdateLoading({
              client,
              channelId,
              messageTs,
              loadingMessageTs: currentLoadingTs,
              text: '同じ予定がすでにカレンダーに登録されているため、登録をスキップしました。',
              blocks: buildExactDuplicateBlocks(extractedItem, exactMatches, targetCalendar),
              logger,
              throwOnError: true,
            });
            results.push({ outcome: 'exact-duplicate', title: extractedItem.title });
            continue;
          }
          if (similar.length > 0) {
            await replyOrUpdateLoading({
              client,
              channelId,
              messageTs,
              loadingMessageTs: currentLoadingTs,
              text: '似た予定がすでに登録されています。どうしますか？',
              blocks: buildSimilarConfirmBlocks(extractedItem, similar, {
                workspaceId,
                channelId,
                messageTs,
                reactorUserId,
                event: extractedItem,
                calendarId: targetCalendar.googleCalendarId,
                similarEventIds: similar.map((item) => item.id),
              }),
              logger,
              throwOnError: true,
            });
            results.push({ outcome: 'awaiting-similar-confirmation', title: extractedItem.title });
            continue;
          }
          const registerStartedAt = startTimer();
          const result = await registerToCalendar(
            {
              workspaceId,
              channelId,
              messageTs,
              reactorUserId,
              event: extractedItem,
              calendar: targetCalendar,
              client,
              logger,
              loadingMessageTs: currentLoadingTs,
            },
            deps,
          );
          logger?.debug?.(
            `reaction_added: 登録全体 ${elapsedMs(registerStartedAt)}ms（フロー全体 ${elapsedMs(flowStartedAt)}ms）`,
          );
          results.push({ outcome: 'registered', ...result });
        } catch (itemError) {
          // 複数予定のうち1件が失敗しても残りの予定の登録を止めない（単一予定時は外側の catch へ送る）
          if (extractedEvents.length === 1) {
            throw itemError;
          }
          logger?.error?.(itemError);
          await replyOrUpdateLoading({
            client,
            channelId,
            messageTs,
            loadingMessageTs: currentLoadingTs,
            text: `「${extractedItem.title}」の登録中にエラーが発生しました。（${itemError.message}）`,
            logger,
          });
          results.push({ outcome: 'error', title: extractedItem.title, error: itemError });
        }
      }

      if (extractedEvents.length === 1) {
        return results[0];
      }
      return { outcome: 'processed-multiple', results };
    }

    for (const extractedItem of extractedEvents) {
      // 1件目の差し替え時に外側の loadingMessageTs 自体をクリアし、2件目以降の例外で1件目を上書きしないようにする
      const currentLoadingTs = loadingMessageTs;
      loadingMessageTs = null;
      await replyOrUpdateLoading({
        client,
        channelId,
        messageTs,
        loadingMessageTs: currentLoadingTs,
        text: '登録先のカレンダーを選んでください。',
        blocks: buildCalendarSelectBlocks(extractedItem, calendars, {
          workspaceId,
          channelId,
          messageTs,
          reactorUserId,
          event: extractedItem,
        }),
        logger,
        throwOnError: true,
      });
    }
    return extractedEvents.length === 1
      ? { outcome: 'awaiting-calendar-selection' }
      : { outcome: 'awaiting-calendar-selection', count: extractedEvents.length };
  } catch (error) {
    logger?.error?.(error);
    await replyOrUpdateLoading({
      client,
      channelId,
      messageTs,
      loadingMessageTs,
      text: `予定の登録中にエラーが発生しました。しばらく待ってから再度 📅 を付けてみてください。（${error.message}）`,
      logger,
    });
    return { outcome: 'error', error };
  } finally {
    await clearLoadingReaction({ client, channelId, messageTs, hasLoadingReaction, logger });
    inFlightRegistrations.delete(lockKey);
  }
};

/**
 * カレンダー選択ボタン押下時の処理
 * 選択されたカレンダーへ登録し、選択メッセージを完了表示に差し替える
 *
 * @param {object} args - Slack Bolt アクションハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - アクションのペイロード
 * @param {object} args.client - Slack WebClient
 * @param {Function} [args.respond] - 元メッセージ差し替え用
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（registerFn, getCalendarsFn, prismaClient, calendarClient, env）
 * @returns {Promise<object>} 処理結果
 */
export const handleSelectCalendar = async ({ ack, body, client, respond, logger }, deps = {}) => {
  await ack();
  const value = parseActionValue(body?.actions?.[0]?.value ?? '');
  const isMultiSubmit = value?.kind === 'select-calendars';
  const isLegacySingle = value?.kind === 'select-calendar' && Boolean(value?.calendarId);

  if ((!isMultiSubmit && !isLegacySingle) || !value?.event) {
    await respond?.({
      text: '選択内容を読み取れませんでした。元メッセージへ再度 📅 を付けてみてください。',
      replace_original: false,
    });
    return { outcome: 'invalid-value' };
  }
  if (isWorkspaceMismatch(body, value.workspaceId)) {
    await respond?.({
      text: '別ワークスペースの予定に対する操作はできません。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'forbidden' };
  }

  // 複数選択 UI（チェックボックス / マルチセレクト）から選択済みカレンダーID一覧を取り出す
  const selectedIds = isMultiSubmit
    ? (body?.state?.values?.[BLOCK_CALENDAR_SELECT]?.[INPUT_CALENDAR_SELECT]?.selected_options ?? [])
        .map((option) => option?.value)
        .filter(Boolean)
    : [value.calendarId];

  if (selectedIds.length === 0) {
    await respond?.({
      text: '⚠️ 登録先のカレンダーを 1 つ以上選んでからボタンを押してください。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'no-calendar-selected' };
  }

  try {
    const db = deps.prismaClient === undefined ? prisma : deps.prismaClient;
    // 選択された共有カレンダーが今も登録先として有効か確認するため、一覧を改めて取得する
    const getCalendarsFn = deps.getCalendarsFn ?? getRegistrationCalendars;
    const calendars = await getCalendarsFn(value.workspaceId, db);
    const selectedCalendars = selectedIds
      .map((id) => calendars.find((item) => item.googleCalendarId === id))
      .filter(Boolean);

    if (selectedCalendars.length === 0) {
      await respond?.({
        text: '選択されたカレンダーが見つかりませんでした。設定を確認してから再度お試しください。',
        replace_original: false,
      });
      return { outcome: 'calendar-not-found' };
    }

    const registerFn = deps.registerFn ?? registerToCalendar;

    // 1件だけ選択された場合は従来どおり選択メッセージをそのまま結果へ差し替える（二重表示を防ぐ）
    if (selectedCalendars.length === 1) {
      const calendar = selectedCalendars[0];
      const similar = await findSimilarEventsSafe(
        { workspaceId: value.workspaceId, event: value.event, calendar, logger },
        deps,
      );
      const exactMatches = similar.filter((item) => item?.isExactMatch);
      if (exactMatches.length > 0) {
        await respond?.({
          text: '同じ予定がすでにカレンダーに登録されているため、登録をスキップしました。',
          blocks: buildExactDuplicateBlocks(value.event, exactMatches, calendar),
          replace_original: true,
        });
        return { outcome: 'exact-duplicate' };
      }
      if (similar.length > 0) {
        await respond?.({
          text: '似た予定がすでに登録されています。どうしますか？',
          blocks: buildSimilarConfirmBlocks(value.event, similar, {
            workspaceId: value.workspaceId,
            channelId: value.channelId,
            messageTs: value.messageTs,
            reactorUserId: value.reactorUserId,
            event: value.event,
            calendarId: calendar.googleCalendarId,
            similarEventIds: similar.map((item) => item.id),
          }),
          replace_original: true,
        });
        return { outcome: 'awaiting-similar-confirmation', calendarId: calendar.googleCalendarId };
      }

      const sourceMessageTs = body?.message?.ts ?? null;
      const registerResult = await registerFn(
        {
          workspaceId: value.workspaceId,
          channelId: value.channelId,
          messageTs: value.messageTs,
          reactorUserId: value.reactorUserId,
          event: value.event,
          calendar,
          client,
          logger,
          loadingMessageTs: sourceMessageTs,
        },
        deps,
      );

      // registerToCalendar 内で chat.update 差し替えが成功しなかった場合（失敗フォールバックや DI 時）のみ
      // respond で元の選択メッセージを差し替え、確定ボタン付きメッセージが残らないようにする
      if (!registerResult?.updatedInPlace) {
        await respond?.({
          text: `✅ ${formatEventSummary(value.event)} を「${calendar.label}」に登録しました。`,
          replace_original: true,
        });
      }
      return { outcome: 'registered', calendarId: calendar.googleCalendarId };
    }

    // 複数カレンダーが選ばれた場合は、選択メッセージを進行状況へ差し替えてから各カレンダーへ順次登録する
    await respond?.({
      text: `⏳ ${selectedCalendars.length} 件のカレンダーへ登録しています...`,
      replace_original: true,
    });

    const results = [];
    const registeredLabels = [];
    for (const calendar of selectedCalendars) {
      try {
        const similar = await findSimilarEventsSafe(
          { workspaceId: value.workspaceId, event: value.event, calendar, logger },
          deps,
        );
        const exactMatches = similar.filter((item) => item?.isExactMatch);
        if (exactMatches.length > 0) {
          await client.chat.postMessage({
            channel: value.channelId,
            thread_ts: value.messageTs,
            text: `「${calendar.label}」に同じ予定がすでに登録されているため、登録をスキップしました。`,
            blocks: buildExactDuplicateBlocks(value.event, exactMatches, calendar),
            unfurl_links: false,
            unfurl_media: false,
          });
          results.push({ outcome: 'exact-duplicate', calendarId: calendar.googleCalendarId });
          continue;
        }
        if (similar.length > 0) {
          await client.chat.postMessage({
            channel: value.channelId,
            thread_ts: value.messageTs,
            text: `「${calendar.label}」に似た予定がすでに登録されています。どうしますか？`,
            blocks: buildSimilarConfirmBlocks(value.event, similar, {
              workspaceId: value.workspaceId,
              channelId: value.channelId,
              messageTs: value.messageTs,
              reactorUserId: value.reactorUserId,
              event: value.event,
              calendarId: calendar.googleCalendarId,
              similarEventIds: similar.map((item) => item.id),
            }),
            unfurl_links: false,
            unfurl_media: false,
          });
          results.push({ outcome: 'awaiting-similar-confirmation', calendarId: calendar.googleCalendarId });
          continue;
        }

        await registerFn(
          {
            workspaceId: value.workspaceId,
            channelId: value.channelId,
            messageTs: value.messageTs,
            reactorUserId: value.reactorUserId,
            event: value.event,
            calendar,
            client,
            logger,
          },
          deps,
        );
        registeredLabels.push(calendar.label);
        results.push({ outcome: 'registered', calendarId: calendar.googleCalendarId });
      } catch (calendarError) {
        logger?.error?.(calendarError);
        await postThreadReply(
          client,
          value.channelId,
          value.messageTs,
          `「${calendar.label}」への登録中にエラーが発生しました。（${calendarError.message}）`,
          logger,
        );
        results.push({ outcome: 'error', calendarId: calendar.googleCalendarId, error: calendarError });
      }
    }

    const summaryText =
      registeredLabels.length > 0
        ? `✅ ${formatEventSummary(value.event)} を ${registeredLabels.map((l) => `「${l}」`).join('・')} に登録しました。`
        : '選択されたカレンダーの処理を完了しました（詳細はスレッドをご確認ください）。';
    await respond?.({
      text: summaryText,
      replace_original: true,
    });
    return { outcome: 'registered-multiple', results };
  } catch (error) {
    logger?.error?.(error);
    await respond?.({ text: `登録中にエラーが発生しました。（${error.message}）`, replace_original: false });
    return { outcome: 'error', error };
  }
};

/**
 * 似た予定の確認ボタン押下時の処理（MC-06）
 * 「🗑️ 前のを削除して登録」: 似た予定を削除してから新規登録する（📅 を付けた本人または Primary Owner のみ）
 * 「このまま登録する」: 似た予定を残したまま新規登録する
 * 「登録しない」: 登録を中止する
 *
 * @param {object} args - Slack Bolt アクションハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - アクションのペイロード
 * @param {object} args.client - Slack WebClient
 * @param {Function} [args.respond] - 元メッセージ差し替え用
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（registerFn, deleteEventFn, getCalendarsFn, prismaClient, calendarClient, env）
 * @returns {Promise<object>} 処理結果
 */
export const handleSimilarConfirmation = async ({ ack, body, client, respond, logger }, deps = {}) => {
  await ack();
  const clickerUserId = body?.user?.id;
  const value = parseActionValue(body?.actions?.[0]?.value ?? '');
  if (value?.kind !== 'confirm-similar' || !value?.event || !value?.calendarId || !value?.choice) {
    await respond?.({
      text: '確認内容を読み取れませんでした。元メッセージへ再度 📅 を付けてみてください。',
      replace_original: false,
    });
    return { outcome: 'invalid-value' };
  }
  if (isWorkspaceMismatch(body, value.workspaceId)) {
    await respond?.({
      text: '別ワークスペースの予定に対する操作はできません。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'forbidden' };
  }

  if (value.choice === 'cancel') {
    await respond?.({ text: '登録を中止しました。', replace_original: true });
    return { outcome: 'cancelled' };
  }

  const db = deps.prismaClient === undefined ? prisma : deps.prismaClient;
  // 選択された共有カレンダーが今も登録先として有効か確認するため、一覧を改めて取得する
  const getCalendarsFn = deps.getCalendarsFn ?? getRegistrationCalendars;
  const calendars = await getCalendarsFn(value.workspaceId, db);
  const calendar = calendars.find((item) => item.googleCalendarId === value.calendarId);
  if (!calendar) {
    await respond?.({
      text: '登録先のカレンダーが見つかりませんでした。設定を確認してから再度お試しください。',
      replace_original: false,
    });
    return { outcome: 'calendar-not-found' };
  }

  try {
    let deletedCount = 0;
    if (value.choice === 'replace') {
      // 前の予定を削除するのは、📅 を付けた本人またはワークスペース管理者（Primary Owner）のみ
      const isReactor = clickerUserId && clickerUserId === value.reactorUserId;
      const isOwner = !isReactor && clickerUserId ? await isPrimaryOwner(client, clickerUserId, logger) : false;
      if (!isReactor && !isOwner) {
        await respond?.({
          text: '前の予定を削除できるのは、📅 を付けた本人またはワークスペース管理者です。',
          response_type: 'ephemeral',
          replace_original: false,
        });
        return { outcome: 'forbidden' };
      }

      const deleteEventFn = deps.deleteEventFn ?? deleteEvent;
      const deletedIds = [];
      for (const oldEventId of value.similarEventIds ?? []) {
        await deleteEventFn(value.workspaceId, oldEventId, {
          calendarClient: deps.calendarClient,
          prismaClient: db,
          env: deps.env,
          googleCalendarId: value.calendarId,
        });
        deletedIds.push(oldEventId);
      }
      deletedCount = deletedIds.length;

      // 旧予定にひも付く登録記録があれば削除済みにし、旧メッセージの ✅ を外す（失敗しても登録は続ける）
      const model = db?.calendarEventRegistration;
      if (model && deletedIds.length > 0 && typeof model.findMany === 'function') {
        try {
          const oldRecords = await model.findMany({
            where: { workspaceId: value.workspaceId, googleEventId: { in: deletedIds } },
          });
          for (const record of oldRecords) {
            try {
              if (record.status === 'registered') {
                await model.update({ where: { id: record.id }, data: { status: 'deleted' } });
              }
              await client.reactions.remove({
                channel: record.channelId,
                timestamp: record.messageTs,
                name: COMPLETED_REACTION,
              });
            } catch (error) {
              logger?.warn?.(`旧予定の後始末に失敗しました: ${error.message}`);
            }
          }
        } catch (error) {
          logger?.warn?.(`旧登録記録の確認に失敗しました: ${error.message}`);
        }
      }
    }

    const registerFn = deps.registerFn ?? registerToCalendar;
    await registerFn(
      {
        workspaceId: value.workspaceId,
        channelId: value.channelId,
        messageTs: value.messageTs,
        reactorUserId: value.reactorUserId,
        event: value.event,
        calendar,
        client,
        logger,
      },
      deps,
    );

    const replacedNote = value.choice === 'replace' ? `（似た予定 ${deletedCount} 件を削除しました）` : '';
    await respond?.({
      text: `✅ ${formatEventSummary(value.event)} を「${calendar.label}」に登録しました。${replacedNote}`,
      replace_original: true,
    });
    return { outcome: value.choice === 'replace' ? 'replaced' : 'registered', calendarId: calendar.googleCalendarId };
  } catch (error) {
    logger?.error?.(error);
    await respond?.({ text: `登録中にエラーが発生しました。（${error.message}）`, replace_original: false });
    return { outcome: 'error', error };
  }
};

/**
 * 指定ユーザーがワークスペースの Primary Owner かどうかを判定する
 *
 * @param {object} client - Slack WebClient
 * @param {string} userId - 判定対象の Slack ユーザーID
 * @param {object} [logger] - ロガー
 * @returns {Promise<boolean>} Primary Owner であれば true
 */
export const isPrimaryOwner = async (client, userId, logger) => {
  try {
    const response = await client.users.info({ user: userId });
    return response?.user?.is_primary_owner === true;
  } catch (error) {
    logger?.warn?.(`Primary Owner の確認に失敗しました: ${error.message}`);
    return false;
  }
};

/**
 * 登録記録（status を問わず最新1件）を DB から探す
 * 削除済み（status='deleted'）かどうかの判定や削除実行時の正本参照に使う
 * DB 未接続・モデル未生成・一時的な取得失敗時は null を返し、処理全体を止めない
 *
 * @param {object | null} prismaClient - PrismaClient（DI用）
 * @param {object} payload - registrationId / googleEventId / googleCalendarId を含むペイロード
 * @param {object} [logger] - ロガー
 * @returns {Promise<object | null>} 登録記録、または見つからない場合は null
 */
const findRegistrationRecord = async (prismaClient, payload, logger) => {
  const model = prismaClient?.calendarEventRegistration;
  if (!model || !payload) {
    return null;
  }
  try {
    if (payload.registrationId && typeof model.findUnique === 'function') {
      const found = await model.findUnique({ where: { id: payload.registrationId } });
      if (found) {
        return found;
      }
    }
    if (payload.googleEventId && payload.googleCalendarId && typeof model.findFirst === 'function') {
      return await model.findFirst({
        where: {
          ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
          googleEventId: payload.googleEventId,
          googleCalendarId: payload.googleCalendarId,
        },
        orderBy: { id: 'desc' },
      });
    }
  } catch (error) {
    logger?.warn?.(`登録記録の参照に失敗しました: ${error.message}`);
  }
  return null;
};

/**
 * DM 経由での削除完了時などに、元チャンネルのスレッドにある完了メッセージを削除済み表示へ差し替える
 * ボタンを残したままだと何度でも削除依頼できてしまうため、blocks を空にしてボタンを消去する
 * 補助的な画面更新のため、失敗しても削除自体の完了は妨げない
 *
 * @param {object} params - 更新パラメータ
 * @param {object} params.client - Slack WebClient
 * @param {object} [params.body] - アクション／ビューのペイロード（同一メッセージへの二重更新防止用）
 * @param {string | null} [params.sourceChannelId] - 元スレッドのチャンネルID
 * @param {string | null} [params.sourceMessageTs] - 元スレッドの完了メッセージ ts
 * @param {string} params.title - 予定のタイトル
 * @param {object} [params.logger] - ロガー
 * @returns {Promise<void>}
 */
const syncSourceMessageAsDeleted = async ({ client, body, sourceChannelId, sourceMessageTs, title, logger }) => {
  if (!sourceChannelId || !sourceMessageTs || typeof client?.chat?.update !== 'function') {
    return;
  }
  // 押されたメッセージ自身が元スレッドのメッセージなら respond(replace_original: true) で差し替え済み
  if (body?.channel?.id === sourceChannelId && body?.message?.ts === sourceMessageTs) {
    return;
  }
  try {
    await client.chat.update({
      channel: sourceChannelId,
      ts: sourceMessageTs,
      text: `🗑️ 「${title}」はカレンダーから削除されました。`,
      blocks: [],
    });
  } catch (error) {
    logger?.warn?.(`元スレッドの完了メッセージ更新に失敗しました: ${error.message}`);
  }
};

/**
 * 予定削除ボタン押下時の処理（MC-05）
 * 登録者本人またはワークスペース管理者（Primary Owner）のみ削除できる
 *
 * @param {object} args - Slack Bolt アクションハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - アクションのペイロード
 * @param {object} args.client - Slack WebClient
 * @param {Function} [args.respond] - 元メッセージ差し替え用
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（deleteEventFn, prismaClient, calendarClient, env）
 * @returns {Promise<object>} 処理結果
 */
export const handleDeleteEvent = async ({ ack, body, client, respond, logger }, deps = {}) => {
  await ack();
  const clickerUserId = body?.user?.id;
  const value = parseActionValue(body?.actions?.[0]?.value ?? '');
  if (value?.kind !== 'delete-event' || !value?.googleEventId || !value?.googleCalendarId) {
    await respond?.({ text: '削除対象を読み取れませんでした。', replace_original: false });
    return { outcome: 'invalid-value' };
  }
  if (isWorkspaceMismatch(body, value.workspaceId)) {
    await respond?.({
      text: '別ワークスペースの予定に対する操作はできません。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'forbidden' };
  }

  const db = deps.prismaClient === undefined ? prisma : deps.prismaClient;

  // 登録記録が残っている場合はそちらを正とし、無ければボタン内の情報で削除する
  const registration = await findRegistrationRecord(db, value, logger);
  const registrantUserId = registration?.registrantUserId ?? value.registrantUserId;
  const title = registration?.title ?? value.title ?? '予定';
  const googleEventId = registration?.googleEventId ?? value.googleEventId;
  const googleCalendarId = registration?.googleCalendarId ?? value.googleCalendarId;
  const workspaceId = registration?.workspaceId ?? value.workspaceId;
  const channelId = registration?.channelId ?? value.channelId;
  const messageTs = registration?.messageTs ?? value.messageTs;

  // DB 上の登録記録が別ワークスペースに属している場合も拒否する
  if (isWorkspaceMismatch(body, workspaceId)) {
    await respond?.({
      text: '別ワークスペースの予定に対する操作はできません。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'forbidden' };
  }

  // すでに削除済みの予定に対する二重削除を防ぎ、古いボタンも削除済み表示へ差し替える
  if (registration?.status === 'deleted') {
    await respond?.({ text: `🗑️ 「${title}」はすでにカレンダーから削除されています。`, replace_original: true });
    await syncSourceMessageAsDeleted({
      client,
      body,
      sourceChannelId: value.sourceChannelId,
      sourceMessageTs: value.sourceMessageTs,
      title,
      logger,
    });
    return { outcome: 'already-deleted', googleEventId };
  }

  // 削除権限: 登録者本人、またはワークスペース管理者（Primary Owner）のみ
  const isRegistrant = clickerUserId && clickerUserId === registrantUserId;
  const isOwner = clickerUserId ? await isPrimaryOwner(client, clickerUserId, logger) : false;
  if (!isRegistrant && !isOwner) {
    await respond?.({
      text: 'この予定を削除できるのは、登録した本人またはワークスペース管理者です。削除してほしいときは「🙏 削除を依頼する」を押してください。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'forbidden' };
  }

  try {
    const deleteEventFn = deps.deleteEventFn ?? deleteEvent;
    await deleteEventFn(workspaceId, googleEventId, {
      calendarClient: deps.calendarClient,
      prismaClient: db,
      env: deps.env,
      googleCalendarId,
    });

    // 登録記録を削除済みに更新する（削除後に同じメッセージへ再度 📅 を付けると再登録できる）
    if (registration && db?.calendarEventRegistration) {
      await db.calendarEventRegistration.update({
        where: { id: registration.id },
        data: { status: 'deleted' },
      });
    }

    // 同一メッセージに有効な登録が他に残っていない場合のみ、元メッセージの ✅ を外す
    // （複数予定登録で一部だけ削除した場合に、残りの予定の ✅ まで消さないため）
    // ※ ユーザーが付けた 📅 リアクションは Slack API の仕様上 Bot から外せない
    let hasRemainingActive = false;
    try {
      const remaining = await findActiveRegistration(db, workspaceId, channelId, messageTs);
      hasRemainingActive = Boolean(remaining);
    } catch (error) {
      logger?.warn?.(`残存する登録記録の確認に失敗しました: ${error.message}`);
    }
    if (!hasRemainingActive && channelId && messageTs) {
      try {
        await client.reactions.remove({ channel: channelId, timestamp: messageTs, name: COMPLETED_REACTION });
      } catch (error) {
        logger?.warn?.(`✅ リアクションの除去に失敗しました: ${error.message}`);
      }
    }

    await respond?.({ text: `🗑️ 「${title}」をカレンダーから削除しました。`, replace_original: true });
    // DM 経由で削除された場合も元スレッドのボタンが残らないよう、元スレッドの完了メッセージを更新する
    await syncSourceMessageAsDeleted({
      client,
      body,
      sourceChannelId: value.sourceChannelId,
      sourceMessageTs: value.sourceMessageTs,
      title,
      logger,
    });
    return { outcome: 'deleted', googleEventId };
  } catch (error) {
    logger?.error?.(error);
    await respond?.({ text: `削除中にエラーが発生しました。（${error.message}）`, replace_original: false });
    return { outcome: 'error', error };
  }
};

/**
 * 削除依頼モーダル（Modal View）を構築する
 * 依頼の理由などを登録者へ伝えるメッセージ欄（任意）を付ける。依頼対象の情報は private_metadata で送信時に参照する
 *
 * @param {object} payload - ボタンに埋め込まれていた依頼対象の情報（registrantUserId / title 等）
 * @returns {object} Slack views.open 用の view オブジェクト
 */
export const buildDeleteRequestModal = (payload) => ({
  type: 'modal',
  callback_id: VIEW_DELETE_REQUEST_MODAL,
  private_metadata: JSON.stringify(payload),
  title: {
    type: 'plain_text',
    text: '削除を依頼する',
  },
  submit: {
    type: 'plain_text',
    text: '依頼を送信する',
  },
  close: {
    type: 'plain_text',
    text: 'キャンセル',
  },
  blocks: [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `「${payload?.title ?? '予定'}」の削除を登録者へ依頼します。`,
      },
    },
    {
      type: 'input',
      block_id: BLOCK_DELETE_REQUEST_MESSAGE,
      optional: true,
      label: {
        type: 'plain_text',
        text: '登録者へのメッセージ（任意）',
      },
      element: {
        type: 'plain_text_input',
        action_id: INPUT_DELETE_REQUEST_MESSAGE,
        multiline: true,
        placeholder: {
          type: 'plain_text',
          text: '例: 日程が変更になったので削除をお願いします',
        },
      },
    },
  ],
});

/**
 * 予定の削除依頼ボタンの処理
 * Slack の共有メッセージは見る人ごとにボタンを変えられないため、削除ボタンと依頼ボタンの両方を出し、
 * 押した人によって振る舞いを変える（登録者本人なら自分で削除できる旨を案内し、それ以外なら依頼モーダルを開く）
 *
 * @param {object} args - Slack Bolt アクションハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - アクションのペイロード
 * @param {object} args.client - Slack WebClient
 * @param {Function} [args.respond] - 元メッセージ差し替え用
 * @param {object} [args.logger] - ロガー
 * @param {object} [deps={}] - DI用オプション（prismaClient）
 * @returns {Promise<object>} 処理結果
 */
export const handleRequestDelete = async ({ ack, body, client, respond, logger }, deps = {}) => {
  await ack();
  const clickerUserId = body?.user?.id;
  const value = parseActionValue(body?.actions?.[0]?.value ?? '');
  if (value?.kind !== 'request-delete' || !value?.googleEventId || !value?.googleCalendarId) {
    await respond?.({ text: '依頼対象を読み取れませんでした。', replace_original: false });
    return { outcome: 'invalid-value' };
  }
  if (isWorkspaceMismatch(body, value.workspaceId)) {
    await respond?.({
      text: '別ワークスペースの予定に対する操作はできません。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'forbidden' };
  }
  if (!clickerUserId) {
    await respond?.({ text: '依頼者を特定できませんでした。', response_type: 'ephemeral', replace_original: false });
    return { outcome: 'unknown-requester' };
  }

  // すでに削除済みの予定には再度の削除依頼を出せないようガードし、古いボタンも差し替える
  const db = deps.prismaClient === undefined ? prisma : deps.prismaClient;
  const registration = await findRegistrationRecord(db, value, logger);
  // DB 上の登録記録が別ワークスペースに属している場合も拒否する
  if (isWorkspaceMismatch(body, registration?.workspaceId)) {
    await respond?.({
      text: '別ワークスペースの予定に対する操作はできません。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'forbidden' };
  }
  if (registration?.status === 'deleted') {
    const title = registration.title ?? value.title ?? '予定';
    await respond?.({
      text: `🗑️ 「${title}」はすでにカレンダーから削除されています。`,
      replace_original: true,
    });
    return { outcome: 'already-deleted' };
  }

  const registrantUserId = registration?.registrantUserId ?? value.registrantUserId;

  // 自分が登録した予定の場合は依頼ではなく削除ボタンを使うよう案内する
  if (clickerUserId === registrantUserId) {
    await respond?.({
      text: 'この予定はあなたが登録したものです。「🗑️ この予定を削除する」から削除できます。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'self-request' };
  }

  if (!registrantUserId || !value.channelId || !value.messageTs) {
    await respond?.({
      text: '登録した人が分からないため、削除を依頼できませんでした。',
      response_type: 'ephemeral',
      replace_original: false,
    });
    return { outcome: 'unknown-registrant' };
  }

  // DM 経由で削除されたときに元スレッドの完了メッセージも差し替えられるよう、押されたメッセージ位置を引き継ぐ
  const sourceChannelId = body?.channel?.id ?? value.channelId ?? null;
  const modalPayload = {
    ...value,
    ...(sourceChannelId ? { sourceChannelId } : {}),
    ...(body?.message?.ts ? { sourceMessageTs: body.message.ts } : {}),
  };

  // メッセージ欄付きの依頼モーダルを開く（送信はモーダルの送信ハンドラーで行う）
  await client.views.open({
    trigger_id: body?.trigger_id,
    view: buildDeleteRequestModal(modalPayload),
  });
  return { outcome: 'awaiting-delete-request' };
};

/**
 * 登録者へ送る削除依頼 DM 用の Block Kit を構築する
 * 登録者が元チャンネルまで探しに戻らなくても済むよう、DM 上に「🗑️ この予定を削除する」ボタンを直接載せる
 *
 * @param {object} params - DM 表示パラメータ
 * @param {string} params.clickerUserId - 削除を依頼したユーザーID
 * @param {string} params.title - 対象予定のタイトル
 * @param {string} params.channelId - 元の投稿があったチャンネルID
 * @param {string} params.requestMessage - 依頼者からのメッセージ（空文字可）
 * @param {object} params.payload - 削除ボタンに埋め込む登録情報
 * @returns {{ text: string, blocks: Array<object> }} Slack 投稿用の text と blocks
 */
const buildDeleteRequestDmBlocks = ({ clickerUserId, title, channelId, requestMessage, payload }) => {
  const lines = [`🙏 <@${clickerUserId}> さんから「${title}」（<#${channelId}>）の削除依頼が届きました。`];
  if (requestMessage) {
    lines.push(`メッセージ: ${requestMessage}`);
  }
  lines.push('不要であれば、下の「🗑️ この予定を削除する」ボタンから削除できます。');

  const deletePayload = {
    registrationId: payload.registrationId ?? null,
    workspaceId: payload.workspaceId,
    channelId: payload.channelId,
    messageTs: payload.messageTs,
    googleEventId: payload.googleEventId,
    googleCalendarId: payload.googleCalendarId,
    title,
    registrantUserId: payload.registrantUserId,
    ...(payload.sourceChannelId ? { sourceChannelId: payload.sourceChannelId } : {}),
    ...(payload.sourceMessageTs ? { sourceMessageTs: payload.sourceMessageTs } : {}),
  };

  const text = lines.join('\n');
  return {
    text,
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: '🗑️ この予定を削除する', emoji: true },
            style: 'danger',
            action_id: ACTION_DELETE_EVENT,
            value: buildActionValue({ ...deletePayload, kind: 'delete-event' }),
          },
        ],
      },
    ],
  };
};

/**
 * 削除依頼モーダル「依頼を送信する」の処理
 * 全体チャットを汚さず登録者の DM へ削除依頼と削除ボタンを送り、依頼者本人には完了をこっそり知らせる
 *
 * @param {object} args - Slack Bolt ビューハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - ビューのペイロード
 * @param {object} args.view - 送信されたモーダルの内容
 * @param {object} args.client - Slack WebClient
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（prismaClient）
 * @returns {Promise<object>} 処理結果
 */
export const handleDeleteRequestSubmit = async ({ ack, body, view, client, logger }, deps = {}) => {
  await ack();
  const clickerUserId = body?.user?.id;
  const payload = parseActionValue(view?.private_metadata ?? '');

  // モーダルは既に閉じているため、読み取れない場合は依頼者へ DM で知らせる（無言にしない）
  if (!clickerUserId || !payload || payload.kind !== 'request-delete' || !payload.googleEventId) {
    if (clickerUserId) {
      try {
        await client.chat.postMessage({ channel: clickerUserId, text: '依頼内容を読み取れませんでした。' });
      } catch (error) {
        logger?.error?.(error);
      }
    }
    return { outcome: 'invalid-value' };
  }

  // リクエスト元と対象予定のワークスペースが異なる場合は拒否する（マルチワークスペース分離）
  if (isWorkspaceMismatch(body, payload.workspaceId)) {
    logger?.warn?.('handleDeleteRequestSubmit: 別ワークスペースの予定に対する削除依頼を拒否しました。');
    return { outcome: 'forbidden' };
  }

  const title = payload.title ?? '予定';
  const registrantUserId = payload.registrantUserId;
  const channelId = payload.channelId;
  const messageTs = payload.messageTs;
  if (!registrantUserId || !channelId || !messageTs) {
    try {
      await client.chat.postMessage({
        channel: clickerUserId,
        text: '登録した人が分からないため、削除を依頼できませんでした。',
      });
    } catch (error) {
      logger?.error?.(error);
    }
    return { outcome: 'unknown-registrant' };
  }

  // モーダル入力中にすでに予定が削除されていた場合は、DM を送らず依頼者へ案内する
  const db = deps.prismaClient === undefined ? prisma : deps.prismaClient;
  const registration = await findRegistrationRecord(db, payload, logger);
  // DB 上の登録記録が別ワークスペースに属している場合も拒否する
  if (isWorkspaceMismatch(body, registration?.workspaceId)) {
    logger?.warn?.('handleDeleteRequestSubmit: DB 上の別ワークスペースの予定に対する削除依頼を拒否しました。');
    return { outcome: 'forbidden' };
  }
  if (registration?.status === 'deleted') {
    await syncSourceMessageAsDeleted({
      client,
      body,
      sourceChannelId: payload.sourceChannelId,
      sourceMessageTs: payload.sourceMessageTs,
      title: registration.title ?? title,
      logger,
    });
    try {
      await client.chat.postEphemeral({
        channel: channelId,
        user: clickerUserId,
        text: `「${registration.title ?? title}」はすでに削除されているため、削除依頼は送信しませんでした。`,
      });
    } catch (error) {
      logger?.warn?.(`削除済み案内の通知に失敗しました: ${error.message}`);
    }
    return { outcome: 'already-deleted' };
  }

  const requestMessage =
    view?.state?.values?.[BLOCK_DELETE_REQUEST_MESSAGE]?.[INPUT_DELETE_REQUEST_MESSAGE]?.value?.trim() ?? '';
  const dmMessage = buildDeleteRequestDmBlocks({
    clickerUserId,
    title,
    channelId,
    requestMessage,
    payload,
  });

  // 全体チャット（チャンネル）ではなく、予定を登録した本人の DM へ直接送信する
  try {
    await client.chat.postMessage({
      channel: registrantUserId,
      text: dmMessage.text,
      blocks: dmMessage.blocks,
      unfurl_links: false,
      unfurl_media: false,
    });
  } catch (error) {
    logger?.error?.(error);
    try {
      await client.chat.postEphemeral({
        channel: channelId,
        user: clickerUserId,
        text: `削除依頼の DM 送信に失敗しました。しばらく待ってから再度お試しください。（${error.message}）`,
      });
    } catch (notifyError) {
      logger?.warn?.(`削除依頼失敗の通知に失敗しました: ${notifyError.message}`);
    }
    return { outcome: 'dm-error', error };
  }

  try {
    await client.chat.postEphemeral({
      channel: channelId,
      user: clickerUserId,
      text: `削除を依頼しました。<@${registrantUserId}> さんの DM に通知しました。`,
    });
  } catch (error) {
    logger?.warn?.(`削除依頼の完了通知に失敗しました: ${error.message}`);
  }
  return { outcome: 'requested' };
};
