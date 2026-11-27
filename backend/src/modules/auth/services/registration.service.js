'use strict'

// ─────────────────────────────────────────────────────────
// REGISTRO DE CIUDADANOS Y CONFIRMACIÓN DE EMAIL
//
// El ciudadano es el único rol que se crea su propia cuenta. Por eso:
//   - Tiene que confirmar el email antes de poder iniciar sesión: así
//     nadie registra cuentas con emails ajenos.
//   - El registro responde SIEMPRE lo mismo, exista o no el email. Si
//     ya hay una cuenta, en vez de un error se manda un aviso a esa
//     casilla. Así el formulario no sirve para averiguar quién está
//     registrado.
//   - Las cuentas que nunca se confirman se borran a los 7 días: no
//     se guardan datos de gente que no terminó de registrarse.
//
// No hay 2FA para el ciudadano (decisión de usabilidad del documento):
// la cuenta solo permite hacer reclamos y guardar el barrio.
// ─────────────────────────────────────────────────────────

const pool         = require('../../../config/db')
const logger       = require('../../../shared/utils/logger')
const { client }   = require('../../../config/env')
const { ROLES }    = require('../../../shared/utils/roles')
const { escapeHtml } = require('../../../shared/utils/escape-html')
const authModel    = require('../models/auth.model')
const authService  = require('./auth.service')
const emailService = require('../../notifications/services/email.service')
const auditService = require('../../audit/services/audit.service')

const VERIFY_TTL_HOURS      = 24   // vigencia del enlace de confirmación
const MAX_SENDS_PER_HOUR    = 3    // reenvíos por cuenta
const UNVERIFIED_TTL_DAYS   = 7    // cuentas sin confirmar que se borran
const CLEANUP_INTERVAL_MS   = 6 * 60 * 60 * 1000

const userForAudit = (user) => ({ id: user.id, role: user.role, company_id: user.company_id ?? null })

// ── Enviar el enlace de confirmación ─────────────────────
// Devuelve false si se superó el límite de envíos por hora
const sendVerification = async (user) => {
  const [[{ recent }]] = await pool.execute(
    `SELECT COUNT(*) AS recent FROM email_verifications
     WHERE user_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 1 HOUR)`,
    [user.id]
  )
  if (recent >= MAX_SENDS_PER_HOUR) {
    logger.warn(`Confirmación de email: límite por hora alcanzado para user ${user.id}`)
    return false
  }

  // Un enlace nuevo invalida los anteriores
  await pool.execute(
    'UPDATE email_verifications SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
    [user.id]
  )

  const token = authService.generateEmailToken()
  await pool.execute(
    `INSERT INTO email_verifications (user_id, token_hash, expires_at)
     VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR))`,
    [user.id, authService.hashToken(token), VERIFY_TTL_HOURS]
  )

  const link = `${client.url}/confirmar-email?token=${token}`
  await emailService.sendEmail({
    to:      user.email,
    subject: 'Confirmá tu cuenta — UrbanRec',
    text:
      `Hola ${user.name}:\n\n` +
      `Para terminar de crear tu cuenta, confirmá tu email entrando a este enlace ` +
      `(vence en ${VERIFY_TTL_HOURS} horas):\n\n${link}\n\n` +
      `Si no creaste una cuenta en UrbanRec, ignorá este mensaje.`,
    html:
      `<p>Hola ${escapeHtml(user.name)}:</p>` +
      `<p>Para terminar de crear tu cuenta, confirmá tu email.</p>` +
      `<p><a href="${link}">Confirmar mi email</a></p>` +
      `<p>El enlace vence en ${VERIFY_TTL_HOURS} horas. Si no creaste una cuenta en UrbanRec, ignorá este mensaje.</p>`
  })
  return true
}

// Aviso para quien intenta registrarse con un email que ya tiene cuenta
const sendAlreadyRegistered = (user) => emailService.sendEmail({
  to:      user.email,
  subject: 'Ya tenés una cuenta en UrbanRec',
  text:
    `Hola ${user.name}:\n\n` +
    `Alguien intentó crear una cuenta con este email, pero ya tenés una.\n` +
    `Si fuiste vos, iniciá sesión. Si no recordás la contraseña, podés recuperarla desde ` +
    `${client.url}/olvide-mi-contrasena\n\n` +
    `Si no fuiste vos, ignorá este mensaje: tu cuenta no cambió.`,
  html:
    `<p>Hola ${escapeHtml(user.name)}:</p>` +
    `<p>Alguien intentó crear una cuenta con este email, pero ya tenés una.</p>` +
    `<p>Si fuiste vos, iniciá sesión. Si no recordás la contraseña, ` +
    `<a href="${client.url}/olvide-mi-contrasena">podés recuperarla</a>.</p>` +
    `<p>Si no fuiste vos, ignorá este mensaje: tu cuenta no cambió.</p>`
})

// El barrio es opcional, pero si viene tiene que existir y estar activo.
// Se valida antes de responder: que un barrio exista no es secreto.
const assertZone = async (zoneId) => {
  if (!zoneId) return
  const [rows] = await pool.execute('SELECT id FROM zones WHERE id = ? AND is_active = TRUE', [zoneId])
  if (!rows[0]) throw Object.assign(new Error('El barrio elegido no existe'), { statusCode: 400 })
}

