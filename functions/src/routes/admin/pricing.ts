import { Router, Request, Response } from 'express';
import { db } from '../../config/firebase';
import { verifyToken } from '../../middleware/verifyToken';
import { requireStaff } from '../../middleware/requireStaff';
import { getPricingByM2, recurringFor } from '../../services/pricing.service';
import { FieldValue } from 'firebase-admin/firestore';
import { updateSubscriptionAmount, updatePlanAmount, searchSubscriptions, searchSubscriptionsCached, invalidateSubsCache, getLastChargedMap, getLastChargeAttempt, findApprovedPaymentForPeriod, searchPlans, invalidatePlansCache, cancelSubscription, cancelPlan, MpSubscription } from '../../services/mercadopago.service';
import { debtsByBaulera } from '../../services/debts.service';
import { transferPeriodsByBaulera, hoyAR } from '../../services/transfer.service';
import { recordTariffSnapshot } from '../../services/deudaCompleta.service';
import { deudoresParaInventario, sumarDeudoresAlRadar, DeudorInventario } from '../../services/morosidad.service';
import { planKey } from '../../services/planCatalog.service';
import { logAudit } from '../../services/audit.service';
import { canon, codeOf } from '../../utils/bauleraCode'; // criterio ÚNICO de igualdad de código (unificación 30/07)
import { fetchWithTimeout } from '../../utils/http';

export const pricingRouter = Router();

const PRICING_DOC = 'config';
const PRICING_COLLECTION = 'pricingEngine';

