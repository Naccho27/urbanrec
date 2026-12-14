'use strict'

const axios  = require('axios')
const pool   = require('../../../config/db')
const logger = require('../../../shared/utils/logger')
const { ai } = require('../../../config/env')

// Cliente HTTP hacia el microservicio Python (FastAPI)
// X-Internal-Key: clave compartida con el servicio de IA (AI_SERVICE_KEY),
// para que solo el backend pueda usarlo (ver ai-service/security.py)
const aiClient = axios.create({
  baseURL: ai.serviceUrl,
  timeout: 30000,   // 30 segundos — OR-Tools puede tardar
  headers: {
    'Content-Type': 'application/json',
    ...(ai.serviceKey && { 'X-Internal-Key': ai.serviceKey })
  }
})

// ── Optimización del orden de barrios (OR-Tools) ──────────
// Manda al servicio de IA los barrios del recorrido en su orden actual
// (con el centro de cada uno), el punto de salida y el de descarga. El
// servicio busca con OR-Tools el orden que acorta el camino entre barrios
// y devuelve el ahorro calculado (ver ai-service/routers/optimize.py).
// Si no hay mejora no se guarda nada: no hay nada que aprobar.
// La sugerencia nunca se aplica sola: ver reviewSuggestion.
const optimizeRoute = async (collection_route_id, requestingUserId) => {
  const [routeRows] = await pool.execute(
    'SELECT id, name FROM collection_routes WHERE id = ? AND is_active = TRUE',
    [collection_route_id]
  )
  if (!routeRows[0]) {
    const err = new Error('Recorrido no encontrado')
    err.statusCode = 404
    throw err
  }
  const route = routeRows[0]

  const zones = await findRouteOrder(pool, collection_route_id)
  if (zones.length < 2) {
    const err = new Error('El recorrido necesita al menos 2 barrios para optimizar el orden')
    err.statusCode = 400
    throw err
  }

  const settingsService = require('../../settings/services/settings.service')
  const start = await settingsService.get('route_start_point')
  const end   = await settingsService.get('route_end_point')

  const input_data = {
    route_id:   route.id,
    route_name: route.name,
    zones: zones.map(z => ({
      id:   z.id,
      name: z.name,
      lat:  Number(z.center_lat),
      lng:  Number(z.center_lng)
    })),
    start: start || null,
    end:   end   || null
  }

  let output_data
  try {
    const response = await aiClient.post('/optimize', input_data)
    output_data = response.data
  } catch (err) {
    logger.error(`AI optimize error: ${err.message}`)
    const aiErr = new Error('El servicio de IA no está disponible. Intente más tarde.')
    aiErr.statusCode = 503
    throw aiErr
  }

  if (!output_data.changed) {
    return { suggestion: null, result: output_data }
  }

  const [result] = await pool.execute(
    `INSERT INTO ai_suggestions
      (type, collection_route_id, input_data, output_data, summary,
       estimated_savings_km, estimated_savings_min)
     VALUES ('route_optimization', ?, ?, ?, ?, ?, ?)`,
    [
      collection_route_id,
      JSON.stringify(input_data),
      JSON.stringify(output_data),
      output_data.summary,
      output_data.estimated_savings_km,
      output_data.estimated_savings_min ?? null
    ]
  )

  return { suggestion: await getSuggestionById(result.insertId), result: output_data }
}

// Barrios activos del recorrido en su orden de visita, con su centro.
// Recibe la conexión para poder usarse dentro de una transacción.
const findRouteOrder = async (db, routeId, { lock = false } = {}) => {
  const [rows] = await db.execute(
    `SELECT z.id, z.name, z.center_lat, z.center_lng, rz.visit_order
     FROM route_zones rz
     INNER JOIN zones z ON z.id = rz.zone_id AND z.is_active = TRUE
     WHERE rz.collection_route_id = ?
     ORDER BY rz.visit_order ASC, z.id ASC${lock ? ' FOR UPDATE' : ''}`,
    [routeId]
  )
  return rows
}

