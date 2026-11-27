'use strict'

const { Router }     = require('express')
const asyncWrapper   = require('../../shared/middlewares/asyncWrapper')
const validate       = require('../../shared/middlewares/validate.middleware')
const { ok }         = require('../../shared/utils/responses')
const publicTracking = require('../../modules/tracking/services/public-tracking.service')
const { zoneQueryRules } = require('../../modules/push/validators/push.validator')

const router = Router()

// GET /api/v1/public/tracking?zone_id=5
// Sin autenticación: estado de hoy de la recolección en el barrio
// (todavía no empezó / el camión está en camino con posición y llegada
// estimada / ya pasó). No se cachea porque cambia minuto a minuto.
// Para seguirlo en vivo, el cliente se une a la sala zone:<id> por Socket.IO.
router.get('/',
  zoneQueryRules,
  validate,
  asyncWrapper(async (req, res) => {
    const status = await publicTracking.getZoneStatus(req.query.zone_id)
    return ok(res, status)
  })
)

module.exports = router
