import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase';
import { logAudit } from './audit.service';
import { hoyAR, esMes } from './transfer.service';
import { getOrCreateAlignedPlan } from './planCatalog.service';
import { cancelPlan, cancelSubscription, getSubscriptionStatus, searchSubscriptionsCached, setPreapprovalExternalReference, invalidateSubsCache, invalidatePlansCache } from './mercadopago.service';
import { matarPlanSeguro, venceLink, HORAS_LINK } from './vencimientoLinks.service';
import { canon, codigoDeRef } from '../utils/bauleraCode';
import { anularBajaAbierta } from './registroBajas.service';

// OCUPADA · PAGO PENDIENTE y RE-SUSCRIPCIÓN (02/12/2026, pedido Augusto — caso A0-011).
// Problema: una persona que sigue adentro de la baulera pero se quedó sin débito (se le cayó la
// suscripción, pagó una vez con un link sin suscripción, o venció su baja) hacía que la baulera
// figurara LIBRE y la web la ofreciera. Ahora:
//  - La baulera queda OCUPADA con la marca "pago pendiente": nunca se ofrece ni se puede vender.
//  - Desde la ficha se le manda un LINK DE SUSCRIPCIÓN (mismo tipo de link que una venta: plan de
//    Mercado Pago propio de esa baulera, con débito el 1°). Vale 48 horas y hay uno solo vivo.
//  - Cuando el cliente se adhiere, la marca se va sola y, si tenía una suscripción vieja (pausada),
//    se cancela para que no le cobren dos veces.
//  - "Liberar baulera" sigue siendo la única forma de dejarla disponible: lo decide una persona,
//    cuando el cliente ya retiró sus cosas.
export type Desde = 'hoy' | 'proximo_1';
export interface Resuscripcion { planId: string; initPoint: string; monto: number; desde: Desde; creadaAt: string; creadaPor: string; vence: string; }
export const SIN_PAGO_PENDIENTE = { pagoPendiente: null, pagoPendienteDesde: null, pagoPendienteMotivo: null } as const;

export class PagoPendienteError extends Error {
  constructor(public code: 'no_existe' | 'invalido' | 'estado' | 'ya_debita' | 'mp', message: string) { super(message); }
}

// Días gratis para que el primer débito caiga el próximo 1° (0 si hoy es 1°).
export function diasHastaEl1(hoy: string): number {
  const [y, m, d] = hoy.split('-').map(Number);
  if (d === 1) return 0;
  return Math.round((Date.UTC(y, m, 1) - Date.UTC(y, m - 1, d)) / 86400000);
}

const rooms = () => db.collection('storageRooms');
const codigoDe = (room: Record<string, unknown>) => String(room['space'] || room['name'] || '').trim();

// "Debe desde": mes ('YYYY-MM') desde el que la persona no tiene pago. Devuelve el día 1 de ese mes.
// Sin dato vale el mes en curso. No se aceptan meses futuros ni de hace más de dos años.
export function diaDebeDesde(debeDesde: unknown, hoy: string): string {
  const m = String(debeDesde || '').trim() || hoy.slice(0, 7);
  const [y, mm] = hoy.split('-').map(Number);
  const piso = new Date(Date.UTC(y - 2, mm - 1, 1)).toISOString().slice(0, 7);
  if (!esMes(m) || m > hoy.slice(0, 7) || m < piso) throw new PagoPendienteError('invalido', 'El mes desde el que debe no es válido (ni futuro, ni de hace más de dos años).');
  return `${m}-01`;
}

