'use strict'

const { body, param, query } = require('express-validator')

// Datos que la empresa carga de su conductor. Nunca rol, empresa ni
// contraseña: el rol es siempre conductor, la empresa es la del
// operador y la contraseña la elige el conductor con la invitación.
const conductorFields = (required) => {
  const name = body('name').trim()
  return [
    (required ? name.notEmpty().withMessage('El nombre es requerido') : name.optional())
      .isLength({ max: 100 }).withMessage('El nombre no puede superar 100 caracteres'),

    body('phone')
      .optional({ values: 'null' })
      .trim()
      .isLength({ max: 30 }).withMessage('El teléfono no puede superar 30 caracteres'),

    body('dni')
      .optional({ values: 'null' })
      .trim()
      .matches(/^\d{7,9}$/).withMessage('DNI inválido (solo números, sin puntos)'),

    body('license_number')
      .optional({ values: 'null' })
      .trim()
      .isLength({ max: 30 }).withMessage('El número de licencia no puede superar 30 caracteres'),

    body('license_expiry')
      .optional({ values: 'null' })
      .matches(/^\d{4}-\d{2}-\d{2}$/).isISO8601({ strict: true })
      .withMessage('Vencimiento de la licencia inválido (AAAA-MM-DD)')
  ]
}

// POST /conductors
const createConductorRules = [
  body('email')
    .trim()
    .notEmpty().withMessage('El email es requerido')
    .isEmail().withMessage('Email inválido')
    .normalizeEmail(),

  // Solo para el administrador; al operador se le ignora (usa su empresa)
  body('company_id')
    .optional()
    .isInt({ min: 1 }).withMessage('ID de empresa inválido')
    .toInt(),

  ...conductorFields(true)
]

// PATCH /conductors/:id
const updateConductorRules = [
  param('id').isInt({ min: 1 }).withMessage('ID inválido').toInt(),
  ...conductorFields(false)
]

const idParamRules = [
  param('id').isInt({ min: 1 }).withMessage('ID inválido').toInt()
]

// GET /conductors
const listRules = [
  query('company_id').optional().isInt({ min: 1 }).withMessage('ID de empresa inválido').toInt(),
  query('include_inactive').optional().isBoolean().withMessage('include_inactive debe ser true o false').toBoolean()
]

module.exports = { createConductorRules, updateConductorRules, idParamRules, listRules }
