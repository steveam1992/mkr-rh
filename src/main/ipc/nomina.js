import { BrowserWindow, dialog } from 'electron'
import fs from 'fs'
import { limpiar, oNulo, num, hoy, round2, sumarDias, esFechaIso, enRango } from '../utils'
import { calcularIsr, cuotaObreroImss, montoHorasExtra, aguinaldoProporcional } from '../lft'
import { DESTINO, ETIQUETA_CONCEPTO, vigentesPara, importeDe } from './conceptos'

const TIPOS = { semanal: 7, catorcenal: 14, quincenal: 15, mensual: 30 }

// Campos del recibo que pueden venir de los conceptos fijos del empleado.
const CAMPOS_CONCEPTO = ['bonos', 'otras_percepciones', 'infonavit', 'fonacot', 'prestamos', 'otras_deducciones']

// Campos del recibo que el usuario puede capturar a mano, con su tope razonable (minimo siempre 0).
const MAX_MONTO = 10_000_000
const EDITABLES_RECIBO = {
  dias_trabajados: 366, dias_falta: 366, dias_incapacidad: 366, dias_vacaciones: 366, horas_extra: 1000,
  monto_horas_extra: MAX_MONTO, prima_vacacional: MAX_MONTO, aguinaldo: MAX_MONTO, bonos: MAX_MONTO,
  otras_percepciones: MAX_MONTO, infonavit: MAX_MONTO, fonacot: MAX_MONTO, prestamos: MAX_MONTO,
  otras_deducciones: MAX_MONTO, percepciones_exentas: MAX_MONTO, salario_diario: MAX_MONTO
}

// Devuelve solo los campos editables ya validados, o { error }.
function validarEdicionRecibo(data) {
  if (!data || typeof data !== 'object') return { error: 'Datos del recibo no válidos' }
  const limpio = {}
  for (const [campo, tope] of Object.entries(EDITABLES_RECIBO)) {
    if (data[campo] === undefined) continue
    if (!enRango(data[campo], 0, tope) || (campo === 'salario_diario' && !(Number(data[campo]) > 0))) {
      return { error: `El valor de "${campo}" no es válido (debe estar entre 0 y ${tope.toLocaleString('en-US')})` }
    }
    limpio[campo] = data[campo]
  }
  if (data.notas !== undefined) limpio.notas = oNulo(String(data.notas).slice(0, 500))
  return { limpio }
}

// Reparte los conceptos vigentes del empleado en los renglones del recibo. Los creditos
// (FONACOT, INFONAVIT, prestamos) se topan a lo que falta por pagar, de modo que el
// ultimo descuento sea el remanente exacto y no se pase.
function conceptosDelPeriodo(db, empleado, periodo, sueldoPeriodo) {
  const campos = {}
  const aplicaciones = []
  let exentas = 0

  for (const concepto of vigentesPara(db, empleado.id, periodo)) {
    if (concepto.liquidado) continue

    const importe = importeDe(concepto, { sueldoPeriodo, saldoDisponible: concepto.saldo })
    if (importe <= 0) continue

    const campo = DESTINO[concepto.clave] || (concepto.tipo === 'percepcion' ? 'otras_percepciones' : 'otras_deducciones')
    campos[campo] = round2((campos[campo] || 0) + importe)
    if (concepto.tipo === 'percepcion' && !concepto.gravable) exentas = round2(exentas + importe)

    aplicaciones.push({ concepto_id: concepto.id, importe })
  }

  return { campos, aplicaciones, exentas }
}

function contexto(db) {
  return {
    cfg: db.prepare('SELECT * FROM configuracion WHERE id = 1').get(),
    tarifa: db.prepare('SELECT * FROM isr_tarifa ORDER BY limite_inferior').all()
  }
}

// Fechas de un evento (vacaciones, incapacidad, permiso) que caen dentro del periodo.
function fechasDentro(inicioEvento, finEvento, inicioPeriodo, finPeriodo) {
  const desde = inicioEvento > inicioPeriodo ? inicioEvento : inicioPeriodo
  const hasta = finEvento < finPeriodo ? finEvento : finPeriodo
  const fechas = []
  let cursor = desde
  while (cursor <= hasta) {
    fechas.push(cursor)
    cursor = sumarDias(cursor, 1)
  }
  return fechas
}

