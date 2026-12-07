'use strict'

// ─────────────────────────────────────────────────────────
// Controles de seguridad al arrancar el servidor.
//
// La migración 001b crea el administrador inicial con una contraseña
// fija cuyo hash está en el repositorio. En desarrollo alcanza con un
// aviso; en producción el servidor no arranca hasta que se cambie con
// `npm run create-admin`.
// ─────────────────────────────────────────────────────────

const pool   = require('../../../config/db')
const logger = require('../../../shared/utils/logger')

// Hash de la contraseña inicial de la migración 001b_create_users.sql
const SEED_ADMIN_HASH = '$2a$12$deZI669X1/C34kQWJ0LfuuL68olRBhypA1n3l2LpQiFtm1VyFoPAC'

const checkSeedAdmin = async () => {
  const [rows] = await pool.execute(
    'SELECT email FROM users WHERE password_hash = ? AND is_active = TRUE AND deleted_at IS NULL',
    [SEED_ADMIN_HASH]
  )
  if (!rows.length) return true

  const text = `El administrador ${rows[0].email} todavía tiene la contraseña inicial del repositorio. Cambiala con: npm run create-admin`
  if (process.env.NODE_ENV === 'production') {
    logger.error(text)
    return false
  }
  logger.warn(text)
  return true
}

module.exports = { checkSeedAdmin, SEED_ADMIN_HASH }
