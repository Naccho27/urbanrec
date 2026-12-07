'use strict'

const conductorsService = require('../services/conductors.service')
const auditService      = require('../../audit/services/audit.service')
const { ok }            = require('../../../shared/utils/responses')

const context = (req) => {
  const { ip_address, user_agent } = auditService.fromRequest(req)
  return { ip: ip_address, userAgent: user_agent }
}

// GET /api/v1/conductors
const list = async (req, res) => {
  const conductors = await conductorsService.list(req.user, req.query)
  return ok(res, { conductors, total: conductors.length })
}

// POST /api/v1/conductors
const create = async (req, res) => {
  const { conductor, invitation_sent } = await conductorsService.create(req.body, req.user, context(req))
  const message = invitation_sent
    ? `Conductor dado de alta. Le enviamos a ${conductor.email} un enlace para elegir su contraseña.`
    : 'Conductor dado de alta, pero no se pudo enviar el email. Reenviá la invitación en unos minutos.'
  return ok(res, { conductor, invitation_sent }, message, 201)
}

// POST /api/v1/conductors/:id/invitation
const resendInvitation = async (req, res) => {
  const result = await conductorsService.resendInvitation(req.params.id, req.user, context(req))
  return ok(res, result, 'Invitación reenviada.')
}

// PATCH /api/v1/conductors/:id
const update = async (req, res) => {
  const conductor = await conductorsService.update(req.params.id, req.body, req.user, context(req))
  return ok(res, { conductor }, 'Datos actualizados.')
}

// PATCH /api/v1/conductors/:id/deactivate
const deactivate = async (req, res) => {
  const { pending_executions } = await conductorsService.deactivate(req.params.id, req.user, context(req))
  const message = pending_executions.length
    ? `Conductor dado de baja. Tenía ${pending_executions.length} salida(s) asignada(s) que hay que reasignar.`
    : 'Conductor dado de baja.'
  return ok(res, { pending_executions }, message)
}

// PATCH /api/v1/conductors/:id/activate
const activate = async (req, res) => {
  const conductor = await conductorsService.activate(req.params.id, req.user, context(req))
  return ok(res, { conductor }, 'Conductor reactivado.')
}

module.exports = { list, create, resendInvitation, update, deactivate, activate }
