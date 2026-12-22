# fud-bike-api

NestJS + MySQL (InnoDB / XAMPP MariaDB 10.4+) + Prisma + Socket.IO backend for **FUD Campus Bike**.

## Key Rules Enforced
- Integer kobo accounting (`₦1 = 100 kobo`; `₦10` app fee = `1,000` kobo deducted from biker).
- Strict double-entry ledger (`SUM(debit) == SUM(credit)`).
- Append-only `audit_logs` protected by MySQL user privileges (`fud_app`) and `BEFORE UPDATE` / `BEFORE DELETE` triggers.
- Global DTO validation (`whitelist: true`, `forbidNonWhitelisted: true`) and raw-body Paystack webhook verification.
- High-precision (`DECIMAL(10,7)`) campus places, zones, and full motion telemetry recording.

## Local Setup (XAMPP MySQL)
1. Ensure XAMPP MySQL is running on `127.0.0.1:3306`.
2. Provision databases and roles:
   ```bash
   /Applications/XAMPP/xamppfiles/bin/mysql -u root < scripts/mysql-init.sql
   ```
3. Copy `.env.example` to `.env`, install dependencies, and apply migrations:
   ```bash
   cp .env.example .env
   npm install
   npx prisma generate
   DATABASE_URL="mysql://fud_migrator:fud_migrator_dev_secret@127.0.0.1:3306/fud_bike" npx prisma migrate deploy
   /Applications/XAMPP/xamppfiles/bin/mysql -u root < scripts/audit-log-immutability.sql
   ```
   > **XAMPP macOS note:** XAMPP ships MariaDB 10.4 with 10.1 system tables (`mysql.proc` mismatch), which causes `prisma migrate dev` introspection to fail unless `mysql_upgrade` is run. Use `prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --script` + `prisma migrate deploy` to create and apply migrations cleanly without touching XAMPP system tables.
4. Start API:
   ```bash
   npm run start:dev
   ```
