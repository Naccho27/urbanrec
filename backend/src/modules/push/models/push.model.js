'use strict'

const pool = require('../../../config/db')

// Columnas de preferencia según el tipo de aviso. Se eligen de esta
// lista fija, nunca de lo que manda el cliente (evita inyección SQL)
const PREFERENCE_COLUMN = Object.freeze({
  reminder:      'notify_reminder',
  approaching:   'notify_approaching',
  service_alert: 'notify_alerts'
})

// ── Suscripciones ────────────────────────────────────────

// Alta o actualización: si el navegador ya estaba suscripto (mismo
// endpoint) se actualizan barrio, claves y preferencias
const upsert = async (s) => {
  await pool.execute(
    `INSERT INTO push_subscriptions
      (endpoint, endpoint_hash, p256dh, auth, zone_id,
       notify_reminder, notify_approaching, notify_alerts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       p256dh             = VALUES(p256dh),
       auth               = VALUES(auth),
       zone_id            = VALUES(zone_id),
       notify_reminder    = VALUES(notify_reminder),
       notify_approaching = VALUES(notify_approaching),
       notify_alerts      = VALUES(notify_alerts),
       failure_count      = 0`,
    [
      s.endpoint, s.endpoint_hash, s.p256dh, s.auth, s.zone_id,
      s.notify_reminder, s.notify_approaching, s.notify_alerts
    ]
  )
}

// Preferencias de una suscripción (sin el endpoint ni las claves)
const findByHash = async (hash) => {
  const [rows] = await pool.execute(
    `SELECT ps.zone_id, z.name AS zone_name,
            ps.notify_reminder, ps.notify_approaching, ps.notify_alerts,
            ps.created_at, ps.updated_at
     FROM push_subscriptions ps
     INNER JOIN zones z ON z.id = ps.zone_id
     WHERE ps.endpoint_hash = ?`,
    [hash]
  )
  if (!rows[0]) return null
  // MySQL devuelve BOOLEAN como 1/0: se pasan a true/false para el cliente
  const r = rows[0]
  return {
    ...r,
    notify_reminder:    Boolean(r.notify_reminder),
    notify_approaching: Boolean(r.notify_approaching),
    notify_alerts:      Boolean(r.notify_alerts)
  }
}

const deleteByHash = async (hash) => {
  const [result] = await pool.execute('DELETE FROM push_subscriptions WHERE endpoint_hash = ?', [hash])
  return result.affectedRows > 0
}

// Destinatarios de un aviso: suscripciones de un barrio (o de toda la
// ciudad si zoneId es null) que tienen activado ese tipo de aviso
const findRecipients = async (kind, zoneId = null) => {
  const column = PREFERENCE_COLUMN[kind]
  if (!column) throw new Error(`Tipo de aviso push desconocido: ${kind}`)

  const [rows] = zoneId
    ? await pool.execute(
        `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE zone_id = ? AND ${column} = TRUE`,
        [zoneId])
    : await pool.execute(
        `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE ${column} = TRUE`)
  return rows
}

const markDelivered = async (ids) => {
  if (!ids.length) return
  await pool.query(
    'UPDATE push_subscriptions SET last_success_at = NOW(), failure_count = 0 WHERE id IN (?)',
    [ids]
  )
}

// Suscripciones que el servicio push dio por muertas (404/410): el
// vecino desinstaló la app, borró los datos o revocó el permiso
const deleteByIds = async (ids) => {
  if (!ids.length) return
  await pool.query('DELETE FROM push_subscriptions WHERE id IN (?)', [ids])
}

// Otros errores (servicio caído, timeout): se cuentan y al llegar al
// máximo seguido se borra la suscripción
const registerFailures = async (ids, maxFailures) => {
  if (!ids.length) return
  await pool.query('UPDATE push_subscriptions SET failure_count = failure_count + 1 WHERE id IN (?)', [ids])
  await pool.query(
    'DELETE FROM push_subscriptions WHERE id IN (?) AND failure_count >= ?',
    [ids, maxFailures]
  )
}

// ── Registro de envíos ───────────────────────────────────

// Reserva el envío. Devuelve el id si es la primera vez, o null si ese
// aviso ya se mandó (la clave única hace que INSERT IGNORE no inserte)
const claimDispatch = async ({ kind, ref_id, zone_id, service_date }) => {
  const [result] = await pool.execute(
    `INSERT IGNORE INTO push_dispatches (kind, ref_id, zone_id, service_date)
     VALUES (?, ?, ?, ?)`,
    [kind, ref_id, zone_id || 0, service_date]
  )
  return result.affectedRows ? result.insertId : null
}

const finishDispatch = async (id, { recipients, failed }) => {
  await pool.execute(
    'UPDATE push_dispatches SET recipients = ?, failed = ? WHERE id = ?',
    [recipients, failed, id]
  )
}

// Resumen para el panel municipal: suscripciones por barrio y envíos
// de los últimos días
const stats = async ({ days = 30 } = {}) => {
  const [byZone] = await pool.execute(
    `SELECT z.id AS zone_id, z.name AS zone_name, COUNT(ps.id) AS subscriptions
     FROM zones z
     LEFT JOIN push_subscriptions ps ON ps.zone_id = z.id
     WHERE z.is_active = TRUE
     GROUP BY z.id, z.name
     ORDER BY subscriptions DESC, z.name`
  )
  const [byKind] = await pool.query(
    `SELECT kind, COUNT(*) AS dispatches, SUM(recipients) AS delivered, SUM(failed) AS failed
     FROM push_dispatches
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY kind`,
    [parseInt(days)]
  )
  // SUM devuelve texto en mysql2 (DECIMAL): se pasan a número
  return {
    by_zone: byZone,
    by_kind: byKind.map(r => ({
      kind:       r.kind,
      dispatches: Number(r.dispatches),
      delivered:  Number(r.delivered || 0),
      failed:     Number(r.failed || 0)
    }))
  }
}

module.exports = {
  PREFERENCE_COLUMN,
  upsert,
  findByHash,
  deleteByHash,
  findRecipients,
  markDelivered,
  deleteByIds,
  registerFailures,
  claimDispatch,
  finishDispatch,
  stats
}
