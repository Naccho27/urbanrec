'use strict'

// Desfase de la zona horaria del proceso en formato de MySQL ("-03:00").
// Se usa el desfase y no el nombre de la zona ("America/Argentina/Cordoba")
// porque MySQL en Windows no trae cargadas las tablas de zonas horarias.
// Argentina no tiene horario de verano, así que el desfase no cambia.
const sessionOffset = (date = new Date()) => {
  const minutes = -date.getTimezoneOffset()
  const sign    = minutes >= 0 ? '+' : '-'
  const abs     = Math.abs(minutes)
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
}

module.exports = { sessionOffset }
