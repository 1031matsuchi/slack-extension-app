import { formatReminderMessage } from '../apps/calendar-reminder-bot/services/reminder-service.js';
import {
  deleteWorkspaceCalendar,
  fetchCalendarInfo,
  formatJstDateString,
  getEventsForDateByCalendarIds,
  getReminderCalendars,
  getUpcomingEvents,
  getWorkspaceCalendarConfig,
  getWorkspaceCalendarRows,
  shiftJstDateString,
  upsertWorkspaceCalendar,
  upsertWorkspaceCalendarConfig,
} from './google-calendar.js';

export const ACTION_OPEN_SETTINGS = 'open_calendar_settings_modal';
export const ACTION_CHECK_TODAY = 'check_today_events';
export const VIEW_SETTINGS_MODAL = 'save_calendar_settings_modal';
// 共有カレンダー（ワークスペース共通の Google カレンダー）管理用
export const ACTION_OPEN_SHARED_CALENDAR = 'open_shared_calendar_modal';
export const ACTION_DELETE_SHARED_CALENDAR = 'delete_shared_calendar';
export const VIEW_SHARED_CALENDAR_MODAL = 'save_shared_calendar_modal';
// 共有カレンダー管理と併用するリマインド通知先チャンネル設定用
export const ACTION_OPEN_REMINDER_CHANNEL = 'open_reminder_channel_modal';
export const VIEW_REMINDER_CHANNEL_MODAL = 'save_reminder_channel_modal';
// App Home 上の日付指定予定確認 UI（REM-07）用
export const ACTION_SELECT_SCHEDULE_DATE = 'select_home_schedule_date';
export const ACTION_SHIFT_SCHEDULE_DATE_PREV = 'shift_home_schedule_date_prev';
export const ACTION_SHIFT_SCHEDULE_DATE_TODAY = 'shift_home_schedule_date_today';
export const ACTION_SHIFT_SCHEDULE_DATE_NEXT = 'shift_home_schedule_date_next';

const BLOCK_CALENDAR_ID = 'calendar_id_block';
const INPUT_CALENDAR_ID = 'calendar_id_input';
const BLOCK_REMINDER_CHANNEL = 'reminder_channel_block';
const INPUT_REMINDER_CHANNEL = 'reminder_channel_select';
const BLOCK_SHARED_CALENDAR_ID = 'shared_calendar_id_block';
const INPUT_SHARED_CALENDAR_ID = 'shared_calendar_id_input';
const BLOCK_SHARED_CALENDAR_LABEL = 'shared_calendar_label_block';
const INPUT_SHARED_CALENDAR_LABEL = 'shared_calendar_label_input';
const BLOCK_SHARED_CALENDAR_DEFAULT = 'shared_calendar_default_block';
const INPUT_SHARED_CALENDAR_DEFAULT = 'shared_calendar_default_input';
const BLOCK_SHARED_CALENDAR_PURPOSE = 'shared_calendar_purpose_block';
const INPUT_SHARED_CALENDAR_PURPOSE = 'shared_calendar_purpose_input';
const PURPOSE_VALUE_REGISTRATION = 'is_registration_target';
const PURPOSE_VALUE_REMINDER = 'is_reminder_target';

/**
 * ボタンの value（JSON 文字列）を解析する（不正な場合は null を返す）
 *
 * @param {string} value - ボタンの value
 * @returns {object | null} 解析結果、または不正な場合は null
 */
