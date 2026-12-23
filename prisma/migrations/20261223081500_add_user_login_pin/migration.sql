-- AlterTable
ALTER TABLE `users`
  ADD COLUMN `pin_hash` VARCHAR(160) NULL,
  ADD COLUMN `pin_failed_attempts` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `pin_locked_until` DATETIME(3) NULL;
