import { NextRequest } from 'next/server'
import { Resend } from 'resend'
import { createClient } from '@supabase/supabase-js'
import { supabase } from '../../../lib/supabase'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Service-role client — bypasses RLS so we can read project config from public form submissions
const getAdminSupabase = () => createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
)

// Instantiated lazily inside the handler so missing env vars don't crash the build
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? 'info@factulista.com'
const FROM_EMAIL = process.env.FROM_EMAIL ?? 'noreply@factulista.com'

type FormPayload =
  | { tipo: 'CRM';               nombre: string; email: string }
  | { tipo: 'sugerencia-modulo'; nombre: string; email: string; modulo: string; descripcion: string }
  | { tipo: 'contacto';          nombre: string; email: string; empresa?: string; mensaje: string }

// ── Leads de calculadoras / herramientas gratuitas ─────────────────────────────
// tipo 'lead': el usuario pide recibir el resultado por email y, OPCIONALMENTE,
// acepta comunicaciones comerciales. Solo con marketing === true se da de alta en Brevo.
type LeadResumen = {
  base: number; ivaPct: number; iva: number; irpfPct: number; irpf: number; total: number; cobras: number
}

const LEAD_ORIGENES = ['calculadora-iva-irpf', 'calculadora-sueldo-neto', 'calculadora-cuota-autonomos', 'calculadora-precio-hora', 'calculadora-trimestre', 'calculadora-autonomo-sl', 'calculadoras-indice', 'calculadora-quitar-iva', 'asistente-iva-factura', 'calculadora-ipc', 'calculadora-recargo-equivalencia', 'calculadora-amortizacion'] as const

function escapeHtml(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function parseLeadResumen(raw: unknown): LeadResumen | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const keys: (keyof LeadResumen)[] = ['base', 'ivaPct', 'iva', 'irpfPct', 'irpf', 'total', 'cobras']
  const out = {} as LeadResumen
  for (const k of keys) {
    const n = typeof r[k] === 'number' ? (r[k] as number) : parseFloat(String(r[k]))
    if (!Number.isFinite(n) || Math.abs(n) > 1e9) return null
    out[k] = Math.round(n * 100) / 100
  }
  return out
}

// Resumen de la calculadora de sueldo neto: solo números; los textos del email los pone el servidor
const SUELDO_KEYS = ['facturacion', 'gastos', 'cuotaMensual', 'cuotaAnual', 'irpf', 'netoAnual', 'netoMensual', 'tipoEfectivo'] as const
type SueldoResumen = Record<typeof SUELDO_KEYS[number], number> & { tarifaPlana: boolean }

function parseSueldoResumen(raw: unknown): SueldoResumen | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out = {} as SueldoResumen
  for (const k of SUELDO_KEYS) {
    const n = typeof r[k] === 'number' ? (r[k] as number) : parseFloat(String(r[k]))
    if (!Number.isFinite(n) || Math.abs(n) > 1e9) return null
    out[k] = Math.round(n * 100) / 100
  }
  out.tarifaPlana = r.tarifaPlana === true
  return out
}

// Formato español con punto de miles SIEMPRE (toLocaleString omite el punto en cifras de 4 dígitos)
const eur = (n: number) => {
  const [ent, dec] = Math.abs(n).toFixed(2).split('.')
  return (n < 0 ? '-' : '') + ent.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + dec + '\u00a0€'
}

// Resumen de la calculadora de cuota de autónomos: solo números
const CUOTA_KEYS = ['facturacion', 'gastos', 'rendimientoMensual', 'tramo', 'baseElegida', 'cuotaMensual', 'cuotaAnual'] as const
type CuotaResumen = Record<typeof CUOTA_KEYS[number], number> & { tarifaPlana: boolean }

function parseCuotaResumen(raw: unknown): CuotaResumen | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out = {} as CuotaResumen
  for (const k of CUOTA_KEYS) {
    const n = typeof r[k] === 'number' ? (r[k] as number) : parseFloat(String(r[k]))
    if (!Number.isFinite(n) || Math.abs(n) > 1e9) return null
    out[k] = Math.round(n * 100) / 100
  }
  if (out.tramo < 1 || out.tramo > 15) return null
  out.tramo = Math.round(out.tramo)
  out.tarifaPlana = r.tarifaPlana === true
  return out
}

function buildLeadEmail(nombre: string, r: LeadResumen | null): { subject: string; html: string } {
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes el desglose de tu factura calculado en factulista.com.</p>`
  const rows = r
    ? row('Base imponible', eur(r.base)) +
      row(`IVA (${r.ivaPct} %)`, '+ ' + eur(r.iva)) +
      row(`Retención IRPF (${r.irpfPct} %)`, '− ' + eur(r.irpf)) +
      row('Total factura', `<strong>${eur(r.total)}</strong>`) +
      row('Lo que cobras', `<strong>${eur(r.cobras)}</strong>`)
    : ''
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Reserva ${r ? eur(r.iva) : 'el IVA'} para el modelo 303: el IVA no es tuyo, lo ingresas a Hacienda cada trimestre.<br><br>
    ¿Quieres emitir esta factura con validez legal? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return {
    subject: 'Tu desglose de factura — Factulista',
    html: buildEmailHtml('Tu desglose de factura', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer),
  }
}

function buildSueldoEmail(nombre: string, r: SueldoResumen | null): { subject: string; html: string } {
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes la estimación de tu sueldo neto como autónomo calculada en factulista.com.</p>`
  const rows = r
    ? row('Facturación anual (sin IVA)', eur(r.facturacion)) +
      row('Gastos de la actividad', '− ' + eur(r.gastos)) +
      row(r.tarifaPlana ? 'Cuota de autónomos (tarifa plana)' : 'Cuota de autónomos', `− ${eur(r.cuotaAnual)}<br><span style="color:#6b7280;font-size:0.8rem">${eur(r.cuotaMensual)} al mes</span>`) +
      row('IRPF estimado', '− ' + eur(r.irpf)) +
      row('Sueldo neto anual', `<strong>${eur(r.netoAnual)}</strong>`) +
      row('Sueldo neto al mes', `<strong>${eur(r.netoMensual)}</strong>`)
    : ''
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Es una estimación orientativa con la escala general de IRPF y las bases mínimas de cotización vigentes. Tu resultado real dependerá de tu comunidad autónoma y tu situación personal.<br><br>
    ¿Quieres saber en todo momento cuánto llevas facturado y cuánto te toca reservar? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return {
    subject: 'Tu sueldo neto como autónomo — Factulista',
    html: buildEmailHtml('Tu sueldo neto como autónomo', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer),
  }
}

