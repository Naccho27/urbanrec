'use strict'

const { ymd, isoDay, parseYmd, DAY_NAMES } = require('../../../shared/utils/schedule-format')
const trackingModel   = require('../models/tracking.model')
const routeModel      = require('../../collection-routes/models/collection-route.model')
const scheduleModel   = require('../../schedules/models/schedule.model')
const zoneModel       = require('../../zones/models/zone.model')
const socketService   = require('../../notifications/services/socket.service')
const notifService    = require('../../notifications/services/notifications.service')
const settingsService = require('../../settings/services/settings.service')
const userModel       = require('../../users/models/user.model')
const auditService    = require('../../audit/services/audit.service')
const pushEvents      = require('../../push/services/push-events.service')
const { haversineDistance } = require('../../../shared/utils/geo')
const { EXECUTION_STATUS }  = require('../../../shared/utils/constants')
const { ROLES }             = require('../../../shared/utils/roles')
const pool                  = require('../../../config/db')
const rooms                 = require('../../../socket/rooms')
const cache                 = require('../../../shared/services/cache.service')
const publicTracking        = require('./public-tracking.service')

// ── Creación de ejecuciones ───────────────────────────────

// Crea una ejecución diaria a partir de un cronograma
const createExecution = async (data, requestingUser) => {
  // Solo operador empresa, municipal y admin pueden asignar ejecuciones
  if (![ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY].includes(requestingUser.role)) {
    throw Object.assign(new Error('Sin permisos'), { statusCode: 403 })
  }

  // Verificar que el schedule existe
  const schedule = await scheduleModel.findById(data.schedule_id)
  if (!schedule) {
    throw Object.assign(new Error('Cronograma no encontrado'), { statusCode: 404 })
  }

  // Operador empresa solo puede crear ejecuciones de su empresa
  if (
    requestingUser.role === ROLES.OPERATOR_COMPANY &&
    schedule.company_id !== requestingUser.company_id
  ) {
    throw Object.assign(new Error('Sin acceso a este cronograma'), { statusCode: 403 })
  }

  // La fecha tiene que ser un día de servicio de ese cronograma: si no,
  // quedaban salidas en días sin recolección que ensuciaban el
  // cumplimiento y los reclamos. Para un servicio extraordinario (por
  // ejemplo, la recuperación después de un feriado) el municipio carga
  // un cronograma específico para ese día.
  const executionDate = data.execution_date || ymd(new Date())
  const validFrom  = schedule.valid_from  instanceof Date ? ymd(schedule.valid_from)  : schedule.valid_from
  const validUntil = schedule.valid_until instanceof Date ? ymd(schedule.valid_until) : schedule.valid_until
  if (!schedule.is_active || executionDate < validFrom || (validUntil && executionDate > validUntil)) {
    throw Object.assign(new Error('El cronograma no está vigente en esa fecha'), { statusCode: 400 })
  }
  if (!schedule.week_days.includes(isoDay(parseYmd(executionDate)))) {
    throw Object.assign(
      new Error(`Ese cronograma no tiene servicio los ${DAY_NAMES[isoDay(parseYmd(executionDate))].toLowerCase()}`),
      { statusCode: 400 }
    )
  }

  // Una sola salida por cronograma y día (también lo asegura un índice
  // único en la base, migración 022)
  const existing = await trackingModel.findExecutionBySchedule(data.schedule_id, executionDate)
  if (existing) {
    throw Object.assign(
      new Error(`Ya existe la salida #${existing.id} para ese cronograma ese día`),
      { statusCode: 409, data: { execution_id: existing.id, status: existing.status } }
    )
  }

  // El total de zonas se calcula del recorrido, no se recibe del cliente.
  // Antes venía en el body y un valor incorrecto rompía el cálculo de
  // completitud (zones_visited / zones_total). Ahora es la cantidad real
  // de zonas que cubre el recorrido según route_zones.
  const routeZones = await routeModel.getZones(schedule.collection_route_id)

  // El conductor asignado tiene que ser un conductor activo de la misma
  // empresa que presta el servicio. Sin este control, un operador podía
  // asignar a un conductor de otra empresa (o a un usuario que no es
  // conductor) y ese usuario pasaba a ver la ejecución y su GPS.
  if (data.conductor_id) {
    const conductor = await userModel.findById(data.conductor_id)
    if (
      !conductor ||
      conductor.role !== ROLES.CONDUCTOR ||
      !conductor.is_active ||
      conductor.company_id !== schedule.company_id
    ) {
      throw Object.assign(
        new Error('El conductor no existe, está inactivo o no pertenece a la empresa del cronograma'),
        { statusCode: 400 }
      )
    }
  }

  let id
  try {
    id = await trackingModel.createExecution({
      schedule_id:         data.schedule_id,
      collection_route_id: schedule.collection_route_id,
      company_id:          schedule.company_id,
      conductor_id:        data.conductor_id || null,
      // Hoy en hora local (antes en UTC: la salida del turno noche creada
      // después de las 21 h quedaba con la fecha del día siguiente)
      execution_date:      executionDate,
      zones_total:         routeZones.length
    })
  } catch (err) {
    // Dos pedidos al mismo tiempo: el segundo choca con el índice único
    if (err.code === 'ER_DUP_ENTRY') {
      throw Object.assign(new Error('Ya existe una salida para ese cronograma ese día'), { statusCode: 409 })
    }
    throw err
  }

  // Asignación de conductor: es la acción principal del operador de
  // empresa y el documento exige que quede registrada
  await auditService.record({
    requestingUser,
    action:     auditService.ACTIONS.CREATE,
    entity:     auditService.ENTITIES.EXECUTION,
    entity_id:  id,
    new_values: {
      schedule_id:    data.schedule_id,
      conductor_id:   data.conductor_id || null,
      execution_date: executionDate
    }
  })

  return trackingModel.findExecutionById(id)
}

