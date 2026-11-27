-- ================================================================
-- 020_create_complaints.sql
-- Reclamos ciudadanos
--
-- Un vecino con cuenta confirmada reporta un problema del servicio en
-- su barrio y sigue el estado de su reclamo. Solo los gestiona el
-- municipio, que es quien fiscaliza el servicio; Cotreco no los ve.
--
-- Lo que distingue a estos reclamos es que se contrastan con los datos
-- del propio sistema: si un vecino dice que el camión no pasó un día,
-- el municipio ve si ese día había servicio en el barrio y si el GPS
-- registró la visita (zone_visits). El reclamo pasa a ser evidencia.
--
-- Separado de incidents a propósito: un incidente lo reporta un
-- conductor durante un recorrido; un reclamo lo hace un vecino, puede
-- no estar ligado a ningún recorrido y tiene su propio circuito.
-- ================================================================

USE residuos_urbanos;

CREATE TABLE complaints (
  id                 INT UNSIGNED  AUTO_INCREMENT PRIMARY KEY  COMMENT 'Número de reclamo',
  user_id            INT UNSIGNED  NOT NULL                    COMMENT 'Ciudadano que lo hizo. Si da de baja su cuenta, el usuario queda anonimizado y el reclamo se conserva',
  zone_id            INT UNSIGNED  NOT NULL                    COMMENT 'Barrio donde ocurrió',

  category           ENUM(
                       'no_pickup',
                       'waste_left',
                       'illegal_dump',
                       'bulky_waste',
                       'app_issue',
                       'other'
                     ) NOT NULL                               COMMENT 'no_pickup: no pasó el camión | waste_left: quedaron residuos sin levantar | illegal_dump: microbasural | bulky_waste: voluminosos o poda sin retirar | app_issue: problema con la app | other: otro',

  description        VARCHAR(1000) NULL                        COMMENT 'Detalle escrito por el vecino (opcional)',
  location_reference VARCHAR(200)  NULL                        COMMENT 'Referencia opcional del lugar (ej: "esquina de Mendoza y Corrientes"). Nunca se pide el domicilio',
  latitude           DECIMAL(10,7) NULL                        COMMENT 'Punto marcado en el mapa (opcional)',
  longitude          DECIMAL(10,7) NULL                        COMMENT 'Punto marcado en el mapa (opcional)',
  occurred_on        DATE          NOT NULL                    COMMENT 'Día en que ocurrió el problema. Para "no pasó el camión", el día del servicio',

  status             ENUM(
                       'received',
                       'reviewing',
                       'resolved',
                       'rejected'
                     ) NOT NULL DEFAULT 'received'           COMMENT 'received: recibido | reviewing: en revisión | resolved: resuelto | rejected: desestimado (con motivo)',

  municipal_response VARCHAR(1000) NULL                        COMMENT 'Respuesta del municipio que ve el vecino. Obligatoria al resolver o desestimar',
  reviewed_by        INT UNSIGNED  NULL                        COMMENT 'Usuario municipal que hizo el último cambio de estado',
  closed_at          TIMESTAMP     NULL                        COMMENT 'Cuándo se resolvió o desestimó',

  created_at         TIMESTAMP     DEFAULT CURRENT_TIMESTAMP   COMMENT 'Cuándo se hizo el reclamo',
  updated_at         TIMESTAMP     DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'Último cambio',

  -- Reclamos parecidos (mismo barrio, tipo y día) para agruparlos
  INDEX idx_similar     (zone_id, category, occurred_on),
  INDEX idx_status      (status, created_at),
  INDEX idx_user        (user_id, created_at),

  -- RESTRICT: un usuario no se borra mientras tenga reclamos (se anonimiza)
  FOREIGN KEY (user_id)     REFERENCES users(id) ON DELETE RESTRICT,
  -- RESTRICT: un barrio con reclamos no se borra (se desactiva)
  FOREIGN KEY (zone_id)     REFERENCES zones(id) ON DELETE RESTRICT,
  FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL

) COMMENT = 'Reclamos de los vecinos sobre el servicio de recolección. Solo los gestiona el municipio';

-- Verificación
DESCRIBE complaints;
