import { db } from '../config/firebase';
import { canon, codeOf, codigoDeRef } from '../utils/bauleraCode';
import { MpPay, MpCuenta, mesAR, buscarCreados, miCuenta } from './mpPayments.service';
import { TablaTarifas, tarifaDelMes, loadTablas } from './deudaCompleta.service';

// ESTUDIO DE MOROSIDAD (16/12/2026, pedido Augusto). SOLO LECTURA: no escribe nada.
//
// Fuente: los intentos de débito de las suscripciones, leídos DIRECTO de Mercado Pago (aprobados y
// rechazados, con su fecha real). No se usa la colección `payments`: cubre solo las ventas hechas
// por el sistema y su fecha se pisa cuando Mercado Pago vuelve a avisar al liberar la plata.
//
// Cómo se mide:
//  - CUOTA: el mes de una baulera que Mercado Pago intentó debitar. Los reintentos de un mismo mes
//    son la misma cuota; una cuota nueva empieza cuando la anterior ya se pagó o pasaron más de
//    DIAS_MISMA_CUOTA días desde el primer intento.
//  - Pagó al primer intento / pagó con atraso (días entre el primer intento y el pago) / sin pagar.
//  - También pagan una cuota: un link de deuda pagado (tipo mes_adeudado), una transferencia cargada
//    y otro pago de Mercado Pago que nombra la baulera y es por el mismo importe (un link armado a
//    mano). El pago manual de la suscripción trae otro tipo de operación pero la misma suscripción:
//    se toma como un intento más de la cuota.
//  - Un débito de fin de mes cobra el mes que empieza: el link de deuda puede estar cargado con el
//    mes siguiente. Se acepta solo si la cuota venció del 25 en adelante y el link es por el mismo
//    importe. Nunca hacia atrás: el link del mes anterior no paga una cuota de principio de mes.
//  - Las bauleras «ocupada · pago pendiente» suman los meses que deben aunque Mercado Pago ya no
//    intente cobrarlos (si no, los peores casos no se verían).
//  - Lo impago se separa en: en reintento (Mercado Pago todavía reintenta), en mora (el cliente
//    sigue adentro), mora grave e incobrable. CRITERIO DE AUGUSTO (17/12/2026): por meses SEGUIDOS
//    adeudados de la misma baulera: MESES_MORA_GRAVE o más = mora grave; MESES_INCOBRABLE o más =
//    moroso incobrable. El que ya se fue debiendo también es incobrable.
//  - LA DEUDA DE HOY (abierta, quién debe) no depende del período elegido: sale de todo lo leído,
//    y siempre se lee por lo menos un año.
//  - Una suscripción que nunca cobró nada y cuyo titular no ocupa hoy es una venta que no se
//    concretó: no es mora y se informa aparte.
//  - MESES SIN DÉBITO (caso A1-007, 17/12/2026): mismo criterio que la «Deuda completa» de la
//    ficha. Si la baulera sigue ocupada por quien venía pagando y Mercado Pago dejó de intentar
//    (más de DIAS_DEBITO_CORTADO días sin intentos, haya quedado paga o no la última cuota), cada
//    mes posterior es una cuota sin débito, a la tarifa de ESE mes (o al precio de la ficha si es
//    especial). El mes en curso también cuenta: ya no hay débito vivo. Un link de deuda u otro
//    pago la paga (con atraso); una transferencia cargada por ese mes la saca del estudio. No
//    cuenta a quien pagó por adelantado. No se puede marcar «pago pendiente» a mano: esa marca
//    es solo para bauleras que figuran libres o bloqueadas.
//  - Quien no tiene débito automático y pagó con un link de deuda sigue en el control aunque la
//    baulera ya no esté marcada con pago pendiente: debe desde el mes siguiente al último que pagó.
//  - Lo que sigue sin ver: una baulera ocupada sin NINGÚN débito, link ni transferencia en lo leído
//    (no hay de dónde saber desde cuándo debe). Se listan aparte.
// Qué NO ve: pagos hechos por fuera de Mercado Pago (efectivo) o que no nombran la baulera.
export const DIAS_MISMA_CUOTA = 20;
export const DIAS_REINTENTO = 12;
export const DIAS_INCOBRABLE = 90;     // solo para los tramos de antigüedad; el nivel va por meses seguidos
export const MESES_MORA_GRAVE = 4;
export const MESES_INCOBRABLE = 6;
export const MESES_LEIDOS_MIN = 12;
export const DIAS_OTRO_PAGO = 120;   // hasta cuándo un pago a mano puede ser de una cuota vieja
export const DIAS_DEBITO_CORTADO = 35; // sin intentos nuevos después de este plazo, el débito se cortó

export interface MpPago extends MpPay {
  date_created?: string | null;
  status_detail?: string | null;
  description?: string | null;
  external_reference?: string | null;
  payer?: { id?: string | number; email?: string | null } | null;
  metadata?: Record<string, unknown> | null;
  point_of_interaction?: { type?: string; transaction_data?: { subscription_id?: string | null } | null } | null;
}

export type Vinculo = 'baulera' | 'suscripcion' | 'pagador' | 'ninguno';
export interface Intento {
  id: string; fecha: string; aprobado: string | null;
  estado: 'aprobado' | 'rechazado' | 'pendiente';
  motivo: string; monto: number; email: string; pagador: string; baulera: string; subId: string;
}
export type EstadoCuota = 'primer_intento' | 'con_atraso' | 'en_reintento' | 'en_mora' | 'mora_grave' | 'incobrable';
export type Nivel = 'en_reintento' | 'en_mora' | 'mora_grave' | 'incobrable';
export interface Cuota {
  clave: string; vinculo: Vinculo;
  mes: string; vence: string; monto: number;
  intentos: number; rechazos: number;
  pagada: string | null; via: 'debito' | 'link' | 'transferencia' | 'otro_pago' | null;
  motivo: string; email: string; baulera: string; subIds: string[];
  sinDebito: boolean;
  delOcupante?: boolean; // mes sin débito generado para quien ocupa HOY (por su último link pagado)
}

export interface DeudaEst { id: string; tipo: string; status: string; bauleraCodigo: string; reservationId: string; email: string; periodo: string; periodos: string[]; paidAt: string | null; monto?: number }
export interface TransferEst { bauleraCodigo: string; periods: string[]; paidOn: string }
export interface ReservaEst { id: string; status: string; mpPreapprovalId: string; bauleraCodigo: string; customerName: string; customerEmail: string; paymentMode?: string }
export interface RoomEst {
  id: string; space: string; status: string; price: number | string; priceOverride?: number | string | null;
  tenantEmail: string; currentTenant: string; reservationId: string; assignedAt: string;
  pagoPendiente?: boolean; pagoPendienteDesde?: string | null;
  areaM2?: number | string; lockPrice?: boolean;
}
export interface EntradaEstudio {
  hoy: string; meses: string[]; mesesConError: string[];
  pagos: MpPago[]; cuenta: MpCuenta;
  deudas: DeudaEst[]; transferencias: TransferEst[]; reservas: ReservaEst[]; rooms: RoomEst[];
  tablas?: TablaTarifas[]; // historia de tarifas, para valuar los meses sin débito
}

