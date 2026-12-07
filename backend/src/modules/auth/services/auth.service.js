'use strict'

const crypto = require('crypto')
const bcrypt  = require('bcryptjs')
const jwt     = require('jsonwebtoken')
const { jwt: jwtConfig } = require('../../../config/env')

const SALT_ROUNDS = 12

// Hashea una contraseña con bcrypt
// Se usa al crear o actualizar contraseñas
const hashPassword = async (plainPassword) => {
  return bcrypt.hash(plainPassword, SALT_ROUNDS)
}

// Compara una contraseña en texto plano con el hash
// Retorna true si coinciden, false si no
//
// Si no hay hash (el email no existe o la cuenta está inactiva) igual se
// hace una comparación contra un hash descartable. Antes el login
// respondía en ~5 ms si el email no existía y en ~280 ms si existía
// (lo que tarda bcrypt): midiendo el tiempo se podía averiguar qué
// emails del personal están registrados. Ahora tarda lo mismo siempre.
let dummyHash = null
const comparePassword = async (plainPassword, hash) => {
  if (!hash) {
    dummyHash = dummyHash || await bcrypt.hash('comparacion-de-tiempo-constante', SALT_ROUNDS)
    await bcrypt.compare(String(plainPassword || ''), dummyHash)
    return false
  }
  return bcrypt.compare(plainPassword, hash)
}

// Genera un access token JWT con los datos del usuario
// Expira según JWT_EXPIRES_IN del .env (ej: 8h)
// jwtid: identificador único del token, para poder revocarlo al cerrar
// sesión (ver revokeToken)
const signToken = (payload) => {
  return jwt.sign(payload, jwtConfig.secret, {
    expiresIn: jwtConfig.expiresIn,
    jwtid:     crypto.randomUUID()
  })
}

// Genera un refresh token de larga duración
// Se usa para renovar el access token sin re-login
// Lleva purpose 'refresh' para que no se pueda usar como access token
// (vive 7 días) y para que /auth/refresh no acepte otro tipo de token.
const signRefreshToken = (payload) => {
  return jwt.sign({ ...payload, purpose: 'refresh' }, jwtConfig.secret, {
    expiresIn: jwtConfig.refreshExpires,
    jwtid:     crypto.randomUUID()
  })
}

// Verifica y decodifica un token JWT
// Retorna el payload o lanza error si es inválido/expirado
// Se fija el algoritmo con el que se firman (HS256): un token que diga
// usar otro algoritmo se rechaza aunque la librería lo soporte
const verifyToken = (token) => {
  return jwt.verify(token, jwtConfig.secret, { algorithms: ['HS256'] })
}

// ── Revocación al cerrar sesión ──────────────────────────
// Antes, cerrar sesión solo borraba las cookies del navegador: si alguien
// había copiado el token, le seguía sirviendo hasta que venciera (8 horas
// el de acceso, 7 días el de renovación). Ahora el id del token (jti) se
// anota en Redis como revocado hasta su vencimiento, y verifyJWT,
// /auth/refresh y Socket.IO lo rechazan.
// Si Redis no está disponible no se puede consultar la lista: el sistema
// sigue funcionando (no bloquea a nadie) y lo deja en el log. Los tokens
// emitidos antes de este cambio no tienen jti y vencen solos.
const revokeToken = async (decoded) => {
  if (!decoded?.jti || !decoded?.exp) return false
  const ttl = decoded.exp - Math.floor(Date.now() / 1000)
  if (ttl <= 0) return false
  const cache = require('../../../shared/services/cache.service')
  return cache.set(`revoked:${decoded.jti}`, 1, ttl)
}

const isRevoked = async (decoded) => {
  if (!decoded?.jti) return false
  const cache = require('../../../shared/services/cache.service')
  return (await cache.get(`revoked:${decoded.jti}`)) !== null
}

// ── Tokens de un solo uso (enlaces por email) ────────────
// Se usan en recuperación de contraseña y confirmación de email.
// 32 bytes aleatorios = 64 caracteres hexadecimales: imposibles de
// adivinar. En la base se guarda solo su hash SHA-256.
const generateEmailToken = () => crypto.randomBytes(32).toString('hex')
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex')

// ¿El token se emitió antes del último cambio de contraseña?
// Si es así, la sesión quedó cerrada al cambiar la contraseña.
// iat (issued at) viene en segundos; password_changed_at es una fecha.
const issuedBeforePasswordChange = (decoded, user) => {
  if (!user?.password_changed_at || !decoded?.iat) return false
  const changedAtSec = Math.floor(new Date(user.password_changed_at).getTime() / 1000)
  return decoded.iat < changedAtSec
}

// Construye el payload estándar del token JWT
// Solo incluye lo necesario — menos datos = token más pequeño
const buildTokenPayload = (user) => ({
  id:         user.id,
  role:       user.role,
  company_id: user.company_id || null
})

// Token temporal entre el paso 1 y 2 del login con 2FA
// Corta duración (5 min) y payload mínimo — solo habilita completar el TOTP
// El campo 'purpose' evita que un accessToken normal se use para saltarse el paso 1
const signPendingToken = (userId) => {
  return jwt.sign(
    { id: userId, purpose: 'totp_pending' },
    jwtConfig.secret,
    { expiresIn: '5m' }
  )
}

module.exports = {
  hashPassword,
  comparePassword,
  signToken,
  signRefreshToken,
  signPendingToken,
  verifyToken,
  buildTokenPayload,
  issuedBeforePasswordChange,
  revokeToken,
  isRevoked,
  generateEmailToken,
  hashToken
}