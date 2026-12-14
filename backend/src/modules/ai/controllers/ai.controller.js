'use strict'

const aiService = require('../services/ai.service')
const { ok, fail } = require('../../../shared/utils/responses')

// POST /api/v1/ai/optimize/:routeId
// Si el orden actual ya es el mejor no se crea sugerencia (200 con
// suggestion: null y el resultado del análisis)
const optimize = async (req, res) => {
  const { suggestion, result } = await aiService.optimizeRoute(
    req.params.routeId,
    req.user.id
  )
  if (!suggestion) {
    return ok(res, { suggestion: null, result }, result.summary)
  }
  return ok(res, { suggestion, result }, 'Sugerencia de orden generada', 201)
}

// POST /api/v1/ai/predict/:zoneId
const predict = async (req, res) => {
  const suggestion = await aiService.predictDemand(
    req.params.zoneId,
    req.user.id
  )
  return ok(res, { suggestion }, 'Análisis de predicción generado', 201)
}

// GET /api/v1/ai/suggestions
const getSuggestions = async (req, res) => {
  const filters = {
    type:                req.query.type                || undefined,
    status:              req.query.status              || undefined,
    collection_route_id: req.query.route_id            || undefined,
    zone_id:             req.query.zone_id             || undefined
  }
  const suggestions = await aiService.getSuggestions(filters)
  return ok(res, { suggestions, total: suggestions.length })
}

// GET /api/v1/ai/suggestions/:id
const getSuggestionById = async (req, res) => {
  const suggestion = await aiService.getSuggestionById(req.params.id)
  if (!suggestion) {
    // Antes respondía 200 con data null
    return fail(res, 'Sugerencia no encontrada', 404)
  }
  return ok(res, { suggestion })
}

// PATCH /api/v1/ai/suggestions/:id/review
const review = async (req, res) => {
  const suggestion = await aiService.reviewSuggestion(
    req.params.id,
    req.body,
    req.user
  )
  return ok(res, { suggestion },
    req.body.status === 'approved'
      ? (suggestion.type === 'route_optimization'
          ? 'Sugerencia aprobada: el recorrido ya usa el orden nuevo'
          : 'Sugerencia aprobada correctamente')
      : 'Sugerencia rechazada'
  )
}

module.exports = { optimize, predict, getSuggestions, getSuggestionById, review }