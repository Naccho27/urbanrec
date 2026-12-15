'use strict'

const { body, param, query } = require('express-validator')
const { EXECUTION_STATUS, PAUSE_REASONS } = require('../../../shared/utils/constants')

const createExecutionRules = [
  body('schedule_id')
    .notEmpty().withMessage('El cronograma es requerido')
    .isInt({ min: 1 }).withMessage('schedule_id inválido'),

  body('conductor_id')
    .optional()
    .isInt({ min: 1 }).withMessage('conductor_id inválido'),

  body('execution_date')
    .optional()
    .isDate().withMessage('Fecha inválida (YYYY-MM-DD)'),

]

const gpsPointRules = [
  body('execution_id')
    .notEmpty().withMessage('execution_id requerido')
    .isInt({ min: 1 }),

  body('latitude')
    .notEmpty().withMessage('latitude requerida')
    .isFloat({ min: -90, max: 90 }).withMessage('Latitud inválida'),

  body('longitude')
    .notEmpty().withMessage('longitude requerida')
    .isFloat({ min: -180, max: 180 }).withMessage('Longitud inválida'),

  body('accuracy_meters')
    .optional()
    .isFloat({ min: 0 }),

  body('speed_kmh')
    .optional()
    .isFloat({ min: 0 }),

  body('heading')
    .optional()
    .isFloat({ min: 0, max: 360 })
]

const confirmZoneRules = [
  param('id')
    .isInt({ min: 1 }).withMessage('execution_id inválido'),

  body('zone_id')
    .notEmpty().withMessage('zone_id requerido')
    .isInt({ min: 1 }),

  body('notes')
    .optional()
    .trim()
]

const syncQueueRules = [
  body('execution_id')
    .notEmpty().withMessage('execution_id requerido')
    .isInt({ min: 1 }),

  // Topes por envío: una jornada de 10 h con un punto por minuto son
  // 600 puntos; 2000 deja margen sin permitir lotes gigantes
  body('gps_points')
    .optional()
    .isArray({ max: 2000 }).withMessage('Máximo 2000 puntos GPS por envío'),

  body('zone_visits')
    .optional()
    .isArray({ max: 100 }).withMessage('Máximo 100 confirmaciones por envío')
]

// Pausar: el motivo es obligatorio (un toque); el detalle, opcional
const pauseRules = [
  body('reason')
    .notEmpty().withMessage('El motivo de la pausa es requerido')
    .isIn(Object.values(PAUSE_REASONS))
    .withMessage(`Motivo inválido. Debe ser: ${Object.values(PAUSE_REASONS).join(', ')}`),
  body('note')
    .optional({ values: 'null' })
    .isString().withMessage('El detalle debe ser texto')
    .trim()
    .isLength({ max: 500 }).withMessage('Máximo 500 caracteres')
]

// Cambiar el motivo o sumar el detalle de la pausa en curso
const updatePauseRules = [
  body('reason')
    .optional()
    .isIn(Object.values(PAUSE_REASONS))
    .withMessage(`Motivo inválido. Debe ser: ${Object.values(PAUSE_REASONS).join(', ')}`),
  body('note')
    .optional({ values: 'null' })
    .isString().withMessage('El detalle debe ser texto')
    .trim()
    .isLength({ max: 500 }).withMessage('Máximo 500 caracteres'),
  body().custom(b => {
    if (b.reason === undefined && b.note === undefined) {
      throw new Error('Indique el motivo o el detalle')
    }
    return true
  })
]

const idParamRules = [
  param('id').isInt({ min: 1 }).withMessage('ID inválido')
]

module.exports = {
  createExecutionRules,
  gpsPointRules,
  confirmZoneRules,
  syncQueueRules,
  pauseRules,
  updatePauseRules,
  idParamRules
}