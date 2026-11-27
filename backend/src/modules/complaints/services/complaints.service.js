'use strict'

// ─────────────────────────────────────────────────────────
// Reclamos de los vecinos.
//
// Circuito: el vecino reclama → el municipio lo revisa contrastándolo
// con lo que registró el sistema (cronograma, ejecución, GPS) → lo
// resuelve o lo desestima con una respuesta → el vecino recibe el aviso.
//
// Solo lo gestiona el municipio: es quien fiscaliza el servicio. La
// empresa prestadora no ve los reclamos (si hace falta, el municipio
// actúa sobre ella por los canales de siempre).
// ─────────────────────────────────────────────────────────

const complaintModel = require('../models/complaint.model')
const authModel      = require('../../auth/models/auth.model')
const notifService   = require('../../notifications/services/notifications.service')
const emailService   = require('../../notifications/services/email.service')
const auditService   = require('../../audit/services/audit.service')
const { assertZone } = require('../../auth/services/registration.service')
const { escapeHtml } = require('../../../shared/utils/escape-html')
const { client }     = require('../../../config/env')
const logger         = require('../../../shared/utils/logger')
const {
  COMPLAINT_CATEGORIES: CAT,
  COMPLAINT_STATUS: ST,
  NOTIFICATION_TYPES
} = require('../../../shared/utils/constants')
const { DAY_NAMES, SHIFT_NAMES, daysLabel, hhmm, isoDay, ymd } = require('../../../shared/utils/schedule-format')

// Un reclamo puede referirse a hoy o a los últimos días: más atrás ya no
// se puede verificar bien y deja de ser útil para corregir el servicio
const MAX_DAYS_BACK = 7

// Límite por vecino por día, para frenar abusos sin molestar a nadie real
const MAX_PER_DAY = 5

// Cuántos vecinos tienen que reportar lo mismo (barrio, tipo y día) para
// avisar al municipio. Se avisa una sola vez, al llegar a este número.
const CLUSTER_THRESHOLD = 3

// Textos para el vecino y para los avisos
const CATEGORY_LABELS = Object.freeze({
  [CAT.NO_PICKUP]:    'No pasó el camión',
  [CAT.WASTE_LEFT]:   'Quedaron residuos sin levantar',
  [CAT.ILLEGAL_DUMP]: 'Microbasural',
  [CAT.BULKY_WASTE]:  'Residuos voluminosos o de poda sin retirar',
  [CAT.APP_ISSUE]:    'Problema con la app',
  [CAT.OTHER]:        'Otro'
})

const STATUS_LABELS = Object.freeze({
  [ST.RECEIVED]:  'Recibido',
  [ST.REVIEWING]: 'En revisión',
  [ST.RESOLVED]:  'Resuelto',
  [ST.REJECTED]:  'Desestimado'
})

// Cambios de estado permitidos. Un reclamo cerrado no se reabre: si el
// problema vuelve, el vecino hace un reclamo nuevo (queda el historial).
const TRANSITIONS = Object.freeze({
  [ST.RECEIVED]:  [ST.REVIEWING, ST.RESOLVED, ST.REJECTED],
  [ST.REVIEWING]: [ST.RESOLVED, ST.REJECTED],
  [ST.RESOLVED]:  [],
  [ST.REJECTED]:  []
})

const httpError = (message, statusCode, extra = {}) =>
  Object.assign(new Error(message), { statusCode, ...extra })

// mysql2 devuelve los DATE como Date a medianoche local; al pasarlos a
// JSON se correrían de día por la zona horaria. Se mandan como texto.
const toYmd = (value) => (value instanceof Date ? ymd(value) : value)

// "2026-11-24" → Date local (sin corrimiento por zona horaria)
const parseYmd = (text) => {
  const [y, m, d] = text.split('-').map(Number)
  return new Date(y, m - 1, d)
}

const addDays = (text, days) => {
  const date = parseYmd(text)
  date.setDate(date.getDate() + days)
  return ymd(date)
}

// "2026-11-25" → "miércoles 25/11", para los avisos
const dayLabel = (text) => {
  const date = parseYmd(text)
  return `${DAY_NAMES[isoDay(date)].toLowerCase()} ${date.getDate()}/${date.getMonth() + 1}`
}

// Agrega las etiquetas legibles y normaliza fechas
const format = (c) => ({
  ...c,
  occurred_on:    toYmd(c.occurred_on),
  similar_count:  Number(c.similar_count || 0),
  category_label: CATEGORY_LABELS[c.category],
  status_label:   STATUS_LABELS[c.status]
})

// Lo que ve el vecino de su propio reclamo: sin datos internos del
// municipio (quién lo revisó) ni el id de usuario
const forCitizen = (c) => {
  const { user_id, reviewed_by, reviewed_by_name, citizen_name, citizen_email, ...rest } = format(c)
  return rest
}

