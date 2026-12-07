'use strict'

require('dotenv').config()

// ── Zona horaria ─────────────────────────────────────────
// Todo el sistema trabaja en la hora de Villa María. Antes se mezclaban
// tres relojes: Node (hora local del equipo), MySQL (la zona de su
// servidor, que en Linux o Docker suele ser UTC) y fechas calculadas en
// UTC con toISOString(). Resultado: después de las 21 h "hoy" era
// mañana y el turno noche quedaba con la fecha corrida.
// Se fija acá, antes de que se cree cualquier fecha, para que el
// servidor se comporte igual en Windows, Linux o un contenedor.
// La sesión de MySQL usa el mismo desfase (ver config/db.js).
process.env.TZ = process.env.APP_TIMEZONE || 'America/Argentina/Cordoba'

const required = [
  'PORT',
  'NODE_ENV',
  'DB_HOST',
  'DB_PORT',
  'DB_USER',
  'DB_PASSWORD',
  'DB_NAME',
  'JWT_SECRET',
  'JWT_EXPIRES_IN',
  'TOTP_ENCRYPTION_KEY',
  'CLIENT_URL'
]

const missing = required.filter(key => !process.env[key])

if (missing.length > 0) {
  console.error(`❌ Variables de entorno faltantes: ${missing.join(', ')}`)
  process.exit(1)
}

// Los secretos cortos se pueden adivinar: con JWT_SECRET cualquiera
// puede firmar tokens válidos, y TOTP_ENCRYPTION_KEY protege los
// secretos del 2FA guardados en la base. Mínimo 32 caracteres
// (se generan con: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))").
// En producción el servidor no arranca; en desarrollo solo avisa.
const weak = ['JWT_SECRET', 'TOTP_ENCRYPTION_KEY'].filter(key => process.env[key].length < 32)
if (weak.length > 0) {
  const text = `Secretos demasiado cortos (mínimo 32 caracteres): ${weak.join(', ')}`
  if (process.env.NODE_ENV === 'production') {
    console.error(`❌ ${text}`)
    process.exit(1)
  }
  console.warn(`⚠️  ${text}`)
}

module.exports = {
  server: {
    port: parseInt(process.env.PORT, 10),
    env:  process.env.NODE_ENV
  },
  db: {
    host:     process.env.DB_HOST,
    port:     parseInt(process.env.DB_PORT, 10),
    user:     process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    name:     process.env.DB_NAME
  },
  jwt: {
    secret:         process.env.JWT_SECRET,
    expiresIn:      process.env.JWT_EXPIRES_IN,
    refreshExpires: process.env.JWT_REFRESH_EXPIRES_IN || '7d'
  },
  totp: {
    encryptionKey: process.env.TOTP_ENCRYPTION_KEY
  },
  client: {
    url: process.env.CLIENT_URL
  },
  ai: {
    serviceUrl: process.env.AI_SERVICE_URL || 'http://localhost:8000',
    // Clave compartida con el servicio de IA (misma variable en los dos)
    serviceKey: process.env.AI_SERVICE_KEY || null
  },
  // Claves VAPID para las notificaciones push. Son opcionales: sin ellas
  // el servidor arranca igual y los avisos push quedan desactivados.
  // Se generan una sola vez con: npm run vapid
  push: {
    publicKey:  process.env.VAPID_PUBLIC_KEY  || null,
    privateKey: process.env.VAPID_PRIVATE_KEY || null,
    subject:    process.env.VAPID_SUBJECT     || null
  }
}
