'use strict'

// Tests de la recuperación y el cambio de contraseña

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { pool, load } = require('../helpers/setup')

const authModel    = load('modules/auth/models/auth.model')
const authService  = load('modules/auth/services/auth.service')
const emailService = load('modules/notifications/services/email.service')
const auditService = load('modules/audit/services/audit.service')
const resetService = load('modules/auth/services/password-reset.service')

afterEach(() => mock.restoreAll())

const MARIA = { id: 6, name: 'María', email: 'mfernandez@villamaria.gob.ar', role: 'municipal', company_id: null, is_active: 1, deleted_at: null }

// Registra todas las consultas para poder revisarlas después
const fakeDb = ({ recentRequests = 0 } = {}) => {
  const calls = []
  mock.method(pool, 'execute', async (sql, params) => {
    calls.push({ sql, params })
    if (sql.includes('COUNT(*) AS recent')) return [[{ recent: recentRequests }]]
    return [{ affectedRows: 1 }]
  })
  return calls
}

describe('requestReset: pedir el enlace', () => {
  test('email inexistente: no genera nada ni manda mail', async () => {
    mock.method(authModel, 'findByEmail', async () => null)
    const calls = fakeDb()
    const mail = mock.method(emailService, 'sendEmail', async () => true)

    assert.equal(await resetService.requestReset({ email: 'nadie@x.com' }), false)
    assert.equal(calls.length, 0)
    assert.equal(mail.mock.callCount(), 0)
  })

  test('cuenta desactivada: tampoco', async () => {
    mock.method(authModel, 'findByEmail', async () => ({ ...MARIA, is_active: 0 }))
    const mail = mock.method(emailService, 'sendEmail', async () => true)
    assert.equal(await resetService.requestReset({ email: MARIA.email }), false)
    assert.equal(mail.mock.callCount(), 0)
  })

  test('guarda solo el hash y el mail lleva el token que corresponde a ese hash', async () => {
    mock.method(authModel, 'findByEmail', async () => MARIA)
    const calls = fakeDb()
    const mail = mock.method(emailService, 'sendEmail', async () => true)
    const audit = mock.method(auditService, 'record', async () => {})

    assert.equal(await resetService.requestReset({ email: MARIA.email, ip: '10.0.0.1' }), true)

    const insert = calls.find(c => c.sql.includes('INSERT INTO password_resets'))
    const savedHash = insert.params[1]
    const token = mail.mock.calls[0].arguments[0].text.match(/token=([0-9a-f]{64})/)[1]

    assert.equal(resetService.hashToken(token), savedHash)
    assert.notEqual(token, savedHash)
    assert.ok(!insert.params.includes(token), 'el token en sí no se guarda')
    assert.equal(insert.params[2], resetService.TOKEN_TTL_MIN)
    assert.equal(audit.mock.calls[0].arguments[0].action, 'PASSWORD_RESET_REQUESTED')
  })

  test('invalida los enlaces anteriores antes de crear uno nuevo', async () => {
    mock.method(authModel, 'findByEmail', async () => MARIA)
    const calls = fakeDb()
    mock.method(emailService, 'sendEmail', async () => true)
    mock.method(auditService, 'record', async () => {})

    await resetService.requestReset({ email: MARIA.email })
    const invalidate = calls.findIndex(c => c.sql.includes('SET used_at = NOW()'))
    const insert = calls.findIndex(c => c.sql.includes('INSERT INTO password_resets'))
    assert.ok(invalidate >= 0 && invalidate < insert)
  })

  test('respeta el límite de pedidos por hora', async () => {
    mock.method(authModel, 'findByEmail', async () => MARIA)
    fakeDb({ recentRequests: 3 })
    const mail = mock.method(emailService, 'sendEmail', async () => true)
    assert.equal(await resetService.requestReset({ email: MARIA.email }), false)
    assert.equal(mail.mock.callCount(), 0)
  })

  test('escapa el nombre en el HTML del mail', async () => {
    mock.method(authModel, 'findByEmail', async () => ({ ...MARIA, name: '<script>x</script>' }))
    fakeDb()
    const mail = mock.method(emailService, 'sendEmail', async () => true)
    mock.method(auditService, 'record', async () => {})
    await resetService.requestReset({ email: MARIA.email })
    assert.ok(!mail.mock.calls[0].arguments[0].html.includes('<script>'))
  })
})

