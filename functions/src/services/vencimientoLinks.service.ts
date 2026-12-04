import { Timestamp } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { logAudit } from './audit.service';
import { cancelPlan, cancelSubscription, expirePreference, getSubscriptionStatus, searchPlans, searchSubscriptionsCached, invalidatePlansCache } from './mercadopago.service';

// LINKS DE VENTA CON TOPE DE 48 HORAS (02/12/2026, pedido Augusto). Antes, una venta hecha desde el
// panel dejaba la baulera tomada SIN vencimiento hasta que alguien tocaba "Dar de baja" (había dos
// desde hacía 29 días). Ahora: si a las 48 h de generado el link no se pagó,
//   1. el link se mata en Mercado Pago,
//   2. la venta queda cancelada ("48 h sin pagar"),
//   3. la baulera vuelve a estar disponible.
// Protecciones:
//  - Si Mercado Pago no confirma que el link murió, NO se libera (un link vivo sobre una baulera en
//    venta es una doble venta). Se reintenta en la pasada siguiente.
//  - Si ya hay una suscripción hecha con ese link, el cliente está pagando: no se toca y queda avisado.
//  - No alcanza a los links de DEUDA ni a los recobros de clientes que ya alquilan.
//  - Si la venta era a quien YA ocupaba la baulera (liberar + revender a la misma persona), la
//    baulera NO queda disponible: pasa a ocupada con pago pendiente (incidente A1-010, 04/12/2026).
export const HORAS_LINK = 48;
export const venceLink = (creadaMs: number): string => new Date(creadaMs + HORAS_LINK * 3600_000).toISOString();

// Mata un link de plan y CONFIRMA que murió. Si Mercado Pago no lo confirma, tira error.
export async function matarPlanSeguro(planId: string): Promise<void> {
  if (!planId || planId.startsWith('emu-')) return;
  try { await cancelPlan(planId); }
  catch (e) {
    invalidatePlansCache();
    const p = (await searchPlans()).find((x) => x.id === planId);
    if (!p || p.status !== 'cancelled') throw e; // sigue vivo (o no se pudo saber)
  }
}

async function matarLink(r: Record<string, unknown>): Promise<string> {
  const planId = String(r['mpPlanId'] || ''); const prefId = String(r['mpPreferenceId'] || ''); const subId = String(r['mpPreapprovalId'] || '');
  const hechos: string[] = [];
  if (planId && !planId.startsWith('emu-')) { await matarPlanSeguro(planId); hechos.push('plan'); } // si no murió, no se libera
  if (prefId && !prefId.startsWith('emu-')) { await expirePreference(prefId); hechos.push('pago único'); }
  if (subId && !subId.startsWith('emu-')) {
    try { await cancelSubscription(subId); }
    catch (e) { if ((await getSubscriptionStatus(subId)) !== 'cancelled') throw e; }
    hechos.push('suscripción pendiente');
  }
  return hechos.join(' + ') || 'sin link en Mercado Pago';
}