function buildCuotaEmail(nombre: string, r: CuotaResumen | null): { subject: string; html: string } {
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes el cálculo de tu cuota de autónomos hecho en factulista.com.</p>`
  const rows = r
    ? row('Facturación anual (sin IVA)', eur(r.facturacion)) +
      row('Gastos de la actividad', '− ' + eur(r.gastos)) +
      row('Rendimiento neto computable', eur(r.rendimientoMensual) + ' al mes') +
      (r.tarifaPlana
        ? row('Cuota (tarifa plana)', `<strong>${eur(r.cuotaMensual)} al mes</strong>`)
        : row('Tramo de cotización', `${r.tramo} de 15`) +
          row('Base de cotización', eur(r.baseElegida) + ' al mes') +
          row('Cuota mensual', `<strong>${eur(r.cuotaMensual)}</strong>`)) +
      row('Cuota anual', `<strong>${eur(r.cuotaAnual)}</strong>`)
    : ''
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Cálculo con las tablas de cotización de 2026. Si tus ingresos reales cambian, puedes ajustar tu tramo en Importass; al cerrar el año la Seguridad Social regulariza la diferencia.<br><br>
    ¿Quieres ver en todo momento tus rendimientos para elegir bien tu tramo? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return {
    subject: 'Tu cuota de autónomos — Factulista',
    html: buildEmailHtml('Tu cuota de autónomos', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer),
  }
}

// Resumen de la calculadora de precio por hora: solo números
const HORA_KEYS = ['netoMensual', 'gastosMensuales', 'horasSemana', 'semanasAno', 'margen', 'facturacionAnual', 'cuotaAnual', 'irpf', 'precioHora', 'precioDia'] as const
type HoraResumen = Record<typeof HORA_KEYS[number], number> & { tarifaPlana: boolean }

function parseHoraResumen(raw: unknown): HoraResumen | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out = {} as HoraResumen
  for (const k of HORA_KEYS) {
    const n = typeof r[k] === 'number' ? (r[k] as number) : parseFloat(String(r[k]))
    if (!Number.isFinite(n) || Math.abs(n) > 1e9) return null
    out[k] = Math.round(n * 100) / 100
  }
  out.tarifaPlana = r.tarifaPlana === true
  return out
}

function buildHoraEmail(nombre: string, r: HoraResumen | null): { subject: string; html: string } {
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes el cálculo de tu precio por hora como autónomo hecho en factulista.com.</p>`
  const num = (n: number) => String(n).replace('.', ',')
  const rows = r
    ? row('Sueldo neto que quieres', eur(r.netoMensual) + ' al mes') +
      row('Gastos de la actividad', eur(r.gastosMensuales) + ' al mes') +
      row('Horas facturables', `${num(r.horasSemana)} h/semana · ${num(r.semanasAno)} semanas/año`) +
      (r.margen > 0 ? row('Margen para imprevistos', `${num(r.margen)} %`) : '') +
      row('Facturación anual necesaria', eur(r.facturacionAnual)) +
      row(r.tarifaPlana ? 'Cuota de autónomos (tarifa plana)' : 'Cuota de autónomos', eur(r.cuotaAnual) + ' al año') +
      row('IRPF estimado', eur(r.irpf) + ' al año') +
      row('Precio mínimo por hora', `<strong>${eur(r.precioHora)}</strong> + IVA`) +
      row('Precio por jornada (8 h)', `<strong>${eur(r.precioDia)}</strong> + IVA`)
    : ''
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Es el precio mínimo para cubrir tu sueldo, tus gastos, la cuota y el IRPF (estimación con la escala general y las tablas de cotización de 2026). Por debajo de él, trabajas perdiendo dinero.<br><br>
    ¿Quieres comprobar cada mes si estás facturando lo que necesitas? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return {
    subject: 'Tu precio por hora como autónomo — Factulista',
    html: buildEmailHtml('Tu precio por hora', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer),
  }
}

// Resumen de la calculadora del trimestre (303 + 130): solo números
const TRIM_KEYS = ['trimestre', 'ingresos', 'ivaRepercutido', 'gastos', 'ivaSoportado', 'resultado303', 'rendimiento', 'pct130', 'retenciones', 'resultado130', 'totalPagar'] as const
type TrimResumen = Record<typeof TRIM_KEYS[number], number>

function parseTrimResumen(raw: unknown): TrimResumen | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out = {} as TrimResumen
  for (const k of TRIM_KEYS) {
    const n = typeof r[k] === 'number' ? (r[k] as number) : parseFloat(String(r[k]))
    if (!Number.isFinite(n) || Math.abs(n) > 1e9) return null
    out[k] = Math.round(n * 100) / 100
  }
  if (![1, 2, 3, 4].includes(out.trimestre)) return null
  return out
}

