import {
  deleteWorkspaceCalendar,
  fetchCalendarInfo,
  formatJstDateString,
  getEventsForDateByCalendarIds,
  getReminderCalendars,
  getWorkspaceCalendarConfig,
  getWorkspaceCalendarRows,
  upsertWorkspaceCalendar,
  upsertWorkspaceCalendarConfig,
} from './google-calendar.js';

export const ACTION_OPEN_SETTINGS = 'open_calendar_settings_modal';
export const VIEW_SETTINGS_MODAL = 'save_calendar_settings_modal';
// Bot 別カレンダー管理用
export const ACTION_OPEN_CALENDAR_MANAGER = 'open_calendar_manager_modal';
export const ACTION_OPEN_SHARED_CALENDAR = 'open_shared_calendar_modal';
export const ACTION_DELETE_SHARED_CALENDAR = 'delete_shared_calendar';
export const VIEW_SHARED_CALENDAR_MODAL = 'save_shared_calendar_modal';
// Bot 別カレンダー管理と併用するリマインド通知先チャンネル設定用
export const ACTION_OPEN_REMINDER_CHANNEL = 'open_reminder_channel_modal';
export const VIEW_REMINDER_CHANNEL_MODAL = 'save_reminder_channel_modal';
// App Home 上の日付指定予定確認 UI（REM-07）用
export const ACTION_SELECT_SCHEDULE_DATE = 'select_home_schedule_date';

// 各 Bot でサービスアカウントのメールアドレスを呼び出すスラッシュコマンドの既定名
export const SERVICE_ACCOUNT_COMMAND_BY_APP = {
  'message-calendar-bot': '/mc-email',
  'calendar-reminder-bot': '/cr-email',
};

/**
 * サービスアカウントのメールアドレスが表示可能な有効値か判定する
 * 未設定・空文字・YOUR_ プレースホルダーの場合は false を返す
 *
 * @param {string | undefined} email - 検証対象のメールアドレス
 * @returns {boolean} 有効なメールアドレスであれば true
 */
const isValidServiceAccountEmail = (email) => {
  if (!email || typeof email !== 'string') {
    return false;
  }
  const trimmed = email.trim();
  return Boolean(trimmed) && !trimmed.includes('YOUR_');
};

/**
 * サービスアカウントのメールアドレスを Slack mrkdwn 表示用へ整形する
 * 未設定時は管理者に環境変数設定を促す案内文を返す
 *
 * @param {string | undefined} serviceAccountEmail - サービスアカウントのメールアドレス
 * @returns {string} Slack mrkdwn 形式の文字列
 */
const formatServiceAccountEmail = (serviceAccountEmail) =>
  isValidServiceAccountEmail(serviceAccountEmail)
    ? `\`${serviceAccountEmail.trim()}\``
    : '_（管理者の環境変数 GOOGLE_SERVICE_ACCOUNT_EMAIL が未設定です）_';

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
      const locationTag = event?.location ? ` （場所: ${event.location}）` : '';
      return `• ${timeLabel} ${title}${locationTag}`;
    })
    .join('\n');
};

/**
 * アプリホームタブ（Home View）の Block Kit JSON を構築する
 * 日常利用時の画面をシンプルに保つため、事前準備手順やサービスアカウントは含めず設定状況と操作ボタンのみを表示する
 *
 * @param {object} params - 画面構築パラメータ
 * @param {object | null} params.config - DB から取得したワークスペース設定
 * @param {boolean} [params.includeReminderOptions=false] - リマインダー関連の表示・ボタンを含めるか
 * @param {Array<object>} [params.sharedCalendars=[]] - 対象 Bot のカレンダー一覧（googleCalendarId / label / isDefault）
 * @param {boolean} [params.includeSharedCalendars=false] - Bot 別カレンダー管理の表示・ボタンを含めるか
 * @param {string | null} [params.selectedDate=null] - App Home 日付指定予定確認で選択中の日付（YYYY-MM-DD）
 * @param {Array<object> | null} [params.scheduleEvents=null] - 選択日の集約予定配列
 * @param {string | null} [params.scheduleError=null] - 予定取得時のエラーメッセージ
 * @param {boolean} [params.hasReminderCalendars=true] - リマインド対象カレンダーが1件以上あるか
 * @returns {object} Slack views.publish 用の view オブジェクト
 */
