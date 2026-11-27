-- ================================================================
-- 019_add_citizen_accounts.sql
-- Cuentas de ciudadano: registro con verificación de email y barrio
--
-- El ciudadano puede usar el sistema sin cuenta (horarios, mapa y
-- avisos). La cuenta es para hacer reclamos y seguirlos, y para
-- guardar su barrio y recuperarlo desde otro dispositivo.
--
-- 1. users.email_verified_at: el ciudadano se registra solo, así que
--    hay que confirmar que el email es suyo antes de dejarlo entrar.
--    Las cuentas del personal las crea el admin con emails
--    institucionales: se marcan como verificadas.
-- 2. users.zone_id: barrio del ciudadano (no se guarda el domicilio).
-- 3. email_verifications: enlaces de confirmación. Igual que en
--    password_resets, se guarda solo el hash SHA-256 del token.
-- ================================================================

USE residuos_urbanos;

ALTER TABLE users
  ADD COLUMN email_verified_at TIMESTAMP NULL
    COMMENT 'Cuándo se confirmó el email. NULL = sin confirmar (el ciudadano no puede iniciar sesión hasta confirmarlo)'
    AFTER email,
  ADD COLUMN zone_id INT UNSIGNED NULL
    COMMENT 'Barrio del ciudadano. Solo el barrio: el domicilio no se guarda'
    AFTER company_id,
  ADD INDEX idx_unverified (role, email_verified_at, created_at),
  -- Si se da de baja un barrio, el ciudadano queda sin barrio asignado
  ADD CONSTRAINT fk_users_zone FOREIGN KEY (zone_id) REFERENCES zones(id) ON DELETE SET NULL;

-- Cuentas del personal ya existentes: creadas por el admin, se dan por verificadas
UPDATE users
SET email_verified_at = created_at
WHERE role <> 'citizen' AND email_verified_at IS NULL;

CREATE TABLE email_verifications (
  id            INT UNSIGNED  AUTO_INCREMENT PRIMARY KEY       COMMENT 'Identificador del enlace de confirmación',
  user_id       INT UNSIGNED  NOT NULL                         COMMENT 'Cuenta a confirmar',
  token_hash    CHAR(64)      NOT NULL UNIQUE                  COMMENT 'SHA-256 del token enviado por email. El token en sí nunca se guarda',
  expires_at    TIMESTAMP     NOT NULL                         COMMENT 'Vencimiento del enlace (24 horas después de enviarlo)',
  used_at       TIMESTAMP     NULL                             COMMENT 'Cuándo se usó o se invalidó. NULL = todavía disponible',
  created_at    TIMESTAMP     DEFAULT CURRENT_TIMESTAMP        COMMENT 'Cuándo se envió',

  INDEX idx_user_created (user_id, created_at),

  -- Si se borra la cuenta, se borran sus enlaces
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE

) COMMENT = 'Enlaces de confirmación de email de los ciudadanos. Un solo uso, vencen a las 24 horas y se guarda solo el hash';

-- Verificación
SHOW COLUMNS FROM users WHERE Field IN ('email_verified_at', 'zone_id');
SELECT role, COUNT(*) AS total, SUM(email_verified_at IS NOT NULL) AS verificados
FROM users GROUP BY role;