function buildTrimEmail(nombre: string, r: TrimResumen | null): { subject: string; html: string } {
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes la estimación de tus impuestos del trimestre calculada en factulista.com.</p>`
  const signo = (n: number) => (n < 0 ? 'a compensar o devolver: ' + eur(-n) : eur(n))
  const rows = r
    ? row('Trimestre', `${r.trimestre}T`) +
      row('Ingresos (base imponible)', eur(r.ingresos)) +
      row('IVA repercutido', eur(r.ivaRepercutido)) +
      row('Gastos (base imponible)', eur(r.gastos)) +
      row('IVA soportado deducible', eur(r.ivaSoportado)) +
      row('Modelo 303 (IVA)', `<strong>${signo(r.resultado303)}</strong>`) +
      row('Rendimiento neto del trimestre', eur(r.rendimiento)) +
      row(`Pago a cuenta IRPF (${String(r.pct130).replace('.', ',')} %) − retenciones`, `${eur(Math.max(0, r.rendimiento) * r.pct130 / 100)} − ${eur(r.retenciones)}`) +
      row('Modelo 130 (IRPF)', `<strong>${eur(r.resultado130)}</strong>`) +
      row('Total a pagar este trimestre', `<strong>${eur(r.totalPagar)}</strong>`)
    : ''
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Estimación orientativa con los datos de un solo trimestre. Si en trimestres anteriores ya pagaste el modelo 130 o tuviste pérdidas, el resultado real puede variar. Consulta con tu asesor antes de presentar.<br><br>
    ¿Quieres tener tus modelos 303 y 130 calculados solos con tus facturas? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return {
    subject: `Tus impuestos del ${r ? r.trimestre + 'T' : 'trimestre'} — Factulista`,
    html: buildEmailHtml('Tus impuestos del trimestre', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer),
  }
}

// Resumen de la calculadora autónomo vs SL: solo números
const SL_KEYS = ['facturacion', 'gastos', 'salario', 'gestoria', 'netoAutonomo', 'impuestosAutonomo', 'netoSueldoSL', 'impuestoSociedades', 'beneficioSL', 'dividendosNetos', 'totalSLReparto', 'totalSLRetenido'] as const
type SlResumen = Record<typeof SL_KEYS[number], number>

function parseSlResumen(raw: unknown): SlResumen | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out = {} as SlResumen
  for (const k of SL_KEYS) {
    const n = typeof r[k] === 'number' ? (r[k] as number) : parseFloat(String(r[k]))
    if (!Number.isFinite(n) || Math.abs(n) > 1e9) return null
    out[k] = Math.round(n * 100) / 100
  }
  return out
}

function buildSlEmail(nombre: string, r: SlResumen | null): { subject: string; html: string } {
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes la comparativa entre seguir como autónomo o crear una sociedad limitada, calculada en factulista.com.</p>`
  const dif = r ? r.totalSLReparto - r.netoAutonomo : 0
  const rows = r
    ? row('Facturación anual (sin IVA)', eur(r.facturacion)) +
      row('Gastos de la actividad', eur(r.gastos)) +
      row('<b>Como autónomo</b>: te queda', `<strong>${eur(r.netoAutonomo)}</strong>`) +
      row('Cuota e IRPF como autónomo', eur(r.impuestosAutonomo)) +
      row('<b>Con SL</b>: sueldo de administrador', eur(r.salario) + ' brutos') +
      row('Sueldo neto (tras cuota e IRPF)', eur(r.netoSueldoSL)) +
      row('Gestoría y gastos extra de la SL', eur(r.gestoria)) +
      row('Impuesto de sociedades', eur(r.impuestoSociedades)) +
      row('Beneficio que queda en la SL', eur(r.beneficioSL)) +
      row('Si lo repartes como dividendos (neto)', eur(r.dividendosNetos)) +
      row('Total para ti con SL repartiendo todo', `<strong>${eur(r.totalSLReparto)}</strong>`) +
      row('Sueldo neto + beneficio que queda en la SL', `<strong>${eur(r.totalSLRetenido)}</strong>`) +
      row('Diferencia repartiendo todo', `<strong>${dif >= 0 ? '+ ' + eur(dif) + ' con SL' : eur(-dif) + ' más como autónomo'}</strong>`)
    : ''
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Estimación orientativa con los tipos de 2026 (impuesto de sociedades de microempresa, escala general y del ahorro del IRPF y cotización de autónomo societario). Antes de constituir una sociedad, revisa tu caso con un asesor.<br><br>
    Sigas como autónomo o crees tu SL, <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Factulista te sirve para facturar en los dos casos</a>.</p>`
  return {
    subject: '¿Autónomo o sociedad limitada? Tu comparativa — Factulista',
    html: buildEmailHtml('¿Autónomo o sociedad limitada?', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer),
  }
}

// Suscripción desde la página índice de calculadoras (no hay cálculo: es un alta a la newsletter)
function buildIndiceEmail(nombre: string): { subject: string; html: string } {
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const base = 'https://www.factulista.com/'
  const calcs: [string, string][] = [
    ['calculadora-iva-irpf', 'Factura con IVA e IRPF'],
    ['calculadora-sueldo-neto-autonomo', 'Sueldo neto del autónomo'],
    ['calculadora-cuota-autonomos', 'Cuota de autónomos'],
    ['calculadora-precio-hora-autonomo', 'Precio por hora'],
    ['calculadora-modelo-303-130', 'Impuestos del trimestre (303 y 130)'],
    ['calculadora-autonomo-o-sociedad-limitada', '¿Autónomo o sociedad limitada?'],
    ['calculadora-quitar-iva', 'Quitar o añadir el IVA'],
    ['que-iva-pongo-en-mi-factura', '¿Qué IVA pongo en mi factura?'],
    ['calculadora-actualizar-precios-ipc', 'Actualizar precios con el IPC'],
    ['calculadora-recargo-equivalencia', 'Recargo de equivalencia'],
    ['calculadora-amortizacion', 'Amortización de activos'],
  ]
  const lista = calcs.map(([slug, nom]) => `<li style="margin:4px 0"><a href="${base}${slug}" style="color:#1d4ed8">${nom}</a></li>`).join('')
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>¡Gracias por suscribirte! Te avisaremos de los plazos de impuestos de los autónomos, de los cambios de IVA, IRPF y cuotas, y de las nuevas calculadoras que publiquemos.<br><br>Mientras tanto, aquí tienes todas las calculadoras gratuitas de Factulista:</p><ul style="padding:8px 28px 0 48px;margin:0;color:#374151;">${lista}</ul>`
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Puedes darte de baja en cualquier momento desde el enlace que encontrarás al final de cada email.<br><br>
    ¿Quieres facturar fácil y cumpliendo con VeriFactu? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return { subject: 'Bienvenido a las novedades para autónomos de Factulista', html: buildEmailHtml('¡Ya estás suscrito!', intro, footer) }
}

// ── Calculadora quitar / añadir IVA ─────────────────────────────────────────────
function parseNums(raw: unknown, keys: readonly string[]): Record<string, number> | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: Record<string, number> = {}
  for (const k of keys) {
    const n = typeof r[k] === 'number' ? (r[k] as number) : parseFloat(String(r[k]))
    if (!Number.isFinite(n) || Math.abs(n) > 1e9) return null
    out[k] = Math.round(n * 100) / 100
  }
  return out
}
const pctEs = (n: number) => String(n).replace('.', ',') + '\u00a0%'

