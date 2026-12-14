'use strict'

// Tests de la optimización del orden de barrios (bloque B):
//   - qué se le manda al servicio de IA (barrios en orden, salida y descarga)
//   - sin mejora no se crea sugerencia
//   - aprobar aplica el orden en una transacción, avisa route:updated y
//     no aplica si el recorrido cambió desde la sugerencia
//   - salida y descarga se validan al guardarlas en los ajustes

const { describe, test, mock, afterEach, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { pool, load, SRC } = require('../helpers/setup')

// axios falso para el cliente del servicio de IA (se crea al cargar el módulo)
const aiClient = { post: async () => ({ data: {} }) }
const axiosPath = require.resolve('axios', { paths: [SRC] })
require.cache[axiosPath] = {
  id: axiosPath, filename: axiosPath, loaded: true,
  exports: { create: () => aiClient, get: async () => ({ data: [] }) }
}

const aiService       = load('modules/ai/services/ai.service')
const settingsService = load('modules/settings/services/settings.service')
const settingsModel   = load('modules/settings/models/settings.model')
const trackingService = load('modules/tracking/services/tracking.service')
const auditService    = load('modules/audit/services/audit.service')

afterEach(() => mock.restoreAll())

const ROUTE_ZONES = [
  { id: 13, name: 'Parque Norte', center_lat: '-32.39', center_lng: '-63.24', visit_order: 1 },
  { id: 12, name: 'Belgrano',     center_lat: '-32.40', center_lng: '-63.25', visit_order: 2 },
  { id: 30, name: 'San Nicolás',  center_lat: '-32.41', center_lng: '-63.26', visit_order: 3 }
]
const START = { name: 'Base', lat: -32.424, lng: -63.205 }
const END   = { name: 'CGA',  lat: -32.448, lng: -63.182 }

const AI_CHANGED = {
  changed: true, solver: 'ortools',
  current_order: [13, 12, 30], suggested_order: [30, 13, 12],
  estimated_savings_km: 1.4, estimated_savings_min: null,
  summary: 'Cambiando el orden de 3 barrios...'
}

// Respuestas de la base según la consulta
const fakeDb = (overrides = {}) => async (sql, params) => {
  if (sql.includes('FROM collection_routes')) return [overrides.route === undefined ? [{ id: 1, name: 'Ruta 1' }] : overrides.route]
  if (sql.includes('FROM route_zones'))       return [overrides.zones || ROUTE_ZONES]
  if (sql.startsWith('INSERT INTO ai_suggestions')) return [{ insertId: 77 }]
  if (sql.includes('FROM ai_suggestions s'))  return [[overrides.suggestion || { id: 77, status: 'pending' }]]
  return [[]]
}

describe('optimizeRoute', () => {
  beforeEach(() => {
    mock.method(settingsService, 'get', async (key) =>
      key === 'route_start_point' ? START : key === 'route_end_point' ? END : null)
  })

  test('manda los barrios en su orden actual con su centro, la salida y la descarga', async () => {
    mock.method(pool, 'execute', fakeDb())
    const post = mock.method(aiClient, 'post', async () => ({ data: AI_CHANGED }))

    const { suggestion } = await aiService.optimizeRoute(1, 5)

    const [url, body] = post.mock.calls[0].arguments
    assert.equal(url, '/optimize')
    assert.deepEqual(body.zones.map(z => z.id), [13, 12, 30])
    assert.equal(body.zones[0].lat, -32.39)          // número, no texto
    assert.deepEqual(body.start, START)
    assert.deepEqual(body.end, END)
    assert.equal(suggestion.id, 77)
  })

  test('guarda el ahorro que calculó OR-Tools, no uno inventado', async () => {
    const exec = mock.method(pool, 'execute', fakeDb())
    mock.method(aiClient, 'post', async () => ({ data: AI_CHANGED }))
    await aiService.optimizeRoute(1, 5)
    const insert = exec.mock.calls.find(c => c.arguments[0].startsWith('INSERT INTO ai_suggestions'))
    const params = insert.arguments[1]
    assert.equal(params[4], 1.4)       // estimated_savings_km
    assert.equal(params[5], null)      // minutos: no se estiman
  })

  test('sin mejora no crea sugerencia', async () => {
    const exec = mock.method(pool, 'execute', fakeDb())
    mock.method(aiClient, 'post', async () => ({ data: { ...AI_CHANGED, changed: false } }))
    const r = await aiService.optimizeRoute(1, 5)
    assert.equal(r.suggestion, null)
    assert.equal(r.result.changed, false)
    assert.ok(!exec.mock.calls.some(c => c.arguments[0].startsWith('INSERT')))
  })

  test('recorrido inexistente: 404; menos de 2 barrios: 400', async () => {
    mock.method(pool, 'execute', fakeDb({ route: [] }))
    await assert.rejects(aiService.optimizeRoute(99, 5), { statusCode: 404 })

    mock.method(pool, 'execute', fakeDb({ zones: [ROUTE_ZONES[0]] }))
    await assert.rejects(aiService.optimizeRoute(1, 5), { statusCode: 400 })
  })

  test('servicio de IA caído: 503', async () => {
    mock.method(pool, 'execute', fakeDb())
    mock.method(aiClient, 'post', async () => { throw new Error('ECONNREFUSED') })
    await assert.rejects(aiService.optimizeRoute(1, 5), { statusCode: 503 })
  })
})

describe('reviewSuggestion', () => {
  const MUNICIPAL = { id: 5, role: 'municipal' }
  const SUGGESTION = {
    id: 77, type: 'route_optimization', status: 'pending', collection_route_id: 1,
    output_data: JSON.stringify(AI_CHANGED)
  }

  // Conexión de la transacción: registra cada consulta
  const fakeConn = (currentOrder, { updatedRows = 1 } = {}) => {
    const calls = []
    const conn = {
      calls,
      beginTransaction: async () => calls.push('BEGIN'),
      commit:           async () => calls.push('COMMIT'),
      rollback:         async () => calls.push('ROLLBACK'),
      release:          () => calls.push('RELEASE'),
      execute: async (sql, params) => {
        calls.push([sql.trim().split(/\s+/).slice(0, 2).join(' '), params])
        if (sql.includes('FROM route_zones')) return [currentOrder.map(id => ({ id }))]
        if (sql.startsWith('UPDATE ai_suggestions')) return [{ affectedRows: updatedRows }]
        return [{ affectedRows: 1 }]
      }
    }
    return conn
  }

  beforeEach(() => {
    mock.method(auditService, 'record', async () => {})
  })

  test('aprobar aplica el orden sugerido y avisa route:updated', async () => {
    mock.method(pool, 'execute', fakeDb({ suggestion: SUGGESTION }))
    const conn = fakeConn([13, 12, 30])
    mock.method(pool, 'getConnection', async () => conn)
    const notify = mock.method(trackingService, 'notifyRouteChanged', async () => 1)

    await aiService.reviewSuggestion(77, { status: 'approved' }, MUNICIPAL)

    const updates = conn.calls.filter(c => Array.isArray(c) && c[0] === 'UPDATE route_zones').map(c => c[1])
    assert.deepEqual(updates, [[1, 1, 30], [2, 1, 13], [3, 1, 12]])   // visit_order, ruta, barrio
    assert.ok(conn.calls.includes('COMMIT') && !conn.calls.includes('ROLLBACK'))
    assert.equal(notify.mock.calls[0].arguments[0], 1)
    const audit = auditService.record.mock.calls[0].arguments[0]
    assert.deepEqual(audit.old_values.visit_order, [13, 12, 30])
    assert.deepEqual(audit.new_values.visit_order, [30, 13, 12])
  })

  test('si el recorrido cambió desde la sugerencia: 409 y no toca nada', async () => {
    mock.method(pool, 'execute', fakeDb({ suggestion: SUGGESTION }))
    const conn = fakeConn([12, 13, 30])
    mock.method(pool, 'getConnection', async () => conn)
    const notify = mock.method(trackingService, 'notifyRouteChanged', async () => 1)

    await assert.rejects(aiService.reviewSuggestion(77, { status: 'approved' }, MUNICIPAL), { statusCode: 409 })
    assert.ok(!conn.calls.some(c => Array.isArray(c) && c[0] === 'UPDATE route_zones'))
    assert.ok(conn.calls.includes('ROLLBACK') && conn.calls.includes('RELEASE'))
    assert.equal(notify.mock.callCount(), 0)
  })

  test('un barrio agregado o quitado también cuenta como cambio', async () => {
    mock.method(pool, 'execute', fakeDb({ suggestion: SUGGESTION }))
    mock.method(pool, 'getConnection', async () => fakeConn([13, 12, 30, 44]))
    await assert.rejects(aiService.reviewSuggestion(77, { status: 'approved' }, MUNICIPAL), { statusCode: 409 })
  })

  test('sugerencia de la versión anterior (sin orden): 409 con explicación', async () => {
    mock.method(pool, 'execute', fakeDb({
      suggestion: { ...SUGGESTION, output_data: JSON.stringify({ summary: 'heurística vieja' }) }
    }))
    mock.method(pool, 'getConnection', async () => fakeConn([13, 12, 30]))
    await assert.rejects(aiService.reviewSuggestion(77, { status: 'approved' }, MUNICIPAL),
      { statusCode: 409, message: /versión anterior/ })
  })

  test('dos aprobaciones al mismo tiempo: la segunda no aplica nada', async () => {
    mock.method(pool, 'execute', fakeDb({ suggestion: SUGGESTION }))
    const conn = fakeConn([13, 12, 30], { updatedRows: 0 })   // otra revisión ganó
    mock.method(pool, 'getConnection', async () => conn)
    const notify = mock.method(trackingService, 'notifyRouteChanged', async () => 1)
    await assert.rejects(aiService.reviewSuggestion(77, { status: 'approved' }, MUNICIPAL), { statusCode: 400 })
    assert.ok(conn.calls.includes('ROLLBACK'))
    assert.equal(notify.mock.callCount(), 0)
  })

  test('rechazar no cambia el recorrido', async () => {
    mock.method(pool, 'execute', fakeDb({ suggestion: SUGGESTION }))
    const conn = fakeConn([13, 12, 30])
    mock.method(pool, 'getConnection', async () => conn)
    const notify = mock.method(trackingService, 'notifyRouteChanged', async () => 1)
    await aiService.reviewSuggestion(77, { status: 'rejected', review_notes: 'no' }, MUNICIPAL)
    assert.ok(!conn.calls.some(c => Array.isArray(c) && c[0] === 'UPDATE route_zones'))
    assert.equal(notify.mock.callCount(), 0)
  })

  test('aprobar una predicción no toca recorridos', async () => {
    mock.method(pool, 'execute', fakeDb({ suggestion: { ...SUGGESTION, type: 'demand_prediction' } }))
    const conn = fakeConn([])
    mock.method(pool, 'getConnection', async () => conn)
    await aiService.reviewSuggestion(77, { status: 'approved' }, MUNICIPAL)
    assert.ok(!conn.calls.some(c => Array.isArray(c) && c[0].includes('route_zones')))
  })
})

describe('ajustes: salida y descarga', () => {
  const POINT_SETTING = { key: 'route_start_point', type: 'json', value: '{}' }

  test('guarda un punto válido normalizado', async () => {
    mock.method(settingsModel, 'findByKey', async () => POINT_SETTING)
    const update = mock.method(settingsModel, 'update', async () => true)
    await settingsService.set('route_start_point', { name: ' Base ', lat: '-32.42', lng: -63.2 }, 1)
    assert.equal(update.mock.calls[0].arguments[1], '{"name":"Base","lat":-32.42,"lng":-63.2}')
  })

  test('acepta el punto como texto JSON', async () => {
    mock.method(settingsModel, 'findByKey', async () => POINT_SETTING)
    const update = mock.method(settingsModel, 'update', async () => true)
    await settingsService.set('route_start_point', '{"name":"Base","lat":-32.4,"lng":-63.2}', 1)
    assert.equal(update.mock.callCount(), 1)
  })

  test('rechaza JSON roto, coordenadas inválidas o sin nombre (antes se guardaba y rompía la lectura)', async () => {
    mock.method(settingsModel, 'findByKey', async () => POINT_SETTING)
    const update = mock.method(settingsModel, 'update', async () => true)
    for (const bad of ['{roto', { name: 'Base', lat: 95, lng: -63 }, { name: 'Base', lat: 'x', lng: -63 }, { lat: -32, lng: -63 }]) {
      await assert.rejects(settingsService.set('route_start_point', bad, 1), { statusCode: 400 })
    }
    assert.equal(update.mock.callCount(), 0)
  })
})
