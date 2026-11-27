'use strict'

// Tests de los tipos de token y del cierre de sesiones al cambiar la
// contraseña. Incluye el caso del 2FA salteado: antes, el pendingToken
// (que se entrega solo con la contraseña) se podía canjear en
// /auth/refresh por una sesión completa sin pasar el código TOTP.

const { describe, test, mock, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const jwt = require('jsonwebtoken')
const { load } = require('../helpers/setup')

const authModel       = load('modules/auth/models/auth.model')
const authService     = load('modules/auth/services/auth.service')
const settings        = load('modules/settings/services/settings.service')
const authController  = load('modules/auth/controllers/auth.controller')
const { verifyJWT }   = load('modules/auth/middlewares/auth.middleware')

afterEach(() => mock.restoreAll())

const USER = { id: 1, role: 'admin', company_id: null, email: 'admin@x', is_active: 1, deleted_at: null, password_changed_at: null }
const payload = { id: 1, role: 'admin', company_id: null }

const fakeRes = () => {
  const res = { statusCode: 200, body: null, cookies: {} }
  res.status = (c) => { res.statusCode = c; return res }
  res.json = (b) => { res.body = b; return res }
  res.cookie = (name, value) => { res.cookies[name] = value; return res }
  res.clearCookie = () => res
  return res
}

// Ejecuta verifyJWT y dice si dejó pasar el request
const passesVerifyJWT = async (token, user = USER) => {
  mock.method(authModel, 'findById', async () => user)
  mock.method(settings, 'get', async () => 30)
  const res = fakeRes()
  let passed = false
  await verifyJWT({ cookies: { accessToken: token }, headers: {} }, res, () => { passed = true })
  return { passed, res }
}

describe('verifyJWT: solo access tokens', () => {
  test('acepta un access token', async () => {
    assert.equal((await passesVerifyJWT(authService.signToken(payload))).passed, true)
  })

  test('rechaza un refresh token (vive 7 días)', async () => {
    assert.equal((await passesVerifyJWT(authService.signRefreshToken(payload))).passed, false)
  })

  test('rechaza el pendingToken del 2FA', async () => {
    assert.equal((await passesVerifyJWT(authService.signPendingToken(1))).passed, false)
  })

  test('rechaza un token emitido antes de cambiar la contraseña', async () => {
    const iat = Math.floor(Date.now() / 1000) - 3600
    const old = jwt.sign({ ...payload, iat }, process.env.JWT_SECRET, { expiresIn: '8h' })
    const { passed, res } = await passesVerifyJWT(old, { ...USER, password_changed_at: new Date() })
    assert.equal(passed, false)
    assert.match(res.body.message, /contraseña cambió/)
  })

  test('acepta un token emitido después del cambio', async () => {
    const changedAt = new Date(Date.now() - 60 * 1000)
    assert.equal((await passesVerifyJWT(authService.signToken(payload), { ...USER, password_changed_at: changedAt })).passed, true)
  })
})

describe('POST /auth/refresh: solo refresh tokens', () => {
  const refresh = async (token, user = USER) => {
    mock.method(authModel, 'findById', async () => user)
    const res = fakeRes()
    await authController.refreshToken({ cookies: {}, body: { refreshToken: token } }, res)
    return res
  }

  test('NO canjea el pendingToken (corrección del 2FA salteado)', async () => {
    const res = await refresh(authService.signPendingToken(1))
    assert.equal(res.statusCode, 401)
    assert.equal(res.cookies.accessToken, undefined)
  })

  test('no canjea un access token', async () => {
    assert.equal((await refresh(authService.signToken(payload))).statusCode, 401)
  })

  test('canjea un refresh token válido', async () => {
    const res = await refresh(authService.signRefreshToken(payload))
    assert.equal(res.statusCode, 200)
    assert.ok(res.cookies.accessToken)
  })

  test('no canjea un refresh token anterior al cambio de contraseña', async () => {
    const iat = Math.floor(Date.now() / 1000) - 3600
    const old = jwt.sign({ ...payload, purpose: 'refresh', iat }, process.env.JWT_SECRET, { expiresIn: '7d' })
    assert.equal((await refresh(old, { ...USER, password_changed_at: new Date() })).statusCode, 401)
  })
})
