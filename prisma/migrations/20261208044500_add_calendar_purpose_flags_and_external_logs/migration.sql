-- AlterTable
ALTER TABLE `workspace_calendars` ADD COLUMN `is_registration_target` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `is_reminder_target` BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE `external_notification_logs` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `source_id` VARCHAR(191) NOT NULL,
    `workspace_id` VARCHAR(191) NOT NULL,
    `external_event_id` VARCHAR(128) NOT NULL,
    `app_name` VARCHAR(191) NOT NULL,
    `title` VARCHAR(191) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `external_notification_logs_workspace_id_idx`(`workspace_id`),
    UNIQUE INDEX `external_notification_logs_source_id_workspace_id_external_e_key`(`source_id`, `workspace_id`, `external_event_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
