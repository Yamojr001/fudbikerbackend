# FUD Campus Bike — Pilot Readiness & Operations Runbook

This runbook covers local verification, production deployment security checks, daily MySQL backup & restore drills, and campus pilot onboarding across all **5 independent Git repositories** under `/Users/macbook/fud-bike/`.

---

## 1. Local Full-Stack Startup (XAMPP MySQL)

1. **Start XAMPP MySQL** (`127.0.0.1:3306`) and verify database `fud_bike` is seeded:
   ```bash
   cd /Users/macbook/fud-bike/fud-bike-api
   npx prisma migrate deploy
   npm run prisma:seed
   npm run start:dev
   ```
   - API runs at `http://127.0.0.1:4000/api/v1` (Socket.IO namespace `/realtime`).
   - Seeded staff logins (Email OTP prints to API console when `SMTP_HOST` is empty in development):
     - Super Admin: `superadmin@fudbike.edu.ng`
     - Security Division: `security@fudbike.edu.ng`

2. **Start Super Admin & Security Web Console (`fud-bike-admin`):**
   ```bash
   cd /Users/macbook/fud-bike/fud-bike-admin
   npm run dev
   ```
   - Console runs at `http://localhost:3000`.

3. **Run Flutter Mobile Apps (Development Flavor):**
   ```bash
   # Student App
   cd /Users/macbook/fud-bike/fud-bike-student
   flutter run -t lib/main_dev.dart

   # Biker App (Android physical device recommended for foreground GPS testing)
   cd /Users/macbook/fud-bike/fud-bike-biker
   flutter run -t lib/main_dev.dart
   ```
   - Build flavors (`main_dev.dart`, `main_staging.dart`, `main_prod.dart`) support `--dart-define=API_BASE_URL=...` and `--dart-define=SOCKET_URL=...` so no environment URL is ever hard-coded.

---

## 2. Production Security Checklist (Mandatory Before Go-Live)

`fud-bike-api` enforces `assertProductionSecrets()` on startup when `NODE_ENV=production` and refuses to boot if any requirement is violated:

- [ ] `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, and `FILE_SIGNING_SECRET` are independent cryptographically random strings (`>= 32` chars, zero `change-me` / `dev-secret` placeholders).
- [ ] `PAYSTACK_SECRET_KEY` and `PAYSTACK_WEBHOOK_SECRET` are live keys, and Paystack webhook URL points to `https://<api-domain>/api/v1/webhooks/paystack` over HTTPS.
- [ ] `CORS_ORIGINS` lists explicit HTTPS origins only (e.g., `https://admin.fudbike.edu.ng`); wildcards (`*`) are rejected.
- [ ] `GOOGLE_CLIENT_ID` is configured for Android/iOS OAuth clients, and `SMTP_HOST` / `SMTP_USER` / `SMTP_PASS` are set for production Email OTP delivery.
- [ ] MySQL runtime user `fud_app` has `SELECT, INSERT, UPDATE, DELETE` on app tables and `SELECT, INSERT` ONLY on `audit_logs`, reinforced by `scripts/audit-log-immutability.sql` (`BEFORE UPDATE` / `BEFORE DELETE` triggers).
- [ ] TLS/HTTPS terminates in front of `fud-bike-api` and `fud-bike-admin` (Nginx/Caddy/Cloudflare) with WebSocket upgrade forwarding on `/socket.io/`.

---

## 3. Daily Database Backups & Restore Verification

- **Daily backup cron (example `02:00` daily):**
  ```cron
  0 2 * * * cd /srv/fud-bike-api && npm run db:backup >> /var/log/fud-bike-backup.log 2>&1
  ```
- **Restore verification drill (run before launch and monthly thereafter):**
  ```bash
  cd /Users/macbook/fud-bike/fud-bike-api
  npm run db:restore-verify
  ```
  Produces a fresh `.sql.gz` dump, validates `gzip -t`, restores into an isolated temporary database, verifies table counts + critical row counts + restored `audit_logs` immutability triggers, and drops the temporary schema automatically.

---

## 4. Campus Pilot Verification Drills

1. **Super Admin Map → Mobile Sync:** Open `fud-bike-admin` → **Campus Places & Zones**, switch to **Satellite** view on FUD Dutse (`11.7104, 9.3826`), click a real building entrance, save the place, and confirm it appears in `fud-bike-student` destination search and fixed-fare quote.
2. **Wallet & Cash Settlement (Biker-Charged `₦10`):**
   - Complete a `₦200` **Wallet** trip → verify Student `-₦200`, Biker `+₦190`, `APP_FEE_POOL` `+₦10`.
   - Complete a `₦200` **Cash** trip → verify Student hands `₦200` cash, Biker Fee Wallet `-₦10`, `APP_FEE_POOL` `+₦10`.
   - Confirm Biker is blocked from going `ONLINE` when Fee Wallet `< ₦100`.
   - In Admin **Finance & Split**, run **Run Daily Settlement Now** and **Run Reconciliation Now** → verify `35% / 15% / 15% / 35%` shares and `0` mismatches.
3. **Android Foreground GPS & Instant Suspension:** On an Android device, go `ONLINE` in `fud-bike-biker`, lock the screen, walk/ride 50m, confirm foreground notification stays active and movement points appear on Admin **Live Map**; then click **Suspend** in Admin **Bikers** and verify immediate lockout on the biker phone.
4. **Break-Glass SOS & Motion Replay:** Trigger **Security SOS** in `fud-bike-student` (confirm dialog), open **Incidents** in `fud-bike-admin`, enter an official investigation reason (`>= 8` chars), inspect the unlocked dossier + **Replay Trail** map scrubber, and verify the immutable `BREAK_GLASS_TRIP_INSPECTED` entry in **Audit Log**.
