import { db } from '../config/firebase';
import { getPricingByM2 } from './pricing.service';
import type { MpCharge } from './mercadopago.service';

// DEUDA COMPLETA DE UNA BAULERA (02/12/2026, pedido Augusto — caso A1-007: debía desde agosto y el
// link de deuda salía por un solo mes). Criterio de Augusto: cada mes atrasado se cobra AL PRECIO
// DE ESE MES, no al de hoy.
//
// Qué meses se deben: desde el mes siguiente al último pago conocido hasta el mes actual, sin los
// que ya se pagaron (débito aprobado, link de deuda pagado, transferencia o pago por adelantado).
// Qué precio lleva cada mes: (1) lo que Mercado Pago intentó cobrar ese mes; si no hubo intento,
// (2) el precio de la ficha si la baulera tiene precio especial, o (3) la tarifa de su medida
// vigente ese mes. Si no hay tarifa de ese mes, el importe queda VACÍO: nunca se inventa.

// ── Historia de tarifas ────────────────────────────────────────────────────────────────────
export interface TablaTarifas { from: string; byM2: Record<string, number> } // from: 'YYYY-MM-DD'

// 5,1 y 8,1 son las mismas bauleras que 5 y 8 (misma tarifa): una sola clave.
const claveM2 = (m2: number | string): string => { const n = Number(m2); return String(n === 5.1 ? 5 : n === 8.1 ? 8 : n); };
const normalizar = (byM2: Record<string, unknown>): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const k of Object.keys(byM2 || {})) { const v = Number(byM2[k]); if (Number.isFinite(v) && v > 0) out[claveM2(k)] = v; }
  return out;
};

// Tarifa de una medida en un mes: la de la tabla vigente el día 1 de ese mes. Sin dato → null.
export function tarifaDelMes(tablas: TablaTarifas[], m2: number | string, periodo: string): number | null {
  const dia = `${periodo}-01`;
  const vigente = tablas.filter((t) => t.from <= dia).sort((a, b) => b.from.localeCompare(a.from))[0];
  const v = vigente ? normalizar(vigente.byM2)[claveM2(m2)] : undefined;
  return v && v > 0 ? v : null;
}

const historyCol = () => db.collection('pricingHistory');
export async function loadTablas(branchId = 'nordelta'): Promise<TablaTarifas[]> {
  const snap = await historyCol().where('branchId', '==', branchId).get();
  return snap.docs.map((d) => d.data() as TablaTarifas).sort((a, b) => a.from.localeCompare(b.from));
}

// Guarda la tarifa vigente como un tramo nuevo de la historia, solo si cambió respecto del último
// tramo. Se llama después de cada cambio de tarifas. Nunca rompe la operación que la llama.
export async function recordTariffSnapshot(branchId = 'nordelta', from?: string, byM2?: Record<string, unknown>): Promise<boolean> {
  try {
    const dia = from || new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
    const actual = normalizar(byM2 || await getPricingByM2(branchId));
    const previas = (await loadTablas(branchId)).filter((t) => t.from <= dia);
    const ultima = previas[previas.length - 1];
    const igual = (a: Record<string, number>, b: Record<string, number>) => { const ka = Object.keys(a).sort(), kb = Object.keys(b).sort(); return ka.join() === kb.join() && ka.every((k) => a[k] === b[k]); };
    if (ultima && igual(normalizar(ultima.byM2), actual)) return false;
    await historyCol().doc(`${branchId}__${dia}`).set({ branchId, from: dia, byM2: actual, source: 'sistema', at: new Date().toISOString() });
    return true;
  } catch (e) { console.warn('[tarifas] no se pudo guardar el tramo de la historia:', e); return false; }
}

// ── Cálculo ────────────────────────────────────────────────────────────────────────────────
export type OrigenPrecio = 'mercado_pago' | 'tarifa' | 'ficha' | 'sin_precio';
export interface MesDeuda {
  periodo: string;            // 'YYYY-MM'
  monto: number | null;       // null = no hay precio de ese mes: lo escribe el operador
  origen: OrigenPrecio;
  nota: string;
  sugerido: boolean;          // viene tildado
}
export interface EntradaDeuda {
  hoy: string;                                   // 'YYYY-MM-DD' en Argentina
  m2: number;
  precioFicha: number;
  precioEspecial: boolean;
  sub: { status: string } | null;                // suscripción de Mercado Pago de esta ocupación
  historial: MpCharge[];                         // intentos de cobro de esa suscripción
  pagados: Set<string>;                          // meses pagados por link de deuda, transferencia o adelanto
  linkPendiente: { periodos: string[]; sentAt: string } | null;
  tablas: TablaTarifas[];
  inicio?: string;                               // 'YYYY-MM' en que este inquilino empezó: lo anterior no es suyo
  debeDesde?: string;                            // 'YYYY-MM' cargado a mano (pago pendiente): vale si no hay ningún pago de dónde deducirlo
}
export interface ResultadoDeuda { estado: 'ok' | 'sin_datos'; meses: MesDeuda[]; total: number; avisos: string[]; ultimoPago: string | null }

