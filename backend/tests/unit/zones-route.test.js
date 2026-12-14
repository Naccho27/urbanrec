'use strict'

// Tests del bloque de zonas y recorridos para el frontend:
//   - barrio por contorno (punto dentro de polígono) y trazados livianos
//   - búsqueda por dirección con Nominatim: caché, turnos y errores
//   - zonas públicas sin datos internos y rutas privadas con sesión
//   - recorrido del barrio para el vecino (trazado de hoy y habitual)
//   - modo guía del conductor y aviso route:updated

const { describe, test, mock, afterEach, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { pool, load, stubModule, SRC } = require('../helpers/setup')

// ── Stubs que tienen que estar antes de cargar los módulos ──

// axios falso: cada test define qué responde Nominatim
const axiosStub = { get: async () => ({ data: [] }) }
const axiosPath = require.resolve('axios', { paths: [SRC] })
require.cache[axiosPath] = { id: axiosPath, filename: axiosPath, loaded: true, exports: axiosStub }

// Caché en memoria (el de verdad usa Redis, que en los tests está apagado)
const store = new Map()
const cacheStub = stubModule('shared/services/cache.service', {
  KEYS: Object.freeze({
    ZONES: 'zones', ZONE: 'zone', WASTE_TYPES: 'waste_types',
    SETTINGS: 'settings', SCHEDULES: 'schedules', PUBLIC_ALERTS: 'public_alerts'
  }),
  get: async (k) => (store.has(k) ? store.get(k) : null),
  set: async (k, v) => { store.set(k, v); return true },
  del: async (k) => { store.delete(k); return true },
  remember: async (k, ttl, fn) => {
    if (store.has(k)) return store.get(k)
    const v = await fn()
    if (v !== null && v !== undefined) store.set(k, v)
    return v
  },
  invalidatePattern: async (pattern) => {
    const prefix = pattern.replace(/\*$/, '')
    for (const k of [...store.keys()]) if (k.startsWith(prefix)) store.delete(k)
    return true
  }
})

const geo            = load('shared/utils/geo')
const zoneModel      = load('modules/zones/models/zone.model')
const zonesService   = load('modules/zones/services/zones.service')
const publicModel    = load('modules/tracking/models/public-tracking.model')
const publicTracking = load('modules/tracking/services/public-tracking.service')
const scheduleModel  = load('modules/schedules/models/schedule.model')
const trackingModel  = load('modules/tracking/models/tracking.model')
const trackingService = load('modules/tracking/services/tracking.service')
const routeModel     = load('modules/collection-routes/models/collection-route.model')
const routesService  = load('modules/collection-routes/services/collection-routes.service')
const auditService   = load('modules/audit/services/audit.service')
const rooms          = load('socket/rooms')
const { ymd }        = load('shared/utils/schedule-format')

beforeEach(() => { store.clear(); geo.resetNominatimTurns() })
afterEach(() => mock.restoreAll())

// Un cuadrado de 0,01° (~1 km) con un hueco en el medio
const SQUARE = {
  type: 'Polygon',
  coordinates: [
    [[-63.25, -32.42], [-63.24, -32.42], [-63.24, -32.41], [-63.25, -32.41], [-63.25, -32.42]],
    [[-63.246, -32.416], [-63.244, -32.416], [-63.244, -32.414], [-63.246, -32.414], [-63.246, -32.416]]
  ]
}
const OTHER = {
  type: 'Polygon',
  coordinates: [[[-63.24, -32.42], [-63.23, -32.42], [-63.23, -32.41], [-63.24, -32.41], [-63.24, -32.42]]]
}
const ZONES = [
  { id: 1, name: 'Centro',     geojson: SQUARE, center_lat: -32.415, center_lng: -63.245 },
  { id: 2, name: 'Rivadavia',  geojson: OTHER,  center_lat: -32.415, center_lng: -63.235 }
]

// ── Geometría ────────────────────────────────────────────
describe('pointInGeojson', () => {
  test('adentro, afuera y dentro del hueco', () => {
    assert.equal(geo.pointInGeojson(-32.419, -63.249, SQUARE), true)
    assert.equal(geo.pointInGeojson(-32.415, -63.245, SQUARE), false)   // hueco
    assert.equal(geo.pointInGeojson(-32.40, -63.245, SQUARE), false)    // al norte
  })

  test('MultiPolygon: alcanza con estar en una de sus partes', () => {
    const multi = { type: 'MultiPolygon', coordinates: [SQUARE.coordinates, OTHER.coordinates] }
    assert.equal(geo.pointInGeojson(-32.415, -63.235, multi), true)
    assert.equal(geo.pointInGeojson(-32.415, -63.245, multi), false)
  })

  test('tipos que no son áreas o datos rotos: false, sin error', () => {
    assert.equal(geo.pointInGeojson(-32.41, -63.24, { type: 'Point', coordinates: [-63.24, -32.41] }), false)
    assert.equal(geo.pointInGeojson(-32.41, -63.24, null), false)
  })
})

describe('findZoneForPoint', () => {
  test('elige el barrio por contorno aunque el centro de otro esté más cerca', () => {
    // Punto en el borde este de Centro, más cerca del centro de Rivadavia
    const r = geo.findZoneForPoint(-32.4185, -63.2405, ZONES)
    assert.equal(r.zone.id, 1)
    assert.equal(r.approximate, false)
  })

  test('acepta el GeoJSON guardado como texto', () => {
    const asText = ZONES.map(z => ({ ...z, geojson: JSON.stringify(z.geojson) }))
    assert.equal(geo.findZoneForPoint(-32.415, -63.235, asText).zone.id, 2)
  })

  test('en un hueco devuelve el más cercano como aproximado', () => {
    const r = geo.findZoneForPoint(-32.415, -63.245, ZONES)
    assert.equal(r.zone.id, 1)
    assert.equal(r.approximate, true)
    assert.ok(r.distance_m >= 0)
  })

  test('muy lejos de todos: null (fuera del área de servicio)', () => {
    assert.equal(geo.findZoneForPoint(-32.60, -63.40, ZONES), null)
  })
})

describe('simplifyTrack', () => {
  const line = Array.from({ length: 101 }, (_, i) => ({ lat: -32.41, lng: -63.25 + i * 0.00005 }))  // ~4,7 m entre puntos

  test('espacia los puntos y conserva el primero y el último', () => {
    const out = geo.simplifyTrack(line, 25)
    assert.deepEqual(out[0], line[0])
    assert.deepEqual(out[out.length - 1], line[line.length - 1])
    assert.ok(out.length < 25, `quedaron ${out.length}`)
    for (let i = 1; i < out.length - 1; i++) {
      const d = geo.haversineDistance(out[i - 1].lat, out[i - 1].lng, out[i].lat, out[i].lng)
      assert.ok(d >= 25, `tramo ${i}: ${d} m`)
    }
  })

  test('respeta el máximo de puntos', () => {
    assert.ok(geo.simplifyTrack(line, 1, 10).length <= 11)
  })
})

describe('calculateCentroid', () => {
  test('MultiPolygon: usa el primer polígono (antes daba NaN)', () => {
    const c = geo.calculateCentroid({ type: 'MultiPolygon', coordinates: [OTHER.coordinates] })
    assert.ok(Number.isFinite(c.lat) && Number.isFinite(c.lng))
  })
})

// ── Búsqueda por dirección ───────────────────────────────
describe('geocodeAddress', () => {
  test('guarda el resultado: la misma dirección no vuelve a consultar Nominatim', async () => {
    const get = mock.method(axiosStub, 'get', async () => ({
      data: [{ lat: '-32.415', lon: '-63.235', display_name: 'Calle 1, Villa María' }]
    }))
    const a = await geo.geocodeAddress('Calle 1')
    const b = await geo.geocodeAddress('  CALLE   1 ')
    assert.deepEqual(a, b)
    assert.equal(get.mock.callCount(), 1)
  })

  test('identifica la aplicación con un User-Agent propio y limita al país', async () => {
    process.env.NOMINATIM_EMAIL = 'sistemas@ejemplo.com'
    const get = mock.method(axiosStub, 'get', async () => ({ data: [] }))
    await geo.geocodeAddress('Calle sin nombre 123')
    const { headers, params, timeout } = get.mock.calls[0].arguments[1]
    assert.match(headers['User-Agent'], /^UrbanRec\/1\.0 \(sistemas@ejemplo\.com\)$/)
    assert.equal(params.countrycodes, 'ar')
    assert.ok(timeout > 0)
  })

  test('"no existe" también se recuerda', async () => {
    const get = mock.method(axiosStub, 'get', async () => ({ data: [] }))
    assert.equal(await geo.geocodeAddress('Inexistente 1'), null)
    assert.equal(await geo.geocodeAddress('Inexistente 1'), null)
    assert.equal(get.mock.callCount(), 1)
  })

  test('si Nominatim no responde: 503, no "dirección no encontrada"', async () => {
    mock.method(axiosStub, 'get', async () => { throw new Error('ETIMEDOUT') })
    await assert.rejects(geo.geocodeAddress('Calle caída 1'), { statusCode: 503 })
  })

  test('como máximo una consulta por segundo', async () => {
    const times = []
    mock.method(axiosStub, 'get', async () => { times.push(Date.now()); return { data: [] } })
    await Promise.all([geo.geocodeAddress('Turno A'), geo.geocodeAddress('Turno B')])
    assert.equal(times.length, 2)
    assert.ok(times[1] - times[0] >= 950, `separadas ${times[1] - times[0]} ms`)
  })
})

describe('zonesService.findByAddress', () => {
  test('devuelve el barrio por contorno, sin el polígono', async () => {
    mock.method(axiosStub, 'get', async () => ({
      data: [{ lat: '-32.4185', lon: '-63.2405', display_name: 'Borde de Centro' }]
    }))
    mock.method(zoneModel, 'findAllPublic', async () => ZONES)
    const r = await zonesService.findByAddress('Borde 1')
    assert.deepEqual(r.zone, { id: 1, name: 'Centro' })
    assert.equal(r.approximate, false)
  })

  test('dirección inexistente: 404', async () => {
    mock.method(axiosStub, 'get', async () => ({ data: [] }))
    await assert.rejects(zonesService.findByAddress('Nada 0'), { statusCode: 404 })
  })

  test('fuera del área de servicio: zone null', async () => {
    mock.method(axiosStub, 'get', async () => ({ data: [{ lat: '-33', lon: '-64', display_name: 'Lejos' }] }))
    mock.method(zoneModel, 'findAllPublic', async () => ZONES)
    const r = await zonesService.findByAddress('Lejos 1')
    assert.equal(r.zone, null)
  })
})

// ── Zonas públicas y privadas ────────────────────────────
describe('zonas públicas', () => {
  test('la consulta pública no trae datos internos ni zonas inactivas', async () => {
    let sql = ''
    mock.method(pool, 'execute', async (q) => { sql = q; return [[]] })
    await zoneModel.findAllPublic()
    assert.match(sql, /z\.is_active = TRUE/)
    assert.match(sql, /wt\.is_active = TRUE/)
    for (const field of ['created_by', 'u.name', 'description', 'created_at', 'updated_at']) {
      assert.ok(!sql.includes(field), `no debería seleccionar ${field}`)
    }
  })

  test('el listado público se cachea y se invalida cuando cambia una zona', async () => {
    const find = mock.method(zoneModel, 'findAllPublic', async () => ZONES)
    await zonesService.getAllPublic()
    await zonesService.getAllPublic()
    assert.equal(find.mock.callCount(), 1)
    await cacheStub.invalidatePattern('zones:*')     // lo que hacen create/update/remove
    await zonesService.getAllPublic()
    assert.equal(find.mock.callCount(), 2)
  })

  test('GET /zones y /zones/:id piden sesión; las públicas están en /public/zones', () => {
    const privateRouter = load('modules/zones/routes/zones.routes')
    for (const [p, method] of [['/', 'get'], ['/:id', 'get']]) {
      const layer = privateRouter.stack.find(l => l.route?.path === p && l.route.methods[method])
      assert.ok(layer, `${method} ${p}`)
      assert.ok(layer.route.stack.some(h => h.name === 'verifyJWT'), `${p} sin verifyJWT`)
    }
    assert.ok(!privateRouter.stack.some(l => l.route?.path === '/search'), '/search ya no va en /zones')

    const publicRouter = load('api/public/zones.routes')
    const paths = publicRouter.stack.filter(l => l.route).map(l => l.route.path)
    assert.deepEqual(paths.sort(), ['/', '/search'])
    for (const l of publicRouter.stack.filter(x => x.route)) {
      assert.ok(!l.route.stack.some(h => h.name === 'verifyJWT'))
    }
  })
})

// ── Recorrido del barrio para el vecino ──────────────────
describe('getZoneRoute', () => {
  const NOW   = new Date()
  const TODAY = ymd(NOW)
  const SCHEDULE = {
    id: 7, collection_route_id: 3, shift: 'morning',
    week_days: [1, 2, 3, 4, 5, 6, 7], start_time: '06:00:00', end_time: '12:00:00',
    waste_type: 'Húmedos'
  }
  const PROGRESS = [
    { id: 9, name: 'Las Playas', visit_order: 1, visited_at: new Date() },
    { id: 5, name: 'Rivadavia',  visit_order: 2, visited_at: null }
  ]
  const TRACK = Array.from({ length: 50 }, (_, i) => ({ lat: -32.41 + i * 0.0003, lng: -63.24 }))  // ~33 m

  const setup = (execution) => {
    mock.method(publicModel, 'findZone', async () => ({ id: 5, name: 'Rivadavia' }))
    mock.method(scheduleModel, 'findValidForZone', async () => [SCHEDULE])
    mock.method(publicModel, 'findExecutionsForZone', async () => (execution ? [execution] : []))
    mock.method(publicModel, 'findRouteProgress', async () => PROGRESS)
    mock.method(publicModel, 'findLastCompletedExecution', async () => 99)
    return mock.method(publicModel, 'findTrail', async () => TRACK)
  }

  test('en curso: barrios en orden, trazado de hoy y habitual; solo coordenadas', async () => {
    const trail = setup({ id: 50, schedule_id: 7, execution_date: TODAY, status: 'in_progress' })
    const r = await publicTracking.getZoneRoute(5, NOW)
    const s = r.services[0]

    assert.equal(s.status, 'on_the_way')
    assert.deepEqual(s.route_zones.map(z => [z.id, z.visited, z.is_mine]), [[9, true, false], [5, false, true]])
    assert.ok(Array.isArray(s.today_trail) && s.today_trail.length >= 2)
    assert.ok(Array.isArray(s.usual_trail) && s.usual_trail.length >= 2)
    // Pares [lat, lng] y nada más: sin horas, velocidad ni conductor
    for (const p of [...s.today_trail, ...s.usual_trail]) assert.equal(p.length, 2)
    assert.ok(!JSON.stringify(r).match(/conductor|speed|recorded_at|company/))
    // Hoy de la salida 50, habitual de la última terminada (99)
    assert.deepEqual(trail.mock.calls.map(c => c.arguments[0]).sort(), [50, 99])
  })

  test('terminado: ya no se muestra el trazado de hoy, sí el habitual', async () => {
    setup({ id: 50, schedule_id: 7, execution_date: TODAY, status: 'completed' })
    const s = (await publicTracking.getZoneRoute(5, NOW)).services[0]
    assert.equal(s.status, 'finished')
    assert.equal(s.today_trail, null)
    assert.ok(s.usual_trail)
  })

  test('sin salida hoy: programado, con el orden de barrios', async () => {
    setup(null)
    const s = (await publicTracking.getZoneRoute(5, NOW)).services[0]
    assert.equal(s.status, 'scheduled')
    assert.equal(s.today_trail, null)
    assert.equal(s.route_zones.length, 2)
  })

  test('sin salidas terminadas todavía: usual_trail null', async () => {
    setup(null)
    mock.method(publicModel, 'findLastCompletedExecution', async () => null)
    const s = (await publicTracking.getZoneRoute(5, NOW)).services[0]
    assert.equal(s.usual_trail, null)
  })

  test('barrio inexistente o inactivo: 404', async () => {
    mock.method(publicModel, 'findZone', async () => null)
    await assert.rejects(publicTracking.getZoneRoute(999, NOW), { statusCode: 404 })
  })

  test('la consulta del trazado descarta puntos imprecisos y no trae horas', async () => {
    let sql = ''
    mock.method(pool, 'execute', async (q) => { sql = q; return [[]] })
    await publicModel.findTrail(1)
    assert.match(sql, /accuracy_meters <= \?/)
    assert.match(sql, /SELECT latitude AS lat, longitude AS lng\s+FROM/)
  })
})

// ── Modo guía y route:updated ────────────────────────────
describe('getGuide', () => {
  const EXECUTION = { id: 50, collection_route_id: 3, company_id: 2, conductor_id: 11, status: 'in_progress' }

  test('el conductor de la salida recibe barrios con contorno y la línea guía', async () => {
    mock.method(trackingModel, 'findExecutionById', async () => EXECUTION)
    mock.method(trackingModel, 'findGuideZones', async () => [
      { id: 9, name: 'Las Playas', geojson: JSON.stringify(OTHER), center_lat: '-32.41', center_lng: '-63.23', visit_order: 1, visited_at: null }
    ])
    mock.method(publicModel, 'findLastCompletedExecution', async () => null)
    const g = await trackingService.getGuide(50, { id: 11, role: 'conductor', company_id: 2 })
    assert.equal(g.zones[0].geojson.type, 'Polygon')
    assert.equal(g.zones[0].center_lat, -32.41)
    assert.equal(g.usual_trail, null)
  })

  test('otro conductor: 403', async () => {
    mock.method(trackingModel, 'findExecutionById', async () => EXECUTION)
    await assert.rejects(
      trackingService.getGuide(50, { id: 12, role: 'conductor', company_id: 2 }),
      { statusCode: 403 })
  })

  test('operador de otra empresa: 403', async () => {
    mock.method(trackingModel, 'findExecutionById', async () => EXECUTION)
    await assert.rejects(
      trackingService.getGuide(50, { id: 30, role: 'operator_company', company_id: 9 }),
      { statusCode: 403 })
  })
})

describe('notifyRouteChanged', () => {
  test('avisa al conductor y a la sala de cada salida abierta; borra la caché pública', async () => {
    store.set('public-route:5', { x: 1 })
    store.set('public-tracking:5', { x: 1 })
    store.set('zones:public', ['se queda'])
    mock.method(trackingModel, 'findOpenExecutionsForRoute', async () => [
      { id: 50, conductor_id: 11 },
      { id: 51, conductor_id: null }     // todavía sin conductor asignado
    ])
    const toUser = mock.method(rooms, 'emitToUser', () => {})
    const toExec = mock.method(rooms, 'emitToExecution', () => {})

    const count = await trackingService.notifyRouteChanged(3)

    assert.equal(count, 2)
    assert.equal(toUser.mock.callCount(), 1)
    assert.deepEqual(toUser.mock.calls[0].arguments, [11, 'route:updated', { collection_route_id: 3, execution_id: 50 }])
    assert.equal(toExec.mock.callCount(), 2)
    assert.ok(!store.has('public-route:5') && !store.has('public-tracking:5'))
    assert.ok(store.has('zones:public'))
  })

  test('si Socket.IO no está disponible no rompe el cambio', async () => {
    mock.method(trackingModel, 'findOpenExecutionsForRoute', async () => [{ id: 50, conductor_id: 11 }])
    mock.method(rooms, 'emitToUser', () => { throw new Error('Socket.IO no inicializado') })
    await assert.doesNotReject(trackingService.notifyRouteChanged(3))
  })
})

describe('collection-routes.update', () => {
  const ADMIN = { id: 1, role: 'municipal' }

  beforeEach(() => {
    mock.method(routeModel, 'findById', async () => ({ id: 3, company_id: 2 }))
    mock.method(routeModel, 'update', async () => {})
    mock.method(routeModel, 'setZones', async () => {})
    mock.method(auditService, 'record', async () => {})
  })

  test('cambiar los barrios avisa route:updated', async () => {
    const notify = mock.method(trackingService, 'notifyRouteChanged', async () => 1)
    await routesService.update(3, { zone_ids: [5, 9] }, ADMIN)
    assert.equal(notify.mock.callCount(), 1)
    assert.equal(notify.mock.calls[0].arguments[0], 3)
  })

  test('cambiar solo el nombre no avisa', async () => {
    const notify = mock.method(trackingService, 'notifyRouteChanged', async () => 1)
    await routesService.update(3, { name: 'Ruta norte' }, ADMIN)
    assert.equal(notify.mock.callCount(), 0)
  })
})

