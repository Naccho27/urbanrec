'use strict'

const pool = require('../../../config/db')

// Columnas que se devuelven siempre. El nombre y email del vecino solo
// los ve el municipio (el vecino ve sus propios reclamos).
const BASE_SELECT = `
  SELECT
    c.id,
    c.user_id,
    c.zone_id,
    z.name   AS zone_name,
    c.category,
    c.description,
    c.location_reference,
    c.latitude,
    c.longitude,
    c.occurred_on,
    c.status,
    c.municipal_response,
    c.reviewed_by,
    r.name   AS reviewed_by_name,
    c.closed_at,
    c.created_at,
    c.updated_at,
    -- Cuántos reclamos hay del mismo barrio, tipo y día (incluido este):
    -- el municipio ve "12 vecinos reportaron lo mismo" en vez de 12 filas
    (SELECT COUNT(*) FROM complaints s
      WHERE s.zone_id = c.zone_id
      AND s.category = c.category
      AND s.occurred_on = c.occurred_on) AS similar_count
  FROM complaints c
  INNER JOIN zones z ON z.id = c.zone_id
  LEFT JOIN users r  ON r.id = c.reviewed_by
`

// Para el detalle municipal se suman nombre y email del vecino
const CITIZEN_JOIN = `, u.name AS citizen_name, u.email AS citizen_email
  FROM complaints c
  INNER JOIN users u ON u.id = c.user_id`