// Se trabaja con conjuntos de fechas, no con sumas de dias: un mismo dia capturado
// como falta en asistencia y como permiso sin goce descontaria dos veces.
function incidenciasDelPeriodo(db, empleado, periodo) {
  const { fecha_inicio: inicio, fecha_fin: fin } = periodo

  const horasExtra = db.prepare(
    `SELECT COALESCE(SUM(horas_extra), 0) AS h FROM asistencia
     WHERE empleado_id = ? AND fecha BETWEEN ? AND ?`
  ).get(empleado.id, inicio, fin).h

  const incapacidades = db.prepare(
    'SELECT * FROM incapacidades WHERE empleado_id = ? AND fecha_inicio <= ? AND fecha_fin >= ?'
  ).all(empleado.id, fin, inicio)
  const diasIncapacidad = new Set(
    incapacidades.flatMap((i) => fechasDentro(i.fecha_inicio, i.fecha_fin, inicio, fin))
  )

  const vacaciones = db.prepare(
    `SELECT * FROM vacaciones WHERE empleado_id = ? AND estatus IN ('aprobada', 'disfrutada')
     AND fecha_inicio <= ? AND fecha_fin >= ?`
  ).all(empleado.id, fin, inicio)
  const diasVacaciones = new Set(
    vacaciones.flatMap((v) => fechasDentro(v.fecha_inicio, v.fecha_fin, inicio, fin))
  )
  const diasPrima = new Set(
    vacaciones.filter((v) => v.pagar_prima)
      .flatMap((v) => fechasDentro(v.fecha_inicio, v.fecha_fin, inicio, fin))
  )

  const permisos = db.prepare(
    `SELECT * FROM permisos
     WHERE empleado_id = ? AND estatus = 'aprobado' AND descuenta = 1
       AND fecha_inicio <= ? AND fecha_fin >= ?`
  ).all(empleado.id, fin, inicio)
  const faltasAsistencia = db.prepare(
    `SELECT fecha FROM asistencia
     WHERE empleado_id = ? AND fecha BETWEEN ? AND ? AND estatus = 'falta'`
  ).all(empleado.id, inicio, fin).map((r) => r.fecha)

  // Una incapacidad o unas vacaciones mandan sobre la falta: ese dia ya se contabiliza aparte.
  const diasFalta = new Set([
    ...permisos.flatMap((p) => fechasDentro(p.fecha_inicio, p.fecha_fin, inicio, fin)),
    ...faltasAsistencia
  ].filter((f) => !diasIncapacidad.has(f) && !diasVacaciones.has(f)))

  return {
    dias_falta: diasFalta.size,
    dias_incapacidad: diasIncapacidad.size,
    dias_vacaciones: diasVacaciones.size,
    dias_prima: diasPrima.size,
    horas_extra: round2(horasExtra)
  }
}

// Recalcula percepciones, deducciones y neto de un recibo. Se usa tanto al generar la
// nomina como cada vez que el usuario edita un importe a mano.
function recalcular(recibo, empleado, { cfg, tarifa }) {
  const sd = num(recibo.salario_diario) || num(empleado.salario_diario)
  const dias = num(recibo.dias_trabajados)
  const uma = num(cfg.uma_diaria, 113.14)

  const sueldo = round2(sd * dias)
  const montoExtra = num(recibo.monto_horas_extra) ||
    montoHorasExtra({ salarioDiario: sd, horas: num(recibo.horas_extra) })
  const primaVacacional = num(recibo.prima_vacacional)
  const aguinaldo = num(recibo.aguinaldo)
  const bonos = num(recibo.bonos)
  const otrasPercepciones = num(recibo.otras_percepciones)

  const totalPercepciones = round2(
    sueldo + montoExtra + primaVacacional + aguinaldo + bonos + otrasPercepciones
  )

  const descuentoFaltas = round2(sd * (num(recibo.dias_falta) + num(recibo.dias_incapacidad)))

  // Exenciones del art. 93 LISR que se aplican solas: aguinaldo hasta 30 UMA y prima
  // vacacional hasta 15 UMA. Ademas, los conceptos del empleado marcados como no
  // gravables (despensa, transporte...) ya vienen sumados en percepciones_exentas.
  const aguinaldoExento = Math.min(aguinaldo, 30 * uma)
  const primaExenta = Math.min(primaVacacional, 15 * uma)
  const exentas = num(recibo.percepciones_exentas)
  const baseGravable = Math.max(
    0,
    round2(totalPercepciones - aguinaldoExento - primaExenta - exentas - descuentoFaltas)
  )

  const impuesto = calcularIsr({
    baseGravable,
    diasPeriodo: dias || 1,
    tarifa,
    subsidioMensual: num(cfg.subsidio_mensual),
    subsidioTope: num(cfg.subsidio_tope)
  })

  const imss = cuotaObreroImss({
    sbc: num(empleado.salario_diario_integrado) || sd,
    dias,
    uma
  }).total

  const infonavit = num(recibo.infonavit)
  const fonacot = num(recibo.fonacot)
  const prestamos = num(recibo.prestamos)
  const otrasDeducciones = num(recibo.otras_deducciones)

  const totalDeducciones = round2(
    impuesto.retencion + imss + infonavit + fonacot + prestamos + descuentoFaltas + otrasDeducciones
  )

  return {
    ...recibo,
    salario_diario: sd,
    sueldo,
    monto_horas_extra: round2(montoExtra),
    total_percepciones: totalPercepciones,
    percepciones_exentas: round2(exentas),
    isr: impuesto.isr,
    subsidio: impuesto.subsidio,
    imss,
    descuento_faltas: descuentoFaltas,
    total_deducciones: totalDeducciones,
    neto: round2(totalPercepciones - totalDeducciones)
  }
}

