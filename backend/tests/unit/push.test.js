'use strict'

// Tests de las notificaciones push y del seguimiento público por barrio

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { pool, load } = require('../helpers/setup')

// Claves VAPID de prueba (antes de cargar config/env, que las lee una vez)
const webpush = require('web-push')
const keys = webpush.generateVAPIDKeys()
Object.assign(process.env, {
  VAPID_PUBLIC_KEY:  keys.publicKey,
  VAPID_PRIVATE_KEY: keys.privateKey,
  VAPID_SUBJECT:     'mailto:pruebas@example.com'
})

const pushModel      = load('modules/push/models/push.model')
const pushService    = load('modules/push/services/push.service')
const pushEvents     = load('modules/push/services/push-events.service')
const reminders      = load('modules/push/services/push-reminders.service')
const publicModel    = load('modules/tracking/models/public-tracking.model')
const publicTracking = load('modules/tracking/services/public-tracking.service')
const scheduleModel  = load('modules/schedules/models/schedule.model')
const notifService   = load('modules/notifications/services/notifications.service')
const auditService   = load('modules/audit/services/audit.service')
const rooms          = load('socket/rooms')
const { ymd }        = load('shared/utils/schedule-format')

afterEach(() => mock.restoreAll())

const FCM = 'https://fcm.googleapis.com/fcm/send/abc123'
const SUB = { endpoint: FCM, keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } }

// ── Direcciones permitidas (protección SSRF) ─────────────
describe('isAllowedEndpoint', () => {
  test('acepta los servicios push de los navegadores', () => {
    for (const url of [
      FCM,
      'https://updates.push.services.mozilla.com/wpush/v2/xyz',
      'https://web.push.apple.com/QGx',
      'https://wns2-par02p.notify.windows.com/w/?token=1'
    ]) assert.ok(pushService.isAllowedEndpoint(url), url)
  })

  test('rechaza direcciones internas, HTTP y dominios disfrazados', () => {
    for (const url of [
      'http://fcm.googleapis.com/fcm/send/abc',         // sin HTTPS
      'https://localhost/push',
      'https://169.254.169.254/latest/meta-data',        // metadatos de la nube
      'https://192.168.0.10/x',                          // red interna
      'https://fcm.googleapis.com.evil.com/x',           // dominio que solo empieza igual
      'https://evilfcm.googleapis.com.ar/x',
      'https://notfcm.googleapis.co/x',
      'https://evilfcm.googleapis.com/x',               // otro subdominio que termina igual
      'https://fcm.googleapis.com:8443/x',               // otro puerto
      'https://user:pass@fcm.googleapis.com/x',
      'no es una url'
    ]) assert.equal(pushService.isAllowedEndpoint(url), false, url)
  })
})

// ── Alta y baja ──────────────────────────────────────────
describe('subscribe', () => {
  test('rechaza un endpoint que no es de un servicio push', async () => {
    const upsert = mock.method(pushModel, 'upsert', async () => {})
    await assert.rejects(
      pushService.subscribe({ subscription: { ...SUB, endpoint: 'https://10.0.0.1/x' }, zone_id: 4 }),
      { statusCode: 400 })
    assert.equal(upsert.mock.callCount(), 0)
  })

  test('guarda el hash del endpoint, el barrio y las preferencias (por defecto, todo activo)', async () => {
    mock.method(pool, 'execute', async () => [[{ id: 4 }]])   // el barrio existe
    const upsert = mock.method(pushModel, 'upsert', async () => {})
    mock.method(pushModel, 'findByHash', async () => ({ zone_id: 4, zone_name: 'Centro' }))

    await pushService.subscribe({ subscription: SUB, zone_id: 4, preferences: { approaching: false } })
    const saved = upsert.mock.calls[0].arguments[0]
    assert.equal(saved.endpoint_hash, pushService.hashEndpoint(FCM))
    assert.match(saved.endpoint_hash, /^[0-9a-f]{64}$/)
    assert.equal(saved.zone_id, 4)
    assert.equal(saved.notify_reminder, true)
    assert.equal(saved.notify_approaching, false)
    assert.equal(saved.notify_alerts, true)
  })

  test('consultar un dispositivo sin suscripción: 404', async () => {
    mock.method(pushModel, 'findByHash', async () => null)
    await assert.rejects(pushService.getSubscription(FCM), { statusCode: 404 })
  })
})