const create = async (data) => {
  const [result] = await pool.execute(
    `INSERT INTO complaints
      (user_id, zone_id, category, description, location_reference,
       latitude, longitude, occurred_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      data.user_id, data.zone_id, data.category,
      data.description || null, data.location_reference || null,
      data.latitude ?? null, data.longitude ?? null, data.occurred_on
    ]
  )
  return result.insertId
}

// Un reclamo con los datos del vecino que lo hizo (para el municipio;
// el service los saca antes de devolvérselo al propio vecino)
const findById = async (id) => {
  const [rows] = await pool.execute(
    `${BASE_SELECT.replace('FROM complaints c', CITIZEN_JOIN)}
     WHERE c.id = ?`,
    [id]
  )
  return rows[0] || null
}

// Reclamos de un vecino (los suyos)
const findByUser = async (userId) => {
  const [rows] = await pool.execute(
    `${BASE_SELECT} WHERE c.user_id = ? ORDER BY c.created_at DESC`,
    [userId]
  )
  return rows
}

// Bandeja del municipio, con filtros y paginación
const findAll = async ({ status, category, zone_id, from, to, limit = 50, offset = 0 } = {}) => {
  let where = ' WHERE 1=1'
  const params = []

  if (status)   { where += ' AND c.status = ?';       params.push(status) }
  if (category) { where += ' AND c.category = ?';     params.push(category) }
  if (zone_id)  { where += ' AND c.zone_id = ?';      params.push(zone_id) }
  if (from)     { where += ' AND c.occurred_on >= ?'; params.push(from) }
  if (to)       { where += ' AND c.occurred_on <= ?'; params.push(to) }

  // LIMIT/OFFSET van como enteros validados: mysql2 no los acepta como ?
  const [rows] = await pool.execute(
    `${BASE_SELECT}${where} ORDER BY c.created_at DESC
     LIMIT ${parseInt(limit)} OFFSET ${parseInt(offset)}`,
    params
  )
  const [[{ total }]] = await pool.execute(
    `SELECT COUNT(*) AS total FROM complaints c${where}`,
    params
  )
  return { complaints: rows, total }
}

const updateStatus = async (id, { status, municipal_response, reviewed_by }) => {
  const closes = ['resolved', 'rejected'].includes(status)
  await pool.execute(
    `UPDATE complaints
     SET status = ?,
         municipal_response = COALESCE(?, municipal_response),
         reviewed_by = ?,
         closed_at = ${closes ? 'NOW()' : 'NULL'}
     WHERE id = ?`,
    [status, municipal_response ?? null, reviewed_by, id]
  )
}

// Cuántos reclamos hizo el vecino hoy (límite contra el abuso)
const countTodayByUser = async (userId) => {
  const [[{ total }]] = await pool.execute(
    'SELECT COUNT(*) AS total FROM complaints WHERE user_id = ? AND DATE(created_at) = CURDATE()',
    [userId]
  )
  return total
}

// ¿El vecino ya tiene un reclamo abierto igual? (mismo barrio, tipo y día)
const findOpenDuplicate = async ({ user_id, zone_id, category, occurred_on }) => {
  const [rows] = await pool.execute(
    `SELECT id FROM complaints
     WHERE user_id = ? AND zone_id = ? AND category = ? AND occurred_on = ?
     AND status IN ('received', 'reviewing')
     LIMIT 1`,
    [user_id, zone_id, category, occurred_on]
  )
  return rows[0] || null
}

const countSimilar = async ({ zone_id, category, occurred_on }) => {
  const [[{ total }]] = await pool.execute(
    'SELECT COUNT(*) AS total FROM complaints WHERE zone_id = ? AND category = ? AND occurred_on = ?',
    [zone_id, category, occurred_on]
  )
  return total
}

// Resumen para el panel municipal
const stats = async ({ from, to } = {}) => {
  let where = ' WHERE 1=1'
  const params = []
  if (from) { where += ' AND c.occurred_on >= ?'; params.push(from) }
  if (to)   { where += ' AND c.occurred_on <= ?'; params.push(to) }

  const [byStatus] = await pool.execute(
    `SELECT c.status, COUNT(*) AS total FROM complaints c${where} GROUP BY c.status`, params)
  const [byCategory] = await pool.execute(
    `SELECT c.category, COUNT(*) AS total FROM complaints c${where} GROUP BY c.category ORDER BY total DESC`, params)
  const [byZone] = await pool.execute(
    `SELECT c.zone_id, z.name AS zone_name, COUNT(*) AS total
     FROM complaints c INNER JOIN zones z ON z.id = c.zone_id${where}
     GROUP BY c.zone_id, z.name ORDER BY total DESC LIMIT 10`, params)
  const [[resolution]] = await pool.execute(
    `SELECT ROUND(AVG(TIMESTAMPDIFF(HOUR, c.created_at, c.closed_at)), 1) AS avg_hours_to_close
     FROM complaints c${where} AND c.closed_at IS NOT NULL`, params)

  return {
    by_status:          byStatus,
    by_category:        byCategory,
    top_zones:          byZone,
    avg_hours_to_close: resolution.avg_hours_to_close
  }
}

// ── Cruce con los datos del servicio ─────────────────────
// Lo que hace defendible un reclamo: el municipio ve, junto al reclamo,
// qué había programado ese día en el barrio y qué registró el GPS.

// Cronogramas vigentes en una fecha que cubren el barrio. Los días de
// la semana se filtran en el service (week_days es un array JSON).
const findSchedulesForZone = async (zoneId, date) => {
  const [rows] = await pool.execute(
    `SELECT DISTINCT
       s.id, s.collection_route_id, s.shift, s.week_days,
       s.start_time, s.end_time,
       cr.name  AS route_name,
       wt.name  AS waste_type
     FROM route_zones rz
     INNER JOIN collection_routes cr ON cr.id = rz.collection_route_id
     INNER JOIN schedules s          ON s.collection_route_id = cr.id
                                    AND s.is_active = TRUE
                                    AND s.valid_from <= ?
                                    AND (s.valid_until IS NULL OR s.valid_until >= ?)
     LEFT JOIN waste_types wt        ON wt.id = cr.waste_type_id
     WHERE rz.zone_id = ?
     ORDER BY s.start_time`,
    [date, date, zoneId]
  )
  return rows.map(r => ({
    ...r,
    week_days: typeof r.week_days === 'string' ? JSON.parse(r.week_days) : r.week_days
  }))
}

// Ejecuciones de esos cronogramas en esas fechas, con la visita al
// barrio si el GPS (o el conductor a mano) la registró
const findExecutionsWithVisit = async (scheduleIds, dates, zoneId) => {
  if (!scheduleIds.length || !dates.length) return []
  const [rows] = await pool.query(
    `SELECT
       e.id, e.schedule_id, e.collection_route_id, e.execution_date,
       e.status, e.started_at, e.completed_at, e.completion_pct,
       cr.name AS route_name,
       (SELECT MIN(v.visited_at) FROM zone_visits v
         WHERE v.execution_id = e.id AND v.zone_id = ?) AS visited_at,
       (SELECT v.method FROM zone_visits v
         WHERE v.execution_id = e.id AND v.zone_id = ?
         ORDER BY v.visited_at LIMIT 1)               AS visit_method
     FROM route_executions e
     INNER JOIN collection_routes cr ON cr.id = e.collection_route_id
     WHERE e.schedule_id IN (?) AND e.execution_date IN (?)
     ORDER BY e.execution_date, e.started_at`,
    [zoneId, zoneId, scheduleIds, dates]
  )
  return rows
}

// Incidentes que reportaron los conductores en el barrio en esas ejecuciones
const findIncidentsForExecutions = async (executionIds, zoneId) => {
  if (!executionIds.length) return []
  const [rows] = await pool.query(
    `SELECT id, execution_id, type, description, status, created_at
     FROM incidents
     WHERE execution_id IN (?) AND (zone_id = ? OR zone_id IS NULL)
     ORDER BY created_at`,
    [executionIds, zoneId]
  )
  return rows
}

// Usuarios municipales activos (para avisar de reclamos agrupados)
const findMunicipalUserIds = async () => {
  const [rows] = await pool.execute(
    "SELECT id FROM users WHERE role IN ('municipal', 'admin') AND is_active = TRUE AND deleted_at IS NULL"
  )
  return rows.map(r => r.id)
}

module.exports = {
  create,
  findById,
  findByUser,
  findAll,
  updateStatus,
  countTodayByUser,
  findOpenDuplicate,
  countSimilar,
  stats,
  findSchedulesForZone,
  findExecutionsWithVisit,
  findIncidentsForExecutions,
  findMunicipalUserIds
}