function buildQuitarIvaEmail(nombre: string, raw: unknown): { subject: string; html: string } {
  const r = parseNums(raw, ['base', 'iva', 'recargo', 'total', 'irpfPct', 'irpf', 'liquido'])
  const quitar = !!raw && typeof raw === 'object' && (raw as Record<string, unknown>).quitar === true
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes el desglose que has calculado en factulista.com (${quitar ? 'quitando el IVA de un precio' : 'añadiendo el IVA a un precio'}).</p>`
  const rows = r
    ? row('Base imponible', eur(r.base)) + row('IVA', eur(r.iva)) +
      (r.recargo > 0 ? row('Recargo de equivalencia', eur(r.recargo)) : '') +
      row('Total con IVA', `<strong>${eur(r.total)}</strong>`) +
      (r.irpfPct > 0 ? row(`Retención IRPF (${pctEs(r.irpfPct)})`, '− ' + eur(r.irpf)) + row('Líquido a cobrar', `<strong>${eur(r.liquido)}</strong>`) : '')
    : ''
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Recuerda: para quitar el IVA se divide entre (1 + tipo), por ejemplo entre 1,21 con el 21 %.<br><br>
    ¿Quieres que tus facturas calculen el IVA solas? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return { subject: 'Tu desglose de IVA — Factulista', html: buildEmailHtml('Tu desglose de IVA', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer) }
}

// ── Asistente ¿qué IVA pongo en mi factura? ────────────────────────────────────
// Los textos salen de catálogos del servidor; del cliente solo llegan claves y números.
const IVA_MENCIONES: Record<string, string> = {
  EX_SANIT: 'Operación exenta de IVA en virtud del artículo 20.Uno.3º de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  EX_ENSEN: 'Operación exenta de IVA en virtud del artículo 20.Uno.9º de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  EX_CLASES: 'Operación exenta de IVA en virtud del artículo 20.Uno.10º de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  EX_SEGUROS: 'Operación exenta de IVA en virtud del artículo 20.Uno.16º de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  EX_FINAN: 'Operación exenta de IVA en virtud del artículo 20.Uno.18º de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  EX_VIVIENDA: 'Operación exenta de IVA en virtud del artículo 20.Uno.23º.b) de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  ISP_UE: 'Inversión del sujeto pasivo (artículo 196 de la Directiva 2006/112/CE). Operación no sujeta al IVA español en virtud del artículo 69.Uno.1º de la Ley 37/1992.',
  NOSUJ_B2B: 'Operación no sujeta al IVA español en virtud del artículo 69.Uno.1º de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  NOSUJ_69DOS: 'Operación no sujeta al IVA español en virtud del artículo 69.Dos de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  EIC: 'Entrega intracomunitaria exenta de IVA en virtud del artículo 25 de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  EXPORT: 'Exportación exenta de IVA en virtud del artículo 21 de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  ISP_OBRAS: 'Inversión del sujeto pasivo según el artículo 84.Uno.2º.f) de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
  ISP_OTROS: 'Inversión del sujeto pasivo según el artículo 84.Uno.2º de la Ley 37/1992, del Impuesto sobre el Valor Añadido.',
}
const IVA_SITUACIONES: Record<string, string> = {
  ue_b2b_serv: 'Servicio a una empresa de otro país de la UE',
  oss_serv: 'Servicio electrónico a un particular de la UE (por encima de 10.000 €)',
  fuera_b2b_serv: 'Servicio a una empresa de fuera de la UE o de Canarias, Ceuta o Melilla',
  fuera_b2c_69dos: 'Servicio profesional a un particular de fuera de la UE o de Canarias, Ceuta o Melilla',
  eic: 'Venta de productos a una empresa de otro país de la UE',
  oss_bienes: 'Venta a distancia a un particular de la UE (por encima de 10.000 €)',
  ue_b2c_origen: 'Venta a distancia a un particular de la UE (por debajo de 10.000 €)',
  export: 'Exportación de productos',
  isp_obras: 'Obra como subcontratista (inversión del sujeto pasivo)',
  isp_bienes: 'Venta de productos con inversión del sujeto pasivo',
  exenta: 'Actividad exenta de IVA',
  alquiler_local: 'Alquiler de local u oficina',
  nacional_serv: 'Servicio con IVA español',
  nacional_bienes: 'Venta de productos con IVA español',
}

function buildAsistenteIvaEmail(nombre: string, raw: unknown): { subject: string; html: string } {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const n = parseNums(raw, ['ivaPct', 'rePct', 'retPct', 'base', 'iva', 'recargo', 'retencion', 'total'])
  const situ = IVA_SITUACIONES[String(o.situacion)] ?? null
  const mencion = IVA_MENCIONES[String(o.mencion)] ?? null
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes el resultado del asistente «¿Qué IVA pongo en mi factura?» de factulista.com.</p>`
  let rows = ''
  if (n) {
    const ivaTxt = n.ivaPct === -2 ? 'IVA del país de tu cliente (OSS)' : n.ivaPct < 0 ? 'Sin IVA' : n.ivaPct === 0 ? 'Exenta' : pctEs(n.ivaPct)
    rows = (situ ? row('Tu caso', situ) : '') +
      row('IVA', `<strong>${ivaTxt}</strong>`) +
      (n.rePct > 0 ? row('Recargo de equivalencia', pctEs(n.rePct)) : '') +
      row('Retención IRPF', n.retPct > 0 ? pctEs(n.retPct) : 'No lleva') +
      (n.base > 0 && n.ivaPct !== -2
        ? row('Ejemplo: base imponible', eur(n.base)) + (n.iva > 0 ? row('IVA', '+ ' + eur(n.iva)) : '') +
          (n.recargo > 0 ? row('Recargo', '+ ' + eur(n.recargo)) : '') + (n.retencion > 0 ? row('Retención', '− ' + eur(n.retencion)) : '') +
          row('Total a cobrar', `<strong>${eur(n.total)}</strong>`)
        : '')
  }
  const menc = mencion
    ? `<p style="padding:16px 28px 0;margin:0;color:#374151;"><strong>Frase que debes poner en la factura:</strong></p><p style="margin:8px 28px 0;padding:12px 14px;background:#f5f5f5;border-left:3px solid #000;color:#111827;font-size:0.9rem;">${mencion}</p>`
    : ''
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Orientación general basada en la Ley 37/1992 del IVA. Ante situaciones especiales, consulta con tu asesor.<br><br>
    ¿Quieres que tus facturas incluyan la mención legal correcta automáticamente? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return { subject: 'El IVA de tu factura — Factulista', html: buildEmailHtml('El IVA de tu factura', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>' + menc, footer) }
}

// ── Calculadora IPC ─────────────────────────────────────────────────────────────
function parsePares(raw: unknown, max: number): [number, number][] {
  if (!Array.isArray(raw)) return []
  const out: [number, number][] = []
  for (const it of raw.slice(0, max)) {
    if (!Array.isArray(it) || it.length < 2) continue
    const a = Number(it[0]), b = Number(it[1])
    if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) < 1e9 && Math.abs(b) < 1e9) out.push([Math.round(a * 100) / 100, Math.round(b * 100) / 100])
  }
  return out
}
const MESES_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']

