-- CreateTable
CREATE TABLE `trips` (
    `id` VARCHAR(64) NOT NULL,
    `student_id` VARCHAR(64) NOT NULL,
    `biker_id` VARCHAR(64) NULL,
    `origin_zone_id` VARCHAR(64) NOT NULL,
    `destination_zone_id` VARCHAR(64) NOT NULL,
    `origin_place_id` VARCHAR(64) NULL,
    `destination_place_id` VARCHAR(64) NULL,
    `pickup_label` VARCHAR(180) NOT NULL,
    `pickup_lat` DECIMAL(10, 7) NOT NULL,
    `pickup_lng` DECIMAL(10, 7) NOT NULL,
    `dropoff_label` VARCHAR(180) NOT NULL,
    `dropoff_lat` DECIMAL(10, 7) NOT NULL,
    `dropoff_lng` DECIMAL(10, 7) NOT NULL,
    `fare_kobo` BIGINT NOT NULL,
    `app_fee_kobo` BIGINT NOT NULL DEFAULT 1000,
    `est_minutes` INTEGER NOT NULL DEFAULT 4,
    `payment_method` ENUM('WALLET', 'CASH') NOT NULL DEFAULT 'WALLET',
    `status` ENUM('REQUESTED', 'MATCHING', 'ASSIGNED', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'MATCHING',
    `pin_code` VARCHAR(4) NOT NULL,
    `share_token` VARCHAR(64) NOT NULL,
    `matched_at` DATETIME(3) NULL,
    `arrived_at` DATETIME(3) NULL,
    `pin_verified_at` DATETIME(3) NULL,
    `started_at` DATETIME(3) NULL,
    `completed_at` DATETIME(3) NULL,
    `cancelled_at` DATETIME(3) NULL,
    `cancel_reason` VARCHAR(255) NULL,
    `student_rating` INTEGER NULL,
    `student_rating_note` VARCHAR(300) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `trips_share_token_key`(`share_token`),
    INDEX `idx_trips_student_status`(`student_id`, `status`),
    INDEX `idx_trips_biker_status`(`biker_id`, `status`),
    INDEX `idx_trips_status_created`(`status`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `motion_telemetry_logs` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `user_id` VARCHAR(64) NOT NULL,
    `trip_id` VARCHAR(64) NULL,
    `role` ENUM('STUDENT', 'BIKER', 'SECURITY', 'SUPER_ADMIN') NOT NULL,
    `lat` DECIMAL(10, 7) NOT NULL,
    `lng` DECIMAL(10, 7) NOT NULL,
    `accuracy_meters` DECIMAL(6, 2) NOT NULL,
    `speed_mps` DECIMAL(6, 2) NOT NULL DEFAULT 0,
    `heading_deg` DECIMAL(6, 2) NOT NULL DEFAULT 0,
    `altitude_meters` DECIMAL(7, 2) NULL,
    `distance_delta_meters` DECIMAL(8, 2) NOT NULL DEFAULT 0,
    `motion_state` ENUM('STATIONARY', 'MOVING', 'STOPPED') NOT NULL DEFAULT 'MOVING',
    `battery_pct` INTEGER NULL,
    `source` ENUM('GPS', 'FUSED', 'NETWORK') NOT NULL DEFAULT 'GPS',
    `recorded_at` DATETIME(3) NOT NULL,
    `received_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_motion_trip_recorded`(`trip_id`, `recorded_at`),
    INDEX `idx_motion_user_recorded`(`user_id`, `recorded_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `incidents` (
    `id` VARCHAR(64) NOT NULL,
    `trip_id` VARCHAR(64) NOT NULL,
    `reported_by_user_id` VARCHAR(64) NOT NULL,
    `severity` ENUM('SOS', 'SAFETY_REPORT') NOT NULL DEFAULT 'SOS',
    `status` ENUM('OPEN', 'INVESTIGATING', 'RESOLVED') NOT NULL DEFAULT 'OPEN',
    `description` VARCHAR(500) NULL,
    `trigger_lat` DECIMAL(10, 7) NULL,
    `trigger_lng` DECIMAL(10, 7) NULL,
    `resolved_by_user_id` VARCHAR(64) NULL,
    `resolution_note` VARCHAR(500) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `resolved_at` DATETIME(3) NULL,

    INDEX `idx_incidents_status_created`(`status`, `created_at`),
    INDEX `idx_incidents_trip_id`(`trip_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `trips` ADD CONSTRAINT `trips_student_id_fkey` FOREIGN KEY (`student_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `trips` ADD CONSTRAINT `trips_biker_id_fkey` FOREIGN KEY (`biker_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `motion_telemetry_logs` ADD CONSTRAINT `motion_telemetry_logs_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `motion_telemetry_logs` ADD CONSTRAINT `motion_telemetry_logs_trip_id_fkey` FOREIGN KEY (`trip_id`) REFERENCES `trips`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `incidents` ADD CONSTRAINT `incidents_trip_id_fkey` FOREIGN KEY (`trip_id`) REFERENCES `trips`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `incidents` ADD CONSTRAINT `incidents_reported_by_user_id_fkey` FOREIGN KEY (`reported_by_user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

