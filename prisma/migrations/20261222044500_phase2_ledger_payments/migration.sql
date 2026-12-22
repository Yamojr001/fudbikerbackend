-- CreateTable
CREATE TABLE `ledger_accounts` (
    `id` VARCHAR(64) NOT NULL,
    `code` VARCHAR(96) NOT NULL,
    `owner_user_id` VARCHAR(64) NULL,
    `type` ENUM('STUDENT_WALLET', 'BIKER_WALLET', 'APP_FEE_POOL', 'SCHOOL_SHARE', 'SECURITY_SHARE', 'MAINTENANCE_SHARE', 'PROVIDER_SHARE', 'PAYSTACK_CLEARING') NOT NULL,
    `cached_balance_kobo` BIGINT NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ledger_accounts_code_key`(`code`),
    INDEX `idx_ledger_accounts_type`(`type`),
    UNIQUE INDEX `uq_ledger_accounts_owner_type`(`owner_user_id`, `type`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ledger_journals` (
    `id` VARCHAR(64) NOT NULL,
    `reference` VARCHAR(128) NOT NULL,
    `journal_type` ENUM('WALLET_TOPUP', 'WALLET_TRIP', 'CASH_TRIP_FEE', 'DAILY_SETTLEMENT', 'ADJUSTMENT') NOT NULL,
    `trip_id` VARCHAR(64) NULL,
    `description` VARCHAR(255) NULL,
    `metadata_json` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `ledger_journals_reference_key`(`reference`),
    INDEX `idx_ledger_journals_type_created`(`journal_type`, `created_at`),
    INDEX `idx_ledger_journals_trip_id`(`trip_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ledger_entries` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `journal_id` VARCHAR(64) NOT NULL,
    `account_id` VARCHAR(64) NOT NULL,
    `debit_kobo` BIGINT NOT NULL DEFAULT 0,
    `credit_kobo` BIGINT NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_ledger_entries_account_created`(`account_id`, `created_at`),
    INDEX `idx_ledger_entries_journal_id`(`journal_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `payments` (
    `id` VARCHAR(64) NOT NULL,
    `user_id` VARCHAR(64) NOT NULL,
    `reference` VARCHAR(128) NOT NULL,
    `provider` ENUM('PAYSTACK') NOT NULL DEFAULT 'PAYSTACK',
    `amount_kobo` BIGINT NOT NULL,
    `status` ENUM('PENDING', 'SUCCEEDED', 'FAILED') NOT NULL DEFAULT 'PENDING',
    `raw_event_hash` VARCHAR(128) NULL,
    `processed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `payments_reference_key`(`reference`),
    INDEX `idx_payments_user_created`(`user_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `settlement_batches` (
    `id` VARCHAR(64) NOT NULL,
    `journal_id` VARCHAR(64) NOT NULL,
    `settlement_date` DATETIME(3) NOT NULL,
    `total_pool_kobo` BIGINT NOT NULL,
    `school_share_kobo` BIGINT NOT NULL,
    `security_share_kobo` BIGINT NOT NULL,
    `maintenance_share_kobo` BIGINT NOT NULL,
    `provider_share_kobo` BIGINT NOT NULL,
    `remainder_kobo` BIGINT NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `settlement_batches_journal_id_key`(`journal_id`),
    INDEX `idx_settlement_batches_date`(`settlement_date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `reconciliation_runs` (
    `id` VARCHAR(64) NOT NULL,
    `accounts_checked` INTEGER NOT NULL,
    `mismatches_found` INTEGER NOT NULL,
    `details_json` JSON NULL,
    `ran_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_reconciliation_runs_ran_at`(`ran_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ledger_accounts` ADD CONSTRAINT `ledger_accounts_owner_user_id_fkey` FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ledger_entries` ADD CONSTRAINT `ledger_entries_journal_id_fkey` FOREIGN KEY (`journal_id`) REFERENCES `ledger_journals`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ledger_entries` ADD CONSTRAINT `ledger_entries_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `ledger_accounts`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `payments` ADD CONSTRAINT `payments_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