// ── Control de acceso a ejecuciones ───────────────────────

// Verifica que el usuario tenga acceso a una ejecución concreta.
// Admin y municipal tienen acceso global.
// El operador empresa solo accede a ejecuciones de su propia empresa.
// El conductor solo accede a las ejecuciones que tiene asignadas.
//
// Sin esta verificación, cualquier operador podía pedir una ejecución
// por ID y recibir datos de otra empresa prestadora (IDOR).
const assertExecutionAccess = (execution, requestingUser) => {
  if ([ROLES.ADMIN, ROLES.MUNICIPAL].includes(requestingUser.role)) return

  if (requestingUser.role === ROLES.OPERATOR_COMPANY) {
    if (execution.company_id !== requestingUser.company_id) {
      throw Object.assign(
        new Error('No tiene acceso a esta ejecución'),
        { statusCode: 403 }
      )
    }
    return
  }

  if (requestingUser.role === ROLES.CONDUCTOR) {
    if (execution.conductor_id !== requestingUser.id) {
      throw Object.assign(
        new Error('No tiene acceso a esta ejecución'),
        { statusCode: 403 }
      )
    }
    return
  }

  throw Object.assign(new Error('Sin permisos'), { statusCode: 403 })
}

// ── Lecturas con control de acceso ────────────────────────

// Listado de ejecuciones con el filtro de empresa forzado por rol.
// El company_id del query param se ignora para operador empresa y
// conductor: el filtro lo impone el servidor, no el cliente.
const getExecutions = async (filters, requestingUser) => {
  if (requestingUser.role === ROLES.OPERATOR_COMPANY) {
    filters.company_id = requestingUser.company_id
  }
  if (requestingUser.role === ROLES.CONDUCTOR) {
    filters.company_id   = requestingUser.company_id
    filters.conductor_id = requestingUser.id
  }
  return trackingModel.findExecutions(filters)
}

// Detalle de una ejecución, validando acceso por rol
const getExecutionById = async (id, requestingUser) => {
  const execution = await trackingModel.findExecutionById(id)
  if (!execution) {
    throw Object.assign(new Error('Ejecución no encontrada'), { statusCode: 404 })
  }
  assertExecutionAccess(execution, requestingUser)
  return execution
}

