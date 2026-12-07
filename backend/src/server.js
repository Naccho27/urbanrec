'use strict'

const http           = require('http')
const { server }     = require('./config/env')
const app            = require('./app')
const socketManager  = require('./socket/index')
const alertsService  = require('./modules/notifications/services/alerts.service')
const registrationService = require('./modules/auth/services/registration.service')
const pushReminders  = require('./modules/push/services/push-reminders.service')
const startupChecks  = require('./modules/auth/services/startup-checks')

// Crear servidor HTTP a partir de la app Express
// Socket.IO necesita el httpServer, no la app directamente
const httpServer = http.createServer(app)

// Inicializar Socket.IO sobre el mismo servidor HTTP
socketManager.init(httpServer)

// Iniciar servidor
// Antes de escuchar se corren los controles de seguridad: en producción
// no arranca si el administrador conserva la contraseña de la migración
startupChecks.checkSeedAdmin()
  .then((safe) => {
    if (!safe) process.exit(1)

  httpServer.listen(server.port, () => {
    console.log(`🚀 Servidor corriendo en http://localhost:${server.port}`)
    console.log(`📦 Entorno: ${server.env}`)
    console.log(`🔌 Socket.IO activo`)

    // Alertas automáticas por reglas de negocio (demoras, GPS, licencias…)
    // Se inician después de levantar Socket.IO porque avisan en tiempo real
    alertsService.startScheduler()
    console.log(`⏰ Alertas automáticas activas`)

    // Borra cada 6 horas las cuentas de ciudadano que no se confirmaron en 7 días
    registrationService.startCleanup()

    // Recordatorio push "Ya podés sacar los residuos" (si hay claves VAPID)
    pushReminders.startScheduler()
  })
  })
  .catch((err) => {
    console.error('❌ No se pudieron correr los controles de inicio:', err.message)
    process.exit(1)
  })