const parseButtonValue = (value) => {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

/**
 * 共有カレンダーの用途フラグを表示用バッジ文字列へ変換する
 *
 * @param {object} cal - 共有カレンダー情報
 * @returns {string} 用途バッジ文字列（例: '[追加対象] [リマインド対象]'）
 */
const formatPurposeBadges = (cal) => {
  const badges = [];
  if (cal?.isRegistrationTarget !== false) {
    badges.push('[追加対象]');
  }
  if (cal?.isReminderTarget !== false) {
    badges.push('[リマインド対象]');
  }
  return badges.length > 0 ? badges.join(' ') : '_対象外_';
};

/**
 * ISO 8601 の日時文字列を JST の HH:MM 形式へ変換する
 *
 * @param {string | undefined} dateTimeStr - ISO 8601 日時文字列
 * @returns {string} 'HH:MM' 形式の時刻（不正な場合は空文字）
 */
const formatJstTime = (dateTimeStr) => {
  if (!dateTimeStr) {
    return '';
  }
  const date = new Date(dateTimeStr);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
};

/**
 * App Home の予定一覧セクション向けにイベント配列を箇条書きテキストへ整形する
 *
 * @param {Array<object>} events - 集約・ソート済みの Google Calendar イベント配列
 * @returns {string} Slack mrkdwn 形式の予定一覧
 */
const formatHomeScheduleLines = (events) => {
  if (!Array.isArray(events) || events.length === 0) {
    return 'この日の予定はありません。';
  }
  return events
    .map((event) => {
      const isAllDay = Boolean(event?.start?.date && !event?.start?.dateTime);
      const timeLabel = isAllDay
        ? '【終日】'
        : `${formatJstTime(event?.start?.dateTime)}${event?.end?.dateTime ? `〜${formatJstTime(event.end.dateTime)}` : ''}`;
      const title = event?.summary || '(タイトルなし)';
      const calendarTag = event?.calendarLabel ? ` [${event.calendarLabel}]` : '';
      const locationTag = event?.location ? ` （場所: ${event.location}）` : '';
      return `• ${timeLabel} ${title}${calendarTag}${locationTag}`;
    })
    .join('\n');
};

/**
 * アプリホームタブ（Home View）の Block Kit JSON を構築する
 *
 * @param {object} params - 画面構築パラメータ
 * @param {string} params.appName - アプリ識別名
 * @param {string} params.userId - 表示対象の Slack ユーザーID
 * @param {object | null} params.config - DB から取得したワークスペース設定
 * @param {string | undefined} params.serviceAccountEmail - 共有用 Google サービスアカウントメール
 * @param {boolean} [params.includeReminderOptions=false] - リマインダー関連の表示・ボタンを含めるか
 * @param {Array<object>} [params.sharedCalendars=[]] - ワークスペースの共有カレンダー一覧（googleCalendarId / label / isDefault / isRegistrationTarget / isReminderTarget）
 * @param {boolean} [params.includeSharedCalendars=false] - 共有カレンダー管理の表示・ボタンを含めるか
 * @param {string | null} [params.selectedDate=null] - App Home 日付指定予定確認で選択中の日付（YYYY-MM-DD）
 * @param {Array<object> | null} [params.scheduleEvents=null] - 選択日の集約予定配列
 * @param {string | null} [params.scheduleError=null] - 予定取得時のエラーメッセージ
 * @param {boolean} [params.hasReminderCalendars=true] - リマインド対象カレンダーが1件以上あるか
 * @returns {object} Slack views.publish 用の view オブジェクト
 */
export function buildAppHomeView({
  appName,
  userId,
  config,
  serviceAccountEmail,
  includeReminderOptions = false,
  sharedCalendars = [],
  includeSharedCalendars = false,
  selectedDate = null,
  scheduleEvents = null,
  scheduleError = null,
  hasReminderCalendars = true,
}) {
  const calendarText = config?.googleCalendarId ? `\`${config.googleCalendarId}\`` : '_未設定_';
  const channelText = config?.reminderChannelId ? `<#${config.reminderChannelId}>` : '_未設定_';
  const serviceAccountText = serviceAccountEmail
    ? `\`${serviceAccountEmail}\``
    : '_（管理者の環境変数 GOOGLE_SERVICE_ACCOUNT_EMAIL が未設定です）_';

  // 旧単一カレンダー設定の表示は、共有カレンダー管理を使う Bot では出さない
  // （共有カレンダー欄が登録先の正となるため、旧設定がフォールバックに見えて紛らわしい）
  const statusLines = [];
  if (!includeSharedCalendars) {
    statusLines.push(`• *連携中の Google カレンダーID*: ${calendarText}`);
  }
  if (includeReminderOptions) {
    statusLines.push(`• *リマインド通知先チャンネル*: ${channelText}`);
  }

  const actionElements = [];
  // 共有カレンダー管理を使わない Bot は旧単一設定モーダルを表示し、
  // 共有カレンダー管理＋リマインドの両方を使う Bot は通知先チャンネル専用モーダルを表示する
  if (!includeSharedCalendars) {
    actionElements.push({
      type: 'button',
      text: {
        type: 'plain_text',
        text: '⚙️ カレンダー・通知先を設定する',
        emoji: true,
      },
      style: 'primary',
      action_id: ACTION_OPEN_SETTINGS,
    });
  } else if (includeReminderOptions) {
    actionElements.push({
      type: 'button',
      text: {
        type: 'plain_text',
        text: '⚙️ 通知先チャンネルを設定する',
        emoji: true,
      },
      style: 'primary',
      action_id: ACTION_OPEN_REMINDER_CHANNEL,
    });
  }

  if (includeReminderOptions) {
    actionElements.push({
      type: 'button',
      text: {
        type: 'plain_text',
        text: '📅 今日の予定を今すぐ確認',
        emoji: true,
      },
      action_id: ACTION_CHECK_TODAY,
    });
  }

  const blocks = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: `📅 ${appName} 設定ダッシュボード`,
        emoji: true,
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `こんにちは <@${userId}> さん！この画面から Google カレンダー連携の設定や確認を行えます。`,
      },
    },
    { type: 'divider' },
  ];

  // 設定状況が1件も無い Bot（message-calendar-bot）ではこの欄自体を出さない
  if (statusLines.length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*現在の設定状況*\n${statusLines.join('\n')}`,
      },
    });
  }
  if (actionElements.length > 0) {
    blocks.push({
      type: 'actions',
      elements: actionElements,
    });
  }

  // App Home 上での日付指定予定確認セクション（REM-07: calendar-reminder-bot 用）
  if (includeReminderOptions) {
    const displayDate = selectedDate || formatJstDateString();
    const prevDate = shiftJstDateString(displayDate, -1);
    const nextDate = shiftJstDateString(displayDate, 1);

    let scheduleBody;
    if (scheduleError) {
      scheduleBody = `⚠️ 予定の取得中にエラーが発生しました: ${scheduleError}`;
    } else if (!hasReminderCalendars) {
      scheduleBody =
        '_リマインド対象のカレンダーが設定されていません。下の「共有カレンダー」から追加し、リマインド対象を ON にしてください。_';
    } else if (Array.isArray(scheduleEvents)) {
      scheduleBody = formatHomeScheduleLines(scheduleEvents);
    } else {
      scheduleBody = '_日付を選択すると予定が表示されます。_';
    }

    blocks.push(
      { type: 'divider' },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*📆 予定の確認（${displayDate}）*`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'datepicker',
            action_id: ACTION_SELECT_SCHEDULE_DATE,
            initial_date: displayDate,
            placeholder: {
              type: 'plain_text',
              text: '日付を選択',
            },
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: '◀ 前日', emoji: true },
            action_id: ACTION_SHIFT_SCHEDULE_DATE_PREV,
            value: JSON.stringify({ targetDate: prevDate }),
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: '今日', emoji: true },
            action_id: ACTION_SHIFT_SCHEDULE_DATE_TODAY,
            value: JSON.stringify({ mode: 'today' }),
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: '翌日 ▶', emoji: true },
            action_id: ACTION_SHIFT_SCHEDULE_DATE_NEXT,
            value: JSON.stringify({ targetDate: nextDate }),
          },
        ],
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: scheduleBody,
        },
      },
    );
  }

  // 共有カレンダー欄（message-calendar-bot / calendar-reminder-bot 共用）: ワークスペース全体で使うカレンダーを管理する
  // 各カレンダーの用途フラグ（追加対象 / リマインド対象）を個別に ON/OFF できる
  if (includeSharedCalendars) {
    blocks.push({ type: 'divider' });
    if (sharedCalendars.length > 0) {
      const lines = sharedCalendars.map(
        (cal) =>
          `• ${cal.label}（\`${cal.googleCalendarId}\`） ${formatPurposeBadges(cal)}${cal.isDefault ? ' ★既定' : ''}`,
      );
      const defaultCalendar = sharedCalendars.find((cal) => cal.isDefault);
      const footer = defaultCalendar
        ? `★既定の「${defaultCalendar.label}」には、📅 を付けた予定が選ばずに自動で登録されます。`
        : '📅 を付けた予定は [追加対象] のカレンダーへ登録されます（複数ある場合は選べます）。';
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*共有カレンダー*\n${lines.join('\n')}\n${footer}`,
        },
      });
      // ボタンの表示名は 75 文字までなので、長い表示名は切り詰める
      for (const cal of sharedCalendars) {
        const shortLabel = cal.label.length > 25 ? `${cal.label.slice(0, 25)}…` : cal.label;
        blocks.push({
          type: 'actions',
          elements: [
            {
              type: 'button',
              text: { type: 'plain_text', text: `✏️ ${shortLabel} を編集`, emoji: true },
              action_id: ACTION_OPEN_SHARED_CALENDAR,
              value: JSON.stringify({ mode: 'edit', calendarId: cal.googleCalendarId }),
            },
            {
              type: 'button',
              text: { type: 'plain_text', text: `🗑️ ${shortLabel} を削除`, emoji: true },
              style: 'danger',
              action_id: ACTION_DELETE_SHARED_CALENDAR,
              value: JSON.stringify({ calendarId: cal.googleCalendarId }),
              confirm: {
                title: { type: 'plain_text', text: '共有カレンダーを削除しますか？' },
                text: {
                  type: 'plain_text',
                  text: `「${cal.label}」を共有カレンダーから外します。Google カレンダー自体は削除されません。`,
                },
                confirm: { type: 'plain_text', text: '削除する' },
                deny: { type: 'plain_text', text: 'キャンセル' },
              },
            },
          ],
        });
      }
    } else {
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: '*共有カレンダー*\n未登録（下のボタンから追加してください。追加しないと 📅 を付けても登録できません）',
        },
      });
    }
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: '＋ 共有カレンダーを追加する', emoji: true },
          style: 'primary',
          action_id: ACTION_OPEN_SHARED_CALENDAR,
          value: JSON.stringify({ mode: 'add' }),
        },
      ],
    });
  }

  blocks.push(
    { type: 'divider' },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: [
          '*事前準備（Google カレンダー側の共有設定）*',
          '1. 連携したい Google カレンダーの「設定と共有」を開きます。',
          `2. 「特定のユーザーやグループと共有する」に以下のアドレスを *「予定の変更」権限* で追加してください：\n   ${serviceAccountText}`,
          '3. 「カレンダーの統合」欄にあるカレンダー ID（例: `xxxx@group.calendar.google.com`）を上のボタンから登録してください。',
        ].join('\n'),
      },
    },
  );

  return {
    type: 'home',
    blocks,
  };
}

/**
 * カレンダー・通知先設定用のモーダル（Modal View）を構築する
 *
 * @param {object} params - モーダル構築パラメータ
 * @param {object | null} params.config - 現在の設定レコード（初期値表示用）
 * @param {boolean} [params.includeReminderChannel=false] - 通知先チャンネル選択を含めるか
 * @param {string} [params.privateMetadata=''] - 保存時に参照するメタデータ JSON
 * @returns {object} Slack views.open 用の view オブジェクト
 */
export function buildSettingsModal({ config, includeReminderChannel = false, privateMetadata = '' }) {
  const blocks = [
    {
      type: 'input',
      block_id: BLOCK_CALENDAR_ID,
      label: {
        type: 'plain_text',
        text: 'Google カレンダー ID',
      },
      element: {
        type: 'plain_text_input',
        action_id: INPUT_CALENDAR_ID,
        initial_value: config?.googleCalendarId || '',
        placeholder: {
          type: 'plain_text',
          text: '例: xxxx@group.calendar.google.com',
        },
      },
      hint: {
        type: 'plain_text',
        text: 'Google カレンダーの「設定と共有」→「カレンダーの統合」にある ID を入力してください。',
      },
    },
  ];

  if (includeReminderChannel) {
    const selectElement = {
      type: 'conversations_select',
      action_id: INPUT_REMINDER_CHANNEL,
      placeholder: {
        type: 'plain_text',
        text: 'リマインドを投稿するチャンネルを選択',
      },
      filter: {
        include: ['public', 'private'],
        exclude_bot_users: true,
      },
    };
    if (config?.reminderChannelId) {
      selectElement.initial_conversation = config.reminderChannelId;
    }

    blocks.push({
      type: 'input',
      block_id: BLOCK_REMINDER_CHANNEL,
      optional: true,
      label: {
        type: 'plain_text',
        text: 'リマインド通知先チャンネル',
      },
      element: selectElement,
    });
  }

  return {
    type: 'modal',
    callback_id: VIEW_SETTINGS_MODAL,
    private_metadata: privateMetadata,
    title: {
      type: 'plain_text',
      text: 'カレンダー連携設定',
    },
    submit: {
      type: 'plain_text',
      text: '保存する',
    },
    close: {
      type: 'plain_text',
      text: 'キャンセル',
    },
    blocks,
  };
}

/**
 * 通知先チャンネルのみを設定するモーダル（Modal View）を構築する
 * 共有カレンダー管理とリマインダー機能を併用する Bot（calendar-reminder-bot）で使用する
 *
 * @param {object} [params={}] - モーダル構築パラメータ
 * @param {object | null} [params.config=null] - 現在の設定レコード（初期値表示用）
 * @returns {object} Slack views.open 用の view オブジェクト
 */
export function buildReminderChannelModal({ config = null } = {}) {
  const selectElement = {
    type: 'conversations_select',
    action_id: INPUT_REMINDER_CHANNEL,
    placeholder: {
      type: 'plain_text',
      text: 'リマインド・外部通知を投稿するチャンネルを選択',
    },
    filter: {
      include: ['public', 'private'],
      exclude_bot_users: true,
    },
  };
  if (config?.reminderChannelId) {
    selectElement.initial_conversation = config.reminderChannelId;
  }

  return {
    type: 'modal',
    callback_id: VIEW_REMINDER_CHANNEL_MODAL,
    title: {
      type: 'plain_text',
      text: '通知先チャンネル設定',
    },
    submit: {
      type: 'plain_text',
      text: '保存する',
    },
    close: {
      type: 'plain_text',
      text: 'キャンセル',
    },
    blocks: [
      {
        type: 'input',
        block_id: BLOCK_REMINDER_CHANNEL,
        optional: true,
        label: {
          type: 'plain_text',
          text: 'リマインド・外部通知の投稿先チャンネル',
        },
        element: selectElement,
        hint: {
          type: 'plain_text',
          text: 'プライベートチャンネルに投稿する場合は、事前にチャンネルへこのアプリを招待してください。',
        },
      },
    ],
  };
}

/**
 * 共有カレンダーの追加・編集モーダル（Modal View）を構築する
 * 追加時はカレンダーIDの入力欄を出し、編集時はカレンダーIDを表示のみにする（ID は変更不可）
 *
 * @param {object} [params={}] - モーダルの初期値
 * @param {object | null} [params.calendar=null] - 編集対象の共有カレンダー登録（googleCalendarId / label / isDefault / isRegistrationTarget / isReminderTarget）
 * @param {string} [params.mode='add'] - 'add'（追加）または 'edit'（編集）
 * @returns {object} Slack views.open 用の view オブジェクト
 */
export function buildSharedCalendarModal({ calendar = null, mode = 'add' }) {
  const isEdit = mode === 'edit';
  const blocks = [];
  if (isEdit) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `カレンダーID: \`${calendar?.googleCalendarId ?? ''}\``,
      },
    });
  } else {
    blocks.push({
      type: 'input',
      block_id: BLOCK_SHARED_CALENDAR_ID,
      label: {
        type: 'plain_text',
        text: 'Google カレンダーID',
      },
      element: {
        type: 'plain_text_input',
        action_id: INPUT_SHARED_CALENDAR_ID,
        placeholder: {
          type: 'plain_text',
          text: '例: xxxxxxxx@group.calendar.google.com',
        },
      },
    });
  }
  const defaultOption = {
    text: { type: 'plain_text', text: '既定のカレンダーにする' },
    value: 'is_default',
  };
  const registrationOption = {
    text: { type: 'plain_text', text: '予定追加対象（message-calendar-bot 用）' },
    value: PURPOSE_VALUE_REGISTRATION,
  };
  const reminderOption = {
    text: { type: 'plain_text', text: 'リマインド対象（calendar-reminder-bot 用）' },
    value: PURPOSE_VALUE_REMINDER,
  };
  // 新規追加時は両方 ON、編集時は保存されているフラグを初期値にする
  const initialPurposeOptions = [];
  if (calendar?.isRegistrationTarget !== false) {
    initialPurposeOptions.push(registrationOption);
  }
  if (calendar?.isReminderTarget !== false) {
    initialPurposeOptions.push(reminderOption);
  }

  blocks.push(
    {
      type: 'input',
      block_id: BLOCK_SHARED_CALENDAR_LABEL,
      optional: true,
      label: {
        type: 'plain_text',
        text: '表示名（任意）',
      },
      element: {
        type: 'plain_text_input',
        action_id: INPUT_SHARED_CALENDAR_LABEL,
        initial_value: calendar?.label || '',
        placeholder: {
          type: 'plain_text',
          text: '例: 全体行事',
        },
      },
    },
    {
      type: 'input',
      block_id: BLOCK_SHARED_CALENDAR_PURPOSE,
      optional: true,
      label: {
        type: 'plain_text',
        text: '用途設定',
      },
      element: {
        type: 'checkboxes',
        action_id: INPUT_SHARED_CALENDAR_PURPOSE,
        options: [registrationOption, reminderOption],
        ...(initialPurposeOptions.length > 0 ? { initial_options: initialPurposeOptions } : {}),
      },
    },
    {
      type: 'input',
      block_id: BLOCK_SHARED_CALENDAR_DEFAULT,
      optional: true,
      label: {
        type: 'plain_text',
        text: '既定のカレンダー',
      },
      element: {
        type: 'checkboxes',
        action_id: INPUT_SHARED_CALENDAR_DEFAULT,
        options: [defaultOption],
        ...(calendar?.isDefault ? { initial_options: [defaultOption] } : {}),
      },
    },
  );

  return {
    type: 'modal',
    callback_id: VIEW_SHARED_CALENDAR_MODAL,
    private_metadata: JSON.stringify({ mode: isEdit ? 'edit' : 'add', calendarId: calendar?.googleCalendarId ?? '' }),
    title: {
      type: 'plain_text',
      text: isEdit ? '共有カレンダーを編集' : '共有カレンダーを追加',
    },
    submit: {
      type: 'plain_text',
      text: '保存する',
    },
    close: {
      type: 'plain_text',
      text: 'キャンセル',
    },
    blocks,
  };
}

