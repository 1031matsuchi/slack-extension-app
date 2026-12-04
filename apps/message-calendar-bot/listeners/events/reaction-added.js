import { handleReactionAdded, TRIGGER_REACTIONS } from '../../services/registration-service.js';

/**
 * reaction_added イベントのリスナー（入口）
 * 📅 / 📆 リアクションだけをサービス層へ渡し、それ以外はここで無視する
 * 相乗り環境で他 Bot を巻き込んで停止しないよう、全体を try...catch で保護している
 * サービス層の呼び出しに失敗しても、ここで logger.error に記録して処理を終える
 *
 * @param {object} args - Slack Bolt イベントハンドラー引数
 * @param {object} args.event - reaction_added イベントペイロード
 * @param {object} [args.body] - リクエストボディ全体
 * @param {object} [args.context] - コンテキスト情報（teamId 等）
 * @param {object} args.client - Slack WebClient
 * @param {object} args.logger - ロガー
 * @param {object} [deps={}] - DI用オプション（テスト時にサービス呼び出しを差し替える）
 * @param {Function} [deps.handleReactionAddedFn] - 登録フロー関数の差し替え
 */
export const reactionAddedCallback = async ({ event, body, context, client, logger }, deps = {}) => {
  try {
    // メッセージ以外（ファイル等）へのリアクションは対象外とする
    if (event?.item?.type !== 'message') {
      return;
    }

    // 起動トリガー（📅 / 📆）以外はここで無視し、サービス層を呼ばない
    if (!TRIGGER_REACTIONS.includes(event?.reaction)) {
      return;
    }

    // 入口で Slack 内部の teamId を workspaceId として受け取る
    const workspaceId = context?.teamId ?? body?.team_id;
    const channel = event.item.channel;
    const messageTs = event.item.ts;

    if (!workspaceId || !channel || !messageTs) {
      logger.warn('reaction_added: 必要な識別子（workspaceId / channel / ts）が不足しています。');
      return;
    }

    const handleFn = deps.handleReactionAddedFn ?? handleReactionAdded;
    await handleFn({ event, body, context, client, logger }, deps);
  } catch (error) {
    logger.error(error);
  }
};
