'use strict'

const { getIO } = require('./index')

// Emite un evento a un usuario específico
const emitToUser = (userId, event, data) => {
  getIO().to(`user:${userId}`).emit(event, data)
}

// Emite a todos los operadores municipales
const emitToMunicipal = (event, data) => {
  getIO().to('municipal').emit(event, data)
}

// Emite a todos los usuarios de una empresa
const emitToCompany = (companyId, event, data) => {
  getIO().to(`company:${companyId}`).emit(event, data)
}

// Emite a todos los que siguen una ejecución específica
const emitToExecution = (executionId, event, data) => {
  getIO().to(`execution:${executionId}`).emit(event, data)
}

// Emite a quienes siguen un barrio (sala pública, sin login)
const emitToZone = (zoneId, event, data) => {
  getIO().to(`zone:${zoneId}`).emit(event, data)
}

// Desconecta los sockets abiertos de un usuario (logout, cambio de
// contraseña, cuenta desactivada o dada de baja). La conexión se valida
// solo al abrirse: sin esto seguía recibiendo notificaciones y posiciones
// aunque la sesión ya estuviera cerrada. Si la sesión sigue siendo
// válida (por ejemplo, otro dispositivo), el cliente se reconecta solo.
// Nunca corta la operación que la llama (en los tests no hay Socket.IO).
const disconnectUser = (userId) => {
  try {
    getIO().in(`user:${userId}`).disconnectSockets(true)
  } catch {
    // Socket.IO no inicializado
  }
}

// Emite a todos los conectados (ciudadanos incluidos)
const emitToAll = (event, data) => {
  getIO().emit(event, data)
}

module.exports = {
  emitToUser,
  emitToMunicipal,
  emitToCompany,
  emitToExecution,
  emitToZone,
  disconnectUser,
  emitToAll
}