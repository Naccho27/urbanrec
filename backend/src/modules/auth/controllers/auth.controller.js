'use strict'

const authModel    = require('../models/auth.model')
const authService  = require('../services/auth.service')
const totpService  = require('../services/totp.service')
const pool         = require('../../../config/db')
const { ok, fail } = require('../../../shared/utils/responses')
const { ROLES }    = require('../../../shared/utils/roles')
const auditService = require('../../audit/services/audit.service')
const passwordResetService = require('../services/password-reset.service')
const registrationService  = require('../services/registration.service')
const logger       = require('../../../shared/utils/logger')

// Registra en auditoría una acción de autenticación con IP y navegador.
// user puede ser null (intento de login con un email que no existe).
// En los intentos fallidos sobre una cuenta existente, user_id es la
// cuenta atacada: así el admin puede filtrar "intentos contra mi usuario".
const auditAuth = (req, user, action, new_values = null) =>
  auditService.record({
    requestingUser: user ? { id: user.id, role: user.role, company_id: user.company_id } : null,
    action,
    entity:    auditService.ENTITIES.USER,
    entity_id: user?.id ?? null,
    new_values,
    ...auditService.fromRequest(req)
  })

// ── Límite de intentos por cuenta ────────────────────────
// 5 intentos fallidos (contraseña o código 2FA) en 15 minutos bloquean
// esa cuenta hasta que pase la ventana. Antes solo había límite por IP:
// quien probara contraseñas o códigos desde muchas IPs no tenía freno.
// La respuesta es la misma exista o no el email, para no revelar cuáles
// están registrados. Un ingreso correcto reinicia el contador.
const MAX_FAILED_ATTEMPTS = 5
const FAILED_WINDOW_MIN   = 15

const tooManyFailures = async (email) =>
  (await authModel.countRecentFailures(email, FAILED_WINDOW_MIN)) >= MAX_FAILED_ATTEMPTS

const failTooMany = (res) =>
  fail(res, `Demasiados intentos fallidos para esta cuenta. Probá de nuevo en ${FAILED_WINDOW_MIN} minutos.`, 429)

// Helper para setear las cookies de auth
// Se reutiliza en login y verifyTOTPLogin
const setAuthCookies = (res, accessToken, refreshToken) => {
  const isProd = process.env.NODE_ENV === 'production'

  res.cookie('accessToken', accessToken, {
    httpOnly: true,           // JS no puede leerla — protección XSS
    secure:   isProd,         // solo HTTPS en producción
    sameSite: 'strict',       // protección CSRF
    maxAge:   8 * 60 * 60 * 1000  // 8 horas en ms
  })

  res.cookie('refreshToken', refreshToken, {
    httpOnly: true,
    secure:   isProd,
    sameSite: 'strict',
    maxAge:   7 * 24 * 60 * 60 * 1000  // 7 días en ms
  })
}

