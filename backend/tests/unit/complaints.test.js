'use strict'

// Tests de los reclamos de los vecinos: reglas al crear, cruce con los
// datos del servicio, cambios de estado y avisos

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { pool, load } = require('../helpers/setup')

const complaintModel = load('modules/complaints/models/complaint.model')
const authModel      = load('modules/auth/models/auth.model')
const notifService   = load('modules/notifications/services/notifications.service')
const emailService   = load('modules/notifications/services/email.service')
const auditService   = load('modules/audit/services/audit.service')
const complaints     = load('modules/complaints/services/complaints.service')
const { isoDay, ymd } = load('shared/utils/schedule-format')

afterEach(() => mock.restoreAll())

// ── Ayudas ───────────────────────────────────────────────
const daysFromToday = (n) => {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return ymd(d)
}
const dayOf = (text) => {
  const [y, m, d] = text.split('-').map(Number)
  return isoDay(new Date(y, m - 1, d))
}

const CITIZEN = { id: 20, role: 'citizen' }
const MUNICIPAL = { id: 2, role: 'municipal' }

const schedule = (overrides = {}) => ({
  id: 7, collection_route_id: 3, shift: 'morning', week_days: [1, 3, 5],
  start_time: '06:00:00', end_time: '10:00:00', route_name: 'Centro Norte', waste_type: 'Húmedos',
  ...overrides
})

const stored = (overrides = {}) => ({
  id: 99, user_id: CITIZEN.id, zone_id: 4, zone_name: 'Centro', category: 'no_pickup',
  description: 'No pasó', occurred_on: new Date(), status: 'received', municipal_response: null,
  reviewed_by: null, reviewed_by_name: null, citizen_name: 'Ana', citizen_email: 'ana@example.com',
  similar_count: 1, ...overrides
})

// Prepara un escenario de creación feliz; cada test cambia lo que necesita
const setupCreate = ({ zone_id = 4, todayCount = 0, duplicate = null, schedules = null, similar = 1 } = {}) => {
  mock.method(authModel, 'findById', async () => ({ id: CITIZEN.id, zone_id, is_active: 1 }))
  mock.method(pool, 'execute', async () => [[{ id: 4 }]])  // assertZone: el barrio existe
  mock.method(complaintModel, 'countTodayByUser', async () => todayCount)
  mock.method(complaintModel, 'findOpenDuplicate', async () => duplicate)
  mock.method(complaintModel, 'findSchedulesForZone', async (_z, date) =>
    schedules ?? [schedule({ week_days: [dayOf(date)] })])
  const create = mock.method(complaintModel, 'create', async () => 99)
  mock.method(complaintModel, 'findById', async () => stored({ similar_count: similar }))
  mock.method(complaintModel, 'findMunicipalUserIds', async () => [2, 3])
  mock.method(auditService, 'record', async () => {})
  const send = mock.method(notifService, 'send', async () => {})
  return { create, send }
}

// ── Cronograma del día ───────────────────────────────────
describe('scheduledServices', () => {
  // 2026-11-23 es lunes (1), 2026-11-24 martes (2)
  test('incluye los servicios del día', () => {
    const s = complaints.scheduledServices([schedule({ week_days: [1] })], '2026-11-23')
    assert.equal(s.length, 1)
    assert.equal(s[0].service_date, '2026-11-23')
  })

  test('el turno noche del día anterior cuenta (pasa después de medianoche)', () => {
    const s = complaints.scheduledServices([schedule({ shift: 'night', week_days: [1] })], '2026-11-24')
    assert.equal(s.length, 1)
    assert.equal(s[0].service_date, '2026-11-23')
  })

  test('el turno mañana del día anterior no cuenta', () => {
    const s = complaints.scheduledServices([schedule({ shift: 'morning', week_days: [1] })], '2026-11-24')
    assert.equal(s.length, 0)
  })
})

