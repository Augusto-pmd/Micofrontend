// COBROS DEL MES LEÍDOS DIRECTO DE MERCADO PAGO (caja del mes, 02/12/2026). SOLO LECTURA.
// Por qué no se usa la colección `payments`: solo guarda lo que llegó por webhook y casó con una
// reserva; en septiembre cubría cerca de un tercio de lo facturado.
//  - Cobros: por date_approved (hora argentina), importe ENTERO, cada pago una sola vez (por id).
//  - Devoluciones y contracargos: restan en el mes en que ocurren, no en el del cobro.
//  - Solo cuentan operaciones de cobro (COBRO_TYPES) hechas a ESTA cuenta. El resto (transferencias
//    que entran a la cuenta, cargas de saldo, pagos hechos por la cuenta) se informa aparte y NO suma:
//    una transferencia cuenta solo si se carga como transferencia.
//  - Si MP no responde se tira error: nunca se devuelve un cero.
const MP_API_BASE = 'https://api.mercadopago.com';
const COBRO_TYPES = new Set(['regular_payment', 'recurring_payment', 'subscription_payment', 'pos_payment']);
const COBRADOS = new Set(['approved', 'refunded', 'charged_back', 'in_mediation']);
const PAGE = 100;
const MAX_PAGES = 60;

export interface MpRefund { id?: string | number; amount?: number; date_created?: string; status?: string }
export interface MpPay {
  id: string | number;
  status?: string;
  operation_type?: string;
  transaction_amount?: number;
  transaction_amount_refunded?: number;
  date_approved?: string | null;
  date_last_updated?: string | null;
  collector_id?: string | number;
  collector?: { id?: string | number };
  refunds?: MpRefund[];
  fee_details?: Array<{ amount?: number; fee_payer?: string }>;
}
export interface MpCuenta { id: string; nombre: string }
export interface MpMonth {
  cobros: number; cantidad: number;
  devoluciones: number;
  comisiones: number;
  otros: { cantidad: number; total: number };
  cuenta: MpCuenta;
  at: string;
}