// ── Login ─────────────────────────────────────────────────
const login = async (req, res) => {
  const { email, password } = req.body
  const ip         = req.ip
  const user_agent = req.headers['user-agent']

  if (await tooManyFailures(email)) {
    await authModel.registerLoginAttempt({ email, success: false, ip, user_agent })
    return failTooMany(res)
  }

  const user = await authModel.findByEmail(email)

  if (!user || !user.is_active || user.deleted_at) {
    // Misma demora que con una cuenta real (ver comparePassword)
    await authService.comparePassword(password, null)
    await authModel.registerLoginAttempt({ email, success: false, ip, user_agent })
    await auditAuth(req, user && user.is_active ? user : null, auditService.ACTIONS.LOGIN_FAILED,
      { email, reason: user ? 'cuenta inactiva' : 'email inexistente' })
    return fail(res, 'Credenciales inválidas', 401)
  }

  const passwordOk = await authService.comparePassword(password, user.password_hash)
  if (!passwordOk) {
    await authModel.registerLoginAttempt({ email, success: false, ip, user_agent })
    await auditAuth(req, user, auditService.ACTIONS.LOGIN_FAILED, { email, reason: 'contraseña incorrecta' })
    return fail(res, 'Credenciales inválidas', 401)
  }

  // Si tiene TOTP activo → respuesta intermedia
  // Emite un token temporal que habilita el paso 2 del login
  // Sin este token, /2fa/verify-login rechaza el request
  // (El intento se registra en el paso 2, con el resultado del código:
  // antes se registraba acá como fallido y sumaba al límite por cuenta)
  if (user.totp_enabled) {
    const pendingToken = authService.signPendingToken(user.id)

    return ok(res, {
      requiresTOTP: true,
      pendingToken
    }, 'Se requiere código de autenticación', 200)
  }

  // Ciudadano que todavía no confirmó su email. Se informa con un código
  // para que el frontend ofrezca reenviar el enlace. (Solo se llega acá
  // con la contraseña correcta, así que no revela nada a un tercero.)
  if (user.role === ROLES.CITIZEN && !user.email_verified_at) {
    return res.status(403).json({
      ok:      false,
      code:    'EMAIL_NOT_VERIFIED',
      message: 'Confirmá tu email antes de iniciar sesión. Si no te llegó el mail, podés pedir otro.'
    })
  }

  if (user.role === ROLES.ADMIN && !user.totp_enabled) {
    return fail(res, 'El rol administrador requiere autenticación de dos factores. Configure TOTP antes de continuar.', 403)
  }

  const payload      = authService.buildTokenPayload(user)
  const accessToken  = authService.signToken(payload)
  const refreshToken = authService.signRefreshToken(payload)

  // Setear cookies httpOnly en lugar de devolver tokens en el body
  setAuthCookies(res, accessToken, refreshToken)

  await authModel.registerLoginAttempt({ email, success: true, ip, user_agent })
  await auditAuth(req, user, auditService.ACTIONS.LOGIN, { method: 'contraseña' })

   return ok(res, {
    // En desarrollo devolvemos el token también en el body
    // para poder probarlo en Postman con Bearer.
    // En producción el frontend usa la cookie directamente.
    ...(process.env.NODE_ENV === 'development' && { accessToken }),
    user: {
      id:         user.id,
      name:       user.name,
      email:      user.email,
      role:       user.role,
      company_id: user.company_id
    }
  }, 'Login exitoso')
}

// ── Verificar TOTP durante el login ──────────────────────
// Paso 2 del login. Requiere el pendingToken emitido en el paso 1,
// lo que garantiza que el usuario ya validó email y contraseña.
const verifyTOTPLogin = async (req, res) => {
  const { pendingToken, token } = req.body
  const ip         = req.ip
  const user_agent = req.headers['user-agent']

  // Verificar el token temporal del paso 1
  let decoded
  try {
    decoded = authService.verifyToken(pendingToken)
  } catch (jwtErr) {
    if (jwtErr.name === 'TokenExpiredError') {
      return fail(res, 'La sesión de autenticación expiró. Inicie sesión nuevamente', 401)
    }
    return fail(res, 'Token de sesión inválido', 401)
  }

  // Verificar que el token sea específicamente para completar el 2FA
  // Impide usar un accessToken normal para saltarse el paso de contraseña
  if (decoded.purpose !== 'totp_pending') {
    return fail(res, 'Token inválido para esta operación', 401)
  }

  const userId = decoded.id

  const [rows] = await pool.execute(
    'SELECT id, name, email, role, company_id, totp_secret, totp_enabled, totp_last_step, is_active, deleted_at FROM users WHERE id = ? LIMIT 1',
    [userId]
  )
  const user = rows[0]

  if (!user || !user.is_active || user.deleted_at) {
    return fail(res, 'Usuario no encontrado', 404)
  }

  // Mismo límite por cuenta que la contraseña: sin esto, quien tuviera
  // la contraseña podía probar códigos de 6 dígitos desde muchas IPs
  if (await tooManyFailures(user.email)) {
    return failTooMany(res)
  }

  if (!user.totp_enabled || !user.totp_secret) {
    return fail(res, 'TOTP no configurado para este usuario', 400)
  }

  // checkLoginCode además rechaza un código ya usado (si alguien lo vio
  // en la pantalla o lo interceptó, no puede reutilizarlo en su ventana)
  const step  = totpService.checkLoginCode(user.totp_secret, token, user.totp_last_step)
  const valid = step !== null
  if (!valid) {
    await authModel.registerLoginAttempt({ email: user.email, success: false, ip, user_agent })
    await auditAuth(req, user, auditService.ACTIONS.LOGIN_FAILED, { email: user.email, reason: 'código TOTP inválido' })
    return fail(res, 'Código de autenticación inválido o expirado', 401)
  }

  // Se guarda el período del código usado; si el secret estaba cifrado con
  // el formato anterior (AES-CBC), se vuelve a cifrar con AES-GCM
  await pool.execute(
    'UPDATE users SET totp_last_step = ?, totp_secret = ? WHERE id = ?',
    [step, totpService.upgradeEncryption(user.totp_secret), user.id]
  )

  const payload      = authService.buildTokenPayload(user)
  const accessToken  = authService.signToken(payload)
  const refreshToken = authService.signRefreshToken(payload)

  setAuthCookies(res, accessToken, refreshToken)

  await authModel.registerLoginAttempt({ email: user.email, success: true, ip, user_agent })
  await auditAuth(req, user, auditService.ACTIONS.LOGIN, { method: 'contraseña + TOTP' })

  return ok(res, {
    ...(process.env.NODE_ENV === 'development' && { accessToken }),
    user: {
      id:         user.id,
      name:       user.name,
      email:      user.email,
      role:       user.role,
      company_id: user.company_id
    }
  }, 'Login exitoso')
}

