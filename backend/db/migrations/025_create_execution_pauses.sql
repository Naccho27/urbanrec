-- ================================================================
-- 025_create_execution_pauses.sql
-- Pausas de cada salida, con su motivo
--
-- Antes una salida solo guardaba la hora de la última pausa
-- (route_executions.paused_at): no se sabía cuántas pausas hubo, por
-- qué ni cuánto duraron, y una salida pausada no se podía reanudar.
-- Ahora cada pausa es una fila: el conductor elige el motivo con un
-- toque y, con el camión detenido, puede sumar un detalle escrito.
--
-- Una salida tiene como máximo una pausa abierta (resumed_at NULL);
-- lo controla tracking.service dentro de una transacción.
-- ================================================================

USE residuos_urbanos;

CREATE TABLE execution_pauses (

  id              INT UNSIGNED    AUTO_INCREMENT PRIMARY KEY  COMMENT 'Identificador único de la pausa',

  execution_id    INT UNSIGNED    NOT NULL                    COMMENT 'Salida que se pausó',
  conductor_id    INT UNSIGNED    NOT NULL                    COMMENT 'Conductor que pausó (el asignado a la salida)',

  reason          ENUM(
                    'unloading',       -- descarga (camión lleno, va al Centro de Gestión Ambiental)
                    'fuel',            -- carga de combustible
                    'rest',            -- descanso o comida del personal
                    'traffic',         -- espera en el tránsito (corte, evento, embotellamiento)
                    'return_to_base',  -- vuelta a la base de la empresa
                    'other'            -- otro motivo
                  ) NOT NULL                                  COMMENT 'Motivo elegido por el conductor con un toque',

  note            VARCHAR(500)    NULL                        COMMENT 'Detalle opcional, escrito con el camión detenido',

  paused_at       TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'Inicio de la pausa',
  resumed_at      TIMESTAMP       NULL                        COMMENT 'Fin de la pausa (reanudó o terminó la salida). NULL mientras sigue en pausa',

  created_at      TIMESTAMP       DEFAULT CURRENT_TIMESTAMP  COMMENT 'Fecha de creación del registro',
  updated_at      TIMESTAMP       DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'Fecha de última modificación',

  FOREIGN KEY (execution_id)
    REFERENCES route_executions(id)
    ON DELETE RESTRICT,

  FOREIGN KEY (conductor_id)
    REFERENCES users(id)
    ON DELETE RESTRICT,

  -- Pausas de una salida en orden y la pausa abierta
  INDEX idx_execution_paused (execution_id, paused_at),
  -- Reportes por motivo
  INDEX idx_reason (reason)

) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci
  COMMENT='Pausas de cada salida con su motivo y duración';

-- Verificación
DESCRIBE execution_pauses;
