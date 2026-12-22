-- FUD Campus Bike — MySQL / XAMPP MariaDB 10.4+ Initialization Script
-- Run as root (e.g., /Applications/XAMPP/xamppfiles/bin/mysql -u root < scripts/mysql-init.sql)

CREATE DATABASE IF NOT EXISTS fud_bike
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

CREATE DATABASE IF NOT EXISTS fud_bike_shadow
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

-- 1. Migration user (used strictly for Prisma schema migrations)
CREATE USER IF NOT EXISTS 'fud_migrator'@'127.0.0.1' IDENTIFIED BY 'fud_migrator_dev_secret';
CREATE USER IF NOT EXISTS 'fud_migrator'@'localhost' IDENTIFIED BY 'fud_migrator_dev_secret';

GRANT ALL PRIVILEGES ON fud_bike.* TO 'fud_migrator'@'127.0.0.1';
GRANT ALL PRIVILEGES ON fud_bike.* TO 'fud_migrator'@'localhost';
GRANT ALL PRIVILEGES ON fud_bike_shadow.* TO 'fud_migrator'@'127.0.0.1';
GRANT ALL PRIVILEGES ON fud_bike_shadow.* TO 'fud_migrator'@'localhost';

-- 2. Application runtime user (least privilege; audit_logs locked to append-only)
CREATE USER IF NOT EXISTS 'fud_app'@'127.0.0.1' IDENTIFIED BY 'fud_app_dev_secret';
CREATE USER IF NOT EXISTS 'fud_app'@'localhost' IDENTIFIED BY 'fud_app_dev_secret';

GRANT SELECT, INSERT, UPDATE, DELETE ON fud_bike.* TO 'fud_app'@'127.0.0.1';
GRANT SELECT, INSERT, UPDATE, DELETE ON fud_bike.* TO 'fud_app'@'localhost';

FLUSH PRIVILEGES;
