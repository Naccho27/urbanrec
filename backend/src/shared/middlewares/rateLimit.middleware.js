'use strict'

const { rateLimit, ipKeyGenerator } = require('express-rate-limit')
const authService = require('../../modules/auth/services/auth.service')

// ─────────────────────────────────────────────────────────
// Límites de pedidos.
//
// Antes todos los límites eran por IP. El problema es que el personal
// de la Municipalidad comparte una misma IP pública, y los conductores
// también cuando están en la base de Cotreco (todos salen a internet por
// la misma conexión). Con 10 intentos de login cada 15 minutos por IP,
// a las 6 de la mañana el undécimo conductor quedaba bloqueado.
//
// Ahora:
//  - Con sesión iniciada, el límite general es por USUARIO.
//  - El login se limita por IP + email (no frena a los compañeros) y
//    además hay un tope por IP mucho más alto contra ataques masivos.
//  - El límite por CUENTA (5 fallos en 15 minutos, también para el código
//    2FA) se controla en el login con la tabla login_attempts, así frena
//    también a quien prueba contraseñas desde muchas IPs distintas.
// ─────────────────────────────────────────────────────────

const WINDOW_MS = 15 * 60 * 1000

// Usuario de la sesión, si la hay (sin consultar la base: solo se
// verifica la firma del token; verifyJWT hace el control completo después)
const sessionUserId = (req) => {
  const token = req.cookies?.accessToken || req.headers.authorization?.split(' ')[1]
  if (!token) return null
  try {
    const decoded = authService.verifyToken(token)
    return decoded.purpose ? null : decoded.id
  } catch {
    return null
  }
}

const message = (text) => ({ ok: false, message: text })

// Límite general — todas las rutas
const generalLimiter = rateLimit({
  windowMs:        WINDOW_MS,
  // Con sesión: 1000 pedidos por usuario (un panel municipal abierto toda
  // la mañana hace muchos). Sin sesión: 300 por IP.
  limit:           (req) => (sessionUserId(req) ? 1000 : 300),
  keyGenerator:    (req) => {
    const userId = sessionUserId(req)
    return userId ? `user:${userId}` : `ip:${ipKeyGenerator(req.ip)}`
  },
  standardHeaders: true,
  legacyHeaders:   false,
  message:         message('Demasiadas solicitudes. Intente nuevamente en unos minutos.')
})

// Login: 10 intentos por IP + email cada 15 minutos
const loginLimiter = rateLimit({
  windowMs:        WINDOW_MS,
  limit:           10,
  keyGenerator:    (req) => `${ipKeyGenerator(req.ip)}|${String(req.body?.email || '').trim().toLowerCase()}`,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         message('Demasiados intentos de acceso. Intente nuevamente en 15 minutos.')
})

// Tope por IP para el login: alcanza para toda una oficina o una base
// de conductores, pero frena a quien prueba muchas cuentas desde una IP
const loginIpLimiter = rateLimit({
  windowMs:        WINDOW_MS,
  limit:           100,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         message('Demasiados intentos de acceso desde esta red. Intente nuevamente en 15 minutos.')
})

// Límite estricto para auth — evita fuerza bruta.
// Resto de las acciones sensibles sin sesión (registro, recuperar
// contraseña, confirmar email, 2FA): 10 por IP cada 15 minutos
const authLimiter = rateLimit({
  windowMs:        WINDOW_MS,
  limit:           10,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         message('Demasiados intentos de acceso. Intente nuevamente en 15 minutos.')
})

// Límite para endpoints públicos — ciudadanos consultando
const publicLimiter = rateLimit({
  windowMs:        1 * 60 * 1000,   // ventana de 1 minuto
  limit:           60,               // 60 requests por minuto por IP
  standardHeaders: true,
  legacyHeaders:   false,
  message:         message('Demasiadas solicitudes. Intente nuevamente en un momento.')
})

// Búsqueda de direcciones: cada una puede terminar en una consulta a
// Nominatim, que admite 1 por segundo para todo el servidor. Un vecino
// busca su dirección una o dos veces; 10 por minuto por IP alcanza y
// evita que una sola IP acapare los turnos.
const addressSearchLimiter = rateLimit({
  windowMs:        1 * 60 * 1000,
  limit:           10,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         message('Demasiadas búsquedas de direcciones. Intente nuevamente en un minuto.')
})

module.exports = { generalLimiter, loginLimiter, loginIpLimiter, authLimiter, publicLimiter, addressSearchLimiter, sessionUserId }
