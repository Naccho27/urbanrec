'use strict'

const { body } = require('express-validator')

// PATCH /citizens/me — solo nombre y barrio. El email no se cambia
// desde acá: habría que volver a confirmarlo.
const updateProfileRules = [
  body('name')
    .optional()
    .trim()
    .isLength({ min: 2, max: 100 }).withMessage('El nombre debe tener entre 2 y 100 caracteres'),

  body('zone_id')
    .optional({ values: 'null' })
    .isInt({ min: 1 }).withMessage('Barrio inválido')
    .toInt()
]

// DELETE /citizens/me
const deleteAccountRules = [
  body('password')
    .notEmpty().withMessage('Para dar de baja la cuenta, ingresá tu contraseña')
]

module.exports = { updateProfileRules, deleteAccountRules }
