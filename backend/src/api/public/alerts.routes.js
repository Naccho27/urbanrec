'use strict'

const { Router }   = require('express')
const { query }    = require('express-validator')
const asyncWrapper = require('../../shared/middlewares/asyncWrapper')
const validate     = require('../../shared/middlewares/validate.middleware')
const { ok }       = require('../../shared/utils/responses')
const pool         = require('../../config/db')

const router = Router()

// GET /api/v1/public/alerts?zone_id=1
// Sin autenticación — cualquier ciudadano puede ver los avisos activos
// Devuelve los últimos 10 avisos de servicio de las últimas 24 horas
router.get('/',
  query('zone_id').optional().isInt({ min: 1 }).withMessage('zone_id debe ser un número entero positivo').toInt(),
  validate,
  asyncWrapper(async (req, res) => {
    const { zone_id } = req.query

    let sql = `
      SELECT id, title, body, entity_id AS zone_id, sent_at
      FROM notifications
      WHERE type = 'service_alert'
      AND sent_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
      AND user_id IS NULL
    `
    const params = []

    // Avisos del barrio más los generales (sin barrio, para toda la
    // ciudad). Antes con zone_id se perdían los avisos generales.
    if (zone_id) {
      sql += ' AND (entity_id = ? OR entity_id IS NULL)'
      params.push(zone_id)
    }

    sql += ' ORDER BY sent_at DESC LIMIT 10'

    const [alerts] = await pool.execute(sql, params)
    return ok(res, { alerts, total: alerts.length })
  })
)

module.exports = router