function buildIpcEmail(nombre: string, raw: unknown): { subject: string; html: string } {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const n = parseNums(raw, ['pct', 'referencia', 'totalAntes', 'totalDespues'])
  const lineas = parsePares(o.lineas, 20)
  const modo = String(o.modo)
  let motivo = 'Porcentaje propio'
  if (n && modo === 'mes') { const y = Math.floor(n.referencia / 100), m = Math.round(n.referencia % 100); if (m >= 1 && m <= 12) motivo = `IPC interanual de ${MESES_ES[m - 1]} de ${y}` }
  if (n && modo === 'acum') motivo = `IPC acumulado desde diciembre de ${Math.round(n.referencia)}`
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes la actualización de tus precios calculada en factulista.com.</p>`
  const rows = n
    ? row('Referencia', motivo) + row('Subida aplicada', `<strong>${pctEs(n.pct)}</strong>`) +
      lineas.map(([a, b], i) => row(`Precio ${i + 1}`, `${eur(a)} → <strong>${eur(b)}</strong>`)).join('') +
      row('Total de tus tarifas', `${eur(n.totalAntes)} → <strong>${eur(n.totalDespues)}</strong>`)
    : ''
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Precios sin IVA. Datos del IPC publicados por el Instituto Nacional de Estadística (INE).<br><br>
    ¿Quieres tener tus tarifas y presupuestos siempre actualizados? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return { subject: 'Tus precios actualizados con el IPC — Factulista', html: buildEmailHtml('Tus precios actualizados con el IPC', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer) }
}

// ── Calculadora recargo de equivalencia ────────────────────────────────────────
function buildRecargoEmail(nombre: string, raw: unknown): { subject: string; html: string } {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const n = parseNums(raw, ['base', 'iva', 'recargo', 'total', 'pvp', 'margen'])
  const minorista = o.minorista === true
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes el cálculo del recargo de equivalencia hecho en factulista.com.</p>`
  const rows = !n ? '' : minorista
    ? row('Precio de compra (base)', eur(n.base)) + row('IVA que pagas', '+ ' + eur(n.iva)) + row('Recargo que pagas', '+ ' + eur(n.recargo)) +
      row('Tu coste real por unidad', `<strong>${eur(n.total)}</strong>`) + row('Precio de venta (IVA incluido)', `<strong>${eur(n.pvp)}</strong>`) +
      row('Margen sobre el precio de venta', pctEs(n.margen)) + row('Beneficio bruto por unidad', eur(Math.round((n.pvp - n.total) * 100) / 100))
    : row('Base imponible', eur(n.base)) + row('IVA', '+ ' + eur(n.iva)) + row('Recargo de equivalencia', '+ ' + eur(n.recargo)) +
      row('Total factura', `<strong>${eur(n.total)}</strong>`) + row('A ingresar en tu modelo 303 (IVA + recargo)', eur(Math.round((n.iva + n.recargo) * 100) / 100))
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Tipos del recargo de equivalencia (art. 161 de la Ley 37/1992): 5,2 %, 1,4 %, 0,5 % y 1,75 % para el tabaco.<br><br>
    ¿Quieres facturar con el recargo calculado automáticamente? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return { subject: 'Tu cálculo del recargo de equivalencia — Factulista', html: buildEmailHtml('Recargo de equivalencia', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer) }
}

// ── Calculadora de amortización ────────────────────────────────────────────────
const AMORT_BIENES: Record<string, string> = {
  'eds-info': 'Ordenadores, tabletas, móviles, impresoras y software', 'eds-mob': 'Mobiliario, instalaciones, enseres y otros bienes', 'eds-maq': 'Maquinaria',
  'eds-trans': 'Vehículos y elementos de transporte', 'eds-util': 'Útiles y herramientas', 'eds-edif': 'Edificios, locales y otras construcciones',
  'edn-info': 'Ordenadores y equipos para procesos de información', 'edn-soft': 'Programas informáticos (software)', 'edn-elec': 'Equipos electrónicos',
  'edn-mob': 'Mobiliario', 'edn-inst': 'Instalaciones', 'edn-maq': 'Maquinaria', 'edn-util': 'Útiles y herramientas', 'edn-utill': 'Utillaje',
  'edn-transext': 'Vehículos y elementos de transporte externo', 'edn-camion': 'Autocamiones', 'edn-med': 'Equipos médicos y asimilados',
  'edn-enseres': 'Otros enseres', 'edn-edifcom': 'Edificios comerciales, administrativos y de servicios', 'edn-edifind': 'Edificios industriales', 'edn-otros': 'Otros elementos',
}
function buildAmortEmail(nombre: string, raw: unknown): { subject: string; html: string } {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const n = parseNums(raw, ['precio', 'coef', 'anoInicio', 'mesInicio'])
  const cuotas = parsePares(o.cuotas, 120)
  const bien = AMORT_BIENES[String(o.bien)] ?? 'Bien de inversión'
  const regimen = o.regimen === 'edn' ? 'Estimación directa normal o sociedad (tabla del art. 12 LIS)' : 'Estimación directa simplificada (tabla simplificada)'
  const saludo = nombre ? `Hola <strong>${escapeHtml(nombre)}</strong>,` : 'Hola,'
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>Aquí tienes tu cuadro de amortización calculado en factulista.com.</p>`
  let rows = ''
  if (n) {
    const m = Math.round(n.mesInicio)
    rows = row('Bien', escapeHtml(bien)) + row('Régimen', regimen) + row('Precio de compra', eur(n.precio)) + row('Coeficiente', pctEs(n.coef)) +
      row('Puesta en uso', (m >= 1 && m <= 12 ? MESES_ES[m - 1] + ' de ' : '') + Math.round(n.anoInicio)) +
      cuotas.map(([y, c]) => row(`Amortización ${Math.round(y)}`, eur(c))).join('')
  }
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Cálculo orientativo con las tablas oficiales de amortización. Anota el bien en tu libro registro de bienes de inversión.<br><br>
    ¿Quieres llevar tus gastos y amortizaciones al día? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return { subject: 'Tu cuadro de amortización — Factulista', html: buildEmailHtml('Tu cuadro de amortización', intro + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer) }
}

async function addLeadToBrevo(email: string, nombre: string, origen: string): Promise<boolean> {
  const apiKey = process.env.BREVO_API_KEY?.trim()
  const listId = parseInt(process.env.BREVO_LEADS_LIST_ID ?? '', 10)
  if (!apiKey || isNaN(listId)) {
    console.warn('[forms/lead] BREVO_API_KEY o BREVO_LEADS_LIST_ID no configurados — lead no enviado a Brevo')
    return false
  }
  try {
    const res = await fetch('https://api.brevo.com/v3/contacts', {
      method: 'POST',
      headers: { 'api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        email,
        attributes: {
          ...(nombre ? { FIRSTNAME: nombre } : {}),
          ORIGEN_LEAD: origen,
          FECHA_CONSENTIMIENTO: new Date().toISOString().slice(0, 10),
        },
        listIds: [listId],
        updateEnabled: true,
      }),
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) {
      console.error('[forms/lead] Brevo error:', res.status, await res.text().catch(() => ''))
      return false
    }
    return true
  } catch (err) {
    console.error('[forms/lead] Brevo error (non-fatal):', err)
    return false
  }
}

function buildEmailHtml(subject: string, rows: string, footer?: string): string {
  const ts = new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid' })
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family:system-ui,sans-serif;background:#f9fafb;padding:32px 0;margin:0;">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:#1a1a1a;padding:20px 28px;display:flex;align-items:center;gap:12px;">
      <span style="font-size:1.3rem;">⚡</span>
      <p style="margin:0;color:#fff;font-size:1rem;font-weight:600;">${subject}</p>
    </div>
    <table style="width:100%;border-collapse:collapse;"><tbody>${rows}</tbody></table>
    ${footer ? `<div style="padding:16px 28px;background:#f0fdf4;border-top:1px solid #bbf7d0;">${footer}</div>` : ''}
    <div style="padding:12px 28px;background:#f9fafb;border-top:1px solid #e5e7eb;">
      <p style="margin:0;font-size:0.72rem;color:#9ca3af;">Factulista · ${ts}</p>
    </div>
  </div>
</body>
</html>`
}

