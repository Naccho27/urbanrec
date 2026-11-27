'use strict'

const { Router }    = require('express')
const asyncWrapper  = require('../../../shared/middlewares/asyncWrapper')
const validate      = require('../../../shared/middlewares/validate.middleware')
const { verifyJWT } = require('../../auth/middlewares/auth.middleware')
const { checkRole } = require('../../users/middlewares/roles.middleware')
const { ROLES }     = require('../../../shared/utils/roles')

const controller = require('../controllers/complaints.controller')
const {
  createComplaintRules,
  updateStatusRules,
  listRules,
  statsRules,
  idParamRules
} = require('../validators/complaints.validator')

const router = Router()
router.use(verifyJWT)

// Solo el municipio gestiona los reclamos: la empresa prestadora no
// tiene acceso (operator_company y conductor quedan afuera)
const municipal = checkRole(ROLES.ADMIN, ROLES.MUNICIPAL)
const citizen   = checkRole(ROLES.CITIZEN)

// ── Vecino ───────────────────────────────────────────────
// Las rutas /mine van antes que /:id para que "mine" no se lea como un id

// POST /api/v1/complaints — hacer un reclamo
router.post('/',
  citizen,
  createComplaintRules,
  validate,
  asyncWrapper(controller.create)
)

// GET /api/v1/complaints/mine — mis reclamos
router.get('/mine',
  citizen,
  asyncWrapper(controller.getMine)
)

// GET /api/v1/complaints/mine/:id — uno de mis reclamos
router.get('/mine/:id',
  citizen,
  idParamRules,
  validate,
  asyncWrapper(controller.getMineById)
)

// ── Municipio ────────────────────────────────────────────

// GET /api/v1/complaints/stats — resumen para el panel
router.get('/stats',
  municipal,
  statsRules,
  validate,
  asyncWrapper(controller.getStats)
)

// GET /api/v1/complaints — bandeja con filtros
router.get('/',
  municipal,
  listRules,
  validate,
  asyncWrapper(controller.getAll)
)

// GET /api/v1/complaints/:id — detalle con el cruce de datos del servicio
router.get('/:id',
  municipal,
  idParamRules,
  validate,
  asyncWrapper(controller.getById)
)

// PATCH /api/v1/complaints/:id/status — revisar, resolver o desestimar
router.patch('/:id/status',
  municipal,
  updateStatusRules,
  validate,
  asyncWrapper(controller.updateStatus)
)

module.exports = router
