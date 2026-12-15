'use strict'

const pool = require('../../../config/db')

// ── Route Executions ─────────────────────────────────────

const findExecutionById = async (id) => {
  const [rows] = await pool.execute(
    `SELECT
      re.id,
      re.schedule_id,
      re.collection_route_id,
      re.company_id,
      re.conductor_id,
      re.execution_date,
      re.status,
      re.started_at,
      re.paused_at,
      re.completed_at,
      re.completion_pct,
      re.zones_total,
      re.zones_visited,
      re.distance_covered_km,
      re.notes,
      re.created_at,
      re.updated_at,
      cr.name AS route_name,
      c.name  AS company_name,
      u.name  AS conductor_name
    FROM route_executions re
    LEFT JOIN collection_routes cr ON cr.id = re.collection_route_id
    LEFT JOIN companies c          ON c.id  = re.company_id
    LEFT JOIN users u              ON u.id  = re.conductor_id
    WHERE re.id = ?
    LIMIT 1`,
    [id]
  )
  return rows[0] || null
}

const findExecutions = async ({ company_id, conductor_id, status, date } = {}) => {
  let query = `
    SELECT
      re.id,
      re.collection_route_id,
      re.company_id,
      re.conductor_id,
      re.execution_date,
      re.status,
      re.started_at,
      re.completed_at,
      re.completion_pct,
      re.zones_total,
      re.zones_visited,
      cr.name AS route_name,
      c.name  AS company_name,
      u.name  AS conductor_name
    FROM route_executions re
    LEFT JOIN collection_routes cr ON cr.id = re.collection_route_id
    LEFT JOIN companies c          ON c.id  = re.company_id
    LEFT JOIN users u              ON u.id  = re.conductor_id
    WHERE 1=1
  `
  const params = []

  if (company_id) {
    query += ' AND re.company_id = ?'
    params.push(company_id)
  }
  if (conductor_id) {
    query += ' AND re.conductor_id = ?'
    params.push(conductor_id)
  }
  if (status) {
    query += ' AND re.status = ?'
    params.push(status)
  }
  if (date) {
    query += ' AND re.execution_date = ?'
    params.push(date)
  }

  query += ' ORDER BY re.execution_date DESC, re.created_at DESC'

  const [rows] = await pool.execute(query, params)
  return rows
}

// Ejecuciones activas en este momento — para el mapa en tiempo real
const findActiveExecutions = async (company_id = null) => {
  let query = `
    SELECT
      re.id,
      re.collection_route_id,
      re.company_id,
      re.conductor_id,
      re.status,
      re.started_at,
      re.completion_pct,
      cr.name   AS route_name,
      cr.geojson AS route_geojson,
      c.name    AS company_name,
      u.name    AS conductor_name
    FROM route_executions re
    LEFT JOIN collection_routes cr ON cr.id = re.collection_route_id
    LEFT JOIN companies c          ON c.id  = re.company_id
    LEFT JOIN users u              ON u.id  = re.conductor_id
    WHERE re.status IN ('assigned', 'in_progress', 'paused')
    AND re.execution_date = CURDATE()
  `
  const params = []

  if (company_id) {
    query += ' AND re.company_id = ?'
    params.push(company_id)
  }

  const [rows] = await pool.execute(query, params)
  return rows
}

// La salida de un cronograma en un día (hay como máximo una)
const findExecutionBySchedule = async (scheduleId, date) => {
  const [rows] = await pool.execute(
    'SELECT id, status FROM route_executions WHERE schedule_id = ? AND execution_date = ? LIMIT 1',
    [scheduleId, date]
  )
  return rows[0] || null
}

const createExecution = async ({
  schedule_id, collection_route_id, company_id,
  conductor_id, execution_date, zones_total
}) => {
  const [result] = await pool.execute(
    `INSERT INTO route_executions
      (schedule_id, collection_route_id, company_id,
       conductor_id, execution_date, status, zones_total)
     VALUES (?, ?, ?, ?, ?, 'assigned', ?)`,
    [
      schedule_id,
      collection_route_id,
      company_id,
      conductor_id    || null,
      execution_date,
      zones_total     || null
    ]
  )
  return result.insertId
}

const updateExecutionStatus = async (id, status, extraFields = {}) => {
  const allowed = ['started_at', 'paused_at', 'completed_at',
                   'completion_pct', 'zones_visited', 'distance_covered_km', 'notes']
  const updates = ['status = ?']
  const params  = [status]

  for (const [key, value] of Object.entries(extraFields)) {
    if (allowed.includes(key)) {
      updates.push(`${key} = ?`)
      params.push(value)
    }
  }

  params.push(id)
  await pool.execute(
    `UPDATE route_executions SET ${updates.join(', ')} WHERE id = ?`,
    params
  )
}