// ── Registro ─────────────────────────────────────────────
// El controller responde enseguida y llama a esto en segundo plano: si
// esperara, crear una cuenta (bcrypt) tardaría más que avisar que ya
// existe, y por el tiempo se podría deducir qué emails están registrados.
const register = async ({ name, email, password, zone_id, ip, userAgent }) => {
  const existing = await authModel.findByEmail(email)

  if (existing) {
    // Cuenta de ciudadano sin confirmar: probablemente la misma persona
    // que no encontró el mail. Se reenvía el enlace.
    if (existing.role === ROLES.CITIZEN && !existing.email_verified_at && existing.is_active) {
      await sendVerification(existing)
    } else if (existing.is_active && !existing.deleted_at) {
      await sendAlreadyRegistered(existing)
    }
    return null
  }

  const passwordHash = await authService.hashPassword(password)
  let result
  try {
    ;[result] = await pool.execute(
      `INSERT INTO users (name, email, password_hash, role, zone_id, is_active)
       VALUES (?, ?, ?, ?, ?, TRUE)`,
      [name, email, passwordHash, ROLES.CITIZEN, zone_id || null]
    )
  } catch (err) {
    // Dos registros simultáneos con el mismo email: el UNIQUE lo frena
    if (err.code === 'ER_DUP_ENTRY') return null
    throw err
  }

  const user = { id: result.insertId, name, email, role: ROLES.CITIZEN, company_id: null }
  await sendVerification(user)
  await auditService.record({
    requestingUser: userForAudit(user),
    action:     auditService.ACTIONS.REGISTER,
    entity:     auditService.ENTITIES.USER,
    entity_id:  user.id,
    new_values: { name, email, zone_id: zone_id || null },
    ip_address: ip,
    user_agent: userAgent
  })
  return user
}

// ── Confirmar el email ───────────────────────────────────
const verifyEmail = async ({ token, ip, userAgent }) => {
  const conn = await pool.getConnection()
  let user
  try {
    await conn.beginTransaction()
    const [rows] = await conn.execute(
      `SELECT ev.id, u.id AS user_id, u.name, u.email, u.role
       FROM email_verifications ev
       INNER JOIN users u ON u.id = ev.user_id
       WHERE ev.token_hash = ?
       AND ev.used_at IS NULL
       AND ev.expires_at > NOW()
       AND u.is_active = TRUE
       AND u.deleted_at IS NULL
       FOR UPDATE`,
      [authService.hashToken(token)]
    )
    if (!rows[0]) {
      throw Object.assign(
        new Error('El enlace no es válido o ya venció. Pedí uno nuevo desde la pantalla de inicio de sesión.'),
        { statusCode: 400 }
      )
    }
    const row = rows[0]
    user = { id: row.user_id, name: row.name, email: row.email, role: row.role, company_id: null }

    await conn.execute(
      'UPDATE email_verifications SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
      [user.id]
    )
    await conn.execute(
      'UPDATE users SET email_verified_at = NOW() WHERE id = ? AND email_verified_at IS NULL',
      [user.id]
    )
    await conn.commit()
  } catch (err) {
    await conn.rollback()
    throw err
  } finally {
    conn.release()
  }

  await auditService.record({
    requestingUser: userForAudit(user),
    action:    auditService.ACTIONS.EMAIL_VERIFIED,
    entity:    auditService.ENTITIES.USER,
    entity_id: user.id,
    ip_address: ip,
    user_agent: userAgent
  })
  return user
}

// ── Reenviar el enlace ───────────────────────────────────
// Respuesta siempre igual (el controller no informa el resultado)
const resendVerification = async ({ email }) => {
  const user = await authModel.findByEmail(email)
  if (!user || user.role !== ROLES.CITIZEN || user.email_verified_at || !user.is_active) return false
  return sendVerification(user)
}

// ── Limpieza de cuentas sin confirmar ────────────────────
// Solo ciudadanos: las cuentas del personal nacen verificadas
const purgeUnverified = async () => {
  const [result] = await pool.execute(
    `DELETE FROM users
     WHERE role = ?
     AND email_verified_at IS NULL
     AND created_at < DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [ROLES.CITIZEN, UNVERIFIED_TTL_DAYS]
  )
  if (result.affectedRows > 0) {
    logger.info(`Limpieza: ${result.affectedRows} cuenta(s) de ciudadano sin confirmar eliminadas`)
  }
  return result.affectedRows
}

const startCleanup = () => {
  const run = () => purgeUnverified().catch(err => logger.error(`Limpieza de cuentas: ${err.message}`))
  setTimeout(run, 10 * 1000)
  setInterval(run, CLEANUP_INTERVAL_MS)
}

module.exports = {
  assertZone,
  register,
  verifyEmail,
  resendVerification,
  purgeUnverified,
  startCleanup,
  VERIFY_TTL_HOURS,
  UNVERIFIED_TTL_DAYS
}
