import { handleDeleteRequestSubmit } from '../../services/registration-service.js';

/**
 * 削除依頼モーダルの送信ハンドラー（入口）
 * 3秒以内の ack() を最優先し、実処理はサービス層へ委譲する
 *
 * @param {object} args - Slack Bolt ビューハンドラー引数
 * @param {Function} args.ack - 3秒以内の応答用
 * @param {object} args.body - ビューのペイロード
 * @param {object} args.view - 送信されたモーダルの内容
 * @param {object} args.client - Slack WebClient
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（テスト時にサービス呼び出しを差し替える）
 */
export const submitDeleteRequestCallback = async (args, deps = {}) => {
  try {
    const handleFn = deps.handleDeleteRequestSubmitFn ?? handleDeleteRequestSubmit;
    await handleFn(args, deps);
  } catch (error) {
    args.logger.error(error);
  }
};