function guardarRecibo(db, recibo) {
  db.prepare(
    `INSERT INTO nomina_recibos (
        periodo_id, empleado_id, dias_trabajados, dias_falta, dias_incapacidad, dias_vacaciones,
        salario_diario, sueldo, horas_extra, monto_horas_extra, prima_vacacional, aguinaldo,
        bonos, otras_percepciones, total_percepciones, percepciones_exentas, isr, subsidio,
        imss, infonavit, fonacot, prestamos, descuento_faltas, otras_deducciones,
        total_deducciones, neto, notas)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (periodo_id, empleado_id) DO UPDATE SET
        dias_trabajados = excluded.dias_trabajados,
        dias_falta = excluded.dias_falta,
        dias_incapacidad = excluded.dias_incapacidad,
        dias_vacaciones = excluded.dias_vacaciones,
        salario_diario = excluded.salario_diario,
        sueldo = excluded.sueldo,
        horas_extra = excluded.horas_extra,
        monto_horas_extra = excluded.monto_horas_extra,
        prima_vacacional = excluded.prima_vacacional,
        aguinaldo = excluded.aguinaldo,
        bonos = excluded.bonos,
        otras_percepciones = excluded.otras_percepciones,
        total_percepciones = excluded.total_percepciones,
        percepciones_exentas = excluded.percepciones_exentas,
        isr = excluded.isr,
        subsidio = excluded.subsidio,
        imss = excluded.imss,
        infonavit = excluded.infonavit,
        fonacot = excluded.fonacot,
        prestamos = excluded.prestamos,
        descuento_faltas = excluded.descuento_faltas,
        otras_deducciones = excluded.otras_deducciones,
        total_deducciones = excluded.total_deducciones,
        neto = excluded.neto,
        notas = excluded.notas`
  ).run(
    recibo.periodo_id, recibo.empleado_id, num(recibo.dias_trabajados), num(recibo.dias_falta),
    num(recibo.dias_incapacidad), num(recibo.dias_vacaciones), num(recibo.salario_diario),
    num(recibo.sueldo), num(recibo.horas_extra), num(recibo.monto_horas_extra),
    num(recibo.prima_vacacional), num(recibo.aguinaldo), num(recibo.bonos),
    num(recibo.otras_percepciones), num(recibo.total_percepciones),
    num(recibo.percepciones_exentas), num(recibo.isr), num(recibo.subsidio), num(recibo.imss),
    num(recibo.infonavit), num(recibo.fonacot), num(recibo.prestamos),
    num(recibo.descuento_faltas), num(recibo.otras_deducciones), num(recibo.total_deducciones),
    num(recibo.neto), oNulo(recibo.notas)
  )
}

function actualizarTotalesPeriodo(db, periodo_id) {
  const t = db.prepare(
    `SELECT COUNT(*) AS n,
            COALESCE(SUM(total_percepciones), 0) AS p,
            COALESCE(SUM(total_deducciones), 0) AS d,
            COALESCE(SUM(neto), 0) AS neto
     FROM nomina_recibos WHERE periodo_id = ?`
  ).get(periodo_id)
  db.prepare(
    `UPDATE nomina_periodos
     SET num_empleados = ?, total_percepciones = ?, total_deducciones = ?, total_neto = ?
     WHERE id = ?`
  ).run(t.n, round2(t.p), round2(t.d), round2(t.neto), periodo_id)
}

