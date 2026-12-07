'use strict'

// ─────────────────────────────────────────────────────────
// RECUPERACIÓN Y CAMBIO DE CONTRASEÑA
//
// Flujo de recuperación ("olvidé mi contraseña"):
//   1. POST /auth/forgot-password con el email. Si la cuenta existe,
//      se manda un enlace con un token aleatorio. La respuesta es
//      siempre la misma, exista o no: así nadie puede averiguar qué
//      emails están registrados.
//   2. POST /auth/reset-password con el token y la contraseña nueva.
//      El token sirve una sola vez y vence a los 30 minutos.
//
// En la base se guarda solo el hash SHA-256 del token: quien lea la
// tabla no puede usar los enlaces pendientes. (No hace falta bcrypt:
// el token tiene 256 bits aleatorios, no se puede adivinar por fuerza
// bruta como una contraseña elegida por una persona.)
//
// Cambiar la contraseña, por cualquiera de las dos vías, cierra las
// sesiones abiertas: los tokens emitidos antes de password_changed_at
// se rechazan (ver auth.service.issuedBeforePasswordChange).
//
// El 2FA no se toca: si la cuenta tiene TOTP, después de recuperar la
// contraseña igual hace falta el código para entrar.
// ─────────────────────────────────────────────────────────

const pool         = require('../../../config/db')
const logger       = require('../../../shared/utils/logger')
const cache        = require('../../../shared/services/cache.service')
const { client }   = require('../../../config/env')
const authModel    = require('../models/auth.model')
const authService  = require('./auth.service')
const emailService = require('../../notifications/services/email.service')
const auditService = require('../../audit/services/audit.service')
const { escapeHtml } = require('../../../shared/utils/escape-html')

const TOKEN_TTL_MIN         = 30   // vigencia del enlace
const MAX_REQUESTS_PER_HOUR = 3    // pedidos por cuenta, para no llenar la casilla de nadie

const { hashToken } = authService

const userForAudit = (user) => ({ id: user.id, role: user.role, company_id: user.company_id })

// ── 1. Pedir el enlace ───────────────────────────────────
// No lanza errores hacia el cliente: el controller responde siempre lo
// mismo. Devuelve true si se envió un enlace (útil para los tests).
const requestReset = async ({ email, ip, userAgent }) => {
  const user = await authModel.findByEmail(email)
  if (!user || !user.is_active || user.deleted_at) return false

  const [[{ recent }]] = await pool.execute(
    `SELECT COUNT(*) AS recent FROM password_resets
     WHERE user_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 1 HOUR)`,
    [user.id]
  )
  if (recent >= MAX_REQUESTS_PER_HOUR) {
    logger.warn(`Recuperación de contraseña: límite por hora alcanzado para user ${user.id}`)
    return false
  }

  // Un enlace nuevo invalida los anteriores que no se usaron
  await pool.execute(
    'UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
    [user.id]
  )

  const token = authService.generateEmailToken()   // 64 caracteres hexadecimales
  await pool.execute(
    `INSERT INTO password_resets (user_id, token_hash, expires_at, requested_ip)
     VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), ?)`,
    [user.id, hashToken(token), TOKEN_TTL_MIN, ip || null]
  )

  const link = `${client.url}/restablecer-contrasena?token=${token}`
  await emailService.sendEmail({
    to:      user.email,
    subject: 'Recuperar tu contraseña — UrbanRec',
    text:
      `Hola ${user.name}:\n\n` +
      `Recibimos un pedido para cambiar la contraseña de tu cuenta.\n` +
      `Para elegir una nueva, entrá a este enlace (vence en ${TOKEN_TTL_MIN} minutos y sirve una sola vez):\n\n` +
      `${link}\n\n` +
      `Si no fuiste vos, ignorá este mensaje: tu contraseña no cambia.`,
    html:
      `<p>Hola ${escapeHtml(user.name)}:</p>` +
      `<p>Recibimos un pedido para cambiar la contraseña de tu cuenta.</p>` +
      `<p><a href="${link}">Elegir una contraseña nueva</a></p>` +
      `<p>El enlace vence en ${TOKEN_TTL_MIN} minutos y sirve una sola vez.</p>` +
      `<p>Si no fuiste vos, ignorá este mensaje: tu contraseña no cambia.</p>`
  })

  await auditService.record({
    requestingUser: userForAudit(user),
    action:    auditService.ACTIONS.PASSWORD_RESET_REQUESTED,
    entity:    auditService.ENTITIES.USER,
    entity_id: user.id,
    ip_address: ip,
    user_agent: userAgent
  })

  return true
}