// ── Cronograma del barrio en una fecha ──────────────────
// Devuelve los servicios que correspondían ese día. El turno noche del
// día anterior también cuenta: el camión que sale el lunes a las 22 h
// puede pasar por el barrio pasada la medianoche, ya martes.
const scheduledServices = (schedules, date) => {
  const day      = isoDay(parseYmd(date))
  const previous = isoDay(parseYmd(addDays(date, -1)))

  const services = []
  for (const s of schedules) {
    if (s.week_days.includes(day)) {
      services.push({ ...s, service_date: date })
    }
    if (s.shift === 'night' && s.week_days.includes(previous)) {
      services.push({ ...s, service_date: addDays(date, -1) })
    }
  }
  return services
}

// ── Crear (vecino) ───────────────────────────────────────
const create = async (data, requestingUser) => {
  const user = await authModel.findById(requestingUser.id)
  if (!user) throw httpError('Usuario no encontrado', 404)

  // Barrio: el que eligió en el reclamo o, si no, el de su cuenta
  const zoneId = data.zone_id || user.zone_id
  if (!zoneId) {
    throw httpError('Elegí el barrio donde ocurrió el problema', 400)
  }
  await assertZone(zoneId)

  // Fecha: hoy por defecto, nunca futura ni de hace más de una semana
  const today      = ymd(new Date())
  const occurredOn = data.occurred_on || today
  if (occurredOn > today) {
    throw httpError('La fecha no puede ser posterior a hoy', 400)
  }
  if (occurredOn < addDays(today, -MAX_DAYS_BACK)) {
    throw httpError(`Solo se pueden reclamar problemas de los últimos ${MAX_DAYS_BACK} días`, 400)
  }

  if (await complaintModel.countTodayByUser(user.id) >= MAX_PER_DAY) {
    throw httpError('Llegaste al máximo de reclamos por hoy. Si es urgente, comunicate con la Municipalidad.', 429)
  }

  // Mismo reclamo abierto: no se duplica, se le indica cuál es
  const duplicate = await complaintModel.findOpenDuplicate({
    user_id: user.id, zone_id: zoneId, category: data.category, occurred_on: occurredOn
  })
  if (duplicate) {
    throw httpError('Ya tenés un reclamo abierto por esto mismo. Podés seguir su estado en "Mis reclamos".', 409, {
      data: { complaint_id: duplicate.id }
    })
  }

  // "No pasó el camión" un día sin recolección: se le explica en vez de
  // cargar un reclamo que el municipio tendría que desestimar
  if (data.category === CAT.NO_PICKUP) {
    const schedules = await complaintModel.findSchedulesForZone(zoneId, occurredOn)
    if (!scheduledServices(schedules, occurredOn).length) {
      const days = [...new Set(schedules.flatMap(s => s.week_days))].sort()
      const dayName = DAY_NAMES[isoDay(parseYmd(occurredOn))].toLowerCase()
      const hint = days.length
        ? ` En tu barrio la recolección es: ${daysLabel(days)}.`
        : ''
      throw httpError(`El ${dayName} no hay recolección programada en ese barrio.${hint}`, 400)
    }
  }

  const id = await complaintModel.create({
    user_id:            user.id,
    zone_id:            zoneId,
    category:           data.category,
    description:        data.description,
    location_reference: data.location_reference,
    latitude:           data.latitude,
    longitude:          data.longitude,
    occurred_on:        occurredOn
  })

  await auditService.record({
    requestingUser,
    action:     auditService.ACTIONS.COMPLAINT_CREATED,
    entity:     auditService.ENTITIES.COMPLAINT,
    entity_id:  id,
    new_values: { zone_id: zoneId, category: data.category, occurred_on: occurredOn },
    ip_address: data.ip,
    user_agent: data.userAgent
  })

  const complaint = await complaintModel.findById(id)

  // Varios vecinos con el mismo problema: aviso al municipio
  if (Number(complaint.similar_count) === CLUSTER_THRESHOLD) {
    await notifyCluster(complaint)
  }

  return forCitizen(complaint)
}

const notifyCluster = async (complaint) => {
  const userIds = await complaintModel.findMunicipalUserIds()
  const title   = 'Varios reclamos por lo mismo'
  const body    = `${CLUSTER_THRESHOLD} vecinos de ${complaint.zone_name} reclamaron ` +
                  `"${CATEGORY_LABELS[complaint.category]}" el ${dayLabel(toYmd(complaint.occurred_on))}.`

  await Promise.all(userIds.map(userId => notifService.send({
    userId,
    type:      NOTIFICATION_TYPES.COMPLAINTS_CLUSTER,
    title,
    body,
    entity:    'complaint',
    entity_id: complaint.id
  })))
}

