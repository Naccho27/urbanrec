'use strict'

const { Router } = require('express')
const asyncWrapper = require('../../../shared/middlewares/asyncWrapper')
const validate     = require('../../../shared/middlewares/validate.middleware')
const { verifyJWT } = require('../middlewares/auth.middleware')
const { body } = require('express-validator')
const { authLimiter, loginLimiter, loginIpLimiter } = require('../../../shared/middlewares/rateLimit.middleware')


const authController = require('../controllers/auth.controller')
const {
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
  resendVerificationRules
} = require('../validators/auth.validator')

const router = Router()

// ── Rutas públicas — sin autenticación ───────────────────
// Correcto — limitar primero, validar después
// POST /api/v1/auth/login
router.post('/login',
  loginIpLimiter,   // ← primero: tope por IP (alcanza para toda una oficina)
  loginLimiter,     // y por IP + email (no bloquea a los compañeros)
  loginRules,
  validate,
  asyncWrapper(authController.login)
)

// POST /api/v1/auth/2fa/verify  (paso 2 del login con TOTP)
router.post('/2fa/verify-login',
  authLimiter,
  verifyTOTPLoginRules,
  validate,
  asyncWrapper(authController.verifyTOTPLogin)
)

// POST /api/v1/auth/2fa/initial-setup
// Solo para el primer setup del admin — no requiere JWT
// Requiere email + password válidos para autenticarse
router.post('/2fa/initial-setup',
  authLimiter,
  loginRules,
  validate,
  asyncWrapper(authController.initialSetupTOTP)
)

// POST /api/v1/auth/2fa/initial-enable
router.post('/2fa/initial-enable',
  authLimiter,
  [
    ...loginRules,
    body('token')
      .notEmpty().withMessage('El código TOTP es requerido')
      .isLength({ min: 6, max: 6 }).withMessage('Debe tener 6 dígitos')
      .isNumeric().withMessage('Solo números')
  ],
  validate,
  asyncWrapper(authController.initialEnableTOTP)
)

// POST /api/v1/auth/register  (cuenta de ciudadano)
// Es el único registro abierto al público: el personal lo crea el admin
router.post('/register',
  authLimiter,
  registerRules,
  validate,
  asyncWrapper(authController.register)
)

// POST /api/v1/auth/verify-email  (enlace del mail de confirmación)
router.post('/verify-email',
  authLimiter,
  verifyEmailRules,
  validate,
  asyncWrapper(authController.verifyEmail)
)

// POST /api/v1/auth/resend-verification
router.post('/resend-verification',
  authLimiter,
  resendVerificationRules,
  validate,
  asyncWrapper(authController.resendVerification)
)

// GET /api/v1/auth/me  (quién es el usuario logueado)
router.get('/me',
  verifyJWT,
  asyncWrapper(authController.me)
)

// POST /api/v1/auth/forgot-password  (pide el enlace por email)
// authLimiter: frena a quien quiera usar el formulario para mandar
// cientos de mails o para probar qué emails existen
router.post('/forgot-password',
  authLimiter,
  forgotPasswordRules,
  validate,
  asyncWrapper(authController.forgotPassword)
)

// POST /api/v1/auth/reset-password  (contraseña nueva con el enlace)
router.post('/reset-password',
  authLimiter,
  resetPasswordRules,
  validate,
  asyncWrapper(authController.resetPassword)
)

// POST /api/v1/auth/refresh
router.post('/refresh',
  refreshTokenRules,
  validate,
  asyncWrapper(authController.refreshToken)
)

// ── Rutas privadas — requieren JWT ────────────────────────
// POST /api/v1/auth/2fa/setup  (genera QR)
router.post('/2fa/setup',
  verifyJWT,
  setupTOTPRules,
  validate,
  asyncWrapper(authController.setupTOTP)
)

// POST /api/v1/auth/2fa/enable  (activa TOTP con primer código)
router.post('/2fa/enable',
  verifyJWT,
  enableTOTPRules,
  validate,
  asyncWrapper(authController.enableTOTP)
)

// POST /api/v1/auth/2fa/disable  (desactiva TOTP)
router.post('/2fa/disable',
  verifyJWT,
  disableTOTPRules,
  validate,
  asyncWrapper(authController.disableTOTP)
)

// PATCH /api/v1/auth/password  (cambio de contraseña desde la sesión)
// Pide la contraseña actual; authLimiter frena intentos de adivinarla
router.patch('/password',
  verifyJWT,
  authLimiter,
  changePasswordRules,
  validate,
  asyncWrapper(authController.changePassword)
)

// POST /api/v1/auth/logout
router.post('/logout',
  verifyJWT,
  asyncWrapper(authController.logout)
)

module.exports = router