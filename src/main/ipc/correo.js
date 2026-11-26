import { safeStorage } from 'electron'
import nodemailer from 'nodemailer'
import { limpiar, oNulo, num } from '../utils'
import { cargarRecibo, pdfDeRecibo } from './nomina'

// Envio de comprobantes de nomina por correo desde la computadora de RH, con el SMTP de la
// propia empresa. La configuracion vive solo en este equipo (tabla smtp_config, nunca se
// sincroniza) y la contrasena se guarda cifrada con el almacen seguro del sistema operativo.

const ASUNTO = 'Recibo de nómina {periodo}'
const MENSAJE =
  'Hola {nombre},\n\nAdjuntamos tu recibo de nómina del periodo {periodo} ({inicio} al {fin}).\n\nSaludos,\n{empresa}'
const RE_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function cifrar(texto) {
  if (safeStorage.isEncryptionAvailable()) return 'cifrado:' + safeStorage.encryptString(texto).toString('base64')
  return 'plano:' + Buffer.from(texto, 'utf8').toString('base64')
}

function descifrar(valor) {
  if (!valor) return ''
  const [tipo, resto] = [valor.slice(0, valor.indexOf(':')), valor.slice(valor.indexOf(':') + 1)]
  if (tipo === 'cifrado') return safeStorage.decryptString(Buffer.from(resto, 'base64'))
  return Buffer.from(resto, 'base64').toString('utf8')
}

function leerConfig(db) {
  return db.prepare('SELECT * FROM smtp_config WHERE id = 1').get() || null
}

function vista(c) {
  return {
    host: c?.host || '',
    puerto: c?.puerto || 587,
    seguro: !!c?.seguro,
    usuario: c?.usuario || '',
    tiene_password: !!c?.password_cifrado,
    remitente_nombre: c?.remitente_nombre || '',
    remitente_correo: c?.remitente_correo || '',
    asunto: c?.asunto || ASUNTO,
    mensaje: c?.mensaje || MENSAJE,
    configurado: !!(c?.host && (c?.remitente_correo || c?.usuario))
  }
}

function transporteDe(c) {
  return nodemailer.createTransport({
    host: c.host,
    port: c.puerto,
    secure: !!c.seguro, // true = TLS directo (465); false = STARTTLS si el servidor lo ofrece (587)
    auth: c.usuario ? { user: c.usuario, pass: descifrar(c.password_cifrado) } : undefined,
    connectionTimeout: 15000,
    socketTimeout: 30000
  })
}

const de = (c, cfgEmpresa) => {
  const correo = c.remitente_correo || c.usuario
  const nombre = c.remitente_nombre || cfgEmpresa?.nombre_empresa || ''
  return nombre ? { name: nombre, address: correo } : correo
}

function rellenar(plantilla, valores) {
  return String(plantilla).replace(/\{(\w+)\}/g, (m, k) => (k in valores ? valores[k] : m))
}

function mensajeError(e) {
  if (e?.code === 'EAUTH') return 'El servidor rechazó el usuario o la contraseña'
  if (e?.code === 'ECONNECTION' || e?.code === 'ETIMEDOUT' || e?.code === 'ESOCKET' || e?.code === 'ENOTFOUND') {
    return 'No se pudo conectar con el servidor de correo (revisa host, puerto y tu internet)'
  }
  return e?.message || 'Error desconocido'
}

async function enviarUno(db, transporte, c, reciboId) {
  const datos = cargarRecibo(db, reciboId)
  if (!datos) return { ok: false, motivo: 'no_encontrado', mensaje: 'Recibo no encontrado' }
  const { recibo, periodo, cfg } = datos

  const correo = limpiar(recibo.correo)
  if (!correo) return { ok: false, motivo: 'sin_correo', mensaje: 'El empleado no tiene correo' }
  if (!RE_CORREO.test(correo)) return { ok: false, motivo: 'correo_invalido', mensaje: `Correo inválido: ${correo}` }

  const valores = {
    nombre: limpiar(recibo.empleado).replace(/\s+/g, ' '),
    periodo: periodo.nombre,
    inicio: periodo.fecha_inicio,
    fin: periodo.fecha_fin,
    empresa: cfg?.nombre_empresa || ''
  }
  const texto = rellenar(c.mensaje || MENSAJE, valores)

  try {
    const pdf = await pdfDeRecibo(datos)
    await transporte.sendMail({
      from: de(c, cfg),
      to: correo,
      subject: rellenar(c.asunto || ASUNTO, valores),
      text: texto,
      attachments: [
        {
          filename: `recibo-${recibo.numero_empleado || recibo.empleado_id}-${periodo.fecha_fin}.pdf`,
          content: pdf,
          contentType: 'application/pdf'
        }
      ]
    })
    db.prepare("INSERT INTO nomina_envios (recibo_id, correo, estatus) VALUES (?, ?, 'enviado')").run(reciboId, correo)
    return { ok: true, correo }
  } catch (e) {
    const mensaje = mensajeError(e)
    db.prepare("INSERT INTO nomina_envios (recibo_id, correo, estatus, error) VALUES (?, ?, 'error', ?)").run(
      reciboId,
      correo,
      mensaje
    )
    return { ok: false, motivo: 'error', mensaje, correo }
  }
}