/**
 * ホームタブを最新の設定内容で再描画する内部ヘルパー
 */
async function publishHomeView({
  client,
  userId,
  workspaceId,
  appName,
  includeReminderOptions,
  getConfigFn,
  env,
  includeSharedCalendars = false,
  getWorkspaceCalendarRowsFn,
  getReminderCalendarsFn,
  getEventsForDateByCalendarIdsFn,
  selectedDate = null,
  defaultDate = null,
}) {
  const config = await getConfigFn(workspaceId);
  // 共有カレンダー欄を表示する Bot では、ワークスペースの共有カレンダー行も一緒に取得する
  const sharedCalendars = includeSharedCalendars ? await getWorkspaceCalendarRowsFn(workspaceId) : [];

  let resolvedSelectedDate = null;
  let scheduleEvents = null;
  let scheduleError = null;
  let hasReminderCalendars = true;

  // リマインダー機能有効時は、App Home 上へ選択日の集約予定を描画する（失敗しても設定画面自体は必ず表示する）
  if (includeReminderOptions) {
    resolvedSelectedDate = selectedDate || formatJstDateString(defaultDate ?? new Date());
    try {
      const reminderCalendars = await getReminderCalendarsFn(workspaceId);
      if (reminderCalendars.length === 0) {
        hasReminderCalendars = false;
        scheduleEvents = [];
      } else {
        const result = await getEventsForDateByCalendarIdsFn(reminderCalendars, resolvedSelectedDate, { env });
        scheduleEvents = result?.events ?? [];
        if (Array.isArray(result?.errors) && result.errors.length > 0 && scheduleEvents.length === 0) {
          scheduleError = result.errors.map((err) => `${err.label}: ${err.message}`).join(' / ');
        }
      }
    } catch (error) {
      scheduleError = error.message;
    }
  }

  const view = buildAppHomeView({
    appName,
    userId,
    config,
    serviceAccountEmail: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    includeReminderOptions,
    sharedCalendars,
    includeSharedCalendars,
    selectedDate: resolvedSelectedDate,
    scheduleEvents,
    scheduleError,
    hasReminderCalendars,
  });

  await client.views.publish({
    user_id: userId,
    view,
  });
}