const row = (label: string, value: string) =>
  `<tr><td style="padding:8px 12px;font-weight:600;color:#374151;width:140px;vertical-align:top;border-bottom:1px solid #f3f4f6">${label}</td><td style="padding:8px 12px;color:#1f2937;border-bottom:1px solid #f3f4f6">${value}</td></tr>`

/** Email to admin — all form fields */
function buildAdminEmail(payload: FormPayload): { subject: string; html: string } {
  if (payload.tipo === 'CRM') return {
    subject: 'Nuevo interés en módulo CRM',
    html: buildEmailHtml('Nuevo interés en módulo CRM',
      row('Nombre', payload.nombre) + row('Email', payload.email)),
  }
  if (payload.tipo === 'sugerencia-modulo') return {
    subject: 'Nueva sugerencia de módulo',
    html: buildEmailHtml('Nueva sugerencia de módulo',
      row('Nombre', payload.nombre) + row('Email', payload.email) +
      row('Módulo', payload.modulo) + row('Descripción', payload.descripcion)),
  }
  // contacto
  return {
    subject: 'Nuevo mensaje de contacto — Factulista',
    html: buildEmailHtml('Nuevo mensaje de contacto',
      row('Nombre', payload.nombre) + row('Email', payload.email) +
      (payload.empresa ? row('Empresa', payload.empresa) : '') +
      row('Mensaje', payload.mensaje)),
  }
}

/** Confirmation email to the user who submitted the form */
function buildUserConfirmation(payload: FormPayload, customMsg?: string): { subject: string; html: string } {
  let greeting = customMsg || `Hola <strong>${payload.nombre}</strong>,<br><br>
    Hemos recibido tu mensaje. Te responderemos lo antes posible a <strong>${payload.email}</strong>.`
  // Replace placeholders [nombre] and [email]
  greeting = greeting.replace(/\[nombre\]/g, payload.nombre).replace(/\[email\]/g, payload.email)
  const greetingHtml = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${greeting}</p>`

  let rows = row('Nombre', payload.nombre) + row('Email', payload.email)
  if ('empresa' in payload && payload.empresa) rows += row('Empresa', payload.empresa)
  if ('mensaje' in payload && payload.mensaje) rows += row('Mensaje', payload.mensaje)
  if ('modulo' in payload && payload.modulo) rows += row('Módulo', payload.modulo)
  if ('descripcion' in payload && payload.descripcion) rows += row('Descripción', payload.descripcion)

  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;font-weight:500;">✓ Tu mensaje ha sido enviado correctamente</p>`

  return {
    subject: 'Hemos recibido tu mensaje — Factulista',
    html: buildEmailHtml('Resumen de tu mensaje', greetingHtml + '<table style="width:100%;border-collapse:collapse;margin-top:12px;"><tbody>' + rows + '</tbody></table>', footer),
  }
}

/**
 * Tries to detect the project from the request Origin/Referer header
 * by matching the host against custom_domain or the staging subdomain slug.
 */
