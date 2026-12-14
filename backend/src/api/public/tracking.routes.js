'use strict'

const { Router }     = require('express')
const asyncWrapper   = require('../../shared/middlewares/asyncWrapper')
const validate       = require('../../shared/middlewares/validate.middleware')
const { ok }         = require('../../shared/utils/responses')
const publicTracking = require('../../modules/tracking/services/public-tracking.service')
const { zoneQueryRules } = require('../../modules/push/validators/push.validator')
const cache          = require('../../shared/services/cache.service')

// 15 segundos en caché por barrio: cuando muchos vecinos abren la app a
// la misma hora (por ejemplo, a la mañana), se responde desde Redis en
// vez de repetir las mismas consultas. El camión manda posición cada
// minuto, así que 15 s no hacen perder información. En vivo sigue
// estando Socket.IO.
const STATUS_TTL_SEC = 15

const router = Router()

// GET /api/v1/public/tracking?zone_id=5
// Sin autenticación: estado de hoy de la recolección en el barrio
// (todavía no empezó / el camión está en camino con posición y llegada
// estimada / ya pasó). Se cachea 15 s (ver STATUS_TTL_SEC).
// Para seguirlo en vivo, el cliente se une a la sala zone:<id> por Socket.IO.
router.get('/',
  zoneQueryRules,
  validate,
  asyncWrapper(async (req, res) => {
    const status = await cache.remember(
      `public-tracking:${req.query.zone_id}`,
      STATUS_TTL_SEC,
      () => publicTracking.getZoneStatus(req.query.zone_id)
    )
    return ok(res, status)
  })
)

// GET /api/v1/public/tracking/route?zone_id=5
// Sin autenticación: el recorrido del camión que pasa por el barrio.
// Barrios en orden (cuáles ya se hicieron), trazado de hoy calle por
// calle mientras el recorrido está activo y el recorrido habitual
// punteado. Solo coordenadas: sin horas, velocidad ni conductor (ver
// public-tracking.service). Misma caché de 15 s que el estado; el
// habitual se guarda 1 hora aparte.
router.get('/route',
  zoneQueryRules,
  validate,
  asyncWrapper(async (req, res) => {
    const route = await cache.remember(
      `public-route:${req.query.zone_id}`,
      STATUS_TTL_SEC,
      () => publicTracking.getZoneRoute(req.query.zone_id)
    )
    return ok(res, route)
  })
)

module.exports = router
