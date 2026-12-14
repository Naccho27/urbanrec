'use strict'

// ─────────────────────────────────────────────────────────
// Seguimiento público por barrio (alcance 1.4, 1.5 y 10.3).
//
// Responde la pregunta del vecino: "¿qué pasa hoy con la recolección en
// mi barrio?". Para cada servicio del día dice si todavía no empezó, si
// el camión está en camino (con la posición y una estimación de
// llegada) o si ya pasó.
//
// Lo que NO muestra: conductor, empresa ni velocidad. La posición del
// camión solo se ve mientras el recorrido está en curso y si es reciente.
// El trazado lo da getZoneRoute (más abajo), con sus propios resguardos.
// ─────────────────────────────────────────────────────────

const publicModel   = require('../models/public-tracking.model')
const cache         = require('../../../shared/services/cache.service')
const { simplifyTrack } = require('../../../shared/utils/geo')
const scheduleModel = require('../../schedules/models/schedule.model')
const {
  SHIFT_NAMES, hhmm, ymd, serviceStart, scheduledServices
} = require('../../../shared/utils/schedule-format')

// Una posición más vieja que esto no se muestra: el camión puede haber
// perdido señal y mostrarlo quieto confundiría al vecino
const POSITION_MAX_AGE_MIN = 10

// Más allá de esto la estimación no sirve (el camión está muy lejos y
// cualquier demora la cambia): se informa null y el vecino ve cuántos
// barrios faltan antes del suyo
const ETA_MAX_MIN = 180

const toYmd = (value) => (value instanceof Date ? ymd(value) : value)

const roundUpTo5 = (minutes) => Math.max(5, Math.ceil(minutes / 5) * 5)

// ── Estimación de llegada ────────────────────────────────
// Ritmo del recorrido (minutos por barrio): el de la salida de hoy si
// ya visitó al menos dos barrios, si no el promedio de las últimas
// salidas. La llegada estimada es ese ritmo por los barrios que faltan
// antes del tuyo, más medio barrio (el camión ya está en camino).
// Es una estimación: se informa redondeada a 5 minutos y como "aprox.".
const estimateArrival = ({ startedAt, visitTimes = [], zonesBefore, historicalMinPerZone }) => {
  let minPerZone = null

  if (startedAt && visitTimes.length >= 2) {
    const last = Math.max(...visitTimes.map(t => new Date(t).getTime()))
    const elapsedMin = (last - new Date(startedAt).getTime()) / 60000
    if (elapsedMin > 0) minPerZone = elapsedMin / visitTimes.length
  }
  if (!minPerZone && historicalMinPerZone) minPerZone = historicalMinPerZone
  if (!minPerZone) return null

  const eta = roundUpTo5((zonesBefore + 0.5) * minPerZone)
  return eta > ETA_MAX_MIN ? null : eta
}

// Barrios pendientes antes del barrio dado, según el orden de visita
const zonesBeforeIn = (progress, zoneId) => {
  const mine = progress.find(z => z.id === Number(zoneId))
  if (!mine) return null
  return progress.filter(z => z.visit_order < mine.visit_order && !z.visited_at).length
}

// ── Estado del barrio hoy ────────────────────────────────
const getZoneStatus = async (zoneId, now = new Date()) => {
  const zone = await publicModel.findZone(zoneId)
  if (!zone) throw Object.assign(new Error('Barrio no encontrado'), { statusCode: 404 })

  const today     = ymd(now)
  const schedules = await scheduleModel.findValidForZone(zoneId, today)
  const services  = scheduledServices(schedules, today)

  const executions = await publicModel.findExecutionsForZone(
    [...new Set(services.map(s => s.id))],
    [...new Set(services.map(s => s.service_date))],
    zoneId
  )

  const items = []
  for (const s of services) {
    const start = serviceStart(s.service_date, s.start_time)
    const e = executions.find(x => x.schedule_id === s.id && toYmd(x.execution_date) === s.service_date)

    // El turno noche de ayer solo interesa si sigue en curso o pasó por
    // el barrio pasada la medianoche; si no, es un servicio de ayer
    if (s.service_date !== today && !(e && (e.visited_at || ['in_progress', 'paused'].includes(e.status)))) {
      continue
    }

    const item = {
      waste_type:   s.waste_type,
      shift:        s.shift,
      shift_name:   SHIFT_NAMES[s.shift],
      start_time:   hhmm(s.start_time),
      end_time:     hhmm(s.end_time),
      service_date: s.service_date,
      status:       null,
      visited_at:   null,
      zones_before: null,
      eta_minutes:  null,
      truck:        null
    }

    if (e?.visited_at) {
      item.status     = 'visited'           // ya pasó por tu barrio
      item.visited_at = e.visited_at
    } else if (e?.status === 'cancelled') {
      item.status = 'cancelled'             // el servicio se suspendió
    } else if (e && ['in_progress', 'paused'].includes(e.status)) {
      item.status = e.status === 'paused' ? 'paused' : 'on_the_way'

      const progress = await publicModel.findRouteProgress(e.id, e.collection_route_id)
      item.zones_before = zonesBeforeIn(progress, zoneId)
      item.eta_minutes  = estimateArrival({
        startedAt:            e.started_at,
        visitTimes:           progress.filter(z => z.visited_at).map(z => z.visited_at),
        zonesBefore:          item.zones_before ?? 0,
        historicalMinPerZone: await publicModel.historicalMinutesPerZone(e.collection_route_id)
      })

      const ageMin = e.last_at ? (now - new Date(e.last_at)) / 60000 : Infinity
      if (ageMin <= POSITION_MAX_AGE_MIN) {
        item.truck = {
          latitude:   Number(e.last_lat),
          longitude:  Number(e.last_lng),
          updated_at: e.last_at
        }
      }
    } else if (e && ['completed', 'with_issues'].includes(e.status)) {
      item.status = 'finished_without_visit'  // terminó sin registrar el paso por el barrio
    } else {
      item.status = now < start ? 'scheduled' : 'not_started_yet'
    }

    items.push(item)
  }

  return { zone, date: today, services: items }
}

