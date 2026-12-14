-- ================================================================
-- 024_add_route_points.sql
-- Punto de salida y punto de descarga de los recorridos
--
-- La optimización del orden de barrios (OR-Tools, ai-service) arma el
-- camino desde donde sale el camión hasta donde descarga:
--   - salida: la base de la empresa
--   - descarga: el Centro de Gestión Ambiental Villa María – Villa Nueva
--     (CGA), donde se descargan los residuos al terminar
--
-- [SUPUESTO] Las coordenadas iniciales son aproximadas (las mismas que
-- usa el generador de historial). La dirección de la base no está
-- confirmada en fuentes públicas y el CGA está en un predio de 30 ha
-- sobre el acceso desde la Ruta Provincial N.º 2. El administrador las
-- corrige desde el panel (PATCH /api/v1/settings/:key).
--
-- [SUPUESTO] Una sola descarga por salida: si el camión se llena a
-- mitad de recorrido, va al CGA y vuelve, eso no se modela.
-- ================================================================

USE residuos_urbanos;

INSERT INTO system_settings (`key`, value, type, description) VALUES
(
  'route_start_point',
  '{"name":"Base de la empresa","lat":-32.4240,"lng":-63.2050}',
  'json',
  'Punto desde el que sale el camión al empezar un recorrido (base de la empresa). Formato: {"name","lat","lng"}. La optimización del orden de barrios arma el camino desde acá. Coordenadas iniciales aproximadas: corregir con la ubicación real'
),
(
  'route_end_point',
  '{"name":"Centro de Gestión Ambiental","lat":-32.4480,"lng":-63.1820}',
  'json',
  'Punto donde el camión descarga al terminar el recorrido (Centro de Gestión Ambiental Villa María – Villa Nueva). Formato: {"name","lat","lng"}. La optimización del orden de barrios arma el camino hasta acá. Coordenadas iniciales aproximadas: corregir con la ubicación real'
);

-- Verificación
SELECT `key`, value FROM system_settings WHERE `key` IN ('route_start_point', 'route_end_point');