export interface MesEstudio {
  mes: string; parcial: boolean; error: boolean;
  cuotas: number; monto: number;
  primerIntento: number; atrasoMismoMes: number; atrasoMesSiguiente: number; atrasoDespues: number;
  sinPagar: number; enReintento: number; enMora: number; moraGrave: number; incobrable: number;
  montoSinPagar: number; montoIncobrable: number;
  pctNoATermino: number | null; pctSinCobrar: number | null; demoraMediana: number | null;
}
export interface CasoAbierto {
  baulera: string; cliente: string; mes: string; monto: number; dias: number;
  estado: Nivel; motivo: string; intentos: number; sinDebito: boolean; sigueAdentro: boolean | null; mesesSeguidos: number;
}
// QUIÉN DEBE: una fila por baulera (y por ocupante: el que se fue va aparte del que está).
export interface Deudor {
  baulera: string; cliente: string; meses: number; desde: string; hasta: string; total: number; dias: number;
  nivel: Nivel; sigueAdentro: boolean | null; mesesSinDebito: number;
}
export interface Estudio {
  hoy: string; desde: string; hasta: string;
  criterio: { diasReintento: number; diasIncobrable: number; diasMismaCuota: number; mesesMoraGrave: number; mesesIncobrable: number };
  ocupacion: { ocupadas: number; habilitadas: number; bloqueadas: number; total: number; pct: number | null; pctSobreTotal: number | null; pagoPendiente: number };
  totales: {
    meses: number; cuotas: number; monto: number; primerIntento: number; conAtraso: number; porLink: number; porTransferencia: number; porOtroPago: number;
    sinPagar: number; montoSinPagar: number; incobrable: number; montoIncobrable: number;
    pctNoATermino: number | null; pctRecuperado: number | null; pctSinCobrar: number | null; pctMontoSinCobrar: number | null; pctMontoIncobrable: number | null;
  };
  meses: MesEstudio[];
  demoras: { casos: number; mediana: number | null; promedio: number | null; tramos: Array<{ tramo: string; n: number }> };
  motivos: Array<{ motivo: string; n: number }>;
  abierta: {
    cantidad: number; total: number; enReintento: number; enMora: number; moraGrave: number; incobrable: number; tramos: Array<{ tramo: string; n: number; monto: number }>; casos: CasoAbierto[];
    deudores: Deudor[]; porNivel: Array<{ nivel: Nivel; clientes: number; cuotas: number; monto: number }>;
    debitoCortado: Array<{ baulera: string; desde: string; mesesSinDebito: number; estimado: number }>;
  };
  reincidencia: { clientes: number; conAtraso: number; reincidentes: number; pctDeLosAtrasos: number | null };
  calidad: {
    pagosLeidos: number; debitos: number; vinculo: Record<Vinculo, number>;
    cuotasSinDebito: number; cuotasDebitoCortado: number; ocupadasSinDato: string[]; altasNoConcretadas: number; mesesConError: string[]; cuenta: MpCuenta;
  };
  diagnostico?: Diagnostico;
  historialPorBaulera?: Record<string, CobroBaulera[]>;
}
// COBROS REALES de una baulera (del ocupante actual), un renglón por mes debitado. Lo usa la
// «Deuda completa» de la ficha para leer lo mismo que este estudio. Misma forma que MpCharge.
export interface CobroBaulera { period: string; date: string; amount: number; status: 'approved' | 'rejected' | 'pending' }
// DIAGNOSTICO (?diag=1): como viene cada pago desde Mercado Pago. Sin nombres ni mails.
export interface Diagnostico {
  formas: Array<{ forma: string; n: number }>;
  porOtraVia: Array<{ baulera: string; mes: string; vence: string; monto: number; pagada: string; via: string }>;
  abiertas: Array<{
    baulera: string; mes: string; vence: string; monto: number; vinculo: Vinculo; subs: number;
    otrasCuotas: Array<{ mes: string; vence: string; monto: number; vinculo: Vinculo; pagada: string | null; via: string | null; intentos: number }>;
    pagos: Array<{ fecha: string; aprobado: string | null; estado: string; detalle: string; tipo: string; poi: string; monto: number; ref: string; codigoEnRef: boolean; codigoEnDesc: boolean; sub: 'misma' | 'otra' | 'sin'; mismoMail: boolean; esDebito: boolean }>;
  }>;
}

const DEBITO_TYPES = new Set(['recurring_payment', 'subscription_payment']);
const PAGADOS = new Set(['approved', 'refunded', 'in_mediation']);
const EN_CURSO = new Set(['pending', 'in_process', 'authorized']);
const MOTIVOS: Record<string, string> = {
  cc_rejected_insufficient_amount: 'Fondos insuficientes',
  cc_rejected_high_risk: 'Rechazado por prevención de fraude',
  cc_rejected_call_for_authorize: 'La tarjeta pide autorizar el pago',
  cc_rejected_card_disabled: 'Tarjeta inhabilitada',
  cc_rejected_bad_filled_security_code: 'Código de seguridad inválido',
  cc_rejected_bad_filled_date: 'Tarjeta vencida o fecha inválida',
  cc_rejected_bad_filled_card_number: 'Número de tarjeta inválido',
  cc_rejected_bad_filled_other: 'Datos de la tarjeta inválidos',
  cc_rejected_max_attempts: 'Demasiados intentos',
  cc_rejected_blacklist: 'Tarjeta bloqueada',
  cc_rejected_card_error: 'Error de la tarjeta',
  cc_rejected_duplicated_payment: 'Pago duplicado',
  cc_rejected_other_reason: 'Rechazo del banco sin detalle',
  cc_amount_rate_limit_exceeded: 'Supera el límite de la tarjeta',
  rejected_by_bank: 'Rechazo del banco',
  rejected_insufficient_data: 'Faltan datos del medio de pago',
  rejected_other_reason: 'Rechazo sin detalle',
  insufficient_amount: 'Fondos insuficientes',
  contracargo: 'Contracargo (el cliente desconoció el pago)',
  sin_debito: 'Sin débito: la suscripción ya no está activa',
  debito_cortado: 'Sin débito: Mercado Pago no intentó el cobro',
};
const motivoLlano = (m: string): string => MOTIVOS[m] || (m ? m.replace(/^cc_rejected_/, '').replace(/_/g, ' ') : 'Sin detalle');

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (a: number, b: number): number | null => (b > 0 ? r1((a / b) * 100) : null);
const diaAR = (iso: string): string => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t - 3 * 3600_000).toISOString().slice(0, 10) : ''; };
const diasEntre = (desdeIso: string, hastaIso: string): number => Math.round((Date.parse(`${diaAR(hastaIso)}T00:00:00Z`) - Date.parse(`${diaAR(desdeIso)}T00:00:00Z`)) / 86400_000);
const mediana = (l: number[]): number | null => { if (!l.length) return null; const s = [...l].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : r1((s[m - 1] + s[m]) / 2); };
const sigMes = (m: string, n = 1): string => { const [y, mm] = m.split('-').map(Number); return new Date(Date.UTC(y, mm - 1 + n, 1)).toISOString().slice(0, 7); };
const minus = (s: unknown): string => String(s || '').trim().toLowerCase();
const mediodia = (dia: string): string => `${dia}T12:00:00.000-03:00`;

// PURO: de un pago de Mercado Pago a un intento de débito. null = no es un débito de suscripción
// cobrado por esta cuenta (links de pago, transferencias, pagos hechos por la cuenta).
export function aIntento(p: MpPago, cuentaId: string): Intento | null {
  const collector = String(p.collector_id ?? p.collector?.id ?? '');
  if (collector && collector !== cuentaId) return null;
  const poi = p.point_of_interaction || {};
  const subId = String(poi.transaction_data?.subscription_id || (p.metadata || {})['preapproval_id'] || '');
  // El pago manual de una suscripción llega como 'regular_payment' sin tipo de interacción, pero
  // con la suscripción: también es un cobro de esa cuota.
  const esDebito = DEBITO_TYPES.has(String(p.operation_type)) || String(poi.type || '').toUpperCase() === 'SUBSCRIPTIONS' || !!subId;
  if (!esDebito) return null;
  const fecha = String(p.date_created || p.date_approved || '');
  if (!diaAR(fecha)) return null;
  const st = String(p.status);
  const estado: Intento['estado'] = PAGADOS.has(st) ? 'aprobado' : EN_CURSO.has(st) ? 'pendiente' : 'rechazado';
  return {
    id: String(p.id), fecha, aprobado: estado === 'aprobado' ? String(p.date_approved || fecha) : null, estado,
    motivo: st === 'charged_back' ? 'contracargo' : estado === 'rechazado' ? String(p.status_detail || st) : '',
    monto: Number(p.transaction_amount) || 0,
    email: minus(p.payer?.email), pagador: String(p.payer?.id || ''),
    baulera: codigoDeRef(String(p.external_reference || '')) || codeOf(String(p.description || '')),
    subId,
  };
}

