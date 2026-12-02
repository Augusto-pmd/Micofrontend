import * as crypto from 'crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { canon } from '../utils/bauleraCode';

// TRANSFERENCIAS (02/12/2026, pedido Augusto): clientes que pagan por transferencia directa.
//  - Cada transferencia es UN documento de `payments` (type 'transfer') con el importe ENTERO en su
//    fecha: la caja del mes no prorratea.
//  - `periods` dice qué meses cubre. Cada mes se reserva con un candado en `transferMonths`, dentro
//    de la misma transacción: dos operadores a la vez no pueden cargar dos veces el mismo mes.
//  - El candado es por OCUPACIÓN (reserva, o la baulera si es legacy): si la baulera se libera y se
//    vuelve a alquilar, el inquilino nuevo puede pagar el mismo mes.
//  - Nada se borra: un error se ANULA y queda quién y cuándo.
export interface Transfer {
  id: string;
  type: 'transfer';
  status: 'approved' | 'cancelled';
  roomId: string;
  bauleraCodigo: string;
  customerName: string;
  reservationId: string;
  userUid: string;
  occupancy: string;
  amount: number;
  currency: 'ARS';
  paidOn: string;      // 'YYYY-MM-DD' — día en que entró la plata
  period: string;      // primer mes que cubre (compatibilidad con `payments`)
  periods: string[];   // todos los meses que cubre
  receipt: string | null;
  createdBy: string;
  voidedAt?: string | null;
  voidedBy?: string | null;
  voidReason?: string | null;
}

export type TransferErrorCode = 'invalido' | 'mes_duplicado' | 'no_existe' | 'no_ocupada';
export class TransferError extends Error {
  constructor(public code: TransferErrorCode, message: string) { super(message); }
}

export interface TransferInput {
  roomId: string;
  amount: number;
  paidOn: string;
  periods: string[];
  receipt?: string | null;
  actor: string;
  markRoom: boolean;         // marcar la baulera como "paga por transferencia"
  reservationId?: string;    // venta nueva: la baulera todavía está en hold, no ocupada
  customerName?: string;
  userUid?: string;
}

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const payments = () => db.collection('payments');
const locks = () => db.collection('transferMonths');
const lockId = (occ: string, period: string) => `${occ}_${period}`;

// Hoy en Argentina (UTC-3 fijo, sin horario de verano).
export const hoyAR = (now: Date = new Date()): string => new Date(now.getTime() - 3 * 3600_000).toISOString().slice(0, 10);

export function esFecha(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export const esMes = (s: unknown): s is string => typeof s === 'string' && PERIOD.test(s);

// 'YYYY-MM' + n meses consecutivos.
export function mesesDesde(primero: string, cantidad: number): string[] {
  const [y, m] = primero.split('-').map(Number);
  return Array.from({ length: cantidad }, (_, i) => new Date(Date.UTC(y, m - 1 + i, 1)).toISOString().slice(0, 7));
}

export function validarTransferencia(i: Pick<TransferInput, 'amount' | 'paidOn' | 'periods'>): void {
  if (!(Number.isFinite(i.amount) && i.amount > 0)) throw new TransferError('invalido', 'El importe tiene que ser mayor a cero');
  if (!esFecha(i.paidOn)) throw new TransferError('invalido', 'La fecha de la transferencia no es válida');
  if (i.paidOn > hoyAR()) throw new TransferError('invalido', 'La fecha de la transferencia no puede ser futura');
  if (!Array.isArray(i.periods) || !i.periods.length || i.periods.length > 24 || i.periods.some((p) => !esMes(p))) {
    throw new TransferError('invalido', 'Elegí qué meses cubre (entre 1 y 24)');
  }
  if (new Set(i.periods).size !== i.periods.length) throw new TransferError('invalido', 'Hay un mes repetido');
}

export async function registerTransfer(i: TransferInput): Promise<Transfer> {
  validarTransferencia(i);
  if (!i.roomId) throw new TransferError('invalido', 'Falta la baulera');
  const periods = [...i.periods].sort();
  const id = `transf-${crypto.randomBytes(8).toString('hex')}`;
  const roomRef = db.collection('storageRooms').doc(i.roomId);
  return db.runTransaction(async (tx) => {
    const roomSnap = await tx.get(roomRef);
    if (!roomSnap.exists) throw new TransferError('no_existe', 'Baulera no encontrada');
    const room = roomSnap.data() as Record<string, unknown>;
    if (!i.reservationId && room['status'] !== 'occupied') throw new TransferError('no_ocupada', 'La baulera no está ocupada');
    const reservationId = String(i.reservationId || room['reservationId'] || '');
    const occupancy = reservationId || i.roomId;
    const refs = periods.map((p) => locks().doc(lockId(occupancy, p)));
    const taken = (await tx.getAll(...refs)).filter((s) => s.exists);
    if (taken.length) {
      const meses = taken.map((s) => String((s.data() as Record<string, unknown>)['period'])).join(', ');
      throw new TransferError('mes_duplicado', `Ya hay una transferencia cargada para: ${meses}. Si está mal, anulala primero.`);
    }
    const t: Transfer = {
      id, type: 'transfer', status: 'approved',
      roomId: i.roomId,
      bauleraCodigo: String(room['space'] || room['name'] || ''),
      customerName: String(i.customerName || room['currentTenant'] || ''),
      reservationId, userUid: String(i.userUid || ''), occupancy,
      amount: Math.round(i.amount * 100) / 100, currency: 'ARS',
      paidOn: i.paidOn, period: periods[0], periods,
      receipt: i.receipt ? String(i.receipt).trim().slice(0, 80) : null,
      createdBy: i.actor,
    };
    refs.forEach((r, k) => tx.set(r, { occupancy, period: periods[k], transferId: id, roomId: i.roomId }));
    tx.set(payments().doc(id), { ...t, receivedAt: Timestamp.now() });
    // Si estaba con pago pendiente y la transferencia cubre el mes en curso, queda al día.
    const alDia = !!room['pagoPendiente'] && periods.includes(hoyAR().slice(0, 7));
    if (i.markRoom || alDia) tx.update(roomRef, { ...(i.markRoom ? { paymentMethod: 'transferencia' } : {}), ...(alDia ? { pagoPendiente: null, pagoPendienteDesde: null, pagoPendienteMotivo: null } : {}), updatedAt: new Date().toISOString() });
    return t;
  });
}

export async function voidTransfer(id: string, actor: string, reason: string): Promise<Transfer> {
  const ref = payments().doc(id);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const t = snap.data() as Transfer | undefined;
    if (!snap.exists || !t || t.type !== 'transfer') throw new TransferError('no_existe', 'Transferencia no encontrada');
    if (t.status === 'cancelled') return t;
    const refs = t.periods.map((p) => locks().doc(lockId(t.occupancy, p)));
    const ls = await tx.getAll(...refs);
    // Solo se suelta el candado que es de ESTA transferencia.
    ls.forEach((s) => { if (s.exists && (s.data() as Record<string, unknown>)['transferId'] === id) tx.delete(s.ref); });
    const patch = { status: 'cancelled' as const, voidedAt: new Date().toISOString(), voidedBy: actor, voidReason: reason };
    tx.update(ref, patch);
    return { ...t, ...patch };
  });
}

