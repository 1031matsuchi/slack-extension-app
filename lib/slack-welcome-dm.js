import {
  ACTION_OPEN_REMINDER_CHANNEL,
  ACTION_OPEN_SETTINGS,
  formatServiceAccountEmail,
  SERVICE_ACCOUNT_COMMAND_BY_APP,
} from './slack-setup-ui.js';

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
