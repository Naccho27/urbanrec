'use strict'

// Tests de las optimizaciones del bloque 5c: menos consultas por punto
// GPS, caché del estado público por barrio y cierre de las conexiones en
// tiempo real al cerrar sesión.

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { pool, load } = require('../helpers/setup')

const trackingModel   = load('modules/tracking/models/tracking.model')
const routeModel      = load('modules/collection-routes/models/collection-route.model')
const settingsService = load('modules/settings/services/settings.service')
const socketService   = load('modules/notifications/services/socket.service')
const pushEvents      = load('modules/push/services/push-events.service')
const trackingService = load('modules/tracking/services/tracking.service')
const authController  = load('modules/auth/controllers/auth.controller')
const auditService    = load('modules/audit/services/audit.service')
const cache           = load('shared/services/cache.service')
const rooms           = load('socket/rooms')

afterEach(() => mock.restoreAll())

describe('punto GPS: consultas', () => {
  test('una sola consulta de visitas por punto y los barrios del recorrido en memoria', async () => {
    const execution = { id: 900, conductor_id: 4, company_id: 1, collection_route_id: 77, status: 'in_progress', zones_total: 3 }
    const findExecution = mock.method(trackingModel, 'findExecutionById', async () => execution)
    mock.method(trackingModel, 'saveGpsPoint', async () => 1)
    mock.method(socketService, 'emitGpsUpdate', () => {})
    mock.method(pushEvents, 'onGpsPoint', async () => {})
    mock.method(settingsService, 'get', async () => null)
    const getZones = mock.method(routeModel, 'getZones', async () => [
      { id: 1, center_lat: -32.0, center_lng: -63.0 },
      { id: 2, center_lat: -32.1, center_lng: -63.1 },
      { id: 3, center_lat: -32.2, center_lng: -63.2 }
    ])
    const findVisits    = mock.method(trackingModel, 'findZoneVisits', async () => [])
    const perZoneQuery  = mock.method(trackingModel, 'zoneAlreadyVisited', async () => false)

    const point = { execution_id: 900, latitude: -31.5, longitude: -62.5 }   // lejos de todo
    await trackingService.recordGpsPoint(point, 4)
    await trackingService.recordGpsPoint(point, 4)

    assert.equal(findExecution.mock.callCount(), 2, 'la ejecución se lee una vez por punto (antes dos)')
    assert.equal(findVisits.mock.callCount(), 2, 'una consulta de visitas por punto')
    assert.equal(perZoneQuery.mock.callCount(), 0, 'ya no hay una consulta por barrio')
    assert.equal(getZones.mock.callCount(), 1, 'los barrios del recorrido se piden una vez y quedan en memoria')
  })
})

describe('estado público por barrio', () => {
  test('se sirve desde la caché (15 s) cuando muchos vecinos consultan a la vez', async () => {
    const remember = mock.method(cache, 'remember', async (key, ttl) => ({ key, ttl }))
    const router = load('api/public/tracking.routes')
    const handler = router.stack.find(l => l.route?.path === '/').route.stack.at(-1).handle
    let body
    await handler({ query: { zone_id: 12 } }, { status () { return this }, json (b) { body = b } }, (e) => { throw e })
    assert.deepEqual(remember.mock.calls[0].arguments.slice(0, 2), ['public-tracking:12', 15])
    assert.equal(body.data.key, 'public-tracking:12')
  })
})

describe('conexiones en tiempo real', () => {
  test('cerrar sesión desconecta los sockets del usuario', async () => {
    mock.method(cache, 'del', async () => true)
    mock.method(auditService, 'record', async () => {})
    const disconnect = mock.method(rooms, 'disconnectUser', () => {})
    const res = { status () { return this }, json () {}, clearCookie () {} }
    await authController.logout({ user: { id: 3 }, cookies: {}, headers: {}, ip: '1.1.1.1' }, res)
    assert.deepEqual(disconnect.mock.calls[0].arguments, [3])
  })

  test('cambiar la contraseña también', async () => {
    const passwordReset = load('modules/auth/services/password-reset.service')
    const authService = load('modules/auth/services/auth.service')
    mock.method(authService, 'comparePassword', async (plain) => plain === 'Actual2026')
    mock.method(authService, 'hashPassword', async () => 'nuevo')
    mock.method(pool, 'execute', async (sql) =>
      sql.startsWith('SELECT') ? [[{ id: 3, name: 'X', email: 'x@x', role: 'municipal', company_id: null, password_hash: 'h' }]] : [{}])
    mock.method(auditService, 'record', async () => {})
    const disconnect = mock.method(rooms, 'disconnectUser', () => {})
    await passwordReset.changePassword({ userId: 3, currentPassword: 'Actual2026', newPassword: 'Nueva2026x', ip: '1.1.1.1' })
    assert.deepEqual(disconnect.mock.calls[0].arguments, [3])
  })
})

describe('incidentes durante el recorrido', () => {
  test('reportar un incidente no cierra la salida (antes la pasaba a with_issues)', async () => {
    const incidentModel    = load('modules/incidents/models/incident.model')
    const incidentsService = load('modules/incidents/services/incidents.service')
    const notifService     = load('modules/notifications/services/notifications.service')
    mock.method(trackingModel, 'findExecutionById', async () => ({ id: 1, conductor_id: 4, company_id: 1, status: 'in_progress' }))
    mock.method(incidentModel, 'create', async () => 10)
    mock.method(incidentModel, 'findById', async () => ({ id: 10 }))
    mock.method(socketService, 'emitIncident', () => {})
    mock.method(pool, 'execute', async () => [[]])
    mock.method(notifService, 'notifyIncident', async () => {})
    mock.method(auditService, 'record', async () => {})
    const update = mock.method(trackingModel, 'updateExecutionStatus', async () => {})

    await incidentsService.create({ execution_id: 1, type: 'road_blocked', description: 'Calle cortada' }, { id: 4, role: 'conductor', company_id: 1 })
    assert.equal(update.mock.callCount(), 0)
  })
})
