'use strict'

const { Router }    = require('express')
const { query }     = require('express-validator')
const asyncWrapper  = require('../../../shared/middlewares/asyncWrapper')
const validate      = require('../../../shared/middlewares/validate.middleware')
const { verifyJWT } = require('../../auth/middlewares/auth.middleware')
const { checkRole } = require('../../users/middlewares/roles.middleware')
const { ROLES }     = require('../../../shared/utils/roles')
const controller    = require('../controllers/export.controller')

const router = Router()
router.use(verifyJWT)

// Filtros de las exportaciones. Antes no se validaban: las fechas iban
// directo al nombre del archivo y a la consulta, y no había tope de
// período (se podía pedir todo el historial en un solo PDF).
const exportRules = [
  query('format').optional().isIn(['csv', 'pdf']).withMessage('format debe ser csv o pdf'),
  query('from').optional().matches(/^\d{4}-\d{2}-\d{2}$/).isISO8601({ strict: true }).withMessage('Fecha "desde" inválida (AAAA-MM-DD)'),
  query('to').optional().matches(/^\d{4}-\d{2}-\d{2}$/).isISO8601({ strict: true }).withMessage('Fecha "hasta" inválida (AAAA-MM-DD)'),
  query('company_id').optional().isInt({ min: 1 }).withMessage('company_id inválido')
  // El tope del período se controla en el controller (también cuando
  // falta una de las dos fechas)
]

// GET /api/v1/export/executions?format=csv&from=2026-07-01&to=2026-07-31
router.get('/executions',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY),
  exportRules,
  validate,
  asyncWrapper(controller.exportExecutions)
)

// GET /api/v1/export/incidents?format=pdf&from=...&to=...
router.get('/incidents',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY),
  exportRules,
  validate,
  asyncWrapper(controller.exportIncidents)
)

// GET /api/v1/export/compliance?format=pdf
// Solo municipal y admin — reporte de cumplimiento por empresa
router.get('/compliance',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL),
  exportRules,
  validate,
  asyncWrapper(controller.exportComplianceReport)
)

module.exports = router