// ── Consultas del vecino ─────────────────────────────────
const getMine = async (requestingUser) => {
  const rows = await complaintModel.findByUser(requestingUser.id)
  return rows.map(forCitizen)
}

const getMineById = async (id, requestingUser) => {
  const complaint = await complaintModel.findById(id)
  // Mismo 404 si no existe o si es de otro vecino: no se revela que existe
  if (!complaint || complaint.user_id !== requestingUser.id) {
    throw httpError('Reclamo no encontrado', 404)
  }
  return forCitizen(complaint)
}

// ── Bandeja del municipio ────────────────────────────────
const getAll = async (filters) => {
  const { complaints, total } = await complaintModel.findAll(filters)
  return { complaints: complaints.map(format), total }
}

// Detalle con el cruce de datos del servicio
const getById = async (id) => {
  const complaint = await complaintModel.findById(id)
  if (!complaint) throw httpError('Reclamo no encontrado', 404)

  const formatted = format(complaint)
  return {
    ...formatted,
    service_check: await buildServiceCheck(formatted.zone_id, formatted.occurred_on)
  }
}

// ── Cruce con lo registrado por el sistema ───────────────
// Responde: ¿ese día correspondía servicio en el barrio? ¿salió el
// camión? ¿el GPS registró que pasó por el barrio? ¿hubo incidentes?
// El municipio decide; esto le da la evidencia.
const buildServiceCheck = async (zoneId, date) => {
  const schedules = await complaintModel.findSchedulesForZone(zoneId, date)
  const services  = scheduledServices(schedules, date)

  if (!services.length) {
    return {
      verdict:    'no_service_scheduled',
      summary:    'Según el cronograma, ese día no correspondía recolección en el barrio.',
      scheduled:  [],
      executions: [],
      incidents:  []
    }
  }

  const scheduleIds = [...new Set(services.map(s => s.id))]
  const dates       = [...new Set(services.map(s => s.service_date))]
  const found       = await complaintModel.findExecutionsWithVisit(scheduleIds, dates, zoneId)

  // Solo las ejecuciones que corresponden a un servicio de la lista
  // (evita mezclar, por ejemplo, el turno mañana del día anterior)
  const executions = found
    .map(e => ({ ...e, execution_date: toYmd(e.execution_date) }))
    .filter(e => services.some(s => s.id === e.schedule_id && s.service_date === e.execution_date))

  const incidents = await complaintModel.findIncidentsForExecutions(executions.map(e => e.id), zoneId)

  // Estado de cada servicio programado. Uno que todavía no empezó (un
  // reclamo de hoy por el turno noche, por ejemplo) no cuenta en contra.
  const now = new Date()
  const checked = services.map(s => {
    const own   = executions.filter(e => e.schedule_id === s.id && e.execution_date === s.service_date)
    const start = parseYmd(s.service_date)
    const [h, m] = hhmm(s.start_time).split(':').map(Number)
    start.setHours(h, m, 0, 0)
    return {
      ...s,
      not_due_yet: !own.length && start > now,
      executed:    own.length > 0,
      visited:     own.some(e => e.visited_at)
    }
  })

  const due     = checked.filter(s => !s.not_due_yet)
  const visited = due.filter(s => s.visited)
  let verdict, summary
  if (!due.length) {
    verdict = 'not_due_yet'
    summary = 'El servicio de ese día todavía no empezó.'
  } else if (!due.some(s => s.executed)) {
    verdict = 'no_execution'
    summary = 'Correspondía recolección, pero no hay ninguna salida registrada para ese servicio.'
  } else if (visited.length === due.length) {
    verdict = 'visited'
    summary = 'El GPS registró el paso del camión por el barrio en todos los servicios del día.'
  } else if (visited.length) {
    verdict = 'partially_visited'
    summary = `El camión pasó por el barrio en ${visited.length} de ${due.length} servicios del día.`
  } else {
    verdict = 'not_visited'
    summary = 'Hubo salida, pero no quedó registrado el paso por el barrio.'
  }

  return {
    verdict,
    summary,
    scheduled: checked.map(s => ({
      schedule_id:  s.id,
      service_date: s.service_date,
      route_name:   s.route_name,
      waste_type:   s.waste_type,
      shift:        s.shift,
      shift_name:   SHIFT_NAMES[s.shift],
      start_time:   hhmm(s.start_time),
      end_time:     hhmm(s.end_time),
      not_due_yet:  s.not_due_yet,
      executed:     s.executed,
      visited:      s.visited
    })),
    executions: executions.map(e => ({
      id:             e.id,
      route_name:     e.route_name,
      execution_date: e.execution_date,
      status:         e.status,
      started_at:     e.started_at,
      completed_at:   e.completed_at,
      completion_pct: Number(e.completion_pct),
      visited_at:     e.visited_at,
      visit_method:   e.visit_method   // auto = GPS | manual = lo marcó el conductor
    })),
    incidents
  }
}