// Deja la baulera OCUPADA · PAGO PENDIENTE con su ocupante, dentro de una transacción que ya leyó
// la baulera. La usan el marcado a mano y el tope de 48 h (reventa a quien ya la ocupaba).
// El cliente es propio de esta baulera (misma convención que "completar datos del inquilino") y se
// escribe sin merge: no deben quedar datos de un ocupante anterior.
export function ocuparConPagoPendiente(tx: FirebaseFirestore.Transaction, roomRef: FirebaseFirestore.DocumentReference, room: Record<string, unknown>, d: { nombre: string; email?: string; telefono?: string; dni?: string }, desde: string, motivo: 'manual' | 'reventa_sin_pagar'): void {
  const custId = `cust-manual-${roomRef.id}`;
  const now = new Date().toISOString();
  const nombre = d.nombre.trim();
  tx.set(db.collection('customers').doc(custId), {
    fullName: nombre, firstName: nombre.split(' ')[0], lastName: nombre.split(' ').slice(1).join(' '),
    email: String(d.email || '').trim().toLowerCase() || null, phone: String(d.telefono || '').trim() || null, dni: String(d.dni || '').trim() || null,
    bauleraCodigo: room['space'] || null, storageRoomId: roomRef.id, branchId: room['branchId'] || 'nordelta',
    isActive: true, createdAt: now, updatedAt: now,
  });
  tx.update(roomRef, {
    status: 'occupied', customerId: custId, currentTenant: nombre, contractNumber: null, reservationId: null,
    heldUntil: null, heldByReservationId: null, holdIndefinido: null,
    pagoPendiente: true, pagoPendienteDesde: desde, pagoPendienteMotivo: motivo,
    blockReason: null, blockedUntil: null, assignedAt: now, updatedAt: now,
  });
}

// Marca como OCUPADA · PAGO PENDIENTE una baulera que figura libre o bloqueada pero tiene a alguien
// adentro. No toca Mercado Pago. Si en el medio alguien la vendió o reservó, no hace nada.
export async function marcarPagoPendiente(roomId: string, d: { nombre?: string; email?: string; telefono?: string; dni?: string; debeDesde?: string }, actor: string, hoy: string = hoyAR()): Promise<{ baulera: string }> {
  const nombre = String(d.nombre || '').trim();
  const email = String(d.email || '').trim().toLowerCase();
  if (nombre.length < 3) throw new PagoPendienteError('invalido', 'Falta el nombre de quien ocupa la baulera');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new PagoPendienteError('invalido', 'El email no es válido');
  const desde = diaDebeDesde(d.debeDesde, hoy);
  const roomRef = rooms().doc(roomId);
  const antes = await db.runTransaction(async (tx) => {
    const s = await tx.get(roomRef);
    if (!s.exists) throw new PagoPendienteError('no_existe', 'Baulera no encontrada');
    const r = s.data() as Record<string, unknown>;
    if (r['heldByReservationId'] || r['status'] === 'reserved') throw new PagoPendienteError('estado', 'La baulera tiene una venta en curso. Dala de baja primero desde Ventas en curso.');
    if (r['status'] !== 'available' && r['status'] !== 'blocked') throw new PagoPendienteError('estado', 'La baulera ya figura ocupada.');
    ocuparConPagoPendiente(tx, roomRef, r, { nombre, email, telefono: d.telefono, dni: d.dni }, desde, 'manual');
    return r;
  });
  const baulera = codigoDe(antes);
  await logAudit({ actor, via: 'admin', action: 'pago_pendiente_marcado', entity: 'storageRoom', entityId: roomId, branchId: String(antes['branchId'] || '') || undefined, detail: { baulera, ocupante: nombre, debeDesde: desde, estadoAnterior: antes['status'], motivoBloqueo: antes['blockReason'] || null } });
  return { baulera };
}

