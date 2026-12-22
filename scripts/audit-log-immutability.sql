-- Enforce append-only immutability on audit_logs (compatible with MariaDB 10.4+ & MySQL 8.0+)
-- Run after Prisma creates the `audit_logs` table.

USE fud_bike;

DROP TRIGGER IF EXISTS trg_audit_logs_no_update;
DROP TRIGGER IF EXISTS trg_audit_logs_no_delete;

DELIMITER //

CREATE TRIGGER trg_audit_logs_no_update
BEFORE UPDATE ON audit_logs
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'audit_logs is append-only: UPDATE is forbidden';
END//

CREATE TRIGGER trg_audit_logs_no_delete
BEFORE DELETE ON audit_logs
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'audit_logs is append-only: DELETE is forbidden';
END//

DELIMITER ;

-- Also restrict table-level privileges on audit_logs for fud_app
GRANT SELECT, INSERT ON fud_bike.audit_logs TO 'fud_app'@'127.0.0.1';
GRANT SELECT, INSERT ON fud_bike.audit_logs TO 'fud_app'@'localhost';
FLUSH PRIVILEGES;
