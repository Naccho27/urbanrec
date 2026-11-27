'use strict'

const nodemailer = require('nodemailer')
const logger     = require('../../../shared/utils/logger')

// Crear transporter — en producción se configura con SMTP real en .env
// En desarrollo, si no hay SMTP configurado, se usa Ethereal: un
// servicio de prueba de nodemailer que recibe los mails sin entregarlos
// y da un enlace para verlos en el navegador. No hace falta crear
// ninguna cuenta ni instalar nada.
let transporter
let usingEthereal = false

const isDev = () => process.env.NODE_ENV !== 'production'

const getTransporter = async () => {
  if (transporter) return transporter

  if (process.env.SMTP_USER) {
    transporter = nodemailer.createTransport({
      host:   process.env.SMTP_HOST   || 'smtp.gmail.com',
      port:   parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    })
    return transporter
  }

  if (isDev()) {
    // Cuenta de prueba nueva en cada arranque del servidor
    const account = await nodemailer.createTestAccount()
    transporter = nodemailer.createTransport({
      host:   account.smtp.host,
      port:   account.smtp.port,
      secure: account.smtp.secure,
      auth:   { user: account.user, pass: account.pass }
    })
    usingEthereal = true
    logger.info('Email de desarrollo: usando Ethereal (los mails no se entregan, se ven por enlace)')
    return transporter
  }

  return null
}

const sendEmail = async ({ to, subject, html, text }) => {
  try {
    const t = await getTransporter()

    if (!t) {
      // Producción sin SMTP: se registra el problema, nunca el contenido
      // (puede tener enlaces de recuperación)
      logger.error(`Email NO enviado (falta configurar SMTP): ${subject}`)
      return false
    }

    const info = await t.sendMail({
      from:    process.env.SMTP_FROM || `"UrbanRec - Villa María" <${process.env.SMTP_USER || 'no-reply@urbanrec.test'}>`,
      to,
      subject,
      html,
      text
    })

    if (usingEthereal) {
      logger.info(`[EMAIL DE PRUEBA] Para: ${to} | ${subject} | Ver: ${nodemailer.getTestMessageUrl(info)}`)
    } else {
      logger.info(`Email enviado: ${info.messageId}`)
    }
    return true
  } catch (err) {
    // Sin internet en desarrollo (Ethereal no responde): se muestra el
    // texto en la consola para poder seguir probando
    if (isDev()) {
      logger.warn(`[EMAIL SIMULADO] No se pudo enviar (${err.message}). Para: ${to} | ${subject}\n${text}`)
    } else {
      logger.error(`Error enviando email a ${to}: ${err.message}`)
    }
    return false
  }
}

module.exports = { sendEmail }