// ── Recorrido del barrio (mapa del vecino) ───────────────
// Para cada servicio de hoy en el barrio devuelve:
//   - los barrios del recorrido en orden, con cuáles ya se hicieron
//   - el trazado de HOY, calle por calle, solo mientras el recorrido está
//     en curso o en pausa (cuando termina deja de mostrarse)
//   - el "recorrido habitual": el trazado de la última salida terminada,
//     que el mapa dibuja punteado para mostrar por dónde suele pasar
//
// Resguardos acordados para el trazado público:
//   - solo coordenadas, sin horas ni velocidad (ver public-tracking.model)
//   - nada del conductor ni de la empresa
//   - el historial con horas de cada salida solo lo ve el municipio
//     (GET /tracking/executions/:id/gps, con sesión)
//   - los conductores están informados en la política de privacidad
//
// Los puntos se espacian (uno cada 25 m hoy, 40 m el habitual) para que
// la respuesta sea liviana en un celular.

const TODAY_TRAIL_MIN_M = 25
const USUAL_TRAIL_MIN_M = 40
// El habitual solo cambia cuando termina otra salida: 1 hora de caché
const USUAL_TRAIL_TTL_SEC = 3600

const ACTIVE_STATUS   = ['in_progress', 'paused']
const FINISHED_STATUS = ['completed', 'with_issues']

const toPairs = (points) => points.map(p => [p.lat, p.lng])

const usualTrail = async (routeId) => {
  return cache.remember(`public-route:usual:${routeId}`, USUAL_TRAIL_TTL_SEC, async () => {
    const executionId = await publicModel.findLastCompletedExecution(routeId)
    if (!executionId) return null
    const points = await publicModel.findTrail(executionId)
    return points.length >= 2 ? toPairs(simplifyTrack(points, USUAL_TRAIL_MIN_M)) : null
  })
}

const getZoneRoute = async (zoneId, now = new Date()) => {
  const zone = await publicModel.findZone(zoneId)
  if (!zone) throw Object.assign(new Error('Barrio no encontrado'), { statusCode: 404 })

  const today     = ymd(now)
  const schedules = await scheduleModel.findValidForZone(zoneId, today)
  const services  = scheduledServices(schedules, today)

  const executions = await publicModel.findExecutionsForZone(
    [...new Set(services.map(s => s.id))],
    [...new Set(services.map(s => s.service_date))],
    zoneId
  )

  const items = []
  for (const s of services) {
    const e = executions.find(x => x.schedule_id === s.id && toYmd(x.execution_date) === s.service_date)
    const active = e && ACTIVE_STATUS.includes(e.status)

    // Mismo criterio que getZoneStatus: el turno noche de ayer solo
    // interesa si sigue en curso
    if (s.service_date !== today && !active) continue

    const progress = await publicModel.findRouteProgress(e ? e.id : null, s.collection_route_id)

    let status = 'scheduled'
    if (active) status = e.status === 'paused' ? 'paused' : 'on_the_way'
    else if (e?.status === 'cancelled') status = 'cancelled'
    else if (e && FINISHED_STATUS.includes(e.status)) status = 'finished'

    let todayTrail = null
    if (active) {
      const points = await publicModel.findTrail(e.id)
      todayTrail = points.length ? toPairs(simplifyTrack(points, TODAY_TRAIL_MIN_M)) : []
    }

    items.push({
      waste_type:   s.waste_type,
      shift:        s.shift,
      shift_name:   SHIFT_NAMES[s.shift],
      start_time:   hhmm(s.start_time),
      end_time:     hhmm(s.end_time),
      service_date: s.service_date,
      status,
      route_zones:  progress.map(z => ({
        id:          z.id,
        name:        z.name,
        visit_order: z.visit_order,
        visited:     Boolean(z.visited_at),
        is_mine:     z.id === Number(zoneId)
      })),
      today_trail:  todayTrail,
      usual_trail:  await usualTrail(s.collection_route_id)
    })
  }

  return { zone, date: today, services: items }
}

module.exports = {
  getZoneStatus,
  getZoneRoute,
  usualTrail,
  estimateArrival,
  zonesBeforeIn,
  POSITION_MAX_AGE_MIN,
  ETA_MAX_MIN,
  TODAY_TRAIL_MIN_M,
  USUAL_TRAIL_MIN_M
}
