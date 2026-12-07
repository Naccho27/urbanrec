'use strict'

// Tests de la sincronización offline del conductor y de la fecha local

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('../helpers/setup')

const trackingModel   = load('modules/tracking/models/tracking.model')
const routeModel      = load('modules/collection-routes/models/collection-route.model')
const settingsService = load('modules/settings/services/settings.service')
const auditService    = load('modules/audit/services/audit.service')
const sync            = load('modules/tracking/services/sync-queue.service')

afterEach(() => mock.restoreAll())

const CONDUCTOR = 4
const START = new Date('2026-11-23T09:00:00Z')            // 06:00 en Villa María
const at = (min, sec = 0) => new Date(START.getTime() + min * 60000 + sec * 1000)

const ZONES = [
  { id: 13, name: 'Parque Norte', center_lat: '-32.3909011', center_lng: '-63.2471521', visit_order: 1 },
  { id: 12, name: 'Belgrano',     center_lat: '-32.3963967', center_lng: '-63.2541086', visit_order: 2 }
]
const near13 = (min, sec) => ({ latitude: -32.3909, longitude: -63.2471, recorded_at: at(min, sec).toISOString() })

const execution = (o = {}) => ({
  id: 1, conductor_id: CONDUCTOR, company_id: 1, collection_route_id: 1, status: 'in_progress',
  started_at: START, completed_at: null, zones_total: 10, ...o
})

const setup = ({ exec = execution(), visits = [], existingSeconds = new Set() } = {}) => {
  mock.timers.enable({ apis: ['Date'], now: at(240) })    // 4 h después del inicio
  mock.method(trackingModel, 'findExecutionById', async () => exec)
  mock.method(routeModel, 'getZones', async () => ZONES)
  mock.method(trackingModel, 'findZoneVisits', async () => visits)
  mock.method(trackingModel, 'findPointSecondsBetween', async () => existingSeconds)
  mock.method(settingsService, 'get', async (key) => ({
    gps_proximity_radius_meters: 75, gps_zone_confirmation_sec: 120, gps_update_interval_sec: 60
  })[key])
  return {
    saveBatch: mock.method(trackingModel, 'saveGpsPointsBatch', async (p) => p.length),
    saveVisit: mock.method(trackingModel, 'saveZoneVisit', async () => 1),
    update:    mock.method(trackingModel, 'updateExecutionStatus', async () => {}),
    audit:     mock.method(auditService, 'record', async () => {})
  }
}

afterEach(() => mock.timers.reset())

describe('processSyncQueue: quién y cuándo', () => {
  test('otro conductor: 403', async () => {
    setup({ exec: execution({ conductor_id: 99 }) })
    await assert.rejects(sync.processSyncQueue({ execution_id: 1 }, CONDUCTOR), { statusCode: 403 })
  })

  test('una salida no iniciada o cancelada no acepta datos', async () => {
    for (const status of ['pending', 'assigned', 'cancelled']) {
      mock.restoreAll()
      mock.timers.reset()
      setup({ exec: execution({ status, started_at: status === 'cancelled' ? START : null }) })
      await assert.rejects(sync.processSyncQueue({ execution_id: 1 }, CONDUCTOR), { statusCode: 400 }, status)
    }
  })

  test('una salida terminada sí acepta datos (el camión sincroniza en la base)', async () => {
    const { saveBatch } = setup({ exec: execution({ status: 'completed', completed_at: at(200) }) })
    await sync.processSyncQueue({ execution_id: 1, gps_points: [near13(190)] }, CONDUCTOR)
    assert.equal(saveBatch.mock.callCount(), 1)
  })
})

describe('processSyncQueue: puntos GPS', () => {
  test('descarta los inválidos sin tirar el lote y guarda las fechas como Date', async () => {
    const { saveBatch } = setup()
    const result = await sync.processSyncQueue({
      execution_id: 1,
      gps_points: [
        near13(10),
        { latitude: 'abc', longitude: -63.2, recorded_at: at(11).toISOString() },
        { latitude: 95,    longitude: -63.2, recorded_at: at(11).toISOString() },
        { latitude: -32.4, longitude: -63.2, recorded_at: '2031-01-01T00:00:00Z' },   // futuro
        { latitude: -32.4, longitude: -63.2, recorded_at: at(-60).toISOString() },     // antes de salir
        { latitude: -32.4, longitude: -63.2 }                                          // sin hora
      ]
    }, CONDUCTOR)

    assert.equal(result.gps_saved, 1)
    assert.equal(result.gps_rejected, 5)
    const saved = saveBatch.mock.calls[0].arguments[0][0]
    assert.ok(saved.recorded_at instanceof Date)
    assert.equal(saved.conductor_id, CONDUCTOR)
  })

  test('un reenvío del mismo lote no duplica puntos (también con milisegundos)', async () => {
    const already = new Set([Math.floor(at(10, 0).getTime() / 1000)])
    const { saveBatch } = setup({ existingSeconds: already })
    const result = await sync.processSyncQueue({
      execution_id: 1,
      gps_points: [{ ...near13(10), recorded_at: new Date(at(10).getTime() + 700).toISOString() }, near13(11)]
    }, CONDUCTOR)
    assert.equal(result.gps_duplicated, 1)
    assert.equal(saveBatch.mock.calls[0].arguments[0].length, 1)
  })

  test('una velocidad 0 se guarda como 0 y no como vacío', () => {
    const { valid } = sync.sanitizePoints([{ ...near13(5), speed_kmh: 0, heading: 400 }], sync.executionWindow(execution(), at(240)))
    assert.equal(valid[0].speed_kmh, 0)
    assert.equal(valid[0].heading, null, 'fuera de rango → vacío')
  })
})