// ── Cambio de estado (municipio) ─────────────────────────
const updateStatus = async (id, { status, response, ip, userAgent }, requestingUser) => {
  const complaint = await complaintModel.findById(id)
  if (!complaint) throw httpError('Reclamo no encontrado', 404)

  if (!TRANSITIONS[complaint.status].includes(status)) {
    throw httpError(
      `No se puede pasar de "${STATUS_LABELS[complaint.status]}" a "${STATUS_LABELS[status]}"`,
      400
    )
  }

  // Al cerrar, el vecino tiene que saber por qué
  const closes = [ST.RESOLVED, ST.REJECTED].includes(status)
  if (closes && !response) {
    throw httpError('Para resolver o desestimar un reclamo, escribí una respuesta para el vecino', 400)
  }

  await complaintModel.updateStatus(id, {
    status,
    municipal_response: response,
    reviewed_by:        requestingUser.id
  })

  await auditService.record({
    requestingUser,
    action:     auditService.ACTIONS.COMPLAINT_STATUS,
    entity:     auditService.ENTITIES.COMPLAINT,
    entity_id:  Number(id),
    old_values: { status: complaint.status },
    new_values: { status, response: response || null },
    ip_address: ip,
    user_agent: userAgent
  })

  const updated = format(await complaintModel.findById(id))
  await notifyCitizen(updated)
  return updated
}

// Aviso al vecino: dentro de la app y por email. El email va siempre
// (no depende de preferencias): es la respuesta a algo que él pidió.
const notifyCitizen = async (complaint) => {
  const title = `Tu reclamo #${complaint.id}: ${complaint.status_label}`
  const body  = complaint.municipal_response
    ? `Respuesta de la Municipalidad: ${complaint.municipal_response}`
    : `Tu reclamo "${complaint.category_label}" en ${complaint.zone_name} está ${complaint.status_label.toLowerCase()}.`

  await notifService.send({
    userId:    complaint.user_id,
    type:      NOTIFICATION_TYPES.COMPLAINT_UPDATED,
    title,
    body,
    entity:    'complaint',
    entity_id: complaint.id
  })

  // Cuenta dada de baja: el email está anonimizado, no se manda nada
  const user = await authModel.findById(complaint.user_id)
  if (!user || !user.is_active || user.deleted_at) return

  try {
    const link = `${client.url}/reclamos/${complaint.id}`
    await emailService.sendEmail({
      to:      user.email,
      subject: title,
      html: `
        <p>Hola ${escapeHtml(user.name)},</p>
        <p>Tu reclamo <strong>#${complaint.id}</strong> (${escapeHtml(complaint.category_label)},
           ${escapeHtml(complaint.zone_name)}) ahora está <strong>${escapeHtml(complaint.status_label)}</strong>.</p>
        ${complaint.municipal_response
          ? `<p><strong>Respuesta de la Municipalidad:</strong><br>${escapeHtml(complaint.municipal_response)}</p>`
          : ''}
        <p><a href="${link}">Ver el reclamo</a></p>
        <p>— UrbanRec · Municipalidad de Villa María</p>`,
      text: `Hola ${user.name},\n\nTu reclamo #${complaint.id} (${complaint.category_label}, ${complaint.zone_name}) ` +
            `ahora está ${complaint.status_label}.\n` +
            (complaint.municipal_response ? `\nRespuesta de la Municipalidad:\n${complaint.municipal_response}\n` : '') +
            `\nVer el reclamo: ${link}\n\n— UrbanRec · Municipalidad de Villa María`
    })
  } catch (err) {
    // El cambio de estado ya quedó guardado: un fallo de correo no lo deshace
    logger.error(`Error enviando email de reclamo ${complaint.id}: ${err.message}`)
  }
}

// ── Estadísticas (municipio) ─────────────────────────────
const getStats = async (filters) => {
  const data = await complaintModel.stats(filters)
  return {
    ...data,
    by_status:   data.by_status.map(r => ({ ...r, label: STATUS_LABELS[r.status] })),
    by_category: data.by_category.map(r => ({ ...r, label: CATEGORY_LABELS[r.category] }))
  }
}

module.exports = {
  create,
  getMine,
  getMineById,
  getAll,
  getById,
  updateStatus,
  getStats,
  // Exportados para los tests
  scheduledServices,
  buildServiceCheck,
  CATEGORY_LABELS,
  STATUS_LABELS,
  TRANSITIONS,
  MAX_DAYS_BACK,
  MAX_PER_DAY,
  CLUSTER_THRESHOLD
}
