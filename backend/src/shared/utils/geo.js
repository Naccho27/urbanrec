'use strict'

const axios = require('axios')

// Calcula la distancia en metros entre dos puntos GPS
// usando la fórmula de Haversine.
// Se usa en tracking.service.js para detectar proximidad
// entre el camión y el centroide de una zona.
//
// Parámetros:
// lat1, lng1 → coordenadas del punto A (camión)
// lat2, lng2 → coordenadas del punto B (centroide de zona)
// Retorna: distancia en metros

const haversineDistance = (lat1, lng1, lat2, lng2) => {
  const R    = 6371000                    // radio de la Tierra en metros
  const toRad = deg => deg * Math.PI / 180

  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) *
    Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) ** 2

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))

  return R * c   // distancia en metros
}

// ── Búsqueda de direcciones con Nominatim ────────────────
// Nominatim es el servicio gratuito de OpenStreetMap y tiene reglas de
// uso (https://operations.osmfoundation.org/policies/nominatim/):
//   - como máximo 1 consulta por segundo
//   - un User-Agent que identifique a la aplicación (con un contacto)
//   - guardar los resultados en vez de repetir la misma consulta
//   - nada de autocompletar mientras el usuario escribe (eso lo cumple el
//     frontend: busca recién al apretar "Buscar")
// Si no se respetan, OpenStreetMap bloquea la IP del servidor.

const NOMINATIM_URL       = 'https://nominatim.openstreetmap.org/search'
const GEOCODE_TTL_SEC     = 30 * 24 * 3600   // una dirección no se mueve: 30 días
const GEOCODE_MISS_TTL    = 24 * 3600        // "no existe" se recuerda 1 día
const NOMINATIM_GAP_MS    = 1000             // 1 consulta por segundo
const NOMINATIM_MAX_WAIT  = 10000            // más espera que esto: se rechaza
const NOMINATIM_TIMEOUT   = 8000

// Turnos para Nominatim: cada consulta reserva el siguiente segundo libre.
// Vale para un solo proceso de Node, que es como corre UrbanRec; con
// varios procesos habría que llevar el turno en Redis.
let nextSlotAt = 0

const waitForNominatimTurn = async () => {
  const now  = Date.now()
  const slot = Math.max(now, nextSlotAt)
  if (slot - now > NOMINATIM_MAX_WAIT) {
    throw Object.assign(
      new Error('Hay muchas búsquedas en este momento. Probá de nuevo en unos segundos'),
      { statusCode: 503 }
    )
  }
  nextSlotAt = slot + NOMINATIM_GAP_MS
  if (slot > now) await new Promise(resolve => setTimeout(resolve, slot - now))
}

// Solo para los tests: libera los turnos reservados
const resetNominatimTurns = () => { nextSlotAt = 0 }

// Misma dirección escrita de distintas formas → misma clave de caché
const normalizeAddress = (address) =>
  String(address).trim().toLowerCase().replace(/\s+/g, ' ')

const userAgent = () => {
  const contact = process.env.NOMINATIM_EMAIL || process.env.CLIENT_URL || 'sin contacto'
  return `UrbanRec/1.0 (${contact})`
}

// Convierte una dirección en texto a coordenadas GPS
// usando Nominatim (OpenStreetMap).
// Se usa en zones.service.js para búsqueda por dirección.
//
// Parámetros:
// address → string con la dirección a geocodificar
// Retorna: { lat, lng, displayName } o null si no encuentra
// Si Nominatim no responde lanza un error 503 (antes devolvía null y el
// vecino leía "no se encontró la dirección" aunque la dirección existiera)

const geocodeAddress = async (address) => {
  // require acá para que los tests que solo usan las funciones de
  // geometría no necesiten Redis
  const cache = require('../services/cache.service')
  const key   = `geocode:${normalizeAddress(address)}`

  const cached = await cache.get(key)
  if (cached) return cached.notFound ? null : cached

  await waitForNominatimTurn()

  let response
  try {
    response = await axios.get(NOMINATIM_URL, {
      params: {
        q:              `${address}, Villa María, Córdoba, Argentina`,
        format:         'json',
        limit:          1,
        addressdetails: 1,
        countrycodes:   'ar'
      },
      headers: {
        // Nominatim requiere un User-Agent identificatorio
        'User-Agent': userAgent()
      },
      timeout: NOMINATIM_TIMEOUT
    })
  } catch (err) {
    throw Object.assign(
      new Error('El buscador de direcciones no responde. Probá de nuevo en un rato'),
      { statusCode: 503 }
    )
  }

  if (!response.data || response.data.length === 0) {
    await cache.set(key, { notFound: true }, GEOCODE_MISS_TTL)
    return null
  }

  const result = response.data[0]
  const found = {
    lat:         parseFloat(result.lat),
    lng:         parseFloat(result.lon),
    displayName: result.display_name
  }
  await cache.set(key, found, GEOCODE_TTL_SEC)
  return found
}

