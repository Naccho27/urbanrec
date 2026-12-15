'use strict'

const { Router }    = require('express')
const asyncWrapper  = require('../../../shared/middlewares/asyncWrapper')
const validate      = require('../../../shared/middlewares/validate.middleware')
const { verifyJWT } = require('../../auth/middlewares/auth.middleware')
const { checkRole } = require('../../users/middlewares/roles.middleware')
const { ROLES }     = require('../../../shared/utils/roles')

const controller = require('../controllers/tracking.controller')
const {
  createExecutionRules,
  gpsPointRules,
  confirmZoneRules,
  syncQueueRules,
  pauseRules,
  updatePauseRules,
  idParamRules
} = require('../validators/tracking.validator')

const router = Router()
router.use(verifyJWT)

// ── Ejecuciones ───────────────────────────────────────────

// GET /api/v1/tracking/executions
router.get('/executions',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY),
  asyncWrapper(controller.getExecutions)
)

// GET /api/v1/tracking/executions/active — mapa en tiempo real
router.get('/executions/active',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY),
  asyncWrapper(controller.getActiveExecutions)
)

// GET /api/v1/tracking/executions/:id
router.get('/executions/:id',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY, ROLES.CONDUCTOR),
  idParamRules,
  validate,
  asyncWrapper(controller.getExecutionById)
)

// POST /api/v1/tracking/executions — crear ejecución del día
router.post('/executions',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY),
  createExecutionRules,
  validate,
  asyncWrapper(controller.createExecution)
)

// PATCH /api/v1/tracking/executions/:id/start — conductor inicia
router.patch('/executions/:id/start',
  checkRole(ROLES.CONDUCTOR),
  idParamRules,
  validate,
  asyncWrapper(controller.startExecution)
)

// PATCH /api/v1/tracking/executions/:id/pause — pausa con motivo
// body: { reason: 'unloading'|'fuel'|'rest'|'traffic'|'return_to_base'|'other', note? }
router.patch('/executions/:id/pause',
  checkRole(ROLES.CONDUCTOR),
  idParamRules,
  pauseRules,
  validate,
  asyncWrapper(controller.pauseExecution)
)

// PATCH /api/v1/tracking/executions/:id/pause/current — cambiar el
// motivo o sumar el detalle de la pausa en curso. body: { reason?, note? }
router.patch('/executions/:id/pause/current',
  checkRole(ROLES.CONDUCTOR),
  idParamRules,
  updatePauseRules,
  validate,
  asyncWrapper(controller.updateCurrentPause)
)

// PATCH /api/v1/tracking/executions/:id/resume — reanudar (antes una
// salida pausada no se podía reanudar)
router.patch('/executions/:id/resume',
  checkRole(ROLES.CONDUCTOR),
  idParamRules,
  validate,
  asyncWrapper(controller.resumeExecution)
)

// GET /api/v1/tracking/executions/:id/pauses — pausas de la salida
router.get('/executions/:id/pauses',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY, ROLES.CONDUCTOR),
  idParamRules,
  validate,
  asyncWrapper(controller.getPauses)
)

// PATCH /api/v1/tracking/executions/:id/complete
router.patch('/executions/:id/complete',
  checkRole(ROLES.CONDUCTOR),
  idParamRules,
  validate,
  asyncWrapper(controller.completeExecution)
)

// ── GPS ───────────────────────────────────────────────────

// POST /api/v1/tracking/gps — conductor envía posición
router.post('/gps',
  checkRole(ROLES.CONDUCTOR),
  gpsPointRules,
  validate,
  asyncWrapper(controller.recordGps)
)

// GET /api/v1/tracking/executions/:id/gps — historial GPS
router.get('/executions/:id/gps',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY),
  idParamRules,
  validate,
  asyncWrapper(controller.getGpsHistory)
)

// ── Zone Visits ───────────────────────────────────────────

// GET /api/v1/tracking/executions/:id/zones
router.get('/executions/:id/zones',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY, ROLES.CONDUCTOR),
  idParamRules,
  validate,
  asyncWrapper(controller.getZoneVisits)
)

// GET /api/v1/tracking/executions/:id/guide — modo guía del conductor:
// barrios en orden con su contorno y el recorrido habitual como línea guía
router.get('/executions/:id/guide',
  checkRole(ROLES.ADMIN, ROLES.MUNICIPAL, ROLES.OPERATOR_COMPANY, ROLES.CONDUCTOR),
  idParamRules,
  validate,
  asyncWrapper(controller.getGuide)
)

// POST /api/v1/tracking/executions/:id/zones/confirm — manual
router.post('/executions/:id/zones/confirm',
  checkRole(ROLES.CONDUCTOR),
  confirmZoneRules,
  validate,
  asyncWrapper(controller.confirmZone)
)

// ── Sync Queue ────────────────────────────────────────────

// POST /api/v1/tracking/sync — conductor sincroniza datos offline
router.post('/sync',
  checkRole(ROLES.CONDUCTOR),
  syncQueueRules,
  validate,
  asyncWrapper(controller.syncOfflineData)
)

module.exports = router