export function buildAppHomeView({
  config,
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

  // 旧単一カレンダー設定の表示は、Bot 別カレンダー管理を使う Bot では出さない
  // （Bot 別カレンダー欄が設定の正となるため、旧設定がフォールバックに見えて紛らわしい）
  const statusLines = [];
  if (!includeSharedCalendars) {
    statusLines.push(`• *連携中の Google カレンダーID*: ${calendarText}`);
  }
  if (includeReminderOptions) {
    statusLines.push(`• *リマインド通知先チャンネル*: ${channelText}`);
  }

  const actionElements = [];
  // Bot 別カレンダー管理を使わない Bot は旧単一設定モーダルを表示し、
  // Bot 別カレンダー管理＋リマインドの両方を使う Bot は通知先チャンネル専用モーダルを表示する
  if (!includeSharedCalendars) {
    actionElements.push({
      type: 'button',
      text: {
        type: 'plain_text',
        text: 'カレンダー・通知先を設定する',
      },
      style: 'primary',
      action_id: ACTION_OPEN_SETTINGS,
    });
  } else if (includeReminderOptions) {
    actionElements.push({
      type: 'button',
      text: {
        type: 'plain_text',
        text: '通知先チャンネルを設定する',
      },
      style: 'primary',
      action_id: ACTION_OPEN_REMINDER_CHANNEL,
    });
  }

  const blocks = [];

  // App Home 上での日付指定予定確認セクション（REM-07: calendar-reminder-bot 用）
  // ホームタブを開いてすぐに予定を確認できるよう、設定欄より上（最上部）に配置する
  if (includeReminderOptions) {
    const displayDate = selectedDate || formatJstDateString();

    let scheduleBody;
    if (scheduleError) {
      scheduleBody = `⚠️ 予定の取得中にエラーが発生しました: ${scheduleError}`;
    } else if (!hasReminderCalendars) {
      scheduleBody = '_リマインド対象カレンダーが設定されていません。下の「設定」からカレンダーを追加してください。_';
    } else if (Array.isArray(scheduleEvents)) {
      scheduleBody = formatHomeScheduleLines(scheduleEvents);
    } else {
      scheduleBody = '_日付を選択すると予定が表示されます。_';
    }

    blocks.push(
      {
        type: 'header',
        text: {
          type: 'plain_text',
          text: `予定の確認（${displayDate}）`,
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
        ],
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: scheduleBody,
        },
      },
      { type: 'divider' },
    );
  }

  // calendar-reminder-bot では「予定の確認」と「設定」の 2 セクション構成とし、
  // 通知先チャンネルとリマインド対象カレンダーを「設定」セクション内へまとめる
  const isGroupedReminderSettings = includeReminderOptions && includeSharedCalendars;
  if (isGroupedReminderSettings) {
    blocks.push({
      type: 'header',
      text: {
        type: 'plain_text',
        text: '設定',
      },
    });
  }

  // 設定状況が1件も無い Bot（message-calendar-bot）ではこの欄自体を出さない
  if (statusLines.length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: isGroupedReminderSettings ? statusLines.join('\n') : `*現在の設定状況*\n${statusLines.join('\n')}`,
      },
    });
  }
  if (actionElements.length > 0) {
    blocks.push({
      type: 'actions',
      elements: actionElements,
    });
  }

  // Bot 別のカレンダー管理欄（UI トンマナ・配置を揃えたまま Bot ごとに独立して管理する）
  // message-calendar-bot は「予定追加用カレンダー」、calendar-reminder-bot は「リマインド対象カレンダー」を表示する
  if (includeSharedCalendars) {
    const sectionTitle = includeReminderOptions ? 'リマインド対象カレンダー' : '予定追加用カレンダー';
    // calendar-reminder-bot では同じ「設定」セクション内に並べるため区切り線を入れない
    if (!isGroupedReminderSettings && blocks.length > 0) {
      blocks.push({ type: 'divider' });
    }
    if (sharedCalendars.length > 0) {
      const lines = sharedCalendars.map((cal) =>
        includeReminderOptions ? `• ${cal.label}` : `• ${cal.label}${cal.isDefault ? ' ★既定' : ''}`,
      );
      let footer;
      if (includeReminderOptions) {
        footer = '登録されているカレンダーの予定が定期リマインド・上の「予定の確認」に表示されます。';
      } else {
        const defaultCalendar = sharedCalendars.find((cal) => cal.isDefault);
        footer = defaultCalendar
          ? `★既定の「${defaultCalendar.label}」には、📅 を付けた予定が選ばずに自動で登録されます。`
          : '📅 を付けた予定は上記のカレンダーへ登録されます（複数ある場合は選べます）。';
      }
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*${sectionTitle}*\n${lines.join('\n')}\n${footer}`,
        },
      });
    } else {
      const emptyText = includeReminderOptions
        ? `*${sectionTitle}*\n未登録（下のボタンから追加してください）`
        : `*${sectionTitle}*\n未登録（下のボタンから追加してください。追加しないと 📅 を付けても登録できません）`;
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: emptyText,
        },
      });
    }
    // カレンダーが増えてもホームタブが縦長にならないよう、編集・追加・削除は一覧モーダルへ集約する
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'カレンダー設定の編集' },
          style: 'primary',
          action_id: ACTION_OPEN_CALENDAR_MANAGER,
        },
      ],
    });
  }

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
 * Bot 別カレンダー管理とリマインダー機能を併用する Bot（calendar-reminder-bot）で使用する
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
 * カレンダー設定の一覧モーダル（1階層目）を構築する
 * 各カレンダーの「編集」ボタンおよび「＋ 新規カレンダーを追加」ボタンから 2 階層目モーダルへ遷移する
 *
 * @param {object} [params={}] - モーダル構築パラメータ
 * @param {Array<object>} [params.calendars=[]] - 登録済みカレンダー一覧
 * @param {boolean} [params.includeDefaultOption=true] - 既定マーク（★既定）を表示するか（message-calendar-bot のみ true）
 * @returns {object} Slack views.open / views.update 用の view オブジェクト
 */
export function buildCalendarManagerModal({ calendars = [], includeDefaultOption = true } = {}) {
  const blocks = [];

  if (calendars.length > 0) {
    for (const cal of calendars) {
      const defaultMark = includeDefaultOption && cal.isDefault ? ' ★既定' : '';
      blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `• ${cal.label}${defaultMark}`,
        },
        accessory: {
          type: 'button',
          text: { type: 'plain_text', text: '編集' },
          action_id: ACTION_OPEN_SHARED_CALENDAR,
          value: JSON.stringify({ mode: 'edit', calendarId: cal.googleCalendarId }),
        },
      });
    }
  } else {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: 'カレンダーはまだ登録されていません。下のボタンから追加してください。',
      },
    });
  }

  blocks.push(
    { type: 'divider' },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: '＋ 新規カレンダーを追加' },
          style: 'primary',
          action_id: ACTION_OPEN_SHARED_CALENDAR,
          value: JSON.stringify({ mode: 'add' }),
        },
      ],
    },
  );

  return {
    type: 'modal',
    title: {
      type: 'plain_text',
      text: 'カレンダー設定',
    },
    close: {
      type: 'plain_text',
      text: '閉じる',
    },
    blocks,
  };
}

/**
 * カレンダーの追加・編集モーダル（2階層目・Modal View）を構築する
 * 追加時はカレンダーIDの入力欄を出し、編集時はカレンダーIDを表示のみにする（ID は変更不可）
 *
 * @param {object} [params={}] - モーダルの初期値
 * @param {object | null} [params.calendar=null] - 編集対象のカレンダー登録（googleCalendarId / label / isDefault）
 * @param {string} [params.mode='add'] - 'add'（追加）または 'edit'（編集）
 * @param {boolean} [params.includeDefaultOption=true] - 「既定のカレンダー」チェックボックスを表示するか（message-calendar-bot のみ true）
 * @param {string | null} [params.parentViewId=null] - 1階層目の一覧モーダルID（保存・削除後に最新化するため）
 * @returns {object} Slack views.open / views.push 用の view オブジェクト
 */
export function buildSharedCalendarModal({
  calendar = null,
  mode = 'add',
  includeDefaultOption = true,
  parentViewId = null,
}) {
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

  blocks.push({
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
  });

  if (includeDefaultOption) {
    const defaultOption = {
      text: { type: 'plain_text', text: '既定のカレンダーにする' },
      value: 'is_default',
    };
    blocks.push({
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
    });
  }

  // 編集モーダル内にはカレンダー削除ボタンを配置する（確認ダイアログ付き）
  if (isEdit && calendar?.googleCalendarId) {
    const displayLabel = calendar.label || calendar.googleCalendarId;
    blocks.push(
      { type: 'divider' },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'このカレンダーを削除' },
            style: 'danger',
            action_id: ACTION_DELETE_SHARED_CALENDAR,
            value: JSON.stringify({ calendarId: calendar.googleCalendarId }),
            confirm: {
              title: { type: 'plain_text', text: 'カレンダーを削除しますか？' },
              text: {
                type: 'plain_text',
                text: `「${displayLabel}」を削除します。Google カレンダー自体は削除されません。`,
              },
              confirm: { type: 'plain_text', text: '削除する' },
              deny: { type: 'plain_text', text: 'キャンセル' },
            },
          },
        ],
      },
    );
  }

  return {
    type: 'modal',
    callback_id: VIEW_SHARED_CALENDAR_MODAL,
    private_metadata: JSON.stringify({
      mode: isEdit ? 'edit' : 'add',
      calendarId: calendar?.googleCalendarId ?? '',
      parentViewId,
    }),
    title: {
      type: 'plain_text',
      text: isEdit ? 'カレンダーを編集' : 'カレンダーを追加',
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
  // Bot 別のカレンダー管理欄を表示する Bot では、その Bot 専用のカレンダー行のみを取得する
  const sharedCalendars = includeSharedCalendars
    ? await getWorkspaceCalendarRowsFn(workspaceId, undefined, { appName })
    : [];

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
    config,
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
 * サービスアカウントのメールアドレスを返すスラッシュコマンド用のエフェメラル応答を構築する
 * チャンネルを汚さないよう実行した本人にのみ表示する（response_type: 'ephemeral'）
 *
 * @param {object} params - 応答構築パラメータ
 * @param {string} [params.appName=''] - 対象の Slack アプリ名
 * @param {string | undefined} params.serviceAccountEmail - サービスアカウントのメールアドレス
 * @returns {{ response_type: 'ephemeral', text: string, blocks: Array<object> }} Slack コマンド応答ペイロード
 */
export function buildServiceAccountEmailResponse({ appName = '', serviceAccountEmail } = {}) {
  const hasEmail = isValidServiceAccountEmail(serviceAccountEmail);
  const formattedEmail = formatServiceAccountEmail(serviceAccountEmail);
  const permissionNote =
    appName === 'calendar-reminder-bot'
      ? '*「予定の変更」権限*（または「予定の表示（すべての予定の詳細）」権限）'
      : '*「予定の変更」権限*';

  const text = hasEmail
    ? `Google カレンダー共有用サービスアカウント: ${serviceAccountEmail.trim()}`
    : 'サービスアカウントのメールアドレス（GOOGLE_SERVICE_ACCOUNT_EMAIL）が未設定です。管理者へお問い合わせください。';

  const bodyLines = hasEmail
    ? [
        '*Google カレンダー共有用サービスアカウント*',
        formattedEmail,
        `Google カレンダーの「設定と共有」→「特定のユーザーやグループと共有する」に、上記アドレスを ${permissionNote} で追加してください。`,
      ]
    : [
        '*Google カレンダー共有用サービスアカウント*',
        formattedEmail,
        '管理者に環境変数 `GOOGLE_SERVICE_ACCOUNT_EMAIL` の設定を依頼してください。',
      ];

  return {
    response_type: 'ephemeral',
    text,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: bodyLines.join('\n'),
        },
      },
    ],
  };
}

/**
 * 3つのアプリで共通利用できる GUI セットアップ用リスナーを一括登録する
 *
 * @param {import('@slack/bolt').App} app - Slack Bolt App インスタンス
 * @param {object} config - アプリ固有設定
 * @param {string} config.appName - アプリ識別名
 * @param {boolean} [config.includeReminderOptions=false] - リマインダーBot向けボタン・チャンネル設定・App Home 予定確認を有効にするか
 * @param {boolean} [config.includeSharedCalendars=false] - Bot 別カレンダー管理 UI を有効にするか
 * @param {string | null} [config.serviceAccountCommand=null] - サービスアカウントのメールアドレスを表示するスラッシュコマンド名（例: '/mc-email'）
 * @param {object} [options={}] - テスト時の DI 用オプション
 */
export function registerSetupUiListeners(
  app,
  { appName, includeReminderOptions = false, includeSharedCalendars = false, serviceAccountCommand = null },
  options = {},
) {
  const getConfigFn = options.getWorkspaceCalendarConfig ?? getWorkspaceCalendarConfig;
  const saveConfigFn = options.upsertWorkspaceCalendarConfig ?? upsertWorkspaceCalendarConfig;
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
  //    Bot 別カレンダー管理を使う Bot では、旧単一設定のモーダルではなくカレンダー追加モーダルを開く
  //    （インストール直後の DM の「初期設定をはじめる」ボタンもここに来るため）
  app.action(ACTION_OPEN_SETTINGS, async ({ ack, body, context, client, logger }) => {
    try {
      // 3秒以内の ack() を最優先で実行
      await ack();

      if (includeSharedCalendars) {
        await client.views.open({
          trigger_id: body.trigger_id,
          view: buildSharedCalendarModal({ mode: 'add', includeDefaultOption: !includeReminderOptions }),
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

  // 3-2. 通知先チャンネル専用モーダルの表示・保存（Bot 別カレンダー管理＋リマインダー併用時）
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

  // 4. Bot 別カレンダーの追加・編集・削除（各 Bot の appName スコープで独立管理）
  if (includeSharedCalendars) {
    const includeDefaultOption = !includeReminderOptions;

    // 2階層目モーダルでの保存・削除後に、親（1階層目）の一覧モーダルも最新化するヘルパー
    const refreshParentManagerModal = async ({ client, parentViewId, workspaceId, logger }) => {
      if (!parentViewId || !client?.views?.update) {
        return;
      }
      try {
        const latestRows = await getWorkspaceCalendarRowsFn(workspaceId, undefined, { appName });
        await client.views.update({
          view_id: parentViewId,
          view: buildCalendarManagerModal({ calendars: latestRows, includeDefaultOption }),
        });
      } catch (updateError) {
        logger.error(updateError);
      }
    };

    // 4-0. 「カレンダー設定の編集」ボタン押下時の一覧モーダル（1階層目）表示
    app.action(ACTION_OPEN_CALENDAR_MANAGER, async ({ ack, body, context, client, logger }) => {
      try {
        // 3秒以内の ack() を最優先で実行
        await ack();

        const workspaceId = context?.teamId ?? body?.team?.id;
        const rows = await getWorkspaceCalendarRowsFn(workspaceId, undefined, { appName });
        await client.views.open({
          trigger_id: body.trigger_id,
          view: buildCalendarManagerModal({ calendars: rows, includeDefaultOption }),
        });
      } catch (error) {
        logger.error(error);
      }
    });

    // 4-1. 一覧モーダル内の「＋ 新規カレンダーを追加」／「編集」ボタン押下時の 2 階層目モーダル表示
    app.action(ACTION_OPEN_SHARED_CALENDAR, async ({ ack, body, context, client, logger }) => {
      try {
        // 3秒以内の ack() を最優先で実行
        await ack();

        const workspaceId = context?.teamId ?? body?.team?.id;
        const parsed = parseButtonValue(body?.actions?.[0]?.value ?? '');
        const mode = parsed?.mode === 'edit' ? 'edit' : 'add';
        // App Home の block_actions も body.view.id（type: 'home'）を含むため、モーダルからの遷移のみ parentViewId として扱う
        const parentViewId = body?.view?.type === 'modal' ? (body?.view?.id ?? null) : null;
        let calendar = null;
        if (mode === 'edit' && parsed?.calendarId) {
          const rows = await getWorkspaceCalendarRowsFn(workspaceId, undefined, { appName });
          calendar = rows.find((row) => row.googleCalendarId === parsed.calendarId) ?? null;
        }
        const modal = buildSharedCalendarModal({ calendar, mode, includeDefaultOption, parentViewId });

        // 1階層目モーダル内からの操作は views.push で重ね表示（「← 戻る」付き）し、それ以外は views.open を使用する
        if (parentViewId && client?.views?.push) {
          await client.views.push({
            trigger_id: body.trigger_id,
            view: modal,
          });
        } else {
          await client.views.open({
            trigger_id: body.trigger_id,
            view: modal,
          });
        }
      } catch (error) {
        logger.error(error);
      }
    });

    // 4-2. カレンダーモーダル「保存する」送信時の検証・保存・一覧モーダル＆ホーム画面自動更新
    app.view(VIEW_SHARED_CALENDAR_MODAL, async ({ ack, body, view, context, client, logger }) => {
      try {
        const workspaceId = context?.teamId ?? body?.team?.id;
        const userId = body?.user?.id;
        const values = view?.state?.values ?? {};
        const metadata = parseButtonValue(view?.private_metadata ?? '') ?? {};
        const mode = metadata.mode === 'edit' ? 'edit' : 'add';
        const parentViewId = metadata.parentViewId ?? view?.previous_view_id ?? null;

        // 編集時はカレンダーIDがモーダルの入力欄に無いため private_metadata から取り出す
        const calendarId =
          mode === 'edit'
            ? metadata.calendarId
            : values[BLOCK_SHARED_CALENDAR_ID]?.[INPUT_SHARED_CALENDAR_ID]?.value?.trim();
        const labelInput = values[BLOCK_SHARED_CALENDAR_LABEL]?.[INPUT_SHARED_CALENDAR_LABEL]?.value?.trim();
        const selectedOptions =
          values[BLOCK_SHARED_CALENDAR_DEFAULT]?.[INPUT_SHARED_CALENDAR_DEFAULT]?.selected_options ?? [];
        const isDefault = includeDefaultOption ? selectedOptions.length > 0 : false;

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
        } else if (!label) {
          // 編集時に表示名が空欄のまま保存された場合はカレンダーIDへフォールバックする
          label = calendarId;
        }

        await ack();

        // 保存に失敗してもモーダルは既に閉じているため、失敗をユーザーへ DM で知らせる（無言にしない）
        try {
          await upsertWorkspaceCalendarFn(workspaceId, {
            appName,
            googleCalendarId: calendarId,
            label,
            isDefault,
          });
        } catch (error) {
          logger.error(error);
          if (userId) {
            try {
              await client.chat.postMessage({
                channel: userId,
                text: `カレンダーの保存に失敗しました。${error.message}`,
              });
            } catch (notifyError) {
              logger.error(notifyError);
            }
          }
          return;
        }

        // 1階層目の一覧モーダルとホーム画面を最新化してユーザーに反映を見せる
        await refreshParentManagerModal({ client, parentViewId, workspaceId, logger });
        if (userId) {
          await renderHome({ client, userId, workspaceId });
        }
      } catch (error) {
        logger.error(error);
      }
    });

    // 4-3. 編集モーダル内の「このカレンダーを削除」ボタン押下時の削除処理（確認ダイアログで了承済みのものだけ届く）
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
        const viewMeta = parseButtonValue(body?.view?.private_metadata ?? '') ?? {};
        const parentViewId = viewMeta.parentViewId ?? body?.view?.previous_view_id ?? null;

        // DM・完了表示の文面用に削除前の表示名を控えておく
        const rows = await getWorkspaceCalendarRowsFn(workspaceId, undefined, { appName });
        const target = rows.find((row) => row.googleCalendarId === calendarId);
        const label = target?.label ?? calendarId;
        await deleteWorkspaceCalendarFn(workspaceId, calendarId, undefined, { appName });

        // 編集モーダル内から削除された場合は、開いたままの2階層目を完了表示へ切り替え、1階層目一覧も最新化する
        if (body?.view?.type === 'modal' && body?.view?.id && client?.views?.update) {
          try {
            await client.views.update({
              view_id: body.view.id,
              view: {
                type: 'modal',
                title: { type: 'plain_text', text: 'カレンダーを削除' },
                close: { type: 'plain_text', text: '閉じる' },
                blocks: [
                  {
                    type: 'section',
                    text: {
                      type: 'mrkdwn',
                      text: `カレンダー「${label}」を削除しました。Google カレンダー自体は削除されていません。`,
                    },
                  },
                ],
              },
            });
          } catch (updateError) {
            logger.error(updateError);
          }
        }
        await refreshParentManagerModal({ client, parentViewId, workspaceId, logger });

        if (userId) {
          await renderHome({ client, userId, workspaceId });

          // 削除したことを DM で知らせる（失敗してもホーム画面の更新自体は済んでいるので隔離する）
          try {
            await client.chat.postMessage({
              channel: userId,
              text: `カレンダー「${label}」を削除しました。Google カレンダー自体は削除されていません。`,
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

  // 5. App Home 日付指定予定確認（calendar-reminder-bot 用）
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
  }

  // 6. サービスアカウントのメールアドレス呼び出しスラッシュコマンド（カレンダー追加時の都度確認用）
  if (serviceAccountCommand) {
    app.command(serviceAccountCommand, async ({ ack, logger }) => {
      try {
        // 3秒以内の ack() でエフェメラル応答を即座に返す（チャンネルを汚さず、外部通信の失敗も防ぐ）
        const response = buildServiceAccountEmailResponse({
          appName,
          serviceAccountEmail: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        });
        await ack(response);
      } catch (error) {
        logger.error(error);
      }
    });
  }
}

/**
 * OAuth インストール直後に送信する初期設定案内 DM のペイロードを構築する
 * 導入者が手順に沿ってそのまま設定を完了できるよう、Bot ごとに最適化された手順と操作ボタンを返す
 *
 * @param {object} params - ペイロード構築パラメータ
 * @param {string} params.appName - アプリ識別名
 * @param {string | undefined} [params.serviceAccountEmail] - サービスアカウントのメールアドレス
 * @returns {{ text: string, blocks: Array<object> }} Slack chat.postMessage 用の text / blocks
 */
export function buildWelcomeSetupDmPayload({ appName, serviceAccountEmail }) {
  const formattedEmail = formatServiceAccountEmail(serviceAccountEmail);
  const commandName = SERVICE_ACCOUNT_COMMAND_BY_APP[appName] ?? null;

  if (appName === 'message-calendar-bot') {
    const blocks = [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: [
            `🎉 *${appName}* のインストールありがとうございます！`,
            '以下の手順に沿って Google カレンダーとの連携設定を行ってください。',
          ].join('\n'),
        },
      },
      { type: 'divider' },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: [
            '*初期設定の手順*',
            '1. 連携したい Google カレンダーの *「設定と共有」* を開きます。',
            `2. *「特定のユーザーやグループと共有する」* に、以下のアドレスを *「予定の変更」権限* で追加してください：\n   ${formattedEmail}`,
            '3. *「カレンダーの統合」* 欄にある *カレンダー ID*（例: `xxxx@group.calendar.google.com`）をコピーします。',
            '4. 下の *「⚙️ カレンダーを登録する」* ボタン（またはアプリの「ホーム」タブ →「カレンダー設定の編集」）からカレンダー ID を登録してください。',
          ].join('\n'),
        },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: '*使い方*\n設定完了後、予定が含まれるメッセージに 📅（`:calendar:`）リアクションを付けると、AI が予定を読み取って Google カレンダーへ登録します。',
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: {
              type: 'plain_text',
              text: '⚙️ カレンダーを登録する',
              emoji: true,
            },
            style: 'primary',
            action_id: ACTION_OPEN_SETTINGS,
          },
        ],
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `💡 後からカレンダーを追加する際にサービスアカウントのメールアドレスを確認したいときは、\`${commandName}\` コマンドでいつでも呼び出せます（実行した本人にのみ表示されます）。`,
          },
        ],
      },
    ];

    return {
      text: `${appName} のインストールありがとうございます！手順に沿って Google カレンダー連携の初期設定を行ってください。`,
      blocks,
    };
  }

  if (appName === 'calendar-reminder-bot') {
    const blocks = [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: [
            `🎉 *${appName}* のインストールありがとうございます！`,
            '以下の手順に沿って Google カレンダーと通知先チャンネルの設定を行ってください。',
          ].join('\n'),
        },
      },
      { type: 'divider' },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: [
            '*初期設定の手順*',
            '1. リマインドしたい Google カレンダーの *「設定と共有」* を開きます。',
            `2. *「特定のユーザーやグループと共有する」* に、以下のアドレスを *「予定の変更」権限*（または「予定の表示（すべての予定の詳細）」権限）で追加してください：\n   ${formattedEmail}`,
            '3. *「カレンダーの統合」* 欄にある *カレンダー ID*（例: `xxxx@group.calendar.google.com`）をコピーします。',
            '4. 下の *「⚙️ カレンダーを登録する」* ボタン（またはアプリの「ホーム」タブ →「カレンダー設定の編集」）からリマインド対象カレンダーを登録します。',
            '5. 下の *「🔔 通知先チャンネルを設定する」* ボタン（またはアプリの「ホーム」タブ）から、定期リマインドを投稿するチャンネルを選択してください。（※プライベートチャンネルに投稿する場合は、事前に Bot をチャンネルへ招待してください）',
          ].join('\n'),
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: {
              type: 'plain_text',
              text: '⚙️ カレンダーを登録する',
              emoji: true,
            },
            style: 'primary',
            action_id: ACTION_OPEN_SETTINGS,
          },
          {
            type: 'button',
            text: {
              type: 'plain_text',
              text: '🔔 通知先チャンネルを設定する',
              emoji: true,
            },
            action_id: ACTION_OPEN_REMINDER_CHANNEL,
          },
        ],
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `💡 後からカレンダーを追加する際にサービスアカウントのメールアドレスを確認したいときは、\`${commandName}\` コマンドでいつでも呼び出せます（実行した本人にのみ表示されます）。`,
          },
        ],
      },
    ];

    return {
      text: `${appName} のインストールありがとうございます！手順に沿ってカレンダーと通知先チャンネルの初期設定を行ってください。`,
      blocks,
    };
  }

  // 将来の新規 Bot 用フォールバック手順
  return {
    text: `${appName} のインストールありがとうございます！下のボタンから初期設定を行ってください。`,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: [
            `🎉 *${appName}* のインストールありがとうございます！`,
            '以下の手順に沿って Google カレンダーの初期設定を行ってください。',
          ].join('\n'),
        },
      },
      { type: 'divider' },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: [
            '*初期設定の手順*',
            '1. 連携したい Google カレンダーの *「設定と共有」* を開きます。',
            `2. *「特定のユーザーやグループと共有する」* に、以下のアドレスを *「予定の変更」権限* で追加してください：\n   ${formattedEmail}`,
            '3. *「カレンダーの統合」* 欄にある *カレンダー ID* をコピーし、下のボタンまたはアプリの「ホーム」タブから登録してください。',
          ].join('\n'),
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
  };
}

