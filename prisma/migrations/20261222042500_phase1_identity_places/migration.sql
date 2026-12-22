-- CreateTable
CREATE TABLE `users` (
    `id` VARCHAR(64) NOT NULL,
    `email` VARCHAR(191) NOT NULL,
    `google_sub` VARCHAR(191) NULL,
    `phone` VARCHAR(32) NULL,
    `full_name` VARCHAR(160) NULL,
    `avatar_key` VARCHAR(255) NULL,
    `role` ENUM('STUDENT', 'BIKER', 'SECURITY', 'SUPER_ADMIN') NOT NULL DEFAULT 'STUDENT',
    `status` ENUM('PENDING', 'ACTIVE', 'SUSPENDED', 'REJECTED') NOT NULL DEFAULT 'ACTIVE',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `users_email_key`(`email`),
    UNIQUE INDEX `users_google_sub_key`(`google_sub`),
    UNIQUE INDEX `users_phone_key`(`phone`),
    INDEX `idx_users_role_status`(`role`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `email_otps` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `email` VARCHAR(191) NOT NULL,
    `code_hash` VARCHAR(128) NOT NULL,
    `device_id` VARCHAR(128) NOT NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `expires_at` DATETIME(3) NOT NULL,
    `consumed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_email_otps_email_created`(`email`, `created_at`),
    INDEX `idx_email_otps_device_created`(`device_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `refresh_tokens` (
    `id` VARCHAR(64) NOT NULL,
    `user_id` VARCHAR(64) NOT NULL,
    `token_hash` VARCHAR(128) NOT NULL,
    `family_id` VARCHAR(64) NOT NULL,
    `device_id` VARCHAR(128) NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `revoked_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `refresh_tokens_token_hash_key`(`token_hash`),
    INDEX `idx_refresh_tokens_user_id`(`user_id`),
    INDEX `idx_refresh_tokens_family_id`(`family_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `student_profiles` (
    `user_id` VARCHAR(64) NOT NULL,
    `faculty` VARCHAR(120) NULL,
    `id_type` ENUM('FUD_REG', 'NIN') NULL,
    `id_number` VARCHAR(64) NULL,
    `id_photo_key` VARCHAR(255) NULL,
    `verification_status` ENUM('UNSUBMITTED', 'PENDING', 'VERIFIED', 'REJECTED') NOT NULL DEFAULT 'UNSUBMITTED',
    `rejection_note` VARCHAR(500) NULL,
    `default_payment_method` ENUM('WALLET', 'CASH') NOT NULL DEFAULT 'WALLET',
    `notify_arrival_alerts` BOOLEAN NOT NULL DEFAULT true,
    `notify_campus_notices` BOOLEAN NOT NULL DEFAULT true,
    `verified_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `student_profiles_id_number_key`(`id_number`),
    INDEX `idx_student_profiles_verif_status`(`verification_status`),
    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `biker_profiles` (
    `user_id` VARCHAR(64) NOT NULL,
    `plate_number` VARCHAR(32) NULL,
    `security_badge_no` VARCHAR(64) NULL,
    `nin_number` VARCHAR(32) NULL,
    `nin_photo_key` VARCHAR(255) NULL,
    `papers_photo_key` VARCHAR(255) NULL,
    `clearance_photo_key` VARCHAR(255) NULL,
    `verification_status` ENUM('UNSUBMITTED', 'PENDING', 'VERIFIED', 'REJECTED') NOT NULL DEFAULT 'UNSUBMITTED',
    `rejection_note` VARCHAR(500) NULL,
    `verified_by_user_id` VARCHAR(64) NULL,
    `verified_at` DATETIME(3) NULL,
    `rating_avg` DECIMAL(3, 2) NOT NULL DEFAULT 5.00,
    `completed_trips_count` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `biker_profiles_plate_number_key`(`plate_number`),
    UNIQUE INDEX `biker_profiles_security_badge_no_key`(`security_badge_no`),
    UNIQUE INDEX `biker_profiles_nin_number_key`(`nin_number`),
    INDEX `idx_biker_profiles_verif_status`(`verification_status`),
    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `trusted_contacts` (
    `id` VARCHAR(64) NOT NULL,
    `student_id` VARCHAR(64) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `relationship` VARCHAR(64) NOT NULL,
    `phone` VARCHAR(32) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_trusted_contacts_student_id`(`student_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `campus_zones` (
    `id` VARCHAR(64) NOT NULL,
    `code` VARCHAR(40) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `center_lat` DECIMAL(10, 7) NOT NULL,
    `center_lng` DECIMAL(10, 7) NOT NULL,
    `radius_meters` INTEGER NOT NULL DEFAULT 180,
    `polygon_json` JSON NULL,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_by_id` VARCHAR(64) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `campus_zones_code_key`(`code`),
    UNIQUE INDEX `campus_zones_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `campus_places` (
    `id` VARCHAR(64) NOT NULL,
    `zone_id` VARCHAR(64) NOT NULL,
    `name` VARCHAR(160) NOT NULL,
    `category` ENUM('FACULTY', 'GATE', 'HOSTEL', 'LIBRARY', 'ADMIN', 'HEALTH', 'COMMERCIAL', 'OTHER') NOT NULL DEFAULT 'OTHER',
    `aliases_json` JSON NULL,
    `lat` DECIMAL(10, 7) NOT NULL,
    `lng` DECIMAL(10, 7) NOT NULL,
    `is_quick_pick` BOOLEAN NOT NULL DEFAULT false,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `created_by_id` VARCHAR(64) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `idx_campus_places_active_quick`(`is_active`, `is_quick_pick`),
    UNIQUE INDEX `uq_campus_places_zone_name`(`zone_id`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `zone_fares` (
    `id` VARCHAR(64) NOT NULL,
    `origin_zone_id` VARCHAR(64) NOT NULL,
    `destination_zone_id` VARCHAR(64) NOT NULL,
    `fare_kobo` BIGINT NOT NULL,
    `est_minutes` INTEGER NOT NULL,
    `updated_by_id` VARCHAR(64) NULL,
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `uq_zone_fares_pair`(`origin_zone_id`, `destination_zone_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `refresh_tokens` ADD CONSTRAINT `refresh_tokens_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `student_profiles` ADD CONSTRAINT `student_profiles_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `biker_profiles` ADD CONSTRAINT `biker_profiles_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `trusted_contacts` ADD CONSTRAINT `trusted_contacts_student_id_fkey` FOREIGN KEY (`student_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `campus_places` ADD CONSTRAINT `campus_places_zone_id_fkey` FOREIGN KEY (`zone_id`) REFERENCES `campus_zones`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `zone_fares` ADD CONSTRAINT `zone_fares_origin_zone_id_fkey` FOREIGN KEY (`origin_zone_id`) REFERENCES `campus_zones`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `zone_fares` ADD CONSTRAINT `zone_fares_destination_zone_id_fkey` FOREIGN KEY (`destination_zone_id`) REFERENCES `campus_zones`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

