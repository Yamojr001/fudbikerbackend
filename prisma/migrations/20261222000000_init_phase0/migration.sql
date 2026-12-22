-- CreateTable
CREATE TABLE `audit_logs` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `actor_user_id` VARCHAR(64) NULL,
    `action` VARCHAR(80) NOT NULL,
    `trip_id` VARCHAR(64) NULL,
    `incident_id` VARCHAR(64) NULL,
    `target_user_id` VARCHAR(64) NULL,
    `reason` VARCHAR(500) NULL,
    `ip_address` VARCHAR(64) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_audit_logs_created_at`(`created_at`),
    INDEX `idx_audit_logs_trip_id`(`trip_id`),
    INDEX `idx_audit_logs_incident_id`(`incident_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