// GET /pricing-engine
pricingRouter.get('/', verifyToken, async (_req: Request, res: Response) => {
  try {
    const doc = await db.collection(PRICING_COLLECTION).doc(PRICING_DOC).get();
    if (!doc.exists) {
      res.json({ basePrice: 0, pricePerM2: 0, discounts: [], updatedAt: null });
      return;
    }
    res.json({ id: doc.id, ...doc.data() });
  } catch (err) {
    console.error('GET /pricing-engine error:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// PUT /pricing-engine
pricingRouter.put('/', verifyToken, async (req: Request, res: Response) => {
  try {
    const now = new Date().toISOString();
    const data = { ...req.body, updatedAt: now };
    await db.collection(PRICING_COLLECTION).doc(PRICING_DOC).set(data, { merge: true });
    const updated = await db.collection(PRICING_COLLECTION).doc(PRICING_DOC).get();
    res.json({ id: updated.id, ...updated.data() });
  } catch (err) {
    console.error('PUT /pricing-engine error:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// PUT /pricing-engine/room/:id — override de precio por baulera (priceOverride / lockPrice)
pricingRouter.put('/room/:id', verifyToken, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { priceOverride, lockPrice } = req.body as { priceOverride?: number | null; lockPrice?: boolean };
    const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (priceOverride === null || priceOverride === undefined || (priceOverride as unknown) === '') {
      patch.priceOverride = null;
    } else {
      const n = Number(priceOverride);
      patch.priceOverride = Number.isFinite(n) && n > 0 ? n : null;
    }
    if (lockPrice !== undefined) patch.lockPrice = !!lockPrice;
    await db.collection('storageRooms').doc(id).set(patch, { merge: true });
    const updated = await db.collection('storageRooms').doc(id).get();
    res.json({ id, ...updated.data() });
  } catch (err) {
    console.error('PUT /pricing-engine/room error:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// GET /pricing-engine/branch/:branchId — tabla de precios por medida de una sucursal
pricingRouter.get('/branch/:branchId', verifyToken, async (req: Request, res: Response) => {
  try {
    const byM2 = await getPricingByM2(req.params.branchId);
    res.json({ branchId: req.params.branchId, byM2 });
  } catch (err) {
    console.error('GET /pricing-engine/branch error:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// PUT /pricing-engine/branch/:branchId — guardar precios por medida de una sucursal
pricingRouter.put('/branch/:branchId', verifyToken, async (req: Request, res: Response) => {
  try {
    const { byM2, effectiveDate } = req.body as { byM2?: Record<string, number>; effectiveDate?: string };
    const today = new Date().toISOString().slice(0, 10);
    if (effectiveDate && String(effectiveDate) > today) {
      await db.collection('pricing').doc(req.params.branchId).set(
        { scheduled: FieldValue.arrayUnion({ effectiveDate, byM2: byM2 || {} }), updatedAt: today }, { merge: true });
    } else {
      await db.collection('pricing').doc(req.params.branchId).set(
        { byM2: byM2 || {}, updatedAt: today }, { merge: true });
    }
    const merged = await getPricingByM2(req.params.branchId);
    // Historia de tarifas: un cliente que debe meses viejos paga cada uno al precio de ese mes.
    if (effectiveDate && String(effectiveDate) > today) await recordTariffSnapshot(req.params.branchId, String(effectiveDate), { ...merged, ...(byM2 || {}) });
    else await recordTariffSnapshot(req.params.branchId);
    res.json({ branchId: req.params.branchId, byM2: merged, effectiveDate: effectiveDate || today });
  } catch (err) {
    console.error('PUT /pricing-engine/branch error:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
});


// ============================================================================
// Cambio de valor a suscripciones EXISTENTES (clientes ya alquilados) - HIBRIDO
// Fuente de suscripciones: Mercado Pago (/preapproval/search) => TODAS las activas.
// Fuente de MEDIDA (quien alquila que medida): la ASIGNACION real en la base
// (reservations para online/Vender; reservationOrders + customers para los
// cargados a mano/sync). Se linkea la suscripcion MP con el cliente por EMAIL.
// NO se matchea por monto: dos medidas pueden tener el mismo precio, y un
// cliente puede estar a un precio viejo. Dedup por preapprovalId (1 sub = 1 cambio).
// Solo cambia montos de suscripciones que YA existen; nunca crea cobros ni reasigna.
// Protegido con requireStaff.
// ============================================================================

interface ResLite { reservationId: string; m2: number; customerName: string; customerEmail: string; monthly: number; }
interface RentedUnit { m2: number; name: string; email: string; dni: string; monthly: number; code: string; transfer?: boolean; baja?: boolean }
// Baulera que paga por TRANSFERENCIA: nunca se asocia a una suscripción solo por coincidir el email
// (caso: el mismo cliente tiene una baulera por Mercado Pago y otra por transferencia). Por código sí.
// Lo mismo una baulera con BAJA en curso: su débito ya está cancelado.
const emailParaMp = (u: { email?: string; transfer?: boolean; baja?: boolean }): string => (u.transfer || u.baja ? '' : (u.email || '').trim().toLowerCase());
interface Target {
  id: string;              // preapprovalId (unico)
  cliente: string;
  email: string;
  actual: number;          // ULTIMO COBRO REAL de MP (summarized.last_charged_amount), NO el precio web
  actualFecha?: string;    // fecha del ULTIMO COBRO real (summarized.last_charged_date)
  sinCobro?: boolean;      // true = nunca se cobro; "actual" es el configurado, no un cobro real
  configurado: number;     // monto configurado hoy en MP. Si === nuevo => NO se toca ni se notifica
  desde?: string;          // fecha del ultimo CAMBIO de la suscripcion en MP (last_modified)
  nuevo: number;
  origen: 'sistema' | 'mp';
  reservationId: string | null;
  m2: number;
  code?: string;           // codigo de baulera (space) — para sincronizar storageRooms.price
}
interface NoMatch { name: string; email: string; dni: string; monthly: number; motivo: string; }

async function notifyPriceChange(to: string, name: string, oldAmount: number, newAmount: number): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey || !to) return;
  const from = process.env.RESEND_FROM || 'Mi Container <comercial@micontainer.com>';
  const fmt = (n: number) => '$' + Number(n).toLocaleString('es-AR');
  const html = `<img src="https://micontainer.com/assets/logo.png" alt="Mi Container" width="150" style="display:block;margin:0 0 18px" />`
    + `<p>Hola ${name || ''},</p>`
    + `<p>Te informamos que el valor de tu alquiler en Mi Container se actualizara de <b>${fmt(oldAmount)}</b> a <b>${fmt(newAmount)}</b> por mes, a partir de tu proximo cobro.</p>`
    + `<p>Ante cualquier duda, escribinos. Gracias por elegirnos.</p>`;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({ from, to: [to], subject: 'Actualizacion de tu suscripcion - Mi Container', html }),
    });
  } catch { /* no romper el flujo por un mail */ }
}

// Mapa preapprovalId -> reserva activa del sistema (online/Vender).
async function buildReservationMap(): Promise<Map<string, ResLite>> {
  const snap = await db.collection('reservations').where('status', '==', 'active').get();
  const map = new Map<string, ResLite>();
  snap.forEach((d) => {
    const r = d.data() as Record<string, unknown>;
    const pid = r['mpPreapprovalId'];
    if (pid && r['mpSubscriptionStatus'] !== 'cancelled') {
      map.set(String(pid), {
        reservationId: d.id,
        m2: Number(r['m2']) || 0,
        customerName: String(r['customerName'] || ''),
        customerEmail: String(r['customerEmail'] || ''),
        monthly: Number(r['monthly']) || 0,
      });
    }
  });
  return map;
}

// Mapa reservationId -> código de baulera. Resuelve suscripciones cuyo external_reference es el
// reservationId ("MC-XXXX") en vez del código, para matchear igual por código de baulera.
async function buildResIdToCodeMap(): Promise<Map<string, string>> {
  const snap = await db.collection('reservations').get();
  const map = new Map<string, string>();
  snap.forEach((d) => {
    const r = d.data() as Record<string, unknown>;
    const code = String(r['bauleraCodigo'] || String(r['storageRoomId'] || '').split('__').pop() || '').trim();
    if (code) map.set(d.id, code);
  });
  return map;
}

// Unidades alquiladas segun la asignacion real (reservationOrders + customers por email).
// La MEDIDA sale de storageRooms (misma fuente que la tabla de Tarifas), unida por
// storageRoomId. Asi cada baulera usa su medida REAL de inventario y no el m2 mal
// tipeado del detalle de facturacion (ej: 5.10 vs 5.00). 8 sigue siendo 8 y 8.1 = 8.1.
async function buildRentedUnits(): Promise<RentedUnit[]> {
  // customers: indices para linkear el email por varias vias (id, contrato, dni, nombre).
  const custSnap = await db.collection('customers').get();
  const emailById = new Map<string, string>();
  const emailByContract = new Map<string, string>();
  const emailByName = new Map<string, string>();
  const emailByDni = new Map<string, string>();
  const dniById = new Map<string, string>();
  custSnap.forEach((d) => {
    const c = d.data() as Record<string, unknown>;
    const email = String(c['email'] || '').trim().toLowerCase();
    const dni = String(c['dni'] || '').replace(/[^0-9]/g, '');
    if (dni) dniById.set(d.id, dni);
    if (!email) return;
    emailById.set(d.id, email);
    const cn = c['contractNumber'];
    if (cn) emailByContract.set(String(cn), email);
    (Array.isArray(c['contractNumbers']) ? c['contractNumbers'] as unknown[] : [])
      .forEach((x) => emailByContract.set(String(x), email));
    const nm = String(c['fullName'] || '').trim().toLowerCase();
    if (nm) emailByName.set(nm, email);
    if (dni) emailByDni.set(dni, email);
  });
  // storageRoomId -> customerId (desde ordenes)
  const custByRoom = new Map<string, string>();
  const ordSnap = await db.collection('reservationOrders').get();
  ordSnap.forEach((d) => {
    const o = d.data() as Record<string, unknown>;
    const rid = String(o['storageRoomId'] || '');
    const cid = String(o['customerId'] || '');
    if (rid && cid) custByRoom.set(rid, cid);
  });
  // Inventario REAL: bauleras OCUPADAS (fuente de que esta alquilado).
  const roomSnap = await db.collection('storageRooms').where('status', '==', 'occupied').get();
  const units: RentedUnit[] = [];
  roomSnap.forEach((d) => {
    const r = d.data() as Record<string, unknown>;
    const m2 = Number(r['areaM2']) || 0;
    if (!m2) return;
    const name = String(r['currentTenant'] || '');
    const cn = r['contractNumber'] ? String(r['contractNumber']) : '';
    const cid = custByRoom.get(d.id);
    // Email: primero el que quedo en la baulera; si no, por orden/contrato/dni/nombre.
    const roomEmail = String(r['tenantEmail'] || '').trim().toLowerCase();
    const roomDni = String(r['tenantDni'] || '').replace(/[^0-9]/g, '');
    const dni = roomDni || (cid ? dniById.get(cid) || '' : '');
    let email = roomEmail;
    if (!email && cid) email = emailById.get(cid) || '';
    if (!email && cn) email = emailByContract.get(cn) || '';
    if (!email && dni) email = emailByDni.get(dni) || '';
    if (!email && name) email = emailByName.get(name.trim().toLowerCase()) || '';
    units.push({ m2, name, email, dni, monthly: Number(r['price']) || 0, code: String(r['space'] || r['name'] || ''), transfer: r['paymentMethod'] === 'transferencia', baja: !!r['bajaProgramada'] || !!r['pagoPendiente'] });
  });
  return units;
}

// Arma targets de UNA medida. usedSub se comparte entre medidas (dedup global).
function computeMeasure(
  subs: MpSubscription[], resMap: Map<string, ResLite>, units: RentedUnit[],
  m2: number, newAmount: number, usedSub: Set<string>, resIdToCode: Map<string, string>,
): { targets: Target[]; noMatch: NoMatch[] } {
  const targets: Target[] = [];
  const noMatch: NoMatch[] = [];
  // "actual" = ULTIMO COBRO REAL (lastCharged). Si nunca se cobro, cae al configurado y marca sinCobro.
  const realAmount = (s: MpSubscription) => (s.lastCharged && s.lastCharged > 0) ? s.lastCharged : s.amount;
  const noCharge = (s: MpSubscription) => !(s.lastCharged && s.lastCharged > 0);

  // 1) Suscripciones del sistema (reservations) con m2 === medida => confiable.
  for (const s of subs) {
    if (!s.id || usedSub.has(s.id)) continue;
    const res = resMap.get(s.id);
    if (res && res.m2 === m2) {
      usedSub.add(s.id);
      targets.push({
        id: s.id, cliente: res.customerName, email: res.customerEmail || s.payerEmail,
        actual: realAmount(s), sinCobro: noCharge(s), configurado: s.amount, desde: s.lastModified || '', nuevo: newAmount, origen: 'sistema', reservationId: res.reservationId, m2,
      });
    }
  }

  // 2) Unidades de esta medida linkeadas a MP. Primero por external_reference (codigo de
  //    baulera; confiable porque MP NO expone el email), y si no, fallback por email.
  // Canonicaliza el codigo de baulera para matchear todos los formatos por igual:
  // "A2-025" = "A2-25" = "A2025" = "A0013" -> normaliza fila + unidad SIN ceros a la izquierda.
  // (MP guarda "A2-25" pero el inventario "A2-025"; sin esto no matcheaban.)
  // canon/codeOf vienen de utils/bauleraCode (fuente única desde el 30/07; eran una copia local acá).
  const byCode = new Map<string, MpSubscription[]>();
  const byEmail = new Map<string, MpSubscription[]>();
  for (const s of subs) {
    if (usedSub.has(s.id) || resMap.has(s.id)) continue; // solo subs libres (no tomadas por el sistema)
    // Código por external_reference; si no lo tiene (ej. guarda el reservationId "MC-XXXX"),
    // se resuelve por la base: reservationId -> baulera. Así matchea igual por CÓDIGO DE BAULERA.
    let c = codeOf(s.externalReference);
    if (!c) { const raw = resIdToCode.get((s.externalReference || '').trim()); if (raw) c = canon(raw); }
    if (c) { if (!byCode.has(c)) byCode.set(c, []); byCode.get(c)!.push(s); }
    const e = s.payerEmail.trim().toLowerCase();
    if (e) { if (!byEmail.has(e)) byEmail.set(e, []); byEmail.get(e)!.push(s); }
  }
  for (const u of units) {
    if (u.m2 !== m2) continue;
    // a) por codigo de baulera (external_reference -> space), robusto a formato con/sin guion
    const c = canon(u.code);
    const codeCands = c ? (byCode.get(c) || []).filter((s) => !usedSub.has(s.id)) : [];
    if (codeCands.length) {
      const pick = codeCands[0];
      usedSub.add(pick.id);
      targets.push({ id: pick.id, cliente: u.name || u.code, email: u.email || pick.payerEmail, actual: realAmount(pick), sinCobro: noCharge(pick), configurado: pick.amount, desde: pick.lastModified || '', nuevo: newAmount, origen: 'mp', reservationId: null, m2, code: u.code });
      continue;
    }
    // b) fallback por email
    const e = emailParaMp(u);
    if (!e) { noMatch.push({ name: u.name || u.code, email: '', dni: u.dni, monthly: u.monthly, motivo: u.transfer ? 'paga por transferencia' : `sin suscripcion MP para baulera ${u.code || '?'} y cliente sin email` }); continue; }
    const cands = (byEmail.get(e) || []).filter((s) => !usedSub.has(s.id));
    if (!cands.length) { noMatch.push({ name: u.name || u.code, email: e, dni: u.dni, monthly: u.monthly, motivo: `sin suscripcion MP (baulera ${u.code || '?'})` }); continue; }
    const pick = (u.monthly > 0 && cands.find((s) => s.amount === u.monthly)) || cands[0];
    usedSub.add(pick.id);
    targets.push({ id: pick.id, cliente: u.name, email: e, actual: realAmount(pick), sinCobro: noCharge(pick), configurado: pick.amount, desde: pick.lastModified || '', nuevo: newAmount, origen: 'mp', reservationId: null, m2, code: u.code });
  }
  return { targets, noMatch };
}

async function applyTarget(t: Target, notify: boolean): Promise<void> {
  await updateSubscriptionAmount(t.id, t.nuevo);
  if (t.reservationId) {
    await db.collection('reservations').doc(t.reservationId).update({ monthly: t.nuevo });
    const orderRef = db.collection('reservationOrders').doc(`order-online-${t.reservationId}`);
    const orderSnap = await orderRef.get();
    if (orderSnap.exists) await orderRef.set({ monthlyPrice: t.nuevo, updatedAt: new Date().toISOString() }, { merge: true });
  }
  // Sincronizar TAMBIÉN storageRooms.price (auditoría integridad 16/07): la ficha de Inventario
  // y el default del cobro manual leen room.price — sin esto quedaban con el precio viejo tras
  // un reprice y el operador podía generar un link de deuda con importe desactualizado.
  try {
    let roomRef: FirebaseFirestore.DocumentReference | null = null;
    if (t.reservationId) {
      const r = await db.collection('reservations').doc(t.reservationId).get();
      const srid = r.exists ? String((r.data() as Record<string, unknown>)['storageRoomId'] || '') : '';
      if (srid) roomRef = db.collection('storageRooms').doc(srid);
    }
    if (!roomRef && t.code) {
      const rs = await db.collection('storageRooms').where('space', '==', t.code).limit(1).get();
      if (!rs.empty) roomRef = rs.docs[0].ref;
    }
    if (roomRef) await roomRef.set({ price: t.nuevo, updatedAt: new Date().toISOString() }, { merge: true });
  } catch (e) { console.warn('[reprice] no se pudo sincronizar storageRooms.price:', e); }
  if (notify) await notifyPriceChange(t.email, t.cliente, t.actual, t.nuevo);
}

async function runTargets(targets: Target[], notify: boolean): Promise<{ actualizados: string[]; errores: Array<{ id: string; error: string }> }> {
  const actualizados: string[] = [];
  const errores: Array<{ id: string; error: string }> = [];
  for (const t of targets) {
    try { await applyTarget(t, notify); actualizados.push(t.id); }
    catch (e) { errores.push({ id: t.id, error: String(e).slice(0, 200) }); }
  }
  return { actualizados, errores };
}

// Los PLANES de MP (mes gratis, preapproval_plan) tienen su PROPIO monto: cambiar las
// suscripciones NO los toca. Sin esto, un link de plan viejo sigue vendiendo al precio
// anterior (hallazgo Lucas 13/07). Actualiza los planes guardados (mpPlans) de esa medida
// en MP y en la base local.
// Actualiza el monto de UN plan en MP + RE-KEYEA su doc de catálogo (mpPlans). La clave embebe el
// MONTO y getOrCreateAlignedPlan reusa el plan por (m2×monto×trial) confiando en la clave SIN
// re-chequear el monto contra MP. Si dejáramos la clave con el monto viejo, una venta posterior a
// ESE monto viejo reusaría este plan que ahora cobra el monto NUEVO → cobro equivocado al cliente.
// Movemos el doc a la clave nueva para mantener el invariante clave↔monto (ver planKey).
async function repriceAndRekeyPlan(
  planId: string, docSnap: FirebaseFirestore.QueryDocumentSnapshot | null, m2n: number, newAmount: number,
): Promise<void> {
  await updatePlanAmount(planId, newAmount);
  invalidatePlansCache(); // el snapshot cacheado de planes quedó con el monto viejo
  if (!docSnap) return;
  const p = docSnap.data() as Record<string, unknown>;
  const q = Number(p['freeTrialQty']) || 0;
  const unit: 'days' | 'months' = p['freeTrialUnit'] === 'days' ? 'days' : 'months';
  // La clave nueva conserva el CÓDIGO de baulera (plan por baulera 30/07): sin esto, un plan
  // por-baulera se re-keyearía a la clave vieja compartida y perdería el aislamiento por baulera.
  const newKey = planKey({
    m2: m2n, amount: newAmount, freeQty: q, freeUnit: unit,
    bauleraCodigo: p['bauleraCodigo'] ? String(p['bauleraCodigo']) : undefined,
    ventaId: p['ventaId'] ? String(p['ventaId']) : undefined, // plan por venta (30/07): conservar el segmento de venta
  });
  if (newKey === docSnap.id) {
    await docSnap.ref.set({ amount: newAmount, updatedAt: new Date().toISOString() }, { merge: true });
    return;
  }
  const dst = db.collection('mpPlans').doc(newKey);
  if ((await dst.get()).exists) {
    // La clave nueva YA está ocupada por otro plan del mismo monto. Antes se borraba este doc igual
    // (el delete era incondicional): el plan seguía vivo en MP pero FUERA del catálogo, así que
    // ningún cambio de tarifa futuro lo volvía a tocar y su link quedaba vendiendo al precio viejo
    // para siempre. Ahora se queda donde está, con el monto nuevo ya aplicado en MP. Su clave no va
    // a matchear ninguna venta nueva (cada venta estrena su plan desde el 30/07), pero sigue siendo
    // alcanzable por el reprice, que barre por el campo m2 y no por la clave.
    await docSnap.ref.set({ amount: newAmount, updatedAt: new Date().toISOString() }, { merge: true });
    return;
  }
  await dst.set({ ...p, amount: newAmount, updatedAt: new Date().toISOString() });
  await docSnap.ref.delete();
}

// Planes cuyo LINK todavía se puede usar = los que tiene apuntados alguna venta que sigue esperando
// el pago. Repreciar un plan sirve para UNA sola cosa: que su link no siga vendiendo al precio
// viejo. Al que ya está suscrito NO lo afecta (a ese le cambia el precio el reprice de
// suscripciones, que es otra cosa). Desde el plan-por-venta (30/07) cada click de Vender estrena su
// plan, así que los planes de ventas ya concretadas o abandonadas son links muertos: nadie los va a
// volver a abrir y repreciarlos era una llamada a MP al pedo por cada venta histórica de esa medida
// — trabajo sin techo dentro de una función que corta a los 60 segundos.
async function planIdsVendibles(): Promise<Set<string>> {
  const snap = await db.collection('reservations')
    .where('paymentMode', '==', 'plan')
    .where('status', '==', 'pending_payment')
    .get();
  const ids = new Set<string>();
  snap.docs.forEach((d) => { const pid = String((d.data() as Record<string, unknown>)['mpPlanId'] || ''); if (pid) ids.add(pid); });
  return ids;
}

async function repricePlans(m2n: number, newAmount: number): Promise<{ planesActualizados: number; planesErrores: Array<{ id: string; error: string }>; planesSalteados: number }> {
  const [snap, vendibles] = await Promise.all([
    db.collection('mpPlans').where('m2', '==', m2n).get(),
    planIdsVendibles(),
  ]);
  let planesActualizados = 0, planesSalteados = 0;
  const planesErrores: Array<{ id: string; error: string }> = [];
  for (const d of snap.docs) {
    const p = d.data() as Record<string, unknown>;
    if (Number(p['amount']) === newAmount) continue; // ya está en el precio nuevo
    // NADA DE RECORTES SILENCIOSOS: los salteados se cuentan y se devuelven.
    if (!vendibles.has(String(p['planId']))) { planesSalteados++; continue; }
    try {
      await repriceAndRekeyPlan(String(p['planId']), d, m2n, newAmount);
      planesActualizados++;
    } catch (e) { planesErrores.push({ id: String(p['planId']), error: String(e).slice(0, 200) }); }
  }
  return { planesActualizados, planesErrores, planesSalteados };
}

// POST /pricing-engine/reprice/:branchId  (una medida)
// body: { m2, newAmount, dryRun (default true), notify }
pricingRouter.post('/reprice/:branchId', verifyToken, requireStaff, async (req: Request, res: Response) => {
  try {
    const branchId = req.params['branchId'];
    const body = req.body as { m2?: number; newAmount?: number; dryRun?: boolean; notify?: boolean };
    const m2n = Number(body.m2);
    const newAmount = Number(body.newAmount);
    const dryRun = body.dryRun !== false;
    const notify = body.notify === true;
    if (!m2n || !(newAmount > 0)) { res.status(400).json({ error: 'm2 y newAmount (>0) requeridos' }); return; }

    const [allSubs, resMap, units, plans, resIdToCode] = await Promise.all([searchSubscriptionsCached(), buildReservationMap(), buildRentedUnits(), searchPlans(), buildResIdToCodeMap()]);
    const subs = allSubs.filter((s) => s.status === 'authorized' || s.status === 'pending');
    const { targets, noMatch } = computeMeasure(subs, resMap, units, m2n, newAmount, new Set<string>(), resIdToCode);
    // Último cobro real + fecha SOLO de las matcheadas (pocas), sin saturar MP.
    const lc = await getLastChargedMap(targets.map((t) => t.id));
    for (const t of targets) { const x = lc.get(t.id); if (x) { if (x.lastCharged > 0) { t.actual = x.lastCharged; t.sinCobro = false; } if (x.lastModified) t.desde = x.lastModified; if (x.lastChargedDate) t.actualFecha = x.lastChargedDate; } }

    if (dryRun) {
      const uMed = units.filter((u) => u.m2 === m2n);
      const byStatus: Record<string, number> = {};
      allSubs.forEach((s) => { byStatus[s.status] = (byStatus[s.status] || 0) + 1; });
      res.json({
        dryRun: true, m2: m2n, newAmount, total: targets.length,
        cambian: targets.filter((t) => t.configurado !== t.nuevo).length,
        yaEnPrecio: targets.filter((t) => t.configurado === t.nuevo).length,
        afectados: targets.map((t) => ({ ...t, cambia: t.configurado !== t.nuevo })), sinMatch: noMatch.length, noMatch,
        debug: {
          ocupadasTotal: units.length,
          unidadesMedida: uMed.length,
          conEmail: uMed.filter((u) => u.email).length,
          emailsMedida: uMed.map((u) => u.email).filter(Boolean).slice(0, 12),
          subsMp: allSubs.length,
          subsActivas: subs.length,
          subsPorEstado: byStatus,
          subsMpEmails: allSubs.map((s) => s.payerEmail).filter(Boolean).slice(0, 12),
          planes: plans.length,
          planesInfo: plans.map((pl) => `${pl.reason || pl.id} (${pl.status})`).slice(0, 6),
        },
      });
      return;
    }
    const { actualizados, errores } = await runTargets(targets.filter((t) => t.configurado !== t.nuevo), notify);
    // También los PLANES de esa medida (los links de "mes gratis" venden al precio del plan).
    const { planesActualizados, planesErrores } = await repricePlans(m2n, newAmount);
    invalidateSubsCache(); // el apply cambió montos → refrescar snapshot en el próximo preview
    await logAudit({
      actor: (req as unknown as { email?: string }).email || 'admin',
      action: 'cambio_valor_suscripciones', entity: 'pricing', entityId: branchId,
      detail: { m2: m2n, newAmount, actualizados: actualizados.length, errores: errores.length, planesActualizados, planesErrores: planesErrores.length, notify },
    });
    res.json({ dryRun: false, m2: m2n, newAmount, actualizados: actualizados.length, errores, planesActualizados, planesErrores });
  } catch (err) {
    console.error('POST /pricing-engine/reprice error:', err);
    res.status(500).json({ error: 'No se pudo actualizar las suscripciones' });
  }
});

// POST /pricing-engine/reprice-all/:branchId  (general, todas las medidas)
// body: { items: [{ m2, newAmount }], dryRun (default true), notify }
pricingRouter.post('/reprice-all/:branchId', verifyToken, requireStaff, async (req: Request, res: Response) => {
  try {
    const branchId = req.params['branchId'];
    const body = req.body as { items?: Array<{ m2?: number; newAmount?: number }>; dryRun?: boolean; notify?: boolean };
    const items = Array.isArray(body.items) ? body.items : [];
    const dryRun = body.dryRun !== false;
    const notify = body.notify === true;
    if (!items.length) { res.status(400).json({ error: 'items requeridos' }); return; }

    const [allSubs, resMap, units, resIdToCode] = await Promise.all([searchSubscriptionsCached(), buildReservationMap(), buildRentedUnits(), buildResIdToCodeMap()]);
    const subs = allSubs.filter((s) => s.status === 'authorized' || s.status === 'pending');
    const usedSub = new Set<string>();
    const targets: Target[] = [];
    const noMatch: NoMatch[] = [];
    for (const it of items) {
      const m2n = Number(it.m2);
      const nn = Number(it.newAmount);
      if (!m2n || !(nn > 0)) continue;
      const r = computeMeasure(subs, resMap, units, m2n, nn, usedSub, resIdToCode);
      for (const t of r.targets) { if (t.configurado !== t.nuevo) targets.push(t); }
      noMatch.push(...r.noMatch);
    }
    // Último cobro real + fecha SOLO de las que cambian (pocas), sin saturar MP.
    const lc = await getLastChargedMap(targets.map((t) => t.id));
    for (const t of targets) { const x = lc.get(t.id); if (x) { if (x.lastCharged > 0) { t.actual = x.lastCharged; t.sinCobro = false; } if (x.lastModified) t.desde = x.lastModified; if (x.lastChargedDate) t.actualFecha = x.lastChargedDate; } }

    if (dryRun) { res.json({ dryRun: true, total: targets.length, afectados: targets, sinMatch: noMatch.length, noMatch }); return; }
    const { actualizados, errores } = await runTargets(targets.filter((t) => t.configurado !== t.nuevo), notify);
    // También los PLANES de cada medida cambiada (los links de "mes gratis" venden al precio del plan).
    let planesActualizados = 0;
    const planesErrores: Array<{ id: string; error: string }> = [];
    for (const it of items) {
      const m2n = Number(it.m2); const nn = Number(it.newAmount);
      if (!m2n || !(nn > 0)) continue;
      const rp = await repricePlans(m2n, nn);
      planesActualizados += rp.planesActualizados; planesErrores.push(...rp.planesErrores);
    }
    invalidateSubsCache(); // el apply cambió montos → refrescar snapshot en el próximo preview
    await logAudit({
      actor: (req as unknown as { email?: string }).email || 'admin',
      action: 'cambio_valor_suscripciones_masivo', entity: 'pricing', entityId: branchId,
      detail: { medidas: items.length, actualizados: actualizados.length, errores: errores.length, planesActualizados, planesErrores: planesErrores.length, notify },
    });
    res.json({ dryRun: false, total: targets.length, actualizados: actualizados.length, errores, planesActualizados, planesErrores });
  } catch (err) {
    console.error('POST /pricing-engine/reprice-all error:', err);
    res.status(500).json({ error: 'No se pudo actualizar las suscripciones' });
  }
});

// ── PLANES DE MP (mes gratis) ────────────────────────────────────────────────
// Los planes (preapproval_plan) tienen su PROPIO monto y su link se comparte a clientes: si la
// tarifa cambió y el plan no, un link viejo vende al precio anterior. El reprice solo los toca
// cuando alguna suscripción cambia ("ya aplicado" bloquea el reintento — hallazgo Lucas 13/07).
// Estos endpoints NO dependen del reprice: VER todos los planes de la cuenta (montos reales de
// MP vs tarifa vigente) y SINCRONIZARLOS de un click. No borra ni cancela ninguno.

function planM2(reason: string, local?: Record<string, unknown> | null): number | null {
  if (local && Number(local['m2']) > 0) return Number(local['m2']);
  const m = String(reason || '').match(/(\d+(?:[.,]\d+)?)\s*m2/i);
  return m ? Number(m[1].replace(',', '.')) : null;
}

// GET /pricing-engine/planes/:branchId — TODOS los planes (incl. viejos/manuales) con monto real
// + QUIÉNES están suscriptos vía plan (la sub nace del plan y trae preapproval_plan_id).
pricingRouter.get('/planes/:branchId', verifyToken, requireStaff, async (req: Request, res: Response) => {
  try {
    const branchId = req.params['branchId'];
    const [mpPlans, localSnap, byM2, allSubs, units] = await Promise.all([
      searchPlans(), db.collection('mpPlans').get(), getPricingByM2(branchId),
      searchSubscriptionsCached(), buildRentedUnits(),
    ]);
    const localByPlanId = new Map<string, Record<string, unknown>>();
    localSnap.forEach((d) => { const p = d.data() as Record<string, unknown>; if (p['planId']) localByPlanId.set(String(p['planId']), p); });
    const planes = mpPlans.map((p) => {
      const local = localByPlanId.get(p.id) || null;
      const m2 = planM2(p.reason, local);
      const tarifa = m2 != null ? recurringFor(byM2, m2, 1) : null;
      return {
        planId: p.id, nombre: p.reason, estado: p.status, m2, trial: p.trial,
        montoMP: p.amount, tarifa,
        desactualizado: p.status === 'active' && tarifa != null && tarifa > 0 && p.amount !== tarifa,
        registrado: !!local, // true = lo creó el sistema (mpPlans); false = plan viejo/manual
        link: p.initPoint || (local ? String(local['initPoint'] || '') : ''),
      };
    });
    // Suscriptos VÍA PLAN: nombre/baulera por el mismo matcheo por código que roster/reprice.
    // canon/codeOf: import de utils/bauleraCode (fuente única desde el 30/07; era una copia local).
    const unitByCode = new Map<string, { code: string; name: string; email: string }>();
    for (const u of units) unitByCode.set(canon(u.code), { code: u.code, name: u.name || '', email: u.email || '' });
    const nombrePlan = new Map(planes.map((p) => [p.planId, p.nombre]));
    const suscriptos = allSubs
      .filter((s) => (s.status === 'authorized' || s.status === 'pending') && s.planId)
      .map((s) => {
        const u = unitByCode.get(codeOf(s.externalReference)) || null;
        return {
          baulera: u ? u.code : (s.externalReference || '—'),
          cliente: u ? u.name : '',
          email: s.payerEmail || (u ? u.email : ''),
          monto: s.amount,
          plan: nombrePlan.get(s.planId || '') || s.planId,
          estado: s.status,
        };
      });
    // Suscripciones SUELTAS: vivas en MP pero que el matcheo (el mismo del roster) no une a
    // ninguna baulera ocupada → duplicadas, huérfanas o de otro negocio. Se listan para poder
    // darlas de baja SIN generar links nuevos (pedido Lucas 13/07).
    const matchables = allSubs.filter((s) => s.status === 'authorized' || s.status === 'pending');
    const byCode2 = new Map<string, MpSubscription[]>();
    const byEmail2 = new Map<string, MpSubscription[]>();
    for (const s of matchables) {
      const c = codeOf(s.externalReference);
      if (c) { if (!byCode2.has(c)) byCode2.set(c, []); byCode2.get(c)!.push(s); }
      const e = (s.payerEmail || '').trim().toLowerCase();
      if (e) { if (!byEmail2.has(e)) byEmail2.set(e, []); byEmail2.get(e)!.push(s); }
    }
    const usadas = new Set<string>();
    for (const u2 of units) {
      const c = canon(u2.code);
      let hit = c ? (byCode2.get(c) || []).find((s) => !usadas.has(s.id)) : undefined;
      if (!hit) { const e = emailParaMp(u2); if (e) hit = (byEmail2.get(e) || []).find((s) => !usadas.has(s.id)); }
      if (hit) usadas.add(hit.id);
    }
    const sueltas = allSubs
      .filter((s) => (s.status === 'authorized' || s.status === 'pending' || s.status === 'paused') && !usadas.has(s.id))
      .map((s) => ({ id: s.id, ref: s.externalReference || '', monto: s.amount, estado: s.status, email: s.payerEmail || '' }));

    res.json({
      total: planes.length,
      desactualizados: planes.filter((x) => x.desactualizado).length,
      planes,
      suscriptosViaPlan: suscriptos.length,
      suscriptos,
      sueltasTotal: sueltas.length,
      sueltas,
    });
  } catch (err) {
    console.error('GET /pricing-engine/planes error:', err);
    res.status(500).json({ error: 'No se pudieron listar los planes' });
  }
});

// POST /pricing-engine/subs/:subId/cancel — dar de BAJA una suscripción vieja/suelta en MP
// SIN generar link nuevo. Corta el cobro en MP y nada más (no toca reservas ni bauleras).
pricingRouter.post('/subs/:subId/cancel', verifyToken, requireStaff, async (req: Request, res: Response) => {
  try {
    const subId = req.params['subId'];
    await cancelSubscription(subId);
    invalidateSubsCache();
    await logAudit({
      actor: (req as unknown as { email?: string }).email || 'admin', via: 'admin',
      action: 'baja_sub_mp_manual', entity: 'subscription', entityId: subId, detail: { motivo: 'baja manual desde Tarifas (sub vieja/suelta)' },
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: 'MP no aceptó cancelar la suscripción', detail: String(err).slice(0, 200) });
  }
});

// POST /pricing-engine/planes/:planId/cancel — cancelar un PLAN viejo: su link muere para
// futuros suscriptos; a los YA suscriptos no los toca.
pricingRouter.post('/planes/:planId/cancel', verifyToken, requireStaff, async (req: Request, res: Response) => {
  try {
    const planId = req.params['planId'];
    await cancelPlan(planId);
    await logAudit({
      actor: (req as unknown as { email?: string }).email || 'admin', via: 'admin',
      action: 'baja_plan_mp', entity: 'plan', entityId: planId, detail: {},
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: 'MP no aceptó cancelar el plan', detail: String(err).slice(0, 200) });
  }
});

// POST /pricing-engine/planes/:branchId/sync — pone TODOS los planes activos al precio de la
// tarifa vigente de su medida (en MP y en el doc local si existe).
pricingRouter.post('/planes/:branchId/sync', verifyToken, requireStaff, async (req: Request, res: Response) => {
  try {
    const branchId = req.params['branchId'];
    const [mpPlans, localSnap, byM2, vendibles] = await Promise.all([
      searchPlans(), db.collection('mpPlans').get(), getPricingByM2(branchId), planIdsVendibles(),
    ]);
    const localDocByPlanId = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
    localSnap.forEach((d) => { const p = d.data() as Record<string, unknown>; if (p['planId']) localDocByPlanId.set(String(p['planId']), d); });
    const actualizados: Array<{ planId: string; nombre: string; de: number; a: number }> = [];
    const errores: Array<{ planId: string; error: string }> = [];
    let sinMedida = 0, yaEnPrecio = 0, salteados = 0;
    for (const p of mpPlans) {
      if (p.status !== 'active') continue;
      const localDoc = localDocByPlanId.get(p.id) || null;
      const m2 = planM2(p.reason, localDoc ? (localDoc.data() as Record<string, unknown>) : null);
      if (m2 == null) { sinMedida++; continue; }
      const tarifa = recurringFor(byM2, m2, 1);
      if (tarifa == null || !(tarifa > 0)) { sinMedida++; continue; }
      if (p.amount === tarifa) { yaEnPrecio++; continue; }
      // Mismo criterio que repricePlans: solo los planes cuyo LINK todavía se puede usar. Sin esto,
      // ahora que searchPlans PAGINA (y ve la cuenta entera, no los primeros 100), el sync haría un
      // PUT a MP por cada plan histórico y se comería los 60s de la función. Los salteados se
      // cuentan y se devuelven — nada de recortes silenciosos.
      if (!vendibles.has(p.id)) { salteados++; continue; }
      try {
        // Re-keyea el doc igual que repricePlans: mantiene el invariante clave↔monto para el reuso.
        await repriceAndRekeyPlan(p.id, localDoc, m2, tarifa);
        actualizados.push({ planId: p.id, nombre: p.reason, de: p.amount, a: tarifa });
      } catch (e) { errores.push({ planId: p.id, error: String(e).slice(0, 200) }); }
    }
    await logAudit({
      actor: (req as unknown as { email?: string }).email || 'admin',
      action: 'sync_planes_mp', entity: 'pricing', entityId: branchId,
      detail: { actualizados: actualizados.length, yaEnPrecio, sinMedida, salteados, errores: errores.length },
    });
    res.json({ actualizados, yaEnPrecio, sinMedida, salteados, errores });
  } catch (err) {
    console.error('POST /pricing-engine/planes/sync error:', err);
    res.status(500).json({ error: 'No se pudieron sincronizar los planes' });
  }
});

// GET /pricing-engine/find-sub?amount=233000&q=A2-032 — busca suscripciones MP activas por
// monto (±5%) o por texto en el external_reference. Para reconciliar altas manuales
// (encontrar el preapprovalId de un cliente que pagó pero quedó sin link).
pricingRouter.get('/find-sub', verifyToken, requireStaff, async (req: Request, res: Response) => {
  try {
    const amount = Number(req.query['amount']) || 0;
    const q = String(req.query['q'] || '').toLowerCase();
    // TODOS los estados (incl. cancelled/paused) para reconciliacion — cada estado en 1 pagina.
    const byStatus = await Promise.all(['authorized', 'pending', 'paused', 'cancelled'].map((st) => searchSubscriptions(st)));
    const subs = byStatus.flat();
    const hits = subs
      .filter((s) => (amount ? Math.abs(s.amount - amount) <= amount * 0.05 : true)
                  && (q ? (s.externalReference || '').toLowerCase().includes(q) : true))
      .map((s) => ({ id: s.id, ref: s.externalReference, amount: s.amount, status: s.status }));
    res.json({ count: hits.length, hits });
  } catch (err) {
    console.error('GET /pricing-engine/find-sub error:', err);
    res.status(500).json({ error: 'No se pudo buscar' });
  }
});

// GET /pricing-engine/roster/:branchId — PADRÓN read-only de todas las bauleras: quién la tiene,
// cómo paga (MP vs efectivo/sin-MP), precio de inventario, monto MP y último cobro real.
// Reusa la MISMA lógica del reprice (buildRentedUnits + matcheo por código de baulera) → NO
// modifica nada (no toca precios ni suscripciones). Solo lee y arma el padrón.
pricingRouter.get('/roster/:branchId', verifyToken, requireStaff, async (_req: Request, res: Response) => {
  try {
    const [allSubs, units, resIdToCode] = await Promise.all([
      searchSubscriptionsCached(), buildRentedUnits(), buildResIdToCodeMap(),
    ]);
    const subs = allSubs.filter((s) => s.status === 'authorized' || s.status === 'pending');
    // Mismo canon/codeOf que computeMeasure (robusto a formatos y ceros a la izquierda).
    // canon/codeOf: import de utils/bauleraCode (fuente única desde el 30/07; era una copia local).
    const byCode = new Map<string, MpSubscription[]>();
    const byEmail = new Map<string, MpSubscription[]>();
    for (const s of subs) {
      let c = codeOf(s.externalReference);
      if (!c) { const raw = resIdToCode.get((s.externalReference || '').trim()); if (raw) c = canon(raw); }
      if (c) { if (!byCode.has(c)) byCode.set(c, []); byCode.get(c)!.push(s); }
      const e = s.payerEmail.trim().toLowerCase();
      if (e) { if (!byEmail.has(e)) byEmail.set(e, []); byEmail.get(e)!.push(s); }
    }
    const used = new Set<string>();
    const ocupadas: Array<Record<string, unknown>> = [];
    for (const u of units) {
      const c = canon(u.code);
      let sub = c ? (byCode.get(c) || []).find((s) => !used.has(s.id)) : undefined;
      if (!sub) { const e = emailParaMp(u); if (e) sub = (byEmail.get(e) || []).find((s) => !used.has(s.id)); }
      if (sub) used.add(sub.id);
      ocupadas.push({
        baulera: u.code, m2: u.m2, cliente: u.name, email: u.email, dni: u.dni,
        metodo: sub ? 'MP' : 'efectivo/sin-MP',
        precioInventario: u.monthly,
        mpConfigurado: sub ? sub.amount : null,
        subId: sub ? sub.id : null,
        ultimoCobro: null as number | null, ultimoCobroFecha: null as string | null,
        configuradoDesde: sub ? (sub.lastModified || null) : null, // fecha del último cambio de la sub (para reconciliar)
      });
    }
    // Último cobro real solo de las que tienen MP.
    const withSub = ocupadas.filter((r) => r['subId']);
    const lc = await getLastChargedMap(withSub.map((r) => String(r['subId'])));
    for (const r of withSub) { const x = lc.get(String(r['subId'])); if (x) { r['ultimoCobro'] = x.lastCharged || null; r['ultimoCobroFecha'] = x.lastChargedDate || null; } }
    // Bauleras NO ocupadas (vacías/anuladas) para completar el padrón.
    const allRooms = await db.collection('storageRooms').get();
    const vacias: Array<Record<string, unknown>> = [];
    allRooms.forEach((d) => { const r = d.data() as Record<string, unknown>; if (r['status'] !== 'occupied') vacias.push({ baulera: String(r['space'] || r['name'] || d.id), m2: Number(r['areaM2']) || 0, status: String(r['status'] || '') }); });
    const conMP = ocupadas.filter((r) => r['metodo'] === 'MP').length;
    res.json({ ocupadasTotal: ocupadas.length, conMP, sinMP: ocupadas.length - conMP, vaciasTotal: vacias.length, ocupadas, vacias });
  } catch (err) {
    console.error('GET /pricing-engine/roster error:', err);
    res.status(500).json({ error: 'No se pudo armar el roster' });
  }
});

// ── MÉTRICAS DEL NEGOCIO (dueño/inversor) ───────────────────────────────────────────────────
// GET /pricing-engine/metricas/:branchId — READ-ONLY. El cuadro de métricas del Dashboard
// (pedido Lucas 26/08): m² totales/ocupados/libres, facturación mensual configurada (MP +
// efectivo), rendimiento por m², potencial de lo libre, techo a tarifa plena y la brecha.
// En pesos y dólares (blue/oficial vía dolarapi.com, best-effort con caché 1h — si no responde,
// el front muestra solo pesos). Mismo matcheo sub↔baulera que roster/reprice. NO modifica nada.
// El front lo muestra SOLO a ADMIN/PROGRAMADOR (números de plata: no es para operadores).
let _dolarCache: { at: number; blue: number | null; oficial: number | null } | null = null;
async function cotizacionDolar(): Promise<{ blue: number | null; oficial: number | null }> {
  const now = Date.now();
  if (_dolarCache && now - _dolarCache.at < 3600_000) return _dolarCache;
  const get = async (tipo: string): Promise<number | null> => {
    try {
      const r = await fetchWithTimeout(`https://dolarapi.com/v1/dolares/${tipo}`, {}, 4000);
      if (!r.ok) return null;
      const d = await r.json() as { venta?: number };
      return Number(d.venta) > 0 ? Number(d.venta) : null;
    } catch { return null; }
  };
  const [blue, oficial] = await Promise.all([get('blue'), get('oficial')]);
  _dolarCache = { at: now, blue, oficial };
  return _dolarCache;
}

pricingRouter.get('/metricas/:branchId', verifyToken, requireStaff, async (req: Request, res: Response) => {
  try {
    const branchId = req.params['branchId'] || 'nordelta';
    const [allSubs, units, resIdToCode, tarifa, roomsSnap, dolar] = await Promise.all([
      searchSubscriptionsCached(), buildRentedUnits(), buildResIdToCodeMap(),
      getPricingByM2(branchId), db.collection('storageRooms').get(), cotizacionDolar(),
    ]);

    // Padrón físico + libres + techo (todo a tarifa vigente).
    let unidades = 0, m2Total = 0, sinMedida = 0, techo = 0;
    let libresUnid = 0, libresM2 = 0, potencialLibres = 0;
    let ocupUnid = 0, ocupM2 = 0, otrasUnid = 0;
    roomsSnap.forEach((d) => {
      const r = d.data() as Record<string, unknown>;
      const m2 = Number(r['areaM2']) || 0;
      unidades++;
      if (!m2) { sinMedida++; return; }
      m2Total += m2;
      const tar = recurringFor(tarifa, m2, 1) || 0;
      techo += tar;
      const st = String(r['status'] || '');
      if (st === 'occupied') { ocupUnid++; ocupM2 += m2; }
      else if (st === 'available') { libresUnid++; libresM2 += m2; potencialLibres += tar; }
      else otrasUnid++; // bloqueadas / reservadas / etc: ni cobran ni se pueden vender hoy
    });

    // Facturación configurada: TODAS las subs vivas de MP (authorized cobra; paused no cobra
    // pero es contrato vivo) + efectivo = ocupadas SIN sub matcheada, al precio de inventario.
    const vivas = allSubs.filter((s) => s.status === 'authorized' || s.status === 'pending' || s.status === 'paused');
    let mpAuthorized = 0, mpPaused = 0, nAuth = 0, nPaused = 0;
    for (const s of vivas) {
      if (s.status === 'authorized') { mpAuthorized += s.amount; nAuth++; }
      else if (s.status === 'paused') { mpPaused += s.amount; nPaused++; }
    }
    const byCode = new Map<string, MpSubscription[]>();
    const byEmail = new Map<string, MpSubscription[]>();
    for (const s of vivas) {
      let c = codeOf(s.externalReference);
      if (!c) { const raw = resIdToCode.get((s.externalReference || '').trim()); if (raw) c = canon(raw); }
      if (c) { if (!byCode.has(c)) byCode.set(c, []); byCode.get(c)!.push(s); }
      const e = s.payerEmail.trim().toLowerCase();
      if (e) { if (!byEmail.has(e)) byEmail.set(e, []); byEmail.get(e)!.push(s); }
    }
    const used = new Set<string>();
    let efectivo = 0, nEfectivo = 0;
    for (const u of units) {
      const c = canon(u.code);
      let sub = c ? (byCode.get(c) || []).find((s) => !used.has(s.id)) : undefined;
      if (!sub) { const e = emailParaMp(u); if (e) sub = (byEmail.get(e) || []).find((s) => !used.has(s.id)); }
      if (sub) { used.add(sub.id); continue; }
      efectivo += u.monthly; nEfectivo++;
    }
    const facturacion = mpAuthorized + mpPaused + efectivo;
    const brechaTotal = techo - facturacion - potencialLibres;

    res.json({
      generado: new Date().toISOString(),
      padron: { unidades, m2: m2Total, sinMedida },
      ocupadas: { unidades: ocupUnid, m2: ocupM2 },
      libres: { unidades: libresUnid, m2: libresM2 },
      otras: otrasUnid,
      facturacion: { mpAuthorized, mpPaused, efectivo, total: facturacion, subsActivas: nAuth, subsPausadas: nPaused, baulerasEfectivo: nEfectivo },
      porM2: {
        realOcupado: ocupM2 > 0 ? Math.round(facturacion / ocupM2) : null,
        tarifaPromedio: m2Total > 0 ? Math.round(techo / m2Total) : null,
        potencialLibre: libresM2 > 0 ? Math.round(potencialLibres / libresM2) : null,
      },
      potencialLibres, techo,
      brecha: { total: techo - facturacion, porLibres: potencialLibres, porPrecios: brechaTotal },
      dolar: (dolar.blue || dolar.oficial) ? { blue: dolar.blue, oficial: dolar.oficial } : null,
    });
  } catch (err) {
    console.error('GET /pricing-engine/metricas error:', err);
    res.status(500).json({ error: 'No se pudieron calcular las métricas' });
  }
});

// GET /pricing-engine/cobros-rechazados/:branchId — READ-ONLY. Bauleras ocupadas cuyo ULTIMO
// intento de cobro en MP salio RECHAZADO (payment 'rejected' o intento en 'recycling' = MP
// reintentando). Regla de negocio: 10 DIAS de plazo para regularizar desde el rechazo ->
// devuelve diasTranscurridos / diasRestantes / vencido. Alimenta el titileo del dashboard e
// Inventario. Estrategia B (pull a MP, mismo matcheo por codigo que el reprice): cubre TODAS
// las suscripciones, incluso las legacy creadas en MP antes de que exista la web (sin reserva).
// El estado se recalcula en cada consulta -> si el cliente paga, deja de figurar solo.
const PLAZO_REGULARIZAR_DIAS = 10;
// Cache 10 min: la consulta hace ~77 llamadas a MP (~30s). El estado "rechazado" no cambia
// minuto a minuto; asi el menu/inventario cargan al toque. ?refresh=1 fuerza recalcular.
let _rechazadosCache: { at: number; data: Record<string, unknown> } | null = null;
// El rebill (reenvío de link de cobro) cancela la sub rechazada → el estado cambió: invalidar
// para que el titileo del inventario/dashboard se limpie sin esperar los 10 min de cache.
export function invalidateRechazadosCache(): void { _rechazadosCache = null; }

// Cruce con DEUDAS (SPEC §5.5): la parte cara (llamadas a MP) se cachea; las DEUDAS se leen
// FRESCAS en cada request. Así, apenas se paga un pago único la baulera deja de titilar, y
// apenas se manda un link la baulera pasa a violeta — sin esperar los 10 min de cache.
async function responderRechazadosConDeudas(res: Response, rechazadosRaw: Array<Record<string, unknown>>, revisadas: number, sinDato: number, cacheado: boolean, deudores: DeudorInventario[] = [], morosidadLeida = false): Promise<void> {
  const [deudas, transferidos] = await Promise.all([debtsByBaulera(), transferPeriodsByBaulera()]);
  const keyOf = (b: unknown) => String(b || '').trim().toUpperCase();
  const vivos = rechazadosRaw
    .filter((r) => { const de = deudas.get(keyOf(r['baulera'])); const per = String(r['fechaRechazo'] || '').slice(0, 7); return !(per && (de?.pagadas.has(per) || transferidos.get(canon(String(r['baulera'] || '')))?.has(per))); })
    .map((r) => ({ ...r, periodo: String(r['fechaRechazo'] || '').slice(0, 7), deudaLinkEnviado: !!deudas.get(keyOf(r['baulera']))?.pendiente }));
  // TODO EL QUE DEBE según el estudio de morosidad (18/12/2026): el aviso de arriba se apaga cuando
  // Mercado Pago pausa la suscripción, justo cuando la deuda queda firme. Los links pagados y las
  // transferencias se miran FRESCOS, así el que paga deja de titilar sin esperar la memoria.
  const rechazados = sumarDeudoresAlRadar(vivos, deudores, {
    pagado: (b, mes) => !!deudas.get(keyOf(b))?.pagadas.has(mes) || !!transferidos.get(canon(b))?.has(mes),
    linkEnviado: (b) => !!deudas.get(keyOf(b))?.pendiente,
  });
  const deudasPendientes: Array<Record<string, unknown>> = [];
  const deudasPagadas: Array<Record<string, unknown>> = [];
  deudas.forEach((estado, baulera) => {
    const p = estado.pendiente;
    // id: lo necesita el botón "Anular deuda" del Inventario (13/08) para apagar un violeta que no corresponde.
    if (p) deudasPendientes.push({ id: p.id, baulera, monto: p.monto, periodo: p.periodo, tipo: p.tipo, desde: p.desde, hasta: p.hasta, sentAt: p.sentAt, sentBy: p.sentBy, initPoint: p.initPoint, cliente: p.cliente, email: p.email });
    // Deudas PAGADAS: quedan ASENTADAS en la ficha ("✓ Pagó deuda") — antes no había rastro visible.
    for (const d of estado.pagadasDetalle) {
      deudasPagadas.push({ baulera, monto: d.monto, periodo: d.periodo, tipo: d.tipo, desde: d.desde, hasta: d.hasta, paidAt: d.paidAt, cliente: d.cliente });
    }
  });
  // GAPS del mes gratis SIN cobrar (proporcional diferido): sin esto, el gap solo se veía si
  // alguien abría la baulera y tocaba "Proporcional" — si nadie se acordaba, esa plata se perdía.
  // Se listan las ventas por plan ACTIVAS con gap calculado, sin link generado y sin pagar
  // (y si tienen fecha de recordatorio, recién desde esa fecha).
  const gapsPendientes: Array<Record<string, unknown>> = [];
  try {
    const hoyIso = new Date().toISOString().slice(0, 10);
    const snap = await db.collection('reservations')
      .where('paymentMode', '==', 'plan').where('status', '==', 'active').get();
    snap.forEach((doc) => {
      const r = doc.data() as Record<string, unknown>;
      if (!(Number(r['gapAmount']) > 0)) return;
      if (r['gapInitPoint'] || r['gapPaidAt']) return; // ya hay link vivo o ya se pagó
      const desde = String(r['gapRecordarDesde'] || '');
      if (desde && hoyIso < desde) return; // recordatorio programado a futuro
      gapsPendientes.push({
        baulera: String(r['bauleraCodigo'] || ''), reservationId: doc.id,
        gapDays: Number(r['gapDays']) || 0, gapAmount: Number(r['gapAmount']) || 0,
        gapDesde: r['gapDesde'] || null, gapHasta: r['gapHasta'] || null,
        cliente: r['customerName'] || null, email: r['customerEmail'] || null,
      });
    });
  } catch (e) { console.warn('[cobros-rechazados] gapsPendientes falló (sigo sin ellos):', e); }
  res.json({ total: rechazados.length, plazoDias: PLAZO_REGULARIZAR_DIAS, revisadas, sinDato, rechazados, deudasPendientes, deudasPagadas, gapsPendientes, cacheado, morosidadLeida });
}
pricingRouter.get('/cobros-rechazados/:branchId', verifyToken, requireStaff, async (req: Request, res: Response) => {
  try {
    if (req.query['refresh'] !== '1' && _rechazadosCache && Date.now() - _rechazadosCache.at < 10 * 60_000) {
      const c = _rechazadosCache.data as { rechazadosRaw: Array<Record<string, unknown>>; revisadas: number; sinDato: number; deudores?: DeudorInventario[]; morosidadLeida?: boolean };
      await responderRechazadosConDeudas(res, c.rechazadosRaw, c.revisadas, c.sinDato, true, c.deudores || [], !!c.morosidadLeida);
      return;
    }
    const [allSubs, units, resIdToCode] = await Promise.all([
      searchSubscriptionsCached(), buildRentedUnits(), buildResIdToCodeMap(),
    ]);
    // Incluye 'paused': MP PAUSA la sub cuando agota los reintentos → antes esas desaparecían
    // del radar de rechazados justo cuando más importaban (hallazgo Lucas 13/07, baulera A1-007).
    const subs = allSubs.filter((s) => s.status === 'authorized' || s.status === 'pending' || s.status === 'paused');
    // Mismo canon/codeOf del reprice (robusto a formatos y ceros a la izquierda).
    // canon/codeOf: import de utils/bauleraCode (fuente única desde el 30/07; era una copia local).
    const byCode = new Map<string, MpSubscription[]>();
    const byEmail = new Map<string, MpSubscription[]>();
    for (const s of subs) {
      let c = codeOf(s.externalReference);
      if (!c) { const raw = resIdToCode.get((s.externalReference || '').trim()); if (raw) c = canon(raw); }
      if (c) { if (!byCode.has(c)) byCode.set(c, []); byCode.get(c)!.push(s); }
      const e = s.payerEmail.trim().toLowerCase();
      if (e) { if (!byEmail.has(e)) byEmail.set(e, []); byEmail.get(e)!.push(s); }
    }
    const used = new Set<string>();
    const matched: Array<{ u: RentedUnit; sub: MpSubscription }> = [];
    for (const u of units) {
      const c = canon(u.code);
      let sub = c ? (byCode.get(c) || []).find((s) => !used.has(s.id)) : undefined;
      if (!sub) { const e = emailParaMp(u); if (e) sub = (byEmail.get(e) || []).find((s) => !used.has(s.id)); }
      if (sub) { used.add(sub.id); matched.push({ u, sub }); }
    }
    // Ultimo intento de cobro SOLO de las matcheadas, en grupos chicos (mismo patron que
    // getLastChargedMap) para no saturar MP.
    const rechazados: Array<Record<string, unknown>> = [];
    let sinDato = 0;
    const CONC = 3;
    for (let i = 0; i < matched.length; i += CONC) {
      await Promise.all(matched.slice(i, i + CONC).map(async ({ u, sub }) => {
        const att = await getLastChargeAttempt(sub.id);
        if (!att) { sinDato++; return; }
        // El estado del INVOICE (authorized_payments) NO alcanza para decidir — se cruza SIEMPRE con
        // los PAGOS reales del período (/v1/payments). Dos casos reales de agosto/2026:
        //  - A1-029: invoice 'rejected' pero el reintento de MP entró el 8 → titilaba ROJO al día.
        //  - A2-010: MP agotó los 4 reintentos (todos rechazados) y dejó el invoice en 'processed'
        //    (= "terminé de intentar", NO "cobré") → el detector lo leía como cobrado y la deudora
        //    NO titilaba. Justo el caso peor (deuda firme) era el invisible.
        // Regla: si el período del último intento tiene un pago APROBADO → al día. Si no lo tiene y
        // el invoice está rechazado/reciclando/procesado → RECHAZADO. Un 'processed' con pago
        // aprobado es el caso normal (cobró bien) y no entra.
        // 1) Si el PAGO del último intento está aprobado (o devuelto): cobrado, al día. Fin.
        //    (16/08: la versión anterior buscaba el pago aprobado en /v1/payments por referencia y,
        //    cuando la referencia del pago no coincidía textualmente, marcaba ROJAS a 17 bauleras
        //    AL DÍA con invoice processed/approved. El estado del pago dentro del invoice es la
        //    fuente más directa y no depende de matchear textos.)
        if (att.payStatus === 'approved' || att.payStatus === 'refunded') return;
        // 2) Pago rechazado, o invoice reciclando/procesado SIN pago aprobado adentro: antes de
        //    marcar, una última chance por los pagos reales del período (caso A1-029: el invoice
        //    quedó en el intento rechazado pero el reintento entró después).
        const perAtt = att.date ? String(att.date).slice(0, 7) : '';
        const cobrado = perAtt ? await findApprovedPaymentForPeriod(sub.externalReference, perAtt) : null;
        if (cobrado) return;
        const rechazado = att.payStatus === 'rejected' || att.status === 'recycling' || att.status === 'processed';
        if (!rechazado) return;
        const t = att.date ? Date.parse(att.date) : NaN;
        const dias = Number.isFinite(t) ? Math.floor((Date.now() - t) / 86400000) : null;
        rechazados.push({
          baulera: u.code, m2: u.m2, cliente: u.name, email: u.email,
          subId: sub.id, monto: att.amount || sub.amount,
          fechaRechazo: att.date ? att.date.slice(0, 10) : '',
          diasTranscurridos: dias,
          diasRestantes: dias == null ? null : Math.max(0, PLAZO_REGULARIZAR_DIAS - dias),
          vencido: dias != null && dias > PLAZO_REGULARIZAR_DIAS,
          mpEstado: att.status, mpDetalle: att.payDetail, reintentos: att.retries ?? null,
        });
      }));
    }
    rechazados.sort((a, b) => String(a['baulera']).localeCompare(String(b['baulera'])));
    // Los que deben según Morosidad. Si esa lectura falla o queda incompleta, NO se marca con ella
    // (mejor no titilar que titilar mal): el radar sigue con lo de siempre y lo avisa.
    let deudores: DeudorInventario[] = []; let morosidadLeida = false;
    try { const m = await deudoresParaInventario(hoyAR()); if (m.completo) { deudores = m.deudores; morosidadLeida = true; } }
    catch (e) { console.warn('[cobros-rechazados] no se pudo leer la morosidad (sigo sin ella):', e instanceof Error ? e.message : e); }
    _rechazadosCache = { at: Date.now(), data: { rechazadosRaw: rechazados, revisadas: matched.length, sinDato, deudores, morosidadLeida } };
    await responderRechazadosConDeudas(res, rechazados, matched.length, sinDato, false, deudores, morosidadLeida);
  } catch (err) {
    console.error('GET /pricing-engine/cobros-rechazados error:', err);
    res.status(500).json({ error: 'No se pudo consultar los cobros rechazados' });
  }
});
