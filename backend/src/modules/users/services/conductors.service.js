'use strict'

// ─────────────────────────────────────────────────────────
// Conductores de cada empresa prestadora.
//
// El documento de la tesis establece que la empresa registra a sus
// propios conductores a través de su Operador Empresa. Antes solo el
// administrador municipal podía crear usuarios.
//
// Reglas:
//  - El operador solo ve y administra conductores de SU empresa. Un
//    conductor de otra empresa responde 404 (no se revela que existe).
//  - El operador no elige la contraseña del conductor: el sistema le
//    manda al conductor un enlace para crearla (vence a las 72 horas).
//    Así nadie más que el conductor la conoce.
//  - No puede cambiar rol, empresa ni email: eso sigue siendo del
//    administrador municipal.
//  - No se puede dar de baja a un conductor con un recorrido en curso.
//  - Todo queda en la auditoría.
// ─────────────────────────────────────────────────────────

const crypto        = require('crypto')
const pool          = require('../../../config/db')
const userModel     = require('../models/user.model')
const companyModel  = require('../models/company.model')
const authService   = require('../../auth/services/auth.service')
const passwordReset = require('../../auth/services/password-reset.service')
const auditService  = require('../../audit/services/audit.service')
const logger        = require('../../../shared/utils/logger')
const { ROLES }     = require('../../../shared/utils/roles')

// Datos del conductor que puede cargar o cambiar la empresa
const EDITABLE = ['name', 'phone', 'dni', 'license_number', 'license_expiry']

const httpError = (message, statusCode, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra })

// Empresa sobre la que actúa: la del operador, o la que indique el admin
const companyFor = (requestingUser, companyId) => {
  if (requestingUser.role === ROLES.OPERATOR_COMPANY) return requestingUser.company_id
  if (!companyId) throw httpError('Indicá la empresa (company_id)', 400)
  return Number(companyId)
}

// Conductor de la empresa del operador (o cualquiera, para el admin)
const findOwnConductor = async (id, requestingUser) => {
  const user = await userModel.findById(id, { includeDeleted: true })
  if (!user || user.role !== ROLES.CONDUCTOR) throw httpError('Conductor no encontrado', 404)
  if (requestingUser.role === ROLES.OPERATOR_COMPANY && user.company_id !== requestingUser.company_id) {
    throw httpError('Conductor no encontrado', 404)
  }
  return user
}

const pick = (data) => Object.fromEntries(EDITABLE.filter(k => data[k] !== undefined).map(k => [k, data[k]]))

// ── Listar ───────────────────────────────────────────────
const list = async (requestingUser, { company_id, include_inactive } = {}) => {
  const companyId = requestingUser.role === ROLES.OPERATOR_COMPANY ? requestingUser.company_id : company_id
  return userModel.findAll({
    role:            ROLES.CONDUCTOR,
    company_id:      companyId,
    include_deleted: Boolean(include_inactive)
  })
}

// ── Alta con invitación ──────────────────────────────────
const create = async (data, requestingUser, { ip, userAgent } = {}) => {
  const companyId = companyFor(requestingUser, data.company_id)
  const company   = await companyModel.findById(companyId)
  if (!company || !company.is_active) throw httpError('La empresa no existe o está desactivada', 400)

  if (await userModel.findByEmail(data.email)) {
    throw httpError('El email ya está registrado en el sistema', 409)
  }

  // Contraseña aleatoria que nadie conoce: la cuenta no se puede usar
  // hasta que el conductor elija la suya con el enlace de invitación
  const password_hash = await authService.hashPassword(crypto.randomBytes(32).toString('hex'))

  let id
  try {
    id = await userModel.create({
      ...pick(data),
      email:      data.email,
      role:       ROLES.CONDUCTOR,
      company_id: companyId,
      password_hash
    })
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw httpError('El email ya está registrado en el sistema', 409)
    throw err
  }

  await auditService.record({
    requestingUser,
    action:     auditService.ACTIONS.CREATE,
    entity:     auditService.ENTITIES.USER,
    entity_id:  id,
    new_values: { name: data.name, email: data.email, role: ROLES.CONDUCTOR, company_id: companyId, invited: true },
    ip_address: ip,
    user_agent: userAgent
  })

  const conductor = await userModel.findById(id)
  const invitation_sent = await invite(conductor, requestingUser, ip)
  return { conductor, invitation_sent }
}

