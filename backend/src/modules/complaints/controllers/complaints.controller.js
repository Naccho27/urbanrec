'use strict'

const complaintsService = require('../services/complaints.service')
const auditService      = require('../../audit/services/audit.service')
const { ok }            = require('../../../shared/utils/responses')

// ── Vecino ───────────────────────────────────────────────

// POST /api/v1/complaints
const create = async (req, res) => {
  const { ip_address, user_agent } = auditService.fromRequest(req)
  const complaint = await complaintsService.create(
    { ...req.body, ip: ip_address, userAgent: user_agent },
    req.user
  )
  return ok(res, { complaint }, `Recibimos tu reclamo #${complaint.id}. Te avisamos cuando la Municipalidad lo revise.`, 201)
}

// GET /api/v1/complaints/mine
const getMine = async (req, res) => {
  const complaints = await complaintsService.getMine(req.user)
  return ok(res, { complaints, total: complaints.length })
}

// GET /api/v1/complaints/mine/:id
const getMineById = async (req, res) => {
  const complaint = await complaintsService.getMineById(req.params.id, req.user)
  return ok(res, { complaint })
}

// ── Municipio ────────────────────────────────────────────

// GET /api/v1/complaints
const getAll = async (req, res) => {
  const { status, category, zone_id, from, to, limit, offset } = req.query
  const result = await complaintsService.getAll({ status, category, zone_id, from, to, limit, offset })
  return ok(res, result)
}

// GET /api/v1/complaints/stats
const getStats = async (req, res) => {
  const stats = await complaintsService.getStats({ from: req.query.from, to: req.query.to })
  return ok(res, { stats })
}

// GET /api/v1/complaints/:id
const getById = async (req, res) => {
  const complaint = await complaintsService.getById(req.params.id)
  return ok(res, { complaint })
}

// PATCH /api/v1/complaints/:id/status
const updateStatus = async (req, res) => {
  const { ip_address, user_agent } = auditService.fromRequest(req)
  const complaint = await complaintsService.updateStatus(
    req.params.id,
    { status: req.body.status, response: req.body.response, ip: ip_address, userAgent: user_agent },
    req.user
  )
  return ok(res, { complaint }, 'Reclamo actualizado. Se le avisó al vecino.')
}

module.exports = { create, getMine, getMineById, getAll, getStats, getById, updateStatus }
