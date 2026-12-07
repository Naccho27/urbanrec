-- ================================================================
-- 023_add_totp_last_step.sql
-- Un código 2FA no se puede usar dos veces
--
-- Un código de 6 dígitos es válido durante su período de 30 segundos (y
-- los vecinos, por la tolerancia de reloj). Sin control, quien lo viera
-- en la pantalla o lo interceptara podía usarlo otra vez en ese tiempo.
-- Se guarda el período del último código aceptado en el login y solo se
-- aceptan códigos posteriores.
-- ================================================================

USE residuos_urbanos;

ALTER TABLE users
  ADD COLUMN totp_last_step BIGINT UNSIGNED NULL
    COMMENT 'Período (bloques de 30 s desde 1970) del último código 2FA aceptado en el login. No se acepta un código de ese período o anterior'
    AFTER totp_enabled;

-- Verificación
SHOW COLUMNS FROM users LIKE 'totp_last_step';
