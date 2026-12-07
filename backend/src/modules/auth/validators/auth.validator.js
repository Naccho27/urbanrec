'use strict'

const { body } = require('express-validator')

// Reglas para POST /auth/login
const loginRules = [
  body('email')
    .trim()
    .notEmpty().withMessage('El email es requerido')
    .isEmail().withMessage('Email inválido')
    .normalizeEmail(),

  body('password')
    .notEmpty().withMessage('La contraseña es requerida')
    .isLength({ min: 6 }).withMessage('La contraseña debe tener al menos 6 caracteres')
]

// Reglas para POST /auth/2fa/verify-login (paso 2 del login)
const verifyTOTPLoginRules = [
  body('pendingToken')
    .notEmpty().withMessage('Token de sesión requerido'),

  body('token')
    .notEmpty().withMessage('El código TOTP es requerido')
    .isLength({ min: 6, max: 6 }).withMessage('El código debe tener exactamente 6 dígitos')
    .isNumeric().withMessage('El código debe ser numérico')
]

// Reglas para POST /auth/2fa/enable
const enableTOTPRules = [
  body('token')
    .notEmpty().withMessage('El código TOTP es requerido')
    .isLength({ min: 6, max: 6 }).withMessage('El código debe tener exactamente 6 dígitos')
    .isNumeric().withMessage('El código debe ser numérico')
]

// Reglas para POST /auth/2fa/setup
// Opcionales porque la primera configuración no las necesita. Si el 2FA
// ya está activo, el controller exige ambas antes de generar otro QR.
const setupTOTPRules = [
  body('token')
    .optional()
    .isLength({ min: 6, max: 6 }).withMessage('El código debe tener exactamente 6 dígitos')
    .isNumeric().withMessage('El código debe ser numérico'),

  body('password')
    .optional()
    .notEmpty().withMessage('La contraseña no puede estar vacía')
]

// Reglas para POST /auth/2fa/disable
const disableTOTPRules = [
  body('token')
    .notEmpty().withMessage('El código TOTP es requerido')
    .isLength({ min: 6, max: 6 }).withMessage('El código debe tener exactamente 6 dígitos')
    .isNumeric().withMessage('El código debe ser numérico'),

  body('password')
    .notEmpty().withMessage('La contraseña es requerida')
]

// Reglas para POST /auth/refresh
// Contraseña nueva: mismas reglas que al crear un usuario
const strongPassword = (field) =>
  body(field)
    .notEmpty().withMessage('La contraseña es requerida')
    .isLength({ min: 8, max: 72 }).withMessage('La contraseña debe tener entre 8 y 72 caracteres')
    .matches(/[A-Z]/).withMessage('Debe contener al menos una mayúscula')
    .matches(/[0-9]/).withMessage('Debe contener al menos un número')
// max 72: bcrypt ignora lo que pase de 72 bytes, así que una contraseña
// más larga daría una falsa sensación de seguridad

// Reglas para POST /auth/register (cuenta de ciudadano)
const registerRules = [
  body('name')
    .trim()
    .notEmpty().withMessage('El nombre es requerido')
    .isLength({ min: 2, max: 100 }).withMessage('El nombre debe tener entre 2 y 100 caracteres'),

  body('email')
    .trim()
    .notEmpty().withMessage('El email es requerido')
    .isEmail().withMessage('Email inválido')
    .isLength({ max: 150 }).withMessage('El email es demasiado largo')
    .normalizeEmail(),

  strongPassword('password'),

  body('zone_id')
    .optional({ values: 'null' })
    .isInt({ min: 1 }).withMessage('Barrio inválido')
    .toInt()
]

// Reglas para POST /auth/verify-email
const verifyEmailRules = [
  body('token')
    .notEmpty().withMessage('El enlace de confirmación es requerido')
    .isHexadecimal().isLength({ min: 64, max: 64 }).withMessage('El enlace de confirmación no es válido')
]

// Reglas para POST /auth/forgot-password
const forgotPasswordRules = [
  body('email')
    .trim()
    .notEmpty().withMessage('El email es requerido')
    .isEmail().withMessage('Email inválido')
    .normalizeEmail()
]

// Reglas para POST /auth/reset-password
const resetPasswordRules = [
  body('token')
    .notEmpty().withMessage('El enlace de recuperación es requerido')
    .isHexadecimal().isLength({ min: 64, max: 64 }).withMessage('El enlace de recuperación no es válido'),
  strongPassword('password')
]

// Reglas para PATCH /auth/password (cambio desde la sesión)
const changePasswordRules = [
  body('currentPassword')
    .notEmpty().withMessage('La contraseña actual es requerida'),
  strongPassword('newPassword')
]

// El refresh token llega en la cookie httpOnly (el navegador la manda
// sola) o en el body (Postman). Antes se exigía en el body: como el
// frontend no puede leer una cookie httpOnly, nunca hubiera podido
// renovar la sesión.
const refreshTokenRules = [
  body('refreshToken').custom((value, { req }) => {
    if (!value && !req.cookies?.refreshToken) throw new Error('El refresh token es requerido')
    return true
  })
]

module.exports = {
  loginRules,
  verifyTOTPLoginRules,
  enableTOTPRules,
  setupTOTPRules,
  disableTOTPRules,
  refreshTokenRules,
  forgotPasswordRules,
  resetPasswordRules,
  changePasswordRules,
  registerRules,
  verifyEmailRules,
  // resend-verification valida lo mismo que forgot-password: un email
  resendVerificationRules: forgotPasswordRules
}