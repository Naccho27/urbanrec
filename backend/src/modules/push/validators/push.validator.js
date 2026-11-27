'use strict'

const { body, query } = require('express-validator')

// Claves del navegador: base64url (letras, números, - y _)
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/

// El endpoint va siempre en el cuerpo, nunca en la URL: así no queda
// en los logs de acceso (morgan, Nginx) ni en el historial
const endpointRule = body('endpoint')
  .isString().withMessage('Falta la suscripción del dispositivo')
  .isLength({ max: 1000 }).withMessage('Suscripción inválida')
  .isURL({ protocols: ['https'], require_protocol: true }).withMessage('Suscripción inválida')

// POST /public/push/subscription — activar o actualizar los avisos
const subscribeRules = [
  body('subscription.endpoint')
    .isString().withMessage('Falta la suscripción del dispositivo')
    .isLength({ max: 1000 }).withMessage('Suscripción inválida')
    .isURL({ protocols: ['https'], require_protocol: true }).withMessage('Suscripción inválida'),

  body('subscription.keys.p256dh')
    .isString().isLength({ min: 20, max: 255 }).matches(BASE64URL)
    .withMessage('Suscripción inválida'),

  body('subscription.keys.auth')
    .isString().isLength({ min: 8, max: 64 }).matches(BASE64URL)
    .withMessage('Suscripción inválida'),

  body('zone_id')
    .notEmpty().withMessage('Elegí tu barrio')
    .isInt({ min: 1 }).withMessage('Barrio inválido')
    .toInt(),

  body('preferences.reminder').optional().isBoolean().withMessage('Preferencia inválida').toBoolean(),
  body('preferences.approaching').optional().isBoolean().withMessage('Preferencia inválida').toBoolean(),
  body('preferences.alerts').optional().isBoolean().withMessage('Preferencia inválida').toBoolean()
]

// POST /public/push/subscription/status y DELETE /public/push/subscription
const endpointRules = [endpointRule]

// GET /public/tracking?zone_id=5
const zoneQueryRules = [
  query('zone_id')
    .notEmpty().withMessage('zone_id es requerido')
    .isInt({ min: 1 }).withMessage('zone_id debe ser un número entero positivo')
    .toInt()
]

// GET /push/stats
const statsRules = [
  query('days').optional().isInt({ min: 1, max: 365 }).withMessage('days: entre 1 y 365').toInt()
]

module.exports = { subscribeRules, endpointRules, zoneQueryRules, statsRules }