describe('resetPassword: usar el enlace', () => {
  // Conexión falsa con transacción
  const fakeConn = (rowFound) => {
    const conn = {
      calls: [],
      beginTransaction: mock.fn(async () => {}),
      commit:   mock.fn(async () => {}),
      rollback: mock.fn(async () => {}),
      release:  mock.fn(() => {}),
      execute:  mock.fn(async (sql, params) => {
        conn.calls.push({ sql, params })
        if (sql.includes('FROM password_resets')) {
          return [rowFound ? [{ id: 1, user_id: 6, name: 'María', email: MARIA.email, role: 'municipal', company_id: null }] : []]
        }
        return [{ affectedRows: 1 }]
      })
    }
    mock.method(pool, 'getConnection', async () => conn)
    return conn
  }

  test('enlace inválido, vencido o usado: 400 y no cambia nada', async () => {
    const conn = fakeConn(false)
    await assert.rejects(
      resetService.resetPassword({ token: 'a'.repeat(64), newPassword: 'Nueva2026!' }),
      (err) => err.statusCode === 400
    )
    assert.equal(conn.rollback.mock.callCount(), 1)
    assert.ok(!conn.calls.some(c => c.sql.includes('UPDATE users')))
  })

  test('busca por el hash del token, nunca por el token', async () => {
    const conn = fakeConn(true)
    mock.method(auditService, 'record', async () => {})
    mock.method(emailService, 'sendEmail', async () => true)
    const token = 'b'.repeat(64)
    await resetService.resetPassword({ token, newPassword: 'Nueva2026!' })
    assert.deepEqual(conn.calls[0].params, [resetService.hashToken(token)])
  })

  test('enlace válido: guarda el hash bcrypt, marca el cambio, consume el enlace y avisa', async () => {
    const conn = fakeConn(true)
    const audit = mock.method(auditService, 'record', async () => {})
    const mail = mock.method(emailService, 'sendEmail', async () => true)

    await resetService.resetPassword({ token: 'c'.repeat(64), newPassword: 'Nueva2026!' })

    const consume = conn.calls.find(c => c.sql.includes('UPDATE password_resets SET used_at'))
    const update = conn.calls.find(c => c.sql.includes('UPDATE users'))
    assert.ok(consume)
    assert.notEqual(update.params[0], 'Nueva2026!')
    assert.ok(await authService.comparePassword('Nueva2026!', update.params[0]))
    assert.ok(update.params[1] instanceof Date)
    assert.equal(conn.commit.mock.callCount(), 1)
    assert.equal(audit.mock.calls[0].arguments[0].action, 'PASSWORD_RESET')
    assert.match(mail.mock.calls[0].arguments[0].subject, /cambió/)
  })
})

describe('changePassword: desde la sesión', () => {
  const withUser = async (password) => {
    const password_hash = await authService.hashPassword(password)
    const calls = []
    mock.method(pool, 'execute', async (sql, params) => {
      calls.push({ sql, params })
      if (sql.startsWith('SELECT')) return [[{ ...MARIA, password_hash }]]
      return [{ affectedRows: 1 }]
    })
    mock.method(emailService, 'sendEmail', async () => true)
    return calls
  }

  test('contraseña actual incorrecta: 401 y queda auditado', async () => {
    const calls = await withUser('Actual2026!')
    const audit = mock.method(auditService, 'record', async () => {})
    await assert.rejects(
      resetService.changePassword({ userId: 6, currentPassword: 'Mala1234!', newPassword: 'Nueva2026!' }),
      (err) => err.statusCode === 401
    )
    assert.ok(!calls.some(c => c.sql.includes('UPDATE users')))
    assert.equal(audit.mock.calls[0].arguments[0].action, 'LOGIN_FAILED')
  })

  test('la nueva igual a la actual: 400', async () => {
    await withUser('Actual2026!')
    mock.method(auditService, 'record', async () => {})
    await assert.rejects(
      resetService.changePassword({ userId: 6, currentPassword: 'Actual2026!', newPassword: 'Actual2026!' }),
      (err) => err.statusCode === 400
    )
  })

  test('cambio válido: actualiza y audita', async () => {
    const calls = await withUser('Actual2026!')
    const audit = mock.method(auditService, 'record', async () => {})
    await resetService.changePassword({ userId: 6, currentPassword: 'Actual2026!', newPassword: 'Nueva2026!' })
    assert.ok(calls.some(c => c.sql.includes('UPDATE users SET password_hash')))
    assert.equal(audit.mock.calls[0].arguments[0].action, 'PASSWORD_CHANGED')
  })
})
