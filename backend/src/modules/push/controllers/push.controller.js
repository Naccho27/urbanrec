'use strict'

const pushService = require('../services/push.service')
const { ok }      = require('../../../shared/utils/responses')

// GET /api/v1/public/push/vapid-public-key
// La clave pública que el navegador necesita para suscribirse
const getPublicKey = async (req, res) => {
  return ok(res, { public_key: pushService.getPublicKey() })
}

// POST /api/v1/public/push/subscription
const subscribe = async (req, res) => {
  const { subscription, zone_id, preferences } = req.body
  const saved = await pushService.subscribe({ subscription, zone_id, preferences })
  return ok(res, { subscription: saved }, `Listo: te vamos a avisar sobre la recolección en ${saved.zone_name}.`, 201)
}

// POST /api/v1/public/push/subscription/status
// Es POST (y no GET) para que el endpoint viaje en el cuerpo y no en la URL
const getStatus = async (req, res) => {
  const subscription = await pushService.getSubscription(req.body.endpoint)
  return ok(res, { subscription })
}

// DELETE /api/v1/public/push/subscription
const unsubscribe = async (req, res) => {
  await pushService.unsubscribe(req.body.endpoint)
  return ok(res, null, 'Desactivaste los avisos en este dispositivo.')
}

// GET /api/v1/push/stats (municipio)
const getStats = async (req, res) => {
  const stats = await pushService.getStats({ days: req.query.days || 30 })
  return ok(res, { stats, push_enabled: pushService.isEnabled() })
}

module.exports = { getPublicKey, subscribe, getStatus, unsubscribe, getStats }
