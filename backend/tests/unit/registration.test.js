'use strict'

// Tests del registro de ciudadanos, la confirmación de email y la baja

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { pool, load } = require('../helpers/setup')

const authModel      = load('modules/auth/models/auth.model')
const authService    = load('modules/auth/services/auth.service')
const emailService   = load('modules/notifications/services/email.service')
const auditService   = load('modules/audit/services/audit.service')
const registration   = load('modules/auth/services/registration.service')
const citizens       = load('modules/citizens/services/citizens.service')
const authController = load('modules/auth/controllers/auth.controller')

afterEach(() => mock.restoreAll())

const NEW_CITIZEN = { name: 'Ana López', email: 'ana@example.com', password: 'Vecina2026!', zone_id: 4 }

// Base falsa: registra las consultas y responde según el SQL
const fakeDb = ({ recent = 0, zoneExists = true } = {}) => {
  const calls = []
  mock.method(pool, 'execute', async (sql, params) => {
    calls.push({ sql, params })
    if (sql.includes('COUNT(*) AS recent')) return [[{ recent }]]
    if (sql.includes('FROM zones')) return [zoneExists ? [{ id: 4 }] : []]
    if (sql.startsWith('INSERT INTO users')) return [{ insertId: 50 }]
    return [{ affectedRows: 1 }]
  })
  return calls
}

const quiet = () => {
  mock.method(auditService, 'record', async () => {})
  return mock.method(emailService, 'sendEmail', async () => true)
}

describe('register', () => {
  test('crea un ciudadano sin verificar, con su barrio, y manda el enlace', async () => {
    mock.method(authModel, 'findByEmail', async () => null)
    const calls = fakeDb()
    const mail = quiet()

    const user = await registration.register(NEW_CITIZEN)

    const insert = calls.find(c => c.sql.startsWith('INSERT INTO users'))
    assert.equal(insert.params[3], 'citizen')
    assert.equal(insert.params[4], 4)
    assert.ok(await authService.comparePassword('Vecina2026!', insert.params[2]), 'guarda el hash, no la contraseña')
    assert.ok(!insert.sql.includes('email_verified_at'), 'nace sin verificar')
    assert.equal(user.id, 50)
    assert.match(mail.mock.calls[0].arguments[0].text, /confirmar-email\?token=[0-9a-f]{64}/)
  })

  test('email ya registrado: no crea nada y avisa a esa casilla', async () => {
    mock.method(authModel, 'findByEmail', async () => ({ id: 3, name: 'Carlos', email: 'c@x', role: 'operator_company', is_active: 1, deleted_at: null, email_verified_at: new Date() }))
    const calls = fakeDb()
    const mail = quiet()

    assert.equal(await registration.register({ ...NEW_CITIZEN, email: 'c@x' }), null)
    assert.ok(!calls.some(c => c.sql.startsWith('INSERT INTO users')))
    assert.match(mail.mock.calls[0].arguments[0].subject, /Ya tenés una cuenta/)
  })

  test('ciudadano sin confirmar que se registra de nuevo: se le reenvía el enlace', async () => {
    mock.method(authModel, 'findByEmail', async () => ({ id: 7, name: 'Ana', email: 'ana@example.com', role: 'citizen', is_active: 1, email_verified_at: null }))
    fakeDb()
    const mail = quiet()
    await registration.register(NEW_CITIZEN)
    assert.match(mail.mock.calls[0].arguments[0].subject, /Confirmá tu cuenta/)
  })

  test('barrio inexistente: 400', async () => {
    fakeDb({ zoneExists: false })
    await assert.rejects(registration.assertZone(999), (err) => err.statusCode === 400)
  })

  test('respeta el límite de envíos por hora', async () => {
    mock.method(authModel, 'findByEmail', async () => ({ id: 7, name: 'Ana', email: 'ana@example.com', role: 'citizen', is_active: 1, email_verified_at: null }))
    fakeDb({ recent: 3 })
    const mail = quiet()
    assert.equal(await registration.resendVerification({ email: 'ana@example.com' }), false)
    assert.equal(mail.mock.callCount(), 0)
  })

  test('el reenvío no hace nada para el personal ni para cuentas ya confirmadas', async () => {
    fakeDb()
    const mail = quiet()
    mock.method(authModel, 'findByEmail', async () => ({ id: 3, role: 'operator_company', is_active: 1, email_verified_at: new Date() }))
    assert.equal(await registration.resendVerification({ email: 'c@x' }), false)
    assert.equal(mail.mock.callCount(), 0)
  })
})

