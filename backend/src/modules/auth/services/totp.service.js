'use strict'

const { authenticator } = require('otplib')
const QRCode            = require('qrcode')
const crypto            = require('crypto')
const { totp }          = require('../../../config/env')

// Configuración de otplib
// window: acepta códigos del período anterior/siguiente
// para tolerancia de desfase de reloj
// acepta hasta 4 períodos (acepta códigos de hasta 2 minutos de diferencia)
// volver 1 en produccion
//
// Ya no hace falta acordarse de cambiarlo: en producción es 1 (el código
// del período anterior, el actual y el siguiente, ±30 s) y en desarrollo
// sigue en 4 para probar con relojes desfasados.
authenticator.options = {
  window: process.env.NODE_ENV === 'production' ? 1 : 4
}

// Algoritmo y clave para encriptar el secret TOTP
// antes de guardarlo en la DB
//
// Formato actual (v2): AES-256-GCM. Además de cifrar, agrega una etiqueta
// de autenticación: si alguien modifica el valor guardado en la base, el
// descifrado falla en vez de devolver un secret alterado. La clave son
// los 32 bytes del SHA-256 de TOTP_ENCRYPTION_KEY (que debe tener al
// menos 32 caracteres, lo controla config/env.js).
//
// Formato anterior (sin prefijo): AES-256-CBC sin autenticación y con la
// clave rellenada con espacios si era corta. Se sigue pudiendo leer, y
// cada secret se vuelve a cifrar en v2 la próxima vez que su usuario
// inicia sesión con el 2FA (upgradeEncryption).
const ALGORITHM     = 'aes-256-gcm'
const KEY_BUFFER    = crypto.createHash('sha256').update(totp.encryptionKey).digest()
const LEGACY_KEY    = Buffer.from(totp.encryptionKey.padEnd(32).slice(0, 32))
const VERSION_V2    = 'v2'

// Encripta el secret TOTP con AES-256-GCM
// antes de guardarlo en la columna totp_secret de users
const encryptSecret = (secret) => {
  const iv         = crypto.randomBytes(12)   // 12 bytes: tamaño recomendado para GCM
  const cipher     = crypto.createCipheriv(ALGORITHM, KEY_BUFFER, iv)
  const encrypted  = Buffer.concat([
    cipher.update(secret, 'utf8'),
    cipher.final()
  ])
  const tag = cipher.getAuthTag()
  // Guardamos versión + iv + etiqueta + cifrado en hex, separados por ':'
  return `${VERSION_V2}:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`
}

// Desencripta el secret almacenado en la DB (formato actual o anterior)
const decryptSecret = (encryptedData) => {
  if (encryptedData.startsWith(`${VERSION_V2}:`)) {
    const [, ivHex, tagHex, encryptedHex] = encryptedData.split(':')
    const decipher = crypto.createDecipheriv(ALGORITHM, KEY_BUFFER, Buffer.from(ivHex, 'hex'))
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
    return Buffer.concat([
      decipher.update(Buffer.from(encryptedHex, 'hex')),
      decipher.final()
    ]).toString('utf8')
  }

  // Formato anterior (AES-256-CBC)
  const [ivHex, encryptedHex] = encryptedData.split(':')
  const iv        = Buffer.from(ivHex, 'hex')
  const encrypted = Buffer.from(encryptedHex, 'hex')
  const decipher  = crypto.createDecipheriv('aes-256-cbc', LEGACY_KEY, iv)
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final()
  ])
  return decrypted.toString('utf8')
}

// Si el secret está en el formato anterior, lo devuelve cifrado en v2;
// si ya está en v2, lo devuelve igual
const upgradeEncryption = (encryptedData) =>
  encryptedData.startsWith(`${VERSION_V2}:`) ? encryptedData : encryptSecret(decryptSecret(encryptedData))

// Genera un secret TOTP único para el usuario
const generateSecret = (userEmail) => {
  return authenticator.generateSecret()
}

// Genera el QR en base64 para mostrar en el frontend
// El usuario lo escanea con Google Authenticator o Authy
const generateQR = async (secret, userEmail) => {
  const otpAuthUrl = authenticator.keyuri(
    userEmail,
    'Residuos Urbanos Villa María',
    secret
  )
  // Retorna el QR como string base64 para enviarlo al frontend
  return QRCode.toDataURL(otpAuthUrl)
}

// Verifica si el código de 6 dígitos ingresado por el usuario
// coincide con el secret almacenado
// Retorna true si es válido, false si no
const verifyTotpToken = (encryptedSecret, token) => {
  try {
    const secret = decryptSecret(encryptedSecret)

    // Depuración: solo en desarrollo. Muestra el código recibido, el que
    // espera el servidor y la hora, para detectar desfasajes de reloj.
    // El secret NO se imprime: con él cualquiera puede generar códigos
    // válidos para siempre (los códigos, en cambio, vencen en 30 s).
    if (process.env.NODE_ENV === 'development') {
      console.log('Token recibido:', token)
      console.log('Token esperado por el servidor:', authenticator.generate(secret))
      console.log('Hora del servidor:', new Date().toISOString())
    }

    return authenticator.verify({ token, secret })
  } catch (err) {
    console.log('Error:', err.message)
    return false
  }
}

// Verificación del código en el login, sin reutilización.
// Devuelve el período (step) del código si es válido y posterior al
// último usado por ese usuario, o null. Un código de 6 dígitos vale
// para su período de 30 s (y los vecinos, por la tolerancia de reloj):
// sin este control, quien lo viera en la pantalla o lo interceptara
// podía usarlo de nuevo dentro de ese tiempo.
const checkLoginCode = (encryptedSecret, token, lastUsedStep = null) => {
  try {
    const secret = decryptSecret(encryptedSecret)

    if (process.env.NODE_ENV === 'development') {
      console.log('Token recibido:', token)
      console.log('Token esperado por el servidor:', authenticator.generate(secret))
      console.log('Hora del servidor:', new Date().toISOString())
    }

    const delta = authenticator.checkDelta(token, secret)
    if (delta === null) return null

    const step = Math.floor(Date.now() / 1000 / authenticator.allOptions().step) + delta
    if (lastUsedStep !== null && lastUsedStep !== undefined && step <= Number(lastUsedStep)) {
      return null   // ya se usó este código (o uno posterior)
    }
    return step
  } catch (err) {
    console.log('Error:', err.message)
    return null
  }
}

module.exports = {
  generateSecret,
  generateQR,
  encryptSecret,
  decryptSecret,
  upgradeEncryption,
  verifyTotpToken,
  checkLoginCode
}