const ASUNTO_PIN = 'Tu acceso al checador'
const MENSAJE_PIN =
  'Hola {nombre},\n\nTus datos para marcar entrada y salida en el checador son:\n\n' +
  '  Usuario (número de empleado): {usuario}\n  PIN: {pin}\n{enlace}\n' +
  'Guarda este mensaje en un lugar seguro y no compartas tu PIN con nadie.\n\nSaludos,\n{empresa}'

/**
 * Manda al correo del empleado su usuario (numero de empleado) y su PIN de checador.
 * Nunca lanza: devuelve { ok, correo } o { ok:false, motivo, mensaje } para que quien alta o
 * cambia el PIN pueda avisar a RH y entregarselo por otro medio.
 */
export async function enviarPinEmpleado(db, empleadoId, pin, urlWeb) {
  const c = leerConfig(db)
  if (!vista(c).configurado) {
    return { ok: false, motivo: 'sin_smtp', mensaje: 'Correo no configurado (Ajustes → Correo de recibos)' }
  }
  const emp = db
    .prepare('SELECT numero_empleado, nombre, apellido_paterno, correo FROM empleados WHERE id = ?')
    .get(empleadoId)
  if (!emp) return { ok: false, motivo: 'no_encontrado', mensaje: 'Empleado no encontrado' }
  const correo = limpiar(emp.correo)
  if (!correo) return { ok: false, motivo: 'sin_correo', mensaje: 'El empleado no tiene correo' }
  if (!RE_CORREO.test(correo)) return { ok: false, motivo: 'correo_invalido', mensaje: `Correo inválido: ${correo}` }

  const cfg = db.prepare('SELECT nombre_empresa, oficina_lat, oficina_lng FROM configuracion WHERE id = 1').get()
  // Con geocerca configurada (coordenadas de la oficina) el marcaje se hace desde ahi, asi que
  // no se manda la liga del checador.
  const hayGeocerca = cfg?.oficina_lat != null && cfg?.oficina_lng != null
  if (hayGeocerca) urlWeb = ''
  const texto = rellenar(MENSAJE_PIN, {
    nombre: limpiar(`${emp.nombre} ${emp.apellido_paterno}`).replace(/\s+/g, ' '),
    usuario: emp.numero_empleado,
    pin,
    enlace: urlWeb ? `  Checador: ${urlWeb}\n` : '',
    empresa: cfg?.nombre_empresa || ''
  })
  const transporte = transporteDe(c)
  try {
    await transporte.sendMail({ from: de(c, cfg), to: correo, subject: ASUNTO_PIN, text: texto })
    return { ok: true, correo }
  } catch (e) {
    return { ok: false, motivo: 'error', mensaje: mensajeError(e), correo }
  } finally {
    transporte.close()
  }
}

