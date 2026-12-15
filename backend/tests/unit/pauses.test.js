'use strict'

// Tests de las pausas con motivo (execution_pauses, migración 025):
//   - pausar pide motivo, abre una sola pausa y deja la salida en pausa
//   - reanudar cierra la pausa (antes una salida pausada no se reanudaba)
//   - el detalle se suma después y terminar en pausa cierra la pausa
//   - la alerta de GPS cuenta el silencio desde que reanudó

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { validationResult } = require('express-validator')
const { pool, load } = require('../helpers/setup')

const trackingService = load('modules/tracking/services/tracking.service')
const trackingModel   = load('modules/tracking/models/tracking.model')
const socketService   = load('modules/notifications/services/socket.service')
const notifService    = load('modules/notifications/services/notifications.service')
const validators      = load('modules/tracking/validators/tracking.validator')

afterEach(() => mock.restoreAll())

const EXECUTION = { id: 50, conductor_id: 11, company_id: 2, status: 'in_progress', route_name: 'Ruta 1' }

// Conexión de la transacción: registra las consultas y responde el estado
// bloqueado de la salida y la pausa abierta
const fakeConn = ({ status = 'in_progress', openPause = null } = {}) => {
  const calls = []
  return {
    calls,
    beginTransaction: async () => calls.push('BEGIN'),
    commit:           async () => calls.push('COMMIT'),
    rollback:         async () => calls.push('ROLLBACK'),
    release:          () => calls.push('RELEASE'),
    execute: async (sql, params) => {
      calls.push([sql.replace(/\s+/g, ' ').trim(), params])
      if (sql.includes('FROM route_executions') && sql.includes('FOR UPDATE')) return [[{ id: 50, status }]]
      if (sql.includes('FROM execution_pauses')) return [openPause ? [openPause] : []]
      if (sql.startsWith('INSERT INTO execution_pauses')) return [{ insertId: 9 }]
      return [{ affectedRows: 1 }]
    }
  }
}

const sqlOf = (conn, start) => conn.calls.filter(c => Array.isArray(c) && c[0].startsWith(start))

const setup = (execution, conn) => {
  mock.method(trackingModel, 'findExecutionById', async () => execution)
  mock.method(pool, 'getConnection', async () => conn)
  return mock.method(socketService, 'emitExecutionStatus', () => {})
}

describe('pausar', () => {
  test('con motivo: abre la pausa y deja la salida en pausa, en una transacción', async () => {
    const conn = fakeConn()
    const emit = setup(EXECUTION, conn)

    await trackingService.pauseExecution(50, 11, { reason: 'unloading', note: 'cola' })

    const [insert] = sqlOf(conn, 'INSERT INTO execution_pauses')
    assert.deepEqual(insert[1].slice(0, 4), [50, 11, 'unloading', 'cola'])
    const [upd] = sqlOf(conn, 'UPDATE route_executions')
    assert.equal(upd[1][0], 'paused')
    assert.ok(conn.calls.includes('COMMIT'))
    assert.equal(emit.mock.calls[0].arguments[2], 'paused')
  })

  test('ya en pausa (dos toques o un reintento): 400 y no abre otra', async () => {
    const conn = fakeConn({ status: 'paused' })
    setup(EXECUTION, conn)
    await assert.rejects(trackingService.pauseExecution(50, 11, { reason: 'fuel' }), { statusCode: 400 })
    assert.equal(sqlOf(conn, 'INSERT INTO execution_pauses').length, 0)
    assert.ok(conn.calls.includes('ROLLBACK') && conn.calls.includes('RELEASE'))
  })

  test('otro conductor: 403 sin tocar nada', async () => {
    const conn = fakeConn()
    setup(EXECUTION, conn)
    await assert.rejects(trackingService.pauseExecution(50, 12, { reason: 'rest' }), { statusCode: 403 })
    assert.equal(conn.calls.length, 0)
  })
})

describe('reanudar', () => {
  test('cierra la pausa abierta y vuelve a "en curso"', async () => {
    const conn = fakeConn({ status: 'paused', openPause: { id: 9, reason: 'fuel' } })
    const emit = setup({ ...EXECUTION, status: 'paused' }, conn)

    await trackingService.resumeExecution(50, 11)

    const [close] = sqlOf(conn, 'UPDATE execution_pauses SET resumed_at')
    assert.equal(close[1][1], 9)
    const [upd] = sqlOf(conn, 'UPDATE route_executions')
    assert.equal(upd[1][0], 'in_progress')
    assert.equal(emit.mock.calls[0].arguments[2], 'in_progress')
  })

  test('si no está en pausa: 400', async () => {
    setup(EXECUTION, fakeConn({ status: 'in_progress' }))
    await assert.rejects(trackingService.resumeExecution(50, 11), { statusCode: 400 })
  })
})