// Corrige desde qué mes debe una baulera que YA está con pago pendiente.
export async function cambiarDebeDesde(roomId: string, debeDesde: unknown, actor: string, hoy: string = hoyAR()): Promise<{ baulera: string; desde: string }> {
  if (!String(debeDesde || '').trim()) throw new PagoPendienteError('invalido', 'Falta el mes desde el que debe.');
  const desde = diaDebeDesde(debeDesde, hoy);
  const roomRef = rooms().doc(roomId);
  const antes = await db.runTransaction(async (tx) => {
    const s = await tx.get(roomRef);
    if (!s.exists) throw new PagoPendienteError('no_existe', 'Baulera no encontrada');
    const r = s.data() as Record<string, unknown>;
    if (!r['pagoPendiente']) throw new PagoPendienteError('estado', 'La baulera no está con pago pendiente.');
    tx.update(roomRef, { pagoPendienteDesde: desde, updatedAt: new Date().toISOString() });
    return r;
  });
  const baulera = codigoDe(antes);
  await logAudit({ actor, via: 'admin', action: 'pago_pendiente_desde_cambiado', entity: 'storageRoom', entityId: roomId, detail: { baulera, antes: antes['pagoPendienteDesde'] || null, ahora: desde } });
  return { baulera, desde };
}

// ¿Es la misma persona? Compara nombres sin acentos ni mayúsculas: alcanzan dos palabras en común
// (o todas, si el nombre tiene una sola). Es un criterio a propósito estricto: ante la duda, no.
export function mismoNombre(a: unknown, b: unknown): boolean {
  const palabras = (s: unknown) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z ]/g, ' ').split(/\s+/).filter((w) => w.length > 2);
  const A = palabras(a); const B = new Set(palabras(b));
  if (!A.length || !B.size) return false;
  return A.filter((w) => B.has(w)).length >= Math.min(2, A.length, B.size);
}

// REVENTA A QUIEN YA OCUPABA (incidente A1-010 / A1-025, 04/12/2026). Antes de existir el link de
// re-suscripción, el equipo hacía "Liberar baulera" y enseguida "Vender" a la MISMA persona. Si esa
// venta no se paga, la persona sigue adentro: el tope de 48 h NO debe dejar la baulera disponible.
// Se detecta por el rastro: una liberación de esa baulera hasta 48 h antes de la venta, cuyo
// ocupante anterior tiene el mismo nombre que el comprador.
export async function esReventaAlOcupante(roomId: string, venta: { customerName?: unknown; creadaMs: number }): Promise<boolean> {
  if (!roomId || !String(venta.customerName || '').trim() || !(venta.creadaMs > 0)) return false;
  const snap = await db.collection('audit_log').where('entityId', '==', roomId).where('action', '==', 'liberar_baulera').get();
  return snap.docs.some((d) => {
    const a = d.data() as { ts?: { toMillis?: () => number }; detail?: Record<string, unknown> };
    const t = a.ts?.toMillis?.() || 0;
    return t > 0 && t <= venta.creadaMs && venta.creadaMs - t <= HORAS_LINK * 3600_000 && mismoNombre(a.detail?.['ocupanteAnterior'], venta.customerName);
  });
}

// Saca la marca "pago pendiente" (el cliente regularizó por otro medio). La baulera sigue ocupada.
export async function marcarAlDia(roomId: string, actor: string, nota = ''): Promise<{ baulera: string }> {
  const roomRef = rooms().doc(roomId);
  const antes = await db.runTransaction(async (tx) => {
    const s = await tx.get(roomRef);
    if (!s.exists) throw new PagoPendienteError('no_existe', 'Baulera no encontrada');
    const r = s.data() as Record<string, unknown>;
    if (!r['pagoPendiente']) throw new PagoPendienteError('estado', 'La baulera no está con pago pendiente.');
    tx.update(roomRef, { ...SIN_PAGO_PENDIENTE, updatedAt: new Date().toISOString() });
    return r;
  });
  const baulera = codigoDe(antes);
  await logAudit({ actor, via: 'admin', action: 'pago_pendiente_resuelto', entity: 'storageRoom', entityId: roomId, detail: { baulera, desde: antes['pagoPendienteDesde'] || null, motivo: antes['pagoPendienteMotivo'] || null, nota: String(nota || '').slice(0, 200), como: 'a mano' } });
  // Regularizó y sigue alquilando: si tenía una baja pedida, queda anulada en el registro.
  await anularBajaAbierta(roomId, 'regularizó el pago y sigue alquilando', actor);
  return { baulera };
}

