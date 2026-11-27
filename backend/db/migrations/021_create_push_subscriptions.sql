-- ================================================================
-- 021_create_push_subscriptions.sql
-- Notificaciones push para vecinos (sin cuenta)
--
-- El vecino activa los avisos desde el navegador o la app instalada
-- (PWA) eligiendo su barrio. No hace falta crear una cuenta: el
-- navegador entrega una "suscripción" (una dirección del servicio push
-- de Google, Mozilla, Apple o Microsoft más dos claves de cifrado) y el
-- sistema la guarda junto al barrio. No se guarda nombre, email,
-- domicilio ni ningún dato que identifique a la persona.
--
-- Avisos:
--   reminder     → "Ya podés sacar los residuos": X minutos antes de
--                  que empiece el servicio en el barrio (parámetro
--                  waste_out_lead_min, que define el municipio).
--   approaching  → "El camión se acerca": cuando arranca el recorrido
--                  (si el barrio es el primero) o cuando termina el
--                  barrio anterior según el orden de visita.
--   service_alert→ Avisos del municipio para el barrio o toda la ciudad.
-- ================================================================

USE residuos_urbanos;

CREATE TABLE push_subscriptions (
  id                  INT UNSIGNED  AUTO_INCREMENT PRIMARY KEY  COMMENT 'Identificador interno',

  -- ── Suscripción del navegador ────────────────────────
  endpoint            VARCHAR(1000) NOT NULL                    COMMENT 'Dirección del servicio push del navegador. Funciona como una llave: quien la tiene puede mandar avisos a ese dispositivo, por eso nunca se devuelve en la API',
  endpoint_hash       CHAR(64)      NOT NULL                    COMMENT 'SHA-256 del endpoint. Permite buscar y evitar duplicados con un índice corto (el endpoint es demasiado largo para un UNIQUE)',
  p256dh              VARCHAR(255)  NOT NULL                    COMMENT 'Clave pública del navegador para cifrar el contenido del aviso',
  auth                VARCHAR(64)   NOT NULL                    COMMENT 'Secreto de autenticación del navegador para el cifrado',

  -- ── Qué quiere recibir ───────────────────────────────
  zone_id             INT UNSIGNED  NOT NULL                    COMMENT 'Barrio elegido por el vecino',
  notify_reminder     BOOLEAN       NOT NULL DEFAULT TRUE       COMMENT 'Recordatorio para sacar los residuos',
  notify_approaching  BOOLEAN       NOT NULL DEFAULT TRUE       COMMENT 'Aviso de que el camión se acerca al barrio',
  notify_alerts       BOOLEAN       NOT NULL DEFAULT TRUE       COMMENT 'Avisos de servicio del municipio',

  -- ── Estado ───────────────────────────────────────────
  last_success_at     TIMESTAMP     NULL                        COMMENT 'Último aviso entregado al servicio push',
  failure_count       TINYINT UNSIGNED NOT NULL DEFAULT 0       COMMENT 'Fallos seguidos. Si el servicio push responde que la suscripción ya no existe (404/410) se borra enseguida; con otros errores se borra al llegar a 5',
  created_at          TIMESTAMP     DEFAULT CURRENT_TIMESTAMP   COMMENT 'Cuándo activó los avisos',
  updated_at          TIMESTAMP     DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'Último cambio de barrio o preferencias',

  UNIQUE INDEX uq_endpoint (endpoint_hash),
  INDEX idx_zone           (zone_id),

  -- Si se borra un barrio, sus suscripciones dejan de tener sentido
  FOREIGN KEY (zone_id) REFERENCES zones(id) ON DELETE CASCADE

) COMMENT = 'Suscripciones push de vecinos por barrio. Sin datos personales';

-- ── Registro de envíos ───────────────────────────────────
-- Garantiza que cada aviso se mande una sola vez aunque el proceso que
-- lo dispara corra cada minuto o el GPS repita un evento: la clave única
-- hace que un segundo intento no inserte nada (INSERT IGNORE).
-- También sirve como evidencia: cuántos vecinos recibieron cada aviso.
CREATE TABLE push_dispatches (
  id            INT UNSIGNED  AUTO_INCREMENT PRIMARY KEY  COMMENT 'Identificador del envío',
  kind          ENUM(
                  'reminder',
                  'approaching',
                  'service_alert'
                ) NOT NULL                                 COMMENT 'Tipo de aviso',
  ref_id        INT UNSIGNED  NOT NULL                    COMMENT 'reminder: id del cronograma | approaching: id de la ejecución | service_alert: id del aviso en notifications',
  zone_id       INT UNSIGNED  NOT NULL DEFAULT 0          COMMENT 'Barrio destinatario. 0 = toda la ciudad (aviso general)',
  service_date  DATE          NOT NULL                    COMMENT 'Día del servicio al que corresponde el aviso',
  recipients    INT UNSIGNED  NOT NULL DEFAULT 0          COMMENT 'Suscripciones a las que se entregó',
  failed        INT UNSIGNED  NOT NULL DEFAULT 0          COMMENT 'Suscripciones que fallaron',
  created_at    TIMESTAMP     DEFAULT CURRENT_TIMESTAMP   COMMENT 'Cuándo se mandó',

  UNIQUE INDEX uq_dispatch (kind, ref_id, zone_id, service_date),
  INDEX idx_created        (created_at)

) COMMENT = 'Avisos push enviados. Evita duplicados y deja registro de cuántos vecinos los recibieron';

-- ── Parámetros nuevos ────────────────────────────────────
INSERT INTO system_settings (`key`, value, type, description) VALUES
(
  'waste_out_lead_min',
  '60',
  'number',
  'Minutos antes del inicio del servicio desde los que el vecino puede sacar los residuos. La Ordenanza 7.599/2020 no fija una hora, así que la define el municipio: cuanto más corto, menos tiempo pasan las bolsas en la vereda. A esa hora se manda el recordatorio push'
);

-- Verificación
DESCRIBE push_subscriptions;
DESCRIBE push_dispatches;
SELECT `key`, value FROM system_settings WHERE `key` = 'waste_out_lead_min';
