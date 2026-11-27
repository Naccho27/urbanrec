'use strict'

// Rutas del municipio sobre las notificaciones push.
// Las rutas públicas del vecino están en api/public/push.routes.js

const { Router }    = require('express')
const asyncWrapper  = require('../../../shared/middlewares/asyncWrapper')
const validate      = require('../../../shared/middlewares/validate.middleware')
const { verifyJWT } = require('../../auth/middlewares/auth.middleware')
const { checkRole } = require('../../users/middlewares/roles.middleware')
const { ROLES }     = require('../../../shared/utils/roles')
const controller    = require('../controllers/push.controller')
const { statsRules } = require('../validators/push.validator')

const router = Router()
router.use(verifyJWT, checkRole(ROLES.ADMIN, ROLES.MUNICIPAL))

// GET /api/v1/push/stats?days=30
// Suscripciones por barrio y avisos enviados (sin datos de los vecinos)
router.get('/stats',
  statsRules,
  validate,
  asyncWrapper(controller.getStats)
)

module.exports = router
