'use strict'

const { ok }          = require('../../../shared/utils/responses')
const auditService    = require('../../audit/services/audit.service')
const citizensService = require('../services/citizens.service')

// PATCH /api/v1/citizens/me
const updateMe = async (req, res) => {
  // Solo los campos que llegaron: zone_id null significa "borrar mi barrio"
  const data = {}
  if (req.body.name !== undefined)    data.name = req.body.name
  if (req.body.zone_id !== undefined) data.zone_id = req.body.zone_id

  await citizensService.updateProfile(req.user, data)
  return ok(res, null, 'Datos actualizados')
}

// DELETE /api/v1/citizens/me
const deleteMe = async (req, res) => {
  const { ip_address, user_agent } = auditService.fromRequest(req)
  await citizensService.deleteAccount(req.user, {
    password:  req.body.password,
    ip:        ip_address,
    userAgent: user_agent
  })
  res.clearCookie('accessToken')
  res.clearCookie('refreshToken')
  return ok(res, null, 'Tu cuenta fue dada de baja y se borraron tus datos personales.')
}

module.exports = { updateMe, deleteMe }
