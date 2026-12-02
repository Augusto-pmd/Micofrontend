import { db } from '../config/firebase';
import { logAudit } from './audit.service';
import { hoyAR } from './transfer.service';

// BAJA CON FECHA (02/12/2026, pedido Augusto — caso A3-039). Antes, toda baja liberaba la baulera
// en el acto y el equipo la bloqueaba a mano para que no se vendiera con las cosas del cliente
// adentro. Ahora: al darse de baja un cliente ACTIVO, el cobro se corta igual que siempre, pero la
// baulera queda OCUPADA hasta el fin del período. Vencida esa fecha NO se libera sola (cambio del
// mismo día, caso A0-011: el sistema no puede saber si el cliente retiró sus cosas): pasa a
// OCUPADA · PAGO PENDIENTE, y una persona decide entre mandarle un link de suscripción o liberarla.
//  - Débito mensual: hasta el último día del mes de la baja.
//  - Pago por adelantado (pago único / transferencia): hasta el último día que pagó.
//  - "Liberar baulera" (Inventario) sigue liberando en el acto: es para cuando el cliente ya se fue.
//  - Una venta que nunca se pagó (link pendiente) no es un cliente: se libera en el acto, como antes.

const ultimoDiaDelMes = (dia: string): string => {
  const [y, m] = dia.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

// Último día (inclusive) que el cliente conserva la baulera.
export function finDePeriodo(r: { paymentMode?: string; startDate?: string; duration?: number; paidMonths?: number; endDate?: string }, hoy: string): string {
  const finMes = ultimoDiaDelMes(hoy);
  if (r.paymentMode !== 'onetime' && r.paymentMode !== 'transfer') return finMes;
  let finPago = '';
  const m = String(r.startDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  const meses = Number(r.paidMonths) || Number(r.duration) || 0;
  if (m && meses > 0) {
    // start + N meses es el primer día NO pago: el último pago es el día anterior.
    finPago = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + meses, Number(m[3]) - 1)).toISOString().slice(0, 10);
  } else if (/^\d{4}-\d{2}-\d{2}/.test(String(r.endDate || ''))) {
    finPago = String(r.endDate).slice(0, 10);
  }
  return finPago > finMes ? finPago : finMes;
}

// DESANEXAR EL INQUILINO DE UNA BAULERA — deja la baulera SIN rastro del cliente anterior.
// (Bug real 05/08: tras liberar, la ficha seguía mostrando al cliente viejo.) Se limpian los
// customers por las TRES vías (customerId, bauleraCodigo, storageRoomId) y se borran los datos de
// inquilino que viven en la propia baulera (tenantEmail / tenantDni los escribe la planilla).
export async function desanexarInquilinoDeBaulera(
  roomRef: FirebaseFirestore.DocumentReference, room: Record<string, unknown>,
): Promise<number> {
  const code = String(room['space'] || room['name'] || '').trim();
  const custIds = new Set<string>();
  const custId = String(room['customerId'] || '').trim();
  if (custId) custIds.add(custId);
  try {
    const [porCodigo, porRoom] = await Promise.all([
      code ? db.collection('customers').where('bauleraCodigo', '==', code).limit(20).get() : null,
      db.collection('customers').where('storageRoomId', '==', roomRef.id).limit(20).get(),
    ]);
    porCodigo?.forEach((d) => custIds.add(d.id));
    porRoom.forEach((d) => custIds.add(d.id));
  } catch (e) { console.warn('[desanexar] no se pudieron buscar customers de la baulera', e); }

  for (const id of custIds) {
    try {
      await db.collection('customers').doc(id).set(
        { bauleraCodigo: null, storageRoomId: null, updatedAt: new Date().toISOString() }, { merge: true });
    } catch (e) { console.warn(`[desanexar] no se pudo desanexar el customer ${id}`, e); }
  }

  await roomRef.set({
    status: 'available', customerId: null, currentTenant: null, contractNumber: null,
    tenantEmail: null, tenantDni: null, paymentMethod: null,
    bajaProgramada: null, bajaReservationId: null,
    pagoPendiente: null, pagoPendienteDesde: null, pagoPendienteMotivo: null, resuscripcion: null,
    reservationId: null, heldUntil: null, heldByReservationId: null, holdIndefinido: null,
    updatedAt: new Date().toISOString(),
  }, { merge: true });
  return custIds.size;
}

