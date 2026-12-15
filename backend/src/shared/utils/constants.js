'use strict'

// Constantes operativas del sistema.
// Estados, tipos y valores fijos que se usan
// en múltiples módulos.

const EXECUTION_STATUS = Object.freeze({
  PENDING:      'pending',
  ASSIGNED:     'assigned',
  IN_PROGRESS:  'in_progress',
  PAUSED:       'paused',
  COMPLETED:    'completed',
  CANCELLED:    'cancelled',
  WITH_ISSUES:  'with_issues'
})

const INCIDENT_TYPES = Object.freeze({
  BLOCKED_STREET:    'blocked_street',
  INACCESSIBLE_ZONE: 'inaccessible_zone',
  NO_WASTE:          'no_waste',
  VEHICLE_ISSUE:     'vehicle_issue',
  WEATHER:           'weather',
  OTHER:             'other'
})

// Motivos de pausa (tabla execution_pauses, migración 025)
const PAUSE_REASONS = Object.freeze({
  UNLOADING:      'unloading',
  FUEL:           'fuel',
  REST:           'rest',
  TRAFFIC:        'traffic',
  RETURN_TO_BASE: 'return_to_base',
  OTHER:          'other'
})

const INCIDENT_STATUS = Object.freeze({
  OPEN:       'open',
  REVIEWING:  'reviewing',
  RESOLVED:   'resolved'
})

const SHIFT = Object.freeze({
  MORNING:   'morning',
  AFTERNOON: 'afternoon',
  NIGHT:     'night'
})

const NOTIFICATION_CHANNELS = Object.freeze({
  IN_APP: 'in_app',
  EMAIL:  'email'
})

const NOTIFICATION_TYPES = Object.freeze({
  ROUTE_COMPLETED:    'route_completed',
  ROUTE_DELAYED:      'route_delayed',
  ROUTE_CANCELLED:    'route_cancelled',
  INCIDENT_REPORTED:  'incident_reported',
  INCIDENT_RESOLVED:  'incident_resolved',
  LICENSE_EXPIRING:   'license_expiring',
  GPS_INACTIVITY:     'gps_inactivity',
  ROUTE_NOT_STARTED:  'route_not_started',  // pasó la hora de inicio + tolerancia sin arrancar
  ROUTE_INCOMPLETE:   'route_incomplete',   // finalizó sin recolectar todos los barrios
  SYNC_PENDING:       'sync_pending',
  SERVICE_ALERT:      'service_alert',   // ← aviso público del municipio a ciudadanos
  COMPLAINT_UPDATED:  'complaint_updated',  // al vecino: su reclamo cambió de estado
  COMPLAINTS_CLUSTER: 'complaints_cluster'  // al municipio: varios vecinos reclaman lo mismo
})

// Reclamos de los vecinos (los gestiona solo el municipio)
const COMPLAINT_CATEGORIES = Object.freeze({
  NO_PICKUP:    'no_pickup',     // no pasó el camión
  WASTE_LEFT:   'waste_left',    // quedaron residuos sin levantar
  ILLEGAL_DUMP: 'illegal_dump',  // microbasural
  BULKY_WASTE:  'bulky_waste',   // voluminosos o poda sin retirar
  APP_ISSUE:    'app_issue',     // problema con la app
  OTHER:        'other'
})

const COMPLAINT_STATUS = Object.freeze({
  RECEIVED:  'received',
  REVIEWING: 'reviewing',
  RESOLVED:  'resolved',
  REJECTED:  'rejected'
})

const VISIT_METHOD = Object.freeze({
  AUTO:   'auto',
  MANUAL: 'manual'
})

const AI_SUGGESTION_TYPES = Object.freeze({
  ROUTE_OPTIMIZATION: 'route_optimization',
  DEMAND_PREDICTION:  'demand_prediction'
})

const AI_SUGGESTION_STATUS = Object.freeze({
  PENDING:  'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected'
})

module.exports = {
  EXECUTION_STATUS,
  INCIDENT_TYPES,
  INCIDENT_STATUS,
  PAUSE_REASONS,
  SHIFT,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_TYPES,
  VISIT_METHOD,
  COMPLAINT_CATEGORIES,
  COMPLAINT_STATUS,
  AI_SUGGESTION_TYPES,
  AI_SUGGESTION_STATUS
}