// ── Refresh token ─────────────────────────────────────────
const refreshToken = async (req, res) => {
  // Lee el refresh token de la cookie o del body (compatibilidad Postman)
  const token = req.cookies?.refreshToken || req.body.refreshToken

  if (!token) return fail(res, 'Token requerido', 400)

  let decoded
  try {
    decoded = authService.verifyToken(token)
  } catch {
    return fail(res, 'Refresh token inválido o expirado', 401)
  }

  // Solo se acepta un refresh token. Antes se aceptaba cualquier token
  // firmado por el servidor, incluido el pendingToken que se entrega
  // después de la contraseña y ANTES del código TOTP: con solo la
  // contraseña se podía canjear por una sesión completa y saltear el 2FA.
  if (decoded.purpose !== 'refresh') {
    return fail(res, 'Refresh token inválido o expirado', 401)
  }

  const user = await authModel.findById(decoded.id)

  if (!user || !user.is_active || user.deleted_at) {
    return fail(res, 'Usuario no válido', 401)
  }

  if (authService.issuedBeforePasswordChange(decoded, user)) {
    res.clearCookie('accessToken')
    res.clearCookie('refreshToken')
    return fail(res, 'La contraseña cambió. Inicie sesión nuevamente', 401)
  }

  // Sesión cerrada con logout: el refresh token quedó revocado
  if (await authService.isRevoked(decoded)) {
    res.clearCookie('accessToken')
    res.clearCookie('refreshToken')
    return fail(res, 'Sesión cerrada. Inicie sesión nuevamente', 401)
  }

  // El token de acceso anterior deja de valer: si no, cada renovación
  // dejaba vivo un token más que el logout no alcanzaba a revocar
  if (req.cookies?.accessToken) {
    try {
      await authService.revokeToken(authService.verifyToken(req.cookies.accessToken))
    } catch {
      // Ya vencido o inválido: no hace falta revocarlo
    }
  }

  const payload     = authService.buildTokenPayload(user)
  const accessToken = authService.signToken(payload)

  // Solo renovamos el accessToken
  res.cookie('accessToken', accessToken, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge:   8 * 60 * 60 * 1000
  })

  return ok(res, null, 'Token renovado')
}

// ── Registro de ciudadano ─────────────────────────────────
// Igual que forgot-password: responde lo mismo y enseguida, exista o no
// el email, y hace el trabajo después. El barrio sí se valida antes,
// porque que un barrio exista no es información privada.
const register = async (req, res) => {
  const { name, email, password, zone_id } = req.body
  await registrationService.assertZone(zone_id)

  const { ip_address, user_agent } = auditService.fromRequest(req)
  registrationService
    .register({ name, email, password, zone_id, ip: ip_address, userAgent: user_agent })
    .catch(err => logger.error(`Registro de ciudadano: ${err.message}`))

  return ok(res, null,
    `Te enviamos un mail a ${email} para confirmar la cuenta. Revisá también la carpeta de spam.`, 201)
}

// ── Confirmar email ───────────────────────────────────────
const verifyEmail = async (req, res) => {
  const { ip_address, user_agent } = auditService.fromRequest(req)
  await registrationService.verifyEmail({ token: req.body.token, ip: ip_address, userAgent: user_agent })
  return ok(res, null, 'Email confirmado. Ya podés iniciar sesión.')
}

