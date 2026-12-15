'use strict'

const trackingModel   = require('../models/tracking.model')
const routeModel      = require('../../collection-routes/models/collection-route.model')
const settingsService = require('../../settings/services/settings.service')
const auditService    = require('../../audit/services/audit.service')
const { haversineDistance } = require('../../../shared/utils/geo')
const { ROLES }       = require('../../../shared/utils/roles')
const logger          = require('../../../shared/utils/logger')

// Procesa la cola de sincronización offline del conductor.
// El conductor puede estar sin señal durante parte del recorrido.
// Cuando recupera conexión, envía todos los datos acumulados
// en un solo request con este formato:
//
// {
//   execution_id: 1,
//   gps_points: [
//     { latitude, longitude, accuracy_meters, speed_kmh, heading, recorded_at }
//   ],
//   zone_visits: [
//     { zone_id, visited_at, notes }
//   ]
// }
//
// Antes la sincronización confiaba en todo lo que mandaba el celular:
// se podían marcar como "visita automática por GPS" barrios que no eran
// del recorrido, en una salida cerrada y sin dejar rastro en la
// auditoría, y un solo punto con fecha mal formada hacía fallar el lote.
// Como el sistema existe para que el municipio tenga evidencia confiable
// del servicio, ahora se aplican las mismas reglas que en línea:
//
//  1. Solo salidas del conductor, iniciadas y no canceladas.
//  2. Cada punto GPS se valida y debe caer dentro del horario de la
//     salida. Los inválidos se descartan (y se informan) sin tirar el lote.
//     Si el celular reenvía el mismo lote, los puntos repetidos se ignoran.
//  3. Las visitas "automáticas" las decide el SERVIDOR a partir de los
//     puntos GPS, con la misma regla que en línea (radio y tiempo de
//     permanencia configurables). El celular ya no puede declararlas.
//  4. Lo que el conductor confirmó a mano sin señal se guarda como
//     visita MANUAL, solo si el barrio es del recorrido, con la hora en
//     que lo confirmó y queda auditado como la confirmación en línea.

// Margen alrededor del horario de la salida para aceptar puntos: el
// reloj del celular puede estar un poco corrido respecto del servidor
const CLOCK_TOLERANCE_MS = 5 * 60 * 1000

// Estados en los que se aceptan datos offline. Una salida terminada
// también: el camión puede cerrar el recorrido y sincronizar en la base.
const SYNCABLE_STATUS = ['in_progress', 'paused', 'completed', 'with_issues']

const isNumberIn = (value, min, max) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max

// Número opcional dentro de un rango; fuera de rango o ausente → null
const optionalNumber = (value, min, max) => {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= min && n <= max ? n : null
}

// Fecha del celular → Date redondeada al segundo hacia abajo. Las
// columnas TIMESTAMP guardan segundos enteros y MySQL redondea los
// milisegundos: sin esto, un punto reenviado podía caer en otro segundo
// y no detectarse como repetido.
const parseDate = (value) => {
  if (!value) return null
  const ms = new Date(value).getTime()
  return Number.isNaN(ms) ? null : new Date(Math.floor(ms / 1000) * 1000)
}

// Ventana de tiempo válida para los datos de una salida
const executionWindow = (execution, now = new Date()) => {
  const start = new Date(execution.started_at).getTime() - CLOCK_TOLERANCE_MS
  const end   = (execution.completed_at ? new Date(execution.completed_at).getTime() : now.getTime()) + CLOCK_TOLERANCE_MS
  return { start, end: Math.min(end, now.getTime() + CLOCK_TOLERANCE_MS) }
}

// Valida y normaliza los puntos. Devuelve los válidos (ordenados por
// hora) y cuántos se descartaron. Función pura: se prueba sola.
const sanitizePoints = (rawPoints, window) => {
  const valid = []
  let rejected = 0

  for (const p of rawPoints) {
    const lat = Number(p?.latitude)
    const lng = Number(p?.longitude)
    const at  = parseDate(p?.recorded_at)

    if (!isNumberIn(lat, -90, 90) || !isNumberIn(lng, -180, 180) || !at ||
        at.getTime() < window.start || at.getTime() > window.end) {
      rejected++
      continue
    }

    valid.push({
      latitude:        lat,
      longitude:       lng,
      accuracy_meters: optionalNumber(p.accuracy_meters, 0, 10000),
      speed_kmh:       optionalNumber(p.speed_kmh, 0, 200),
      heading:         optionalNumber(p.heading, 0, 360),
      // Date (no el texto): mysql2 lo guarda en la zona de la sesión.
      // Con el texto ISO ("...Z") MySQL rechazaba el lote entero.
      recorded_at:     at
    })
  }

  valid.sort((a, b) => a.recorded_at - b.recorded_at)
  return { valid, rejected }
}