// ── GPS Tracking ─────────────────────────────────────────

// Guarda un punto GPS individual
// pause_id: la pausa en curso si el punto se tomó en pausa (migración 026)
const saveGpsPoint = async ({
  execution_id, pause_id, conductor_id, latitude, longitude,
  accuracy_meters, speed_kmh, heading, recorded_at, is_offline_sync
}) => {
  const [result] = await pool.execute(
    `INSERT INTO gps_tracking
      (execution_id, pause_id, conductor_id, latitude, longitude,
       accuracy_meters, speed_kmh, heading, recorded_at, is_offline_sync)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      execution_id,
      pause_id        ?? null,
      conductor_id,
      latitude,
      longitude,
      accuracy_meters ?? null,   // ?? y no ||: una velocidad o precisión 0 es un dato válido
      speed_kmh       ?? null,
      heading         ?? null,
      recorded_at     || new Date(),
      is_offline_sync || false
    ]
  )
  return result.insertId
}

// Guarda múltiples puntos GPS de una vez — para sync offline
const saveGpsPointsBatch = async (points) => {
  if (!points || points.length === 0) return 0

  const values = points.map(p => [
    p.execution_id,
    p.pause_id ?? null,
    p.conductor_id,
    p.latitude,
    p.longitude,
    p.accuracy_meters ?? null,   // ?? y no ||: una velocidad o precisión 0 es un dato válido
    p.speed_kmh       ?? null,
    p.heading         ?? null,
    p.recorded_at     || new Date(),
    true  // is_offline_sync siempre true en batch
  ])

  const [result] = await pool.query(
    `INSERT INTO gps_tracking
      (execution_id, pause_id, conductor_id, latitude, longitude,
       accuracy_meters, speed_kmh, heading, recorded_at, is_offline_sync)
     VALUES ?`,
    [values]
  )
  return result.affectedRows
}

// Último punto GPS conocido de una ejecución
const getLastGpsPoint = async (executionId) => {
  const [rows] = await pool.execute(
    `SELECT latitude, longitude, speed_kmh, recorded_at
     FROM gps_tracking
     WHERE execution_id = ?
     ORDER BY recorded_at DESC
     LIMIT 1`,
    [executionId]
  )
  return rows[0] || null
}

// Historial GPS completo de una ejecución — para dibujar el trazado real
const getGpsHistory = async (executionId) => {
  const [rows] = await pool.execute(
    `SELECT g.latitude, g.longitude, g.speed_kmh, g.heading, g.recorded_at,
            g.is_offline_sync, g.pause_id, p.reason AS pause_reason
     FROM gps_tracking g
     LEFT JOIN execution_pauses p ON p.id = g.pause_id
     WHERE g.execution_id = ?
     ORDER BY g.recorded_at ASC`,
    [executionId]
  )
  return rows
}

// ── Zone Visits ───────────────────────────────────────────

const findZoneVisits = async (executionId) => {
  const [rows] = await pool.execute(
    `SELECT
      zv.id,
      zv.zone_id,
      zv.method,
      zv.visited_at,
      zv.notes,
      z.name       AS zone_name,
      z.center_lat,
      z.center_lng
    FROM zone_visits zv
    LEFT JOIN zones z ON z.id = zv.zone_id
    WHERE zv.execution_id = ?
    ORDER BY zv.visited_at ASC`,
    [executionId]
  )
  return rows
}

// Verifica si una zona ya fue visitada en esta ejecución
const zoneAlreadyVisited = async (executionId, zoneId) => {
  const [rows] = await pool.execute(
    'SELECT id FROM zone_visits WHERE execution_id = ? AND zone_id = ? LIMIT 1',
    [executionId, zoneId]
  )
  return rows.length > 0
}

// visited_at: hora real de la visita. En línea es ahora; en la
// sincronización offline es la hora del punto GPS o de la confirmación
const saveZoneVisit = async ({ execution_id, zone_id, method, notes, visited_at = null }) => {
  const [result] = await pool.execute(
    `INSERT INTO zone_visits (execution_id, zone_id, method, visited_at, notes)
     VALUES (?, ?, ?, COALESCE(?, NOW()), ?)`,
    [execution_id, zone_id, method || 'auto', visited_at, notes || null]
  )
  return result.insertId
}

// Segundos (epoch) en los que ya hay un punto guardado para la salida,
// entre dos horas. Sirve para ignorar los puntos de un lote reenviado.
const findPointSecondsBetween = async (executionId, from, to) => {
  const [rows] = await pool.execute(
    `SELECT UNIX_TIMESTAMP(recorded_at) AS sec
     FROM gps_tracking
     WHERE execution_id = ? AND recorded_at BETWEEN ? AND ?`,
    [executionId, from, to]
  )
  return new Set(rows.map(r => Number(r.sec)))
}

// Barrios del recorrido con su contorno, en orden de visita, y la hora
// en que esta salida pasó por cada uno. Lo usa el modo guía del conductor.
const findGuideZones = async (routeId, executionId) => {
  const [rows] = await pool.execute(
    `SELECT
       z.id, z.name, z.geojson, z.center_lat, z.center_lng, rz.visit_order,
       (SELECT MIN(v.visited_at) FROM zone_visits v
         WHERE v.execution_id = ? AND v.zone_id = z.id) AS visited_at
     FROM route_zones rz
     INNER JOIN zones z ON z.id = rz.zone_id AND z.is_active = TRUE
     WHERE rz.collection_route_id = ?
     ORDER BY rz.visit_order ASC, z.id ASC`,
    [executionId, routeId]
  )
  return rows
}

// Salidas de un recorrido que todavía no terminaron (de ayer en adelante,
// por el turno noche): son las que hay que avisar si el recorrido cambia
const findOpenExecutionsForRoute = async (routeId) => {
  const [rows] = await pool.execute(
    `SELECT id, conductor_id, company_id, status
     FROM route_executions
     WHERE collection_route_id = ?
     AND status IN ('pending', 'assigned', 'in_progress', 'paused')
     AND execution_date >= CURDATE() - INTERVAL 1 DAY`,
    [routeId]
  )
  return rows
}

// ── Pausas (execution_pauses) ─────────────────────────────
// Reciben la conexión para poder usarse dentro de una transacción.

// Pausa abierta de una salida (la que todavía no se reanudó)
const findOpenPause = async (db, executionId, { lock = false } = {}) => {
  const [rows] = await db.execute(
    `SELECT id, execution_id, reason, note, paused_at
     FROM execution_pauses
     WHERE execution_id = ? AND resumed_at IS NULL
     ORDER BY paused_at DESC, id DESC
     LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [executionId]
  )
  return rows[0] || null
}

