'use strict'

// Conductores de cada empresa. Los administra el Operador Empresa (solo
// los de su empresa) y también el administrador municipal.
// Los demás roles no tienen acceso.

const { Router }    = require('express')
const asyncWrapper  = require('../../../shared/middlewares/asyncWrapper')
const validate      = require('../../../shared/middlewares/validate.middleware')
const { verifyJWT } = require('../../auth/middlewares/auth.middleware')
const { checkRole } = require('../middlewares/roles.middleware')
const { ROLES }     = require('../../../shared/utils/roles')
const controller    = require('../controllers/conductors.controller')
const {
  createConductorRules,
  updateConductorRules,
  idParamRules,
  listRules
} = require('../validators/conductors.validator')

const router = Router()
router.use(verifyJWT, checkRole(ROLES.ADMIN, ROLES.OPERATOR_COMPANY))

// GET /api/v1/conductors?include_inactive=true
router.get('/', listRules, validate, asyncWrapper(controller.list))

// POST /api/v1/conductors — alta con invitación por email
router.post('/', createConductorRules, validate, asyncWrapper(controller.create))

// POST /api/v1/conductors/:id/invitation — reenviar el enlace
router.post('/:id/invitation', idParamRules, validate, asyncWrapper(controller.resendInvitation))

// PATCH /api/v1/conductors/:id — nombre, teléfono, DNI y licencia
router.patch('/:id', updateConductorRules, validate, asyncWrapper(controller.update))

// PATCH /api/v1/conductors/:id/deactivate
router.patch('/:id/deactivate', idParamRules, validate, asyncWrapper(controller.deactivate))

// PATCH /api/v1/conductors/:id/activate
router.patch('/:id/activate', idParamRules, validate, asyncWrapper(controller.activate))

module.exports = router
