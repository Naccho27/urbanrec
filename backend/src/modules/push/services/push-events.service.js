'use strict'

// ─────────────────────────────────────────────────────────
// Avisos públicos que dispara el recorrido en curso.
//
// "El camión se acerca" usa el orden de visita de los barrios
// (route_zones.visit_order):
//   - al arrancar el recorrido, se avisa al primer barrio;
//   - cada vez que se confirma un barrio (GPS o manual), se avisa al
//     siguiente que todavía no fue visitado.
// Así el aviso llega cuando el camión termina el barrio anterior, sin
// cálculos de distancia que dependan de por dónde entra a cada barrio.
//
// Además se emite por Socket.IO a las salas públicas de cada barrio
// (zone:<id>) la posición del camión, sin datos del conductor.
//
// Ningún fallo de acá corta el registro del recorrido: el GPS y las
// visitas se guardan igual aunque un aviso no salga.
// ─────────────────────────────────────────────────────────

const publicModel   = require('../../tracking/models/public-tracking.model')
const publicTracking = require('../../tracking/services/public-tracking.service')
const pushService   = require('./push.service')
const logger        = require('../../../shared/utils/logger')
const { ymd }       = require('../../../shared/utils/schedule-format')

const toYmd = (value) => (value instanceof Date ? ymd(value) : value)

// Emite a la sala pública de un barrio. require diferido: socket/rooms
// depende de que Socket.IO esté iniciado (en los tests no lo está)
const emitToZone = (zoneId, event, data) => {
  try {
    require('../../../socket/rooms').emitToZone(zoneId, event, data)
  } catch (err) {
    logger.debug(`Sin Socket.IO para zone:${zoneId}: ${err.message}`)
  }
}

// Siguiente barrio sin visitar después de `afterOrder` (0 = desde el principio)
const nextPendingZone = (progress, afterOrder = 0) =>
  progress.find(z => z.visit_order > afterOrder && !z.visited_at) || null

// Avisa al barrio que el camión va para allá
const notifyApproaching = async (context, progress, zone) => {
  const visitTimes = progress.filter(z => z.visited_at).map(z => z.visited_at)
  const eta = publicTracking.estimateArrival({
    startedAt:            context.started_at,
    visitTimes,
    zonesBefore:          0,
    historicalMinPerZone: await publicModel.historicalMinutesPerZone(context.collection_route_id)
  })

  emitToZone(zone.id, 'zone:approaching', {
    zone_id:     zone.id,
    waste_type:  context.waste_type,
    eta_minutes: eta
  })

  const waste = (context.waste_type || 'residuos').toLowerCase()
  await pushService.dispatch({
    kind:         'approaching',
    ref_id:       context.id,
    zone_id:      zone.id,
    service_date: toYmd(context.execution_date),
    ttl:          30 * 60,        // pasada media hora ya no sirve
    urgency:      'high',
    payload: {
      title: 'El camión se acerca',
      body:  `El camión de ${waste} ya está en camino a ${zone.name}.` +
             (eta ? ` Llegada estimada: en unos ${eta} minutos.` : ''),
      tag:   `approaching-${zone.id}`,   // un aviso nuevo reemplaza al anterior en el teléfono
      url:   `/?barrio=${zone.id}`
    }
  })
}

// El conductor inició el recorrido: aviso al primer barrio
const onExecutionStarted = async (executionId) => {
  try {
    const context = await publicModel.findExecutionContext(executionId)
    if (!context || context.status !== 'in_progress') return

    const progress = await publicModel.findRouteProgress(executionId, context.collection_route_id)
    const first = nextPendingZone(progress)
    if (first) await notifyApproaching(context, progress, first)
  } catch (err) {
    logger.error(`Aviso de inicio de recorrido ${executionId}: ${err.message}`)
  }
}

// Se confirmó un barrio: aviso "ya pasó" a ese barrio y "se acerca" al siguiente
const onZoneVisited = async (executionId, zoneId) => {
  try {
    const context = await publicModel.findExecutionContext(executionId)
    if (!context || !['in_progress', 'paused'].includes(context.status)) return

    const progress = await publicModel.findRouteProgress(executionId, context.collection_route_id)
    const visited  = progress.find(z => z.id === Number(zoneId))
    if (!visited) return

    emitToZone(visited.id, 'zone:visited', {
      zone_id:    visited.id,
      waste_type: context.waste_type,
      visited_at: visited.visited_at
    })

    const next = nextPendingZone(progress, visited.visit_order)
    if (next) await notifyApproaching(context, progress, next)
  } catch (err) {
    logger.error(`Aviso de barrio visitado (${executionId}, ${zoneId}): ${err.message}`)
  }
}

// Datos fijos de cada salida en curso (recorrido, tipo de residuo y
// barrios) en memoria por 5 minutos: llega un punto por minuto y no
// cambian durante la salida. Antes eran dos consultas por punto.
const POSITION_CONTEXT_TTL_MS = 5 * 60 * 1000
const positionContextCache = new Map()

const getPositionContext = async (executionId) => {
  const cached = positionContextCache.get(executionId)
  if (cached && cached.expires > Date.now()) return cached
  const context = await publicModel.findExecutionContext(executionId)
  if (!context) return null
  const progress = await publicModel.findRouteProgress(executionId, context.collection_route_id)
  const entry = { context, zoneIds: progress.map(z => z.id), expires: Date.now() + POSITION_CONTEXT_TTL_MS }
  positionContextCache.set(executionId, entry)
  // Limpieza: se descartan las salidas vencidas para que el mapa no crezca
  for (const [id, value] of positionContextCache) {
    if (value.expires <= Date.now()) positionContextCache.delete(id)
  }
  return entry
}

// Posición del camión para el mapa público de cada barrio del recorrido.
// Solo recorrido, tipo de residuo y coordenadas: nada del conductor.
const onGpsPoint = async (executionId, { latitude, longitude, timestamp }) => {
  try {
    const entry = await getPositionContext(executionId)
    if (!entry) return
    const { context } = entry
    const position = {
      route_name: context.route_name,
      waste_type: context.waste_type,
      latitude,
      longitude,
      timestamp
    }
    for (const zoneId of entry.zoneIds) emitToZone(zoneId, 'truck:position', { zone_id: zoneId, ...position })
  } catch (err) {
    logger.error(`Posición pública del recorrido ${executionId}: ${err.message}`)
  }
}

module.exports = {
  positionContextCache,
  onExecutionStarted,
  onZoneVisited,
  onGpsPoint,
  nextPendingZone
}