const createPause = async (db, { executionId, conductorId, reason, note, pausedAt }) => {
  const [result] = await db.execute(
    `INSERT INTO execution_pauses (execution_id, conductor_id, reason, note, paused_at)
     VALUES (?, ?, ?, ?, ?)`,
    [executionId, conductorId, reason, note ?? null, pausedAt]
  )
  return result.insertId
}

const closePause = async (db, pauseId, resumedAt) => {
  await db.execute(
    'UPDATE execution_pauses SET resumed_at = ? WHERE id = ? AND resumed_at IS NULL',
    [resumedAt, pauseId]
  )
}

const updatePause = async (db, pauseId, { reason, note }) => {
  const sets   = []
  const params = []
  if (reason !== undefined) { sets.push('reason = ?'); params.push(reason) }
  if (note   !== undefined) { sets.push('note = ?');   params.push(note || null) }
  if (!sets.length) return
  params.push(pauseId)
  await db.execute(`UPDATE execution_pauses SET ${sets.join(', ')} WHERE id = ?`, params)
}

// Todas las pausas de una salida, con su duración en minutos
// (la abierta cuenta hasta ahora)
const findPauses = async (executionId) => {
  const [rows] = await pool.execute(
    `SELECT id, reason, note, paused_at, resumed_at,
            TIMESTAMPDIFF(MINUTE, paused_at, COALESCE(resumed_at, NOW())) AS duration_min
     FROM execution_pauses
     WHERE execution_id = ?
     ORDER BY paused_at ASC, id ASC`,
    [executionId]
  )
  return rows
}

module.exports = {
  findPointSecondsBetween,
  findExecutionBySchedule,
  findExecutionById,
  findExecutions,
  findActiveExecutions,
  createExecution,
  updateExecutionStatus,
  saveGpsPoint,
  saveGpsPointsBatch,
  getLastGpsPoint,
  getGpsHistory,
  findZoneVisits,
  zoneAlreadyVisited,
  saveZoneVisit,
  findGuideZones,
  findOpenExecutionsForRoute,
  findOpenPause,
  createPause,
  closePause,
  updatePause,
  findPauses
}