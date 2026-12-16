import { registerSetupUiListeners } from '../../../lib/slack-setup-ui.js';
import * as messages from './messages/index.js';

export const registerListeners = (app) => {
  // 共有カレンダー管理 UI とリマインダー通知先設定・App Home 日付指定予定確認を一括登録する
  registerSetupUiListeners(app, {
    appName: 'calendar-reminder-bot',
    includeReminderOptions: true,
    includeSharedCalendars: true,
    serviceAccountCommand: '/cr-email',
  });
  messages.register(app);
};