// PURO: agrupa los intentos en cuotas (ver el criterio arriba).
export function armarCuotas(intentos: Intento[]): Cuota[] {
  // Una misma suscripción puede traer la baulera solo en algunos pagos: se completa con los otros.
  const codigoDeSub = new Map<string, string>();
  for (const i of intentos) if (i.subId && i.baulera && !codigoDeSub.has(i.subId)) codigoDeSub.set(i.subId, i.baulera);
  const grupos = new Map<string, { vinculo: Vinculo; baulera: string; lista: Intento[] }>();
  for (const i of intentos) {
    const baulera = i.baulera || codigoDeSub.get(i.subId) || '';
    const [clave, vinculo]: [string, Vinculo] = baulera ? [`b:${baulera}`, 'baulera'] : i.subId ? [`s:${i.subId}`, 'suscripcion'] : i.pagador ? [`p:${i.pagador}`, 'pagador'] : [`x:${i.id}`, 'ninguno'];
    const g = grupos.get(clave) || { vinculo, baulera, lista: [] };
    g.lista.push(i); grupos.set(clave, g);
  }
  const out: Cuota[] = [];
  for (const [clave, g] of grupos) {
    g.lista.sort((a, b) => Date.parse(a.fecha) - Date.parse(b.fecha));
    let c: Cuota | null = null;
    for (const i of g.lista) {
      if (!c || c.pagada || diasEntre(c.vence, i.fecha) > DIAS_MISMA_CUOTA) {
        c = { clave, vinculo: g.vinculo, mes: mesAR(i.fecha), vence: i.fecha, monto: i.monto, intentos: 0, rechazos: 0, pagada: null, via: null, motivo: '', email: i.email, baulera: g.baulera, subIds: [], sinDebito: false };
        out.push(c);
      }
      c.intentos++;
      if (i.subId && !c.subIds.includes(i.subId)) c.subIds.push(i.subId);
      if (!c.email && i.email) c.email = i.email;
      if (i.estado === 'aprobado') { c.pagada = i.aprobado; c.via = 'debito'; c.monto = i.monto; }
      else if (i.estado === 'rechazado') { c.rechazos++; if (!c.motivo) c.motivo = i.motivo; if (!c.pagada) c.monto = i.monto; }
    }
  }
  return out;
}