// ── Envío ────────────────────────────────────────────────
describe('sendToSubscriptions', () => {
  test('borra las suscripciones vencidas (404/410) y cuenta los demás fallos', async () => {
    mock.method(webpush, 'sendNotification', async (sub) => {
      if (sub.endpoint.endsWith('/gone')) throw Object.assign(new Error('Gone'), { statusCode: 410 })
      if (sub.endpoint.endsWith('/nf'))   throw Object.assign(new Error('Not found'), { statusCode: 404 })
      if (sub.endpoint.endsWith('/down')) throw Object.assign(new Error('Server'), { statusCode: 500 })
      return { statusCode: 201 }
    })
    const delivered = mock.method(pushModel, 'markDelivered', async () => {})
    const removed   = mock.method(pushModel, 'deleteByIds', async () => {})
    const failures  = mock.method(pushModel, 'registerFailures', async () => {})

    const subs = [
      { id: 1, endpoint: `${FCM}/ok`,   p256dh: 'x', auth: 'y' },
      { id: 2, endpoint: `${FCM}/gone`, p256dh: 'x', auth: 'y' },
      { id: 3, endpoint: `${FCM}/down`, p256dh: 'x', auth: 'y' },
      { id: 4, endpoint: `${FCM}/nf`,   p256dh: 'x', auth: 'y' }
    ]
    const result = await pushService.sendToSubscriptions(subs, { title: 't', body: 'b' })

    assert.deepEqual(result, { delivered: 1, failed: 1, removed: 2 })
    assert.deepEqual(delivered.mock.calls[0].arguments[0], [1])
    assert.deepEqual(removed.mock.calls[0].arguments[0], [2, 4])
    assert.deepEqual(failures.mock.calls[0].arguments, [[3], pushService.MAX_FAILURES])
  })
})

describe('dispatch', () => {
  test('un aviso ya enviado no se repite', async () => {
    mock.method(pushModel, 'claimDispatch', async () => null)
    const recipients = mock.method(pushModel, 'findRecipients', async () => [])
    const result = await pushService.dispatch({ kind: 'reminder', ref_id: 1, zone_id: 4, service_date: '2026-11-23', payload: {} })
    assert.equal(result, null)
    assert.equal(recipients.mock.callCount(), 0)
  })

  test('la primera vez manda a los suscriptos del barrio y registra el resultado', async () => {
    mock.method(pushModel, 'claimDispatch', async () => 77)
    const recipients = mock.method(pushModel, 'findRecipients', async () => [{ id: 1, endpoint: FCM, p256dh: 'x', auth: 'y' }])
    const send = mock.method(webpush, 'sendNotification', async () => ({ statusCode: 201 }))
    mock.method(pushModel, 'markDelivered', async () => {})
    mock.method(pushModel, 'deleteByIds', async () => {})
    mock.method(pushModel, 'registerFailures', async () => {})
    const finish = mock.method(pushModel, 'finishDispatch', async () => {})

    await pushService.dispatch({
      kind: 'approaching', ref_id: 9, zone_id: 4, service_date: '2026-11-23',
      payload: { title: 'El camión se acerca', body: '...' }, ttl: 1800, urgency: 'high'
    })

    assert.deepEqual(recipients.mock.calls[0].arguments, ['approaching', 4])
    const [, body, options] = send.mock.calls[0].arguments
    assert.equal(JSON.parse(body).kind, 'approaching')
    assert.deepEqual(options, { TTL: 1800, urgency: 'high' })
    assert.deepEqual(finish.mock.calls[0].arguments, [77, { recipients: 1, failed: 0 }])
  })
})