const MAX_MESES = 12;
export const sumarMes = (periodo: string, n: number): string => {
  const [y, m] = periodo.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
const ddmm = (iso: string): string => { const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}/${m[2]}` : ''; };

export function calcularDeuda(e: EntradaDeuda): ResultadoDeuda {
  const mesHoy = e.hoy.slice(0, 7);
  const avisos: string[] = [];
  // Pagos y cobros anteriores al inicio de este inquilino son de OTRO ocupante: no cuentan.
  const suyo = (p: string) => !e.inicio || p >= e.inicio;
  const historial = e.historial.filter((c) => suyo(c.period));
  const pagados = new Set([...e.pagados].filter(suyo));
  const aprobados = new Set(historial.filter((c) => c.status === 'approved').map((c) => c.period));
  const rechazo = new Map<string, MpCharge>();
  for (const c of historial) if (c.status === 'rejected' && !rechazo.has(c.period)) rechazo.set(c.period, c);
  const pagado = (p: string) => aprobados.has(p) || pagados.has(p);

  const conocidos = [...aprobados, ...pagados].filter((p) => p <= mesHoy).sort();
  const ultimoPago = conocidos.length ? conocidos[conocidos.length - 1] : null;
  const intentos = historial.map((c) => c.period).sort();
  let desde = ultimoPago ? sumarMes(ultimoPago, 1) : intentos[0] || e.debeDesde || '';
  if (!desde) {
    return { estado: 'sin_datos', meses: [], total: 0, ultimoPago: null, avisos: ['No hay cobros de Mercado Pago ni transferencias registradas para esta baulera: el sistema no tiene de dónde saber qué meses pagó.'] };
  }
  if (desde < sumarMes(mesHoy, -(MAX_MESES - 1))) {
    desde = sumarMes(mesHoy, -(MAX_MESES - 1));
    avisos.push(`Solo se muestran los últimos ${MAX_MESES} meses. La deuda puede ser más antigua: revisala en Mercado Pago.`);
  }

  const st = e.sub?.status || '';
  const debitoVivo = st === 'authorized';
  const meses: MesDeuda[] = [];
  for (let p = desde; p <= mesHoy; p = sumarMes(p, 1)) {
    if (pagado(p)) continue;
    const rj = rechazo.get(p);
    // El mes en curso solo es deuda si Mercado Pago ya rebotó el cobro o si no hay débito vivo.
    if (p === mesHoy && debitoVivo && !rj) continue;
    const notas: string[] = [];
    let sugerido = true;
    if (rj) notas.push(`débito rechazado el ${ddmm(rj.date)}`);
    else notas.push(p === mesHoy ? 'mes en curso, sin cobro' : 'sin cobro registrado');
    if (p === mesHoy && rj && debitoVivo) { notas.push('Mercado Pago todavía puede reintentar: si lo cobra, sería un doble pago'); sugerido = false; }
    if (e.linkPendiente?.periodos.includes(p)) notas.push(`link enviado el ${ddmm(e.linkPendiente.sentAt)}, sin pagar`);
    let monto: number | null; let origen: OrigenPrecio;
    if (rj && rj.amount > 0) { monto = rj.amount; origen = 'mercado_pago'; }
    else if (e.precioEspecial && e.precioFicha > 0) { monto = e.precioFicha; origen = 'ficha'; }
    else { monto = tarifaDelMes(e.tablas, e.m2, p); origen = monto ? 'tarifa' : 'sin_precio'; }
    if (!monto) notas.push('no hay tarifa cargada de ese mes: escribí el importe');
    meses.push({ periodo: p, monto, origen, nota: notas.join(' · '), sugerido });
  }

  if (meses.length) {
    if (!e.sub) avisos.push('Esta baulera no tiene débito automático de Mercado Pago.');
    else if (st === 'paused') avisos.push('El débito automático está PAUSADO en Mercado Pago: después de cobrar la deuda hay que mandarle una suscripción nueva, o el mes que viene vuelve a quedar sin cobrar.');
    else if (st === 'cancelled') avisos.push('El débito automático está CANCELADO en Mercado Pago: después de cobrar la deuda hay que mandarle una suscripción nueva.');
  }
  const total = meses.filter((m) => m.sugerido).reduce((s, m) => s + (m.monto || 0), 0);
  return { estado: 'ok', meses, total, avisos, ultimoPago };
}
