'use strict'

// ─────────────────────────────────────────────────────────
// Recordatorio "Ya podés sacar los residuos".
//
// La Ordenanza 7.599/2020 obliga a sacar los residuos en el horario que
// fije el municipio, pero no fija una hora: depende del cronograma de
// cada barrio. El municipio define cuántos minutos antes del servicio
// se pueden sacar (parámetro waste_out_lead_min) y a esa hora se avisa
// a los vecinos suscriptos del barrio. Así las bolsas pasan el menor
// tiempo posible en la vereda.
//
// Corre cada minuto. Cada aviso se manda una sola vez por cronograma,
// barrio y día (lo garantiza push_dispatches). Si el servidor estuvo
// caído a la hora exacta, el aviso sale apenas vuelve, siempre que el
// servicio todavía no haya empezado.
// ─────────────────────────────────────────────────────────

const pool            = require('../../../config/db')
const pushService     = require('./push.service')
const settingsService = require('../../settings/services/settings.service')
const logger          = require('../../../shared/utils/logger')
const { hhmm, isoDay, ymd, serviceStart } = require('../../../shared/utils/schedule-format')

const CHECK_INTERVAL_MS = 60 * 1000
const DEFAULT_LEAD_MIN  = 60

// Cronogramas activos con los barrios que cubren
const findActiveScheduleZones = async () => {
  const [rows] = await pool.execute(
    `SELECT
       s.id AS schedule_id, s.week_days, s.start_time, s.shift,
       s.valid_from, s.valid_until,
       wt.name AS waste_type,
       z.id    AS zone_id,
       z.name  AS zone_name
     FROM schedules s
     INNER JOIN collection_routes cr ON cr.id = s.collection_route_id AND cr.is_active = TRUE
     INNER JOIN route_zones rz       ON rz.collection_route_id = cr.id
     INNER JOIN zones z              ON z.id = rz.zone_id AND z.is_active = TRUE
     LEFT JOIN waste_types wt        ON wt.id = cr.waste_type_id
     WHERE s.is_active = TRUE`
  )
  return rows.map(r => ({
    ...r,
    week_days: typeof r.week_days === 'string' ? JSON.parse(r.week_days) : r.week_days
  }))
}

// Salidas canceladas (por ejemplo, un feriado): ese día no se recuerda
const findCancelled = async (dates) => {
  const [rows] = await pool.query(
    `SELECT schedule_id, execution_date FROM route_executions
     WHERE status = 'cancelled' AND execution_date IN (?)`,
    [dates]
  )
  return new Set(rows.map(r => `${r.schedule_id}|${r.execution_date instanceof Date ? ymd(r.execution_date) : r.execution_date}`))
}

const isValidOn = (row, date) => {
  const from  = row.valid_from  instanceof Date ? ymd(row.valid_from)  : row.valid_from
  const until = row.valid_until instanceof Date ? ymd(row.valid_until) : row.valid_until
  return from <= date && (!until || until >= date)
}

// Recordatorios que corresponde mandar en este momento. Función pura:
// recibe los cronogramas y la hora, y devuelve la lista (se prueba sola).
// Mira hoy y mañana: con un servicio a las 00:30 y 60 minutos de
// anticipación, el recordatorio sale el día anterior a las 23:30.
const dueReminders = (rows, { now, leadMin, cancelled = new Set() }) => {
  const due = []
  for (let offset = 0; offset <= 1; offset++) {
    const day  = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)
    const date = ymd(day)

    for (const row of rows) {
      if (!row.week_days.includes(isoDay(day)) || !isValidOn(row, date)) continue
      if (cancelled.has(`${row.schedule_id}|${date}`)) continue

      const start    = serviceStart(date, row.start_time)
      const remindAt = new Date(start.getTime() - leadMin * 60000)
      if (remindAt <= now && now < start) {
        due.push({ ...row, service_date: date, start })
      }
    }
  }
  return due
}

const runReminders = async (now = new Date()) => {
  if (!pushService.isEnabled()) return []
  try {
    const leadMin = await settingsService.get('waste_out_lead_min') ?? DEFAULT_LEAD_MIN
    const rows    = await findActiveScheduleZones()
    if (!rows.length) return []

    const dates     = [ymd(now), ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))]
    const cancelled = await findCancelled(dates)
    const due       = dueReminders(rows, { now, leadMin, cancelled })

    for (const r of due) {
      const waste = (r.waste_type || 'residuos').toLowerCase()
      await pushService.dispatch({
        kind:         'reminder',
        ref_id:       r.schedule_id,
        zone_id:      r.zone_id,
        service_date: r.service_date,
        // Si el teléfono está apagado, el aviso vale hasta que empieza el servicio
        ttl:          Math.max(60, Math.floor((r.start - now) / 1000)),
        payload: {
          title: 'Ya podés sacar los residuos',
          body:  `El servicio de ${waste} en ${r.zone_name} empieza a las ${hhmm(r.start_time)}. ` +
                 'Sacá las bolsas ahora, así no pasan horas en la vereda.',
          tag:   `reminder-${r.zone_id}`,
          url:   `/?barrio=${r.zone_id}`
        }
      })
    }
    return due
  } catch (err) {
    logger.error(`Recordatorios push: ${err.message}`)
    return []
  }
}

const startScheduler = () => {
  if (!pushService.isEnabled()) return
  setTimeout(runReminders, 8000)       // primera revisión al arrancar
  setInterval(runReminders, CHECK_INTERVAL_MS)
  logger.info('Recordatorios push activos (revisión cada 60 s)')
}

module.exports = {
  runReminders,
  dueReminders,
  startScheduler,
  DEFAULT_LEAD_MIN
}
