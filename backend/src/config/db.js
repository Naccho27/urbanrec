'use strict'

const mysql = require('mysql2/promise')
const { db }  = require('./env')
const { sessionOffset } = require('../shared/utils/timezone')

const pool = mysql.createPool({
  host:               db.host,
  port:               db.port,
  user:               db.user,
  password:           db.password,
  database:           db.name,
  waitForConnections: true,   // espera si todas las conexiones están en uso
  connectionLimit:    10,     // máximo de conexiones simultáneas
  queueLimit:         0,      // sin límite de requests en cola
  timezone:           'local' // usa la zona horaria local del servidor
})

// Cada conexión nueva del pool trabaja en la misma zona que Node: así
// NOW(), CURDATE() y CURRENT_TIMESTAMP coinciden con las fechas que arma
// el backend, aunque el servidor MySQL esté configurado en UTC
pool.on('connection', (connection) => {
  connection.query('SET time_zone = ?', [sessionOffset()])
})

// Verificar conexión al iniciar
pool.getConnection()
  .then(conn => {
    console.log(`✅ Conexión a MySQL establecida (zona horaria ${process.env.TZ}, ${sessionOffset()})`)
    conn.release()
  })
  .catch(err => {
    console.error('❌ Error al conectar con MySQL:', err.message)
    process.exit(1)
  })

module.exports = pool