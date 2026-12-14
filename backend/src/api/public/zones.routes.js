'use strict'

const { Router }    = require('express')
const asyncWrapper  = require('../../shared/middlewares/asyncWrapper')
const validate      = require('../../shared/middlewares/validate.middleware')
const controller    = require('../../modules/zones/controllers/zones.controller')
const { addressQueryRules } = require('../../modules/zones/validators/zones.validator')
const { addressSearchLimiter } = require('../../shared/middlewares/rateLimit.middleware')

const router = Router()

// GET /api/v1/public/zones
// Sin autenticación: barrios activos con su contorno, centro y tipos de
// residuo. Es lo que dibuja el mapa del vecino y lo que usa el teléfono
// para saber en qué barrio está (la ubicación no viaja al servidor).
// No incluye quién creó la zona, fechas, descripción interna ni zonas
// desactivadas.
router.get('/', asyncWrapper(controller.getAllPublic))

// GET /api/v1/public/zones/search?address=Bv. España 500
// Sin autenticación: barrio que corresponde a una dirección escrita.
// Pasa por Nominatim con caché y como máximo 1 consulta por segundo.
router.get('/search',
  addressSearchLimiter,
  addressQueryRules,
  validate,
  asyncWrapper(controller.findByAddress)
)

module.exports = router