// UN LINK DE DEUDA PAGADO QUE CUBRE EL MES EN CURSO DEJA LA BAULERA AL DÍA, igual que una
// transferencia (18/12/2026, caso A1-025: el cliente pagó noviembre y diciembre, la deuda quedó
// pagada y la baulera seguía figurando «ocupada · pago pendiente desde noviembre»). Si el link
// no llega al mes en curso, todavía debe: la marca sigue. No anula bajas ni toca Mercado Pago.
// Devuelve la baulera si sacó la marca; null si no había nada que sacar. La llama el webhook.
export async function alDiaPorDeudaPagada(d: { id: string; tipo?: string; bauleraCodigo?: string; periodo?: string; periodos?: string[] | null }, hoy: string = hoyAR()): Promise<{ baulera: string } | null> {
  if (d.tipo !== 'mes_adeudado') return null;
  const periodos = (d.periodos && d.periodos.length ? d.periodos : [d.periodo]).map((p) => String(p || ''));
  if (!periodos.includes(hoy.slice(0, 7))) return null;
  const code = canon(String(d.bauleraCodigo || ''));
  if (!code) return null;
  const snap = await rooms().where('pagoPendiente', '==', true).get();
  const doc = snap.docs.find((x) => canon(codigoDe(x.data() as Record<string, unknown>)) === code);
  if (!doc) return null;
  const antes = await db.runTransaction(async (tx) => {
    const s = await tx.get(doc.ref);
    const r = (s.data() || {}) as Record<string, unknown>;
    if (!s.exists || !r['pagoPendiente'] || r['status'] !== 'occupied') return null;
    tx.update(doc.ref, { ...SIN_PAGO_PENDIENTE, updatedAt: new Date().toISOString() });
    return r;
  });
  if (!antes) return null;
  const baulera = codigoDe(antes);
  await logAudit({ actor: 'cliente', via: 'mercadopago', action: 'pago_pendiente_resuelto', entity: 'storageRoom', entityId: doc.id, branchId: String(antes['branchId'] || '') || undefined, detail: { baulera, desde: antes['pagoPendienteDesde'] || null, motivo: antes['pagoPendienteMotivo'] || null, por: 'link de deuda pagado', deuda: d.id, meses: periodos } });
  return { baulera };
}

