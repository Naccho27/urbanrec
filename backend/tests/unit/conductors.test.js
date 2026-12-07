'use strict'

// Tests del alta y la administración de conductores por el Operador
// Empresa (cada empresa registra a sus propios conductores)

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { pool, load } = require('../helpers/setup')

const userModel     = load('modules/users/models/user.model')
const companyModel  = load('modules/users/models/company.model')
const authService   = load('modules/auth/services/auth.service')
const passwordReset = load('modules/auth/services/password-reset.service')
const auditService  = load('modules/audit/services/audit.service')
const rooms         = load('socket/rooms')
const conductors    = load('modules/users/services/conductors.service')
const usersService  = load('modules/users/services/users.service')

afterEach(() => mock.restoreAll())

const OPERATOR = { id: 3, role: 'operator_company', company_id: 1 }
const ADMIN    = { id: 1, role: 'admin', company_id: null }
const CONDUCTOR = (o = {}) => ({ id: 5, name: 'María', email: 'm@x', role: 'conductor', company_id: 1, is_active: 1, company_name: 'Cotreco', ...o })

const setupCreate = () => {
  mock.method(companyModel, 'findById', async (id) => ({ id, is_active: 1 }))
  mock.method(userModel, 'findByEmail', async () => null)
  mock.method(authService, 'hashPassword', async () => 'hash-aleatorio')
  const create = mock.method(userModel, 'create', async () => 5)
  mock.method(userModel, 'findById', async () => CONDUCTOR())
  mock.method(auditService, 'record', async () => {})
  mock.method(pool, 'execute', async () => [[{ name: 'Carlos Gómez' }]])
  const invite = mock.method(passwordReset, 'sendInvitation', async () => true)
  return { create, invite }
}

describe('alta de conductores', () => {
  test('el operador da de alta en SU empresa, siempre como conductor, aunque mande otra cosa', async () => {
    const { create, invite } = setupCreate()
    const result = await conductors.create(
      { name: 'María', email: 'm@x', dni: '30123456', role: 'admin', company_id: 2, password: 'Hackeo2026' },
      OPERATOR
    )
    const data = create.mock.calls[0].arguments[0]
    assert.equal(data.role, 'conductor')
    assert.equal(data.company_id, 1)
    assert.equal(data.password_hash, 'hash-aleatorio')
    assert.equal(data.password, undefined)
    assert.equal(result.invitation_sent, true)
    assert.match(invite.mock.calls[0].arguments[0].invitedBy, /Carlos Gómez \(Cotreco\)/)
  })

  test('la contraseña inicial es aleatoria (nadie la conoce)', async () => {
    setupCreate()
    const hash = authService.hashPassword
    await conductors.create({ name: 'María', email: 'm@x' }, OPERATOR)
    assert.match(hash.mock.calls[0].arguments[0], /^[0-9a-f]{64}$/)
  })

  test('el admin tiene que indicar la empresa', async () => {
    setupCreate()
    await assert.rejects(conductors.create({ name: 'María', email: 'm@x' }, ADMIN), { statusCode: 400 })
  })

  test('email repetido: 409', async () => {
    setupCreate()
    mock.method(userModel, 'findByEmail', async () => ({ id: 9 }))
    await assert.rejects(conductors.create({ name: 'María', email: 'm@x' }, OPERATOR), { statusCode: 409 })
  })

  test('si falla el email, la cuenta queda creada y se avisa', async () => {
    setupCreate()
    mock.method(passwordReset, 'sendInvitation', async () => { throw new Error('SMTP caído') })
    const result = await conductors.create({ name: 'María', email: 'm@x' }, OPERATOR)
    assert.equal(result.invitation_sent, false)
  })
})

describe('administración', () => {
  test('un conductor de otra empresa responde 404 (no se revela que existe)', async () => {
    mock.method(userModel, 'findById', async () => CONDUCTOR({ company_id: 2 }))
    const update = mock.method(userModel, 'update', async () => true)
    await assert.rejects(conductors.update(5, { name: 'X' }, OPERATOR), { statusCode: 404 })
    await assert.rejects(conductors.deactivate(5, OPERATOR), { statusCode: 404 })
    assert.equal(update.mock.callCount(), 0)
  })

  test('un usuario que no es conductor tampoco', async () => {
    mock.method(userModel, 'findById', async () => CONDUCTOR({ role: 'municipal', company_id: null }))
    await assert.rejects(conductors.update(5, { name: 'X' }, OPERATOR), { statusCode: 404 })
  })

  test('solo cambia nombre, teléfono, DNI y licencia', async () => {
    mock.method(userModel, 'findById', async () => CONDUCTOR())
    const update = mock.method(userModel, 'update', async () => true)
    mock.method(auditService, 'record', async () => {})
    await conductors.update(5, { license_expiry: '2028-01-31', email: 'otro@x', role: 'admin', company_id: 2, is_active: 0 }, OPERATOR)
    assert.deepEqual(update.mock.calls[0].arguments[1], { license_expiry: '2028-01-31' })
  })

  test('no se puede dar de baja con un recorrido en curso', async () => {
    mock.method(userModel, 'findById', async () => CONDUCTOR())
    mock.method(pool, 'execute', async () => [[{ id: 77 }]])
    const softDelete = mock.method(userModel, 'softDelete', async () => {})
    await assert.rejects(conductors.deactivate(5, OPERATOR), (err) => err.statusCode === 409 && err.data.execution_id === 77)
    assert.equal(softDelete.mock.callCount(), 0)
  })

  test('la baja avisa las salidas a reasignar y corta sus conexiones', async () => {
    mock.method(userModel, 'findById', async () => CONDUCTOR())
    mock.method(pool, 'execute', async (sql) =>
      sql.includes("'in_progress', 'paused'") ? [[]] : [[{ id: 80 }, { id: 81 }]])
    mock.method(userModel, 'softDelete', async () => {})
    mock.method(auditService, 'record', async () => {})
    const disconnect = mock.method(rooms, 'disconnectUser', () => {})
    const result = await conductors.deactivate(5, OPERATOR)
    assert.deepEqual(result.pending_executions, [80, 81])
    assert.deepEqual(disconnect.mock.calls[0].arguments, [5])
  })

  test('reenviar la invitación solo si todavía no activó la cuenta', async () => {
    mock.method(userModel, 'findById', async () => CONDUCTOR())
    mock.method(pool, 'execute', async () => [[{ password_changed_at: new Date() }]])
    await assert.rejects(conductors.resendInvitation(5, OPERATOR), { statusCode: 400 })
  })
})

describe('reactivación', () => {
  test('encuentra al dado de baja (antes respondía 404 siempre)', async () => {
    const find = mock.method(userModel, 'findById', async (id, opts) => (opts?.includeDeleted ? CONDUCTOR({ is_active: 0 }) : null))
    const reactivate = mock.method(userModel, 'reactivate', async () => {})
    mock.method(auditService, 'record', async () => {})
    await conductors.activate(5, OPERATOR)
    assert.equal(reactivate.mock.callCount(), 1)

    await usersService.activate(5, ADMIN)
    assert.equal(reactivate.mock.callCount(), 2)
    // Las dos búsquedas previas a reactivar incluyen a los dados de baja
    assert.ok(find.mock.calls.filter(c => c.arguments[1]?.includeDeleted).length >= 2)
  })
})