// ── Recordatorio "Ya podés sacar los residuos" ───────────
describe('dueReminders', () => {
  // 2026-11-23 es lunes (1)
  const row = (overrides = {}) => ({
    schedule_id: 1, week_days: [1], start_time: '22:00:00', shift: 'night',
    valid_from: '2026-01-01', valid_until: null, waste_type: 'Húmedos', zone_id: 4, zone_name: 'Centro',
    ...overrides
  })
  const at = (h, m, day = 23) => new Date(2026, 10, day, h, m)

  test('sale a partir de la hora que fija el municipio y hasta que empieza el servicio', () => {
    assert.equal(reminders.dueReminders([row()], { now: at(20, 59), leadMin: 60 }).length, 0)
    assert.equal(reminders.dueReminders([row()], { now: at(21, 0),  leadMin: 60 }).length, 1)
    assert.equal(reminders.dueReminders([row()], { now: at(21, 59), leadMin: 60 }).length, 1)
    assert.equal(reminders.dueReminders([row()], { now: at(22, 0),  leadMin: 60 }).length, 0)
  })

  test('respeta el parámetro de anticipación', () => {
    assert.equal(reminders.dueReminders([row()], { now: at(21, 0), leadMin: 30 }).length, 0)
    assert.equal(reminders.dueReminders([row()], { now: at(21, 30), leadMin: 30 }).length, 1)
  })

  test('no recuerda días sin servicio, cronogramas vencidos ni salidas canceladas', () => {
    assert.equal(reminders.dueReminders([row({ week_days: [2] })], { now: at(21, 30), leadMin: 60 }).length, 0)
    assert.equal(reminders.dueReminders([row({ valid_until: '2026-11-20' })], { now: at(21, 30), leadMin: 60 }).length, 0)
    assert.equal(reminders.dueReminders([row({ valid_from: '2026-12-01' })], { now: at(21, 30), leadMin: 60 }).length, 0)
    assert.equal(reminders.dueReminders([row()], {
      now: at(21, 30), leadMin: 60, cancelled: new Set(['1|2026-11-23'])
    }).length, 0)
  })

  test('un servicio pasada la medianoche se recuerda el día anterior', () => {
    // martes 00:30 → recordatorio el lunes 23:30
    const due = reminders.dueReminders([row({ week_days: [2], start_time: '00:30:00' })], { now: at(23, 45), leadMin: 60 })
    assert.equal(due.length, 1)
    assert.equal(due[0].service_date, '2026-11-24')
  })
})

// ── Estimación de llegada ────────────────────────────────
describe('estimateArrival', () => {
  const start = new Date(2026, 10, 23, 6, 0)
  const minutesAfter = (m) => new Date(start.getTime() + m * 60000)

  test('con dos barrios visitados usa el ritmo de hoy', () => {
    // 2 barrios en 30 minutos → 15 min por barrio; faltan 2 → (2 + 0,5) × 15 = 37,5 → 40
    const eta = publicTracking.estimateArrival({
      startedAt: start, visitTimes: [minutesAfter(10), minutesAfter(30)], zonesBefore: 2, historicalMinPerZone: 50
    })
    assert.equal(eta, 40)
  })

  test('sin datos de hoy usa el promedio histórico', () => {
    const eta = publicTracking.estimateArrival({ startedAt: start, visitTimes: [minutesAfter(10)], zonesBefore: 1, historicalMinPerZone: 12 })
    assert.equal(eta, 20)   // 1,5 × 12 = 18 → 20
  })

  test('sin ningún dato no inventa una hora', () => {
    assert.equal(publicTracking.estimateArrival({ startedAt: start, visitTimes: [], zonesBefore: 1, historicalMinPerZone: null }), null)
  })

  test('más de 3 horas no se informa como hora estimada', () => {
    assert.equal(publicTracking.estimateArrival({ startedAt: start, visitTimes: [], zonesBefore: 7, historicalMinPerZone: 40 }), null)
    assert.equal(publicTracking.estimateArrival({ startedAt: start, visitTimes: [], zonesBefore: 3, historicalMinPerZone: 40 }), 140)
  })

  test('nunca menos de 5 minutos', () => {
    assert.equal(publicTracking.estimateArrival({ startedAt: start, visitTimes: [], zonesBefore: 0, historicalMinPerZone: 2 }), 5)
  })

  test('cuenta solo los barrios pendientes anteriores al tuyo', () => {
    const progress = [
      { id: 1, visit_order: 1, visited_at: new Date() },
      { id: 2, visit_order: 2, visited_at: null },
      { id: 3, visit_order: 3, visited_at: null },
      { id: 4, visit_order: 4, visited_at: null }
    ]
    assert.equal(publicTracking.zonesBeforeIn(progress, 4), 2)
    assert.equal(publicTracking.zonesBeforeIn(progress, 2), 0)
    assert.equal(publicTracking.zonesBeforeIn(progress, 99), null)
  })
})