// Genera el link de suscripción para quien YA ocupa la baulera. Un solo link vivo por baulera: si
// había uno, primero se mata en Mercado Pago (si MP no lo confirma, no se genera otro).
export async function generarLinkResuscripcion(p: { roomId: string; monto?: number; desde?: string; actor: string }, hoy: string = hoyAR()): Promise<Resuscripcion & { baulera: string }> {
  const roomRef = rooms().doc(p.roomId);
  const s = await roomRef.get();
  if (!s.exists) throw new PagoPendienteError('no_existe', 'Baulera no encontrada');
  const room = s.data() as Record<string, unknown>;
  const code = codigoDe(room);
  if (room['status'] !== 'occupied') throw new PagoPendienteError('estado', 'El link de suscripción es para una baulera ocupada. Si está libre, usá Vender.');
  const monto = Math.round(Number(p.monto) > 0 ? Number(p.monto) : Number(room['price']) || 0);
  if (!code || !(monto > 0)) throw new PagoPendienteError('invalido', 'La baulera no tiene precio cargado. Indicá el importe mensual.');
  const desde: Desde = p.desde === 'proximo_1' ? 'proximo_1' : 'hoy';

  // Si ya tiene un débito autorizado, otro link sería cobrarle dos veces.
  let subs;
  try { subs = await searchSubscriptionsCached(); }
  catch { throw new PagoPendienteError('mp', 'No se pudo consultar Mercado Pago. Probá de nuevo en un minuto.'); }
  let subDeLaVenta = '';
  if (room['reservationId']) {
    const rs = await db.collection('reservations').doc(String(room['reservationId'])).get();
    const r = rs.data() as Record<string, unknown> | undefined;
    if (r && r['status'] === 'active') subDeLaVenta = String(r['mpPreapprovalId'] || '');
  }
  const viva = subs.find((x) => x.status === 'authorized' && (codigoDeRef(x.externalReference) === canon(code) || (!!subDeLaVenta && x.id === subDeLaVenta)));
  if (viva) throw new PagoPendienteError('ya_debita', 'Esta baulera ya tiene un débito autorizado en Mercado Pago: no hace falta otro link.');

  const anterior = room['resuscripcion'] as Resuscripcion | undefined;
  if (anterior?.planId) {
    try { await matarPlanSeguro(anterior.planId); }
    catch { throw new PagoPendienteError('mp', 'Mercado Pago no confirmó la baja del link anterior. Probá de nuevo en un minuto.'); }
  }

  const ventaId = `RS${Date.now().toString(36)}`;
  const plan = process.env.FUNCTIONS_EMULATOR === 'true'
    ? { planId: `emu-plan-rs-${canon(code)}-${ventaId}`, initPoint: `https://www.mercadopago.com.ar/subscriptions/emulator-plan?rs=${encodeURIComponent(code)}` }
    : await getOrCreateAlignedPlan({ m2: Number(room['areaM2']) || 0, amount: monto, freeQty: desde === 'proximo_1' ? diasHastaEl1(hoy) : 0, freeUnit: 'days', bauleraCodigo: code, ventaId, leyenda: desde === 'proximo_1' ? 'primer debito el 1' : undefined });
  const creadaAt = new Date().toISOString();
  const link: Resuscripcion = { planId: plan.planId, initPoint: plan.initPoint, monto, desde, creadaAt, creadaPor: p.actor, vence: venceLink(Date.parse(creadaAt)) };

  // Se guarda solo si la baulera sigue ocupada (pudo liberarse mientras se hablaba con Mercado Pago).
  const guardado = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(roomRef)).data() as Record<string, unknown> | undefined;
    if (!cur || cur['status'] !== 'occupied') return false;
    tx.update(roomRef, { resuscripcion: link, updatedAt: creadaAt });
    return true;
  });
  if (!guardado) {
    await matarPlanSeguro(plan.planId).catch((e) => console.error(`[resuscripcion] link ${plan.planId} quedó vivo sin baulera:`, e));
    throw new PagoPendienteError('estado', 'La baulera dejó de estar ocupada mientras se generaba el link.');
  }
  invalidatePlansCache();
  await logAudit({ actor: p.actor, via: 'admin', action: 'resuscripcion_link_generado', entity: 'storageRoom', entityId: p.roomId, detail: { baulera: code, ocupante: room['currentTenant'] || null, monto, desde, planId: plan.planId, vence: link.vence, reemplazaLink: anterior?.planId || null } });
  return { ...link, baulera: code };
}