// ── Invitación a una cuenta nueva ────────────────────────
// Cuando el operador de una empresa da de alta a un conductor, no elige
// su contraseña (así nadie más la conoce): el conductor recibe un enlace
// para crearla. Usa la misma tabla y la misma pantalla que la
// recuperación de contraseña, pero el enlace vence a las 72 horas.
const INVITE_TTL_HOURS = 72

const sendInvitation = async ({ user, invitedBy, ip }) => {
  // Una invitación nueva invalida las anteriores que no se usaron
  await pool.execute(
    'UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
    [user.id]
  )

  const token = authService.generateEmailToken()
  await pool.execute(
    `INSERT INTO password_resets (user_id, token_hash, expires_at, requested_ip)
     VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR), ?)`,
    [user.id, hashToken(token), INVITE_TTL_HOURS, ip || null]
  )

  const link = `${client.url}/restablecer-contrasena?token=${token}&invitacion=1`
  await emailService.sendEmail({
    to:      user.email,
    subject: 'Tu cuenta en UrbanRec',
    text:
      `Hola ${user.name}:\n\n` +
      `${invitedBy} te dio de alta como conductor en UrbanRec, el sistema de recolección de residuos de Villa María.\n` +
      `Para empezar, elegí tu contraseña en este enlace (vence en ${INVITE_TTL_HOURS} horas y sirve una sola vez):\n\n` +
      `${link}\n\n` +
      `Si no esperabas este mensaje, ignoralo.`,
    html:
      `<p>Hola ${escapeHtml(user.name)}:</p>` +
      `<p>${escapeHtml(invitedBy)} te dio de alta como conductor en UrbanRec, el sistema de recolección de residuos de Villa María.</p>` +
      `<p><a href="${link}">Elegir mi contraseña</a></p>` +
      `<p>El enlace vence en ${INVITE_TTL_HOURS} horas y sirve una sola vez.</p>` +
      `<p>Si no esperabas este mensaje, ignoralo.</p>`
  })
  return true
}

// Aviso por mail de que la contraseña cambió: si no fue el dueño de la
// cuenta, se entera enseguida
const sendChangedNotice = (user) => emailService.sendEmail({
  to:      user.email,
  subject: 'Tu contraseña cambió — UrbanRec',
  text:
    `Hola ${user.name}:\n\n` +
    `La contraseña de tu cuenta se cambió recién y se cerraron las sesiones abiertas.\n` +
    `Si no fuiste vos, avisale de inmediato al administrador del sistema.`,
  html:
    `<p>Hola ${escapeHtml(user.name)}:</p>` +
    `<p>La contraseña de tu cuenta se cambió recién y se cerraron las sesiones abiertas.</p>` +
    `<p>Si no fuiste vos, avisale de inmediato al administrador del sistema.</p>`
})

// Guarda la contraseña nueva y marca el momento del cambio.
// password_changed_at se calcula en Node (no con NOW() de MySQL) para
// que coincida con el reloj que firma los tokens: si la base estuviera
// unos segundos adelantada, el token nuevo nacería ya revocado.
const savePassword = async (executor, userId, newPassword) => {
  const passwordHash = await authService.hashPassword(newPassword)
  await executor.execute(
    'UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?',
    [passwordHash, new Date(), userId]
  )
  // Las conexiones en tiempo real abiertas con la contraseña anterior se
  // cierran; la sesión actual (cambio desde la app) se reconecta sola
  require('../../../socket/rooms').disconnectUser(userId)
}

