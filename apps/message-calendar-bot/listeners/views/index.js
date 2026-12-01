import { VIEW_DELETE_REQUEST_MODAL } from '../../services/registration-service.js';
import { submitDeleteRequestCallback } from './delete-request.js';

/**
 * このカテゴリのビュー（モーダル送信）リスナーを登録する
 *
 * @param {import('@slack/bolt').App} app - Slack Bolt App インスタンス
 */
export const register = (app) => {
  app.view(VIEW_DELETE_REQUEST_MODAL, (args) => submitDeleteRequestCallback(args));
};