describe('processSyncQueue: visitas', () => {
  test('el servidor detecta la visita con los puntos, con la hora del punto', async () => {
    const { saveVisit, update } = setup()
    const result = await sync.processSyncQueue({ execution_id: 1, gps_points: [near13(10), near13(11)] }, CONDUCTOR)

    assert.equal(result.zones_auto, 1)
    const v = saveVisit.mock.calls[0].arguments[0]
    assert.equal(v.zone_id, 13)
    assert.equal(v.method, 'auto')
    assert.deepEqual(v.visited_at, at(11))
    assert.equal(update.mock.calls[0].arguments[2].completion_pct, 10)
  })

  test('un solo punto cerca no alcanza (misma regla que en línea)', async () => {
    const { saveVisit } = setup()
    await sync.processSyncQueue({ execution_id: 1, gps_points: [near13(10), near13(30)] }, CONDUCTOR)
    assert.equal(saveVisit.mock.callCount(), 0, 'dos puntos separados por 20 minutos no son una permanencia')
  })

  test('el celular ya no puede declarar visitas "automáticas"', async () => {
    const { saveVisit } = setup()
    await sync.processSyncQueue({
      execution_id: 1,
      zone_visits: [{ zone_id: 12, method: 'auto', visited_at: at(30).toISOString() }]
    }, CONDUCTOR)
    assert.equal(saveVisit.mock.calls[0].arguments[0].method, 'manual')
  })

  test('rechaza barrios ajenos y horas inventadas, y audita las manuales', async () => {
    const { saveVisit, audit } = setup()
    const result = await sync.processSyncQueue({
      execution_id: 1,
      zone_visits: [
        { zone_id: 7,  visited_at: at(30).toISOString() },             // no es del recorrido
        { zone_id: 12, visited_at: '2020-01-01T00:00:00Z' },           // fuera del horario
        { zone_id: 13 },                                               // sin hora
        { zone_id: 12, visited_at: at(30).toISOString(), notes: 'Sin señal' }
      ]
    }, CONDUCTOR)

    assert.equal(result.zones_manual, 1)
    assert.deepEqual(result.zones_rejected.map(r => r.zone_id), [7, 12, 13])
    assert.equal(saveVisit.mock.callCount(), 1)
    assert.match(saveVisit.mock.calls[0].arguments[0].notes, /^\[Sin conexión\] Sin señal/)

    const actions = audit.mock.calls.map(c => c.arguments[0].action)
    assert.deepEqual(actions, ['UPDATE', 'OFFLINE_SYNC'])
  })

  test('no repite un barrio ya visitado', async () => {
    const { saveVisit } = setup({ visits: [{ zone_id: 13 }] })
    await sync.processSyncQueue({
      execution_id: 1,
      gps_points: [near13(10), near13(11)],
      zone_visits: [{ zone_id: 13, visited_at: at(12).toISOString() }]
    }, CONDUCTOR)
    assert.equal(saveVisit.mock.callCount(), 0)
  })
})

// ── Zona horaria ─────────────────────────────────────────
describe('fecha de hoy en hora local', () => {
  test('a las 22:30 del domingo, hoy sigue siendo domingo (antes daba lunes)', async () => {
    const schedulesService = load('modules/schedules/services/schedules.service')
    const controller       = load('modules/schedules/controllers/schedules.controller')
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-07T01:30:00Z') })   // 22:30 del 6/12 en Villa María
    const getForDate = mock.method(schedulesService, 'getForDate', async () => [])
    await controller.getForDate({ query: {}, user: { id: 1 } }, { status() { return this }, json() {} })
    assert.equal(getForDate.mock.calls[0].arguments[0], '2026-12-06')
  })

  test('el desfase de la sesión de MySQL coincide con el de Node', () => {
    load('config/env')   // fija la zona horaria del proceso
    const { sessionOffset } = load('shared/utils/timezone')
    assert.equal(sessionOffset(new Date('2026-12-07T01:30:00Z')), '-03:00')
  })
})
