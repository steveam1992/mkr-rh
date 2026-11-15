import { dialog } from 'electron'
import * as XLSX from 'xlsx'
import { limpiar, oNulo, num, round2 } from '../utils'

// A que renglon del recibo va cada concepto. Los que no tienen renglon propio caen en
// "otras percepciones" / "otras deducciones", pero igual se detallan en el recibo.
export const DESTINO = {
  bono: 'bonos',
  puntualidad: 'bonos',
  asistencia: 'bonos',
  productividad: 'bonos',
  comision: 'bonos',
  despensa: 'otras_percepciones',
  transporte: 'otras_percepciones',
  otra_percepcion: 'otras_percepciones',
  infonavit: 'infonavit',
  fonacot: 'fonacot',
  prestamo: 'prestamos',
  caja_ahorro: 'otras_deducciones',
  pension_alimenticia: 'otras_deducciones',
  sindicato: 'otras_deducciones',
  otra_deduccion: 'otras_deducciones'
}

const PERCEPCIONES = ['bono', 'puntualidad', 'asistencia', 'productividad', 'comision', 'despensa', 'transporte', 'otra_percepcion']
const CON_CREDITO = ['infonavit', 'fonacot', 'prestamo']

function tipoDe(clave) {
  return PERCEPCIONES.includes(clave) ? 'percepcion' : 'deduccion'
}

// Lo aplicado hasta hoy y lo que falta. El saldo se deriva, nunca se guarda.
export function conSaldo(db, concepto) {
  const aplicado = db.prepare(
    'SELECT COALESCE(SUM(importe), 0) AS total FROM concepto_aplicaciones WHERE concepto_id = ?'
  ).get(concepto.id).total

  // Pagos anteriores al sistema (o capturados a mano): cuentan igual contra el saldo.
  const historico = db.prepare(
    'SELECT COALESCE(SUM(importe), 0) AS total FROM concepto_historico WHERE concepto_id = ?'
  ).get(concepto.id).total

  const pagado = aplicado + historico
  const tieneCredito = num(concepto.total_credito) > 0
  return {
    ...concepto,
    gravable: !!concepto.gravable,
    activo: !!concepto.activo,
    aplicado: round2(pagado),
    historico: round2(historico),
    saldo: tieneCredito ? round2(Math.max(0, num(concepto.total_credito) - pagado)) : null,
    liquidado: tieneCredito && pagado >= num(concepto.total_credito) - 0.005
  }
}

// Conceptos vigentes de un empleado para un periodo dado.
export function vigentesPara(db, empleado_id, { fecha_inicio, fecha_fin }) {
  return db.prepare(
    `SELECT * FROM conceptos_empleado
     WHERE empleado_id = ? AND activo = 1
       AND (fecha_inicio IS NULL OR fecha_inicio <= ?)
       AND (fecha_fin IS NULL OR fecha_fin >= ?)
     ORDER BY tipo, clave`
  ).all(empleado_id, fecha_fin, fecha_inicio).map((c) => conSaldo(db, c))
}

// Importe que le toca a un concepto en un periodo, ya topado al saldo del credito.
export function importeDe(concepto, { sueldoPeriodo, saldoDisponible }) {
  const base = concepto.calculo === 'porcentaje'
    ? (num(sueldoPeriodo) * num(concepto.monto)) / 100
    : num(concepto.monto)

  let importe = round2(Math.max(0, base))
  if (saldoDisponible !== null && saldoDisponible !== undefined) {
    importe = round2(Math.min(importe, Math.max(0, saldoDisponible)))
  }
  return importe
}

function validar(db, data) {
  if (!data.empleado_id) return 'Selecciona al empleado'
  if (!db.prepare('SELECT id FROM empleados WHERE id = ?').get(data.empleado_id)) {
    return 'Empleado no encontrado'
  }
  if (!DESTINO[data.clave]) return 'Selecciona el tipo de concepto'
  if (num(data.monto) <= 0) return 'El importe debe ser mayor a 0'
  if (data.calculo === 'porcentaje' && num(data.monto) > 100) {
    return 'El porcentaje no puede ser mayor a 100'
  }
  if (data.fecha_inicio && data.fecha_fin && data.fecha_fin < data.fecha_inicio) {
    return 'La fecha de fin no puede ser anterior al inicio'
  }
  if (CON_CREDITO.includes(data.clave) && num(data.total_credito) < 0) {
    return 'El monto total del crédito no puede ser negativo'
  }
  return null
}

