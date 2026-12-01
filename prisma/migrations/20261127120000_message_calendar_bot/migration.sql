-- CreateTable
CREATE TABLE `workspace_calendars` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `workspace_id` VARCHAR(191) NOT NULL,
    `google_calendar_id` VARCHAR(191) NOT NULL,
    `label` VARCHAR(191) NOT NULL,
    `is_default` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `workspace_calendars_workspace_id_google_calendar_id_key`(`workspace_id`, `google_calendar_id`),
    INDEX `workspace_calendars_workspace_id_idx`(`workspace_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `calendar_event_registrations` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `workspace_id` VARCHAR(191) NOT NULL,
    `channel_id` VARCHAR(191) NOT NULL,
    `message_ts` VARCHAR(191) NOT NULL,
    `google_event_id` VARCHAR(191) NOT NULL,
    `google_calendar_id` VARCHAR(191) NOT NULL,
    `title` VARCHAR(191) NOT NULL,
    `registrant_user_id` VARCHAR(191) NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'registered',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `calendar_event_registrations_workspace_id_channel_id_message_idx`(`workspace_id`, `channel_id`, `message_ts`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