// Historial GPS de una ejecución, validando acceso por rol
const getGpsHistory = async (executionId, requestingUser) => {
  const execution = await trackingModel.findExecutionById(executionId)
  if (!execution) {
    throw Object.assign(new Error('Ejecución no encontrada'), { statusCode: 404 })
  }
  assertExecutionAccess(execution, requestingUser)
  return trackingModel.getGpsHistory(executionId)
}

// Zonas visitadas en una ejecución, validando acceso por rol
const getZoneVisits = async (executionId, requestingUser) => {
  const execution = await trackingModel.findExecutionById(executionId)
  if (!execution) {
    throw Object.assign(new Error('Ejecución no encontrada'), { statusCode: 404 })
  }
  assertExecutionAccess(execution, requestingUser)
  return trackingModel.findZoneVisits(executionId)
}

// ── Ciclo de vida del recorrido ───────────────────────────

// El conductor inicia su recorrido
const startExecution = async (executionId, conductorId) => {
  const execution = await trackingModel.findExecutionById(executionId)
  if (!execution) {
    throw Object.assign(new Error('Ejecución no encontrada'), { statusCode: 404 })
  }
  if (execution.conductor_id !== conductorId) {
    throw Object.assign(new Error('No es su recorrido'), { statusCode: 403 })
  }
  if (execution.status !== EXECUTION_STATUS.ASSIGNED) {
    throw Object.assign(
      new Error(`No se puede iniciar una ejecución en estado ${execution.status}`),
      { statusCode: 400 }
    )
  }

  await trackingModel.updateExecutionStatus(
    executionId,
    EXECUTION_STATUS.IN_PROGRESS,
    { started_at: new Date() }
  )

  // Notificar a municipal y empresa en tiempo real
  socketService.emitExecutionStatus(executionId, execution.company_id, EXECUTION_STATUS.IN_PROGRESS)

  // Aviso público "el camión se acerca" al primer barrio del recorrido.
  // Sin await: el conductor no tiene que esperar a que salgan los avisos
  pushEvents.onExecutionStarted(executionId)

  return trackingModel.findExecutionById(executionId)
}

// ── Pausas ───────────────────────────────────────────────
// Cada pausa queda registrada en execution_pauses con su motivo (un
// toque) y un detalle opcional, que el conductor escribe con el camión
// detenido. Antes solo se guardaba la hora de la última pausa y una
// salida pausada no se podía reanudar.

const assertOwnExecution = async (executionId, conductorId) => {
  const execution = await trackingModel.findExecutionById(executionId)
  if (!execution) {
    throw Object.assign(new Error('Ejecución no encontrada'), { statusCode: 404 })
  }
  if (execution.conductor_id !== conductorId) {
    throw Object.assign(new Error('Sin acceso'), { statusCode: 403 })
  }
  return execution
}

// Corre fn dentro de una transacción con la salida bloqueada: dos toques
// seguidos (o un reintento sin señal) no abren dos pausas
const inExecutionTransaction = async (executionId, fn) => {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [rows] = await conn.execute(
      'SELECT id, status FROM route_executions WHERE id = ? FOR UPDATE',
      [executionId]
    )
    const result = await fn(conn, rows[0])
    await conn.commit()
    return result
  } catch (err) {
    await conn.rollback()
    throw err
  } finally {
    conn.release()
  }
}

// El conductor pausa el recorrido, con un motivo
const pauseExecution = async (executionId, conductorId, { reason, note } = {}) => {
  const execution = await assertOwnExecution(executionId, conductorId)

  await inExecutionTransaction(executionId, async (conn, locked) => {
    if (locked.status !== EXECUTION_STATUS.IN_PROGRESS) {
      throw Object.assign(new Error('Solo se puede pausar un recorrido en curso'), { statusCode: 400 })
    }
    const now = new Date()
    await trackingModel.createPause(conn, { executionId, conductorId, reason, note, pausedAt: now })
    await conn.execute(
      'UPDATE route_executions SET status = ?, paused_at = ? WHERE id = ?',
      [EXECUTION_STATUS.PAUSED, now, executionId]
    )
  })

  socketService.emitExecutionStatus(executionId, execution.company_id, EXECUTION_STATUS.PAUSED)
  return trackingModel.findExecutionById(executionId)
}

