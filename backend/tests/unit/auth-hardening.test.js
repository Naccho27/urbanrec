'use strict'

// Tests del endurecimiento del login (bloque 5b): límite por cuenta,
// tiempo constante, cierre de sesión que revoca los tokens, 2FA con
// AES-GCM y sin reutilizar códigos, CSV sin fórmulas y filtros de
// exportación.

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const jwt = require('jsonwebtoken')
const { authenticator } = require('otplib')
const { pool, load } = require('../helpers/setup')

const authModel      = load('modules/auth/models/auth.model')
const authService    = load('modules/auth/services/auth.service')
const totpService    = load('modules/auth/services/totp.service')
const cache          = load('shared/services/cache.service')
const settings       = load('modules/settings/services/settings.service')
const auditService   = load('modules/audit/services/audit.service')
const authController = load('modules/auth/controllers/auth.controller')
const { verifyJWT }  = load('modules/auth/middlewares/auth.middleware')
const exportService  = load('shared/services/export.service')
const { refreshTokenRules } = load('modules/auth/validators/auth.validator')
const { validationResult }  = require('express-validator')

afterEach(() => mock.restoreAll())

const fakeRes = () => {
  const res = { statusCode: 200, body: null, cookies: {} }
  res.status = (c) => { res.statusCode = c; return res }
  res.json = (b) => { res.body = b; return res }
  res.cookie = (name, value) => { res.cookies[name] = value; return res }
  res.clearCookie = () => res
  return res
}
const req = (body = {}, extra = {}) => ({ body, ip: '1.2.3.4', headers: { 'user-agent': 'test' }, cookies: {}, ...extra })

const USER = { id: 3, name: 'Carlos', email: 'cgomez@x', role: 'operator_company', company_id: 1, is_active: 1, deleted_at: null, password_hash: 'x', totp_enabled: 0 }

// Lista de revocados en memoria (Redis está apagado en los tests)
const fakeRedis = () => {
  const store = new Map()
  mock.method(cache, 'set', async (k, v) => { store.set(k, v); return true })
  mock.method(cache, 'get', async (k) => (store.has(k) ? store.get(k) : null))
  mock.method(cache, 'del', async () => true)
  return store
}

// ── Límite por cuenta y tiempo constante ─────────────────
describe('login: límite por cuenta', () => {
  test('5 fallos recientes: 429 sin buscar el usuario ni comparar la contraseña', async () => {
    mock.method(authModel, 'countRecentFailures', async () => 5)
    const find = mock.method(authModel, 'findByEmail', async () => USER)
    mock.method(authModel, 'registerLoginAttempt', async () => {})
    const res = fakeRes()
    await authController.login(req({ email: 'cgomez@x', password: 'Prueba2026!' }), res)
    assert.equal(res.statusCode, 429)
    assert.equal(find.mock.callCount(), 0)
    assert.match(res.body.message, /Demasiados intentos fallidos para esta cuenta/)
  })

  test('email inexistente: igual hace la comparación (mismo tiempo que una cuenta real)', async () => {
    mock.method(authModel, 'countRecentFailures', async () => 0)
    mock.method(authModel, 'findByEmail', async () => null)
    mock.method(authModel, 'registerLoginAttempt', async () => {})
    mock.method(auditService, 'record', async () => {})
    const compare = mock.method(authService, 'comparePassword', async () => false)
    const res = fakeRes()
    await authController.login(req({ email: 'nadie@x', password: 'Prueba2026!' }), res)
    assert.equal(res.statusCode, 401)
    assert.deepEqual(compare.mock.calls[0].arguments, ['Prueba2026!', null])
  })

  test('comparePassword sin hash devuelve false pero pasa por bcrypt', async () => {
    const start = Date.now()
    assert.equal(await authService.comparePassword('algo', null), false)
    assert.ok(Date.now() - start > 50, 'tardó lo que tarda bcrypt')
  })

  test('el paso de la contraseña con 2FA ya no se registra como fallido', async () => {
    mock.method(authModel, 'countRecentFailures', async () => 0)
    mock.method(authModel, 'findByEmail', async () => ({ ...USER, totp_enabled: 1 }))
    mock.method(authService, 'comparePassword', async () => true)
    const attempts = mock.method(authModel, 'registerLoginAttempt', async () => {})
    const res = fakeRes()
    await authController.login(req({ email: 'cgomez@x', password: 'Prueba2026!' }), res)
    assert.equal(res.body.data.requiresTOTP, true)
    assert.equal(attempts.mock.callCount(), 0)
  })
})

