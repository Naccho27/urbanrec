-- ================================================================
-- 022_unique_execution_per_day.sql
-- Una sola salida por cronograma y por día
--
-- Antes se podían crear dos o más salidas para el mismo cronograma el
-- mismo día (por ejemplo, el operador apretaba dos veces "asignar"). Eso
-- duplicaba las estadísticas de cumplimiento, los reclamos veían dos
-- salidas para un mismo servicio y el aviso "el camión se acerca" podía
-- salir dos veces.
--
-- El índice único lo garantiza en la base, aunque dos pedidos lleguen
-- al mismo tiempo. El backend además lo controla antes y responde con
-- un mensaje claro (409) indicando cuál es la salida que ya existe.
--
-- Si esta migración falla con "Duplicate entry", hay salidas repetidas
-- cargadas. Para verlas:
--
--   SELECT schedule_id, execution_date, COUNT(*) AS cantidad,
--          GROUP_CONCAT(id ORDER BY id) AS ids
--   FROM route_executions
--   GROUP BY schedule_id, execution_date
--   HAVING COUNT(*) > 1;
--
-- Hay que dejar una sola por día (la que tenga GPS y visitas) y volver
-- a correr las migraciones.
-- ================================================================

USE residuos_urbanos;

ALTER TABLE route_executions
  ADD UNIQUE INDEX uq_schedule_date (schedule_id, execution_date)
    COMMENT 'Una sola salida por cronograma y por día. También acelera la búsqueda de la salida de un servicio (reclamos, seguimiento público, recordatorios)';

-- El índice simple por cronograma queda cubierto por el único (empieza
-- por schedule_id), así que se elimina para no mantener dos índices
ALTER TABLE route_executions
  DROP INDEX idx_schedule;

-- Verificación
SHOW INDEX FROM route_executions WHERE Key_name IN ('uq_schedule_date', 'idx_schedule');