// Marca la baulera con la fecha de baja SIN liberarla. Devuelve la fecha, o null si la baulera no
// está ocupada por esa venta (en ese caso el que llama libera como siempre).
export async function programarBaja(reservation: { id: string; storageRoomId?: string; paymentMode?: string; startDate?: string; duration?: number; paidMonths?: number; endDate?: string }, hoy: string = hoyAR()): Promise<string | null> {
  if (!reservation.storageRoomId) return null;
  const roomRef = db.collection('storageRooms').doc(String(reservation.storageRoomId));
  const hasta = finDePeriodo(reservation, hoy);
  const ok = await db.runTransaction(async (tx) => {
    const s = await tx.get(roomRef);
    const r = s.data() as Record<string, unknown> | undefined;
    if (!s.exists || r?.['status'] !== 'occupied') return false;
    if (r['reservationId'] && r['reservationId'] !== reservation.id) return false; // la ocupa OTRA venta
    tx.update(roomRef, { bajaProgramada: hasta, bajaReservationId: reservation.id, updatedAt: new Date().toISOString() });
    return true;
  });
  if (!ok) return null;
  await db.collection('reservations').doc(reservation.id).set({ ocupaHasta: hasta }, { merge: true });
  return hasta;
}

// Bajas cuya fecha ya venció (anterior a hoy): la baulera pasa a OCUPADA · PAGO PENDIENTE. No se
// libera sola. Corre cada vez que la web o el panel consultan disponibilidad, como mucho una vez
// cada 10 minutos. Solo marca si la baulera sigue ocupada por la MISMA venta y esa venta sigue dada
// de baja: si en el medio el cliente volvió o la baulera se reasignó, solo quita la fecha de baja.
let ultimaPasada = 0;
export async function vencerBajas(hoy: string = hoyAR(), forzar = false): Promise<string[]> {
  if (!forzar && Date.now() - ultimaPasada < 10 * 60_000) return [];
  ultimaPasada = Date.now();
  const pasadas: string[] = [];
  const snap = await db.collection('storageRooms').where('bajaProgramada', '<', hoy).get();
  for (const d of snap.docs) {
    const room = d.data() as Record<string, unknown>;
    const resId = String(room['bajaReservationId'] || '');
    const quitarMarca = () => d.ref.set({ bajaProgramada: null, bajaReservationId: null, updatedAt: new Date().toISOString() }, { merge: true });
    try {
      const res = resId ? await db.collection('reservations').doc(resId).get() : null;
      const sigueDeBaja = !res || !res.exists || (res.data() as Record<string, unknown>)['status'] === 'cancelled';
      const mismaOcupacion = room['status'] === 'occupied' && (!room['reservationId'] || room['reservationId'] === resId);
      if (!sigueDeBaja || !mismaOcupacion) {
        await quitarMarca();
        await logAudit({ actor: 'sistema', via: 'sistema', action: 'baja_programada_descartada', entity: 'storageRoom', entityId: d.id, detail: { baulera: room['space'] || null, motivo: !sigueDeBaja ? 'la venta volvió a estar activa' : 'la baulera ya no la ocupa esa venta' } });
        continue;
      }
      // Debe desde el día siguiente al último que tenía pago.
      const desde = new Date(Date.parse(String(room['bajaProgramada']) + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
      // En una transacción: si justo la liberaron o la reasignaron, no se pisa.
      const marcada = await db.runTransaction(async (tx) => {
        const cur = (await tx.get(d.ref)).data() as Record<string, unknown> | undefined;
        if (!cur || cur['status'] !== 'occupied' || cur['bajaProgramada'] !== room['bajaProgramada'] || String(cur['bajaReservationId'] || '') !== resId) return false;
        tx.update(d.ref, { pagoPendiente: true, pagoPendienteDesde: desde, pagoPendienteMotivo: 'baja_vencida', bajaProgramada: null, bajaReservationId: null, updatedAt: new Date().toISOString() });
        return true;
      });
      if (!marcada) continue;
      pasadas.push(String(room['space'] || d.id));
      await logAudit({ actor: 'sistema', via: 'sistema', action: 'baja_vencida_pago_pendiente', entity: 'storageRoom', entityId: d.id, detail: { baulera: room['space'] || null, vencia: room['bajaProgramada'], ocupante: room['currentTenant'] || null, reservationId: resId || null } });
    } catch (e) { console.error(`[bajas] no se pudo pasar ${d.id} a pago pendiente:`, e); }
  }
  return pasadas;
}
