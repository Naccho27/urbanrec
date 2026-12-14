'use strict'

const zonesService = require('../services/zones.service')
const { ok }       = require('../../../shared/utils/responses')

const getAll = async (req, res) => {
  const filters = {
    is_active: req.query.is_active !== undefined
      ? req.query.is_active === 'true'
      : undefined
  }
  const zones = await zonesService.getAll(filters)
  return ok(res, { zones, total: zones.length })
}

// Mapa público: zonas activas sin datos internos
const getAllPublic = async (req, res) => {
  const zones = await zonesService.getAllPublic()
  return ok(res, { zones, total: zones.length })
}

const getById = async (req, res) => {
  const zone = await zonesService.getById(req.params.id)
  return ok(res, { zone })
}

const findByAddress = async (req, res) => {
  const { address } = req.query
  if (!address) {
    return ok(res, { zones: [], coords: null }, 'Dirección requerida')
  }
  const result = await zonesService.findByAddress(address)
  const message = !result.zone
    ? 'La dirección está fuera del área de servicio'
    : result.approximate
      ? 'No encontramos el barrio exacto; este es el más cercano'
      : undefined
  return ok(res, result, message)
}

const create = async (req, res) => {
  const zone = await zonesService.create(req.body, req.user)
  return ok(res, { zone }, 'Zona creada correctamente', 201)
}

const update = async (req, res) => {
  const zone = await zonesService.update(req.params.id, req.body, req.user)
  return ok(res, { zone }, 'Zona actualizada correctamente')
}

const remove = async (req, res) => {
  const result = await zonesService.remove(req.params.id, req.user)
  return ok(res, null, result.message)
}

module.exports = { getAll, getAllPublic, getById, findByAddress, create, update, remove }