// ── "El camión se acerca" ────────────────────────────────
describe('push-events', () => {
  const context = { id: 300, collection_route_id: 1, execution_date: new Date(2026, 10, 23), status: 'in_progress', started_at: new Date(), route_name: 'Norte', waste_type: 'Residuos domiciliarios' }
  const progress = (visited = []) => [
    { id: 13, name: 'Parque Norte',    visit_order: 1, visited_at: visited.includes(13) ? new Date() : null },
    { id: 12, name: 'Manuel Belgrano', visit_order: 2, visited_at: visited.includes(12) ? new Date() : null },
    { id: 10, name: 'Ramón Carrillo',  visit_order: 3, visited_at: visited.includes(10) ? new Date() : null }
  ]
  const setup = ({ ctx = context, visited = [] } = {}) => {
    pushEvents.positionContextCache.clear()
    mock.method(publicModel, 'findExecutionContext', async () => ctx)
    mock.method(publicModel, 'findRouteProgress', async () => progress(visited))
    mock.method(publicModel, 'historicalMinutesPerZone', async () => 10)
    mock.method(rooms, 'emitToZone', () => {})
    return mock.method(pushService, 'dispatch', async () => ({ delivered: 1 }))
  }

  test('al arrancar el recorrido avisa al primer barrio', async () => {
    const dispatch = setup()
    await pushEvents.onExecutionStarted(300)
    const d = dispatch.mock.calls[0].arguments[0]
    assert.equal(d.kind, 'approaching')
    assert.equal(d.zone_id, 13)
    assert.equal(d.ref_id, 300)
    assert.equal(d.service_date, '2026-11-23')
    assert.match(d.payload.body, /residuos domiciliarios ya está en camino a Parque Norte/)
  })

  test('al pasar por un barrio avisa al siguiente sin visitar', async () => {
    const dispatch = setup({ visited: [13, 12] })
    await pushEvents.onZoneVisited(300, 12)
    assert.equal(dispatch.mock.calls[0].arguments[0].zone_id, 10)
  })

  test('saltea un barrio que ya se visitó fuera de orden', async () => {
    const dispatch = setup({ visited: [13, 10] })
    await pushEvents.onZoneVisited(300, 13)
    assert.equal(dispatch.mock.calls[0].arguments[0].zone_id, 12)

    mock.restoreAll()
    const again = setup({ visited: [12, 10] })
    await pushEvents.onZoneVisited(300, 12)
    assert.equal(again.mock.callCount(), 0, 'el 10 ya estaba visitado: no hay a quién avisar')
  })

  test('después del último barrio no avisa a nadie', async () => {
    const dispatch = setup({ visited: [13, 12, 10] })
    await pushEvents.onZoneVisited(300, 10)
    assert.equal(dispatch.mock.callCount(), 0)
  })

  test('un recorrido que ya terminó no dispara avisos (por ejemplo, datos offline que llegan tarde)', async () => {
    const dispatch = setup({ ctx: { ...context, status: 'completed' } })
    await pushEvents.onZoneVisited(300, 13)
    await pushEvents.onExecutionStarted(300)
    assert.equal(dispatch.mock.callCount(), 0)
  })

  test('un fallo en los avisos no se propaga al registro del recorrido', async () => {
    mock.method(publicModel, 'findExecutionContext', async () => { throw new Error('DB caída') })
    await pushEvents.onZoneVisited(300, 13)   // no tira error
  })

  test('la posición pública no lleva datos del conductor', async () => {
    setup()
    await pushEvents.onGpsPoint(300, { latitude: -32.4, longitude: -63.2, timestamp: new Date() })
    const [zoneId, event, data] = rooms.emitToZone.mock.calls[0].arguments
    assert.equal(zoneId, 13)
    assert.equal(event, 'truck:position')
    assert.deepEqual(Object.keys(data).sort(), ['latitude', 'longitude', 'route_name', 'timestamp', 'waste_type', 'zone_id'])
  })
})