// ── Reenviar el enlace de confirmación ────────────────────
const resendVerification = async (req, res) => {
  registrationService
    .resendVerification({ email: req.body.email })
    .catch(err => logger.error(`Reenvío de confirmación: ${err.message}`))
  return ok(res, null,
    'Si hay una cuenta pendiente de confirmar con ese email, te enviamos un enlace nuevo.')
}

// ── Datos del usuario logueado ────────────────────────────
// El frontend lo usa al abrir la app para saber quién es, qué rol
// tiene (qué pantallas mostrar) y, si es ciudadano, cuál es su barrio
const me = async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT
       u.id, u.name, u.email, u.role, u.company_id, u.phone,
       u.totp_enabled, u.email_verified_at, u.created_at,
       c.name AS company_name,
       z.id   AS zone_id,
       z.name AS zone_name
     FROM users u
     LEFT JOIN companies c ON c.id = u.company_id
     LEFT JOIN zones z     ON z.id = u.zone_id AND z.is_active = TRUE
     WHERE u.id = ?`,
    [req.user.id]
  )
  const u = rows[0]
  if (!u) return fail(res, 'Usuario no encontrado', 404)

  return ok(res, {
    user: {
      id:             u.id,
      name:           u.name,
      email:          u.email,
      role:           u.role,
      phone:          u.phone,
      company:        u.company_id ? { id: u.company_id, name: u.company_name } : null,
      zone:           u.zone_id ? { id: u.zone_id, name: u.zone_name } : null,
      totp_enabled:   Boolean(u.totp_enabled),
      email_verified: Boolean(u.email_verified_at),
      created_at:     u.created_at
    }
  })
}

// ── Olvidé mi contraseña ──────────────────────────────────
// Responde SIEMPRE lo mismo y enseguida, exista o no la cuenta. El
// trabajo (buscar el usuario, generar el enlace y mandar el mail) se
// hace después de responder: si se esperara, una cuenta existente
// tardaría más en responder que una inexistente y por el tiempo de
// respuesta se podría averiguar qué emails están registrados.
const forgotPassword = async (req, res) => {
  const { ip_address, user_agent } = auditService.fromRequest(req)

  passwordResetService
    .requestReset({ email: req.body.email, ip: ip_address, userAgent: user_agent })
    .catch(err => logger.error(`Recuperación de contraseña: ${err.message}`))

  return ok(res, null,
    'Si el email corresponde a una cuenta, te enviamos un enlace para elegir una contraseña nueva. Revisá también la carpeta de spam.')
}

// ── Restablecer la contraseña con el enlace ───────────────
const resetPassword = async (req, res) => {
  const { ip_address, user_agent } = auditService.fromRequest(req)
  await passwordResetService.resetPassword({
    token:       req.body.token,
    newPassword: req.body.password,
    ip:          ip_address,
    userAgent:   user_agent
  })

  // Por si el navegador tenía una sesión vieja: ya no sirve
  res.clearCookie('accessToken')
  res.clearCookie('refreshToken')
  return ok(res, null, 'Contraseña actualizada. Ya podés iniciar sesión con la nueva.')
}

// ── Cambiar la contraseña desde la sesión ─────────────────
// Las demás sesiones se cierran; la actual sigue con tokens nuevos
// (emitidos después del cambio) para no obligar a loguearse de nuevo.
const changePassword = async (req, res) => {
  const { ip_address, user_agent } = auditService.fromRequest(req)
  const user = await passwordResetService.changePassword({
    userId:          req.user.id,
    currentPassword: req.body.currentPassword,
    newPassword:     req.body.newPassword,
    ip:              ip_address,
    userAgent:       user_agent
  })

  const payload = authService.buildTokenPayload(user)
  setAuthCookies(res, authService.signToken(payload), authService.signRefreshToken(payload))
  return ok(res, null, 'Contraseña actualizada. Se cerraron las sesiones en otros dispositivos.')
}

// ── Logout ────────────────────────────────────────────────
const logout = async (req, res) => {
  // Limpiar el registro de actividad para invalidar la sesión
  const cache = require('../../../shared/services/cache.service')
  await cache.del(`activity:${req.user.id}`)

  // Revocar los dos tokens de esta sesión: aunque alguien los haya
  // copiado, dejan de servir ahora y no cuando vencen
  const tokens = [
    req.cookies?.accessToken || req.headers.authorization?.split(' ')[1],
    req.cookies?.refreshToken
  ]
  for (const token of tokens) {
    if (!token) continue
    try {
      await authService.revokeToken(authService.verifyToken(token))
    } catch {
      // Token vencido o inválido: no hace falta revocarlo
    }
  }
  await auditAuth(req, req.user, auditService.ACTIONS.LOGOUT)

  // Cerrar también las conexiones en tiempo real abiertas
  require('../../../socket/rooms').disconnectUser(req.user.id)

  res.clearCookie('accessToken')
  res.clearCookie('refreshToken')
  return ok(res, null, 'Sesión cerrada correctamente')
}

// ── Setup TOTP (requiere JWT) ─────────────────────────────
// Genera un secret nuevo y su QR. El secret queda en totp_pending_secret:
// recién reemplaza al activo cuando el usuario lo confirma con un código
// en /2fa/enable. Así, si no termina la configuración, su autenticador
// anterior sigue funcionando.
//
// Si el 2FA ya está activo, se exige la contraseña y un código de la app
// actual. Sin esto, alguien con una sesión robada podía vincular el 2FA
// a su propio celular sin conocer ninguno de los dos factores.
const setupTOTP = async (req, res) => {
  const userId = req.user.id
  const email  = req.user.email
  const { password, token } = req.body

  const [rows] = await pool.execute(
    'SELECT password_hash, totp_secret, totp_enabled FROM users WHERE id = ?',
    [userId]
  )
  const user = rows[0]
  if (!user) {
    return fail(res, 'Usuario no encontrado', 404)
  }

  if (user.totp_enabled) {
    if (!password || !token) {
      return fail(res, 'El 2FA ya está activo. Para reconfigurarlo envíe su contraseña y un código de su app actual', 400)
    }
    const passwordOk = await authService.comparePassword(password, user.password_hash)
    if (!passwordOk) {
      await auditAuth(req, req.user, auditService.ACTIONS.LOGIN_FAILED, { reason: 'contraseña incorrecta al reconfigurar 2FA' })
      return fail(res, 'Contraseña incorrecta', 401)
    }
    if (!totpService.verifyTotpToken(user.totp_secret, token)) {
      await auditAuth(req, req.user, auditService.ACTIONS.LOGIN_FAILED, { reason: 'código TOTP inválido al reconfigurar 2FA' })
      return fail(res, 'Código de autenticación inválido', 401)
    }
  }

  const secret          = totpService.generateSecret(email)
  const encryptedSecret = totpService.encryptSecret(secret)
  const qrCode          = await totpService.generateQR(secret, email)

  await pool.execute(
    'UPDATE users SET totp_pending_secret = ? WHERE id = ?',
    [encryptedSecret, userId]
  )

  // Se audita el hecho, nunca el secret
  await auditAuth(req, req.user, auditService.ACTIONS.UPDATE, { totp_secret: 'nuevo QR generado, pendiente de confirmar' })

  return ok(res, { qrCode, manualCode: secret },
    'QR generado. Escanee con Google Authenticator o Authy y confirme con un código')
}

// ── Enable TOTP (requiere JWT) ────────────────────────────
// Confirma el secret pendiente con un código de la app nueva y recién
// ahí lo pasa a totp_secret. Sirve tanto para activar el 2FA por primera
// vez como para cambiar de celular.
const enableTOTP = async (req, res) => {
  const { token } = req.body
  const userId    = req.user.id

  const [rows] = await pool.execute(
    'SELECT totp_secret, totp_pending_secret, totp_enabled FROM users WHERE id = ?',
    [userId]
  )
  const user = rows[0]

  // Compatibilidad: usuarios que generaron el QR antes de este cambio
  // tienen el secret sin confirmar directamente en totp_secret
  const pending = user?.totp_pending_secret ||
                  (!user?.totp_enabled ? user?.totp_secret : null)

  if (!pending) {
    return fail(res, 'Primero debe generar el QR con /2fa/setup', 400)
  }

  const valid = totpService.verifyTotpToken(pending, token)
  if (!valid) {
    return fail(res, 'Código inválido. Intente nuevamente', 401)
  }

  await pool.execute(
    `UPDATE users
     SET totp_secret = ?, totp_pending_secret = NULL, totp_enabled = TRUE
     WHERE id = ?`,
    [pending, userId]
  )

  await auditAuth(req, req.user, auditService.ACTIONS.TOTP_ENABLED,
    user.totp_enabled ? { cambio_de_dispositivo: true } : null)

  return ok(res, null, 'Autenticación de dos factores activada correctamente')
}

// ── Disable TOTP (requiere JWT) ───────────────────────────
const disableTOTP = async (req, res) => {
  const { token, password } = req.body
  const userId = req.user.id

  if (req.user.role === ROLES.ADMIN) {
    return fail(res, 'El administrador no puede desactivar el TOTP', 403)
  }

  const [rows] = await pool.execute(
    'SELECT password_hash, totp_secret, totp_enabled FROM users WHERE id = ?',
    [userId]
  )
  const user = rows[0]

  if (!user.totp_enabled) {
    return fail(res, 'El TOTP no está activo', 400)
  }

  const passwordOk = await authService.comparePassword(password, user.password_hash)
  if (!passwordOk) {
    return fail(res, 'Contraseña incorrecta', 401)
  }

  const valid = totpService.verifyTotpToken(user.totp_secret, token)
  if (!valid) {
    return fail(res, 'Código de autenticación inválido', 401)
  }

  await pool.execute(
    'UPDATE users SET totp_enabled = FALSE, totp_secret = NULL, totp_pending_secret = NULL WHERE id = ?',
    [userId]
  )

  await auditAuth(req, req.user, auditService.ACTIONS.TOTP_DISABLED)

  return ok(res, null, 'Autenticación de dos factores desactivada')
}

// ── Initial Setup TOTP (sin JWT — primer login admin) ─────
const initialSetupTOTP = async (req, res) => {
  const { email, password } = req.body

  const user = await authModel.findByEmail(email)

  if (!user || !user.is_active || user.deleted_at) {
    return fail(res, 'Credenciales inválidas', 401)
  }

  const passwordOk = await authService.comparePassword(password, user.password_hash)
  if (!passwordOk) {
    return fail(res, 'Credenciales inválidas', 401)
  }

  if (user.role !== ROLES.ADMIN) {
    return fail(res, 'Esta ruta es solo para administradores', 403)
  }

  if (user.totp_enabled) {
    return fail(res, 'TOTP ya está configurado. Use /2fa/setup con su JWT', 400)
  }

  const secret          = totpService.generateSecret(user.email)
  const encryptedSecret = totpService.encryptSecret(secret)
  const qrCode          = await totpService.generateQR(secret, user.email)

  // Igual que /2fa/setup: queda pendiente hasta confirmar con un código
  await pool.execute(
    'UPDATE users SET totp_pending_secret = ? WHERE id = ?',
    [encryptedSecret, user.id]
  )

  return ok(res, { qrCode, manualCode: secret },
    'Escanee el QR con Google Authenticator o Authy y luego confirme con /2fa/initial-enable')
}

// ── Initial Enable TOTP (sin JWT — primer login admin) ────
const initialEnableTOTP = async (req, res) => {
  const { email, password, token } = req.body

  const user = await authModel.findByEmail(email)

  if (!user || !user.is_active) {
    return fail(res, 'Credenciales inválidas', 401)
  }

  const passwordOk = await authService.comparePassword(password, user.password_hash)
  if (!passwordOk) {
    return fail(res, 'Credenciales inválidas', 401)
  }

  if (user.role !== ROLES.ADMIN) {
    return fail(res, 'Esta ruta es solo para administradores', 403)
  }

  if (user.totp_enabled) {
    return fail(res, 'TOTP ya está activo', 400)
  }

  // Compatibilidad con QR generados antes del cambio (en totp_secret)
  const pending = user.totp_pending_secret || user.totp_secret
  if (!pending) {
    return fail(res, 'Primero ejecute /2fa/initial-setup', 400)
  }

  const valid = totpService.verifyTotpToken(pending, token)
  if (!valid) {
    return fail(res, 'Código inválido. Intente nuevamente', 401)
  }

  await pool.execute(
    `UPDATE users
     SET totp_secret = ?, totp_pending_secret = NULL, totp_enabled = TRUE
     WHERE id = ?`,
    [pending, user.id]
  )

  await auditAuth(req, user, auditService.ACTIONS.TOTP_ENABLED, { primer_ingreso: true })

  return ok(res, null, 'TOTP activado correctamente. Ya puede hacer login completo.')
}

module.exports = {
  login,
  verifyTOTPLogin,
  refreshToken,
  forgotPassword,
  resetPassword,
  changePassword,
  register,
  verifyEmail,
  resendVerification,
  me,
  logout,
  setupTOTP,
  enableTOTP,
  disableTOTP,
  initialSetupTOTP,
  initialEnableTOTP
}