// Calcula el centroide de un polígono GeoJSON.
// Se usa en zones.service.js al crear una zona
// para guardar center_lat y center_lng.
//
// Parámetros:
// geojson → objeto GeoJSON con type: 'Polygon' o 'MultiPolygon'
// Retorna: { lat, lng }
// En un MultiPolygon usa el primer polígono (antes tomaba un anillo
// como si fuera un punto y devolvía NaN)

const calculateCentroid = (geojson) => {
  const coords = geojson.type === 'MultiPolygon'
    ? geojson.coordinates[0][0]   // primer anillo del primer polígono
    : geojson.coordinates[0]      // primer anillo del polígono

  const lat = coords.reduce((sum, c) => sum + c[1], 0) / coords.length
  const lng = coords.reduce((sum, c) => sum + c[0], 0) / coords.length

  return { lat, lng }
}

// ── ¿En qué barrio cae un punto? ─────────────────────────
// Se mira si el punto está DENTRO del contorno del barrio (antes se
// elegía el centro más cercano, y una casa en el borde de un barrio
// grande podía quedar en el barrio de al lado).
//
// Método del rayo: desde el punto se traza una línea hacia un costado y
// se cuentan los bordes del polígono que cruza. Impar = adentro, par =
// afuera. Es el algoritmo clásico, sin librerías, y es el mismo que usa
// el frontend en lib/geo.js para detectar el barrio en el teléfono.
// GeoJSON guarda las coordenadas como [longitud, latitud].

const pointInRing = (lng, lat, ring) => {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    const crosses = (yi > lat) !== (yj > lat) &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    if (crosses) inside = !inside
  }
  return inside
}

// Un polígono es un anillo exterior y, opcionalmente, huecos: el punto
// tiene que estar dentro del exterior y fuera de todos los huecos
const pointInPolygonRings = (lng, lat, rings) =>
  pointInRing(lng, lat, rings[0]) &&
  !rings.slice(1).some(hole => pointInRing(lng, lat, hole))

const pointInGeojson = (lat, lng, geojson) => {
  if (!geojson || !Array.isArray(geojson.coordinates)) return false
  if (geojson.type === 'Polygon') return pointInPolygonRings(lng, lat, geojson.coordinates)
  if (geojson.type === 'MultiPolygon') {
    return geojson.coordinates.some(rings => pointInPolygonRings(lng, lat, rings))
  }
  return false
}

// Más lejos que esto del centro del barrio más cercano, se considera que
// la dirección está fuera del área de servicio
const NEAREST_ZONE_MAX_M = 3000

// Devuelve el barrio que contiene el punto. Si no cae en ninguno (un
// hueco entre contornos o el borde de la ciudad), el más cercano marcado
// como aproximado, para que la pantalla lo diga. Si está muy lejos de
// todos, null.
// zones: [{ id, name, geojson, center_lat, center_lng, ... }]
const findZoneForPoint = (lat, lng, zones) => {
  const parse = (g) => (typeof g === 'string' ? JSON.parse(g) : g)

  const inside = zones.find(z => pointInGeojson(lat, lng, parse(z.geojson)))
  if (inside) return { zone: inside, approximate: false }

  let nearest = null
  let best    = Infinity
  for (const z of zones) {
    const d = haversineDistance(lat, lng, Number(z.center_lat), Number(z.center_lng))
    if (d < best) { best = d; nearest = z }
  }
  if (!nearest || best > NEAREST_ZONE_MAX_M) return null
  return { zone: nearest, approximate: true, distance_m: Math.round(best) }
}

// ── Trazados GPS livianos ────────────────────────────────
// Un recorrido manda un punto por minuto (o más): para dibujarlo en el
// mapa del vecino alcanza con un punto cada tantos metros. Se conserva
// el primero y el último, y si aun así quedan demasiados se toma uno
// cada N para no superar el máximo.
const simplifyTrack = (points, minMeters = 25, maxPoints = 1500) => {
  if (points.length <= 2) return points.slice()

  const kept = [points[0]]
  for (let i = 1; i < points.length - 1; i++) {
    const last = kept[kept.length - 1]
    if (haversineDistance(last.lat, last.lng, points[i].lat, points[i].lng) >= minMeters) {
      kept.push(points[i])
    }
  }
  kept.push(points[points.length - 1])

  if (kept.length <= maxPoints) return kept
  const step = Math.ceil(kept.length / maxPoints)
  const thinned = kept.filter((_, i) => i % step === 0)
  if (thinned[thinned.length - 1] !== kept[kept.length - 1]) thinned.push(kept[kept.length - 1])
  return thinned
}

module.exports = {
  haversineDistance,
  geocodeAddress,
  calculateCentroid,
  pointInGeojson,
  findZoneForPoint,
  simplifyTrack,
  normalizeAddress,
  resetNominatimTurns,
  NEAREST_ZONE_MAX_M
}
