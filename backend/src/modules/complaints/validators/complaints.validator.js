'use strict'

const { body, param, query } = require('express-validator')
const { COMPLAINT_CATEGORIES, COMPLAINT_STATUS } = require('../../../shared/utils/constants')

const CATEGORIES = Object.values(COMPLAINT_CATEGORIES)
const STATUSES   = Object.values(COMPLAINT_STATUS)

// POST /complaints — el vecino reclama
const createComplaintRules = [
  body('category')
    .notEmpty().withMessage('Elegí qué pasó')
    .isIn(CATEGORIES).withMessage(`Tipo inválido. Debe ser: ${CATEGORIES.join(', ')}`),

  // Opcional: si no viene se usa el barrio de la cuenta
  body('zone_id')
    .optional({ values: 'null' })
    .isInt({ min: 1 }).withMessage('Barrio inválido')
    .toInt(),

  // Opcional: si no viene es hoy. Los límites se controlan en el service
  body('occurred_on')
    .optional({ values: 'null' })
    .isISO8601({ strict: true }).withMessage('Fecha inválida')
    .matches(/^\d{4}-\d{2}-\d{2}$/).withMessage('La fecha debe tener el formato AAAA-MM-DD'),

  body('description')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 1000 }).withMessage('Máximo 1000 caracteres'),

  // Referencia del lugar, nunca el domicilio
  body('location_reference')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 200 }).withMessage('Máximo 200 caracteres'),

  // Punto del mapa: tienen que venir los dos o ninguno
  body('latitude')
    .optional({ values: 'null' })
    .isFloat({ min: -90, max: 90 }).withMessage('Latitud inválida')
    .toFloat(),

  body('longitude')
    .optional({ values: 'null' })
    .isFloat({ min: -180, max: 180 }).withMessage('Longitud inválida')
    .toFloat(),

  body('latitude').custom((lat, { req }) => {
    const hasLat = lat !== undefined && lat !== null
    const hasLng = req.body.longitude !== undefined && req.body.longitude !== null
    if (hasLat !== hasLng) throw new Error('El punto del mapa necesita latitud y longitud')
    return true
  }),

  // "Otro" sin explicación no le sirve al municipio
  body('description').custom((desc, { req }) => {
    if (req.body.category === COMPLAINT_CATEGORIES.OTHER && !String(desc || '').trim()) {
      throw new Error('Contanos qué pasó')
    }
    return true
  })
]

// PATCH /complaints/:id/status — el municipio cambia el estado
const updateStatusRules = [
  param('id').isInt({ min: 1 }).withMessage('ID inválido'),

  body('status')
    .notEmpty().withMessage('El estado es requerido')
    .isIn(STATUSES.filter(s => s !== COMPLAINT_STATUS.RECEIVED))
    .withMessage('Estado inválido. Debe ser: reviewing, resolved o rejected'),

  body('response')
    .optional({ values: 'null' })
    .trim()
    .isLength({ max: 1000 }).withMessage('Máximo 1000 caracteres')
]

// GET /complaints — filtros de la bandeja
const listRules = [
  query('status').optional().isIn(STATUSES).withMessage('Estado inválido'),
  query('category').optional().isIn(CATEGORIES).withMessage('Tipo inválido'),
  query('zone_id').optional().isInt({ min: 1 }).withMessage('Barrio inválido').toInt(),
  query('from').optional().isISO8601({ strict: true }).withMessage('Fecha "desde" inválida'),
  query('to').optional().isISO8601({ strict: true }).withMessage('Fecha "hasta" inválida'),
  query('limit').optional().isInt({ min: 1, max: 100 }).withMessage('limit: entre 1 y 100').toInt(),
  query('offset').optional().isInt({ min: 0 }).withMessage('offset inválido').toInt()
]

const statsRules = [
  query('from').optional().isISO8601({ strict: true }).withMessage('Fecha "desde" inválida'),
  query('to').optional().isISO8601({ strict: true }).withMessage('Fecha "hasta" inválida')
]

const idParamRules = [
  param('id').isInt({ min: 1 }).withMessage('ID inválido').toInt()
]

module.exports = {
  createComplaintRules,
  updateStatusRules,
  listRules,
  statsRules,
  idParamRules
}