// PURO: arma el estudio completo.
export function armarEstudio(e: EntradaEstudio, diag = false, conHistorial = false): Estudio {
  const mesHoy = e.hoy.slice(0, 7);
  const hoyIso = mediodia(e.hoy);
  const desde = e.meses[0], hasta = e.meses[e.meses.length - 1];
  const intentos = e.pagos.map((p) => aIntento(p, e.cuenta.id)).filter((i): i is Intento => !!i);
  const unicos = [...new Map(intentos.map((i) => [i.id, i])).values()];
  const cuotas = armarCuotas(unicos);

  const roomPorCodigo = new Map<string, RoomEst>();
  for (const r of e.rooms) roomPorCodigo.set(canon(r.space), r);
  const reservaPorSub = new Map<string, ReservaEst>();
  for (const r of e.reservas) if (r.mpPreapprovalId) reservaPorSub.set(r.mpPreapprovalId, r);
  const reservaDe = (c: Cuota): ReservaEst | undefined => c.subIds.map((s) => reservaPorSub.get(s)).find(Boolean);
  const codigoDe = (c: Cuota): string => { const r = reservaDe(c); return (r && r.status === 'active' && r.bauleraCodigo ? canon(r.bauleraCodigo) : '') || c.baulera || (r ? canon(r.bauleraCodigo || '') : ''); };

  // PRECIO DE UN MES SIN DÉBITO, igual que en la «Deuda completa» de la ficha: la tarifa de la medida
  // vigente ESE mes; el precio de la ficha si es especial o si no hay tarifa de ese mes.
  const tablas = e.tablas || [];
  const precioDelMes = (r: RoomEst, m: string): number => {
    const especial = (r.priceOverride !== undefined && r.priceOverride !== null) || r.lockPrice === true;
    return (especial ? Number(r.priceOverride ?? r.price) : tarifaDelMes(tablas, Number(r.areaM2) || 0, m)) || Number(r.priceOverride ?? r.price) || 0;
  };

  // Meses adeudados de las bauleras con pago pendiente que Mercado Pago ya no intenta cobrar.
  for (const r of e.rooms) {
    if (r.status !== 'occupied' || !r.pagoPendiente || !r.pagoPendienteDesde) continue;
    const code = canon(r.space);
    for (let m = String(r.pagoPendienteDesde).slice(0, 7); m <= mesHoy; m = sigMes(m)) {
      if (m < '2000-01' || cuotas.some((c) => c.mes === m && codigoDe(c) === code)) continue;
      const vence = m === String(r.pagoPendienteDesde).slice(0, 7) ? mediodia(String(r.pagoPendienteDesde).slice(0, 10)) : mediodia(`${m}-01`);
      if (vence > hoyIso) continue;
      cuotas.push({ clave: `b:${code}`, vinculo: 'baulera', mes: m, vence, monto: precioDelMes(r, m), intentos: 0, rechazos: 0, pagada: null, via: null, motivo: 'sin_debito', email: minus(r.tenantEmail), baulera: code, subIds: [], sinDebito: true });
    }
  }

  // Pagos por fuera del débito: links de deuda y transferencias. Cada uno apaga una sola cuota.
  const usados = new Set<string>();
  const DIA_MS = 86400_000;
  const ms = (iso: string | null | undefined): number => Date.parse(String(iso || ''));
  const impagasPorFecha = (): Cuota[] => cuotas.filter((x) => !x.pagada).sort((a, b) => ms(a.vence) - ms(b.vence));
  const periodosDe = (x: DeudaEst): string[] => (x.periodos && x.periodos.length ? x.periodos : [x.periodo]);
  const deudaDe = (x: DeudaEst, c: Cuota): boolean => {
    if (!(x.tipo === 'mes_adeudado' && x.status === 'paid' && !!x.paidAt)) return false;
    // Un link pagado ANTES no paga un débito que Mercado Pago intentó después. Pero en un mes SIN
    // débito la fecha de vencimiento es nominal (el día en que solía debitarse): ahí vale el mes.
    if (!c.sinDebito && ms(x.paidAt) < ms(c.vence) - DIA_MS) return false;
    const code = codigoDe(c); const res = reservaDe(c);
    return (!!code && canon(x.bauleraCodigo) === code) || (!!res && !!x.reservationId && x.reservationId === res.id) || (!!c.email && minus(x.email) === c.email);
  };
  const otrosPagos = [...new Map(e.pagos.map((p) => [String(p.id), p])).values()].filter((p) => {
    const col = String(p.collector_id ?? p.collector?.id ?? '');
    return (!col || col === e.cuenta.id) && p.status === 'approved' && p.operation_type === 'regular_payment'
      && !/^(DEUDA|GAP)\b/i.test(String(p.external_reference || '').trim()) && !aIntento(p, e.cuenta.id);
  }).map((p) => ({ id: String(p.id), fecha: String(p.date_approved || p.date_created || ''), monto: Number(p.transaction_amount) || 0, code: codigoDeRef(String(p.external_reference || '')) || codeOf(String(p.description || '')) }))
    .filter((o) => !!o.code && Number.isFinite(ms(o.fecha))).sort((a, b) => ms(a.fecha) - ms(b.fecha));
  const aplicarRecuperos = (): void => {
  for (const c of impagasPorFecha()) {
    const code = codigoDe(c);
    const d = e.deudas.find((x) => deudaDe(x, c) && periodosDe(x).includes(c.mes) && !usados.has(`d:${x.id}|${c.mes}`));
    if (d) { usados.add(`d:${d.id}|${c.mes}`); c.pagada = String(d.paidAt); c.via = 'link'; continue; }
    const ti = e.transferencias.findIndex((x, k) => !!code && canon(x.bauleraCodigo) === code && x.periods.includes(c.mes) && !usados.has(`t:${k}|${c.mes}`));
    if (ti >= 0) { usados.add(`t:${ti}|${c.mes}`); c.pagada = mediodia(e.transferencias[ti].paidOn); c.via = 'transferencia'; }
  }
  // El link quedó cargado con el mes siguiente (el débito del 31 cobra el mes que empieza). Solo
  // hacia adelante y por el mismo importe.
  for (const c of impagasPorFecha()) {
    if (Number(diaAR(c.vence).slice(8, 10)) < 25) continue;
    const lado = sigMes(c.mes);
    const d = e.deudas.find((x) => deudaDe(x, c) && periodosDe(x).includes(lado) && !usados.has(`d:${x.id}|${lado}`)
      && (!(Number(x.monto) > 0) || Math.abs(Number(x.monto) - c.monto) <= c.monto * 0.01));
    if (d) { usados.add(`d:${d.id}|${lado}`); c.pagada = String(d.paidAt); c.via = 'link'; }
  }
  // Otro pago de Mercado Pago que nombra la baulera y es por el mismo importe (un link armado a
  // mano). No vale el pago de alta de un ocupante nuevo: si la baulera se reasignó después de la
  // cuota, solo cuenta lo pagado antes de esa reasignación.
  for (const c of impagasPorFecha()) {
    const code = codigoDe(c); if (!code || !(c.monto > 0)) continue;
    const asignada = ms(roomPorCodigo.get(code)?.assignedAt);
    const reasignada = Number.isFinite(asignada) && asignada > ms(c.vence);
    const o = otrosPagos.find((x) => x.code === code && !usados.has(`o:${x.id}`) && ms(x.fecha) >= ms(c.vence) && ms(x.fecha) <= ms(c.vence) + DIAS_OTRO_PAGO * DIA_MS
      && Math.abs(x.monto - c.monto) <= c.monto * 0.01 && (!reasignada || ms(x.fecha) < asignada - 3 * DIA_MS));
    if (o) { usados.add(`o:${o.id}`); c.pagada = o.fecha; c.via = 'otro_pago'; }
  }
  };
  aplicarRecuperos();

  // ¿El que debe sigue ocupando la baulera? true / false / null (no se puede saber).
  const sigue = (c: Cuota): boolean | null => {
    const res = reservaDe(c);
    const room = roomPorCodigo.get(codigoDe(c));
    if (room) {
      if (room.status !== 'occupied') return false;
      if (room.pagoPendiente || c.delOcupante) return true;
      if (res && room.reservationId && room.reservationId === res.id) return true;
      const mail = minus(room.tenantEmail);
      if (mail && c.email && mail === c.email) return true;
      const asignada = Date.parse(String(room.assignedAt || ''));
      return !Number.isFinite(asignada) || asignada <= Date.parse(c.vence);
    }
    if (c.email && e.rooms.some((r) => r.status === 'occupied' && minus(r.tenantEmail) === c.email)) return true;
    return null;
  };

  // Ventas que no se concretaron: suscripciones que nunca cobraron y cuyo titular no ocupa hoy.
  const subsQueCobraron = new Set(unicos.filter((i) => i.estado === 'aprobado' && i.subId).map((i) => i.subId));
  const clavesQueCobraron = new Set(cuotas.filter((c) => c.pagada && c.via === 'debito').map((c) => c.clave));
  const noConcretada = (c: Cuota): boolean => {
    if (c.pagada || c.sinDebito) return false;
    const nuncaCobro = c.subIds.length ? !c.subIds.some((s) => subsQueCobraron.has(s)) : !clavesQueCobraron.has(c.clave);
    if (!nuncaCobro) return false;
    // Adentro = la baulera está ocupada por quien ya la ocupaba cuando venció la cuota.
    const adentro = sigue(c) === true;
    return !adentro;
  };
  // MESES SIN DÉBITO (mismo criterio que la «Deuda completa» de la ficha): la baulera sigue ocupada
  // por quien venía pagando y Mercado Pago dejó de intentar el cobro. Cada mes posterior al último
  // débito es una cuota sin débito, al precio de ese mes.
  const propias = new Map<string, Cuota[]>();
  for (const c of cuotas) {
    if (c.sinDebito || noConcretada(c)) continue;
    const code = codigoDe(c); if (!code || sigue(c) !== true) continue;
    propias.set(code, [...(propias.get(code) || []), c]);
  }
  const cortadas: Array<{ baulera: string; desde: string; cuotas: Cuota[] }> = [];
  for (const [code, lista] of propias) {
    const r = roomPorCodigo.get(code);
    if (!r || r.status !== 'occupied' || r.pagoPendiente) continue;
    if (e.reservas.some((x) => x.id === r.reservationId && x.paymentMode === 'onetime')) continue; // pagó por adelantado
    const c = lista.reduce((a, b) => (ms(b.vence) > ms(a.vence) ? b : a));
    if (diasEntre(c.vence, hoyIso) <= DIAS_DEBITO_CORTADO) continue;
    // Si algún mes posterior no se pudo leer de Mercado Pago, no se sabe si hubo débito: no se inventa.
    let sinLeer = false;
    for (let m = sigMes(c.mes); m <= mesHoy; m = sigMes(m)) if (e.mesesConError.includes(m)) sinLeer = true;
    if (sinLeer) continue;
    const diaDebito = Number(diaAR(c.vence).slice(8, 10));
    const nuevas: Cuota[] = [];
    for (let m = sigMes(c.mes); m <= mesHoy; m = sigMes(m)) {
      if (cuotas.some((x) => x.mes === m && codigoDe(x) === code)) continue;
      const [y, mm] = m.split('-').map(Number);
      const dia = Math.min(diaDebito, new Date(Date.UTC(y, mm, 0)).getUTCDate());
      const vence = mediodia(`${m}-${String(dia).padStart(2, '0')}`);
      if (vence > hoyIso && m !== mesHoy) continue;
      const monto = precioDelMes(r, m) || c.monto;
      nuevas.push({ clave: c.clave, vinculo: c.vinculo, mes: m, vence: vence > hoyIso ? mediodia(`${m}-01`) : vence, monto, intentos: 0, rechazos: 0, pagada: null, via: null, motivo: 'debito_cortado', email: c.email, baulera: c.baulera, subIds: [...c.subIds], sinDebito: true });
    }
    if (nuevas.length) { cuotas.push(...nuevas); cortadas.push({ baulera: r.space || code, desde: c.mes, cuotas: nuevas }); }
  }
  // SIN DÉBITO Y SIN MARCA, pero pagó con un link de deuda (18/12/2026, caso A1-025): quien no tiene
  // débito automático y paga con links no puede desaparecer del control cuando la baulera deja de
  // estar marcada con pago pendiente. El último mes que pagó por link es el punto de partida.
  // No aplica si ya tiene una suscripción activa (sus débitos se ven solos).
  const conLinkPagado = new Set<string>();
  for (const r of e.rooms) {
    const code = canon(r.space);
    if (r.status !== 'occupied' || r.pagoPendiente || !code || propias.has(code)) continue;
    const venta = e.reservas.find((x) => x.id === r.reservationId);
    if (venta && (venta.paymentMode === 'onetime' || (venta.status === 'active' && !!venta.mpPreapprovalId))) continue;
    const asignada = ms(r.assignedAt);
    const suyos = e.deudas.filter((d) => d.tipo === 'mes_adeudado' && d.status === 'paid' && !!d.paidAt && canon(d.bauleraCodigo) === code
      && (!Number.isFinite(asignada) || ms(d.paidAt) >= asignada || (!!r.reservationId && d.reservationId === r.reservationId)));
    const pagos = suyos.flatMap(periodosDe).filter((p) => /^\d{4}-\d{2}$/.test(p) && p <= mesHoy).sort();
    if (!pagos.length) continue;
    conLinkPagado.add(code);
    const ultimo = pagos[pagos.length - 1];
    let sinLeer = false;
    for (let m = sigMes(ultimo); m <= mesHoy; m = sigMes(m)) if (e.mesesConError.includes(m)) sinLeer = true;
    if (sinLeer) continue;
    const nuevas: Cuota[] = [];
    for (let m = sigMes(ultimo); m <= mesHoy; m = sigMes(m)) {
      if (cuotas.some((x) => x.mes === m && codigoDe(x) === code)) continue;
      const monto = precioDelMes(r, m);
      nuevas.push({ clave: `b:${code}`, vinculo: 'baulera', mes: m, vence: mediodia(`${m}-01`), monto, intentos: 0, rechazos: 0, pagada: null, via: null, motivo: 'debito_cortado', email: minus(r.tenantEmail), baulera: code, subIds: [], sinDebito: true, delOcupante: true });
    }
    if (nuevas.length) { cuotas.push(...nuevas); cortadas.push({ baulera: r.space || code, desde: ultimo, cuotas: nuevas }); }
  }
  if (cortadas.length) {
    aplicarRecuperos(); // un link de deuda, una transferencia u otro pago por esos meses los paga
    // El mes que se pagó por transferencia no fue un débito fallido: sale del estudio.
    const fuera = new Set(cortadas.flatMap((x) => x.cuotas).filter((c) => c.via === 'transferencia'));
    if (fuera.size) cuotas.splice(0, cuotas.length, ...cuotas.filter((c) => !fuera.has(c)));
  }
  const debitoCortado = cortadas.map((x) => { const imp = x.cuotas.filter((c) => !c.pagada); return { baulera: x.baulera, desde: x.desde, mesesSinDebito: imp.length, estimado: r2(imp.reduce((s, c) => s + c.monto, 0)) }; })
    .filter((x) => x.mesesSinDebito > 0).sort((a, b) => b.estimado - a.estimado || a.baulera.localeCompare(b.baulera));
  // Ocupadas que el estudio no ve: sin ningún débito propio ni transferencia en lo leído.
  const conTransferencia = new Set(e.transferencias.map((x) => canon(x.bauleraCodigo)));
  const ocupadasSinDato = e.rooms.filter((r) => r.status === 'occupied' && !r.pagoPendiente && !propias.has(canon(r.space)) && !conTransferencia.has(canon(r.space)) && !conLinkPagado.has(canon(r.space))).map((r) => r.space).sort();

  const altasNoConcretadas = cuotas.filter(noConcretada);
  const validas = cuotas.filter((c) => !altasNoConcretadas.includes(c));

  // Racha: meses SEGUIDOS sin pagar de la misma baulera y el mismo ocupante.
  const impagosDe = new Map<string, Set<string>>();
  const llaveRacha = (c: Cuota): string => codigoDe(c) || c.clave;
  for (const c of validas) { if (c.pagada || sigue(c) === false) continue; const k = llaveRacha(c); impagosDe.set(k, (impagosDe.get(k) || new Set<string>()).add(c.mes)); }
  const rachaDe = (c: Cuota): number => {
    const s = impagosDe.get(llaveRacha(c)); if (!s || !s.has(c.mes)) return 1;
    let n = 1;
    for (let m = sigMes(c.mes, -1); s.has(m); m = sigMes(m, -1)) n++;
    for (let m = sigMes(c.mes); s.has(m); m = sigMes(m)) n++;
    return n;
  };
  const estadoDe = (c: Cuota): { estado: EstadoCuota; dias: number; sigueAdentro: boolean | null; racha: number } => {
    if (c.pagada) return { estado: c.rechazos === 0 && c.via === 'debito' ? 'primer_intento' : 'con_atraso', dias: Math.max(0, diasEntre(c.vence, c.pagada)), sigueAdentro: null, racha: 0 };
    const dias = Math.max(0, diasEntre(c.vence, hoyIso)); const s = sigue(c);
    if (s === false) return { estado: 'incobrable', dias, sigueAdentro: s, racha: 1 };
    const racha = rachaDe(c);
    if (racha >= MESES_INCOBRABLE) return { estado: 'incobrable', dias, sigueAdentro: s, racha };
    if (racha >= MESES_MORA_GRAVE) return { estado: 'mora_grave', dias, sigueAdentro: s, racha };
    return { estado: !c.sinDebito && dias <= DIAS_REINTENTO ? 'en_reintento' : 'en_mora', dias, sigueAdentro: s, racha };
  };
  const vistas = validas.map((c) => ({ c, ...estadoDe(c) }));
  const enVentana = vistas.filter((v) => v.c.mes >= desde && v.c.mes <= hasta);

  const meses: MesEstudio[] = e.meses.map((mes) => {
    const l = enVentana.filter((v) => v.c.mes === mes);
    const tarde = l.filter((v) => v.estado === 'con_atraso');
    const impagas = l.filter((v) => !v.c.pagada);
    const cuando = (v: typeof l[number]) => mesAR(String(v.c.pagada));
    const suma = (x: typeof l) => r2(x.reduce((s, v) => s + v.c.monto, 0));
    const primerIntento = l.filter((v) => v.estado === 'primer_intento').length;
    return {
      mes, parcial: mes === mesHoy, error: e.mesesConError.includes(mes),
      cuotas: l.length, monto: suma(l), primerIntento,
      atrasoMismoMes: tarde.filter((v) => cuando(v) <= mes).length,
      atrasoMesSiguiente: tarde.filter((v) => cuando(v) === sigMes(mes)).length,
      atrasoDespues: tarde.filter((v) => cuando(v) > sigMes(mes)).length,
      sinPagar: impagas.length,
      enReintento: impagas.filter((v) => v.estado === 'en_reintento').length,
      enMora: impagas.filter((v) => v.estado === 'en_mora').length,
      moraGrave: impagas.filter((v) => v.estado === 'mora_grave').length,
      incobrable: impagas.filter((v) => v.estado === 'incobrable').length,
      montoSinPagar: suma(impagas), montoIncobrable: suma(impagas.filter((v) => v.estado === 'incobrable')),
      pctNoATermino: pct(l.length - primerIntento, l.length), pctSinCobrar: pct(impagas.length, l.length),
      demoraMediana: mediana(tarde.map((v) => v.dias)),
    };
  });

  // Totales: solo meses cerrados y leídos (el mes en curso todavía se está cobrando).
  const cerrados = meses.filter((m) => !m.parcial && !m.error);
  const enCerrados = enVentana.filter((v) => cerrados.some((m) => m.mes === v.c.mes));
  const sum = (f: (m: MesEstudio) => number) => cerrados.reduce((s, m) => s + f(m), 0);
  const tCuotas = sum((m) => m.cuotas), tPrimer = sum((m) => m.primerIntento), tSin = sum((m) => m.sinPagar);
  const tAtraso = sum((m) => m.atrasoMismoMes + m.atrasoMesSiguiente + m.atrasoDespues);
  const tMonto = r2(sum((m) => m.monto)), tMontoSin = r2(sum((m) => m.montoSinPagar)), tMontoInc = r2(sum((m) => m.montoIncobrable));

  const tardias = enVentana.filter((v) => v.estado === 'con_atraso').map((v) => v.dias);
  const TR = [['Hasta 3 días', 0, 3], ['4 a 10 días', 4, 10], ['11 a 30 días', 11, 30], ['31 a 60 días', 31, 60], ['Más de 60 días', 61, Infinity]] as const;

  const porMotivo = new Map<string, number>();
  for (const v of enVentana) if (v.estado !== 'primer_intento' && v.c.motivo && !v.c.sinDebito) { const k = motivoLlano(v.c.motivo); porMotivo.set(k, (porMotivo.get(k) || 0) + 1); }

  // La deuda de hoy sale de TODO lo leído, no solo del período elegido.
  const abiertas = vistas.filter((v) => !v.c.pagada).sort((a, b) => b.dias - a.dias);
  const TA = [[`Hasta ${DIAS_REINTENTO} días`, 0, DIAS_REINTENTO], [`${DIAS_REINTENTO + 1} a 30 días`, DIAS_REINTENTO + 1, 30], ['31 a 60 días', 31, 60], [`61 a ${DIAS_INCOBRABLE - 1} días`, 61, DIAS_INCOBRABLE - 1], [`${DIAS_INCOBRABLE} días o más`, DIAS_INCOBRABLE, Infinity]] as const;
  const montoDe = (x: typeof abiertas) => r2(x.reduce((s, v) => s + v.c.monto, 0));
  const casos: CasoAbierto[] = abiertas.map((v) => {
    const code = codigoDe(v.c); const room = roomPorCodigo.get(code); const res = reservaDe(v.c);
    const cliente = (v.sigueAdentro !== false && room?.currentTenant) || res?.customerName || v.c.email || '';
    return { baulera: room?.space || code || '—', cliente, mes: v.c.mes, monto: v.c.monto, dias: v.dias, estado: v.estado as CasoAbierto['estado'], motivo: motivoLlano(v.c.motivo), intentos: v.c.intentos, sinDebito: v.c.sinDebito, sigueAdentro: v.sigueAdentro, mesesSeguidos: v.racha };
  });
  // Quién debe: una fila por baulera y ocupante. El nivel es el peor de sus cuotas.
  const PESO: Record<Nivel, number> = { en_reintento: 0, en_mora: 1, mora_grave: 2, incobrable: 3 };
  const porDeudor = new Map<string, Deudor & { mesesSet: Set<string> }>();
  abiertas.forEach((v, k) => {
    const c = casos[k]; const key = `${llaveRacha(v.c)}|${v.sigueAdentro === false ? 'fue' : 'esta'}`;
    const d = porDeudor.get(key) || { baulera: c.baulera, cliente: c.cliente, meses: 0, desde: c.mes, hasta: c.mes, total: 0, dias: 0, nivel: c.estado, sigueAdentro: v.sigueAdentro, mesesSinDebito: 0, mesesSet: new Set<string>() };
    d.mesesSet.add(c.mes); d.meses = d.mesesSet.size; d.total = r2(d.total + c.monto); d.dias = Math.max(d.dias, c.dias);
    if (c.mes < d.desde) d.desde = c.mes; if (c.mes > d.hasta) d.hasta = c.mes;
    if (PESO[c.estado] > PESO[d.nivel]) d.nivel = c.estado;
    if (c.sinDebito) d.mesesSinDebito++;
    if (!d.cliente && c.cliente) d.cliente = c.cliente;
    porDeudor.set(key, d);
  });
  const deudores: Deudor[] = [...porDeudor.values()].map(({ mesesSet: _m, ...d }) => d).sort((a, b) => b.total - a.total || a.baulera.localeCompare(b.baulera));
  const porNivel = (['incobrable', 'mora_grave', 'en_mora', 'en_reintento'] as Nivel[]).map((nivel) => { const l = deudores.filter((d) => d.nivel === nivel); return { nivel, clientes: l.length, cuotas: l.reduce((s, d) => s + d.meses, 0), monto: r2(l.reduce((s, d) => s + d.total, 0)) }; });

  // Diagnostico: forma de cada pago leido y, por cada cuota abierta, los pagos relacionados.
  let diagnostico: Diagnostico | undefined;
  if (diag) {
    const subDe = (p: MpPago): string => String(p.point_of_interaction?.transaction_data?.subscription_id || (p.metadata || {})['preapproval_id'] || '');
    const claseRef = (ref: string): string => (!ref ? 'vacia' : /^DEUDA\b/i.test(ref) ? 'DEUDA' : /^GAP\b/i.test(ref) ? 'GAP' : /^ONETIME\b/i.test(ref) ? 'ONETIME' : codigoDeRef(ref) ? 'baulera' : 'otra');
    const mios = [...new Map(e.pagos.filter((p) => { const col = String(p.collector_id ?? p.collector?.id ?? ''); return !col || col === e.cuenta.id; }).map((p) => [String(p.id), p])).values()];
    const formas = new Map<string, number>();
    for (const p of mios) {
      const k = [`tipo:${p.operation_type || ''}`, `poi:${p.point_of_interaction?.type || ''}`, `sub:${subDe(p) ? 'si' : 'no'}`, `ref:${claseRef(String(p.external_reference || ''))}`, `desc:${codeOf(String(p.description || '')) ? 'con codigo' : 'sin codigo'}`, `estado:${p.status || ''}`].join(' | ');
      formas.set(k, (formas.get(k) || 0) + 1);
    }
    const DIA = 86400_000;
    diagnostico = {
      formas: [...formas.entries()].map(([forma, n]) => ({ forma, n })).sort((a, b) => b.n - a.n),
      porOtraVia: cuotas.filter((c) => !!c.pagada && c.via !== 'debito').map((c) => ({ baulera: codigoDe(c) || '-', mes: c.mes, vence: c.vence, monto: c.monto, pagada: String(c.pagada), via: String(c.via) })),
      abiertas: abiertas.map((v) => {
        const code = codigoDe(v.c); const t0 = Date.parse(v.c.vence) - 5 * DIA, t1 = Date.parse(v.c.vence) + 80 * DIA;
        const rel = mios.filter((p) => {
          const t = Date.parse(String(p.date_created || p.date_approved || ''));
          if (!(t >= t0 && t <= t1)) return false;
          const s = subDe(p);
          return (!!code && (codigoDeRef(String(p.external_reference || '')) === code || codeOf(String(p.description || '')) === code)) || (!!s && v.c.subIds.includes(s)) || (!!v.c.email && minus(p.payer?.email) === v.c.email);
        }).sort((a, b) => Date.parse(String(a.date_created || '')) - Date.parse(String(b.date_created || '')));
        return {
          baulera: code || '-', mes: v.c.mes, vence: v.c.vence, monto: v.c.monto, vinculo: v.c.vinculo, subs: v.c.subIds.length,
          otrasCuotas: cuotas.filter((c) => c !== v.c && !!code && codigoDe(c) === code && Math.abs(Date.parse(c.vence) - Date.parse(v.c.vence)) <= 45 * DIA).map((c) => ({ mes: c.mes, vence: c.vence, monto: c.monto, vinculo: c.vinculo, pagada: c.pagada, via: c.via, intentos: c.intentos })),
          pagos: rel.map((p) => {
            const s = subDe(p); const ref = String(p.external_reference || '');
            return {
              fecha: String(p.date_created || ''), aprobado: p.date_approved ? String(p.date_approved) : null, estado: String(p.status || ''), detalle: String(p.status_detail || ''),
              tipo: String(p.operation_type || ''), poi: String(p.point_of_interaction?.type || ''), monto: Number(p.transaction_amount) || 0,
              ref: claseRef(ref), codigoEnRef: !!code && codigoDeRef(ref) === code, codigoEnDesc: !!code && codeOf(String(p.description || '')) === code,
              sub: !s ? 'sin' : v.c.subIds.includes(s) ? 'misma' : 'otra', mismoMail: !!v.c.email && minus(p.payer?.email) === v.c.email, esDebito: !!aIntento(p, e.cuenta.id),
            };
          }),
        };
      }),
    };
  }

  const porCliente = new Map<string, number>();
  const clientes = new Set<string>();
  for (const v of enVentana) { clientes.add(v.c.clave); if (v.estado !== 'primer_intento') porCliente.set(v.c.clave, (porCliente.get(v.c.clave) || 0) + 1); }
  const reinc = [...porCliente.values()].filter((n) => n >= 2);
  const totalAtrasos = [...porCliente.values()].reduce((s, n) => s + n, 0);

  const vinculo: Record<Vinculo, number> = { baulera: 0, suscripcion: 0, pagador: 0, ninguno: 0 };
  for (const c of cuotas) if (!c.sinDebito) vinculo[c.vinculo] += c.intentos;

  const ocupadas = e.rooms.filter((r) => r.status === 'occupied').length;
  const bloqueadas = e.rooms.filter((r) => r.status === 'blocked').length;

  return {
    hoy: e.hoy, desde, hasta,
    criterio: { diasReintento: DIAS_REINTENTO, diasIncobrable: DIAS_INCOBRABLE, diasMismaCuota: DIAS_MISMA_CUOTA, mesesMoraGrave: MESES_MORA_GRAVE, mesesIncobrable: MESES_INCOBRABLE },
    ocupacion: {
      ocupadas, habilitadas: e.rooms.length - bloqueadas, bloqueadas, total: e.rooms.length,
      pct: pct(ocupadas, e.rooms.length - bloqueadas), pctSobreTotal: pct(ocupadas, e.rooms.length),
      pagoPendiente: e.rooms.filter((r) => r.status === 'occupied' && r.pagoPendiente).length,
    },
    totales: {
      meses: cerrados.length, cuotas: tCuotas, monto: tMonto, primerIntento: tPrimer, conAtraso: tAtraso,
      porLink: enCerrados.filter((v) => v.c.via === 'link').length, porTransferencia: enCerrados.filter((v) => v.c.via === 'transferencia').length, porOtroPago: enCerrados.filter((v) => v.c.via === 'otro_pago').length,
      sinPagar: tSin, montoSinPagar: tMontoSin, incobrable: sum((m) => m.incobrable), montoIncobrable: tMontoInc,
      pctNoATermino: pct(tCuotas - tPrimer, tCuotas), pctRecuperado: pct(tAtraso, tCuotas - tPrimer), pctSinCobrar: pct(tSin, tCuotas),
      pctMontoSinCobrar: pct(tMontoSin, tMonto), pctMontoIncobrable: pct(tMontoInc, tMonto),
    },
    meses,
    demoras: {
      casos: tardias.length, mediana: mediana(tardias), promedio: tardias.length ? r1(tardias.reduce((s, n) => s + n, 0) / tardias.length) : null,
      tramos: TR.map(([tramo, a, b]) => ({ tramo, n: tardias.filter((d) => d >= a && d <= b).length })),
    },
    motivos: [...porMotivo.entries()].map(([motivo, n]) => ({ motivo, n })).sort((a, b) => b.n - a.n || a.motivo.localeCompare(b.motivo)),
    abierta: {
      cantidad: abiertas.length, total: montoDe(abiertas),
      enReintento: montoDe(abiertas.filter((v) => v.estado === 'en_reintento')), enMora: montoDe(abiertas.filter((v) => v.estado === 'en_mora')), moraGrave: montoDe(abiertas.filter((v) => v.estado === 'mora_grave')), incobrable: montoDe(abiertas.filter((v) => v.estado === 'incobrable')),
      tramos: TA.map(([tramo, a, b]) => { const x = abiertas.filter((v) => v.dias >= a && v.dias <= b); return { tramo, n: x.length, monto: montoDe(x) }; }),
      casos, debitoCortado, deudores, porNivel,
    },
    reincidencia: { clientes: clientes.size, conAtraso: porCliente.size, reincidentes: reinc.length, pctDeLosAtrasos: pct(reinc.reduce((s, n) => s + n, 0), totalAtrasos) },
    calidad: {
      pagosLeidos: new Set(e.pagos.map((p) => String(p.id))).size, debitos: unicos.length, vinculo,
      cuotasSinDebito: enVentana.filter((v) => v.c.sinDebito && v.c.motivo !== 'debito_cortado').length, cuotasDebitoCortado: enVentana.filter((v) => v.c.motivo === 'debito_cortado').length, ocupadasSinDato, altasNoConcretadas: altasNoConcretadas.filter((c) => c.mes >= desde && c.mes <= hasta).length,
      mesesConError: e.mesesConError, cuenta: e.cuenta,
    },
    ...(diagnostico ? { diagnostico } : {}),
    // Solo los meses que Mercado Pago debitó (pagados por cualquier vía, o rechazados): los meses
    // sin débito no van, esos los deduce quien lo usa.
    ...(conHistorial ? { historialPorBaulera: Object.fromEntries([...propias.entries()].map(([code, l]) => [code, [...l].sort((a, b) => ms(a.vence) - ms(b.vence)).map((c): CobroBaulera => ({ period: c.mes, date: c.vence, amount: c.monto, status: c.pagada ? 'approved' : c.rechazos > 0 ? 'rejected' : 'pending' }))])) } : {}),
  };
}

