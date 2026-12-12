import { hashPassword, verifyPassword } from '../db'
import { limpiar } from '../utils'
import { iniciarSesion, cerrarSesion, usuarioDeSesion, validarPassword } from './seguridad'

const ROLES = ['admin', 'rh', 'supervisor', 'consulta']

function toPublic(row) {
  if (!row) return null
  return { id: row.id, usuario: row.usuario, nombre: row.nombre, rol: row.rol, activo: !!row.activo }
}

// Si el equipo esta conectado, pregunta al servidor si el usuario ya existe en la empresa (puede
// haberlo creado otro equipo que aun no sincroniza aqui). Sin red se valida solo contra lo local.
async function existeEnServidor(sync, usuario) {
  try {
    if (!sync?.estado().con_sesion) return false
    const token = await sync.tokenDeAcceso()
    const r = await fetch(`${sync.estado().url.replace(/\/+$/, '')}/usuarios/existe?usuario=${encodeURIComponent(usuario)}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(4000)
    })
    return r.ok ? (await r.json()).existe === true : false
  } catch {
    return false
  }
}

// Limite de intentos: tras MAX_FALLOS seguidos la cuenta se bloquea BLOQUEO_MS (solo en memoria).
const MAX_FALLOS = 5
const BLOQUEO_MS = 5 * 60 * 1000
const intentos = new Map()

function bloqueado(clave) {
  const r = intentos.get(clave)
  if (!r?.hasta) return 0
  if (r.hasta <= Date.now()) { intentos.delete(clave); return 0 }
  return Math.ceil((r.hasta - Date.now()) / 60000)
}

function registrarFallo(clave) {
  if (!intentos.has(clave) && intentos.size > 1000) intentos.clear()
  const r = intentos.get(clave) || { fallos: 0, hasta: 0 }
  r.fallos += 1
  if (r.fallos >= MAX_FALLOS) { r.fallos = 0; r.hasta = Date.now() + BLOQUEO_MS }
  intentos.set(clave, r)
}

export function register(ipcMain, getDb, sync) {
  ipcMain.handle('auth:login', (event, { usuario, password } = {}) => {
    const db = getDb()
    const nombre = typeof usuario === 'string' ? usuario : ''
    const clave = 'login:' + nombre.toLowerCase()
    const min = bloqueado(clave)
    if (min) return { ok: false, mensaje: `Demasiados intentos fallidos. Intenta de nuevo en ${min} minuto(s)` }
    const pw = typeof password === 'string' && password.length <= 200 ? password : ''
    const row = db.prepare('SELECT * FROM usuarios WHERE usuario = ? AND activo = 1').get(nombre)
    if (!row || !verifyPassword(pw, row.salt, row.password_hash)) {
      registrarFallo(clave)
      return { ok: false, mensaje: 'Usuario o contraseña incorrectos' }
    }
    intentos.delete(clave)
    iniciarSesion(row.id)
    return { ok: true, usuario: toPublic(row) }
  })

  ipcMain.handle('auth:logout', () => {
    cerrarSesion()
    return { ok: true }
  })

  ipcMain.handle('auth:listarUsuarios', () => {
    const db = getDb()
    return db.prepare('SELECT id, usuario, nombre, rol, activo FROM usuarios ORDER BY nombre').all().map(toPublic)
  })

  ipcMain.handle('auth:crearUsuario', async (event, { usuario, password, nombre, rol }) => {
    const db = getDb()
    const user = limpiar(usuario)
    if (!user) return { ok: false, mensaje: 'Escribe el nombre de usuario' }
    if (/\s/.test(user)) return { ok: false, mensaje: 'El nombre de usuario no puede llevar espacios' }
    if (!limpiar(nombre)) return { ok: false, mensaje: 'Escribe el nombre de la persona' }
    const errPw = validarPassword(password)
    if (errPw) return { ok: false, mensaje: errPw }
    // Sin distinguir mayusculas: el servidor tampoco las distingue ("Ana" y "ana" chocarian al sincronizar).
    if (db.prepare('SELECT id FROM usuarios WHERE lower(usuario) = lower(?)').get(user) || (await existeEnServidor(sync, user))) {
      return { ok: false, mensaje: 'Ese nombre de usuario ya existe' }
    }

    const { hash, salt } = hashPassword(password)
    const info = db.prepare(
      'INSERT INTO usuarios (usuario, password_hash, salt, nombre, rol) VALUES (?, ?, ?, ?, ?)'
    ).run(user, hash, salt, limpiar(nombre), ROLES.includes(rol) ? rol : 'consulta')
    return { ok: true, usuario: toPublic(db.prepare('SELECT * FROM usuarios WHERE id = ?').get(info.lastInsertRowid)) }
  })

  ipcMain.handle('auth:actualizarUsuario', (event, { id, nombre, rol }) => {
    const db = getDb()
    const row = db.prepare('SELECT * FROM usuarios WHERE id = ?').get(id)
    if (!row) return { ok: false, mensaje: 'Usuario no encontrado' }
    if (row.rol === 'admin' && rol !== 'admin' && quedaUnSoloAdmin(db)) {
      return { ok: false, mensaje: 'Debe quedar al menos un administrador activo' }
    }
    db.prepare('UPDATE usuarios SET nombre = ?, rol = ? WHERE id = ?')
      .run(limpiar(nombre) || row.nombre, ROLES.includes(rol) ? rol : row.rol, id)
    return { ok: true, usuario: toPublic(db.prepare('SELECT * FROM usuarios WHERE id = ?').get(id)) }
  })

  ipcMain.handle('auth:toggleActivo', (event, { id, activo }) => {
    const db = getDb()
    const row = db.prepare('SELECT * FROM usuarios WHERE id = ?').get(id)
    if (!row) return { ok: false, mensaje: 'Usuario no encontrado' }
    if (!activo && row.rol === 'admin' && quedaUnSoloAdmin(db)) {
      return { ok: false, mensaje: 'Debe quedar al menos un administrador activo' }
    }
    db.prepare('UPDATE usuarios SET activo = ? WHERE id = ?').run(activo ? 1 : 0, id)
    return { ok: true }
  })

  ipcMain.handle('auth:eliminarUsuario', (event, id) => {
    const db = getDb()
    const row = db.prepare('SELECT * FROM usuarios WHERE id = ?').get(id)
    if (!row) return { ok: false, mensaje: 'Usuario no encontrado' }
    if (row.activo) return { ok: false, mensaje: 'Primero desactiva al usuario para poder eliminarlo' }
    try {
      db.prepare('DELETE FROM usuarios WHERE id = ?').run(id)
      return { ok: true }
    } catch (e) {
      return {
        ok: false,
        mensaje: 'No se puede eliminar: el usuario tiene movimientos registrados a su nombre'
      }
    }
  })

  ipcMain.handle('auth:cambiarPassword', (event, { passwordActual, passwordNueva } = {}) => {
    const db = getDb()
    // Siempre la cuenta de la sesion; el id que mande el renderer se ignora.
    const usuario_id = usuarioDeSesion(db)?.id
    const row = db.prepare('SELECT * FROM usuarios WHERE id = ?').get(usuario_id)
    const clave = 'cambiar:' + usuario_id
    const min = bloqueado(clave)
    if (min) return { ok: false, mensaje: `Demasiados intentos fallidos. Intenta de nuevo en ${min} minuto(s)` }
    const actual = typeof passwordActual === 'string' && passwordActual.length <= 200 ? passwordActual : ''
    if (!row || !verifyPassword(actual, row.salt, row.password_hash)) {
      registrarFallo(clave)
      return { ok: false, mensaje: 'La contraseña actual no es correcta' }
    }
    intentos.delete(clave)
    const errPw = validarPassword(passwordNueva)
    if (errPw) return { ok: false, mensaje: errPw }
    const { hash, salt } = hashPassword(passwordNueva)
    db.prepare('UPDATE usuarios SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, usuario_id)
    return { ok: true }
  })

  // Restablecer la contrasena de otra cuenta: solo tiene sentido para un administrador,
  // el wrapper de seguridad.js exige rol admin.
  ipcMain.handle('auth:restablecerPassword', (event, { id, passwordNueva }) => {
    const db = getDb()
    if (!db.prepare('SELECT id FROM usuarios WHERE id = ?').get(id)) {
      return { ok: false, mensaje: 'Usuario no encontrado' }
    }
    const errPw = validarPassword(passwordNueva)
    if (errPw) return { ok: false, mensaje: errPw }
    const { hash, salt } = hashPassword(passwordNueva)
    db.prepare('UPDATE usuarios SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, id)
    return { ok: true }
  })
}

function quedaUnSoloAdmin(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM usuarios WHERE rol = 'admin' AND activo = 1").get().n <= 1
}