// Detecta visitas a barrios a partir de los puntos, con la misma regla
// que el seguimiento en línea (evaluateZoneProximity): hacen falta
// `pointsNeeded` puntos dentro del radio del centro del barrio en una
// ventana de `windowSec` segundos. La visita queda con la hora del punto
// que la completa, que es cuando se habría confirmado en línea.
// Función pura: se prueba sola.
const detectVisits = (points, zones, { radiusMeters, pointsNeeded, windowSec }) => {
  const visits = []
  for (const zone of zones) {
    const near = points.filter(p =>
      haversineDistance(p.latitude, p.longitude, Number(zone.center_lat), Number(zone.center_lng)) <= radiusMeters
    )
    for (let i = 0; i < near.length; i++) {
      const end   = near[i].recorded_at.getTime()
      const count = near.filter(p => {
        const t = p.recorded_at.getTime()
        return t <= end && t >= end - windowSec * 1000
      }).length
      if (count >= pointsNeeded) {
        visits.push({ zone_id: zone.id, visited_at: near[i].recorded_at })
        break
      }
    }
  }
  return visits
}

const processSyncQueue = async (data, conductorId) => {
  const { execution_id, gps_points = [], zone_visits = [] } = data
  const results = {
    gps_saved:         0,
    gps_duplicated:    0,
    gps_rejected:      0,
    zones_auto:        0,
    zones_manual:      0,
    zones_rejected:    [],
    errors:            []
  }

  // Verificar que la ejecución existe y pertenece al conductor
  const execution = await trackingModel.findExecutionById(execution_id)
  if (!execution) {
    throw Object.assign(new Error('Ejecución no encontrada'), { statusCode: 404 })
  }
  if (execution.conductor_id !== conductorId) {
    throw Object.assign(new Error('No tiene acceso a esta ejecución'), { statusCode: 403 })
  }
  if (!SYNCABLE_STATUS.includes(execution.status) || !execution.started_at) {
    throw Object.assign(new Error('Solo se pueden sincronizar datos de un recorrido iniciado'), { statusCode: 400 })
  }

  const window     = executionWindow(execution)
  const routeZones = await routeModel.getZones(execution.collection_route_id)
  const routeIds   = new Set(routeZones.map(z => z.id))

  // ── 1. Puntos GPS ──────────────────────────────────────
  const { valid, rejected } = sanitizePoints(gps_points, window)
  results.gps_rejected = rejected

  let newPoints = valid
  if (valid.length) {
    // Reenvíos del mismo lote (el celular reintenta si se corta la señal):
    // se ignoran los puntos que ya están guardados en ese mismo segundo
    const existing = await trackingModel.findPointSecondsBetween(
      execution_id, valid[0].recorded_at, valid[valid.length - 1].recorded_at
    )
    newPoints = valid.filter(p => !existing.has(p.recorded_at.getTime() / 1000))
    results.gps_duplicated = valid.length - newPoints.length
  }

  // Puntos tomados durante una pausa: se guardan marcados con esa pausa y
  // no cuentan para detectar barrios (igual que en línea)
  const pauses = valid.length ? await trackingModel.findPauses(execution_id) : []
  const pauseAt = (date) => {
    const t = date.getTime()
    const p = pauses.find(x => new Date(x.paused_at).getTime() <= t &&
      (x.resumed_at === null || t < new Date(x.resumed_at).getTime()))
    return p ? p.id : null
  }
  for (const p of valid) p.pause_id = pauseAt(p.recorded_at)

  if (newPoints.length) {
    try {
      results.gps_saved = await trackingModel.saveGpsPointsBatch(newPoints.map(p => ({
        ...p,
        execution_id,
        conductor_id: conductorId
      })))
    } catch (err) {
      results.errors.push('No se pudieron guardar los puntos GPS')
      logger.error(`SyncQueue GPS error: ${err.message}`)
    }
  }

  // ── 2. Visitas detectadas por el servidor con los puntos ──
  const visited = new Set((await trackingModel.findZoneVisits(execution_id)).map(v => Number(v.zone_id)))

  if (valid.length) {
    const radiusMeters = await settingsService.get('gps_proximity_radius_meters') || 75
    const confirmSec   = await settingsService.get('gps_zone_confirmation_sec')    || 120
    const intervalSec  = await settingsService.get('gps_update_interval_sec')      || 60

    const pending  = routeZones.filter(z => !visited.has(z.id))
    // Se usan todos los puntos válidos del lote (también los repetidos):
    // si el primer intento guardó los puntos pero se cortó antes de
    // detectar las visitas, el reintento las detecta igual
    const detected = detectVisits(valid.filter(p => !p.pause_id), pending, {
      radiusMeters,
      pointsNeeded: Math.ceil(confirmSec / intervalSec),
      windowSec:    confirmSec + intervalSec
    })

    for (const v of detected) {
      try {
        await trackingModel.saveZoneVisit({
          execution_id,
          zone_id:    v.zone_id,
          method:     'auto',
          visited_at: v.visited_at,
          notes:      'Detectada por GPS al sincronizar datos sin conexión'
        })
        visited.add(v.zone_id)
        results.zones_auto++
      } catch (err) {
        results.errors.push(`No se pudo registrar la visita al barrio ${v.zone_id}`)
        logger.error(`SyncQueue zona auto ${v.zone_id}: ${err.message}`)
      }
    }
  }

  // ── 3. Confirmaciones manuales hechas sin señal ─────────
  for (const visit of zone_visits) {
    const zoneId = Number(visit?.zone_id)
    const reject = (reason) => results.zones_rejected.push({ zone_id: visit?.zone_id ?? null, reason })

    if (!Number.isInteger(zoneId) || !routeIds.has(zoneId)) {
      reject('El barrio no pertenece a este recorrido')
      continue
    }
    if (visited.has(zoneId)) continue   // ya estaba (o el GPS la acaba de detectar)

    // La hora en que el conductor la confirmó; si no viene o está fuera
    // del horario de la salida, se rechaza (no se inventa una hora)
    const at = parseDate(visit.visited_at)
    if (!at || at.getTime() < window.start || at.getTime() > window.end) {
      reject('La hora de la confirmación no corresponde al recorrido')
      continue
    }

    const notes = String(visit.notes || '').trim().slice(0, 500)
    try {
      await trackingModel.saveZoneVisit({
        execution_id,
        zone_id:    zoneId,
        method:     'manual',
        visited_at: at,
        notes:      `[Sin conexión] ${notes}`.trim()
      })
      visited.add(zoneId)
      results.zones_manual++

      // Igual que la confirmación manual en línea: queda auditada
      await auditService.record({
        requestingUser: { id: conductorId, role: ROLES.CONDUCTOR, company_id: execution.company_id },
        action:     auditService.ACTIONS.UPDATE,
        entity:     auditService.ENTITIES.EXECUTION,
        entity_id:  Number(execution_id),
        new_values: { zone_id: zoneId, method: 'manual', offline: true, visited_at: at, notes: notes || null }
      })
    } catch (err) {
      results.errors.push(`No se pudo registrar la visita al barrio ${zoneId}`)
      logger.error(`SyncQueue zona manual ${zoneId}: ${err.message}`)
    }
  }

  // ── 4. Cumplimiento y registro de la sincronización ─────
  if ((results.zones_auto || results.zones_manual) && execution.zones_total) {
    const pct = Math.min((visited.size / execution.zones_total) * 100, 100).toFixed(2)
    await trackingModel.updateExecutionStatus(execution_id, execution.status, {
      zones_visited:  visited.size,
      completion_pct: parseFloat(pct)
    })
  }

  await auditService.record({
    requestingUser: { id: conductorId, role: ROLES.CONDUCTOR, company_id: execution.company_id },
    action:     auditService.ACTIONS.OFFLINE_SYNC,
    entity:     auditService.ENTITIES.EXECUTION,
    entity_id:  Number(execution_id),
    new_values: {
      gps_saved:      results.gps_saved,
      gps_rejected:   results.gps_rejected,
      gps_duplicated: results.gps_duplicated,
      zones_auto:     results.zones_auto,
      zones_manual:   results.zones_manual,
      zones_rejected: results.zones_rejected.length
    }
  })

  return results
}

module.exports = {
  processSyncQueue,
  // Exportadas para los tests
  sanitizePoints,
  detectVisits,
  executionWindow,
  SYNCABLE_STATUS
}
