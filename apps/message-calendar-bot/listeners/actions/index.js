import {
  ACTION_CANCEL_REGISTRATION,
  ACTION_CONFIRM_KEEP,
  ACTION_CONFIRM_REPLACE,
  ACTION_DELETE_EVENT,
  ACTION_REQUEST_DELETE,
  ACTION_SELECT_CALENDAR,
  ACTION_SUBMIT_CALENDARS,
  INPUT_CALENDAR_SELECT,
} from '../../services/registration-service.js';
import {
  confirmSimilarCallback,
  deleteEventCallback,
  requestDeleteCallback,
  selectCalendarCallback,
} from './calendar-actions.js';

export const register = (app) => {
  // チェックボックス／プルダウンの選択変更イベントを 3 秒以内に ack() して Slack の警告マークを防ぐ
  app.action(INPUT_CALENDAR_SELECT, async ({ ack, logger }) => {
    try {
      await ack();
    } catch (error) {
      logger?.error?.(error);
    }
  });
  // 複数カレンダー登録確定ボタン（新UI）と旧単一ボタンの両方を selectCalendarCallback で処理する
  app.action(ACTION_SUBMIT_CALENDARS, (args) => selectCalendarCallback(args));
  app.action(new RegExp(`^${ACTION_SELECT_CALENDAR}(?:_\\d+)?$`), (args) => selectCalendarCallback(args));
  app.action(ACTION_DELETE_EVENT, (args) => deleteEventCallback(args));
  app.action(ACTION_REQUEST_DELETE, (args) => requestDeleteCallback(args));
  app.action(ACTION_CONFIRM_REPLACE, (args) => confirmSimilarCallback(args));
  app.action(ACTION_CONFIRM_KEEP, (args) => confirmSimilarCallback(args));
  app.action(ACTION_CANCEL_REGISTRATION, (args) => confirmSimilarCallback(args));
};