// ── 2. Usar el enlace ────────────────────────────────────
const resetPassword = async ({ token, newPassword, ip, userAgent }) => {
  const conn = await pool.getConnection()
  let user
  try {
    await conn.beginTransaction()

    // FOR UPDATE bloquea la fila: si llegan dos pedidos con el mismo
    // enlace al mismo tiempo, el segundo espera y ya lo encuentra usado
    const [rows] = await conn.execute(
      `SELECT pr.id, u.id AS user_id, u.name, u.email, u.role, u.company_id
       FROM password_resets pr
       INNER JOIN users u ON u.id = pr.user_id
       WHERE pr.token_hash = ?
       AND pr.used_at IS NULL
       AND pr.expires_at > NOW()
       AND u.is_active = TRUE
       AND u.deleted_at IS NULL
       FOR UPDATE`,
      [hashToken(token)]
    )
    if (!rows[0]) {
      throw Object.assign(
        new Error('El enlace no es válido o ya venció. Pedí uno nuevo.'),
        { statusCode: 400 }
      )
    }
    const row = rows[0]
    user = { id: row.user_id, name: row.name, email: row.email, role: row.role, company_id: row.company_id }

    // Se consume este enlace y cualquier otro pendiente de la cuenta
    await conn.execute(
      'UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
      [user.id]
    )
    await savePassword(conn, user.id, newPassword)
    await conn.commit()
  } catch (err) {
    await conn.rollback()
    throw err
  } finally {
    conn.release()
  }

  await cache.del(`activity:${user.id}`)
  await auditService.record({
    requestingUser: userForAudit(user),
    action:    auditService.ACTIONS.PASSWORD_RESET,
    entity:    auditService.ENTITIES.USER,
    entity_id: user.id,
    ip_address: ip,
    user_agent: userAgent
  })
  await sendChangedNotice(user)

  return user
}

// ── Cambio de contraseña desde la sesión ─────────────────
// Pide la contraseña actual: con una sesión robada (un celular sin
// bloquear) no alcanza para cambiarla y dejar afuera al dueño.
const changePassword = async ({ userId, currentPassword, newPassword, ip, userAgent }) => {
  const [rows] = await pool.execute(
    'SELECT id, name, email, role, company_id, password_hash FROM users WHERE id = ?',
    [userId]
  )
  const user = rows[0]
  if (!user) throw Object.assign(new Error('Usuario no encontrado'), { statusCode: 404 })

  const ok = await authService.comparePassword(currentPassword, user.password_hash)
  if (!ok) {
    await auditService.record({
      requestingUser: userForAudit(user),
      action:     auditService.ACTIONS.LOGIN_FAILED,
      entity:     auditService.ENTITIES.USER,
      entity_id:  user.id,
      new_values: { reason: 'contraseña actual incorrecta al cambiar la contraseña' },
      ip_address: ip,
      user_agent: userAgent
    })
    throw Object.assign(new Error('La contraseña actual es incorrecta'), { statusCode: 401 })
  }

  if (await authService.comparePassword(newPassword, user.password_hash)) {
    throw Object.assign(new Error('La contraseña nueva tiene que ser distinta de la actual'), { statusCode: 400 })
  }

  await savePassword(pool, user.id, newPassword)
  await auditService.record({
    requestingUser: userForAudit(user),
    action:    auditService.ACTIONS.PASSWORD_CHANGED,
    entity:    auditService.ENTITIES.USER,
    entity_id: user.id,
    ip_address: ip,
    user_agent: userAgent
  })
  await sendChangedNotice(user)

  return user
}

module.exports = {
  sendInvitation,
  INVITE_TTL_HOURS,
  requestReset,
  resetPassword,
  changePassword,
  // exportadas para los tests
  hashToken,
  TOKEN_TTL_MIN
}