async function all(): Promise<Transfer[]> {
  const snap = await payments().where('type', '==', 'transfer').get();
  return snap.docs.map((d) => d.data() as Transfer);
}

// Las de la baulera y las de su ocupante actual (si lo reasignaron desde otra baulera).
export async function listRoomTransfers(roomId: string): Promise<Transfer[]> {
  const room = await db.collection('storageRooms').doc(roomId).get();
  const resId = String((room.data() as Record<string, unknown> | undefined)?.['reservationId'] || '');
  const [porRoom, porRes] = await Promise.all([
    payments().where('roomId', '==', roomId).get(),
    resId ? payments().where('reservationId', '==', resId).get() : null,
  ]);
  const m = new Map<string, Transfer>();
  [...porRoom.docs, ...(porRes?.docs || [])].forEach((d) => { const t = d.data() as Transfer; if (t.type === 'transfer') m.set(t.id, t); });
  return [...m.values()].sort((x, y) => y.paidOn.localeCompare(x.paidOn));
}

// Transferencias que ENTRARON en el mes (por fecha de la plata, no por el mes que cubren).
export async function transfersOfMonth(month: string): Promise<Transfer[]> {
  return (await all()).filter((t) => t.status === 'approved' && t.paidOn.slice(0, 7) === month);
}

// Meses ya pagados por transferencia, por código de baulera. Solo cuenta la ocupación ACTUAL: lo
// que pagó el inquilino anterior no apaga la deuda del nuevo, y si a un cliente lo reasignan de
// baulera sus meses pagados lo siguen.
export async function transferPeriodsByBaulera(): Promise<Map<string, Set<string>>> {
  const [ts, rooms] = await Promise.all([all(), db.collection('storageRooms').where('status', '==', 'occupied').get()]);
  const codigoDe = new Map<string, string>();
  rooms.forEach((d) => {
    const r = d.data() as Record<string, unknown>;
    codigoDe.set(String(r['reservationId'] || d.id), canon(String(r['space'] || r['name'] || d.id)));
  });
  const m = new Map<string, Set<string>>();
  for (const t of ts) {
    const k = codigoDe.get(t.occupancy);
    if (t.status !== 'approved' || !k) continue;
    const set = m.get(k) || new Set<string>();
    t.periods.forEach((p) => set.add(p));
    m.set(k, set);
  }
  return m;
}

export interface MissingRoom { roomId: string; baulera: string; cliente: string; ultimoMes: string | null }
// Bauleras que pagan por transferencia y no tienen cargado `month`.
export async function roomsMissingTransfer(month: string): Promise<MissingRoom[]> {
  const [rooms, pagos] = await Promise.all([
    db.collection('storageRooms').where('paymentMethod', '==', 'transferencia').get(),
    transferPeriodsByBaulera(),
  ]);
  const out: MissingRoom[] = [];
  rooms.forEach((d) => {
    const r = d.data() as Record<string, unknown>;
    if (r['status'] !== 'occupied') return;
    const baulera = String(r['space'] || r['name'] || d.id);
    const meses = pagos.get(canon(baulera)) || new Set<string>();
    if (meses.has(month)) return;
    out.push({ roomId: d.id, baulera, cliente: String(r['currentTenant'] || ''), ultimoMes: [...meses].sort().pop() || null });
  });
  return out.sort((a, b) => a.baulera.localeCompare(b.baulera));
}
