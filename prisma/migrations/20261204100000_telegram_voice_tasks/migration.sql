-- Telegram voice/text -> task drafts (confirm before create). Additive only.
ALTER TABLE `User` ADD COLUMN `telegramVoiceTasksEnabled` BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE `TelegramTaskDraft` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `chatId` VARCHAR(64) NOT NULL,
    `source` VARCHAR(8) NOT NULL,
    `rawText` TEXT NOT NULL,
    `title` VARCHAR(500) NOT NULL,
    `priority` VARCHAR(8) NOT NULL DEFAULT 'MEDIUM',
    `dueDate` DATETIME(3) NULL,
    `assigneeId` VARCHAR(191) NULL,
    `workspaceId` VARCHAR(191) NULL,
    `projectId` VARCHAR(191) NULL,
    `status` VARCHAR(12) NOT NULL DEFAULT 'PENDING',
    `taskId` VARCHAR(191) NULL,
    `telegramMessageId` VARCHAR(32) NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `TelegramTaskDraft_userId_createdAt_idx`(`userId`, `createdAt`),
    INDEX `TelegramTaskDraft_chatId_telegramMessageId_idx`(`chatId`, `telegramMessageId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `TelegramTaskDraft` ADD CONSTRAINT `TelegramTaskDraft_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