// ── Índice de carga por barrio (estadística descriptiva) ──
// Analiza el historial del barrio por día y turno (ver
// ai-service/routers/predict.py). No usa scikit-learn: un modelo de
// regresión necesita más historial real del que hay.
const predictDemand = async (zone_id, requestingUserId) => {
  // Obtener datos históricos de la zona
  const [zoneRows] = await pool.execute(
    'SELECT id, name, center_lat, center_lng FROM zones WHERE id = ? AND is_active = TRUE',
    [zone_id]
  )

  if (!zoneRows[0]) {
    const err = new Error('Zona no encontrada')
    err.statusCode = 404
    throw err
  }

  // Historial de ejecuciones por día de la semana
  // Se mide sobre ESTE barrio, no sobre el recorrido completo:
  //   - avg_completion: % de salidas en las que el barrio se recolectó
  //     (zone_visits). Un recorrido puede terminar al 92% y que justo
  //     este barrio sea el que quedó sin recolectar.
  //   - incidents: solo los incidentes ocurridos en este barrio.
  // Visitas e incidentes se calculan en subconsultas: si se unieran con
  // LEFT JOIN, cada ejecución se repetiría una vez por incidente e
  // inflaría los conteos y promedios.
  // El cronograma se une por re.schedule_id (el que se ejecutó), no por
  // recorrido: si un recorrido tuviera dos cronogramas, se duplicaría.
  // avg_duration_min: duración real; es la mejor señal del volumen de
  // residuos. predict.py la compara con la duración típica del barrio
  // para calcular el índice de carga de cada día y turno.
  const [histRows] = await pool.execute(
    `SELECT
      DAYOFWEEK(re.execution_date)  AS day_of_week,
      s.shift,
      AVG(CASE WHEN zv.execution_id IS NULL THEN 0 ELSE 100 END) AS avg_completion,
      COUNT(*)                      AS executions,
      COALESCE(SUM(inc.total), 0)   AS incidents,
      AVG(TIMESTAMPDIFF(MINUTE, re.started_at, re.completed_at)) AS avg_duration_min
     FROM route_executions re
     INNER JOIN route_zones rz      ON rz.collection_route_id = re.collection_route_id
                                   AND rz.zone_id = ?
     INNER JOIN schedules s         ON s.id = re.schedule_id
     LEFT JOIN (SELECT DISTINCT execution_id FROM zone_visits WHERE zone_id = ?) zv
                                    ON zv.execution_id = re.id
     LEFT JOIN (SELECT execution_id, COUNT(*) AS total FROM incidents
                WHERE zone_id = ? GROUP BY execution_id) inc
                                    ON inc.execution_id = re.id
     WHERE re.execution_date >= DATE_SUB(CURDATE(), INTERVAL 90 DAY)
     AND re.status IN ('completed', 'with_issues', 'cancelled')
     GROUP BY DAYOFWEEK(re.execution_date), s.shift
     ORDER BY day_of_week ASC`,
    [zone_id, zone_id, zone_id]
  )
  const input_data = {
    zone: zoneRows[0],
    historical_by_day: histRows,
    period_days: 90
  }

  let output_data
  try {
    const response = await aiClient.post('/predict', input_data)
    output_data = response.data
  } catch (err) {
    logger.error(`AI predict error: ${err.message}`)
    const aiErr = new Error('El servicio de IA no está disponible. Intente más tarde.')
    aiErr.statusCode = 503
    throw aiErr
  }

  const [result] = await pool.execute(
    `INSERT INTO ai_suggestions
      (type, zone_id, input_data, output_data, summary)
     VALUES ('demand_prediction', ?, ?, ?, ?)`,
    [
      zone_id,
      JSON.stringify(input_data),
      JSON.stringify(output_data),
      output_data.summary || 'Análisis de predicción de demanda completado'
    ]
  )

  return getSuggestionById(result.insertId)
}

// ── Gestión de sugerencias ────────────────────────────────

const getSuggestions = async ({ type, status, collection_route_id, zone_id } = {}) => {
  let query = `
    SELECT
      s.id, s.type, s.collection_route_id, s.zone_id,
      s.summary, s.status, s.estimated_savings_km,
      s.estimated_savings_min, s.reviewed_by,
      s.reviewed_at, s.review_notes, s.generated_at,
      cr.name AS route_name,
      z.name  AS zone_name,
      u.name  AS reviewed_by_name
    FROM ai_suggestions s
    LEFT JOIN collection_routes cr ON cr.id = s.collection_route_id
    LEFT JOIN zones z              ON z.id  = s.zone_id
    LEFT JOIN users u              ON u.id  = s.reviewed_by
    WHERE 1=1
  `
  const params = []

  if (type)                { query += ' AND s.type = ?';                   params.push(type) }
  if (status)              { query += ' AND s.status = ?';                 params.push(status) }
  if (collection_route_id) { query += ' AND s.collection_route_id = ?';   params.push(collection_route_id) }
  if (zone_id)             { query += ' AND s.zone_id = ?';               params.push(zone_id) }

  query += ' ORDER BY s.generated_at DESC'

  const [rows] = await pool.execute(query, params)
  return rows
}