// ------------------------------------------------------------------ lectura (Mercado Pago + base)

const texto = (x: unknown): string => {
  if (!x) return '';
  const t = x as { toDate?: () => Date };
  return typeof t.toDate === 'function' ? t.toDate().toISOString() : String(x);
};
const achicar = (p: MpPago): MpPago => ({
  id: p.id, status: p.status, status_detail: p.status_detail, operation_type: p.operation_type, transaction_amount: p.transaction_amount,
  date_created: p.date_created, date_approved: p.date_approved, collector_id: p.collector_id ?? p.collector?.id,
  external_reference: p.external_reference, description: p.description,
  payer: p.payer ? { id: p.payer.id, email: p.payer.email } : null,
  metadata: p.metadata && p.metadata['preapproval_id'] ? { preapproval_id: p.metadata['preapproval_id'] } : null,
  point_of_interaction: p.point_of_interaction ? { type: p.point_of_interaction.type, transaction_data: { subscription_id: p.point_of_interaction.transaction_data?.subscription_id } } : null,
});

const TTL_RECIENTE_MS = 15 * 60_000;      // el mes en curso y el anterior cambian seguido
const TTL_VIEJO_MS = 6 * 3600_000;        // los meses cerrados casi no cambian
const cacheMes = new Map<string, { at: number; pagos: MpPago[] }>();
export function vaciarCacheMorosidad(): void { cacheMes.clear(); }