// Mes argentino ('YYYY-MM') de una fecha ISO con zona.
export function mesAR(iso: string | null | undefined): string {
  const t = Date.parse(String(iso || ''));
  return Number.isFinite(t) ? new Date(t - 3 * 3600_000).toISOString().slice(0, 7) : '';
}
export function rangoMes(month: string): { begin: string; end: string } {
  const [y, m] = month.split('-').map(Number);
  const ultimo = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { begin: `${month}-01T00:00:00.000-03:00`, end: `${month}-${String(ultimo).padStart(2, '0')}T23:59:59.999-03:00` };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// PURO: suma el mes a partir de los pagos traídos (aprobados en el mes + actualizados en el mes).
export function sumarMes(month: string, pays: MpPay[], cuenta: MpCuenta): Omit<MpMonth, 'at'> {
  const byId = new Map<string, MpPay>();
  for (const p of pays) byId.set(String(p.id), p);
  let cobros = 0, cantidad = 0, devoluciones = 0, comisiones = 0;
  const otros = { cantidad: 0, total: 0 };
  for (const p of byId.values()) {
    if (!COBRADOS.has(String(p.status))) continue;
    const collector = String(p.collector_id ?? p.collector?.id ?? '');
    const esCobro = COBRO_TYPES.has(String(p.operation_type)) && (!collector || collector === cuenta.id);
    const enMes = mesAR(p.date_approved) === month;
    const monto = Number(p.transaction_amount) || 0;
    if (!esCobro) {
      if (enMes) { otros.cantidad++; otros.total += monto; }
      continue;
    }
    if (enMes) {
      cobros += monto; cantidad++;
      for (const f of p.fee_details || []) if (f.fee_payer === 'collector') comisiones += Number(f.amount) || 0;
    }
    const devuelto = Number(p.transaction_amount_refunded) || 0;
    const conFecha = (p.refunds || []).filter((r) => Number(r.amount) > 0 && r.date_created && (!r.status || r.status === 'approved'));
    if (conFecha.length) {
      for (const r of conFecha) if (mesAR(r.date_created) === month) devoluciones += Number(r.amount) || 0;
    } else if (devuelto > 0 || p.status === 'charged_back') {
      // Sin detalle de la devolución (o contracargo): vale la fecha del último cambio del pago.
      if (mesAR(p.date_last_updated || p.date_approved) === month) devoluciones += devuelto > 0 ? devuelto : monto;
    }
  }
  return { cobros: round2(cobros), cantidad, devoluciones: round2(devoluciones), comisiones: round2(comisiones), otros: { cantidad: otros.cantidad, total: round2(otros.total) }, cuenta };
}

async function get(path: string): Promise<unknown> {
  const token = process.env.MP_ACCESS_TOKEN;
  if (!token) throw new Error('Mercado Pago no está configurado');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const res = await fetch(`${MP_API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`Mercado Pago respondió ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

async function buscar(range: 'date_approved' | 'date_last_updated', month: string, extra = ''): Promise<MpPay[]> {
  const { begin, end } = rangoMes(month);
  const out: MpPay[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = `range=${range}&begin_date=${encodeURIComponent(begin)}&end_date=${encodeURIComponent(end)}&sort=date_created&criteria=asc&limit=${PAGE}&offset=${page * PAGE}${extra}`;
    const d = await get(`/v1/payments/search?${q}`) as { results?: MpPay[]; paging?: { total?: number } };
    const r = d.results || [];
    out.push(...r);
    if (r.length < PAGE || out.length >= (d.paging?.total ?? 0)) return out;
  }
  // Si hay más de lo que se puede paginar, es mejor avisar que mostrar un total incompleto.
  throw new Error('Hay demasiados cobros para leer el mes completo');
}

// TODOS los pagos CREADOS en el mes, de cualquier estado (aprobados y rechazados). Lo usa el estudio
// de morosidad. Avanza por lo que Mercado Pago realmente devuelve y corta por el total informado:
// no depende de que respete el tamaño de página pedido.
export async function buscarCreados(month: string): Promise<MpPay[]> {
  const { begin, end } = rangoMes(month);
  const out: MpPay[] = [];
  for (let page = 0; page < MAX_PAGES * 2; page++) {
    const q = `range=date_created&begin_date=${encodeURIComponent(begin)}&end_date=${encodeURIComponent(end)}&sort=date_created&criteria=asc&limit=${PAGE}&offset=${out.length}`;
    const d = await get(`/v1/payments/search?${q}`) as { results?: MpPay[]; paging?: { total?: number } };
    const r = d.results || [];
    out.push(...r);
    if (!r.length || out.length >= (d.paging?.total ?? 0)) return out;
  }
  throw new Error("Hay demasiados pagos para leer el mes completo");
}

let cuentaCache: MpCuenta | null = null;
export async function miCuenta(): Promise<MpCuenta> {
  if (cuentaCache) return cuentaCache;
  const d = await get('/users/me') as { id?: string | number; nickname?: string; company?: { corporate_name?: string; brand_name?: string } };
  if (!d.id) throw new Error('Mercado Pago no informó la cuenta');
  cuentaCache = { id: String(d.id), nombre: String(d.company?.corporate_name || d.company?.brand_name || d.nickname || '') };
  return cuentaCache;
}

const TTL_MS = 10 * 60_000;
const cache = new Map<string, MpMonth>();

// Devuelve el mes. Si MP falla y hay un dato anterior, devuelve ESE con su hora y `viejo: true`.
export async function fetchMonth(month: string, force = false): Promise<MpMonth & { viejo: boolean }> {
  const c = cache.get(month);
  if (c && !force && Date.now() - Date.parse(c.at) < TTL_MS) return { ...c, viejo: false };
  try {
    const [cuenta, aprobados, tocadosR, tocadosC, tocadosP] = await Promise.all([
      miCuenta(),
      buscar('date_approved', month),
      buscar('date_last_updated', month, '&status=refunded'),
      buscar('date_last_updated', month, '&status=charged_back'),
      buscar('date_last_updated', month, '&status=approved'),
    ]);
    const parciales = tocadosP.filter((p) => Number(p.transaction_amount_refunded) > 0);
    const r: MpMonth = { ...sumarMes(month, [...aprobados, ...tocadosR, ...tocadosC, ...parciales], cuenta), at: new Date().toISOString() };
    cache.set(month, r);
    return { ...r, viejo: false };
  } catch (e) {
    if (c) return { ...c, viejo: true };
    throw e;
  }
}