export function register(ipcMain, getDb) {
  ipcMain.handle('nomina:periodos', () => {
    return getDb().prepare(
      `SELECT p.*, u.nombre AS usuario
       FROM nomina_periodos p
       LEFT JOIN usuarios u ON u.id = p.usuario_id
       ORDER BY p.fecha_inicio DESC`
    ).all()
  })

  ipcMain.handle('nomina:crearPeriodo', (event, data) => {
    const db = getDb()
    if (!limpiar(data.nombre)) return { ok: false, mensaje: 'Escribe el nombre del periodo' }
    if (!esFechaIso(data.fecha_inicio) || !esFechaIso(data.fecha_fin)) {
      return { ok: false, mensaje: 'Captura fechas válidas (AAAA-MM-DD) para el periodo' }
    }
    if (data.fecha_pago && !esFechaIso(data.fecha_pago)) return { ok: false, mensaje: 'La fecha de pago no es válida' }
    if (data.dias !== undefined && data.dias !== null && data.dias !== '' && !enRango(data.dias, 1, 366)) {
      return { ok: false, mensaje: 'Los días del periodo deben estar entre 1 y 366' }
    }
    if (data.fecha_fin < data.fecha_inicio) return { ok: false, mensaje: 'La fecha de fin no puede ser anterior al inicio' }

    const traslape = db.prepare(
      'SELECT * FROM nomina_periodos WHERE fecha_inicio <= ? AND fecha_fin >= ?'
    ).get(data.fecha_fin, data.fecha_inicio)
    if (traslape) return { ok: false, mensaje: `El periodo se empalma con "${traslape.nombre}"` }

    const tipo = TIPOS[data.tipo] ? data.tipo : 'quincenal'
    const dias = num(data.dias) || TIPOS[tipo]

    const info = db.prepare(
      `INSERT INTO nomina_periodos (nombre, tipo, fecha_inicio, fecha_fin, fecha_pago, dias, usuario_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      limpiar(data.nombre), tipo, data.fecha_inicio, data.fecha_fin,
      oNulo(data.fecha_pago) || data.fecha_fin, dias, data.usuario_id || null
    )
    return { ok: true, id: Number(info.lastInsertRowid) }
  })

  // Arma los recibos del periodo tomando la plantilla activa y las incidencias ya
  // capturadas. Se puede volver a ejecutar: los importes manuales se conservan.
  ipcMain.handle('nomina:generar', (event, { periodo_id, conservarManuales = true }) => {
    const db = getDb()
    const periodo = db.prepare('SELECT * FROM nomina_periodos WHERE id = ?').get(periodo_id)
    if (!periodo) return { ok: false, mensaje: 'Periodo no encontrado' }
    if (periodo.estatus === 'cerrado') return { ok: false, mensaje: 'El periodo ya está cerrado' }

    const ctx = contexto(db)
    const empleados = db.prepare(
      `SELECT * FROM empleados
       WHERE estatus = 'activo' AND fecha_ingreso <= ?
       ORDER BY apellido_paterno, nombre`
    ).all(periodo.fecha_fin)

    const previos = new Map(
      db.prepare('SELECT * FROM nomina_recibos WHERE periodo_id = ?').all(periodo_id).map((r) => [r.empleado_id, r])
    )

    // Cuanto de cada renglon venia de conceptos en la corrida anterior. Se necesita para
    // separar la parte capturada a mano de la automatica: sin esto, un concepto que vence
    // o se desactiva dejaria su importe pegado en el recibo.
    const conceptoPrevio = new Map()
    for (const fila of db.prepare(
      `SELECT r.empleado_id, c.clave, SUM(a.importe) AS total
       FROM concepto_aplicaciones a
       JOIN nomina_recibos r ON r.id = a.recibo_id
       JOIN conceptos_empleado c ON c.id = a.concepto_id
       WHERE a.periodo_id = ?
       GROUP BY r.empleado_id, c.clave`
    ).all(periodo_id)) {
      const campo = DESTINO[fila.clave]
      if (!campo) continue
      const porCampo = conceptoPrevio.get(fila.empleado_id) || {}
      porCampo[campo] = round2((porCampo[campo] || 0) + num(fila.total))
      conceptoPrevio.set(fila.empleado_id, porCampo)
    }

    db.exec('BEGIN')
    try {
      // Se rehacen desde cero: si no, regenerar el periodo amortizaria dos veces.
      db.prepare('DELETE FROM concepto_aplicaciones WHERE periodo_id = ?').run(periodo_id)

      for (const empleado of empleados) {
        const incidencias = incidenciasDelPeriodo(db, empleado, periodo)
        const previo = conservarManuales ? previos.get(empleado.id) : null

        const diasPeriodo = num(periodo.dias)
        const primaVacacional = incidencias.dias_prima > 0
          ? round2(empleado.salario_diario * incidencias.dias_prima * num(ctx.cfg.prima_vacacional) / 100)
          : num(previo?.prima_vacacional)

        const sueldoPeriodo = round2(num(empleado.salario_diario) * diasPeriodo)
        const conceptos = conceptosDelPeriodo(db, empleado, periodo, sueldoPeriodo)

        const base = {
          periodo_id,
          empleado_id: empleado.id,
          dias_trabajados: diasPeriodo,
          dias_falta: incidencias.dias_falta,
          dias_incapacidad: incidencias.dias_incapacidad,
          dias_vacaciones: incidencias.dias_vacaciones,
          salario_diario: empleado.salario_diario,
          horas_extra: incidencias.horas_extra,
          monto_horas_extra: 0,
          prima_vacacional: primaVacacional,
          aguinaldo: num(previo?.aguinaldo),
          percepciones_exentas: conceptos.exentas,
          notas: previo?.notas || null
        }

        // Cada renglon se rearma como "lo capturado a mano" + "lo que aportan los
        // conceptos vigentes ahora". Lo manual sobrevive a regenerar; lo automatico se
        // recalcula siempre, asi que un concepto vencido desaparece del recibo.
        const previoConcepto = conceptoPrevio.get(empleado.id) || {}
        for (const campo of CAMPOS_CONCEPTO) {
          const manual = Math.max(0, round2(num(previo?.[campo]) - num(previoConcepto[campo])))
          base[campo] = round2(manual + num(conceptos.campos[campo]))
        }

        guardarRecibo(db, recalcular(base, empleado, ctx))

        if (conceptos.aplicaciones.length) {
          const recibo = db.prepare(
            'SELECT id FROM nomina_recibos WHERE periodo_id = ? AND empleado_id = ?'
          ).get(periodo_id, empleado.id)
          const stmt = db.prepare(
            'INSERT INTO concepto_aplicaciones (concepto_id, periodo_id, recibo_id, importe) VALUES (?, ?, ?, ?)'
          )
          for (const a of conceptos.aplicaciones) stmt.run(a.concepto_id, periodo_id, recibo.id, a.importe)
        }
      }

      // Un empleado dado de baja despues de generar deja de aparecer en el periodo.
      const ids = empleados.map((e) => e.id)
      for (const [empleadoId] of previos) {
        if (!ids.includes(empleadoId)) {
          db.prepare('DELETE FROM nomina_recibos WHERE periodo_id = ? AND empleado_id = ?')
            .run(periodo_id, empleadoId)
        }
      }

      actualizarTotalesPeriodo(db, periodo_id)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      return { ok: false, mensaje: `No se pudo generar la nómina: ${e.message}` }
    }

    return { ok: true, empleados: empleados.length }
  })

  ipcMain.handle('nomina:recibos', (event, periodo_id) => {
    return getDb().prepare(
      `SELECT r.*, (e.nombre || ' ' || e.apellido_paterno || ' ' || COALESCE(e.apellido_materno, '')) AS empleado,
              e.numero_empleado, e.rfc, e.curp, e.nss, e.salario_diario_integrado, e.correo,
              (SELECT n.estatus FROM nomina_envios n WHERE n.recibo_id = r.id ORDER BY n.id DESC LIMIT 1) AS envio_estatus,
              (SELECT n.enviado_en FROM nomina_envios n WHERE n.recibo_id = r.id ORDER BY n.id DESC LIMIT 1) AS envio_fecha,
              d.nombre AS departamento, p.nombre AS puesto
       FROM nomina_recibos r
       JOIN empleados e ON e.id = r.empleado_id
       LEFT JOIN departamentos d ON d.id = e.departamento_id
       LEFT JOIN puestos p ON p.id = e.puesto_id
       WHERE r.periodo_id = ?
       ORDER BY e.apellido_paterno, e.nombre`
    ).all(periodo_id)
  })

  ipcMain.handle('nomina:actualizarRecibo', (event, { id, data }) => {
    const db = getDb()
    const recibo = db.prepare('SELECT * FROM nomina_recibos WHERE id = ?').get(id)
    if (!recibo) return { ok: false, mensaje: 'Recibo no encontrado' }

    const periodo = db.prepare('SELECT * FROM nomina_periodos WHERE id = ?').get(recibo.periodo_id)
    if (periodo.estatus === 'cerrado') return { ok: false, mensaje: 'El periodo está cerrado' }

    const empleado = db.prepare('SELECT * FROM empleados WHERE id = ?').get(recibo.empleado_id)
    const ctx = contexto(db)

    const { limpio, error } = validarEdicionRecibo(data)
    if (error) return { ok: false, mensaje: error }
    const actualizado = recalcular({ ...recibo, ...limpio, id }, empleado, ctx)
    guardarRecibo(db, actualizado)
    actualizarTotalesPeriodo(db, recibo.periodo_id)
    return { ok: true, recibo: db.prepare('SELECT * FROM nomina_recibos WHERE id = ?').get(id) }
  })

  // Sugerencia de aguinaldo proporcional al 31 de diciembre del ano del periodo.
  ipcMain.handle('nomina:calcularAguinaldo', (event, periodo_id) => {
    const db = getDb()
    const periodo = db.prepare('SELECT * FROM nomina_periodos WHERE id = ?').get(periodo_id)
    if (!periodo) return { ok: false, mensaje: 'Periodo no encontrado' }

    const cfg = db.prepare('SELECT * FROM configuracion WHERE id = 1').get()
    const anio = Number(String(periodo.fecha_fin).slice(0, 4))
    const recibos = db.prepare(
      `SELECT r.*, e.fecha_ingreso, e.salario_diario,
              (e.nombre || ' ' || e.apellido_paterno) AS empleado
       FROM nomina_recibos r JOIN empleados e ON e.id = r.empleado_id
       WHERE r.periodo_id = ?`
    ).all(periodo_id)

    return {
      ok: true,
      sugerencias: recibos.map((r) => {
        const calculo = aguinaldoProporcional({
          salarioDiario: r.salario_diario,
          diasAguinaldo: cfg.dias_aguinaldo,
          fechaIngreso: r.fecha_ingreso,
          anio,
          alDia: `${anio}-12-31`
        })
        return { recibo_id: r.id, empleado: r.empleado, ...calculo }
      })
    }
  })

  ipcMain.handle('nomina:aplicarAguinaldo', (event, { periodo_id, sugerencias }) => {
    const db = getDb()
    const periodo = db.prepare('SELECT * FROM nomina_periodos WHERE id = ?').get(periodo_id)
    if (!periodo) return { ok: false, mensaje: 'Periodo no encontrado' }
    if (periodo.estatus === 'cerrado') return { ok: false, mensaje: 'El periodo está cerrado' }

    for (const s of sugerencias || []) {
      if (!Number.isInteger(s?.recibo_id) || !enRango(s.monto, 0, MAX_MONTO)) {
        return { ok: false, mensaje: 'Las sugerencias de aguinaldo no son válidas (montos entre 0 y ' + MAX_MONTO.toLocaleString('en-US') + ')' }
      }
      const r = db.prepare('SELECT periodo_id FROM nomina_recibos WHERE id = ?').get(s.recibo_id)
      if (!r || r.periodo_id !== periodo_id) return { ok: false, mensaje: 'Hay recibos que no pertenecen al periodo' }
    }
    const ctx = contexto(db)
    db.exec('BEGIN')
    try {
      for (const s of sugerencias || []) {
        const recibo = db.prepare('SELECT * FROM nomina_recibos WHERE id = ?').get(s.recibo_id)
        if (!recibo) continue
        const empleado = db.prepare('SELECT * FROM empleados WHERE id = ?').get(recibo.empleado_id)
        guardarRecibo(db, recalcular({ ...recibo, aguinaldo: num(s.monto) }, empleado, ctx))
      }
      actualizarTotalesPeriodo(db, periodo_id)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      return { ok: false, mensaje: 'No se pudo aplicar el aguinaldo' }
    }
    return { ok: true }
  })

  ipcMain.handle('nomina:cerrarPeriodo', (event, periodo_id) => {
    const db = getDb()
    const periodo = db.prepare('SELECT * FROM nomina_periodos WHERE id = ?').get(periodo_id)
    if (!periodo) return { ok: false, mensaje: 'Periodo no encontrado' }
    const n = db.prepare('SELECT COUNT(*) AS n FROM nomina_recibos WHERE periodo_id = ?').get(periodo_id).n
    if (n === 0) return { ok: false, mensaje: 'Genera la nómina antes de cerrar el periodo' }

    db.prepare("UPDATE nomina_periodos SET estatus = 'cerrado' WHERE id = ?").run(periodo_id)
    return { ok: true }
  })

  ipcMain.handle('nomina:reabrirPeriodo', (event, periodo_id) => {
    const db = getDb()
    const periodo = db.prepare('SELECT * FROM nomina_periodos WHERE id = ?').get(periodo_id)
    if (!periodo) return { ok: false, mensaje: 'Periodo no encontrado' }
    db.prepare("UPDATE nomina_periodos SET estatus = 'abierto' WHERE id = ?").run(periodo_id)
    return { ok: true }
  })

  ipcMain.handle('nomina:eliminarPeriodo', (event, periodo_id) => {
    const db = getDb()
    const periodo = db.prepare('SELECT * FROM nomina_periodos WHERE id = ?').get(periodo_id)
    if (!periodo) return { ok: false, mensaje: 'Periodo no encontrado' }
    if (periodo.estatus === 'cerrado') {
      return { ok: false, mensaje: 'Un periodo cerrado no se puede eliminar; primero reábrelo' }
    }
    db.exec('BEGIN')
    try {
      db.prepare('DELETE FROM nomina_recibos WHERE periodo_id = ?').run(periodo_id)
      db.prepare('DELETE FROM nomina_periodos WHERE id = ?').run(periodo_id)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      return { ok: false, mensaje: 'No se pudo eliminar el periodo' }
    }
    return { ok: true }
  })

  ipcMain.handle('nomina:imprimirRecibo', async (event, id) => {
    const db = getDb()
    const datos = cargarRecibo(db, id)
    if (!datos) return { ok: false, mensaje: 'Recibo no encontrado' }
    const { recibo, periodo } = datos

    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Guardar recibo de nómina',
      defaultPath: `recibo-${recibo.numero_empleado || recibo.empleado_id}-${periodo.fecha_fin}.pdf`,
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    })
    if (canceled || !filePath) return { ok: false, canceled: true }

    try {
      fs.writeFileSync(filePath, await pdfDeRecibo(datos))
      return { ok: true, ruta: filePath }
    } catch (e) {
      return { ok: false, mensaje: `No se pudo generar el PDF: ${e.message}` }
    }
  })
}

/** Recibo con los datos del empleado, su periodo, la configuracion y el detalle de conceptos. */
export function cargarRecibo(db, id) {
  const recibo = db.prepare(
    `SELECT r.*, (e.nombre || ' ' || e.apellido_paterno || ' ' || COALESCE(e.apellido_materno, '')) AS empleado,
            e.numero_empleado, e.rfc, e.curp, e.nss, e.fecha_ingreso, e.salario_diario_integrado, e.correo,
            d.nombre AS departamento, p.nombre AS puesto
     FROM nomina_recibos r
     JOIN empleados e ON e.id = r.empleado_id
     LEFT JOIN departamentos d ON d.id = e.departamento_id
     LEFT JOIN puestos p ON p.id = e.puesto_id
     WHERE r.id = ?`
  ).get(id)
  if (!recibo) return null

  const periodo = db.prepare('SELECT * FROM nomina_periodos WHERE id = ?').get(recibo.periodo_id)
  const cfg = db.prepare('SELECT * FROM configuracion WHERE id = 1').get()
  const conceptos = db.prepare(
    `SELECT a.importe, c.clave, c.tipo, c.descripcion, c.numero_credito
     FROM concepto_aplicaciones a
     JOIN conceptos_empleado c ON c.id = a.concepto_id
     WHERE a.recibo_id = ? ORDER BY c.tipo, c.clave`
  ).all(recibo.id)
  return { recibo, periodo, cfg, conceptos }
}

/** PDF (Buffer) del recibo. */
export async function pdfDeRecibo({ recibo, periodo, cfg, conceptos }) {
  const ventana = new BrowserWindow({ show: false, webPreferences: { offscreen: true } })
  try {
    const html = plantillaRecibo({ recibo, periodo, cfg, conceptos })
    await ventana.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    return await ventana.webContents.printToPDF({ pageSize: 'Letter', printBackground: true })
  } finally {
    ventana.destroy()
  }
}

function dinero(n) {
  return Number(n || 0).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })
}

const esc = (t) =>
  String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// --- Importe con letra: "Mil seis pesos 86/100 M.N." ---
const U = ['', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece',
  'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte', 'veintiuno', 'veintidós',
  'veintitrés', 'veinticuatro', 'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve']
const D = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa']
const C = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos',
  'ochocientos', 'novecientos']
const apocope = (s) => s.replace(/veintiuno$/, 'veintiún').replace(/uno$/, 'un')

function menosDeMil(n) {
  if (n === 100) return 'cien'
  const c = Math.floor(n / 100)
  const r = n % 100
  const partes = []
  if (c) partes.push(C[c])
  if (r) {
    if (r < 30) partes.push(U[r])
    else partes.push(D[Math.floor(r / 10)] + (r % 10 ? ` y ${U[r % 10]}` : ''))
  }
  return partes.join(' ')
}

function enteroALetras(n) {
  if (n === 0) return 'cero'
  const millones = Math.floor(n / 1e6)
  const miles = Math.floor((n % 1e6) / 1000)
  const resto = n % 1000
  const partes = []
  if (millones) partes.push(millones === 1 ? 'un millón' : `${apocope(enteroALetras(millones))} millones`)
  if (miles) partes.push(miles === 1 ? 'mil' : `${apocope(menosDeMil(miles))} mil`)
  if (resto) partes.push(menosDeMil(resto))
  return partes.join(' ')
}

export function importeConLetra(monto) {
  const total = Math.round(Math.abs(Number(monto) || 0) * 100)
  const pesos = Math.floor(total / 100)
  const centavos = String(total % 100).padStart(2, '0')
  const unidad = pesos === 1 ? 'peso' : pesos > 0 && pesos % 1e6 === 0 ? 'de pesos' : 'pesos'
  const texto = `${apocope(enteroALetras(pesos))} ${unidad} ${centavos}/100 M.N.`
  return texto.charAt(0).toUpperCase() + texto.slice(1)
}

function plantillaRecibo({ recibo, periodo, cfg, conceptos = [] }) {
  // Cada concepto del empleado va con su propio nombre y, si es un credito, su numero.
  // Lo que se haya capturado a mano en ese mismo renglon se muestra como remanente.
  const detalle = (campo, etiquetaGenerica) => {
    const propios = conceptos.filter((c) => (DESTINO[c.clave] || '') === campo)
    const sumaPropios = propios.reduce((t, c) => t + num(c.importe), 0)
    const manual = round2(num(recibo[campo]) - sumaPropios)

    const filas = propios.map((c) => [
      `${ETIQUETA_CONCEPTO[c.clave] || c.clave}${c.numero_credito ? ` (${c.numero_credito})` : ''}` +
        `${c.descripcion ? ` — ${c.descripcion}` : ''}`,
      c.importe
    ])
    if (manual > 0.005) filas.push([etiquetaGenerica, manual])
    return filas
  }

  const percepciones = [
    ['Sueldo', recibo.sueldo],
    ['Horas extra', recibo.monto_horas_extra],
    ['Prima vacacional', recibo.prima_vacacional],
    ['Aguinaldo', recibo.aguinaldo],
    ...detalle('bonos', 'Bonos'),
    ...detalle('otras_percepciones', 'Otras percepciones')
  ].filter(([, v]) => num(v) > 0)

  const deducciones = [
    ['ISR retenido', round2(num(recibo.isr) - num(recibo.subsidio))],
    ['IMSS', recibo.imss],
    ...detalle('infonavit', 'INFONAVIT'),
    ...detalle('fonacot', 'FONACOT'),
    ...detalle('prestamos', 'Préstamos'),
    ['Faltas e incapacidades', recibo.descuento_faltas],
    ...detalle('otras_deducciones', 'Otras deducciones')
  ].filter(([, v]) => num(v) > 0)

  const filas = (lista) =>
    lista.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="r">${dinero(v)}</td></tr>`).join('')
  const dato = (etiqueta, valor) =>
    `<div class="dato"><b>${etiqueta}:</b><span>${esc(valor === null || valor === undefined || valor === '' ? '—' : valor)}</span></div>`

  const incapacidad = num(recibo.dias_incapacidad) > 0
  const retencionIsr = round2(num(recibo.isr) - num(recibo.subsidio))

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    :root { --acento: #107C6C; --tinta: #2D3436; --suave: #636E72; --linea: #E4E4E7; }
    * { box-sizing: border-box; }
    body { font-family: 'Segoe UI', system-ui, sans-serif; color: var(--tinta); padding: 34px 40px; font-size: 11px; margin: 0; }
    .pill { background: var(--acento); color: #fff; border-radius: 999px; text-align: center; font-weight: 700;
            text-transform: uppercase; letter-spacing: .3px; padding: 6px 14px; font-size: 11px; }

    .cabecera { display: flex; align-items: center; gap: 14px; margin-bottom: 12px; }
    .logo { height: 52px; max-width: 150px; object-fit: contain; }
    .cabecera .pill { flex: 1; font-size: 13px; padding: 9px 16px; }
    .emisor { display: flex; justify-content: space-between; gap: 24px; margin: 0 0 14px 0; line-height: 1.7; }
    .emisor b { margin-right: 4px; }
    .emisor .der { text-align: right; }

    .seccion { display: flex; align-items: center; gap: 12px; margin: 8px 0 10px; color: var(--acento);
               font-weight: 700; text-transform: uppercase; font-size: 11px; }
    .seccion::before, .seccion::after { content: ''; flex: 1; border-top: 1.5px solid var(--acento); }

    .generales { display: grid; grid-template-columns: 1.15fr 1fr 1fr; gap: 0 22px; margin-bottom: 14px; }
    .dato { display: flex; gap: 6px; padding: 3px 0; line-height: 1.35; }
    .dato b { flex: 0 0 auto; min-width: 82px; }
    .dato span { color: #4A5357; word-break: break-word; }

    .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 22px; align-items: start; }
    table { width: 100%; border-collapse: collapse; margin-top: 4px; }
    th { text-align: left; font-size: 10px; padding: 6px 4px; border-bottom: 1px solid var(--linea); }
    td { padding: 6px 4px; border-bottom: 1px solid #F1F1F3; }
    td.r, th.r { text-align: right; white-space: nowrap; }

    .totales { display: grid; grid-template-columns: 1fr 1fr; gap: 22px; margin-top: 10px; }
    .resumen { display: grid; grid-template-columns: 1fr auto; gap: 4px 18px; align-content: start; }
    .resumen .k { text-align: right; color: var(--suave); }
    .resumen .v { text-align: right; font-weight: 600; min-width: 82px; }
    .neto { display: flex; justify-content: space-between; margin-top: 10px; font-size: 13px; padding: 8px 18px; }

    .letra { text-align: center; margin: 16px 0 6px; font-size: 11px; }
    .leyenda { text-align: center; color: var(--suave); font-size: 10px; line-height: 1.5; margin: 0 30px; }
    .firma { margin-top: 70px; text-align: center; font-size: 10px; color: var(--suave); }
    .firma div { border-top: 1px solid var(--tinta); width: 250px; margin: 0 auto 6px; }
    .pie { margin-top: 26px; text-align: center; color: var(--suave); font-size: 9px; }
  </style></head><body>
    <div class="cabecera">
      ${cfg.logo ? `<img class="logo" src="${cfg.logo}" />` : ''}
      <div class="pill">${esc(cfg.razon_social || cfg.nombre_empresa)}</div>
    </div>

    <div class="emisor">
      <div>
        ${cfg.rfc ? `<div><b>RFC:</b>${esc(cfg.rfc)}</div>` : ''}
        ${cfg.registro_patronal ? `<div><b>REG. PAT:</b>${esc(cfg.registro_patronal)}</div>` : ''}
        ${cfg.nombre_empresa && cfg.razon_social && cfg.nombre_empresa !== cfg.razon_social ? `<div><b>EMPRESA:</b>${esc(cfg.nombre_empresa)}</div>` : ''}
      </div>
      <div class="der">
        ${cfg.direccion ? `<div><b>DIRECCIÓN:</b>${esc(cfg.direccion)}</div>` : ''}
        <div><b>FECHA EXP.:</b>${esc(hoy())}</div>
      </div>
    </div>

    <div class="seccion">Datos generales</div>
    <div class="generales">
      <div>
        ${dato('No. de empleado', recibo.numero_empleado)}
        ${dato('Nombre', recibo.empleado)}
        ${dato('RFC', recibo.rfc)}
        ${dato('CURP', recibo.curp)}
        ${dato('No. IMSS', recibo.nss)}
        ${dato('Fecha ingreso', recibo.fecha_ingreso)}
        ${dato('Puesto', recibo.puesto)}
      </div>
      <div>
        ${dato('Departamento', recibo.departamento)}
        ${dato('SDI', dinero(recibo.salario_diario_integrado))}
        ${dato('Periodo', periodo.nombre)}
        ${dato('Del', periodo.fecha_inicio)}
        ${dato('Al', periodo.fecha_fin)}
      </div>
      <div>
        ${dato('Salario diario', dinero(recibo.salario_diario))}
        ${dato('Fecha de pago', periodo.fecha_pago || periodo.fecha_fin)}
        ${dato('Periodicidad', periodo.tipo)}
        ${dato('Días pagados', recibo.dias_trabajados)}
        ${dato('Faltas', recibo.dias_falta)}
        ${num(recibo.dias_vacaciones) > 0 ? dato('Vacaciones', recibo.dias_vacaciones) : ''}
      </div>
    </div>

    <div class="cols">
      <div>
        <div class="pill">Percepciones</div>
        <table>
          <thead><tr><th>Concepto</th><th class="r">Importe</th></tr></thead>
          <tbody>${filas(percepciones)}</tbody>
        </table>
      </div>
      <div>
        <div class="pill">Deducciones</div>
        <table>
          <thead><tr><th>Concepto</th><th class="r">Importe</th></tr></thead>
          <tbody>${filas(deducciones)}</tbody>
        </table>
        ${incapacidad ? `
        <div class="pill" style="margin-top:18px">Incapacidades</div>
        <table>
          <thead><tr><th>Días</th><th>Concepto</th></tr></thead>
          <tbody><tr><td>${esc(recibo.dias_incapacidad)}</td><td>Incapacidad en el periodo</td></tr></tbody>
        </table>` : ''}
      </div>
    </div>

    <div class="totales">
      <div class="resumen">
        <span class="k">Total de percepciones</span><span class="v">${dinero(recibo.total_percepciones)}</span>
        <span class="k">Moneda</span><span class="v">MXN</span>
      </div>
      <div>
        <div class="resumen">
          <span class="k">Total de deducciones</span><span class="v">${dinero(recibo.total_deducciones)}</span>
          <span class="k">Retención ISR</span><span class="v">${dinero(retencionIsr)}</span>
        </div>
        <div class="pill neto"><span>Importe neto</span><span>${dinero(recibo.neto)}</span></div>
      </div>
    </div>

    <div class="letra"><b>Importe con letra:</b> ${esc(importeConLetra(recibo.neto))}</div>
    <div class="leyenda">
      Recibí de la compañía arriba mencionada la cantidad neta a que este documento se refiere, estando conforme
      con las percepciones y las deducciones que en él aparecen especificadas, no reservándome ninguna
      reclamación posterior.
    </div>

    <div class="firma">
      <div></div>
      FIRMA DEL EMPLEADO — ${esc(recibo.empleado)}
    </div>
    <div class="pie">Generado el ${esc(hoy())}</div>
  </body></html>`
}