async function pagosDelMes(mes: string, mesHoy: string, forzar: boolean): Promise<MpPago[]> {
  const c = cacheMes.get(mes);
  const ttl = mes >= sigMes(mesHoy, -1) ? TTL_RECIENTE_MS : TTL_VIEJO_MS;
  if (c && !forzar && Date.now() - c.at < ttl) return c.pagos;
  const pagos = (await buscarCreados(mes) as MpPago[]).map(achicar);
  cacheMes.set(mes, { at: Date.now(), pagos });
  return pagos;
}

export const MESES_MAX = 24;
async function cargarEntrada(cantidadMeses: number, hoy: string, forzar: boolean): Promise<EntradaEstudio> {
  const mesHoy = hoy.slice(0, 7);
  const n = Math.min(MESES_MAX, Math.max(1, Math.floor(cantidadMeses) || 12));
  const meses = Array.from({ length: n }, (_, k) => sigMes(mesHoy, k - (n - 1)));
  // Un mes más hacia atrás: sirve para entender (cuotas que venían de antes), no se informa.
  // Para la deuda de hoy se lee siempre por lo menos un año, aunque el período pedido sea más corto.
  const atras = Math.max(n, MESES_LEIDOS_MIN);
  const aLeer = Array.from({ length: atras + 1 }, (_, k) => sigMes(mesHoy, k - atras));
  const cuenta = await miCuenta();
  const pagos: MpPago[] = []; const mesesConError: string[] = [];
  const TANDA = 4; // de a pocos meses a la vez, para no saturar a Mercado Pago
  for (let k = 0; k < aLeer.length; k += TANDA) {
    await Promise.all(aLeer.slice(k, k + TANDA).map(async (m) => {
      try { pagos.push(...await pagosDelMes(m, mesHoy, forzar)); }
      catch (err) { console.error(`[morosidad] no se pudo leer ${m}:`, err instanceof Error ? err.message : err); mesesConError.push(m); }
    }));
  }
  // Sin ningún mes leído no hay estudio: se avisa, nunca se muestra un cero.
  if (mesesConError.length === aLeer.length) throw new Error('Mercado Pago no responde');
  const [debtsS, transfS, resS, roomsS, tablas] = await Promise.all([
    db.collection('debts').get(), db.collection('payments').where('type', '==', 'transfer').get(),
    db.collection('reservations').get(), db.collection('storageRooms').get(), loadTablas(),
  ]);
  const deudas: DeudaEst[] = debtsS.docs.map((d) => { const x = d.data(); return { id: d.id, tipo: String(x['tipo'] || ''), status: String(x['status'] || ''), bauleraCodigo: String(x['bauleraCodigo'] || ''), reservationId: String(x['reservationId'] || ''), email: String(x['email'] || ''), periodo: String(x['periodo'] || ''), periodos: Array.isArray(x['periodos']) ? x['periodos'].map(String) : [], paidAt: texto(x['paidAt']) || null, monto: Number(x['monto']) || 0 }; });
  const transferencias: TransferEst[] = transfS.docs.map((d) => d.data()).filter((x) => x['status'] === 'approved').map((x) => ({ bauleraCodigo: String(x['bauleraCodigo'] || ''), periods: Array.isArray(x['periods']) ? x['periods'].map(String) : [String(x['period'] || '')], paidOn: String(x['paidOn'] || '') })).filter((t) => /^\d{4}-\d{2}-\d{2}$/.test(t.paidOn));
  const reservas: ReservaEst[] = resS.docs.map((d) => { const x = d.data(); return { id: d.id, status: String(x['status'] || ''), mpPreapprovalId: String(x['mpPreapprovalId'] || ''), bauleraCodigo: String(x['bauleraCodigo'] || ''), customerName: String(x['customerName'] || ''), customerEmail: String(x['customerEmail'] || ''), paymentMode: String(x['paymentMode'] || '') }; });
  const rooms: RoomEst[] = roomsS.docs.map((d) => { const x = d.data(); return { id: d.id, space: String(x['space'] || x['name'] || d.id), status: String(x['status'] || ''), price: x['price'] as number | string, priceOverride: (x['priceOverride'] ?? null) as number | string | null, tenantEmail: String(x['tenantEmail'] || ''), currentTenant: String(x['currentTenant'] || ''), reservationId: String(x['reservationId'] || ''), assignedAt: texto(x['assignedAt']), pagoPendiente: x['pagoPendiente'] === true, pagoPendienteDesde: texto(x['pagoPendienteDesde']) || null, areaM2: x['areaM2'] as number | string, lockPrice: x['lockPrice'] === true }; });
  return { hoy, meses, mesesConError: [...mesesConError].sort(), pagos, cuenta, deudas, transferencias, reservas, rooms, tablas };
}
export async function leerEstudio(cantidadMeses: number, hoy: string, forzar = false, diag = false): Promise<Estudio & { at: string }> {
  const estudio = armarEstudio(await cargarEntrada(cantidadMeses, hoy, forzar), diag);
  return { ...estudio, at: new Date().toISOString() };
}
// Los cobros reales de cada baulera ocupada, por código canónico. `mesesConError` no vacío = la
// lectura quedó incompleta: quien lo use no debe calcular deuda con eso.
export async function historialDeDebitos(hoy: string): Promise<{ porBaulera: Map<string, CobroBaulera[]>; mesesConError: string[] }> {
  const e = await cargarEntrada(MESES_LEIDOS_MIN, hoy, false);
  const est = armarEstudio(e, false, true);
  return { porBaulera: new Map(Object.entries(est.historialPorBaulera || {})), mesesConError: e.mesesConError };
}