let ultimaPasada = 0;
export async function vencerLinks(ahora: number = Date.now(), forzar = false): Promise<string[]> {
  if (!forzar && Date.now() - ultimaPasada < 10 * 60_000) return [];
  ultimaPasada = Date.now();
  // Links de re-suscripción (cliente que ya ocupa): mismo tope; al vencer solo cae el link.
  // (Import diferido: pagoPendiente.service usa funciones de este archivo.)
  await (await import('./pagoPendiente.service')).vencerResuscripciones(ahora).catch((e) => console.error('[links-48h] re-suscripciones:', e));
  const vencidos: string[] = [];
  const snap = await db.collection('reservations').where('status', '==', 'pending_payment').get();
  const candidatas = snap.docs.filter((d) => {
    const r = d.data() as Record<string, unknown>;
    const creada = (r['createdAt'] as { toMillis?: () => number } | undefined)?.toMillis?.() || 0;
    return !r['rebillAt'] && creada > 0 && ahora - creada >= HORAS_LINK * 3600_000;
  });
  if (!candidatas.length) return [];

  // Suscripciones ya hechas con alguno de esos links: si existen, el cliente está pagando.
  let subsPorPlan = new Map<string, string>();
  try {
    const subs = await searchSubscriptionsCached();
    subsPorPlan = new Map(subs.filter((s) => s.planId && (s.status === 'authorized' || s.status === 'pending')).map((s) => [String(s.planId), s.status]));
  } catch { return []; } // sin Mercado Pago no se decide nada

  for (const d of candidatas) {
    const r = d.data() as Record<string, unknown>;
    const baulera = String(r['bauleraCodigo'] || r['storageRoomId'] || '');
    const planId = String(r['mpPlanId'] || '');
    try {
      if (planId && subsPorPlan.has(planId)) {
        if (!r['avisoLinkEnCurso']) {
          await d.ref.set({ avisoLinkEnCurso: new Date(ahora).toISOString() }, { merge: true });
          await logAudit({ actor: 'sistema', via: 'sistema', action: 'link_48h_con_pago_en_curso', entity: 'reservation', entityId: d.id, detail: { baulera, motivo: 'pasaron 48 h pero hay una suscripción hecha con este link: revisar a mano' } });
        }
        continue;
      }
      // Si no se puede saber si era una reventa a quien ya ocupaba, no se vence ahora: se reintenta.
      const creadaMs = (r['createdAt'] as { toMillis?: () => number } | undefined)?.toMillis?.() || 0;
      const pp = await import('./pagoPendiente.service');
      const reventa = r['storageRoomId'] ? await pp.esReventaAlOcupante(String(r['storageRoomId']), { customerName: r['customerName'], creadaMs }) : false;
      const linkMuerto = await matarLink(r);
      // Solo se cancela si SIGUE pendiente (el cliente pudo haber pagado mientras tanto).
      const cancelada = await db.runTransaction(async (tx) => {
        const s = await tx.get(d.ref);
        if (!s.exists || (s.data() as Record<string, unknown>)['status'] !== 'pending_payment') return '';
        // (En una transacción de Firestore todas las lecturas van antes que las escrituras.)
        const roomRef = r['storageRoomId'] ? db.collection('storageRooms').doc(String(r['storageRoomId'])) : null;
        const room = roomRef ? (await tx.get(roomRef)).data() as Record<string, unknown> | undefined : undefined;
        tx.update(d.ref, { status: 'cancelled', mpSubscriptionStatus: 'cancelled', cancelledAt: Timestamp.fromMillis(ahora), cancelledBy: `sistema (${HORAS_LINK} h sin pagar)`, bajaGestionada: true });
        // La baulera se suelta solo si sigue tomada por ESTA venta.
        if (roomRef && room && room['status'] === 'reserved' && room['heldByReservationId'] === d.id) {
          if (reventa) {
            // Debe desde el mes en que se le hizo la venta que nunca pagó.
            const desde = `${new Date(creadaMs - 3 * 3600_000).toISOString().slice(0, 7)}-01`;
            pp.ocuparConPagoPendiente(tx, roomRef, room, { nombre: String(r['customerName']), email: String(r['customerEmail'] || ''), telefono: String(r['customerPhone'] || ''), dni: String(r['customerDni'] || '') }, desde, 'reventa_sin_pagar');
            return 'pago_pendiente';
          }
          tx.update(roomRef, { status: 'available', heldUntil: null, heldByReservationId: null, holdIndefinido: null, updatedAt: new Date(ahora).toISOString() });
          return 'disponible';
        }
        return 'sin_cambio';
      });
      if (!cancelada) continue;
      vencidos.push(baulera || d.id);
      await logAudit({ actor: 'sistema', via: 'sistema', action: 'link_vencido_48h', entity: 'reservation', entityId: d.id, branchId: String(r['sucursalId'] || '') || undefined, detail: { baulera, cliente: r['customerName'] || r['customerEmail'] || '', linkMuerto, horas: HORAS_LINK, ...(cancelada === 'pago_pendiente' ? { quedo: 'ocupada con pago pendiente: la venta era a quien ya ocupaba la baulera' } : {}) } });
    } catch (e) {
      console.error(`[links-48h] no se pudo vencer ${d.id} (${baulera}); la baulera sigue tomada y se reintenta:`, e);
    }
  }
  return vencidos;
}
