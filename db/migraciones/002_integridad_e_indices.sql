-- 002 · Integridad de datos e índices
--
-- 1. Valores permitidos (CHECK) en las columnas de estado, igual que en el frontend.
-- 2. updated_at se actualiza solo en cada UPDATE (antes dependía de la API).
-- 3. Índices para las consultas más frecuentes del panel y del bot.

-- 1. Valores permitidos ------------------------------------------------------

ALTER TABLE area_submissions
  ADD CONSTRAINT area_submissions_status_check
    CHECK (status IN ('pending', 'in_progress', 'resolved', 'completed', 'approved', 'rejected')),
  ADD CONSTRAINT area_submissions_prioridad_check
    CHECK (prioridad IN ('normal', 'alta', 'urgente'));

ALTER TABLE docentes
  ADD CONSTRAINT docentes_estado_check CHECK (estado IN ('activo', 'inactivo', 'licencia'));

-- 2. updated_at automático ---------------------------------------------------

ALTER TABLE docentes
  MODIFY updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6);
ALTER TABLE area_submissions
  MODIFY updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6);
ALTER TABLE chatbot_config
  MODIFY updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6);
ALTER TABLE whatsapp_revisiones
  MODIFY updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6);

-- 3. Índices -----------------------------------------------------------------

-- Lista de reportes: filtro por estado y orden por fecha
CREATE INDEX idx_submissions_status_fecha ON area_submissions (status, created_at);
CREATE INDEX idx_submissions_fecha        ON area_submissions (created_at);
-- Conversaciones de WhatsApp: mensajes de un número en orden
CREATE INDEX idx_whatsapp_eventos_telefono ON whatsapp_eventos (telefono, recibido_at);
-- Notificaciones sin leer de un usuario (reemplaza al índice que solo tenía user_email)
CREATE INDEX idx_notifications_user_read ON notifications (user_email, `read`, created_at);
DROP INDEX idx_notifications_user ON notifications;
