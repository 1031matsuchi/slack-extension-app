-- Bot ごとにカレンダー設定を分離するため、app_name カラムを追加し旧ユニーク制約を置き換える
-- ※ TiDB Cloud は 1 つの ALTER TABLE 内でカラム追加と同一カラムへのインデックス作成等を同時実行できないため、文を分割する
ALTER TABLE `workspace_calendars`
    ADD COLUMN `app_name` VARCHAR(191) NOT NULL DEFAULT 'message-calendar-bot' AFTER `id`;

ALTER TABLE `workspace_calendars`
    DROP INDEX `workspace_calendars_workspace_id_google_calendar_id_key`;

ALTER TABLE `workspace_calendars`
    DROP INDEX `workspace_calendars_workspace_id_idx`;

ALTER TABLE `workspace_calendars`
    ADD UNIQUE INDEX `workspace_calendars_app_name_workspace_id_google_calendar_id_key`(`app_name`, `workspace_id`, `google_calendar_id`);

ALTER TABLE `workspace_calendars`
    ADD INDEX `workspace_calendars_app_name_workspace_id_idx`(`app_name`, `workspace_id`);

-- 既存のリマインド対象レコードを calendar-reminder-bot 用として独立複製する
INSERT INTO `workspace_calendars` (`app_name`, `workspace_id`, `google_calendar_id`, `label`, `is_default`, `created_at`, `updated_at`)
SELECT 'calendar-reminder-bot', `workspace_id`, `google_calendar_id`, `label`, false, `created_at`, `updated_at`
FROM `workspace_calendars`
WHERE `app_name` = 'message-calendar-bot' AND `is_reminder_target` = true;

-- 旧データで予定追加対象 OFF（リマインド専用）だった行を message-calendar-bot 側から除外する
DELETE FROM `workspace_calendars`
WHERE `app_name` = 'message-calendar-bot' AND `is_registration_target` = false;

-- Bot 単位で物理分離したため、用途フラグ2カラムと一時デフォルト値を削除する
ALTER TABLE `workspace_calendars`
    DROP COLUMN `is_registration_target`;

ALTER TABLE `workspace_calendars`
    DROP COLUMN `is_reminder_target`;

ALTER TABLE `workspace_calendars`
    MODIFY COLUMN `app_name` VARCHAR(191) NOT NULL;
