'use strict'

// ─────────────────────────────────────────────────────────
// Notificaciones push para vecinos (Web Push, estándar del navegador).
//
// Cómo funciona:
//  1. El navegador del vecino pide permiso y genera una suscripción
//     con la clave pública VAPID del servidor.
//  2. La manda a POST /public/push/subscription junto con su barrio.
//  3. Cuando hay algo que avisar, el servidor cifra el mensaje y se lo
//     entrega al servicio push del navegador (Google, Mozilla, Apple o
//     Microsoft), que lo hace llegar aunque la app esté cerrada.
//
// No hace falta cuenta ni se guarda ningún dato personal: solo la
// suscripción y el barrio.
//
// Limitación conocida: en iPhone/iPad (iOS 16.4 o posterior) el push
// solo funciona si el vecino instaló la app en la pantalla de inicio.
// ─────────────────────────────────────────────────────────

const crypto   = require('crypto')
const webpush  = require('web-push')
const pushModel = require('../models/push.model')
const { push: vapid } = require('../../../config/env')
const { assertZone }  = require('../../auth/services/registration.service')
const logger    = require('../../../shared/utils/logger')

// Servicios push de los navegadores. El servidor solo manda avisos a
// estas direcciones: si aceptara cualquier URL, alguien podría
// registrar una dirección interna (http://localhost, la red del
// municipio) y usar al servidor para hacer pedidos a donde no debe (SSRF).
const ALLOWED_PUSH_HOSTS = Object.freeze([
  'fcm.googleapis.com',         // Chrome, Edge en Android, Opera, Brave
  'push.services.mozilla.com',  // Firefox
  'push.apple.com',             // Safari (macOS e iOS)
  'notify.windows.com'          // Edge en Windows
])

// Envíos en paralelo por tanda: suficiente para un barrio entero sin
// abrir cientos de conexiones a la vez
const BATCH_SIZE = 50

// Fallos seguidos (que no sean 404/410) antes de borrar una suscripción
const MAX_FAILURES = 5

let enabled = false

// Configura las claves VAPID al cargar el módulo. Sin claves el sistema
// funciona igual, pero no manda avisos push (queda registrado en el log)
const configure = () => {
  if (!vapid.publicKey || !vapid.privateKey || !vapid.subject) {
    logger.warn('Notificaciones push desactivadas: faltan VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY o VAPID_SUBJECT (generarlas con npm run vapid)')
    enabled = false
    return
  }
  try {
    webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey)
    enabled = true
  } catch (err) {
    logger.error(`Claves VAPID inválidas, push desactivado: ${err.message}`)
    enabled = false
  }
}
configure()

const isEnabled = () => enabled

const httpError = (message, statusCode) => Object.assign(new Error(message), { statusCode })

const hashEndpoint = (endpoint) => crypto.createHash('sha256').update(endpoint).digest('hex')

// ¿La dirección es de un servicio push conocido y por HTTPS?
const isAllowedEndpoint = (endpoint) => {
  let url
  try {
    url = new URL(endpoint)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return ALLOWED_PUSH_HOSTS.some(allowed => host === allowed || host.endsWith(`.${allowed}`))
}

// ── Alta, consulta y baja (vecino, sin cuenta) ───────────

const getPublicKey = () => {
  if (!enabled) throw httpError('Las notificaciones no están disponibles en este momento', 503)
  return vapid.publicKey
}

const subscribe = async ({ subscription, zone_id, preferences = {} }) => {
  if (!enabled) throw httpError('Las notificaciones no están disponibles en este momento', 503)
  if (!isAllowedEndpoint(subscription.endpoint)) {
    throw httpError('La suscripción no corresponde a un servicio de notificaciones válido', 400)
  }
  await assertZone(zone_id)

  const endpoint_hash = hashEndpoint(subscription.endpoint)
  await pushModel.upsert({
    endpoint:           subscription.endpoint,
    endpoint_hash,
    p256dh:             subscription.keys.p256dh,
    auth:               subscription.keys.auth,
    zone_id,
    notify_reminder:    preferences.reminder    ?? true,
    notify_approaching: preferences.approaching ?? true,
    notify_alerts:      preferences.alerts      ?? true
  })
  return pushModel.findByHash(endpoint_hash)
}

// Para consultar o dar de baja hay que presentar el endpoint: solo lo
// conoce el navegador que se suscribió (actúa como contraseña)
const getSubscription = async (endpoint) => {
  const found = await pushModel.findByHash(hashEndpoint(endpoint))
  if (!found) throw httpError('Este dispositivo no tiene los avisos activados', 404)
  return found
}

const unsubscribe = async (endpoint) => {
  // Respuesta igual exista o no: dar de baja dos veces no es un error
  await pushModel.deleteByHash(hashEndpoint(endpoint))
}

// ── Envío ────────────────────────────────────────────────

// Manda un mensaje a una lista de suscripciones y limpia las que ya no
// existen. Devuelve cuántas se entregaron y cuántas fallaron.
const sendToSubscriptions = async (subscriptions, payload, options = {}) => {
  const body = JSON.stringify(payload)
  const delivered = []
  const gone      = []
  const failed    = []

  for (let i = 0; i < subscriptions.length; i += BATCH_SIZE) {
    const batch = subscriptions.slice(i, i + BATCH_SIZE)
    const results = await Promise.allSettled(batch.map(s =>
      webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        body,
        {
          TTL:     options.ttl ?? 3600,       // segundos que el servicio push lo guarda si el teléfono está apagado
          urgency: options.urgency ?? 'normal'
        }
      )
    ))

    results.forEach((r, idx) => {
      const sub = batch[idx]
      if (r.status === 'fulfilled') return delivered.push(sub.id)
      const status = r.reason?.statusCode
      if (status === 404 || status === 410) return gone.push(sub.id)
      failed.push(sub.id)
      logger.warn(`Push no entregado a la suscripción ${sub.id}: ${status || r.reason?.message}`)
    })
  }

  await pushModel.markDelivered(delivered)
  await pushModel.deleteByIds(gone)
  await pushModel.registerFailures(failed, MAX_FAILURES)

  return { delivered: delivered.length, failed: failed.length, removed: gone.length }
}

// Manda un aviso a un barrio (o a toda la ciudad) UNA sola vez.
// Si ya se mandó (mismo tipo, referencia, barrio y día) no hace nada.
const dispatch = async ({ kind, ref_id, zone_id = null, service_date, payload, ttl, urgency }) => {
  if (!enabled) return null

  const dispatchId = await pushModel.claimDispatch({ kind, ref_id, zone_id, service_date })
  if (!dispatchId) return null   // ya enviado

  const recipients = await pushModel.findRecipients(kind, zone_id)
  const result = await sendToSubscriptions(recipients, { kind, ...payload }, { ttl, urgency })

  await pushModel.finishDispatch(dispatchId, {
    recipients: result.delivered,
    failed:     result.failed + result.removed
  })
  logger.info(`Push ${kind} (ref ${ref_id}, barrio ${zone_id ?? 'todos'}): ${result.delivered} entregados, ${result.failed} fallidos, ${result.removed} suscripciones vencidas`)
  return result
}

const getStats = (filters) => pushModel.stats(filters)

module.exports = {
  isEnabled,
  configure,
  isAllowedEndpoint,
  hashEndpoint,
  getPublicKey,
  subscribe,
  getSubscription,
  unsubscribe,
  sendToSubscriptions,
  dispatch,
  getStats,
  ALLOWED_PUSH_HOSTS,
  MAX_FAILURES
}
