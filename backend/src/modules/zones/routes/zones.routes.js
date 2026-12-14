'use strict'

const { Router }    = require('express')
const asyncWrapper  = require('../../../shared/middlewares/asyncWrapper')
const validate      = require('../../../shared/middlewares/validate.middleware')
const { verifyJWT } = require('../../auth/middlewares/auth.middleware')
const { checkRole } = require('../../users/middlewares/roles.middleware')
const { ROLES }     = require('../../../shared/utils/roles')

const controller = require('../controllers/zones.controller')
const {
  createZoneRules,
  updateZoneRules,
  idParamRules
} = require('../validators/zones.validator')

const router = Router()

// Las consultas públicas (mapa del vecino y búsqueda por dirección)
// están en api/public/zones.routes.js: devuelven solo zonas activas y
// sin datos internos. Estas rutas son las del panel.

// ── Rutas privadas — requieren JWT ────────────────────────

// GET /api/v1/zones — listado completo para el panel (incluye inactivas
// con ?is_active=false). El operador de la empresa lo ve para entender
// sus recorridos, pero no edita.
router.get('/',
  verifyJWT,
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY),
  asyncWrapper(controller.getAll)
)

// GET /api/v1/zones/:id — detalle de una zona para el panel
router.get('/:id',
  verifyJWT,
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY),
  idParamRules,
  validate,
  asyncWrapper(controller.getById)
)

// POST /api/v1/zones — admin y municipal crean zonas
router.post('/',
  verifyJWT,
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL),
  createZoneRules,
  validate,
  asyncWrapper(controller.create)
)

// PATCH /api/v1/zones/:id
router.patch('/:id',
  verifyJWT,
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL),
  updateZoneRules,
  validate,
  asyncWrapper(controller.update)
)

// DELETE /api/v1/zones/:id — soft delete
router.delete('/:id',
  verifyJWT,
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL),
  idParamRules,
  validate,
  asyncWrapper(controller.remove)
)

module.exports = router