describe('detalle y motivo de la pausa en curso', () => {
  test('suma el detalle; uno vacío se guarda como NULL', async () => {
    const conn = fakeConn({ status: 'paused', openPause: { id: 9, reason: 'fuel', note: null } })
    setup({ ...EXECUTION, status: 'paused' }, conn)

    const p = await trackingService.updateCurrentPause(50, 11, { note: 'cola en el CGA' })
    assert.equal(p.note, 'cola en el CGA')

    await trackingService.updateCurrentPause(50, 11, { note: '' })
    const updates = sqlOf(conn, 'UPDATE execution_pauses SET note')
    assert.deepEqual(updates.map(u => u[1][0]), ['cola en el CGA', null])
  })

  test('sin pausa abierta: 400', async () => {
    setup(EXECUTION, fakeConn())
    await assert.rejects(trackingService.updateCurrentPause(50, 11, { reason: 'rest' }), { statusCode: 400 })
  })
})

describe('terminar estando en pausa', () => {
  test('la pausa cierra a la misma hora que la salida', async () => {
    const execution = { ...EXECUTION, status: 'paused' }
    mock.method(trackingModel, 'findExecutionById', async () => execution)
    mock.method(trackingModel, 'findOpenPause', async () => ({ id: 9 }))
    const close = mock.method(trackingModel, 'closePause', async () => {})
    const update = mock.method(trackingModel, 'updateExecutionStatus', async () => {})
    mock.method(pool, 'execute', async () => [[{ total: 0 }]])
    mock.method(socketService, 'emitExecutionStatus', () => {})
    mock.method(notifService, 'notifyRouteCompleted', async () => {})

    await trackingService.completeExecution(50, 11)

    assert.equal(close.mock.calls[0].arguments[1], 9)
    assert.equal(close.mock.calls[0].arguments[2], update.mock.calls[0].arguments[2].completed_at)
  })
})

describe('validaciones', () => {
  const run = async (rules, body) => {
    const req = { body, params: { id: '50' } }
    for (const rule of rules) await rule.run(req)
    return validationResult(req).array().map(e => e.msg)
  }

  test('pausar sin motivo o con uno inventado: error', async () => {
    assert.ok((await run(validators.pauseRules, {})).length)
    assert.ok((await run(validators.pauseRules, { reason: 'siesta' })).length)
    assert.deepEqual(await run(validators.pauseRules, { reason: 'unloading' }), [])
  })

  test('el detalle tiene tope de 500 caracteres', async () => {
    assert.ok((await run(validators.pauseRules, { reason: 'other', note: 'x'.repeat(501) })).length)
  })

  test('actualizar la pausa pide motivo o detalle', async () => {
    assert.ok((await run(validators.updatePauseRules, {})).length)
    assert.deepEqual(await run(validators.updatePauseRules, { note: 'cola' }), [])
  })
})

describe('alerta de GPS sin señal', () => {
  test('cuenta el silencio desde que reanudó, no desde el último punto antes de la pausa', async () => {
    const alerts = load('modules/notifications/services/alerts.service')
    const settings = load('modules/settings/services/settings.service')
    mock.method(settings, 'get', async () => 10)
    let sql = ''
    mock.method(pool, 'execute', async (q) => { sql = q; return [[]] })
    await alerts.checkGpsInactivity()
    assert.match(sql, /MAX\(p\.resumed_at\) FROM execution_pauses/)
  })
})