// ------------------------------------------------------------------ alertas de Inventario
// 18/12/2026 (pedido Augusto: «decís que 14 bauleras nos deben pero solo veo 5 en violeta»). En
// Inventario el violeta es «link de deuda enviado», y el aviso de débito rechazado se apagaba cuando
// Mercado Pago pausaba la suscripción: los que más debían quedaban sin ninguna alerta. Ahora el
// radar del plano suma a TODO el que debe según este estudio y sigue adentro.
export interface DeudorInventario {
  baulera: string; cliente: string; meses: number; desde: string; hasta: string; total: number; dias: number;
  nivel: Nivel; primerMonto: number; motivo: string;
}
// PURO: los que deben y siguen ocupando la baulera (el que se fue no es de esa baulera hoy).
export function deudoresDe(est: Estudio): DeudorInventario[] {
  return est.abierta.deudores.filter((d) => d.sigueAdentro !== false).map((d) => {
    const suyos = est.abierta.casos.filter((c) => c.baulera === d.baulera && c.sigueAdentro !== false).sort((a, b) => a.mes.localeCompare(b.mes));
    return { baulera: d.baulera, cliente: d.cliente, meses: d.meses, desde: d.desde, hasta: d.hasta, total: d.total, dias: d.dias, nivel: d.nivel, primerMonto: suyos[0]?.monto ?? 0, motivo: suyos[0]?.motivo ?? '' };
  });
}
// `completo: false` = algún mes no se pudo leer de Mercado Pago: quien lo use no debe marcar con eso.
export async function deudoresParaInventario(hoy: string): Promise<{ deudores: DeudorInventario[]; completo: boolean }> {
  const e = await cargarEntrada(MESES_LEIDOS_MIN, hoy, false);
  return { deudores: deudoresDe(armarEstudio(e)), completo: e.mesesConError.length === 0 };
}
// PURO: suma los deudores al radar de cobros rechazados. No modifica lo que recibe.
//  - Si la baulera ya tiene un rechazo vivo (Mercado Pago todavía reintenta), queda como está y se le
//    agrega cuánto debe en total.
//  - Si no, entra con `origen: 'morosidad'`: el plano la pinta como deuda firme.
//  - `pagado(baulera, mes)`: el primer mes adeudado se pagó después de la última lectura → no entra.
export function sumarDeudoresAlRadar(
  rechazados: Array<Record<string, unknown>>, deudores: DeudorInventario[],
  o: { pagado: (baulera: string, mes: string) => boolean; linkEnviado: (baulera: string) => boolean },
): Array<Record<string, unknown>> {
  const out = rechazados.map((r) => ({ ...r }));
  const porBaulera = new Map(out.map((r) => [canon(String(r['baulera'] || '')), r]));
  for (const d of deudores) {
    const extra = { mesesAdeudados: d.meses, totalAdeudado: d.total, debeDesde: d.desde, nivel: d.nivel };
    const vivo = porBaulera.get(canon(d.baulera));
    if (vivo) { Object.assign(vivo, extra); continue; }
    if (o.pagado(d.baulera, d.desde)) continue;
    out.push({
      baulera: d.baulera, m2: 0, cliente: d.cliente, email: '', subId: '', monto: d.primerMonto,
      fechaRechazo: `${d.desde}-01`, periodo: d.desde, diasTranscurridos: d.dias, diasRestantes: 0, vencido: true,
      mpEstado: 'deuda', mpDetalle: d.motivo, reintentos: null, deudaLinkEnviado: o.linkEnviado(d.baulera),
      origen: 'morosidad', ...extra,
    });
  }
  return out.sort((a, b) => String(a['baulera']).localeCompare(String(b['baulera'])));
}