// ── Crear ────────────────────────────────────────────────
describe('create', () => {
  test('sin barrio en el reclamo usa el de la cuenta y la fecha de hoy', async () => {
    const { create } = setupCreate()
    const result = await complaints.create({ category: 'no_pickup' }, CITIZEN)

    const data = create.mock.calls[0].arguments[0]
    assert.equal(data.zone_id, 4)
    assert.equal(data.occurred_on, daysFromToday(0))
    assert.equal(data.user_id, CITIZEN.id)
    assert.equal(result.category_label, 'No pasó el camión')
  })

  test('sin barrio en el reclamo ni en la cuenta: pide elegirlo', async () => {
    setupCreate({ zone_id: null })
    await assert.rejects(complaints.create({ category: 'waste_left' }, CITIZEN),
      { statusCode: 400, message: /barrio/ })
  })

  test('no acepta fechas futuras ni de hace más de una semana', async () => {
    setupCreate()
    await assert.rejects(complaints.create({ category: 'waste_left', occurred_on: daysFromToday(1) }, CITIZEN),
      { statusCode: 400, message: /posterior/ })
    await assert.rejects(complaints.create({ category: 'waste_left', occurred_on: daysFromToday(-8) }, CITIZEN),
      { statusCode: 400, message: /últimos 7 días/ })
  })

  test('acepta exactamente 7 días atrás', async () => {
    const { create } = setupCreate()
    await complaints.create({ category: 'waste_left', occurred_on: daysFromToday(-7) }, CITIZEN)
    assert.equal(create.mock.callCount(), 1)
  })

  test('"no pasó el camión" un día sin recolección: explica los días del barrio', async () => {
    const date  = daysFromToday(-1)
    const other = ((dayOf(date) + 1) % 7) + 1   // dos días después: turno mañana, no cubre la fecha
    const { create } = setupCreate({ schedules: [schedule({ week_days: [other] })] })
    await assert.rejects(complaints.create({ category: 'no_pickup', occurred_on: date }, CITIZEN),
      { statusCode: 400, message: /no hay recolección programada.*la recolección es/ })
    assert.equal(create.mock.callCount(), 0)
  })

  test('otros tipos no dependen del cronograma', async () => {
    const { create } = setupCreate({ schedules: [] })
    await complaints.create({ category: 'illegal_dump' }, CITIZEN)
    assert.equal(create.mock.callCount(), 1)
  })

  test('reclamo repetido abierto: 409 con el número del existente', async () => {
    const { create } = setupCreate({ duplicate: { id: 55 } })
    await assert.rejects(complaints.create({ category: 'no_pickup' }, CITIZEN),
      (err) => err.statusCode === 409 && err.data.complaint_id === 55)
    assert.equal(create.mock.callCount(), 0)
  })

  test('tope diario por vecino', async () => {
    setupCreate({ todayCount: complaints.MAX_PER_DAY })
    await assert.rejects(complaints.create({ category: 'no_pickup' }, CITIZEN), { statusCode: 429 })
  })

  test('al llegar a 3 reclamos iguales avisa al municipio, una sola vez', async () => {
    let { send } = setupCreate({ similar: complaints.CLUSTER_THRESHOLD })
    await complaints.create({ category: 'no_pickup' }, CITIZEN)
    assert.equal(send.mock.callCount(), 2, 'un aviso por usuario municipal')
    assert.equal(send.mock.calls[0].arguments[0].type, 'complaints_cluster')
    assert.match(send.mock.calls[0].arguments[0].body, /3 vecinos de Centro .* el [a-zé]+ \d{1,2}\/\d{1,2}\./)

    mock.restoreAll()
    ;({ send } = setupCreate({ similar: complaints.CLUSTER_THRESHOLD + 1 }))
    await complaints.create({ category: 'no_pickup' }, CITIZEN)
    assert.equal(send.mock.callCount(), 0, 'el cuarto no vuelve a avisar')
  })

  test('el vecino no recibe datos internos del municipio', async () => {
    setupCreate()
    mock.method(complaintModel, 'findById', async () =>
      stored({ reviewed_by: 2, reviewed_by_name: 'Operador Municipal' }))
    const result = await complaints.create({ category: 'no_pickup' }, CITIZEN)
    for (const key of ['user_id', 'reviewed_by', 'reviewed_by_name', 'citizen_name', 'citizen_email']) {
      assert.ok(!(key in result), `no expone ${key}`)
    }
    assert.match(result.occurred_on, /^\d{4}-\d{2}-\d{2}$/, 'fecha como texto, sin corrimiento')
  })
})

describe('getMineById', () => {
  test('el reclamo de otro vecino responde 404, igual que uno inexistente', async () => {
    mock.method(complaintModel, 'findById', async () => stored({ user_id: 999 }))
    await assert.rejects(complaints.getMineById(99, CITIZEN), { statusCode: 404 })
  })
})

