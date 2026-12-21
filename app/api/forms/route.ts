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

const LEAD_ORIGENES = ['calculadora-iva-irpf', 'calculadora-sueldo-neto', 'calculadora-cuota-autonomos', 'calculadora-precio-hora', 'calculadora-trimestre', 'calculadora-autonomo-sl', 'calculadoras-indice'] as const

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
  ]
  const lista = calcs.map(([slug, nom]) => `<li style="margin:4px 0"><a href="${base}${slug}" style="color:#1d4ed8">${nom}</a></li>`).join('')
  const intro = `<p style="padding:16px 28px 0;margin:0;color:#374151;">${saludo}<br><br>¡Gracias por suscribirte! Te avisaremos de los plazos de impuestos de los autónomos, de los cambios de IVA, IRPF y cuotas, y de las nuevas calculadoras que publiquemos.<br><br>Mientras tanto, aquí tienes todas las calculadoras gratuitas de Factulista:</p><ul style="padding:8px 28px 0 48px;margin:0;color:#374151;">${lista}</ul>`
  const footer = `<p style="margin:0;font-size:0.82rem;color:#065f46;">Puedes darte de baja en cualquier momento desde el enlace que encontrarás al final de cada email.<br><br>
    ¿Quieres facturar fácil y cumpliendo con VeriFactu? <a href="https://app.factulista.com/registro" style="color:#065f46;font-weight:600;">Pruébalo gratis en Factulista</a>.</p>`
  return { subject: 'Bienvenido a las novedades para autónomos de Factulista', html: buildEmailHtml('¡Ya estás suscrito!', intro, footer) }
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