// ── Estado público del barrio ────────────────────────────
describe('getZoneStatus', () => {
  const now = new Date(2026, 10, 23, 7, 0)   // lunes 7:00
  const schedule = (o = {}) => ({ id: 1, collection_route_id: 1, shift: 'morning', week_days: [1], start_time: '06:00:00', end_time: '14:00:00', waste_type: 'Domiciliarios', ...o })
  const execution = (o = {}) => ({
    id: 300, schedule_id: 1, collection_route_id: 1, execution_date: new Date(2026, 10, 23),
    status: 'in_progress', started_at: new Date(2026, 10, 23, 6, 0), visited_at: null,
    last_lat: '-32.41', last_lng: '-63.24', last_at: new Date(2026, 10, 23, 6, 58), ...o
  })
  const setup = ({ schedules = [schedule()], executions = [execution()] } = {}) => {
    mock.method(publicModel, 'findZone', async () => ({ id: 12, name: 'Manuel Belgrano' }))
    mock.method(scheduleModel, 'findValidForZone', async () => schedules)
    mock.method(publicModel, 'findExecutionsForZone', async () => executions)
    mock.method(publicModel, 'findRouteProgress', async () => [
      { id: 13, visit_order: 1, visited_at: new Date(2026, 10, 23, 6, 30) },
      { id: 12, visit_order: 2, visited_at: null }
    ])
    mock.method(publicModel, 'historicalMinutesPerZone', async () => 20)
  }

  test('en camino: posición reciente, barrios antes y llegada estimada', async () => {
    setup()
    const { services } = await publicTracking.getZoneStatus(12, now)
    assert.equal(services[0].status, 'on_the_way')
    assert.equal(services[0].zones_before, 0)
    assert.equal(services[0].eta_minutes, 10)          // 0,5 × 20
    assert.deepEqual(services[0].truck.latitude, -32.41)
  })

  test('no muestra una posición vieja', async () => {
    setup({ executions: [execution({ last_at: new Date(2026, 10, 23, 6, 30) })] })
    const { services } = await publicTracking.getZoneStatus(12, now)
    assert.equal(services[0].truck, null)
  })

  test('ya pasó', async () => {
    setup({ executions: [execution({ status: 'completed', visited_at: new Date(2026, 10, 23, 6, 45) })] })
    const { services } = await publicTracking.getZoneStatus(12, now)
    assert.equal(services[0].status, 'visited')
    assert.equal(services[0].truck, null)
  })

  test('todavía no empezó / ya debería haber empezado', async () => {
    setup({ schedules: [schedule({ start_time: '22:00:00', shift: 'night' })], executions: [] })
    assert.equal((await publicTracking.getZoneStatus(12, now)).services[0].status, 'scheduled')

    mock.restoreAll()
    setup({ executions: [] })
    assert.equal((await publicTracking.getZoneStatus(12, now)).services[0].status, 'not_started_yet')
  })

  test('el turno noche de ayer aparece solo si sigue en curso', async () => {
    const night = schedule({ week_days: [7], shift: 'night', start_time: '22:00:00' })   // domingo
    setup({ schedules: [night], executions: [] })
    assert.equal((await publicTracking.getZoneStatus(12, now)).services.length, 0)

    mock.restoreAll()
    setup({ schedules: [night], executions: [execution({ execution_date: new Date(2026, 10, 22) })] })
    const { services } = await publicTracking.getZoneStatus(12, now)
    assert.equal(services.length, 1)
    assert.equal(services[0].service_date, '2026-11-22')
  })
})

// ── Avisos de servicio del municipio ─────────────────────
describe('broadcastServiceAlert', () => {
  const setup = () => {
    mock.method(pool, 'execute', async () => [{ insertId: 55 }])
    mock.method(auditService, 'record', async () => {})
    return {
      zone:     mock.method(rooms, 'emitToZone', () => {}),
      all:      mock.method(rooms, 'emitToAll', () => {}),
      dispatch: mock.method(pushService, 'dispatch', async () => ({ delivered: 3 }))
    }
  }

  test('un aviso de barrio va solo a ese barrio (antes le llegaba a todos)', async () => {
    const { zone, all, dispatch } = setup()
    const result = await notifService.broadcastServiceAlert({ zone_id: 4, title: 'Corte', body: 'Calle cortada', sentByUserId: 2 })
    assert.equal(zone.mock.calls[0].arguments[0], 4)
    assert.equal(all.mock.callCount(), 0)
    const d = dispatch.mock.calls[0].arguments[0]
    assert.equal(d.kind, 'service_alert')
    assert.equal(d.ref_id, 55)
    assert.equal(d.zone_id, 4)
    assert.equal(d.service_date, ymd(new Date()))
    assert.equal(result.push_delivered, 3)
  })

  test('un aviso general va a todos', async () => {
    const { zone, all, dispatch } = setup()
    await notifService.broadcastServiceAlert({ zone_id: null, title: 'Feriado', body: 'Sin servicio', sentByUserId: 2 })
    assert.equal(all.mock.callCount(), 1)
    assert.equal(zone.mock.callCount(), 0)
    assert.equal(dispatch.mock.calls[0].arguments[0].zone_id, null)
  })
})
