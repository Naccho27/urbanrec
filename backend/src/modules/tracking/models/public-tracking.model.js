'use strict'

// Consultas del seguimiento público por barrio. Solo devuelven lo que
// puede ver cualquier vecino: nada del conductor, la empresa ni el
// historial completo del recorrido.

const pool = require('../../../config/db')

// Barrio activo
const findZone = async (zoneId) => {
  const [rows] = await pool.execute(
    'SELECT id, name FROM zones WHERE id = ? AND is_active = TRUE',
    [zoneId]
  )
  return rows[0] || null
}

// Ejecuciones de esos cronogramas en esas fechas, con el paso por el
// barrio y la última posición del camión
const findExecutionsForZone = async (scheduleIds, dates, zoneId) => {
  if (!scheduleIds.length || !dates.length) return []
  const [rows] = await pool.query(
    `SELECT
       e.id, e.schedule_id, e.collection_route_id, e.execution_date,
       e.status, e.started_at,
       (SELECT MIN(v.visited_at) FROM zone_visits v
         WHERE v.execution_id = e.id AND v.zone_id = ?) AS visited_at,
       g.latitude    AS last_lat,
       g.longitude   AS last_lng,
       g.recorded_at AS last_at
     FROM route_executions e
     LEFT JOIN gps_tracking g ON g.id = (
       SELECT g2.id FROM gps_tracking g2
       WHERE g2.execution_id = e.id
       AND g2.pause_id IS NULL          -- en pausa no se muestra dónde está
       ORDER BY g2.recorded_at DESC LIMIT 1
     )
     WHERE e.schedule_id IN (?) AND e.execution_date IN (?)`,
    [zoneId, scheduleIds, dates]
  )
  return rows
}

// Barrios del recorrido en orden de visita, con la hora de visita si
// ya se hizo en esta ejecución
const findRouteProgress = async (executionId, routeId) => {
  const [rows] = await pool.execute(
    `SELECT
       z.id, z.name, rz.visit_order,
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

// Minutos promedio por barrio en las últimas salidas completas del
// recorrido. Se usa para estimar la llegada cuando la salida de hoy
// todavía no tiene datos propios.
const historicalMinutesPerZone = async (routeId) => {
  const [[row]] = await pool.execute(
    `SELECT AVG(TIMESTAMPDIFF(MINUTE, started_at, completed_at) / zones_visited) AS minutes
     FROM (
       SELECT started_at, completed_at, zones_visited
       FROM route_executions
       WHERE collection_route_id = ?
       AND status IN ('completed', 'with_issues')
       AND started_at IS NOT NULL AND completed_at IS NOT NULL
       AND zones_visited > 0
       ORDER BY execution_date DESC
       LIMIT 20
     ) recent`,
    [routeId]
  )
  return row?.minutes ? Number(row.minutes) : null
}

// Datos de una ejecución para los avisos públicos: recorrido, tipo de
// residuo y barrios en orden. Sin conductor ni empresa.
const findExecutionContext = async (executionId) => {
  const [rows] = await pool.execute(
    `SELECT
       e.id, e.collection_route_id, e.execution_date, e.status, e.started_at,
       cr.name AS route_name,
       wt.name AS waste_type
     FROM route_executions e
     INNER JOIN collection_routes cr ON cr.id = e.collection_route_id
     LEFT JOIN waste_types wt        ON wt.id = cr.waste_type_id
     WHERE e.id = ?`,
    [executionId]
  )
  return rows[0] || null
}

// ── Trazados para el mapa del vecino ─────────────────────
// Solo coordenadas: sin hora, velocidad, rumbo ni conductor. Con la hora
// de cada punto se podría calcular a qué velocidad iba el camión, y eso
// es información del trabajo del conductor que no corresponde mostrar.
// Se descartan los puntos con mala precisión (más de 50 m), que hacen
// zigzag en el mapa, y los tomados durante una pausa (un descanso o la
// ida a descargar no son parte del recorrido que ve el vecino).
const TRAIL_MAX_ACCURACY_M = 50

const findTrail = async (executionId) => {
  const [rows] = await pool.execute(
    `SELECT latitude AS lat, longitude AS lng
     FROM gps_tracking
     WHERE execution_id = ?
     AND pause_id IS NULL
     AND (accuracy_meters IS NULL OR accuracy_meters <= ?)
     ORDER BY recorded_at ASC, id ASC`,
    [executionId, TRAIL_MAX_ACCURACY_M]
  )
  return rows.map(r => ({ lat: Number(r.lat), lng: Number(r.lng) }))
}

// Última salida terminada del recorrido que pasó por algún barrio: su
// trazado es el "recorrido habitual" que se dibuja punteado
const findLastCompletedExecution = async (routeId) => {
  const [rows] = await pool.execute(
    `SELECT id
     FROM route_executions
     WHERE collection_route_id = ?
     AND status IN ('completed', 'with_issues')
     AND zones_visited > 0
     ORDER BY execution_date DESC, completed_at DESC
     LIMIT 1`,
    [routeId]
  )
  return rows[0]?.id || null
}

module.exports = {
  findZone,
  findExecutionsForZone,
  findRouteProgress,
  historicalMinutesPerZone,
  findExecutionContext,
  findTrail,
  findLastCompletedExecution,
  TRAIL_MAX_ACCURACY_M
}