const getSuggestionById = async (id) => {
  const [rows] = await pool.execute(
    `SELECT
      s.id, s.type, s.collection_route_id, s.zone_id,
      s.input_data, s.output_data, s.summary, s.status,
      s.estimated_savings_km, s.estimated_savings_min,
      s.reviewed_by, s.reviewed_at, s.review_notes, s.generated_at,
      cr.name AS route_name,
      z.name  AS zone_name,
      u.name  AS reviewed_by_name
    FROM ai_suggestions s
    LEFT JOIN collection_routes cr ON cr.id = s.collection_route_id
    LEFT JOIN zones z              ON z.id  = s.zone_id
    LEFT JOIN users u              ON u.id  = s.reviewed_by
    WHERE s.id = ? LIMIT 1`,
    [id]
  )
  return rows[0] || null
}

const parseJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v)

const sameOrder = (a, b) => a.length === b.length && a.every((id, i) => id === b[i])

// El operador municipal aprueba o rechaza una sugerencia.
// Aprobar una optimización APLICA el orden sugerido al recorrido (antes
// solo cambiaba el estado y el recorrido seguía igual). Todo en una
// transacción: el orden nuevo y el estado de la sugerencia se guardan
// juntos o no se guarda nada. Si el recorrido cambió desde que se generó
// la sugerencia (otros barrios u otro orden), no se aplica: 409, hay que
// generar una nueva.
const reviewSuggestion = async (id, { status, review_notes }, requestingUser) => {
  const suggestion = await getSuggestionById(id)
  if (!suggestion) {
    const err = new Error('Sugerencia no encontrada')
    err.statusCode = 404
    throw err
  }
  if (suggestion.status !== 'pending') {
    const err = new Error('Esta sugerencia ya fue revisada')
    err.statusCode = 400
    throw err
  }
  if (!['approved', 'rejected'].includes(status)) {
    const err = new Error('Estado inválido. Debe ser approved o rejected')
    err.statusCode = 400
    throw err
  }

  const applies = status === 'approved' && suggestion.type === 'route_optimization'
  let applied = null

  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()

    if (applies) {
      const output   = parseJson(suggestion.output_data)
      // Las sugerencias de la versión anterior (heurística sin OR-Tools)
      // no traen un orden para aplicar
      if (!Array.isArray(output.suggested_order)) {
        const err = new Error('Esta sugerencia es de la versión anterior y no trae un orden para aplicar. Rechazala y generá una nueva')
        err.statusCode = 409
        throw err
      }
      const routeId  = suggestion.collection_route_id
      const current  = (await findRouteOrder(conn, routeId, { lock: true })).map(z => z.id)
      const expected = output.current_order || []
      const proposed = output.suggested_order || []

      if (!sameOrder(current, expected) || !sameOrder([...proposed].sort(), [...current].sort())) {
        const err = new Error('El recorrido cambió desde que se generó la sugerencia. Generá una nueva')
        err.statusCode = 409
        throw err
      }

      // visit_order nuevo: 1, 2, 3... en el orden sugerido
      for (const [i, zoneId] of proposed.entries()) {
        await conn.execute(
          'UPDATE route_zones SET visit_order = ? WHERE collection_route_id = ? AND zone_id = ?',
          [i + 1, routeId, zoneId]
        )
      }
      applied = { collection_route_id: routeId, old_order: current, new_order: proposed }
    }

    // El WHERE status = 'pending' evita que dos revisiones simultáneas
    // apliquen la misma sugerencia
    const [upd] = await conn.execute(
      `UPDATE ai_suggestions
       SET status = ?, reviewed_by = ?, reviewed_at = NOW(), review_notes = ?
       WHERE id = ? AND status = 'pending'`,
      [status, requestingUser.id, review_notes || null, id]
    )
    if (upd.affectedRows === 0) {
      const err = new Error('Esta sugerencia ya fue revisada')
      err.statusCode = 400
      throw err
    }

    await conn.commit()
  } catch (err) {
    await conn.rollback()
    throw err
  } finally {
    conn.release()
  }

  // Registrar en auditoría
  const auditService = require('../../audit/services/audit.service')
  await auditService.record({
    requestingUser,
    action:     status === 'approved'
      ? auditService.ACTIONS.APPROVE_AI
      : auditService.ACTIONS.REJECT_AI,
    entity:     auditService.ENTITIES.AI_SUGGESTION,
    entity_id:  parseInt(id),
    old_values: { status: 'pending', ...(applied && { visit_order: applied.old_order }) },
    new_values: { status, review_notes, ...(applied && { visit_order: applied.new_order }) }
  })

  // Orden nuevo: el conductor con una salida abierta recibe route:updated,
  // la detección GPS toma el orden nuevo y se borra la caché pública
  if (applied) {
    await require('../../tracking/services/tracking.service').notifyRouteChanged(applied.collection_route_id)
  }

  return getSuggestionById(id)
}

module.exports = {
  optimizeRoute,
  predictDemand,
  getSuggestions,
  getSuggestionById,
  reviewSuggestion,
  findRouteOrder
}