export function register(ipcMain, getDb) {
  ipcMain.handle('correo:obtener', () => vista(leerConfig(getDb())))

  ipcMain.handle('correo:guardar', (event, data) => {
    const db = getDb()
    const host = limpiar(data.host)
    const puerto = Math.round(num(data.puerto, 587))
    const remitente = limpiar(data.remitente_correo)
    if (!host) return { ok: false, mensaje: 'Captura el servidor SMTP' }
    if (!(puerto > 0 && puerto < 65536)) return { ok: false, mensaje: 'Puerto inválido' }
    if (remitente && !RE_CORREO.test(remitente)) return { ok: false, mensaje: 'El correo remitente no es válido' }
    if (!remitente && !limpiar(data.usuario)) {
      return { ok: false, mensaje: 'Captura el correo remitente o el usuario SMTP' }
    }

    const previo = leerConfig(db)
    // Contraseña vacia = conservar la que ya estaba guardada.
    const password = data.password ? cifrar(String(data.password)) : previo?.password_cifrado || null

    db.prepare(
      `INSERT INTO smtp_config (id, host, puerto, seguro, usuario, password_cifrado, remitente_nombre,
                                remitente_correo, asunto, mensaje)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET host = excluded.host, puerto = excluded.puerto, seguro = excluded.seguro,
         usuario = excluded.usuario, password_cifrado = excluded.password_cifrado,
         remitente_nombre = excluded.remitente_nombre, remitente_correo = excluded.remitente_correo,
         asunto = excluded.asunto, mensaje = excluded.mensaje`
    ).run(
      host,
      puerto,
      data.seguro ? 1 : 0,
      oNulo(data.usuario),
      password,
      oNulo(data.remitente_nombre),
      oNulo(remitente),
      oNulo(data.asunto),
      oNulo(data.mensaje)
    )
    return { ok: true, config: vista(leerConfig(db)) }
  })

  // Manda un correo de prueba al remitente para validar host, puerto y credenciales.
  ipcMain.handle('correo:probar', async (event, { destino } = {}) => {
    const db = getDb()
    const c = leerConfig(db)
    if (!c?.host) return { ok: false, mensaje: 'Guarda primero la configuración del correo' }
    const para = limpiar(destino) || c.remitente_correo || c.usuario
    if (!RE_CORREO.test(para || '')) return { ok: false, mensaje: 'Indica un correo de destino válido' }
    const cfg = db.prepare('SELECT nombre_empresa FROM configuracion WHERE id = 1').get()
    try {
      const t = transporteDe(c)
      await t.sendMail({
        from: de(c, cfg),
        to: para,
        subject: 'Prueba de correo de MKR RH',
        text: 'Si recibes este mensaje, el envío de recibos de nómina por correo está bien configurado.'
      })
      return { ok: true, destino: para }
    } catch (e) {
      return { ok: false, mensaje: mensajeError(e) }
    }
  })

  ipcMain.handle('correo:enviarRecibo', async (event, reciboId) => {
    const db = getDb()
    const c = leerConfig(db)
    if (!vista(c).configurado) {
      return { ok: false, mensaje: 'Configura el correo en Ajustes → Correo de recibos' }
    }
    const r = await enviarUno(db, transporteDe(c), c, reciboId)
    return r.ok ? { ok: true, correo: r.correo } : { ok: false, mensaje: r.mensaje }
  })

  // Envia todos los recibos de un periodo a quienes tienen correo. Los que ya se enviaron
  // con exito se saltan, salvo que se pida reenviar.
  ipcMain.handle('correo:enviarPeriodo', async (event, { periodo_id, reenviar = false }) => {
    const db = getDb()
    const c = leerConfig(db)
    if (!vista(c).configurado) {
      return { ok: false, mensaje: 'Configura el correo en Ajustes → Correo de recibos' }
    }
    const recibos = db.prepare(
      `SELECT r.id, e.correo,
              (e.nombre || ' ' || e.apellido_paterno) AS empleado,
              EXISTS (SELECT 1 FROM nomina_envios n WHERE n.recibo_id = r.id AND n.estatus = 'enviado') AS ya_enviado
       FROM nomina_recibos r JOIN empleados e ON e.id = r.empleado_id
       WHERE r.periodo_id = ? ORDER BY e.apellido_paterno, e.nombre`
    ).all(periodo_id)
    if (!recibos.length) return { ok: false, mensaje: 'Este periodo no tiene recibos' }

    const transporte = transporteDe(c)
    const resumen = { enviados: 0, sin_correo: [], ya_enviados: 0, fallidos: [] }

    for (const r of recibos) {
      if (!limpiar(r.correo)) {
        resumen.sin_correo.push(r.empleado)
        continue
      }
      if (r.ya_enviado && !reenviar) {
        resumen.ya_enviados += 1
        continue
      }
      const res = await enviarUno(db, transporte, c, r.id)
      if (res.ok) resumen.enviados += 1
      else if (res.motivo === 'sin_correo') resumen.sin_correo.push(r.empleado)
      else {
        resumen.fallidos.push({ empleado: r.empleado, mensaje: res.mensaje })
        // Credenciales o conexion mala: seguir intentando con todos solo repite el mismo error.
        if (/rechaz|conectar/i.test(res.mensaje)) break
      }
    }
    transporte.close()
    return { ok: true, ...resumen }
  })

  ipcMain.handle('correo:envios', (event, reciboId) =>
    getDb().prepare('SELECT * FROM nomina_envios WHERE recibo_id = ? ORDER BY id DESC').all(reciboId)
  )
}
