-- ================================================================
-- 018_create_password_resets.sql
-- Recuperación de contraseña por email y cierre de sesiones
--
-- 1. password_resets: un registro por cada enlace de recuperación.
--    Se guarda solo el HASH SHA-256 del token, nunca el token: si
--    alguien lee la base, no puede usar los enlaces pendientes.
--    El enlace vence a los 30 minutos y sirve una sola vez.
--
-- 2. users.password_changed_at: momento del último cambio de
--    contraseña. Todo token (JWT) emitido ANTES de ese momento deja de
--    servir, así que cambiar o recuperar la contraseña cierra las
--    sesiones abiertas en otros dispositivos.
-- ================================================================

USE residuos_urbanos;

ALTER TABLE users
  ADD COLUMN password_changed_at TIMESTAMP NULL
    COMMENT 'Último cambio de contraseña. Los tokens emitidos antes de este momento se rechazan (cierra las sesiones abiertas)'
    AFTER password_hash;

CREATE TABLE password_resets (
  id            INT UNSIGNED  AUTO_INCREMENT PRIMARY KEY       COMMENT 'Identificador del pedido de recuperación',
  user_id       INT UNSIGNED  NOT NULL                         COMMENT 'Usuario que pidió recuperar la contraseña',
  token_hash    CHAR(64)      NOT NULL UNIQUE                  COMMENT 'SHA-256 del token enviado por email. El token en sí nunca se guarda',
  expires_at    TIMESTAMP     NOT NULL                         COMMENT 'Vencimiento del enlace (30 minutos después de pedirlo)',
  used_at       TIMESTAMP     NULL                             COMMENT 'Cuándo se usó o se invalidó. NULL = todavía disponible',
  requested_ip  VARCHAR(45)   NULL                             COMMENT 'IP desde la que se pidió (IPv4 o IPv6), para auditoría',
  created_at    TIMESTAMP     DEFAULT CURRENT_TIMESTAMP        COMMENT 'Cuándo se pidió',

  INDEX idx_user_created (user_id, created_at),

  -- Si se borra el usuario, se borran sus pedidos de recuperación
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE

) COMMENT = 'Enlaces de recuperación de contraseña. Un solo uso, vencen a los 30 minutos y se guarda solo el hash';

-- Verificación
SHOW COLUMNS FROM users LIKE 'password%';
DESCRIBE password_resets;