describe('verifyEmail', () => {
  const fakeConn = (found) => {
    const conn = {
      calls: [],
      beginTransaction: async () => {}, commit: mock.fn(async () => {}),
      rollback: mock.fn(async () => {}), release: () => {},
      execute: async (sql, params) => {
        conn.calls.push({ sql, params })
        if (sql.includes('FROM email_verifications')) {
          return [found ? [{ id: 1, user_id: 50, name: 'Ana', email: 'ana@example.com', role: 'citizen' }] : []]
        }
        return [{ affectedRows: 1 }]
      }
    }
    mock.method(pool, 'getConnection', async () => conn)
    return conn
  }

  test('enlace inválido o vencido: 400 sin cambios', async () => {
    const conn = fakeConn(false)
    await assert.rejects(registration.verifyEmail({ token: 'a'.repeat(64) }), (err) => err.statusCode === 400)
    assert.equal(conn.rollback.mock.callCount(), 1)
    assert.ok(!conn.calls.some(c => c.sql.includes('email_verified_at = NOW()')))
  })

  test('enlace válido: busca por hash, confirma la cuenta y consume el enlace', async () => {
    const conn = fakeConn(true)
    const audit = mock.method(auditService, 'record', async () => {})
    const token = 'b'.repeat(64)
    await registration.verifyEmail({ token })

    assert.deepEqual(conn.calls[0].params, [authService.hashToken(token)])
    assert.ok(conn.calls.some(c => c.sql.includes('UPDATE email_verifications SET used_at')))
    assert.ok(conn.calls.some(c => c.sql.includes('email_verified_at = NOW()')))
    assert.equal(audit.mock.calls[0].arguments[0].action, 'EMAIL_VERIFIED')
  })
})

describe('login de un ciudadano sin confirmar', () => {
  test('responde 403 con el código EMAIL_NOT_VERIFIED y sin cookies', async () => {
    const password_hash = await authService.hashPassword('Vecina2026!')
    mock.method(authModel, 'findByEmail', async () => ({
      id: 50, name: 'Ana', email: 'ana@example.com', role: 'citizen', company_id: null,
      password_hash, totp_enabled: 0, is_active: 1, deleted_at: null, email_verified_at: null
    }))
    mock.method(authModel, 'registerLoginAttempt', async () => {})
    mock.method(authModel, 'countRecentFailures', async () => 0)
    mock.method(auditService, 'record', async () => {})

    const res = { statusCode: 200, cookies: {} }
    res.status = (c) => { res.statusCode = c; return res }
    res.json = (b) => { res.body = b; return res }
    res.cookie = (n, v) => { res.cookies[n] = v; return res }

    await authController.login({ body: { email: 'ana@example.com', password: 'Vecina2026!' }, ip: '::1', headers: {} }, res)
    assert.equal(res.statusCode, 403)
    assert.equal(res.body.code, 'EMAIL_NOT_VERIFIED')
    assert.deepEqual(res.cookies, {})
  })
})

describe('baja de la cuenta (anonimización)', () => {
  const ANA = { id: 50, role: 'citizen', company_id: null }

  const withPassword = async (password) => {
    const password_hash = await authService.hashPassword(password)
    const calls = []
    mock.method(pool, 'execute', async (sql, params) => {
      calls.push({ sql, params })
      if (sql.startsWith('SELECT')) return [[{ id: 50, password_hash }]]
      return [{ affectedRows: 1 }]
    })
    return calls
  }

  test('contraseña incorrecta: 401 y no borra nada', async () => {
    const calls = await withPassword('Vecina2026!')
    await assert.rejects(citizens.deleteAccount(ANA, { password: 'Mala1234!' }), (err) => err.statusCode === 401)
    assert.ok(!calls.some(c => c.sql.startsWith('UPDATE users')))
  })

  test('borra nombre, email, barrio y contraseña, y cierra las sesiones', async () => {
    const calls = await withPassword('Vecina2026!')
    const audit = mock.method(auditService, 'record', async () => {})
    await citizens.deleteAccount(ANA, { password: 'Vecina2026!' })

    const update = calls.find(c => c.sql.startsWith('UPDATE users'))
    assert.match(update.sql, /name\s+= 'Cuenta eliminada'/)
    assert.match(update.sql, /zone_id\s+= NULL/)
    assert.match(update.sql, /is_active\s+= FALSE/)
    assert.equal(update.params[0], 'eliminada-50@urbanrec.invalid')
    assert.ok(!(await authService.comparePassword('Vecina2026!', update.params[1])), 'la contraseña vieja ya no sirve')
    assert.ok(update.params[2] instanceof Date, 'marca password_changed_at: cierra las sesiones')
    assert.equal(audit.mock.calls[0].arguments[0].action, 'ACCOUNT_DELETED')
    assert.ok(!JSON.stringify(audit.mock.calls[0].arguments[0]).includes('ana@'), 'la auditoría no guarda el email borrado')
  })
})
