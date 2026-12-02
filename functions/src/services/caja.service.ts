import * as crypto from 'crypto';
import { db } from '../config/firebase';
import { esFecha, esMes, hoyAR } from './transfer.service';

// CAJA DEL MES (02/12/2026). Regla del fee: 20 % × (ingresos sin IVA − gastos operativos), nunca
// negativo y sin arrastrar pérdidas. Todo entra ENTERO en su mes: no se prorratea.
export const FEE = 0.2;
export const IVA = 0.21;

export type ExpenseType = 'operativo' | 'obra' | 'no_computa';
export const EXPENSE_TYPES: ExpenseType[] = ['operativo', 'obra', 'no_computa'];
export interface Expense {
  id: string;
  month: string;       // 'YYYY-MM' — mes al que corresponde el gasto (sueldo de julio = julio)
  date: string;        // 'YYYY-MM-DD'
  provider: string;
  amountNet: number;   // sin IVA
  type: ExpenseType;
  fixed: boolean;      // se repite todos los meses → se estima mientras no se carga el real
  note: string | null;
  createdBy: string;
  createdAt: string;
  voidedAt?: string | null;
  voidedBy?: string | null;
}
export interface MonthClose { month: string; invoicedNet: number; by: string; at: string }
export interface FixedEstimate { provider: string; amountNet: number; fromMonth: string }

export class CajaError extends Error {
  constructor(public code: 'invalido' | 'no_existe', message: string) { super(message); }
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const key = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

export function mesAnterior(month: string, n = 1): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 7);
}

// Gastos fijos que todavía no se cargaron en `month`: se estiman con el ÚLTIMO mes en que se
// cargaron (hasta 6 meses atrás). Si la última carga dejó de ser fija, no se estima más.
export function missingFixed(expenses: Expense[], month: string): FixedEstimate[] {
  const vivos = expenses.filter((e) => !e.voidedAt && e.type === 'operativo');
  const yaCargados = new Set(vivos.filter((e) => e.month === month).map((e) => key(e.provider)));
  const desde = mesAnterior(month, 6);
  const ultimo = new Map<string, { month: string; provider: string; total: number; fixed: boolean }>();
  for (const e of vivos) {
    if (e.month >= month || e.month < desde) continue;
    const k = key(e.provider);
    const u = ultimo.get(k);
    if (!u || e.month > u.month) ultimo.set(k, { month: e.month, provider: e.provider, total: e.amountNet, fixed: e.fixed });
    else if (e.month === u.month) { u.total += e.amountNet; u.fixed = u.fixed || e.fixed; }
  }
  return [...ultimo.entries()]
    .filter(([k, u]) => u.fixed && !yaCargados.has(k))
    .map(([, u]) => ({ provider: u.provider, amountNet: r2(u.total), fromMonth: u.month }))
    .sort((a, b) => b.amountNet - a.amountNet);
}

export interface CajaInput {
  month: string;
  mp: { cobros: number; devoluciones: number };
  transfers: number;
  expenses: Expense[];       // de este mes y de los 6 anteriores
  close: MonthClose | null;
}
export interface Caja {
  month: string;
  estado: 'estimado' | 'confirmado';
  mercadoPago: number; transferencias: number; devoluciones: number;
  cobradoTotal: number;      // con IVA
  cobradoSinIva: number;
  facturadoNeto: number | null;
  diferencia: number | null; // facturado − cobrado, sin IVA
  ingresosBase: number;      // lo que usa el fee
  gastosOperativos: number; gastosEstimados: number; gastosObra: number; gastosNoComputa: number;
  faltantes: FixedEstimate[];
  resultado: number;
  fee: number; feeIva: number; feeTotal: number;
}

export function armarCaja(i: CajaInput): Caja {
  const delMes = i.expenses.filter((e) => e.month === i.month && !e.voidedAt);
  const suma = (t: ExpenseType) => r2(delMes.filter((e) => e.type === t).reduce((s, e) => s + e.amountNet, 0));
  const faltantes = missingFixed(i.expenses, i.month);
  const gastosEstimados = r2(faltantes.reduce((s, f) => s + f.amountNet, 0));
  const gastosOperativos = suma('operativo');
  const cobradoTotal = r2(i.mp.cobros + i.transfers - i.mp.devoluciones);
  const cobradoSinIva = r2(cobradoTotal / (1 + IVA));
  const facturadoNeto = i.close ? r2(i.close.invoicedNet) : null;
  const ingresosBase = facturadoNeto ?? cobradoSinIva;
  const resultado = r2(ingresosBase - gastosOperativos - gastosEstimados);
  const fee = r2(Math.max(0, resultado * FEE));
  const feeIva = r2(fee * IVA);
  return {
    month: i.month,
    // Confirmado = el mes terminó, está el facturado real Y no queda ningún gasto estimado.
    estado: i.month < hoyAR().slice(0, 7) && facturadoNeto !== null && faltantes.length === 0 ? 'confirmado' : 'estimado',
    mercadoPago: r2(i.mp.cobros), transferencias: r2(i.transfers), devoluciones: r2(i.mp.devoluciones),
    cobradoTotal, cobradoSinIva, facturadoNeto,
    diferencia: facturadoNeto === null ? null : r2(facturadoNeto - cobradoSinIva),
    ingresosBase, gastosOperativos, gastosEstimados, gastosObra: suma('obra'), gastosNoComputa: suma('no_computa'),
    faltantes, resultado, fee, feeIva, feeTotal: r2(fee + feeIva),
  };
}