export function register(ipcMain, getDb) {
  ipcMain.handle('conceptos:listar', (event, { empleado_id, incluirInactivos } = {}) => {
    const db = getDb()
    const condiciones = ['empleado_id = ?']
    const params = [empleado_id]
    if (!incluirInactivos) condiciones.push('activo = 1')

    return db.prepare(
      `SELECT * FROM conceptos_empleado WHERE ${condiciones.join(' AND ')} ORDER BY tipo, clave`
    ).all(...params).map((c) => conSaldo(db, c))
  })

  ipcMain.handle('conceptos:crear', (event, data) => {
    const db = getDb()
    const error = validar(db, data)
    if (error) return { ok: false, mensaje: error }

    const info = db.prepare(
      `INSERT INTO conceptos_empleado (empleado_id, tipo, clave, descripcion, calculo, monto,
                                       gravable, numero_credito, total_credito, fecha_inicio,
                                       fecha_fin, notas, usuario_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      data.empleado_id, tipoDe(data.clave), data.clave, oNulo(data.descripcion),
      data.calculo === 'porcentaje' ? 'porcentaje' : 'fijo', num(data.monto),
      data.gravable === false ? 0 : 1, oNulo(data.numero_credito), num(data.total_credito),
      oNulo(data.fecha_inicio), oNulo(data.fecha_fin), oNulo(data.notas), data.usuario_id || null
    )
    return { ok: true, id: Number(info.lastInsertRowid) }
  })

  ipcMain.handle('conceptos:actualizar', (event, { id, data }) => {
    const db = getDb()
    const previo = db.prepare('SELECT * FROM conceptos_empleado WHERE id = ?').get(id)
    if (!previo) return { ok: false, mensaje: 'Concepto no encontrado' }

    const error = validar(db, { ...data, empleado_id: previo.empleado_id })
    if (error) return { ok: false, mensaje: error }

    db.prepare(
      `UPDATE conceptos_empleado
       SET clave = ?, tipo = ?, descripcion = ?, calculo = ?, monto = ?, gravable = ?,
           numero_credito = ?, total_credito = ?, fecha_inicio = ?, fecha_fin = ?, notas = ?
       WHERE id = ?`
    ).run(
      data.clave, tipoDe(data.clave), oNulo(data.descripcion),
      data.calculo === 'porcentaje' ? 'porcentaje' : 'fijo', num(data.monto),
      data.gravable === false ? 0 : 1, oNulo(data.numero_credito), num(data.total_credito),
      oNulo(data.fecha_inicio), oNulo(data.fecha_fin), oNulo(data.notas), id
    )
    return { ok: true }
  })

  ipcMain.handle('conceptos:toggleActivo', (event, { id, activo }) => {
    getDb().prepare('UPDATE conceptos_empleado SET activo = ? WHERE id = ?').run(activo ? 1 : 0, id)
    return { ok: true }
  })

  ipcMain.handle('conceptos:eliminar', (event, id) => {
    const db = getDb()
    const aplicado = db.prepare(
      'SELECT COUNT(*) AS n FROM concepto_aplicaciones WHERE concepto_id = ?'
    ).get(id).n
    if (aplicado > 0) {
      return {
        ok: false,
        mensaje: `No se puede eliminar: ya se aplicó en ${aplicado} recibo(s). Desactívalo para que deje de descontarse.`
      }
    }
    db.prepare('DELETE FROM conceptos_empleado WHERE id = ?').run(id)
    return { ok: true }
  })

  // Historial de descuentos de un credito, para cotejar contra el estado de cuenta.
  ipcMain.handle('conceptos:aplicaciones', (event, concepto_id) => {
    return getDb().prepare(
      `SELECT a.*, p.nombre AS periodo, p.fecha_inicio, p.fecha_fin, p.estatus
       FROM concepto_aplicaciones a
       JOIN nomina_periodos p ON p.id = a.periodo_id
       WHERE a.concepto_id = ?
       ORDER BY p.fecha_inicio DESC`
    ).all(concepto_id)
  })

  // ---------------------------------------------------------------- historico de pagos

  ipcMain.handle('conceptos:historico', (event, concepto_id) => {
    return getDb().prepare('SELECT * FROM concepto_historico WHERE concepto_id = ? ORDER BY fecha DESC, id DESC').all(concepto_id)
  })

  ipcMain.handle('conceptos:historicoAgregar', (event, { concepto_id, fecha, importe, nota }) => {
    const db = getDb()
    if (!db.prepare('SELECT id FROM conceptos_empleado WHERE id = ?').get(concepto_id)) {
      return { ok: false, mensaje: 'Concepto no encontrado' }
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha || '')) return { ok: false, mensaje: 'Captura la fecha del pago' }
    if (num(importe) <= 0) return { ok: false, mensaje: 'El importe debe ser mayor a 0' }
    const info = db.prepare('INSERT INTO concepto_historico (concepto_id, fecha, importe, nota) VALUES (?, ?, ?, ?)')
      .run(concepto_id, fecha, round2(num(importe)), oNulo(nota))
    return { ok: true, id: Number(info.lastInsertRowid) }
  })

  ipcMain.handle('conceptos:historicoEliminar', (event, id) => {
    getDb().prepare('DELETE FROM concepto_historico WHERE id = ?').run(id)
    return { ok: true }
  })

  ipcMain.handle('conceptos:plantillaHistorico', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Guardar plantilla de histórico de préstamos y descuentos',
      defaultPath: 'plantilla-historico-descuentos.xlsx',
      filters: [{ name: 'Excel', extensions: ['xlsx'] }]
    })
    if (canceled || !filePath) return { ok: false, canceled: true }
    try {
      plantillaHistorico(filePath)
      return { ok: true, ruta: filePath }
    } catch (e) {
      return { ok: false, mensaje: `No se pudo guardar la plantilla: ${e.message}` }
    }
  })

  ipcMain.handle('conceptos:importarHistorico', async (event, { usuario_id } = {}) => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Selecciona el archivo con el histórico',
      filters: [{ name: 'Excel o CSV', extensions: ['xlsx', 'xls', 'csv'] }],
      properties: ['openFile']
    })
    if (canceled || !filePaths[0]) return { ok: false, canceled: true }
    return importarHistorico(getDb(), filePaths[0], usuario_id)
  })

  // Lo aplicado a un recibo, desglosado. Alimenta el editor y el PDF del recibo.
  ipcMain.handle('conceptos:delRecibo', (event, recibo_id) => {
    return getDb().prepare(
      `SELECT a.importe, c.clave, c.tipo, c.descripcion, c.numero_credito, c.gravable
       FROM concepto_aplicaciones a
       JOIN conceptos_empleado c ON c.id = a.concepto_id
       WHERE a.recibo_id = ?
       ORDER BY c.tipo, c.clave`
    ).all(recibo_id)
  })

  // Creditos con saldo vivo en toda la plantilla.
  ipcMain.handle('conceptos:creditosActivos', () => {
    const db = getDb()
    const filas = db.prepare(
      `SELECT c.*, (e.nombre || ' ' || e.apellido_paterno || ' ' || COALESCE(e.apellido_materno, '')) AS empleado,
              e.numero_empleado, d.nombre AS departamento
       FROM conceptos_empleado c
       JOIN empleados e ON e.id = c.empleado_id
       LEFT JOIN departamentos d ON d.id = e.departamento_id
       WHERE c.total_credito > 0 AND c.activo = 1 AND e.estatus = 'activo'
       ORDER BY c.clave, e.apellido_paterno`
    ).all()
    return filas.map((c) => conSaldo(db, c)).filter((c) => !c.liquidado)
  })
}

export const ETIQUETA_CONCEPTO = {
  bono: 'Bono',
  puntualidad: 'Bono de puntualidad',
  asistencia: 'Bono de asistencia',
  productividad: 'Bono de productividad',
  comision: 'Comisiones',
  despensa: 'Vales de despensa',
  transporte: 'Ayuda de transporte',
  otra_percepcion: 'Otra percepción',
  infonavit: 'INFONAVIT',
  fonacot: 'FONACOT',
  prestamo: 'Préstamo',
  caja_ahorro: 'Caja de ahorro',
  pension_alimenticia: 'Pensión alimenticia',
  sindicato: 'Cuota sindical',
  otra_deduccion: 'Otra deducción'
}

// ------------------------------------------------------------------ importacion de historico

const COLUMNAS_HISTORICO = [
  ['numero_empleado', 'E001', 'Número de empleado tal como está dado de alta (obligatorio).'],
  ['tipo', 'prestamo', 'prestamo, infonavit, fonacot, caja_ahorro, pension_alimenticia, sindicato u otra_deduccion (también acepta el nombre, p. ej. "Préstamo").'],
  ['numero_credito', 'PR-001', 'Folio o número del crédito. Junto con empleado y tipo identifica el préstamo; si no existe se crea.'],
  ['total_credito', 6000, 'Monto total del crédito (0 si es un descuento sin saldo).'],
  ['descuento_por_periodo', 500, 'Importe que se descontará en cada nómina de aquí en adelante (solo al crear el préstamo).'],
  ['fecha_pago', '2026-05-15', 'Fecha del pago histórico (AAAA-MM-DD). Déjala vacía si solo quieres dar de alta el préstamo.'],
  ['importe_pagado', 500, 'Importe descontado en ese pago histórico.'],
  ['nota', 'Quincena 10', 'Opcional.']
]

function plantillaHistorico(ruta) {
  const libro = XLSX.utils.book_new()
  const hoja = XLSX.utils.aoa_to_sheet([
    COLUMNAS_HISTORICO.map((c) => c[0]),
    ['E001', 'prestamo', 'PR-001', 6000, 500, '2026-05-15', 500, 'Quincena 10'],
    ['E001', 'prestamo', 'PR-001', 6000, 500, '2026-05-31', 500, 'Quincena 11']
  ])
  hoja['!cols'] = COLUMNAS_HISTORICO.map(() => ({ wch: 22 }))
  XLSX.utils.book_append_sheet(libro, hoja, 'Historico')
  const ayuda = XLSX.utils.aoa_to_sheet([
    ['Columna', 'Indicaciones'],
    ...COLUMNAS_HISTORICO.map((c) => [c[0], c[2]]),
    [],
    ['Nota', 'Una fila por pago histórico. Las filas de ejemplo son para borrar. Volver a importar el mismo archivo no duplica pagos (misma fecha e importe).']
  ])
  ayuda['!cols'] = [{ wch: 24 }, { wch: 100 }]
  XLSX.utils.book_append_sheet(libro, ayuda, 'Instrucciones')
  XLSX.writeFile(libro, ruta)
}

const sinAcentos = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase()

function claveDeTipo(valor) {
  const v = sinAcentos(valor).replace(/\s+/g, '_')
  if (DESTINO[v] && tipoDe(v) === 'deduccion') return v
  for (const [clave, etiqueta] of Object.entries(ETIQUETA_CONCEPTO)) {
    if (tipoDe(clave) === 'deduccion' && sinAcentos(etiqueta).replace(/\s+/g, '_') === v) return clave
  }
  return null
}

// Acepta 'AAAA-MM-DD', 'DD/MM/AAAA', fechas de Excel (Date) o numeros de serie.
function aFecha(valor) {
  if (valor === '' || valor == null) return ''
  if (valor instanceof Date) return Number.isNaN(valor.getTime()) ? null : valor.toISOString().slice(0, 10)
  if (typeof valor === 'number') {
    const d = XLSX.SSF.parse_date_code(valor)
    return d ? `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` : null
  }
  const t = String(valor).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(t)
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null
}

export function importarHistorico(db, ruta, usuario_id) {
  let filas
  try {
    const libro = XLSX.readFile(ruta, { cellDates: true })
    const hoja = libro.SheetNames.find((n) => sinAcentos(n) === 'historico') || libro.SheetNames[0]
    filas = XLSX.utils.sheet_to_json(libro.Sheets[hoja], { defval: '', raw: true })
  } catch (e) {
    return { ok: false, mensaje: `No se pudo leer el archivo: ${e.message}` }
  }
  if (!filas.length) return { ok: false, mensaje: 'El archivo no tiene filas' }

  const errores = []
  let conceptosCreados = 0
  let pagos = 0
  let duplicados = 0

  db.exec('BEGIN')
  try {
    filas.forEach((original, i) => {
      const fila = {}
      for (const [k, v] of Object.entries(original)) fila[sinAcentos(k).replace(/\s+/g, '_')] = v
      if (Object.values(fila).every((v) => v === '' || v == null)) return
      const n = i + 2
      const falla = (mensaje) => errores.push({ fila: n, mensaje })

      const numero = limpiar(String(fila.numero_empleado ?? ''))
      const empleado = numero
        ? db.prepare('SELECT id FROM empleados WHERE lower(numero_empleado) = lower(?)').get(numero)
        : null
      if (!empleado) return falla(`No existe el empleado "${numero}"`)

      const clave = claveDeTipo(fila.tipo)
      if (!clave) return falla(`Tipo de descuento no reconocido: "${fila.tipo}"`)

      const fecha = aFecha(fila.fecha_pago)
      if (fecha === null) return falla('Fecha de pago inválida (usa AAAA-MM-DD)')
      const pagado = num(fila.importe_pagado)
      if ((fecha && pagado <= 0) || (!fecha && pagado > 0)) {
        return falla('Para un pago histórico captura fecha_pago e importe_pagado')
      }
      if (num(fila.total_credito) < 0 || num(fila.descuento_por_periodo) < 0 || pagado < 0) {
        return falla('Los importes no pueden ser negativos')
      }

      const folio = oNulo(fila.numero_credito === '' ? null : String(fila.numero_credito))
      let concepto = db.prepare(
        `SELECT id FROM conceptos_empleado
         WHERE empleado_id = ? AND clave = ? AND COALESCE(numero_credito, '') = COALESCE(?, '')`
      ).get(empleado.id, clave, folio)

      if (!concepto) {
        const monto = num(fila.descuento_por_periodo)
        if (monto <= 0) return falla('Para crear el descuento captura descuento_por_periodo mayor a 0')
        const info = db.prepare(
          `INSERT INTO conceptos_empleado (empleado_id, tipo, clave, descripcion, calculo, monto, gravable,
                                           numero_credito, total_credito, notas, usuario_id)
           VALUES (?, 'deduccion', ?, NULL, 'fijo', ?, 0, ?, ?, 'Importado del histórico', ?)`
        ).run(empleado.id, clave, monto, folio, num(fila.total_credito), usuario_id || null)
        concepto = { id: Number(info.lastInsertRowid) }
        conceptosCreados += 1
      }

      if (fecha) {
        const igual = db.prepare(
          'SELECT id FROM concepto_historico WHERE concepto_id = ? AND fecha = ? AND importe = ?'
        ).get(concepto.id, fecha, round2(pagado))
        if (igual) {
          duplicados += 1
          return
        }
        db.prepare('INSERT INTO concepto_historico (concepto_id, fecha, importe, nota) VALUES (?, ?, ?, ?)')
          .run(concepto.id, fecha, round2(pagado), oNulo(fila.nota === '' ? null : String(fila.nota)))
        pagos += 1
      }
    })
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    return { ok: false, mensaje: `No se pudo importar: ${e.message}` }
  }

  // Un credito que el historico ya liquido no debe seguir descontandose en las nominas nuevas.
  for (const c of db.prepare('SELECT * FROM conceptos_empleado WHERE total_credito > 0 AND activo = 1').all()) {
    if (conSaldo(db, c).liquidado) db.prepare('UPDATE conceptos_empleado SET activo = 0 WHERE id = ?').run(c.id)
  }

  return { ok: true, conceptosCreados, pagos, duplicados, errores }
}
