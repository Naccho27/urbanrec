'use strict'

// ─────────────────────────────────────────────────────────
// CUENTA DEL CIUDADANO
//
// Lo que el ciudadano puede hacer con su propia cuenta: cambiar su
// nombre o su barrio, y darla de baja.
//
// Dar de baja ANONIMIZA la cuenta en vez de borrarla: se eliminan el
// nombre, el email, la contraseña y el barrio, y no se puede volver a
// usar. Los reclamos que haya hecho se conservan sin datos personales,
// porque son información del servicio que el municipio necesita.
// Cumple el derecho de supresión de la Ley 25.326 de Protección de
// Datos Personales sin perder el historial operativo.
// ─────────────────────────────────────────────────────────

const crypto       = require('crypto')
const pool         = require('../../../config/db')
const cache        = require('../../../shared/services/cache.service')
const authService  = require('../../auth/services/auth.service')
const registrationService = require('../../auth/services/registration.service')
const auditService = require('../../audit/services/audit.service')

const updateProfile = async (requestingUser, data) => {
  const fields = []
  const params = []

  if (data.name !== undefined) {
    fields.push('name = ?')
    params.push(data.name)
  }
  if (data.zone_id !== undefined) {
    // null = "no quiero guardar mi barrio"
    await registrationService.assertZone(data.zone_id)
    fields.push('zone_id = ?')
    params.push(data.zone_id || null)
  }
  if (!fields.length) {
    throw Object.assign(new Error('No hay datos para actualizar'), { statusCode: 400 })
  }

  const [rows] = await pool.execute('SELECT name, zone_id FROM users WHERE id = ?', [requestingUser.id])
  const before = rows[0]

  await pool.execute(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`, [...params, requestingUser.id])

  await auditService.record({
    requestingUser,
    action:     auditService.ACTIONS.UPDATE,
    entity:     auditService.ENTITIES.USER,
    entity_id:  requestingUser.id,
    old_values: Object.fromEntries(Object.keys(data).map(k => [k, before?.[k] ?? null])),
    new_values: data
  })
}

const deleteAccount = async (requestingUser, { password, ip, userAgent }) => {
  const [rows] = await pool.execute(
    'SELECT id, password_hash FROM users WHERE id = ? AND deleted_at IS NULL',
    [requestingUser.id]
  )
  if (!rows[0]) throw Object.assign(new Error('Cuenta no encontrada'), { statusCode: 404 })

  // Se pide la contraseña: con un celular desbloqueado ajeno no alcanza
  // para borrarle la cuenta a otro
  const ok = await authService.comparePassword(password, rows[0].password_hash)
  if (!ok) throw Object.assign(new Error('La contraseña es incorrecta'), { statusCode: 401 })

  // Contraseña aleatoria que nadie conoce y email inválido por diseño
  // (.invalid es un dominio reservado que nunca existe). El email sigue
  // siendo único, como exige la tabla, y queda libre el original por si
  // la persona quiere registrarse de nuevo en el futuro.
  const unusableHash = await authService.hashPassword(crypto.randomBytes(32).toString('hex'))
  const id = requestingUser.id

  await pool.execute(
    `UPDATE users SET
       name                = 'Cuenta eliminada',
       email               = ?,
       password_hash       = ?,
       phone               = NULL,
       avatar_url          = NULL,
       zone_id             = NULL,
       email_verified_at   = NULL,
       is_active           = FALSE,
       deleted_at          = NOW(),
       password_changed_at = ?
     WHERE id = ?`,
    [`eliminada-${id}@urbanrec.invalid`, unusableHash, new Date(), id]
  )
  // Enlaces pendientes: ya no sirven
  await pool.execute('DELETE FROM password_resets WHERE user_id = ?', [id])
  await pool.execute('DELETE FROM email_verifications WHERE user_id = ?', [id])
  // Reclamos: se conservan para las estadísticas del servicio (barrio,
  // tipo, fecha, estado y respuesta), pero se borra lo que escribió o
  // marcó el vecino, porque podría identificarlo (texto libre, ubicación)
  await pool.execute(
    `UPDATE complaints
     SET description = NULL, location_reference = NULL, latitude = NULL, longitude = NULL
     WHERE user_id = ?`,
    [id]
  )
  await cache.del(`activity:${id}`)
  require('../../../socket/rooms').disconnectUser(id)

  // En la auditoría queda el hecho, sin los datos borrados
  await auditService.record({
    requestingUser,
    action:     auditService.ACTIONS.ACCOUNT_DELETED,
    entity:     auditService.ENTITIES.USER,
    entity_id:  id,
    new_values: { motivo: 'baja solicitada por el ciudadano' },
    ip_address: ip,
    user_agent: userAgent
  })
}

module.exports = { updateProfile, deleteAccount }
