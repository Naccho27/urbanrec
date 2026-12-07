'use strict'

// ─────────────────────────────────────────────────────────
// ALTA O CAMBIO DE CONTRASEÑA DEL ADMINISTRADOR
//
// La migración 001b crea el administrador inicial con una contraseña
// fija, cuyo hash está en el repositorio. Sirve para desarrollo, pero
// cualquier instalación nueva arrancaría con la misma clave conocida.
// Con este script se define una contraseña propia (o se crea otro
// administrador) sin tocar la base a mano.
//
// Uso (desde la carpeta backend):
//   npm run create-admin
//
// Pide nombre, email y contraseña (la contraseña no se muestra mientras
// se escribe). Si el email ya es de un administrador, le cambia la
// contraseña y cierra sus sesiones abiertas. El 2FA se configura en el
// primer ingreso, como siempre para el rol administrador.
//
// En producción el servidor no arranca mientras el administrador inicial
// conserve la contraseña de la migración (ver auth/services/startup-checks.js).
// ─────────────────────────────────────────────────────────

const path     = require('path')
const readline = require('readline')
require('dotenv').config({ path: path.join(__dirname, '..', '.env') })
const mysql    = require('mysql2/promise')
const bcrypt   = require('bcryptjs')

const SALT_ROUNDS = 12
const EMAIL_RE    = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
const ask = (question) => new Promise(resolve => rl.question(question, answer => resolve(answer.trim())))

// Pregunta sin mostrar lo que se escribe (para la contraseña)
const askHidden = (question) => new Promise(resolve => {
  const write = rl._writeToOutput
  rl._writeToOutput = (text) => {
    if (text.includes(question)) write.call(rl, text)
  }
  rl.question(question, (answer) => {
    rl._writeToOutput = write
    rl.output.write('\n')
    resolve(answer)
  })
})

// Mismas reglas que strongPassword en auth.validator.js
const passwordProblem = (password) => {
  if (password.length < 8 || password.length > 72) return 'debe tener entre 8 y 72 caracteres'
  if (!/[A-Z]/.test(password)) return 'debe contener al menos una mayúscula'
  if (!/[0-9]/.test(password)) return 'debe contener al menos un número'
  return null
}

const main = async () => {
  console.log('\nAlta o cambio de contraseña del administrador\n')

  const name  = await ask('Nombre [Administrador]: ') || 'Administrador'
  const email = (await ask('Email [admin@villamaria.gob.ar]: ') || 'admin@villamaria.gob.ar').toLowerCase()
  if (!EMAIL_RE.test(email)) throw new Error('Email inválido')

  const password = await askHidden('Contraseña: ')
  const problem  = passwordProblem(password)
  if (problem) throw new Error(`La contraseña ${problem}`)
  if (await askHidden('Repetí la contraseña: ') !== password) throw new Error('Las contraseñas no coinciden')

  const conn = await mysql.createConnection({
    host:     process.env.DB_HOST,
    port:     process.env.DB_PORT,
    user:     process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME
  })

  try {
    const hash = await bcrypt.hash(password, SALT_ROUNDS)
    const [[existing]] = await conn.execute('SELECT id, role FROM users WHERE email = ?', [email])

    if (existing && existing.role !== 'admin') {
      throw new Error(`Ese email ya pertenece a un usuario con rol ${existing.role}`)
    }

    if (existing) {
      // password_changed_at cierra las sesiones abiertas con la clave anterior
      await conn.execute(
        'UPDATE users SET name = ?, password_hash = ?, password_changed_at = ?, is_active = TRUE WHERE id = ?',
        [name, hash, new Date(), existing.id]
      )
      console.log(`\n✅ Contraseña actualizada para ${email} (usuario ${existing.id})`)
    } else {
      const [result] = await conn.execute(
        `INSERT INTO users (name, email, password_hash, role, is_active, email_verified_at)
         VALUES (?, ?, ?, 'admin', TRUE, NOW())`,
        [name, email, hash]
      )
      console.log(`\n✅ Administrador creado: ${email} (usuario ${result.insertId})`)
    }
    console.log('   En el primer ingreso se te va a pedir configurar el 2FA.\n')
  } finally {
    await conn.end()
  }
}

main()
  .catch(err => {
    console.error(`\n❌ ${err.message}\n`)
    process.exitCode = 1
  })
  .finally(() => rl.close())