// WEBHOOK: llegó una suscripción hecha con un link de re-suscripción. Devuelve true si la
// suscripción era de uno de esos links (y entonces el webhook no sigue buscando ventas).
// Todo lo que hace se puede repetir sin daño: si Mercado Pago reenvía el aviso, no duplica nada.
export async function procesarResuscripcion(preapprovalId: string, det: { status: string; planId: string; payerEmail?: string }): Promise<boolean> {
  if (!det.planId) return false;
  const snap = await rooms().where('resuscripcion.planId', '==', det.planId).limit(2).get();
  if (snap.empty) return false;
  if (snap.size > 1) {
    await logAudit({ actor: 'sistema', via: 'mercadopago', action: 'RESUSCRIPCION_AMBIGUA', entity: 'subscription', entityId: preapprovalId, detail: { planId: det.planId, bauleras: snap.docs.map((d) => d.data()['space'] || d.id), accion: 'dos bauleras con el mismo link: resolver a mano' } });
    return true;
  }
  // Hasta que Mercado Pago no la autoriza (tarjeta validada), la baulera sigue con pago pendiente.
  if (det.status !== 'authorized') return true;

  const roomRef = snap.docs[0].ref;
  const room = snap.docs[0].data() as Record<string, unknown>;
  const link = room['resuscripcion'] as Resuscripcion;
  const code = codigoDe(room);
  const now = new Date().toISOString();

  // 1) La suscripción nueva queda rotulada con la baulera (así la reconoce Inventario).
  const rotulada = code ? await setPreapprovalExternalReference(preapprovalId, `MiContainer Baulera ${code}`) : false;
  invalidateSubsCache();

  // 2) La venta de esa baulera (si tiene) pasa a apuntar a la suscripción nueva y vuelve a activa.
  let resRef: FirebaseFirestore.DocumentReference | null = null;
  if (room['reservationId']) {
    const r = await db.collection('reservations').doc(String(room['reservationId'])).get();
    if (r.exists && ['active', 'cancelled'].includes(String((r.data() as Record<string, unknown>)['status']))) resRef = r.ref;
  }
  if (!resRef) {
    const q = await db.collection('reservations').where('storageRoomId', '==', roomRef.id).where('status', '==', 'active').limit(1).get();
    if (!q.empty) resRef = q.docs[0].ref;
  }
  const subsViejas = new Set<string>();
  if (resRef) {
    const r = (await resRef.get()).data() as Record<string, unknown>;
    const vieja = String(r['mpPreapprovalId'] || '');
    if (vieja && vieja !== preapprovalId) subsViejas.add(vieja);
    await resRef.update({
      status: 'active', mpSubscriptionStatus: 'authorized', mpPreapprovalId: preapprovalId, mpPlanId: det.planId,
      paymentMode: 'plan', monthly: link.monto,
      cancelledAt: FieldValue.delete(), cancelledBy: FieldValue.delete(), bajaGestionada: FieldValue.delete(), ocupaHasta: FieldValue.delete(),
      resuscriptaAt: now, ...(vieja && vieja !== preapprovalId ? { subAnterior: vieja } : {}),
    });
  }

  // 3) Suscripciones viejas de la MISMA baulera: se cancelan para que no haya doble cobro.
  const noCanceladas: string[] = [];
  try {
    for (const x of await searchSubscriptionsCached()) {
      if (x.id !== preapprovalId && ['authorized', 'paused', 'pending'].includes(x.status) && !!code && codigoDeRef(x.externalReference) === canon(code)) subsViejas.add(x.id);
    }
  } catch (e) { console.warn('[resuscripcion] no se pudieron listar las suscripciones viejas', e); }
  const canceladas: string[] = [];
  for (const id of subsViejas) {
    try {
      const st = await getSubscriptionStatus(id);
      if (st === 'cancelled') continue;
      await cancelSubscription(id); canceladas.push(id);
    } catch {
      if ((await getSubscriptionStatus(id).catch(() => null)) === 'cancelled') canceladas.push(id); else noCanceladas.push(id);
    }
  }

  // 4) La baulera queda al día. Solo si este link sigue siendo el suyo (reenvíos de MP no repiten).
  const hecha = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(roomRef)).data() as Record<string, unknown> | undefined;
    if (!cur || (cur['resuscripcion'] as Resuscripcion | undefined)?.planId !== det.planId) return false;
    tx.update(roomRef, {
      ...SIN_PAGO_PENDIENTE, resuscripcion: null, bajaProgramada: null, bajaReservationId: null, paymentMethod: null,
      price: link.monto, ultimaResuscripcion: { preapprovalId, planId: det.planId, monto: link.monto, at: now }, updatedAt: now,
    });
    return true;
  });
  if (!hecha) return true;
  // Si tenía una baja pedida y volvió a adherirse, esa baja queda anulada en el registro.
  await anularBajaAbierta(roomRef.id, 'el cliente volvió a adherir el débito automático', det.payerEmail || 'cliente');

  // 5) El link ya se usó: se cierra para que nadie más pueda suscribirse con él.
  if (!det.planId.startsWith('emu-')) await cancelPlan(det.planId).catch((e) => console.warn(`[resuscripcion] no se pudo cerrar el link ${det.planId}`, e));
  invalidateSubsCache(); invalidatePlansCache();
  await logAudit({ actor: det.payerEmail || 'cliente', via: 'mercadopago', action: 'resuscripcion_alta', entity: 'storageRoom', entityId: roomRef.id, branchId: String(room['branchId'] || '') || undefined, detail: { baulera: code, ocupante: room['currentTenant'] || null, monto: link.monto, desde: link.desde, subNueva: preapprovalId, rotulada, venta: resRef?.id || null, subsViejasCanceladas: canceladas, teniaPagoPendiente: !!room['pagoPendiente'] } });
  if (noCanceladas.length) {
    await logAudit({ actor: 'sistema', via: 'mercadopago', action: 'RESUSCRIPCION_SUB_VIEJA_VIVA', entity: 'storageRoom', entityId: roomRef.id, detail: { baulera: code, subs: noCanceladas, accion: 'el cliente se re-suscribió pero su suscripción anterior NO se pudo cancelar: cancelarla a mano en Mercado Pago para que no le cobren dos veces' } });
  }
  return true;
}