// Cambiar el motivo o sumar el detalle de la pausa en curso
const updateCurrentPause = async (executionId, conductorId, { reason, note } = {}) => {
  await assertOwnExecution(executionId, conductorId)

  return inExecutionTransaction(executionId, async (conn) => {
    const pause = await trackingModel.findOpenPause(conn, executionId, { lock: true })
    if (!pause) {
      throw Object.assign(new Error('El recorrido no está en pausa'), { statusCode: 400 })
    }
    await trackingModel.updatePause(conn, pause.id, { reason, note })
    return { ...pause, ...(reason !== undefined && { reason }), ...(note !== undefined && { note: note || null }) }
  })
}

// El conductor reanuda: se cierra la pausa y la salida vuelve a "en curso"
const resumeExecution = async (executionId, conductorId) => {
  const execution = await assertOwnExecution(executionId, conductorId)

  await inExecutionTransaction(executionId, async (conn, locked) => {
    if (locked.status !== EXECUTION_STATUS.PAUSED) {
      throw Object.assign(new Error('El recorrido no está en pausa'), { statusCode: 400 })
    }
    const pause = await trackingModel.findOpenPause(conn, executionId, { lock: true })
    if (pause) await trackingModel.closePause(conn, pause.id, new Date())
    await conn.execute(
      'UPDATE route_executions SET status = ? WHERE id = ?',
      [EXECUTION_STATUS.IN_PROGRESS, executionId]
    )
  })

  socketService.emitExecutionStatus(executionId, execution.company_id, EXECUTION_STATUS.IN_PROGRESS)
  return trackingModel.findExecutionById(executionId)
}

// Pausas de una salida (municipio, empresa y el propio conductor)
const getPauses = async (executionId, requestingUser) => {
  const execution = await trackingModel.findExecutionById(executionId)
  if (!execution) {
    throw Object.assign(new Error('Ejecución no encontrada'), { statusCode: 404 })
  }
  assertExecutionAccess(execution, requestingUser)
  return trackingModel.findPauses(executionId)
}

// El conductor finaliza el recorrido
const completeExecution = async (executionId, conductorId, notes = null) => {
  const execution = await trackingModel.findExecutionById(executionId)
  if (!execution || execution.conductor_id !== conductorId) {
    throw Object.assign(new Error('Sin acceso'), { statusCode: 403 })
  }
  if (![EXECUTION_STATUS.IN_PROGRESS, EXECUTION_STATUS.PAUSED].includes(execution.status)) {
    throw Object.assign(new Error('No se puede finalizar en este estado'), { statusCode: 400 })
  }

  // Determinar si cierra con o sin incidencias
  const [incidentRows] = await pool.execute(
    `SELECT COUNT(*) AS total FROM incidents
     WHERE execution_id = ? AND status = 'open'`,
    [executionId]
  )
  const hasOpenIncidents = incidentRows[0].total > 0
  const finalStatus = hasOpenIncidents
    ? EXECUTION_STATUS.WITH_ISSUES
    : EXECUTION_STATUS.COMPLETED

  const completedAt = new Date()

  // Si termina estando en pausa, la pausa cierra a la misma hora
  if (execution.status === EXECUTION_STATUS.PAUSED) {
    const open = await trackingModel.findOpenPause(pool, executionId)
    if (open) await trackingModel.closePause(pool, open.id, completedAt)
  }

  await trackingModel.updateExecutionStatus(executionId, finalStatus, {
    completed_at: completedAt,
    notes:        notes || null
  })

  socketService.emitExecutionStatus(executionId, execution.company_id, finalStatus)

  await notifService.notifyRouteCompleted(
    conductorId,
    execution.route_name,
    executionId
  )

  return trackingModel.findExecutionById(executionId)
}

