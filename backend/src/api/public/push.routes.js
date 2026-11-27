'use strict'

const { Router }   = require('express')
const asyncWrapper = require('../../shared/middlewares/asyncWrapper')
const validate     = require('../../shared/middlewares/validate.middleware')
const controller   = require('../../modules/push/controllers/push.controller')
const { subscribeRules, endpointRules } = require('../../modules/push/validators/push.validator')

const router = Router()

// Avisos push para vecinos SIN cuenta. Se limitan por IP con
// publicLimiter (montado en api/index.js) como el resto de lo público.

// GET /api/v1/public/push/vapid-public-key
router.get('/vapid-public-key', asyncWrapper(controller.getPublicKey))

// POST /api/v1/public/push/subscription
// Body: { subscription: { endpoint, keys: { p256dh, auth } }, zone_id,
//         preferences: { reminder, approaching, alerts } }
// Si el dispositivo ya estaba suscripto, actualiza barrio y preferencias
router.post('/subscription',
  subscribeRules,
  validate,
  asyncWrapper(controller.subscribe)
)

// POST /api/v1/public/push/subscription/status
// Body: { endpoint } → barrio y preferencias de este dispositivo
router.post('/subscription/status',
  endpointRules,
  validate,
  asyncWrapper(controller.getStatus)
)

// DELETE /api/v1/public/push/subscription
// Body: { endpoint }
router.delete('/subscription',
  endpointRules,
  validate,
  asyncWrapper(controller.unsubscribe)
)

module.exports = router