// Links de re-suscripción con más de 48 h: el link se mata y se borra; la baulera sigue ocupada
// (y con pago pendiente si lo tenía). Si con ese link YA hay una suscripción autorizada, es que el
// aviso de Mercado Pago no llegó: se procesa ahora. La llama vencerLinks (misma frecuencia).
export async function vencerResuscripciones(ahora: number = Date.now()): Promise<string[]> {
  const limite = new Date(ahora - HORAS_LINK * 3600_000).toISOString();
  const snap = await rooms().where('resuscripcion.creadaAt', '<=', limite).get();
  if (snap.empty) return [];
  let subs;
  try { subs = await searchSubscriptionsCached(); } catch { return []; } // sin Mercado Pago no se decide nada
  const vencidos: string[] = [];
  for (const d of snap.docs) {
    const room = d.data() as Record<string, unknown>;
    const link = room['resuscripcion'] as (Resuscripcion & { aviso?: string }) | undefined;
    if (!link?.planId) continue;
    const baulera = codigoDe(room) || d.id;
    try {
      const sub = subs.find((x) => x.planId === link.planId && (x.status === 'authorized' || x.status === 'pending'));
      if (sub?.status === 'authorized') { await procesarResuscripcion(sub.id, { status: 'authorized', planId: link.planId, payerEmail: sub.payerEmail }); continue; }
      if (sub) {
        if (!link.aviso) {
          await d.ref.update({ 'resuscripcion.aviso': new Date(ahora).toISOString() });
          await logAudit({ actor: 'sistema', via: 'sistema', action: 'resuscripcion_48h_con_pago_en_curso', entity: 'storageRoom', entityId: d.id, detail: { baulera, motivo: 'pasaron 48 h y hay una suscripción sin autorizar hecha con este link: revisar a mano' } });
        }
        continue;
      }
      await matarPlanSeguro(link.planId);
      const borrado = await db.runTransaction(async (tx) => {
        const cur = (await tx.get(d.ref)).data() as Record<string, unknown> | undefined;
        if ((cur?.['resuscripcion'] as Resuscripcion | undefined)?.planId !== link.planId) return false;
        tx.update(d.ref, { resuscripcion: null, updatedAt: new Date(ahora).toISOString() });
        return true;
      });
      if (!borrado) continue;
      vencidos.push(baulera);
      await logAudit({ actor: 'sistema', via: 'sistema', action: 'resuscripcion_link_vencido_48h', entity: 'storageRoom', entityId: d.id, detail: { baulera, ocupante: room['currentTenant'] || null, planId: link.planId, horas: HORAS_LINK } });
    } catch (e) { console.error(`[links-48h] no se pudo vencer el link de re-suscripción de ${baulera}; se reintenta:`, e); }
  }
  return vencidos;
}
