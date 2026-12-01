import {
  handleDeleteEvent,
  handleRequestDelete,
  handleSelectCalendar,
  handleSimilarConfirmation,
} from '../../services/registration-service.js';

/**
 * カレンダー選択ボタンのアクションハンドラー（入口）
 * 3秒以内の ack() を最優先し、実処理はサービス層へ委譲する
 *
 * @param {object} args - Slack Bolt アクションハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - アクションのペイロード
 * @param {object} args.client - Slack WebClient
 * @param {Function} [args.respond] - 元メッセージ差し替え用
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（テスト時にサービス呼び出しを差し替える）
 */
export const selectCalendarCallback = async (args, deps = {}) => {
  try {
    const handleFn = deps.handleSelectCalendarFn ?? handleSelectCalendar;
    await handleFn(args, deps);
  } catch (error) {
    args.logger.error(error);
  }
};

/**
 * 予定削除ボタンのアクションハンドラー（入口）
 * 3秒以内の ack() を最優先し、実処理はサービス層へ委譲する
 *
 * @param {object} args - Slack Bolt アクションハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - アクションのペイロード
 * @param {object} args.client - Slack WebClient
 * @param {Function} [args.respond] - 元メッセージ差し替え用
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（テスト時にサービス呼び出しを差し替える）
 */
export const deleteEventCallback = async (args, deps = {}) => {
  try {
    const handleFn = deps.handleDeleteEventFn ?? handleDeleteEvent;
    await handleFn(args, deps);
  } catch (error) {
    args.logger.error(error);
  }
};

/**
 * 予定の削除依頼ボタンのアクションハンドラー（入口）
 * 3秒以内の ack() を最優先し、実処理はサービス層へ委譲する
 *
 * @param {object} args - Slack Bolt アクションハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - アクションのペイロード
 * @param {object} args.client - Slack WebClient
 * @param {Function} [args.respond] - 元メッセージ差し替え用
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（テスト時にサービス呼び出しを差し替える）
 */
export const requestDeleteCallback = async (args, deps = {}) => {
  try {
    const handleFn = deps.handleRequestDeleteFn ?? handleRequestDelete;
    await handleFn(args, deps);
  } catch (error) {
    args.logger.error(error);
  }
};

/**
 * 似た予定の確認ボタンのアクションハンドラー（入口）
 * 3秒以内の ack() を最優先し、実処理はサービス層へ委譲する
 *
 * @param {object} args - Slack Bolt アクションハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - アクションのペイロード
 * @param {object} args.client - Slack WebClient
 * @param {Function} [args.respond] - 元メッセージ差し替え用
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（テスト時にサービス呼び出しを差し替える）
 */
export const confirmSimilarCallback = async (args, deps = {}) => {
  try {
    const handleFn = deps.handleSimilarConfirmationFn ?? handleSimilarConfirmation;
    await handleFn(args, deps);
  } catch (error) {
    args.logger.error(error);
  }
};
