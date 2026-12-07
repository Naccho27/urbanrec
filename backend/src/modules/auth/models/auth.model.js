'use strict'

const pool = require('../../../config/db')

// Busca un usuario por email incluyendo todos los campos
// necesarios para el proceso de login y TOTP.
// Retorna el usuario o null si no existe.
const findByEmail = async (email) => {
  const [rows] = await pool.execute(
    `SELECT
      id,
      name,
      email,
      password_hash,
      role,
      company_id,
      totp_secret,
      totp_pending_secret,
      totp_enabled,
      is_active,
      deleted_at,
      email_verified_at,
      zone_id
    FROM users
    WHERE email = ?
    LIMIT 1`,
    [email]
  )
  return rows[0] || null
}

// Busca un usuario por ID — usado para refresh token
const findById = async (id) => {
  const [rows] = await pool.execute(
    `SELECT
      id,
      name,
      email,
      role,
      company_id,
      totp_enabled,
      is_active,
      deleted_at,
      password_changed_at,
      email_verified_at,
      zone_id
    FROM users
    WHERE id = ?
    LIMIT 1`,
    [id]
  )
  return rows[0] || null
}

// Registra un intento de login (exitoso o fallido)
// para el dashboard de seguridad del admin
const registerLoginAttempt = async ({ email, success, ip_address, user_agent }) => {
  await pool.execute(
    `INSERT INTO login_attempts
      (email, success, ip_address, user_agent)
    VALUES (?, ?, ?, ?)`,
    [email, success, ip_address || null, user_agent || null]
  )
}

// Intentos fallidos de una cuenta en los últimos minutos, contados desde
// el último ingreso exitoso (un login correcto reinicia el contador).
// Cuenta tanto contraseñas como códigos 2FA incorrectos.
const countRecentFailures = async (email, minutes) => {
  const [[row]] = await pool.execute(
    `SELECT COUNT(*) AS total
     FROM login_attempts
     WHERE email = ?
     AND success = FALSE
     AND attempted_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
     AND attempted_at > COALESCE(
       (SELECT MAX(s.attempted_at) FROM login_attempts s WHERE s.email = ? AND s.success = TRUE),
       '1970-01-01'
     )`,
    [email, minutes, email]
  )
  return Number(row.total)
}

module.exports = {
  countRecentFailures,
  findByEmail,
  findById,
  registerLoginAttempt
}