// ── 2FA ──────────────────────────────────────────────────
describe('2FA: cifrado y códigos', () => {
  const secret = authenticator.generateSecret()

  test('cifra con AES-GCM (v2) y descifra', () => {
    const stored = totpService.encryptSecret(secret)
    assert.match(stored, /^v2:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/)
    assert.equal(totpService.decryptSecret(stored), secret)
  })

  test('un valor alterado en la base no se descifra', () => {
    const stored = totpService.encryptSecret(secret)
    const parts  = stored.split(':')
    parts[3] = (parts[3][0] === 'a' ? 'b' : 'a') + parts[3].slice(1)
    assert.throws(() => totpService.decryptSecret(parts.join(':')))
  })

  test('lee el formato anterior (AES-CBC) y lo pasa a v2', () => {
    const crypto = require('crypto')
    const key = Buffer.from(process.env.TOTP_ENCRYPTION_KEY.padEnd(32).slice(0, 32))
    const iv  = crypto.randomBytes(16)
    const c   = crypto.createCipheriv('aes-256-cbc', key, iv)
    const legacy = `${iv.toString('hex')}:${Buffer.concat([c.update(secret, 'utf8'), c.final()]).toString('hex')}`

    assert.equal(totpService.decryptSecret(legacy), secret)
    const upgraded = totpService.upgradeEncryption(legacy)
    assert.match(upgraded, /^v2:/)
    assert.equal(totpService.decryptSecret(upgraded), secret)
    assert.equal(totpService.upgradeEncryption(upgraded), upgraded, 'un v2 no se vuelve a cifrar')
  })

  test('un código ya usado no se acepta de nuevo', () => {
    const stored = totpService.encryptSecret(secret)
    const code   = authenticator.generate(secret)
    const step   = totpService.checkLoginCode(stored, code, null)
    assert.ok(Number.isInteger(step))
    assert.equal(totpService.checkLoginCode(stored, code, step), null)
  })

  test('verify-login: límite por cuenta también para los códigos', async () => {
    const pending = authService.signPendingToken(3)
    mock.method(pool, 'execute', async () => [[{ ...USER, totp_enabled: 1, totp_secret: totpService.encryptSecret(secret) }]])
    mock.method(authModel, 'countRecentFailures', async () => 5)
    const res = fakeRes()
    await authController.verifyTOTPLogin(req({ pendingToken: pending, token: authenticator.generate(secret) }), res)
    assert.equal(res.statusCode, 429)
  })

  test('verify-login correcto: guarda el período usado y el secret en v2', async () => {
    const crypto = require('crypto')
    const key = Buffer.from(process.env.TOTP_ENCRYPTION_KEY.padEnd(32).slice(0, 32))
    const iv  = crypto.randomBytes(16)
    const c   = crypto.createCipheriv('aes-256-cbc', key, iv)
    const legacy = `${iv.toString('hex')}:${Buffer.concat([c.update(secret, 'utf8'), c.final()]).toString('hex')}`

    const execute = mock.method(pool, 'execute', async (sql) =>
      sql.startsWith('SELECT') ? [[{ ...USER, totp_enabled: 1, totp_secret: legacy, totp_last_step: null }]] : [{}])
    mock.method(authModel, 'countRecentFailures', async () => 0)
    mock.method(authModel, 'registerLoginAttempt', async () => {})
    mock.method(auditService, 'record', async () => {})

    const res = fakeRes()
    await authController.verifyTOTPLogin(req({ pendingToken: authService.signPendingToken(3), token: authenticator.generate(secret) }), res)
    assert.equal(res.statusCode, 200)
    const update = execute.mock.calls.find(call => call.arguments[0].startsWith('UPDATE users SET totp_last_step'))
    assert.ok(update, 'actualiza el período y el cifrado')
    assert.ok(Number.isInteger(update.arguments[1][0]))
    assert.match(update.arguments[1][1], /^v2:/)
  })
})