/**
 * 3つのアプリで共通利用できる GUI セットアップ用リスナーを一括登録する
 *
 * @param {import('@slack/bolt').App} app - Slack Bolt App インスタンス
 * @param {object} config - アプリ固有設定
 * @param {string} config.appName - アプリ識別名
 * @param {boolean} [config.includeReminderOptions=false] - リマインダーBot向けボタン・チャンネル設定・App Home 予定確認を有効にするか
 * @param {boolean} [config.includeSharedCalendars=false] - 共有カレンダー（ワークスペース共通のカレンダー）管理 UI を有効にするか
 * @param {object} [options={}] - テスト時の DI 用オプション
 */
export function registerSetupUiListeners(
  app,
  { appName, includeReminderOptions = false, includeSharedCalendars = false },
  options = {},
) {
  const getConfigFn = options.getWorkspaceCalendarConfig ?? getWorkspaceCalendarConfig;
  const saveConfigFn = options.upsertWorkspaceCalendarConfig ?? upsertWorkspaceCalendarConfig;
  const getEventsFn = options.getUpcomingEvents ?? getUpcomingEvents;
  const hasCustomGetEventsFn = Boolean(options.getUpcomingEvents);
  const fetchCalendarInfoFn = options.fetchCalendarInfo ?? fetchCalendarInfo;
  const getWorkspaceCalendarRowsFn = options.getWorkspaceCalendarRows ?? getWorkspaceCalendarRows;
  const upsertWorkspaceCalendarFn = options.upsertWorkspaceCalendar ?? upsertWorkspaceCalendar;
  const deleteWorkspaceCalendarFn = options.deleteWorkspaceCalendar ?? deleteWorkspaceCalendar;
  const getReminderCalendarsFn = options.getReminderCalendars ?? getReminderCalendars;
  const getEventsForDateByCalendarIdsFn = options.getEventsForDateByCalendarIds ?? getEventsForDateByCalendarIds;
  const env = options.env ?? process.env;
  const getDefaultDate = () => options.targetDate ?? new Date();

  const renderHome = ({ client, userId, workspaceId, selectedDate = null }) =>
    publishHomeView({
      client,
      userId,
      workspaceId,
      appName,
      includeReminderOptions,
      getConfigFn,
      env,
      includeSharedCalendars,
      getWorkspaceCalendarRowsFn,
      getReminderCalendarsFn,
      getEventsForDateByCalendarIdsFn,
      selectedDate,
      defaultDate: getDefaultDate(),
    });

  // 1. アプリのホームタブを開いたときの設定ダッシュボード表示
  app.event('app_home_opened', async ({ event, context, body, client, logger }) => {
    try {
      if (event?.tab !== 'home') {
        return;
      }
      const workspaceId = context?.teamId ?? body?.team_id;
      await renderHome({ client, userId: event.user, workspaceId });
    } catch (error) {
      logger.error(error);
    }
  });

  // 2. 「⚙️ カレンダー・通知先を設定する」ボタン押下時のモーダル表示
  //    共有カレンダー管理を使う Bot では、旧単一設定のモーダルではなく共有カレンダー追加モーダルを開く
  //    （インストール直後の DM の「初期設定をはじめる」ボタンもここに来るため）
  app.action(ACTION_OPEN_SETTINGS, async ({ ack, body, context, client, logger }) => {
    try {
      // 3秒以内の ack() を最優先で実行
      await ack();

      if (includeSharedCalendars) {
        await client.views.open({
          trigger_id: body.trigger_id,
          view: buildSharedCalendarModal({ mode: 'add' }),
        });
        return;
      }

      const workspaceId = context?.teamId ?? body?.team?.id;
      const config = await getConfigFn(workspaceId);
      const modal = buildSettingsModal({
        config,
        includeReminderChannel: includeReminderOptions,
        privateMetadata: JSON.stringify({ appName, includeReminderOptions }),
      });

      await client.views.open({
        trigger_id: body.trigger_id,
        view: modal,
      });
    } catch (error) {
      logger.error(error);
    }
  });

  // 3. モーダル「保存する」送信時の DB 保存＆ホーム画面自動更新
  app.view(VIEW_SETTINGS_MODAL, async ({ ack, body, view, context, client, logger }) => {
    try {
      await ack();

      const workspaceId = context?.teamId ?? body?.team?.id;
      const userId = body?.user?.id;
      const values = view?.state?.values ?? {};

      const calendarId = values[BLOCK_CALENDAR_ID]?.[INPUT_CALENDAR_ID]?.value?.trim();
      const reminderChannelId = values[BLOCK_REMINDER_CHANNEL]?.[INPUT_REMINDER_CHANNEL]?.selected_conversation;

      const updatePayload = {
        googleCalendarId: calendarId,
        updatedByUserId: userId,
      };
      if (includeReminderOptions) {
        updatePayload.reminderChannelId = reminderChannelId ?? null;
      }

      await saveConfigFn(workspaceId, updatePayload);

      // 保存後すぐにホーム画面を最新化してユーザーに反映を見せる
      if (userId) {
        await renderHome({ client, userId, workspaceId });
      }
    } catch (error) {
      logger.error(error);
    }
  });

  // 3-2. 通知先チャンネル専用モーダルの表示・保存（共有カレンダー管理＋リマインダー併用時）
  if (includeSharedCalendars && includeReminderOptions) {
    app.action(ACTION_OPEN_REMINDER_CHANNEL, async ({ ack, body, context, client, logger }) => {
      try {
        // 3秒以内の ack() を最優先で実行
        await ack();

        const workspaceId = context?.teamId ?? body?.team?.id;
        const config = await getConfigFn(workspaceId);
        await client.views.open({
          trigger_id: body.trigger_id,
          view: buildReminderChannelModal({ config }),
        });
      } catch (error) {
        logger.error(error);
      }
    });

    app.view(VIEW_REMINDER_CHANNEL_MODAL, async ({ ack, body, view, context, client, logger }) => {
      try {
        await ack();

        const workspaceId = context?.teamId ?? body?.team?.id;
        const userId = body?.user?.id;
        const values = view?.state?.values ?? {};
        const reminderChannelId =
          values[BLOCK_REMINDER_CHANNEL]?.[INPUT_REMINDER_CHANNEL]?.selected_conversation ?? null;

        await saveConfigFn(workspaceId, {
          reminderChannelId,
          updatedByUserId: userId,
        });

        if (userId) {
          await renderHome({ client, userId, workspaceId });
        }
      } catch (error) {
        logger.error(error);
      }
    });
  }

  // 4. 共有カレンダーの追加・編集・削除（message-calendar-bot / calendar-reminder-bot 共用）
  if (includeSharedCalendars) {
    // 4-1. 「＋ 共有カレンダーを追加する」／「✏️ ○○ を編集」ボタン押下時のモーダル表示
    app.action(ACTION_OPEN_SHARED_CALENDAR, async ({ ack, body, context, client, logger }) => {
      try {
        // 3秒以内の ack() を最優先で実行
        await ack();

        const workspaceId = context?.teamId ?? body?.team?.id;
        const parsed = parseButtonValue(body?.actions?.[0]?.value ?? '');
        const mode = parsed?.mode === 'edit' ? 'edit' : 'add';
        let calendar = null;
        if (mode === 'edit' && parsed?.calendarId) {
          const rows = await getWorkspaceCalendarRowsFn(workspaceId);
          calendar = rows.find((row) => row.googleCalendarId === parsed.calendarId) ?? null;
        }
        const modal = buildSharedCalendarModal({ calendar, mode });

        await client.views.open({
          trigger_id: body.trigger_id,
          view: modal,
        });
      } catch (error) {
        logger.error(error);
      }
    });

    // 4-2. 共有カレンダーモーダル「保存する」送信時の検証・保存・ホーム画面自動更新
    app.view(VIEW_SHARED_CALENDAR_MODAL, async ({ ack, body, view, context, client, logger }) => {
      try {
        const workspaceId = context?.teamId ?? body?.team?.id;
        const userId = body?.user?.id;
        const values = view?.state?.values ?? {};
        const metadata = parseButtonValue(view?.private_metadata ?? '') ?? {};
        const mode = metadata.mode === 'edit' ? 'edit' : 'add';

        // 編集時はカレンダーIDがモーダルの入力欄に無いため private_metadata から取り出す
        const calendarId =
          mode === 'edit'
            ? metadata.calendarId
            : values[BLOCK_SHARED_CALENDAR_ID]?.[INPUT_SHARED_CALENDAR_ID]?.value?.trim();
        const labelInput = values[BLOCK_SHARED_CALENDAR_LABEL]?.[INPUT_SHARED_CALENDAR_LABEL]?.value?.trim();
        const selectedOptions =
          values[BLOCK_SHARED_CALENDAR_DEFAULT]?.[INPUT_SHARED_CALENDAR_DEFAULT]?.selected_options ?? [];
        const isDefault = selectedOptions.length > 0;

        // 用途設定チェックボックスの読み取り（ブロック未送信時は後方互換のため両方 true）
        const purposeBlock = values[BLOCK_SHARED_CALENDAR_PURPOSE]?.[INPUT_SHARED_CALENDAR_PURPOSE];
        const selectedPurposes = new Set((purposeBlock?.selected_options ?? []).map((opt) => opt.value));
        const isRegistrationTarget = purposeBlock ? selectedPurposes.has(PURPOSE_VALUE_REGISTRATION) : true;
        const isReminderTarget = purposeBlock ? selectedPurposes.has(PURPOSE_VALUE_REMINDER) : true;

        // モーダル内のエラー表示は ack() の response_action で行うため、検証は ack() の前に行う
        if (!calendarId) {
          await ack({
            response_action: 'errors',
            errors: { [BLOCK_SHARED_CALENDAR_ID]: 'Google カレンダーIDを入力してください。' },
          });
          return;
        }

        // 追加時は保存前に Google 側へ実際にアクセスできるか確認する（ID の誤り・未共有をここで検出する）
        // 編集時は ID が変わらないため確認を省略する
        let label = labelInput;
        if (mode === 'add') {
          let calendarInfo = null;
          try {
            calendarInfo = await fetchCalendarInfoFn(calendarId, { env });
          } catch (error) {
            await ack({
              response_action: 'errors',
              errors: { [BLOCK_SHARED_CALENDAR_ID]: error.message },
            });
            return;
          }
          // 表示名が空の場合は Google カレンダーの名前を使う
          if (!label) {
            label = calendarInfo?.summary ?? calendarId;
          }
        }

        await ack();

        // 保存に失敗してもモーダルは既に閉じているため、失敗をユーザーへ DM で知らせる（無言にしない）
        try {
          await upsertWorkspaceCalendarFn(workspaceId, {
            googleCalendarId: calendarId,
            label,
            isDefault,
            isRegistrationTarget,
            isReminderTarget,
          });
        } catch (error) {
          logger.error(error);
          if (userId) {
            try {
              await client.chat.postMessage({
                channel: userId,
                text: `共有カレンダーの保存に失敗しました。${error.message}`,
              });
            } catch (notifyError) {
              logger.error(notifyError);
            }
          }
          return;
        }

        // 保存後すぐにホーム画面を最新化してユーザーに反映を見せる
        if (userId) {
          await renderHome({ client, userId, workspaceId });
        }
      } catch (error) {
        logger.error(error);
      }
    });

    // 4-3. 「🗑️ ○○ を削除」ボタン押下時の共有カレンダー解除（確認ダイアログで了承済みのものだけ届く）
    app.action(ACTION_DELETE_SHARED_CALENDAR, async ({ ack, body, context, client, logger }) => {
      try {
        // 3秒以内の ack() を最優先で実行
        await ack();

        const workspaceId = context?.teamId ?? body?.team?.id;
        const userId = body?.user?.id;
        const parsed = parseButtonValue(body?.actions?.[0]?.value ?? '');
        const calendarId = parsed?.calendarId;
        if (!calendarId) {
          return;
        }
        // DM の文面用に削除前の表示名を控えておく
        const rows = await getWorkspaceCalendarRowsFn(workspaceId);
        const target = rows.find((row) => row.googleCalendarId === calendarId);
        const label = target?.label ?? calendarId;
        await deleteWorkspaceCalendarFn(workspaceId, calendarId);

        if (userId) {
          await renderHome({ client, userId, workspaceId });

          // 削除したことを DM で知らせる（失敗してもホーム画面の更新自体は済んでいるので隔離する）
          try {
            await client.chat.postMessage({
              channel: userId,
              text: `共有カレンダー「${label}」を削除しました。Google カレンダー自体は削除されていません。`,
            });
          } catch (notifyError) {
            logger.error(notifyError);
          }
        }
      } catch (error) {
        logger.error(error);
      }
    });
  }

  // 5. 「📅 今日の予定を今すぐ確認」および App Home 日付指定予定確認（calendar-reminder-bot 用）
  if (includeReminderOptions) {
    // 5-1. App Home Datepicker での日付変更
    app.action(ACTION_SELECT_SCHEDULE_DATE, async ({ ack, body, context, client, logger }) => {
      try {
        await ack();

        const workspaceId = context?.teamId ?? body?.team?.id;
        const userId = body?.user?.id;
        const selectedDate = body?.actions?.[0]?.selected_date;
        if (userId && selectedDate) {
          await renderHome({ client, userId, workspaceId, selectedDate });
        }
      } catch (error) {
        logger.error(error);
      }
    });

    // 5-2. App Home「◀ 前日」「今日」「翌日 ▶」ボタンでの日付切替
    const handleShiftDate = async ({ ack, body, context, client, logger }) => {
      try {
        await ack();

        const workspaceId = context?.teamId ?? body?.team?.id;
        const userId = body?.user?.id;
        const parsed = parseButtonValue(body?.actions?.[0]?.value ?? '');
        const selectedDate =
          parsed?.mode === 'today' ? formatJstDateString(getDefaultDate()) : (parsed?.targetDate ?? null);
        if (userId) {
          await renderHome({ client, userId, workspaceId, selectedDate });
        }
      } catch (error) {
        logger.error(error);
      }
    };
    app.action(ACTION_SHIFT_SCHEDULE_DATE_PREV, handleShiftDate);
    app.action(ACTION_SHIFT_SCHEDULE_DATE_TODAY, handleShiftDate);
    app.action(ACTION_SHIFT_SCHEDULE_DATE_NEXT, handleShiftDate);

    // 5-3. 「📅 今日の予定を今すぐ確認」ボタン押下時の DM 通知
    app.action(ACTION_CHECK_TODAY, async ({ ack, body, context, client, logger }) => {
      try {
        await ack();

        const workspaceId = context?.teamId ?? body?.team?.id;
        const userId = body?.user?.id;
        const targetDate = getDefaultDate();

        let events;
        if (hasCustomGetEventsFn) {
          events = await getEventsFn(workspaceId, targetDate);
        } else {
          const reminderCalendars = await getReminderCalendarsFn(workspaceId);
          const result = await getEventsForDateByCalendarIdsFn(reminderCalendars, targetDate, { env });
          events = result?.events ?? [];
        }
        const text = formatReminderMessage(events, targetDate);

        if (userId) {
          await client.chat.postMessage({
            channel: userId,
            text,
          });
        }
      } catch (error) {
        logger.error(error);
        const userId = body?.user?.id;
        if (userId && client?.chat?.postMessage) {
          try {
            await client.chat.postMessage({
              channel: userId,
              text: `⚠️ 予定の取得中にエラーが発生しました: ${error.message}`,
            });
          } catch (notifyError) {
            logger.error(notifyError);
          }
        }
      }
    });
  }
}

