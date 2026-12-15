-- ================================================================
-- 026_add_pause_to_gps_tracking.sql
-- Posición del camión también durante las pausas
--
-- Antes, con la salida en pausa el backend rechazaba los puntos GPS:
-- si el camión iba a descargar al Centro de Gestión Ambiental o volvía a
-- la base, ese tramo no quedaba registrado y el municipio no podía
-- reconstruirlo para un reclamo o una auditoría.
--
-- Ahora se guardan, marcados con la pausa en la que se tomaron:
--   - el municipio y la empresa los ven (historial y mapa en vivo)
--   - NO cuentan para confirmar barrios visitados
--   - NO se muestran al vecino (ni la posición ni el trazado): durante un
--     descanso, dónde para el conductor no es información pública
-- ================================================================

USE residuos_urbanos;

ALTER TABLE gps_tracking
  ADD COLUMN pause_id INT UNSIGNED NULL
    COMMENT 'Pausa durante la que se tomó el punto. NULL = recorrido en curso'
    AFTER execution_id,
  ADD CONSTRAINT fk_gps_pause
    FOREIGN KEY (pause_id) REFERENCES execution_pauses(id)
    ON DELETE SET NULL,
  ADD INDEX idx_pause (pause_id);

-- Verificación
SHOW COLUMNS FROM gps_tracking LIKE 'pause_id';