// ── Posición durante la pausa (migración 026) ────────────
describe('GPS durante la pausa', () => {
  const pushEvents   = load('modules/push/services/push-events.service')
  const publicModel  = load('modules/tracking/models/public-tracking.model')
  const sync         = load('modules/tracking/services/sync-queue.service')
  const routeModel   = load('modules/collection-routes/models/collection-route.model')
  const settings     = load('modules/settings/services/settings.service')
  const POINT = { execution_id: 50, latitude: -32.448, longitude: -63.182, speed_kmh: 0 }

  test('en pausa se guarda marcado con la pausa, lo ve el municipio y no cuenta para barrios ni para el vecino', async () => {
    mock.method(trackingModel, 'findExecutionById', async () => ({ ...EXECUTION, status: 'paused' }))
    mock.method(trackingModel, 'findOpenPause', async () => ({ id: 9 }))
    const save   = mock.method(trackingModel, 'saveGpsPoint', async () => 1)
    const emit   = mock.method(socketService, 'emitGpsUpdate', () => {})
    const pub    = mock.method(pushEvents, 'onGpsPoint', async () => {})
    const zones  = mock.method(load('modules/collection-routes/models/collection-route.model'), 'getZones', async () => [])

    const r = await trackingService.recordGpsPoint(POINT, 11)

    assert.deepEqual(r, { saved: true, paused: true })
    assert.equal(save.mock.calls[0].arguments[0].pause_id, 9)
    assert.equal(save.mock.calls[0].arguments[0].speed_kmh, 0)
    assert.equal(emit.mock.calls[0].arguments[2].paused, true)
    assert.equal(pub.mock.callCount(), 0)        // nada al mapa público
    assert.equal(zones.mock.callCount(), 0)      // no evalúa barrios
  })

  test('en curso, igual que antes y sin pausa', async () => {
    mock.method(trackingModel, 'findExecutionById', async () => EXECUTION)
    const save = mock.method(trackingModel, 'saveGpsPoint', async () => 1)
    mock.method(socketService, 'emitGpsUpdate', () => {})
    const pub = mock.method(pushEvents, 'onGpsPoint', async () => {})
    mock.method(routeModel, 'getZones', async () => [])
    mock.method(settings, 'get', async () => null)
    await trackingService.recordGpsPoint(POINT, 11)
    assert.equal(save.mock.calls[0].arguments[0].pause_id, null)
    assert.equal(pub.mock.callCount(), 1)
  })

  test('terminada: sigue rechazando puntos', async () => {
    mock.method(trackingModel, 'findExecutionById', async () => ({ ...EXECUTION, status: 'completed' }))
    await assert.rejects(trackingService.recordGpsPoint(POINT, 11), { statusCode: 400 })
  })

  test('sin señal: los puntos de dentro de una pausa se marcan y no detectan barrios', async () => {
    const START = new Date(Date.now() - 2 * 3600e3)
    const at = (min) => new Date(START.getTime() + min * 60000)
    const near = (min) => ({ latitude: -32.3909, longitude: -63.2471, recorded_at: at(min).toISOString() })
    mock.method(trackingModel, 'findExecutionById', async () => ({ ...EXECUTION, collection_route_id: 1, started_at: START, completed_at: null }))
    mock.method(routeModel, 'getZones', async () => [{ id: 13, name: 'Parque Norte', center_lat: '-32.3909011', center_lng: '-63.2471521', visit_order: 1 }])
    mock.method(trackingModel, 'findZoneVisits', async () => [])
    mock.method(trackingModel, 'findPointSecondsBetween', async () => new Set())
    mock.method(trackingModel, 'findPauses', async () => [{ id: 9, paused_at: at(5), resumed_at: at(20) }])
    mock.method(settings, 'get', async (k) => ({ gps_proximity_radius_meters: 75, gps_zone_confirmation_sec: 120, gps_update_interval_sec: 60 })[k])
    const batch = mock.method(trackingModel, 'saveGpsPointsBatch', async (p) => p.length)
    const visit = mock.method(trackingModel, 'saveZoneVisit', async () => 1)
    mock.method(trackingModel, 'updateExecutionStatus', async () => {})

    // Dos puntos seguidos en el barrio, pero los dos durante la pausa
    const r = await sync.processSyncQueue({ execution_id: 50, gps_points: [near(10), near(11), near(30)] }, 11)

    const saved = batch.mock.calls[0].arguments[0]
    assert.deepEqual(saved.map(p => p.pause_id), [9, 9, null])
    assert.equal(r.zones_auto, 0)
    assert.equal(visit.mock.callCount(), 0)
  })

  test('el vecino no ve puntos de pausa: ni en el trazado ni en la última posición', async () => {
    const sqls = []
    mock.method(pool, 'execute', async (q) => { sqls.push(q); return [[]] })
    await publicModel.findTrail(1)
    await publicModel.findExecutionsForZone([1], ['2026-12-15'], 5)
    for (const q of sqls) assert.match(q, /pause_id IS NULL/)
  })
})