// ── Firestore ────────────────────────────────────────────────────────────────
const expensesCol = () => db.collection('expenses');
const closeCol = () => db.collection('monthlyClose');

export async function addExpense(b: Record<string, unknown>, actor: string): Promise<Expense> {
  const date = String(b['date'] || '');
  const month = String(b['month'] || date.slice(0, 7));
  const provider = String(b['provider'] || '').trim().slice(0, 120);
  const amountNet = Number(b['amountNet']);
  const type = String(b['type'] || '') as ExpenseType;
  if (!esFecha(date)) throw new CajaError('invalido', 'La fecha del gasto no es válida');
  if (date > hoyAR()) throw new CajaError('invalido', 'La fecha del gasto no puede ser futura');
  if (!esMes(month)) throw new CajaError('invalido', 'El mes del gasto no es válido');
  if (!provider) throw new CajaError('invalido', 'Poné el proveedor o concepto');
  // Se permite negativo: una nota de crédito resta.
  if (!Number.isFinite(amountNet) || amountNet === 0) throw new CajaError('invalido', 'Poné el importe sin IVA');
  if (!EXPENSE_TYPES.includes(type)) throw new CajaError('invalido', 'Elegí el tipo de gasto');
  const id = `gasto-${crypto.randomBytes(8).toString('hex')}`;
  const e: Expense = {
    id, month, date, provider, amountNet: r2(amountNet), type,
    fixed: type === 'operativo' && b['fixed'] === true,
    note: b['note'] ? String(b['note']).trim().slice(0, 300) : null,
    createdBy: actor, createdAt: new Date().toISOString(), voidedAt: null, voidedBy: null,
  };
  await expensesCol().doc(id).create(e as unknown as FirebaseFirestore.DocumentData);
  return e;
}

export async function voidExpense(id: string, actor: string): Promise<Expense> {
  const ref = expensesCol().doc(id);
  return db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) throw new CajaError('no_existe', 'Gasto no encontrado');
    const e = s.data() as Expense;
    if (e.voidedAt) return e;
    const patch = { voidedAt: new Date().toISOString(), voidedBy: actor };
    tx.update(ref, patch);
    return { ...e, ...patch };
  });
}

export async function expensesUpTo(month: string): Promise<Expense[]> {
  const snap = await expensesCol().where('month', '>=', mesAnterior(month, 6)).where('month', '<=', month).get();
  return snap.docs.map((d) => d.data() as Expense);
}

export async function getClose(month: string): Promise<MonthClose | null> {
  const s = await closeCol().doc(month).get();
  const d = s.exists ? (s.data() as MonthClose & { removed?: boolean }) : null;
  return d && !d.removed ? d : null;
}

// invoicedNet null = sacar el facturado real (vuelve a estimado).
export async function setClose(month: string, invoicedNet: number | null, actor: string): Promise<void> {
  if (!esMes(month)) throw new CajaError('invalido', 'Mes inválido');
  if (invoicedNet !== null && !(Number.isFinite(invoicedNet) && invoicedNet >= 0)) throw new CajaError('invalido', 'Poné el facturado sin IVA');
  await closeCol().doc(month).set({ month, invoicedNet: invoicedNet ?? 0, removed: invoicedNet === null, by: actor, at: new Date().toISOString() });
}

// LO QUE FALTA DEBITAR EN EL MES EN CURSO (02/12/2026, pedido Augusto). La caja muestra lo cobrado
// hasta hoy; como no todas las suscripciones debitan el 1°, al principio del mes el total parece
// bajo. Esto informa, aparte y sin tocar ningún cálculo del fee:
//  - cuántas suscripciones autorizadas hay y cuánto suman por mes (lo esperado), y
//  - cuántas tienen su próximo débito todavía dentro de este mes (lo que falta debitar).
// Fuente: la fecha de próximo débito que informa Mercado Pago por suscripción. Si Mercado Pago no la
// informa, `faltan` va en null: no se estima.
export interface PendienteMp { suscripciones: number; mensual: number; faltan: { cantidad: number; total: number; proximo: string | null } | null }
export function pendienteDelMes(month: string, subs: Array<{ status: string; amount: number; nextPaymentDate?: string }>): PendienteMp {
  const diaAR = (iso?: string): string => { const t = Date.parse(String(iso || '')); return Number.isFinite(t) ? new Date(t - 3 * 3600_000).toISOString().slice(0, 10) : ''; };
  const suma = (l: Array<{ amount: number }>) => Math.round(l.reduce((t, x) => t + (Number(x.amount) || 0), 0) * 100) / 100;
  const act = subs.filter((x) => x.status === 'authorized');
  const conFecha = act.filter((x) => diaAR(x.nextPaymentDate));
  if (!act.length || conFecha.length < act.length * 0.9) return { suscripciones: act.length, mensual: suma(act), faltan: null };
  const pend = conFecha.filter((x) => diaAR(x.nextPaymentDate).startsWith(month));
  const dias = pend.map((x) => diaAR(x.nextPaymentDate)).sort();
  return { suscripciones: act.length, mensual: suma(act), faltan: { cantidad: pend.length, total: suma(pend), proximo: dias[0] || null } };
}