// ── GPS y confirmación de zonas ───────────────────────────

// Registra un punto GPS en tiempo real.
// También evalúa si el camión está cerca de alguna zona del recorrido.
const recordGpsPoint = async (data, conductorId) => {
  const { execution_id, latitude, longitude, accuracy_meters, speed_kmh, heading } = data

  const execution = await trackingModel.findExecutionById(execution_id)
  if (!execution || execution.conductor_id !== conductorId) {
    throw Object.assign(new Error('Sin acceso'), { statusCode: 403 })
  }
  const paused = execution.status === EXECUTION_STATUS.PAUSED
  if (execution.status !== EXECUTION_STATUS.IN_PROGRESS && !paused) {
    throw Object.assign(new Error('El recorrido no está en curso'), { statusCode: 400 })
  }

  // En pausa el punto se guarda igual, marcado con la pausa: el municipio
  // y la empresa pueden reconstruir por dónde anduvo el camión (por
  // ejemplo, la ida a descargar). No cuenta para los barrios ni se
  // muestra al vecino. Antes se rechazaba y ese tramo se perdía.
  const pause = paused ? await trackingModel.findOpenPause(pool, execution_id) : null

  await trackingModel.saveGpsPoint({
    execution_id,
    pause_id:     pause?.id ?? null,
    conductor_id: conductorId,
    latitude,
    longitude,
    accuracy_meters,
    speed_kmh,
    heading,
    recorded_at:     new Date(),
    is_offline_sync: false
  })

  // Emitir posición en tiempo real (municipio y empresa)
  socketService.emitGpsUpdate(execution_id, execution.company_id, {
    latitude, longitude, speed_kmh, heading,
    conductor_id: conductorId,
    paused,
    timestamp:    new Date()
  })

  if (paused) return { saved: true, paused: true }

  // Posición para el mapa público de los barrios del recorrido (sin
  // conductor ni velocidad). Sin await: no demora la respuesta al conductor
  pushEvents.onGpsPoint(execution_id, { latitude, longitude, timestamp: new Date() })

  // Evaluar proximidad a zonas para confirmación automática
  // (se le pasa la ejecución que ya se leyó, para no consultarla otra vez)
  await evaluateZoneProximity(execution_id, conductorId, latitude, longitude, execution)

  return { saved: true }
}

// Barrios de cada recorrido en memoria por 5 minutos. Llega un punto GPS
// por minuto por camión y los barrios de un recorrido no cambian durante
// la salida: no hace falta pedirlos a la base cada vez. Si el municipio
// edita un recorrido, el cambio se toma en 5 minutos como máximo.
const ROUTE_ZONES_TTL_MS = 5 * 60 * 1000
const routeZonesCache = new Map()

const getRouteZones = async (routeId) => {
  const cached = routeZonesCache.get(routeId)
  if (cached && cached.expires > Date.now()) return cached.zones
  const zones = await routeModel.getZones(routeId)
  routeZonesCache.set(routeId, { zones, expires: Date.now() + ROUTE_ZONES_TTL_MS })
  return zones
}