// ── Cierre de sesión ─────────────────────────────────────
describe('cierre de sesión: los tokens dejan de valer', () => {
  const payload = { id: 3, role: 'operator_company', company_id: 1 }

  const passesVerifyJWT = async (token) => {
    mock.method(authModel, 'findById', async () => USER)
    mock.method(settings, 'get', async () => 30)
    let passed = false
    await verifyJWT({ cookies: { accessToken: token }, headers: {} }, fakeRes(), () => { passed = true })
    return passed
  }

  test('los tokens llevan un id único (jti) y algoritmo HS256 fijo', () => {
    const a = jwt.decode(authService.signToken(payload))
    const b = jwt.decode(authService.signToken(payload))
    assert.ok(a.jti && b.jti && a.jti !== b.jti)
    const otherAlg = jwt.sign(payload, process.env.JWT_SECRET, { algorithm: 'HS512' })
    assert.throws(() => authService.verifyToken(otherAlg))
  })

  test('logout revoca el de acceso y el de renovación', async () => {
    fakeRedis()
    mock.method(auditService, 'record', async () => {})
    const access  = authService.signToken(payload)
    const refresh = authService.signRefreshToken(payload)
    assert.equal(await passesVerifyJWT(access), true)

    await authController.logout(req({}, { user: USER, cookies: { accessToken: access, refreshToken: refresh } }), fakeRes())

    assert.equal(await passesVerifyJWT(access), false)
    mock.method(authModel, 'findById', async () => USER)
    const res = fakeRes()
    await authController.refreshToken(req({}, { cookies: { refreshToken: refresh } }), res)
    assert.equal(res.statusCode, 401)
  })

  test('al renovar, el token de acceso anterior deja de valer', async () => {
    fakeRedis()
    const oldAccess = authService.signToken(payload)
    mock.method(authModel, 'findById', async () => USER)
    const res = fakeRes()
    await authController.refreshToken(req({}, { cookies: { refreshToken: authService.signRefreshToken(payload), accessToken: oldAccess } }), res)
    assert.equal(res.statusCode, 200)
    assert.equal(await passesVerifyJWT(oldAccess), false)
    assert.equal(await passesVerifyJWT(res.cookies.accessToken), true)
  })

  test('/auth/refresh acepta el token desde la cookie (antes lo exigía en el body)', async () => {
    const run = async (r) => {
      for (const rule of refreshTokenRules) await rule.run(r)
      return validationResult(r).isEmpty()
    }
    assert.equal(await run({ body: {}, cookies: { refreshToken: 'x' } }), true)
    assert.equal(await run({ body: {}, cookies: {} }), false)
  })
})

// ── Exportaciones ────────────────────────────────────────
describe('exportaciones', () => {
  test('el CSV neutraliza fórmulas pero no toca los números', () => {
    assert.equal(exportService.safeCell('=HYPERLINK("http://x","y")'), `'=HYPERLINK("http://x","y")`)
    assert.equal(exportService.safeCell('+54 9 353'), `'+54 9 353`)
    assert.equal(exportService.safeCell('@SUM(A1)'), `'@SUM(A1)`)
    assert.equal(exportService.safeCell('-32.3909'), '-32.3909')
    assert.equal(exportService.safeCell('Bolsas rotas'), 'Bolsas rotas')
    assert.equal(exportService.safeCell(-5), -5)
  })

  test('el CSV generado ya trae la celda neutralizada', () => {
    const csv = exportService.toCSV([{ d: '=1+1' }], [{ label: 'D', value: 'd' }])
    assert.match(csv, /"'=1\+1"/)
  })
})