/**
 * OAuth インストール成功時にインストールしたユーザー宛てへ初期設定案内 DM を送信する（案2）
 * 送信に失敗しても OAuth インストール完了フロー自体は止めないよう例外を隔離する
 *
 * @param {object} params - 送信パラメータ
 * @param {object} params.installation - Slack OAuth インストール結果
 * @param {string} params.appName - アプリ識別名
 * @param {Function} [params.fetchFn=fetch] - DI用 fetch 関数
 */
export async function sendWelcomeSetupDm({ installation, appName, fetchFn = fetch }) {
  const botToken = installation?.bot?.token;
  const userId = installation?.user?.id;

  if (!botToken || !userId) {
    return;
  }

  try {
    const response = await fetchFn('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${botToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel: userId,
        text: `${appName} のインストールありがとうございます！下のボタンから初期設定を行ってください。`,
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `🎉 *${appName}* のインストールありがとうございます！\n最初に連携する Google カレンダーの設定を行いましょう。下のボタンまたはアプリの「ホーム」タブからいつでも設定・確認できます。`,
            },
          },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                text: {
                  type: 'plain_text',
                  text: '⚙️ 初期設定をはじめる',
                  emoji: true,
                },
                style: 'primary',
                action_id: ACTION_OPEN_SETTINGS,
              },
            ],
          },
        ],
      }),
    });

    if (!response.ok) {
      console.warn(`Welcome DM failed (${appName}): HTTP ${response.status}`);
    }
  } catch (error) {
    console.warn(`Welcome DM skipped (${appName}):`, error.message);
  }
}