/**
 * OAuth インストール成功時にインストールしたユーザー宛てへ初期設定案内 DM を送信する（案2）
 * 送信に失敗しても OAuth インストール完了フロー自体は止めないよう例外を隔離する
 *
 * @param {object} params - 送信パラメータ
 * @param {object} params.installation - Slack OAuth インストール結果
 * @param {string} params.appName - アプリ識別名
 * @param {string | undefined} [params.serviceAccountEmail=process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL] - サービスアカウントのメールアドレス
 * @param {Function} [params.fetchFn=fetch] - DI用 fetch 関数
 */
export async function sendWelcomeSetupDm({
  installation,
  appName,
  serviceAccountEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
  fetchFn = fetch,
}) {
  const botToken = installation?.bot?.token;
  const userId = installation?.user?.id;

  if (!botToken || !userId) {
    return;
  }

  const payload = buildWelcomeSetupDmPayload({ appName, serviceAccountEmail });

  try {
    const response = await fetchFn('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${botToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel: userId,
        text: payload.text,
        blocks: payload.blocks,
      }),
    });

    if (!response.ok) {
      console.warn(`Welcome DM failed (${appName}): HTTP ${response.status}`);
    }
  } catch (error) {
    console.warn(`Welcome DM skipped (${appName}):`, error.message);
  }
}
