'use strict'

const { Router }    = require('express')
const asyncWrapper  = require('../../../shared/middlewares/asyncWrapper')
const validate      = require('../../../shared/middlewares/validate.middleware')
const { authLimiter } = require('../../../shared/middlewares/rateLimit.middleware')
const { verifyJWT } = require('../../auth/middlewares/auth.middleware')
const { checkRole } = require('../../users/middlewares/roles.middleware')
const { ROLES }     = require('../../../shared/utils/roles')
const controller    = require('../controllers/citizens.controller')
const { updateProfileRules, deleteAccountRules } = require('../validators/citizens.validator')

const router = Router()

// Todas las rutas son de la propia cuenta del ciudadano logueado.
// (Los datos se leen con GET /auth/me, que sirve para todos los roles.)
router.use(verifyJWT, checkRole(ROLES.CITIZEN))

// PATCH /api/v1/citizens/me  (nombre y barrio)
router.patch('/me',
  updateProfileRules,
  validate,
  asyncWrapper(controller.updateMe)
)

// DELETE /api/v1/citizens/me  (baja de la cuenta, pide la contraseña)
// authLimiter frena intentos de adivinar la contraseña por esta vía
router.delete('/me',
  authLimiter,
  deleteAccountRules,
  validate,
  asyncWrapper(controller.deleteMe)
)

module.exports = router
