// Sesion y control de acceso por rol en el proceso main. El renderer no es de confiar:
// el usuario y su rol salen de aqui (y de la base), nunca del payload.
const NIVEL = { consulta: 1, supervisor: 2, rh: 3, admin: 4 }
const REQUERIDO = { sesion: 1, editar: 2, rh: 3, admin: 4 }

let usuarioId = null

export function iniciarSesion(id) {
  usuarioId = id
}

export function cerrarSesion() {
  usuarioId = null
}

// El rol se relee de la base en cada llamada: si el servidor cambia o desactiva al usuario,
// la sesion lo refleja de inmediato.
export function usuarioDeSesion(db) {
  if (usuarioId == null) return null
  const u = db.prepare('SELECT id, usuario, nombre, rol, activo FROM usuarios WHERE id = ?').get(usuarioId)
  if (!u || !u.activo) {
    usuarioId = null
    return null
  }
  return u
}

export function validarPassword(password) {
  const p = typeof password === 'string' ? password : ''
  if (p.trim().length === 0) return 'La contraseña no puede estar vacía ni ser solo espacios'
  if (p.length < 8) return 'La contraseña debe tener al menos 8 caracteres'
  if (p.length > 200) return 'La contraseña es demasiado larga'
  return null
}

const PUBLICOS = new Set(['auth:login', 'auth:logout', 'config:obtener', 'sync:estado'])

const ADMIN = new Set([
  'auth:crearUsuario', 'auth:actualizarUsuario', 'auth:toggleActivo', 'auth:eliminarUsuario',
  'auth:restablecerPassword',
  'config:guardar', 'config:seleccionarLogo', 'config:guardarTablaVacaciones', 'config:guardarTarifaIsr',
  'config:agregarFestivo', 'config:eliminarFestivo', 'config:respaldar', 'config:restaurar',
  'config:abrirCarpetaDatos',
  'correo:obtener', 'correo:guardar', 'correo:probar',
  'sync:conectar', 'sync:ahora', 'sync:reenviarTodo', 'sync:desconectar',
  'nomina:reabrirPeriodo', 'nomina:eliminarPeriodo'
])

const RH = new Set([
  'catalogos:crearDepartamento', 'catalogos:actualizarDepartamento', 'catalogos:eliminarDepartamento',
  'catalogos:crearPuesto', 'catalogos:actualizarPuesto', 'catalogos:eliminarPuesto',
  'conceptos:crear', 'conceptos:actualizar', 'conceptos:toggleActivo', 'conceptos:eliminar',
  'conceptos:historicoAgregar', 'conceptos:historicoEliminar', 'conceptos:importarHistorico',
  'documentos:agregar', 'documentos:actualizar', 'documentos:eliminar', 'documentos:abrirCarpeta',
  'empleados:crear', 'empleados:actualizar', 'empleados:darDeBaja', 'empleados:reingresar',
  'empleados:importar', 'empleados:seleccionarFoto',
  'nomina:crearPeriodo', 'nomina:generar', 'nomina:actualizarRecibo', 'nomina:calcularAguinaldo',
  'nomina:aplicarAguinaldo', 'nomina:cerrarPeriodo',
  'correo:enviarRecibo', 'correo:enviarPeriodo', 'sync:establecerPin',
  'vacaciones:resolver', 'vacaciones:eliminar', 'vacaciones:ajustar', 'vacaciones:eliminarAjuste',
  'permisos:resolver', 'permisos:eliminar', 'incapacidades:eliminar'
])

// Supervisor captura incidencias del dia a dia.
const EDITAR = new Set([
  'asistencia:guardar', 'asistencia:guardarLote', 'asistencia:eliminar',
  'vacaciones:crear', 'permisos:crear', 'permisos:actualizar',
  'incapacidades:crear', 'incapacidades:actualizar'
])

export function nivelRequerido(canal) {
  if (PUBLICOS.has(canal) || canal.startsWith('setup:')) return null
  if (ADMIN.has(canal)) return 'admin'
  if (RH.has(canal)) return 'rh'
  if (EDITAR.has(canal)) return 'editar'
  return 'sesion'
}

// Envuelve ipcMain.handle: exige sesion/rol segun el canal y sustituye usuario_id por el de la sesion.
export function protegerIpc(ipcMain, getDb) {
  return {
    ...ipcMain,
    handle(canal, fn) {
      ipcMain.handle(canal, (event, ...args) => {
        const req = nivelRequerido(canal)
        if (req) {
          const u = usuarioDeSesion(getDb())
          if (!u) return { ok: false, mensaje: 'Inicia sesión para continuar' }
          if (NIVEL[u.rol] < REQUERIDO[req]) {
            return { ok: false, mensaje: 'Tu rol no tiene permiso para esta acción' }
          }
          const a0 = args[0]
          if (a0 && typeof a0 === 'object' && !Array.isArray(a0)) args[0] = { ...a0, usuario_id: u.id }
        }
        return fn(event, ...args)
      })
    }
  }
}