// Evalúa si el camión está dentro del radio de alguna zona del recorrido.
// Si estuvo suficiente tiempo cerca, la confirma como visitada.
const evaluateZoneProximity = async (executionId, conductorId, lat, lng, knownExecution = null) => {
  try {
    // Parámetros configurables desde system_settings
    const radiusMeters = await settingsService.get('gps_proximity_radius_meters') || 75
    const confirmSec   = await settingsService.get('gps_zone_confirmation_sec')    || 120
    const intervalSec  = await settingsService.get('gps_update_interval_sec')      || 60

    // Puntos necesarios dentro del radio para confirmar la visita
    const pointsNeeded = Math.ceil(confirmSec / intervalSec)

    const execution = knownExecution || await trackingModel.findExecutionById(executionId)

    // Zonas que cubre este recorrido, en orden de visita.
    // La versión anterior unía por waste_type_id, lo que devolvía todas
    // las zonas que compartían tipo de residuo: con los 38 barrios
    // cargados, eso significaba evaluar la ciudad entera en cada punto GPS
    // y permitía confirmar zonas que el recorrido ni siquiera cubre.
    const zoneRows = await getRouteZones(execution.collection_route_id)

    // Barrios ya visitados en una sola consulta (antes era una consulta
    // por cada barrio del recorrido, en cada punto GPS)
    const visited = new Set((await trackingModel.findZoneVisits(executionId)).map(v => Number(v.zone_id)))

    for (const zone of zoneRows) {
      if (visited.has(zone.id)) continue

      const distanceM = haversineDistance(lat, lng, zone.center_lat, zone.center_lng)

      if (distanceM <= radiusMeters) {
        // Contar cuántos puntos recientes están dentro del radio.
        // LEAST/GREATEST protegen el argumento de ACOS: por redondeo de
        // punto flotante puede superar 1 y devolver NULL.
        const windowSec = confirmSec + intervalSec
        const [nearPoints] = await pool.execute(
          `SELECT COUNT(*) AS total
           FROM gps_tracking
           WHERE execution_id = ?
           AND pause_id IS NULL
           AND recorded_at >= DATE_SUB(NOW(), INTERVAL ? SECOND)
           AND (6371000 * ACOS(
             LEAST(1, GREATEST(-1,
               COS(RADIANS(?)) * COS(RADIANS(latitude)) *
               COS(RADIANS(longitude) - RADIANS(?)) +
               SIN(RADIANS(?)) * SIN(RADIANS(latitude))
             ))
           )) <= ?`,
          [executionId, windowSec, zone.center_lat, zone.center_lng, zone.center_lat, radiusMeters]
        )

        if (nearPoints[0].total >= pointsNeeded) {
          await trackingModel.saveZoneVisit({
            execution_id: executionId,
            zone_id:      zone.id,
            method:       'auto'
          })

          // "Ya pasó" a este barrio y "se acerca" al siguiente
          pushEvents.onZoneVisited(executionId, zone.id)

          // Recalcular el porcentaje de completitud
          visited.add(zone.id)
          if (execution.zones_total) {
            const pct = Math.min((visited.size / execution.zones_total) * 100, 100).toFixed(2)
            await trackingModel.updateExecutionStatus(executionId, execution.status, {
              zones_visited:  visited.size,
              completion_pct: parseFloat(pct)
            })
          }
        }
      }
    }
  } catch (err) {
    // La evaluación de zonas no debe cortar el registro del punto GPS
    const logger = require('../../../shared/utils/logger')
    logger.error(`evaluateZoneProximity error: ${err.message}`)
  }
}

// Confirmación manual de zona por parte del conductor,
// para cuando el GPS no la detectó automáticamente
const confirmZoneManually = async (executionId, zoneId, conductorId, notes = null) => {
  const execution = await trackingModel.findExecutionById(executionId)
  if (!execution || execution.conductor_id !== conductorId) {
    throw Object.assign(new Error('Sin acceso'), { statusCode: 403 })
  }

  // Solo se confirma a mano durante el recorrido y solo barrios que el
  // recorrido cubre: si no, se podía inflar la cobertura confirmando
  // barrios ajenos o una ejecución ya cerrada
  if (!['in_progress', 'paused'].includes(execution.status)) {
    throw Object.assign(new Error('Solo se pueden confirmar zonas de un recorrido en curso'), { statusCode: 400 })
  }
  const routeZones = await routeModel.getZones(execution.collection_route_id)
  if (!routeZones.some(z => z.id === Number(zoneId))) {
    throw Object.assign(new Error('La zona no pertenece a este recorrido'), { statusCode: 400 })
  }

  const alreadyVisited = await trackingModel.zoneAlreadyVisited(executionId, zoneId)
  if (alreadyVisited) {
    throw Object.assign(new Error('La zona ya fue confirmada'), { statusCode: 400 })
  }

  await trackingModel.saveZoneVisit({
    execution_id: executionId,
    zone_id:      zoneId,
    method:       'manual',
    notes
  })

  // "Ya pasó" a este barrio y "se acerca" al siguiente
  pushEvents.onZoneVisited(executionId, Number(zoneId))

  // La confirmación manual reemplaza la del GPS: queda auditada para
  // que el municipio pueda revisar si se usa de más
  await auditService.record({
    requestingUser: { id: conductorId, role: ROLES.CONDUCTOR, company_id: execution.company_id },
    action:     auditService.ACTIONS.UPDATE,
    entity:     auditService.ENTITIES.EXECUTION,
    entity_id:  parseInt(executionId),
    new_values: { zone_id: Number(zoneId), method: 'manual', notes }
  })

  const visits = await trackingModel.findZoneVisits(executionId)
  if (execution.zones_total) {
    const pct = Math.min((visits.length / execution.zones_total) * 100, 100).toFixed(2)
    await trackingModel.updateExecutionStatus(executionId, execution.status, {
      zones_visited:  visits.length,
      completion_pct: parseFloat(pct)
    })
  }

  return trackingModel.findZoneVisits(executionId)
}