// Manda la invitación. Si el correo falla, la cuenta queda creada igual
// y se puede reenviar después (no se deshace el alta por un mail)
const invite = async (conductor, requestingUser, ip) => {
  try {
    const [[sender]] = await pool.execute('SELECT name FROM users WHERE id = ?', [requestingUser.id])
    const company = conductor.company_name ? ` (${conductor.company_name})` : ''
    return await passwordReset.sendInvitation({
      user:      conductor,
      invitedBy: `${sender?.name || 'Tu empresa'}${company}`,
      ip
    })
  } catch (err) {
    logger.error(`No se pudo enviar la invitación al conductor ${conductor.id}: ${err.message}`)
    return false
  }
}

// ── Reenviar la invitación ───────────────────────────────
// Solo si el conductor todavía no eligió su contraseña
const resendInvitation = async (id, requestingUser, { ip } = {}) => {
  const conductor = await findOwnConductor(id, requestingUser)
  if (!conductor.is_active) throw httpError('El conductor está dado de baja', 400)

  const [[row]] = await pool.execute('SELECT password_changed_at FROM users WHERE id = ?', [conductor.id])
  if (row?.password_changed_at) {
    throw httpError('El conductor ya activó su cuenta. Si olvidó la contraseña, puede recuperarla desde el inicio de sesión.', 400)
  }

  const sent = await invite(conductor, requestingUser, ip)
  if (!sent) throw httpError('No se pudo enviar el email. Probá de nuevo en unos minutos.', 502)
  return { invitation_sent: true }
}

// ── Modificar datos ──────────────────────────────────────
const update = async (id, data, requestingUser, { ip, userAgent } = {}) => {
  const conductor = await findOwnConductor(id, requestingUser)
  const fields = pick(data)
  if (!Object.keys(fields).length) throw httpError('No hay datos para modificar', 400)

  await userModel.update(conductor.id, fields)
  await auditService.record({
    requestingUser,
    action:     auditService.ACTIONS.UPDATE,
    entity:     auditService.ENTITIES.USER,
    entity_id:  conductor.id,
    old_values: Object.fromEntries(Object.keys(fields).map(k => [k, conductor[k] ?? null])),
    new_values: fields,
    ip_address: ip,
    user_agent: userAgent
  })
  return userModel.findById(conductor.id)
}

// ── Baja y reactivación ──────────────────────────────────
const deactivate = async (id, requestingUser, { ip, userAgent } = {}) => {
  const conductor = await findOwnConductor(id, requestingUser)
  if (!conductor.is_active) throw httpError('El conductor ya está dado de baja', 400)

  // Un recorrido en curso quedaría sin conductor a mitad de camino
  const [[active]] = await pool.execute(
    `SELECT id FROM route_executions
     WHERE conductor_id = ? AND status IN ('in_progress', 'paused') LIMIT 1`,
    [conductor.id]
  )
  if (active) {
    throw httpError(`El conductor tiene el recorrido #${active.id} en curso. Esperá a que lo termine.`, 409,
      { data: { execution_id: active.id } })
  }

  // Salidas futuras que tenía asignadas: hay que reasignarlas
  const [pending] = await pool.execute(
    `SELECT id, execution_date FROM route_executions
     WHERE conductor_id = ? AND status IN ('pending', 'assigned')
     ORDER BY execution_date`,
    [conductor.id]
  )

  await userModel.softDelete(conductor.id)
  require('../../../socket/rooms').disconnectUser(conductor.id)
  await auditService.record({
    requestingUser,
    action:     auditService.ACTIONS.SOFT_DELETE,
    entity:     auditService.ENTITIES.USER,
    entity_id:  conductor.id,
    ip_address: ip,
    user_agent: userAgent
  })

  return { pending_executions: pending.map(p => p.id) }
}

const activate = async (id, requestingUser, { ip, userAgent } = {}) => {
  const conductor = await findOwnConductor(id, requestingUser)
  if (conductor.is_active) throw httpError('El conductor ya está activo', 400)

  await userModel.reactivate(conductor.id)
  await auditService.record({
    requestingUser,
    action:     auditService.ACTIONS.REACTIVATE,
    entity:     auditService.ENTITIES.USER,
    entity_id:  conductor.id,
    ip_address: ip,
    user_agent: userAgent
  })
  return userModel.findById(conductor.id, { includeDeleted: true })
}

module.exports = { list, create, resendInvitation, update, deactivate, activate, EDITABLE }