// ── Cruce con los datos del servicio ─────────────────────
describe('buildServiceCheck', () => {
  const date = '2026-11-23'                       // lunes
  const execution = (overrides = {}) => ({
    id: 300, schedule_id: 7, collection_route_id: 3, execution_date: new Date(2026, 10, 23),
    status: 'completed', completion_pct: '100.00', route_name: 'Centro Norte',
    visited_at: new Date(2026, 10, 23, 7, 15), visit_method: 'auto', ...overrides
  })
  const setup = ({ schedules = [schedule({ week_days: [1] })], executions = [] } = {}) => {
    mock.method(complaintModel, 'findSchedulesForZone', async () => schedules)
    mock.method(complaintModel, 'findExecutionsWithVisit', async () => executions)
    mock.method(complaintModel, 'findIncidentsForExecutions', async () => [])
  }

  test('sin servicio ese día', async () => {
    setup({ schedules: [schedule({ week_days: [3] })] })
    const check = await complaints.buildServiceCheck(4, date)
    assert.equal(check.verdict, 'no_service_scheduled')
  })

  test('correspondía, pero no hubo salida', async () => {
    setup()
    assert.equal((await complaints.buildServiceCheck(4, date)).verdict, 'no_execution')
  })

  test('el GPS registró el paso por el barrio', async () => {
    setup({ executions: [execution()] })
    const check = await complaints.buildServiceCheck(4, date)
    assert.equal(check.verdict, 'visited')
    assert.equal(check.executions[0].visit_method, 'auto')
    assert.equal(check.executions[0].execution_date, date)
  })

  test('salió pero no pasó por el barrio', async () => {
    setup({ executions: [execution({ visited_at: null, visit_method: null, completion_pct: '60.00' })] })
    assert.equal((await complaints.buildServiceCheck(4, date)).verdict, 'not_visited')
  })

  test('dos servicios y solo uno pasó: parcial', async () => {
    setup({
      schedules:  [schedule({ week_days: [1] }), schedule({ id: 8, week_days: [1], start_time: '14:00:00' })],
      executions: [execution(), execution({ id: 301, schedule_id: 8, visited_at: null })]
    })
    assert.equal((await complaints.buildServiceCheck(4, date)).verdict, 'partially_visited')
  })

  test('ignora ejecuciones de otro día del mismo cronograma', async () => {
    setup({ executions: [execution({ execution_date: new Date(2026, 10, 16) })] })
    const check = await complaints.buildServiceCheck(4, date)
    assert.equal(check.verdict, 'no_execution')
    assert.equal(check.executions.length, 0)
  })

  test('un servicio que todavía no empezó no cuenta en contra', async () => {
    const tomorrow = daysFromToday(1)
    setup({ schedules: [schedule({ week_days: [dayOf(tomorrow)] })] })
    assert.equal((await complaints.buildServiceCheck(4, tomorrow)).verdict, 'not_due_yet')
  })
})

// ── Cambio de estado ─────────────────────────────────────
describe('updateStatus', () => {
  const setup = ({ status = 'received', user = { id: 20, name: 'Ana', email: 'ana@example.com', is_active: 1, deleted_at: null } } = {}) => {
    let current = stored({ status })
    mock.method(complaintModel, 'findById', async () => current)
    const update = mock.method(complaintModel, 'updateStatus', async (_id, data) => {
      current = stored({ status: data.status, municipal_response: data.municipal_response ?? null })
    })
    mock.method(authModel, 'findById', async () => user)
    const audit = mock.method(auditService, 'record', async () => {})
    const send  = mock.method(notifService, 'send', async () => {})
    const mail  = mock.method(emailService, 'sendEmail', async () => true)
    return { update, audit, send, mail }
  }

  test('un reclamo cerrado no se reabre', async () => {
    const { update } = setup({ status: 'resolved' })
    await assert.rejects(complaints.updateStatus(99, { status: 'reviewing' }, MUNICIPAL),
      { statusCode: 400, message: /No se puede pasar/ })
    assert.equal(update.mock.callCount(), 0)
  })

  test('resolver o desestimar exige una respuesta para el vecino', async () => {
    setup()
    await assert.rejects(complaints.updateStatus(99, { status: 'rejected' }, MUNICIPAL),
      { statusCode: 400, message: /respuesta/ })
  })

  test('pasar a revisión no exige respuesta y avisa al vecino', async () => {
    const { update, send } = setup()
    await complaints.updateStatus(99, { status: 'reviewing' }, MUNICIPAL)
    assert.equal(update.mock.calls[0].arguments[1].reviewed_by, MUNICIPAL.id)
    assert.equal(send.mock.calls[0].arguments[0].userId, CITIZEN.id)
    assert.equal(send.mock.calls[0].arguments[0].type, 'complaint_updated')
  })

  test('resolver: audita, avisa en la app y por email con la respuesta escapada', async () => {
    const { audit, send, mail } = setup()
    await complaints.updateStatus(99, { status: 'resolved', response: 'Se repasó el <b>barrio</b>' }, MUNICIPAL)

    const record = audit.mock.calls[0].arguments[0]
    assert.equal(record.action, 'COMPLAINT_STATUS')
    assert.deepEqual(record.old_values, { status: 'received' })
    assert.equal(send.mock.callCount(), 1)

    const email = mail.mock.calls[0].arguments[0]
    assert.equal(email.to, 'ana@example.com')
    assert.match(email.html, /&lt;b&gt;barrio&lt;\/b&gt;/)
    assert.match(email.text, /reclamos\/99/)
  })

  test('cuenta dada de baja: no se manda email', async () => {
    const { mail } = setup({ user: { id: 20, email: 'eliminada-20@urbanrec.invalid', is_active: 0, deleted_at: new Date() } })
    await complaints.updateStatus(99, { status: 'resolved', response: 'Listo' }, MUNICIPAL)
    assert.equal(mail.mock.callCount(), 0)
  })
})