// ── Modo guía del conductor ───────────────────────────────
// Lo que necesita el mapa del conductor para su salida: barrios en orden
// con su contorno y si ya pasó por cada uno, y el recorrido habitual
// (trazado de la última salida terminada) como línea guía. No calcula
// giros calle por calle: para navegar con voz, el frontend ofrece abrir
// Google Maps hacia el próximo barrio.
const getGuide = async (executionId, requestingUser) => {
  const execution = await trackingModel.findExecutionById(executionId)
  if (!execution) {
    throw Object.assign(new Error('Ejecución no encontrada'), { statusCode: 404 })
  }
  assertExecutionAccess(execution, requestingUser)

  const zones = await trackingModel.findGuideZones(execution.collection_route_id, execution.id)

  return {
    execution_id:        execution.id,
    collection_route_id: execution.collection_route_id,
    status:              execution.status,
    zones: zones.map(z => ({
      id:          z.id,
      name:        z.name,
      visit_order: z.visit_order,
      geojson:     typeof z.geojson === 'string' ? JSON.parse(z.geojson) : z.geojson,
      center_lat:  Number(z.center_lat),
      center_lng:  Number(z.center_lng),
      visited_at:  z.visited_at
    })),
    usual_trail: await publicTracking.usualTrail(execution.collection_route_id)
  }
}

// ── El recorrido cambió ───────────────────────────────────
// Cuando el municipio cambia los barrios de un recorrido o su orden:
//   - se olvidan los barrios guardados en memoria para la detección GPS
//     (si no, la detección seguía con el orden viejo hasta 5 minutos)
//   - se borra la caché pública del estado y del recorrido de los barrios
//   - se avisa por Socket.IO (route:updated) al conductor de cada salida
//     que todavía no terminó, para que su pantalla recargue el recorrido
// Nunca corta la operación que la llama: si Socket.IO no está iniciado
// (tests) o falla el aviso, el cambio igual quedó guardado.
const notifyRouteChanged = async (routeId) => {
  routeZonesCache.delete(Number(routeId))
  routeZonesCache.delete(String(routeId))

  await cache.invalidatePattern('public-tracking:*')
  await cache.invalidatePattern('public-route:*')

  const open = await trackingModel.findOpenExecutionsForRoute(routeId)
  const payload = { collection_route_id: Number(routeId) }
  for (const e of open) {
    try {
      if (e.conductor_id) {
        rooms.emitToUser(e.conductor_id, 'route:updated', { ...payload, execution_id: e.id })
      }
      rooms.emitToExecution(e.id, 'route:updated', { ...payload, execution_id: e.id })
    } catch {
      // Socket.IO no inicializado
    }
  }
  return open.length
}

module.exports = {
  createExecution,
  getExecutions,
  getExecutionById,
  getGpsHistory,
  getZoneVisits,
  startExecution,
  pauseExecution,
  updateCurrentPause,
  resumeExecution,
  getPauses,
  completeExecution,
  recordGpsPoint,
  confirmZoneManually,
  getGuide,
  notifyRouteChanged
}