/** Returns only components_config — avoids loading full site_config (MB of HTML pages) */
async function detectProjectComponentsConfig(origin: string, projectId?: string): Promise<Record<string, unknown> | null> {
  // Service-role client bypasses RLS — necessary for unauthenticated form submissions
  const db = getAdminSupabase()

  // Use JSON path select to extract ONLY components_config — avoids loading MB of HTML pages
  const queryComponentsConfig = async (filter: { id?: string; domain?: string }): Promise<Record<string, unknown> | null> => {
    let query = db
      .from('projects')
      .select('site_config->components_config')
      .is('deleted_at', null)
    if (filter.id)     query = query.eq('id', filter.id)
    if (filter.domain) query = query.eq('custom_domain', filter.domain)
    const { data, error } = await query.limit(1).maybeSingle()
    if (error) { console.warn(`[forms] query error (${JSON.stringify(filter)}):`, error.message); return null }
    if (!data) return null
    const cc = (data as any).components_config
    if (cc && typeof cc === 'object') return cc as Record<string, unknown>
    return null
  }

  // Fast path: project_id provided in body
  if (projectId) {
    const cc = await queryComponentsConfig({ id: projectId })
    if (cc) { console.log('[forms] found via project_id'); return cc }
    console.warn('[forms] project_id lookup returned null for:', projectId)
  }

  if (!origin) return null
  let host: string
  try { host = new URL(origin).hostname } catch { return null }
  if (!host) return null

  const bareHost = host.replace(/^www\./, '')
  for (const domain of Array.from(new Set([host, bareHost, `www.${bareHost}`]))) {
    const cc = await queryComponentsConfig({ domain })
    if (cc) { console.log(`[forms] found via domain: ${domain}`); return cc }
  }

  console.warn(`[forms] project not found — host: ${host}`)
  return null
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get('origin') ?? req.headers.get('referer') ?? 'unknown'
  const ct = req.headers.get('content-type') ?? 'missing'

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch (parseErr) {
    console.error(`[forms] JSON parse failed — origin: ${origin}, content-type: ${ct}, err: ${parseErr}`)
    return Response.json({ error: 'Body JSON inválido', debug: { origin, contentType: ct } }, { status: 400 })
  }

  // Backwards compat: older forms sent modulo:'CRM' instead of tipo:'CRM'
  const tipo = (body.tipo ?? (body.modulo === 'CRM' ? 'CRM' : undefined)) as string | undefined
  if (!tipo || !['CRM', 'sugerencia-modulo', 'contacto', 'lead'].includes(tipo)) {
    console.error(`[forms] tipo invalido — tipo: "${tipo}", origin: ${origin}, body keys: ${Object.keys(body).join(',')}`)
    return Response.json({ error: 'Campo "tipo" inválido o ausente', debug: { tipo, origin } }, { status: 400 })
  }

  const nombre = (body.nombre as string | undefined)?.trim() ?? ''
  const email  = (body.email  as string | undefined)?.trim()
  // En los leads el nombre es opcional; en el resto de formularios sigue siendo obligatorio
  if (!email || (tipo !== 'lead' && !nombre)) {
    console.error(`[forms] campi mancanti — nombre: "${nombre}", email: "${email}", origin: ${origin}`)
    return Response.json({ error: 'Campos "nombre" y "email" son obligatorios', debug: { hasNombre: !!nombre, hasEmail: !!email } }, { status: 400 })
  }

  const empresa = (body.empresa as string | undefined)?.trim()

  // ── Cloudflare Turnstile verification ────────────────────────────────────────
  const turnstileSecret = process.env.CLOUDFLARE_TURNSTILE_SECRET
  const turnstileToken  = (body['cf-turnstile-response'] as string | undefined)?.trim()

  if (turnstileSecret) {
    if (!turnstileToken) {
      console.warn(`[forms] Turnstile token missing — origin: ${origin}`)
      return Response.json({ error: 'Verifica anti-bot mancante. Ricarica la pagina e riprova.', turnstileFailed: true }, { status: 400 })
    }
    try {
      const verify = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: turnstileSecret, response: turnstileToken }),
        signal: AbortSignal.timeout(8000),
      })
      const result = await verify.json() as { success: boolean; 'error-codes'?: string[] }
      if (!result.success) {
        console.warn(`[forms] Turnstile failed — codes: ${(result['error-codes'] ?? []).join(',')} — origin: ${origin}`)
        return Response.json({ error: 'Verifica anti-bot fallita. Ricarica la pagina e riprova.', turnstileFailed: true }, { status: 400 })
      }
      console.log(`[forms] Turnstile OK — origin: ${origin}`)
    } catch (err) {
      // Non-fatal: if Cloudflare is down, let the form through
      console.error(`[forms] Turnstile verification error (non-fatal, letting through): ${err}`)
    }
  }
  // ── End Turnstile ─────────────────────────────────────────────────────────────

  // ── Leads (calculadoras): flujo propio, sin email al admin ni Brevo genérico ──
  if (tipo === 'lead') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) {
      return Response.json({ error: 'Email no válido' }, { status: 400 })
    }
    const origen = String(body.origen ?? '')
    if (!(LEAD_ORIGENES as readonly string[]).includes(origen)) {
      return Response.json({ error: 'Origen de lead no válido' }, { status: 400 })
    }
    const nombreLead = nombre.slice(0, 80)
    const marketing  = body.marketing === true
    if (origen === 'calculadoras-indice' && !marketing) {
      return Response.json({ error: 'Para suscribirte tienes que aceptar recibir nuestros emails' }, { status: 400 })
    }

    const brevoOk = marketing ? await addLeadToBrevo(email, nombreLead, origen) : false

    let emailSent = false
    const resendKey = process.env.RESEND_API_KEY
    if (resendKey) {
      try {
        const mail = origen === 'calculadora-sueldo-neto'
          ? buildSueldoEmail(nombreLead, parseSueldoResumen(body.resumen))
          : origen === 'calculadora-cuota-autonomos'
            ? buildCuotaEmail(nombreLead, parseCuotaResumen(body.resumen))
            : origen === 'calculadora-precio-hora'
              ? buildHoraEmail(nombreLead, parseHoraResumen(body.resumen))
              : origen === 'calculadora-trimestre'
                ? buildTrimEmail(nombreLead, parseTrimResumen(body.resumen))
                : origen === 'calculadora-autonomo-sl'
                  ? buildSlEmail(nombreLead, parseSlResumen(body.resumen))
                  : origen === 'calculadoras-indice'
                    ? buildIndiceEmail(nombreLead)
                    : origen === 'calculadora-quitar-iva'
                      ? buildQuitarIvaEmail(nombreLead, body.resumen)
                      : origen === 'asistente-iva-factura'
                        ? buildAsistenteIvaEmail(nombreLead, body.resumen)
                        : origen === 'calculadora-ipc'
                          ? buildIpcEmail(nombreLead, body.resumen)
                          : origen === 'calculadora-recargo-equivalencia'
                            ? buildRecargoEmail(nombreLead, body.resumen)
                            : origen === 'calculadora-amortizacion'
                              ? buildAmortEmail(nombreLead, body.resumen)
                    : buildLeadEmail(nombreLead, parseLeadResumen(body.resumen))
        const r = await new Resend(resendKey).emails.send({ from: FROM_EMAIL, to: email, subject: mail.subject, html: mail.html })
        emailSent = !!r?.data?.id
        if (r?.error) console.warn('[forms/lead] Resend error:', r.error)
      } catch (err) {
        console.warn('[forms/lead] Resend error (non-fatal):', err)
      }
    }
    console.log(`[forms/lead] origen: ${origen}, marketing: ${marketing}, brevo: ${brevoOk}, emailSent: ${emailSent}`)
    return Response.json({ success: true, emailSent, subscribed: brevoOk })
  }

  let payload: FormPayload
  if (tipo === 'CRM') {
    payload = { tipo: 'CRM', nombre, email }

  } else if (tipo === 'sugerencia-modulo') {
    const modulo      = (body.modulo      as string | undefined)?.trim() ?? ''
    const descripcion = (body.descripcion as string | undefined)?.trim() ?? ''
    payload = { tipo: 'sugerencia-modulo', nombre, email, modulo, descripcion }

  } else {
    const mensaje = (body.mensaje as string | undefined)?.trim() ?? ''
    payload = { tipo: 'contacto', nombre, email, empresa, mensaje }
  }

  // ── Brevo integration ────────────────────────────────────────────────────────
  // Detect project from Origin/Referer and push contact to Brevo if configured.
  try {
    // Brevo needs full site_config (for integrations key) — fetch it separately
    let brevoSiteConfig: Record<string, unknown> | null = null
    const brevoHost = origin !== 'unknown' ? origin : ''
    if (brevoHost) {
      let bHost: string
      try { bHost = new URL(brevoHost).hostname } catch { bHost = '' }
      if (bHost) {
        const bareH = bHost.replace(/^www\./, '')
        for (const d of [bHost, bareH, `www.${bareH}`]) {
          const { data } = await getAdminSupabase().from('projects').select('site_config->integrations').eq('custom_domain', d).is('deleted_at', null).limit(1).maybeSingle()
          if (data?.integrations) { brevoSiteConfig = { integrations: data.integrations }; break }
        }
      }
    }
    const siteConfig = brevoSiteConfig
    if (siteConfig) {
      const integrations = (siteConfig.integrations ?? {}) as Record<string, unknown>
      const brevo = (integrations.brevo ?? {}) as Record<string, unknown>
      const brevoApiKey = (brevo.apiKey as string | undefined)?.trim()
      const brevoListId = (brevo.listId as string | number | undefined)

      if (brevoApiKey && brevoListId) {
        const listIdNum = parseInt(String(brevoListId), 10)
        if (!isNaN(listIdNum)) {
          const brevoRes = await fetch('https://api.brevo.com/v3/contacts', {
            method: 'POST',
            headers: {
              'api-key': brevoApiKey,
              'content-type': 'application/json',
              'accept': 'application/json',
            },
            body: JSON.stringify({
              email: email,
              attributes: {
                FIRSTNAME: nombre,
                ...(empresa ? { COMPANY: empresa } : {}),
              },
              listIds: [listIdNum],
              updateEnabled: true,
            }),
          })
          if (!brevoRes.ok) {
            const errText = await brevoRes.text().catch(() => '')
            console.error('[forms] Brevo error:', brevoRes.status, errText)
          }
        }
      }
    }
  } catch (err) {
    // Never break form submission due to Brevo errors
    console.error('[forms] Brevo integration error (non-fatal):', err)
  }
  // ── End Brevo integration ────────────────────────────────────────────────────

  // ── Load per-project component config ────────────────────────────────────────
  let projectAdminEmail = ADMIN_EMAIL
  let projectConfirmMsg = ''
  let projectConfirmEmailMsg = ''
  let projectRedirectUrl = ''
  try {
    const componentsConfig = await detectProjectComponentsConfig(
      origin,
      typeof body.project_id === 'string' ? body.project_id : undefined
    )

    if (componentsConfig) {
      const cfConfig      = ((componentsConfig as any)?.contact_form  ?? {}) as Record<string, string>
      const crmConfig     = ((componentsConfig as any)?.crm_form      ?? {}) as Record<string, string>
      const suggestConfig = ((componentsConfig as any)?.suggest_form  ?? {}) as Record<string, string>

      // Pick the config for the current form type, fall back to contact_form for admin email
      const formConfig = tipo === 'CRM' ? crmConfig : tipo === 'sugerencia-modulo' ? suggestConfig : cfConfig

      projectAdminEmail    = formConfig.admin_email     || cfConfig.admin_email     || ADMIN_EMAIL
      projectConfirmMsg    = formConfig.confirm_message || ''
      projectConfirmEmailMsg = formConfig.confirm_email_message || ''
      projectRedirectUrl   = formConfig.redirect_url    || ''

      console.log(`[forms] config loaded — tipo: ${tipo}, admin: "${projectAdminEmail}", confirmMsg: "${projectConfirmMsg}", redirect: "${projectRedirectUrl}"`)
    }
  } catch (err) {
    console.warn('[forms] config load failed (non-fatal):', err)
  }

  // ── Resend email notification (optional) ────────────────────────────────────
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    console.warn('[forms] RESEND_API_KEY not set — skipping email notification')
    return Response.json({ success: true, emailSent: false, reason: 'RESEND_API_KEY not configured' })
  }

  const resend = new Resend(apiKey)

  // Send both emails in parallel — admin notification + user confirmation
  const adminEmail = buildAdminEmail(payload)
  const userEmail  = buildUserConfirmation(payload, projectConfirmEmailMsg || undefined)

  const [adminResult, userResult] = await Promise.allSettled([
    resend.emails.send({
      from:    FROM_EMAIL,
      to:      projectAdminEmail,
      replyTo: email,
      subject: adminEmail.subject,
      html:    adminEmail.html,
    }),
    resend.emails.send({
      from:    FROM_EMAIL,
      to:      email,
      subject: userEmail.subject,
      html:    userEmail.html,
    }),
  ])

  const adminId  = adminResult.status === 'fulfilled' ? adminResult.value?.data?.id  : null
  const adminErr = adminResult.status === 'rejected'  ? adminResult.reason            : adminResult.value?.error
  const userId   = userResult.status  === 'fulfilled' ? userResult.value?.data?.id   : null
  const userErr  = userResult.status  === 'rejected'  ? userResult.reason             : userResult.value?.error

  if (adminErr) console.error('[forms] Resend admin email error:', adminErr)
  if (userErr)  console.warn('[forms] Resend user email error (non-fatal):', userErr)
  console.log(`[forms] result — adminId: ${adminId ?? 'FAILED'}, userId: ${userId ?? 'FAILED'}, redirectUrl: "${projectRedirectUrl}"`)

  // Always return success — email errors are non-fatal (form data is received regardless)
  return Response.json({
    success: true,
    emailSent: !!adminId,
    ...(adminErr ? { emailError: String(adminErr) } : {}),
    ...(projectConfirmMsg  ? { confirmMessage: projectConfirmMsg }   : {}),
    ...(projectRedirectUrl ? { redirectUrl:    projectRedirectUrl }  : {}),
  })
}
