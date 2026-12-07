'use strict'

const express      = require('express')
const cors         = require('cors')
const helmet       = require('helmet')
const morgan       = require('morgan')
const cookieParser = require('cookie-parser')
const compression  = require('compression')

const { client, server }   = require('./config/env')
const notFound             = require('./shared/middlewares/notFound.middleware')
const errorHandler         = require('./shared/middlewares/error.middleware')
const logger               = require('./shared/utils/logger')
const { generalLimiter }   = require('./shared/middlewares/rateLimit.middleware')

const app = express()

// ── Seguridad ─────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc:  ["'self'"],
      scriptSrc:   ["'self'"],
      styleSrc:    ["'self'", "'unsafe-inline'"],
      imgSrc:      ["'self'", "data:", "https://*.tile.openstreetmap.org"],
      connectSrc:  ["'self'", "wss:", "ws:"],
      fontSrc:     ["'self'"],
      objectSrc:   ["'none'"],
      upgradeInsecureRequests: []
    }
  },
  hsts: {
    maxAge:            31536000,
    includeSubDomains: true,
    preload:           true
  },
  frameguard:     { action: 'deny' },
  noSniff:        true,
  xssFilter:      true,
  referrerPolicy: { policy: 'same-origin' }
}))

// Agregar después de app.use(helmet())
// Le dice a Express que confíe en el proxy (Nginx) para obtener la IP real
app.set('trust proxy', 1)

// ── CORS ──────────────────────────────────────────────────
app.use(cors({
  origin:      client.url,
  credentials: true
}))

// ── Compresión gzip ───────────────────────────────────────
// Comprime responses mayores a 1KB — reduce ancho de banda hasta 70%
app.use(compression({
  level:     6,
  threshold: 1024
}))

// ── Cookies ───────────────────────────────────────────────
app.use(cookieParser())

// ── Rate limiting general ─────────────────────────────────
// Va después de leer las cookies: con sesión iniciada se cuenta por
// usuario (1000 cada 15 minutos) y sin sesión por IP (300). Antes eran
// 200 por IP, compartidos por toda la Municipalidad o toda la base de
// Cotreco (ver rateLimit.middleware.js)
app.use(generalLimiter)

// ── Parsing ───────────────────────────────────────────────
app.use(express.json())
app.use(express.urlencoded({ extended: true }))

// ── Logs HTTP ─────────────────────────────────────────────
if (server.env === 'development') {
  app.use(morgan('dev'))
} else {
  app.use(morgan('combined', {
    stream: { write: msg => logger.info(msg.trim()) }
  }))
}

// ── Rutas ─────────────────────────────────────────────────
app.use('/api/v1', require('./api'))

// ── 404 ───────────────────────────────────────────────────
app.use(notFound)

// ── Error handler global ──────────────────────────────────
app.use(errorHandler)

module.exports = app