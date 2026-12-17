import { Router, Response } from 'express';
import { requireAuth } from '../../middleware/requireAuth';
import { db, storage } from '../../config/firebase';
import * as admin from 'firebase-admin';
import * as crypto from 'crypto';
import { assignRoomForReservation, holdRoomForReservation } from '../../services/assignment.service';
import { getReservation, createReservation, updateReservation, getReservationByMpPreapprovalId, getReservationByBauleraCodigo } from '../../models/reservation.model';
import { createSubscription, createCheckoutPreference, createDebtPreference, cancelSubscription, cancelPlan, expirePreference, getSubscriptionStatus, invalidateSubsCache, searchSubscriptionsCached, searchPlans, invalidatePlansCache, getPreapprovalDetail, setPreapprovalExternalReference, updateSubscriptionAmount, findApprovedPaymentForPeriod, getChargeHistory, searchPausedSubscriptionsCached, MpSubscription } from '../../services/mercadopago.service';
import { historialDeDebitos } from '../../services/morosidad.service';
import { getOrCreateAlignedPlan } from '../../services/planCatalog.service';
import { resolveSaleUid, customerNormFields } from '../../services/customerMatch.service';
import { createDebt, DebtTipo, getPendingDebtByBaulera, getDebt, anularDebt, debtsByBaulera } from '../../services/debts.service';
import { invalidateRechazadosCache } from './pricing';
import { getPricingByM2, recurringFor } from '../../services/pricing.service';
import { registerTransfer, voidTransfer, validarTransferencia, mesesDesde, esMes, hoyAR, transferPeriodsByBaulera, TransferError } from '../../services/transfer.service';
import { desanexarInquilinoDeBaulera, programarBaja } from '../../services/bajas.service';
import { vencerLinks, venceLink } from '../../services/vencimientoLinks.service';
import { registrarBajaSinFrenar } from '../../services/registroBajas.service';
import { calcularDeuda, loadTablas } from '../../services/deudaCompleta.service';
import { generateReservationId } from '../../utils/generateId';
import { logAudit } from '../../services/audit.service';
import { canon, codeOf, codigoDeRef } from '../../utils/bauleraCode'; // criterio ÚNICO de igualdad de código (unificación 30/07)
import { sendActivationEmail, sendRebillEmail } from '../../services/customerAuth.service';

export const adminReservationsRouter = Router();

// GET /admin/reservations — lista todas las reservas (MP + manuales)
//
// BUSCADOR SOBRE TODO EL PADRÓN (fix 06/08): el filtro de búsqueda es en memoria (substring: no es
// indexable en Firestore), pero antes se aplicaba SOBRE LA PÁGINA YA RECORTADA — o sea, buscaba solo
// dentro de las `limit` más nuevas. Caso real: la reserva de A2-042 (Marcelo Rivas, 16/07, activa y
// sin sub vinculada) no aparecía ni listada ni buscándola por nombre, así que no había forma de
// llegar al botón "Vincular MP". Ahora, CUANDO HAY BÚSQUEDA, se escanea todo el padrón (tope de
// seguridad) y recién después se recorta. Sin búsqueda, se mantiene la paginación de siempre.
const SEARCH_SCAN_CAP = 3000;
adminReservationsRouter.get('/', requireAuth, async (req, res: Response) => {
  try {
    const limit  = parseInt(req.query['limit']  as string) || 50;
    const status = req.query['status'] as string | undefined;
    const search = (req.query['search'] as string || '').toLowerCase();
    await vencerLinks().catch((e) => console.error('[links-48h] vencimiento falló:', e));

    let query: admin.firestore.Query = db.collection('reservations')
      .orderBy('createdAt', 'desc');

    if (status) query = query.where('status', '==', status);

    const snap = await query.limit(search ? SEARCH_SCAN_CAP : limit).get();

    let docs = snap.docs.map(d => {
      const data = d.data();
      return {
        id:                   d.id,
        status:               data['status'],
        mpSubscriptionStatus: data['mpSubscriptionStatus'],
        mpPreapprovalId:      data['mpPreapprovalId'],
        // Cliente
        customerName:  data['customerName']  || '',
        customerEmail: data['customerEmail'] || '',
        customerPhone: data['customerPhone'] || '',
        customerDni:   data['customerDni']   || '',
        userUid:       data['userUid']       || '',
        // Reserva
        sucursalId:   data['sucursalId'],
        category:     data['category'],
        m2:           data['m2'],
        monthly:      data['monthly'],
        firstMonth:   data['firstMonth'],
        startDate:    data['startDate'],
        duration:     data['duration'],
        addons:       data['addons'] || [],
        // Adicionales ya entregados/coordinados: { lock: { at, by }, ... } (16/12/2026)
        addonsEntregados: data['addonsEntregados'] || {},
        promosApplied: data['promosApplied'] || [],
        storageRoomId: data['storageRoomId'] || null,
        bauleraCodigo: data['bauleraCodigo'] || null,
        heldUntil:    data['heldUntil'] || null,
        source:       data['source'] || 'online',
        // Face ID: para que Ventas en curso muestre "alta pendiente" y el botón de alta
        faceEnrollStatus: data['faceEnrollStatus'] || 'not_started',
        paymentMode:  data['paymentMode'] || 'subscription',
        rebillAt:     data['rebillAt'] || null, // recobro: cuándo se le envió link (para titilar violeta en el plano)
        // Tope de 48 h: cuándo se cae el link si no se paga (solo ventas pendientes que no son recobro).
        linkVence:    data['status'] === 'pending_payment' && !data['rebillAt'] && data['createdAt']?.toMillis ? venceLink(data['createdAt'].toMillis()) : null,
        // Timestamps
        createdAt: data['createdAt']?.toDate?.()?.toISOString() || null,
        cancelledAt: data['cancelledAt']?.toDate?.()?.toISOString() || null,
      };
    });

    // Filtro de búsqueda en memoria (nombre, email, id, DNI, teléfono, CÓDIGO DE BAULERA). El
    // DNI/teléfono se comparan también SOLO por dígitos → "12345678" encuentra "12.345.678" y un
    // teléfono con/sin prefijo. El código de baulera se compara canonizado (criterio único), así que
    // "A2-42", "A2-042" y "a2042" encuentran la misma baulera — es como el operador la busca.
    if (search) {
      const searchDigits = search.replace(/\D/g, '');
      const searchCode = canon(search);
      docs = docs.filter(r =>
        r.id.toLowerCase().includes(search) ||
        r.customerName.toLowerCase().includes(search) ||
        r.customerEmail.toLowerCase().includes(search) ||
        r.customerDni.toLowerCase().includes(search) ||
        r.customerPhone.toLowerCase().includes(search) ||
        String(r.bauleraCodigo || '').toLowerCase().includes(search) ||
        (!!searchCode && !!r.bauleraCodigo && canon(String(r.bauleraCodigo)) === searchCode) ||
        (searchDigits.length >= 3 && (
          String(r.customerDni).replace(/\D/g, '').includes(searchDigits) ||
          String(r.customerPhone).replace(/\D/g, '').includes(searchDigits)
        ))
      );
    }

    // El recorte va DESPUÉS del filtro: si se recortara antes, buscar sería buscar solo en la 1ª página.
    const total = docs.length;
    if (search && docs.length > limit) docs = docs.slice(0, limit);

    res.json({
      data:  docs,
      total,
    });
  } catch (err) {
    console.error('Error listing reservations:', err);
    res.status(500).json({ error: 'Could not list reservations' });
  }
});

// GET /admin/reservations/:id
adminReservationsRouter.get('/:id', requireAuth, async (req, res: Response) => {
  try {
    const snap = await db.collection('reservations').doc(req.params.id).get();
    if (!snap.exists) { res.status(404).json({ error: 'Not found' }); return; }
    const d = snap.data()!;
    res.json({
      id: snap.id,
      ...d,
      createdAt:   d['createdAt']?.toDate?.()?.toISOString()   || null,
      cancelledAt: d['cancelledAt']?.toDate?.()?.toISOString() || null,
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not get reservation' });
  }
});

// POST /admin/reservations/sell — VENTA MANUAL: crea reserva + link de pago MP
// Recibe cliente + baulera + desde/hasta + meses promo + descuento.
adminReservationsRouter.post('/sell', requireAuth, async (req, res: Response) => {
  try {
    const {
      sucursalId = 'nordelta', category = 'Baulera', m2,
      storageRoomId, bauleraCodigo,
      name = '', email = '', phone = '', dni = '',
      startDate, endDate, durationMonths,
      promoMonths = 0, discountPct = 0, priceOverride,
    } = req.body || {};

    if (!email) { res.status(400).json({ error: 'Falta el email del cliente' }); return; }
    if (!m2)    { res.status(400).json({ error: 'Falta la medida (m2)' }); return; }

    // Duración en meses: explícita o calculada desde fechas
    let duration = Number(durationMonths) || 0;
    if (!duration && startDate && endDate) {
      const d1 = new Date(startDate).getTime();
      const d2 = new Date(endDate).getTime();
      if (d2 > d1) duration = Math.max(1, Math.round((d2 - d1) / (1000 * 60 * 60 * 24 * 30)));
    }
    if (!duration) duration = 1;

    // Precio: override manual del admin si viene; si no, la tarifa por medida (con dto 12m)
    const byM2 = await getPricingByM2(sucursalId);
    let monthlyNum = Number(priceOverride) > 0
      ? Number(priceOverride)
      : (recurringFor(byM2, Number(m2), duration) ?? 0);
    if (!(monthlyNum > 0)) {
      res.status(400).json({ error: `No hay precio cargado para ${m2}m². Cargalo en Tarifas o poné un precio manual.` });
      return;
    }

    // Descuento manual (%)
    const disc = Number(discountPct) || 0;
    if (disc > 0) monthlyNum = Math.round(monthlyNum * (1 - disc / 100));

    const id = generateReservationId();
    // MACHEO REFORZADO: reusa la identidad del cliente si ya existe (DNI→email→tel); si no, fallback por mail.
    const uid = await resolveSaleUid({ dni, email, phone });

    // Reservar (hold) la baulera 20 min antes de cobrar (evita doble venta y asegura la correcta)
    // Venta MANUAL → hold INDEFINIDO (31/07): la baulera queda tomada hasta el "Dar de baja" de
    // Ventas en curso. Nunca dos links vivos de la misma baulera.
    const hold = await holdRoomForReservation({ reservationId: id, branchId: sucursalId, m2: Number(m2), targetRoomId: storageRoomId || undefined, indefinido: true });
    if (!hold.ok) {
      res.status(409).json({ error: hold.reason === 'sin_stock' ? `Sin stock de ${m2}m2. Ofrece otra medida.` : 'No se pudo reservar la baulera', code: hold.reason, alternativasByM2: hold.alternativasByM2 || {} });
      return;
    }

    // SPEC cobros-alineados (Regla A): venta manual por LINK DE PLAN alineado al 1° con
    // proporcional (la sub directa ignora billing_day — spike 13/07). El webhook (rama planes)
    // casa la sub por planId + email y estampa el código de baulera.
    let planId: string;
    let initPoint: string;
    if (process.env.FUNCTIONS_EMULATOR === 'true') {
      planId = `emu-plan-${id}`;
      initPoint = `https://www.mercadopago.com.ar/subscriptions/emulator-demo?ref=${id}`;
    } else {
      ({ planId, initPoint } = await getOrCreateAlignedPlan({
        m2: Number(m2),
        amount: monthlyNum,
        freeQty: Number(promoMonths) || 0,
        freeUnit: 'months',
        bauleraCodigo: hold.bauleraCodigo || bauleraCodigo || undefined, // plan por baulera (30/07)
        ventaId: id,                                                    // plan por VENTA (30/07): cada click de Vender estrena plan+link
      }));
    }

    await createReservation({
      id,
      userUid: uid,
      sucursalId,
      category,
      m2: Number(m2),
      monthly: monthlyNum,
      firstMonth: Number(promoMonths) > 0 ? 0 : monthlyNum,
      startDate: startDate || new Date().toISOString().slice(0, 10),
      duration,
      addons: [],
      promosApplied: [],
      status: 'pending_payment',
      mpPreapprovalId: '',       // se estampa cuando el cliente autoriza (webhook, rama planes)
      mpPlanId: planId,
      paymentMode: 'plan',
      mpInitPoint: initPoint,
      mpSubscriptionStatus: 'pending',
      faceEnrollStatus: 'not_started',
      faceEnrollAttempts: 0,
      customerName: name || undefined,
      customerEmail: email || undefined,
      customerPhone: phone || undefined,
      customerDni: dni || undefined,
      ...customerNormFields({ email, dni, phone }),
      storageRoomId: hold.roomId,
      // extras (se persisten por spread)
      bauleraCodigo: hold.bauleraCodigo || bauleraCodigo || undefined,
      endDate: endDate || undefined,
      promoMonths: Number(promoMonths) || 0,
      discountPct: disc,
      source: 'manual_admin',
    } as any);

    await logAudit({
      actor: (req as any).email || (req as any).uid || 'admin',
      via: (req.body?.via as string) || 'admin',
      action: 'link_generado',
      entity: 'reservation',
      entityId: id,
      branchId: sucursalId,
      detail: { cliente: name, email, baulera: hold.bauleraCodigo, m2: Number(m2), monthly: monthlyNum, heldUntil: hold.heldUntil, promoMonths: Number(promoMonths) || 0, discountPct: disc },
    });
    res.status(201).json({ reservationId: id, initPoint, planId, preapprovalId: null, monthly: monthlyNum, duration, alineado: 'billing_day=1 + proporcional' });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('POST /admin/reservations/sell error:', err);
    res.status(500).json({ error: 'No se pudo generar la venta', detail: message });
  }
});

// POST /admin/reservations/sell-onetime — VENTA PAGO ÚNICO: el cliente paga N meses DE UNA
// (Checkout Pro, 1 solo cobro, sin recurrencia). RUTA SEPARADA de /sell (suscripción) y
// /sell-plan (mes gratis) para que las vías NO se crucen. Vence en endDate (aviso manual).
adminReservationsRouter.post('/sell-onetime', requireAuth, async (req, res: Response) => {
  try {
    const {
      sucursalId = 'nordelta', category = 'Baulera', m2, storageRoomId, bauleraCodigo,
      name = '', email = '', phone = '', dni = '', startDate, durationMonths, discountPct = 0, priceOverride,
    } = req.body || {};
    if (!email) { res.status(400).json({ error: 'Falta el email del cliente' }); return; }
    if (!m2)    { res.status(400).json({ error: 'Falta la medida (m2)' }); return; }
    const months = Math.max(1, Number(durationMonths) || 6);

    // Mismo cálculo de mensualidad que /sell (12+ meses aplica el descuento anual de la tarifa)
    const byM2 = await getPricingByM2(sucursalId);
    let monthlyNum = Number(priceOverride) > 0 ? Number(priceOverride) : (recurringFor(byM2, Number(m2), months) ?? 0);
    if (!(monthlyNum > 0)) { res.status(400).json({ error: `No hay precio cargado para ${m2}m². Cargalo en Tarifas o poné un precio manual.` }); return; }
    const disc = Number(discountPct) || 0;
    if (disc > 0) monthlyNum = Math.round(monthlyNum * (1 - disc / 100));
    const total = monthlyNum * months;

    const id = generateReservationId();
    // MACHEO REFORZADO: reusa la identidad del cliente si ya existe (DNI→email→tel); si no, fallback por mail.
    const uid = await resolveSaleUid({ dni, email, phone });

    // Venta MANUAL → hold INDEFINIDO (31/07): la baulera queda tomada hasta el "Dar de baja" de
    // Ventas en curso. Nunca dos links vivos de la misma baulera.
    const hold = await holdRoomForReservation({ reservationId: id, branchId: sucursalId, m2: Number(m2), targetRoomId: storageRoomId || undefined, indefinido: true });
    if (!hold.ok) {
      res.status(409).json({ error: hold.reason === 'sin_stock' ? `Sin stock de ${m2}m2. Ofrece otra medida.` : 'No se pudo reservar la baulera', code: hold.reason, alternativasByM2: hold.alternativasByM2 || {} });
      return;
    }
    const codigo = hold.bauleraCodigo || bauleraCodigo || '';

    let preferenceId: string; let initPoint: string;
    if (process.env.FUNCTIONS_EMULATOR === 'true') {
      preferenceId = `emu-pref-${id}`;
      initPoint = `https://www.mercadopago.com.ar/checkout/emulator-demo?ref=${id}`;
    } else {
      ({ preferenceId, initPoint } = await createCheckoutPreference({
        reservationId: id,
        title: `Mi Container Baulera ${codigo || `${m2}m2`} — ${months} meses`,
        amount: total,
        email: String(email),
        backUrl: 'https://micontainer.com/#/portal',
        bauleraCodigo: codigo || undefined,
      }));
    }

    const start = startDate || new Date().toISOString().slice(0, 10);
    const end = (() => { const d = new Date(`${start}T12:00:00`); d.setMonth(d.getMonth() + months); return d.toISOString().slice(0, 10); })();

    await createReservation({
      id, userUid: uid, sucursalId, category, m2: Number(m2),
      monthly: monthlyNum, firstMonth: total,
      startDate: start, duration: months,
      addons: [], promosApplied: [],
      status: 'pending_payment',
      mpInitPoint: initPoint, mpSubscriptionStatus: 'pending',
      faceEnrollStatus: 'not_started', faceEnrollAttempts: 0,
      customerName: name || undefined, customerEmail: email || undefined,
      customerPhone: phone || undefined, customerDni: dni || undefined,
      ...customerNormFields({ email, dni, phone }),
      storageRoomId: hold.roomId,
      bauleraCodigo: codigo || undefined,
      endDate: end,
      paymentMode: 'onetime', paidMonths: months, mpPreferenceId: preferenceId,
      discountPct: disc,
      source: 'manual_admin',
    } as any);

    await logAudit({
      actor: (req as any).email || (req as any).uid || 'admin',
      via: (req.body?.via as string) || 'admin',
      action: 'link_generado_pago_unico',
      entity: 'reservation', entityId: id, branchId: sucursalId,
      detail: { cliente: name, email, baulera: codigo || null, m2: Number(m2), meses: months, mensual: monthlyNum, total, vence: end },
    });
    res.status(201).json({ reservationId: id, initPoint, monthly: monthlyNum, total, duration: months, paymentMode: 'onetime', endDate: end });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('POST /admin/reservations/sell-onetime error:', err);
    res.status(500).json({ error: 'No se pudo generar el link de pago único', detail: message });
  }
});

// POST /admin/reservations/sell-transfer — VENTA POR TRANSFERENCIA: la plata ya entró al banco (lo
// verifica una persona), no se crea nada en Mercado Pago. Todo o nada: si la baulera no se puede
// asignar, se anula la transferencia, se suelta la baulera y la reserva queda cancelada.
// `opId` (lo manda la pantalla) evita que un doble clic registre dos ventas.
adminReservationsRouter.post('/sell-transfer', requireAuth, async (req, res: Response) => {
  const b = (req.body || {}) as Record<string, unknown>;
  const actor = String((req as unknown as { email?: string }).email || 'admin');
  try {
    const sucursalId = String(b['sucursalId'] || 'nordelta');
    const m2 = Number(b['m2']);
    const name = String(b['name'] || '').trim();
    const email = String(b['email'] || '').trim().toLowerCase();
    const phone = String(b['phone'] || '').trim();
    const dni = String(b['dni'] || '').trim();
    const opId = String(b['opId'] || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 60);
    const months = Math.round(Number(b['durationMonths']) || 1);
    const primerMes = String(b['firstPeriod'] || '');
    const amount = Number(b['amount']);
    const paidOn = String(b['paidOn'] || '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { res.status(400).json({ error: 'El email del cliente no es válido' }); return; }
    if (!(m2 > 0)) { res.status(400).json({ error: 'Falta la medida (m2)' }); return; }
    if (!esMes(primerMes) || !(months >= 1 && months <= 24)) { res.status(400).json({ error: 'Elegí qué meses cubre (entre 1 y 24)' }); return; }
    const periods = mesesDesde(primerMes, months);
    validarTransferencia({ amount, paidOn, periods });

    const byM2 = await getPricingByM2(sucursalId);
    let monthly = Number(b['priceOverride']) > 0 ? Number(b['priceOverride']) : (recurringFor(byM2, m2, months) ?? 0);
    if (!(monthly > 0)) { res.status(400).json({ error: `No hay precio cargado para ${m2}m². Cargalo en Tarifas o poné un precio manual.` }); return; }
    const disc = Number(b['discountPct']) || 0;
    if (disc > 0) monthly = Math.round(monthly * (1 - disc / 100));
    const esperado = monthly * months;
    if (Math.abs(esperado - amount) > 1 && b['confirmar'] !== true) {
      res.status(409).json({ code: 'confirmar', avisos: [`El importe es $${amount.toLocaleString('es-AR')} y lo esperado es $${esperado.toLocaleString('es-AR')} (${months} ${months === 1 ? 'mes' : 'meses'}).`], error: 'Confirmá el importe' });
      return;
    }

    if (opId) {
      try { await db.collection('saleOps').doc(opId).create({ at: new Date().toISOString(), actor }); }
      catch { res.status(409).json({ code: 'repetida', error: 'Esta venta ya se registró. Revisala en Ventas en curso.' }); return; }
    }
    const soltarOp = async () => { if (opId) await db.collection('saleOps').doc(opId).delete().catch(() => {}); };

    const id = generateReservationId();
    const uid = await resolveSaleUid({ dni, email, phone });
    const hold = await holdRoomForReservation({ reservationId: id, branchId: sucursalId, m2, targetRoomId: b['storageRoomId'] ? String(b['storageRoomId']) : undefined, indefinido: true });
    if (!hold.ok || !hold.roomId) {
      await soltarOp();
      res.status(409).json({ code: hold.reason, error: hold.reason === 'sin_stock' ? `Sin stock de ${m2}m2. Ofrecé otra medida.` : 'No se pudo reservar la baulera' });
      return;
    }
    // Si se pidió una baulera puntual y ya no está libre, el hold toma otra: en una venta cobrada no
    // se cambia de baulera sin avisar.
    const pedida = b['storageRoomId'] ? String(b['storageRoomId']) : '';
    const roomId = hold.roomId;
    // Solo suelta la baulera si sigue en el hold de ESTA venta (nunca una ya ocupada).
    const soltarHold = () => db.runTransaction(async (tx) => {
      const ref = db.collection('storageRooms').doc(roomId);
      const r = (await tx.get(ref)).data() as Record<string, unknown> | undefined;
      if (r?.status !== 'reserved' || r?.heldByReservationId !== id) return;
      tx.update(ref, { status: 'available', heldUntil: null, heldByReservationId: null, holdIndefinido: null, paymentMethod: null, updatedAt: new Date().toISOString() });
    });
    if (pedida && pedida !== roomId) {
      await soltarHold(); await soltarOp();
      res.status(409).json({ code: 'ocupada', error: 'Esa baulera ya no está libre. Elegí otra.' });
      return;
    }

    let transferId = '';
    try {
      await createReservation({
        id, userUid: uid, sucursalId, category: 'Baulera', m2,
        monthly, firstMonth: amount, startDate: paidOn, duration: months,
        addons: [], promosApplied: [],
        status: 'pending_payment', mpSubscriptionStatus: 'pending',
        faceEnrollStatus: 'not_started', faceEnrollAttempts: 0,
        customerName: name || undefined, customerEmail: email, customerPhone: phone || undefined, customerDni: dni || undefined,
        ...customerNormFields({ email, dni, phone }),
        storageRoomId: roomId, bauleraCodigo: hold.bauleraCodigo || undefined,
        paymentMode: 'transfer', paidMonths: months, discountPct: disc, source: 'manual_admin',
      } as any);
      const t = await registerTransfer({ roomId, amount, paidOn, periods, receipt: b['receipt'] ? String(b['receipt']) : null, actor, markRoom: true, reservationId: id, customerName: name || email, userUid: uid });
      transferId = t.id;
      const reservation = await getReservation(id);
      const asignada = reservation ? await assignRoomForReservation(reservation, roomId, 'transfer') : null;
      if (!asignada) throw new Error('no se pudo asignar la baulera');
    } catch (e) {
      console.error('[sell-transfer] se deshace la venta:', e);
      if (transferId) await voidTransfer(transferId, 'sistema', 'venta no completada').catch((x) => console.error('[sell-transfer] anular', x));
      await soltarHold().catch((x) => console.error('[sell-transfer] hold', x));
      await db.collection('reservations').doc(id).set({ status: 'cancelled', mpSubscriptionStatus: 'cancelled', cancelledAt: admin.firestore.Timestamp.now(), cancelledBy: 'sistema (venta no completada)', bajaGestionada: true }, { merge: true }).catch(() => {});
      await soltarOp();
      throw e;
    }
    // Desde acá la venta es válida: la baulera está ocupada y el pago registrado.
    try { await updateReservation(id, { status: 'active' }); }
    catch (e) {
      console.error('[sell-transfer] venta registrada pero no se pudo activar la reserva', id, e);
      await logAudit({ actor: 'sistema', action: 'VENTA_TRANSFERENCIA_SIN_ACTIVAR', entity: 'reservation', entityId: id, branchId: sucursalId, detail: { baulera: hold.bauleraCodigo || null, transferId } });
      res.status(500).json({ error: `La venta de ${hold.bauleraCodigo || 'la baulera'} y el pago quedaron registrados, pero la reserva figura pendiente. No la cargues de nuevo.` });
      return;
    }
    await logAudit({
      actor, action: 'venta_transferencia', entity: 'reservation', entityId: id, branchId: sucursalId,
      detail: { cliente: name, email, baulera: hold.bauleraCodigo || null, m2, meses: periods, mensual: monthly, importe: amount, fecha: paidOn, transferId },
    });
    if (process.env.FUNCTIONS_EMULATOR !== 'true') {
      try { await sendActivationEmail(email, name); } catch (e) { console.warn('[sell-transfer] activation email fail', e); }
    }
    res.status(201).json({ reservationId: id, bauleraCodigo: hold.bauleraCodigo, monthly, duration: months, total: amount, paymentMode: 'transfer' });
  } catch (err) {
    if (err instanceof TransferError) { res.status(err.code === 'invalido' ? 400 : 409).json({ code: err.code, error: err.message }); return; }
    console.error('POST /admin/reservations/sell-transfer error:', err);
    res.status(500).json({ error: 'No se pudo registrar la venta. No quedó nada cargado.' });
  }
});

// POST /admin/reservations/sell-plan — VENTA CON MES GRATIS: usa un PLAN de MP (free_trial)
// y devuelve el LINK DEL PLAN (el cliente carga la tarjeta en MP; $0 hoy, 1er débito al mes).
// El plan se crea 1 vez por medida y se reusa. Cuando el cliente se suscribe, el webhook casa
// la sub con esta venta pendiente (por planId) y le estampa el código de baulera.
adminReservationsRouter.post('/sell-plan', requireAuth, async (req, res: Response) => {
  try {
    const {
      sucursalId = 'nordelta', category = 'Baulera', m2, storageRoomId, bauleraCodigo,
      name = '', email = '', phone = '', dni = '', startDate, durationMonths, promoMonths, promoUnit, discountPct = 0, priceOverride,
    } = req.body || {};
    if (!email) { res.status(400).json({ error: 'Falta el email del cliente' }); return; }
    if (!m2)    { res.status(400).json({ error: 'Falta la medida (m2)' }); return; }
    // Período gratis PERSONALIZABLE (promos específicas): cantidad + unidad (días o meses).
    const freeQty = Math.max(1, Number(promoMonths) || 1);
    const freeUnit: 'days' | 'months' = promoUnit === 'days' ? 'days' : 'months';

    const byM2 = await getPricingByM2(sucursalId);
    let monthlyNum = Number(priceOverride) > 0 ? Number(priceOverride) : (recurringFor(byM2, Number(m2), Number(durationMonths) || 1) ?? 0);
    if (!(monthlyNum > 0)) { res.status(400).json({ error: `No hay precio cargado para ${m2}m². Cargalo en Tarifas o poné un precio manual.` }); return; }
    const disc = Number(discountPct) || 0;
    if (disc > 0) monthlyNum = Math.round(monthlyNum * (1 - disc / 100));

    // MODELO DEL MES GRATIS (cambio Lucas 31/07 — el proporcional lo cobra MP, no un segundo link):
    //   1) El período GRATIS arranca HOY MISMO y dura lo elegido (N días o N meses).
    //   2) Al terminar el trial, MP cobra SOLO EL PROPORCIONAL de los días que faltan hasta el 1°.
    //      Es el comportamiento NATIVO de MP con billing_day=1 + billing_day_proportional=true.
    //   3) Del 1° siguiente en adelante, mes completo SIEMPRE el 1°.
    //   Ej: venta 31/07 con 15 días gratis → gratis 31/07→15/08 → MP cobra el proporcional del
    //   15/08 al 1/09 → 1/09 y todos los 1°, mes completo.
    //   ANTES (modelo 14/07) los días de entrada se cobraban con un SEGUNDO LINK de pago único
    //   ("gap") y el plan iba con proportional=false para no cobrar dos veces lo mismo. Ese segundo
    //   link YA NO SE GENERA. Los gaps pendientes de ventas ANTERIORES se siguen cobrando con el
    //   botón Proporcional de Inventario: esa plata no se pierde.
    const hoy = new Date(); hoy.setHours(0, 0, 0, 0);

    // El período gratis arranca HOY MISMO. En meses, con clamp de fin de mes (31/07 + 1 mes →
    // 31/08, no 01/09 corrido).
    const finGratis = new Date(hoy);
    if (freeUnit === 'days') {
      finGratis.setDate(finGratis.getDate() + freeQty);
    } else {
      const d0 = finGratis.getDate();
      finGratis.setDate(1);
      finGratis.setMonth(finGratis.getMonth() + freeQty);
      const ult = new Date(finGratis.getFullYear(), finGratis.getMonth() + 1, 0).getDate();
      finGratis.setDate(Math.min(d0, ult));
    }
    const trialDays = Math.round((finGratis.getTime() - hoy.getTime()) / 86400000);
    // Primer débito COMPLETO = el 1° siguiente al fin del trial. Si el trial termina justo un 1°,
    // ese día se cobra el mes completo y NO hay proporcional.
    const primerDebito = new Date(finGratis.getFullYear(), finGratis.getMonth(), 1);
    if (primerDebito.getTime() < finGratis.getTime()) primerDebito.setMonth(primerDebito.getMonth() + 1);
    // Estimación del proporcional que MP va a cobrar al terminar el trial. Es INFORMATIVA (para que
    // Vender se lo pueda decir al cliente): el monto real lo calcula MP con su propia cuenta de días.
    const propDias = Math.round((primerDebito.getTime() - finGratis.getTime()) / 86400000);
    const propMonto = propDias > 0 ? Math.round(monthlyNum * propDias / 30) : 0;
    const iso = (d: Date) => d.toISOString().slice(0, 10);

    const id = generateReservationId();
    // MACHEO REFORZADO: reusa la identidad del cliente si ya existe (DNI→email→tel); si no, fallback por mail.
    const uid = await resolveSaleUid({ dni, email, phone });

    // HOLD ANTES del plan (30/07): necesitamos saber la baulera para crear el plan POR BAULERA.
    // Venta MANUAL → hold INDEFINIDO (31/07): la baulera queda tomada hasta el "Dar de baja" de
    // Ventas en curso. Nunca dos links vivos de la misma baulera.
    const hold = await holdRoomForReservation({ reservationId: id, branchId: sucursalId, m2: Number(m2), targetRoomId: storageRoomId || undefined, indefinido: true });
    if (!hold.ok) {
      res.status(409).json({ error: hold.reason === 'sin_stock' ? `Sin stock de ${m2}m2. Ofrece otra medida.` : 'No se pudo reservar la baulera', code: hold.reason, alternativasByM2: hold.alternativasByM2 || {} });
      return;
    }

    // Plan POR BAULERA (medida × monto × trial EN DÍAS × CÓDIGO). proportional=false. El título lleva
    // el código de la baulera del hold → la suscripción lo hereda y el cliente ve SU baulera.
    let planId: string; let planLink: string;
    if (process.env.FUNCTIONS_EMULATOR === 'true') {
      planId = `emu-plan-${m2}`; planLink = `https://www.mercadopago.com.ar/subscriptions/emulator-plan?m2=${m2}`;
    } else {
      const created = await getOrCreateAlignedPlan({ m2: Number(m2), amount: monthlyNum, freeQty: trialDays, freeUnit: 'days', bauleraCodigo: hold.bauleraCodigo || bauleraCodigo || undefined, ventaId: id });
      planId = created.planId; planLink = created.initPoint;
    }

    // (Ya no hay LINK 2: el proporcional de entrada lo cobra MP solo al terminar el trial.)

    await createReservation({
      id, userUid: uid, sucursalId, category, m2: Number(m2),
      monthly: monthlyNum, firstMonth: 0,
      startDate: startDate || new Date().toISOString().slice(0, 10),
      duration: Number(durationMonths) || 1,
      addons: [], promosApplied: [],
      status: 'pending_payment',
      mpInitPoint: planLink, mpSubscriptionStatus: 'pending',
      faceEnrollStatus: 'not_started', faceEnrollAttempts: 0,
      customerName: name || undefined, customerEmail: email || undefined,
      customerPhone: phone || undefined, customerDni: dni || undefined,
      ...customerNormFields({ email, dni, phone }),
      storageRoomId: hold.roomId,
      bauleraCodigo: hold.bauleraCodigo || bauleraCodigo || undefined,
      promoMonths: freeUnit === 'months' ? freeQty : 0,
      promoQty: freeQty, promoUnit: freeUnit,
      paymentMode: 'plan', mpPlanId: planId,
      // SIN GAP: el proporcional lo cobra MP al terminar el trial. gapAmount en 0 es lo que hace
      // que Inventario NO la liste como "proporcional sin cobrar" (esa vista filtra por gapAmount>0).
      gapAmount: 0, gapDays: 0,
      trialDays, // días totales del cupón/trial en MP
      discountPct: disc,
      source: 'manual_admin',
    } as any);

    await logAudit({
      actor: (req as any).email || (req as any).uid || 'admin',
      via: (req.body?.via as string) || 'admin',
      action: 'link_generado_plan_mes_gratis',
      entity: 'reservation', entityId: id, branchId: sucursalId,
      detail: { cliente: name, email, baulera: hold.bauleraCodigo || null, m2: Number(m2), mensual: monthlyNum, gratis: `${freeQty} ${freeUnit === 'days' ? 'día(s)' : 'mes(es)'}`, planId, finGratis: iso(finGratis), proporcionalDias: propDias, proporcionalEstimado: propMonto, primerDebito: iso(primerDebito) },
    });
    // UN SOLO LINK: la suscripción. El proporcional lo cobra MP al terminar el trial.
    // Devuelve las FECHAS del ciclo para que Vender lo muestre sin recalcular nada.
    res.status(201).json({
      reservationId: id,
      initPoint: planLink, suscripcionLink: planLink,
      // Estimación informativa de lo que MP va a cobrar al terminar el período gratis.
      proporcionalDias: propDias, proporcionalEstimado: propMonto, proporcionalFecha: iso(finGratis),
      finGratis: iso(finGratis), primerDebito: iso(primerDebito), trialDays,
      monthly: monthlyNum, duration: Number(durationMonths) || 1, paymentMode: 'plan', planId,
      gratis: `${freeQty} ${freeUnit === 'days' ? 'día(s)' : 'mes(es)'}`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('POST /admin/reservations/sell-plan error:', err);
    res.status(500).json({ error: 'No se pudo generar la venta con mes gratis', detail: message });
  }
});

// PATCH /admin/reservations/:id — actualizar status o asignar espacio
adminReservationsRouter.patch('/:id', requireAuth, async (req, res: Response) => {
  try {
    const allowed = ['status', 'mpSubscriptionStatus', 'storageRoomId', 'notes'];
    const patch: Record<string, unknown> = {};
    for (const k of allowed) {
      if (req.body[k] !== undefined) patch[k] = req.body[k];
    }
    if (Object.keys(patch).length === 0) {
      res.status(400).json({ error: 'No valid fields to update' }); return;
    }
    await db.collection('reservations').doc(req.params.id).update(patch);
    res.json({ message: 'Updated' });
  } catch (err) {
    res.status(500).json({ error: 'Could not update reservation' });
  }
});

// POST /admin/reservations/:id/addon-entregado { addon: 'lock'|'pack'|'pickup', hecho?: boolean }
// ENTREGAS (16/12/2026, pedido Augusto): el candado y el kit se entregan y cobran en persona, y el
// retiro se coordina. Antes no había forma de marcarlos como hechos: el aviso del Dashboard no bajaba
// nunca y el operador no sabía qué faltaba. hecho:false deshace la marca. Solo toca ese dato de la venta.
adminReservationsRouter.post('/:id/addon-entregado', requireAuth, async (req, res: Response) => {
  try {
    const addon = String(req.body?.addon || '');
    const hecho = req.body?.hecho !== false;
    if (!['lock', 'pack', 'pickup'].includes(addon)) { res.status(400).json({ error: 'Adicional inválido' }); return; }
    const ref = db.collection('reservations').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) { res.status(404).json({ error: 'Venta no encontrada' }); return; }
    const r = snap.data() as Record<string, unknown>;
    if (!Array.isArray(r['addons']) || !(r['addons'] as string[]).includes(addon)) { res.status(409).json({ error: 'Esta venta no tiene ese adicional' }); return; }
    const quien = String((req as unknown as { email?: string }).email || 'admin');
    await ref.update({ [`addonsEntregados.${addon}`]: hecho ? { at: new Date().toISOString(), by: quien } : admin.firestore.FieldValue.delete() });
    await logAudit({
      actor: quien, via: 'admin', action: hecho ? 'adicional_entregado' : 'adicional_entrega_deshecha',
      entity: 'reservation', entityId: req.params.id, branchId: String(r['sucursalId'] || '') || undefined,
      detail: { baulera: r['bauleraCodigo'] || null, adicional: addon },
    });
    res.json({ ok: true, addon, hecho });
  } catch (err) {
    console.error('POST /admin/reservations/:id/addon-entregado error:', err);
    res.status(500).json({ error: 'No se pudo guardar la entrega' });
  }
});

// POST /admin/reservations/:id/assign-room — asignar/reasignar baulera puntual a una reserva
adminReservationsRouter.post('/:id/assign-room', requireAuth, async (req, res: Response) => {
  try {
    const reservation = await getReservation(req.params.id);
    if (!reservation) { res.status(404).json({ error: 'Reservation not found' }); return; }

    // ORDEN SEGURO (auditoría ventas 16/07 — C1): ASIGNAR PRIMERO, liberar la vieja DESPUÉS.
    // Antes se liberaba la baulera actual ANTES de intentar la asignación: si la asignación
    // fallaba (elegida ocupada / sin libres), la baulera del cliente quedaba 'available' con sus
    // cosas adentro → Vender la ofrecía como stock = doble venta posible.
    const oldRoomId = reservation.storageRoomId || null;
    const targetRoomId = (req.body?.storageRoomId as string) || undefined;
    const roomId = await assignRoomForReservation(reservation, targetRoomId, reservation.paymentMode === 'transfer' ? 'transfer' : 'mp_webhook');
    if (!roomId) {
      // Nada cambió: la baulera vieja sigue ocupada por el cliente. Estado consistente.
      res.status(409).json({ error: `Sin baulera libre de ${reservation.m2}m2` });
      return;
    }
    // Éxito: liberar la ANTERIOR (si había y es distinta). El customer ya quedó apuntando a la
    // nueva (lo re-escribe assignRoomForReservation), así que acá solo se limpia el room viejo.
    if (oldRoomId && oldRoomId !== roomId) {
      await db.collection('storageRooms').doc(oldRoomId).set({
        status: 'available', customerId: null, currentTenant: null, contractNumber: null,
        reservationId: null, paymentMethod: null, updatedAt: new Date().toISOString(),
      }, { merge: true });
    }
    // Venta por transferencia: la marca se muda con el cliente a la baulera nueva.
    if (reservation.paymentMode === 'transfer') await db.collection('storageRooms').doc(roomId).set({ paymentMethod: 'transferencia' }, { merge: true });
    // RE-GRABAR EL CÓDIGO EN MP automáticamente (decisión Lucas 16/07): la reserva ya tiene la
    // etiqueta nueva; si tiene suscripción viva, actualizamos su external_reference en MP para que
    // los cobros/rechazos futuros apunten a la baulera CORRECTA. Sin esto la sub quedaba grabada
    // con la baulera vieja (el lío de Rivas). Best-effort: si MP falla, la reserva ya quedó bien.
    const roomSnap = await db.collection('storageRooms').doc(roomId).get();
    const nuevoCodigo = String((roomSnap.data() as Record<string, unknown> | undefined)?.['space'] || '');
    if (reservation.mpPreapprovalId && nuevoCodigo) {
      try {
        await setPreapprovalExternalReference(reservation.mpPreapprovalId, `MiContainer Baulera ${nuevoCodigo}`);
        invalidateSubsCache();
        invalidateRechazadosCache();
      } catch (e) { console.warn('[reasignar] no se pudo re-grabar el código en MP', e); }
    }
    await logAudit({
      actor: (req as any).email || (req as any).uid || 'admin',
      via: (req.body?.via as string) || 'admin',
      action: 'reasignar_baulera',
      entity: 'reservation',
      entityId: req.params.id,
      detail: { storageRoomId: roomId, bauleraCodigo: nuevoCodigo, mpReGrabado: !!reservation.mpPreapprovalId },
    });
    res.json({ message: 'Assigned', storageRoomId: roomId, bauleraCodigo: nuevoCodigo });
  } catch (err) {
    console.error('POST /admin/reservations/:id/assign-room error:', err);
    res.status(500).json({ error: 'Could not assign room' });
  }
});

// GET /admin/reservations/:id/face-photo — URL FIRMADA temporal (15 min) de la foto biométrica
// que subió el cliente desde el portal (Storage privado: face-enroll/{id}/...). Para que el staff
// la vea y dé el alta en el dispositivo de acceso.
adminReservationsRouter.get('/:id/face-photo', requireAuth, async (req, res: Response) => {
  try {
    const snap = await db.collection('reservations').doc(req.params.id).get();
    if (!snap.exists) { res.status(404).json({ error: 'Reservation not found' }); return; }
    const r = snap.data() as any;
    if (!r.facePhotoPath) { res.status(404).json({ error: 'Esta reserva no tiene foto biométrica subida' }); return; }
    try {
      const [url] = await storage.bucket('mc-nordelta-2026.firebasestorage.app')
        .file(String(r.facePhotoPath))
        .getSignedUrl({ action: 'read', expires: Date.now() + 15 * 60 * 1000 });
      res.json({ url, expiraEnMin: 15, status: r.faceEnrollStatus || null, subida: r.faceEnrollAt || null, baulera: r.bauleraCodigo || null });
    } catch (signErr) {
      // Si la cuenta de servicio no puede firmar URLs, devolver el path (se abre desde la consola de Firebase → Storage)
      console.warn('GET face-photo: no se pudo firmar URL:', signErr);
      res.json({ path: r.facePhotoPath, nota: 'Abrir desde Firebase Console → Storage', status: r.faceEnrollStatus || null, subida: r.faceEnrollAt || null });
    }
  } catch (err) {
    console.error('GET /admin/reservations/:id/face-photo error:', err);
    res.status(500).json({ error: 'No se pudo obtener la foto' });
  }
});

// POST /admin/reservations/:id/face-enrolled — ALTA DE FACE ID confirmada por el ADMIN.
// Paso manual OBLIGATORIO (decisión Lucas 11/07): el staff mira la foto, la carga a mano en el
// dispositivo de acceso, y recién ahí confirma acá. Marca 'enrolled' (el cliente ve "Acceso
// activo") y BORRA la foto del Storage (como promete el consentimiento biométrico).
// Cuando exista integración con el dispositivo (servicio externo a definir), este endpoint
// será el lugar donde se dispare.
adminReservationsRouter.post('/:id/face-enrolled', requireAuth, async (req, res: Response) => {
  try {
    const snap = await db.collection('reservations').doc(req.params.id).get();
    if (!snap.exists) { res.status(404).json({ error: 'Reservation not found' }); return; }
    const r = snap.data() as any;
    if (!r.facePhotoPath && r.faceEnrollStatus !== 'queued') {
      res.status(400).json({ error: 'Esta reserva no tiene un alta de Face ID pendiente' }); return;
    }
    // Borrar la foto del Storage (el dato biométrico queda solo en el dispositivo)
    if (r.facePhotoPath) {
      try { await storage.bucket('mc-nordelta-2026.firebasestorage.app').file(String(r.facePhotoPath)).delete(); }
      catch (e) { console.warn('face-enrolled: no se pudo borrar la foto (sigue igual):', e); }
    }
    await db.collection('reservations').doc(req.params.id).update({
      faceEnrollStatus: 'enrolled',
      facePhotoPath: admin.firestore.FieldValue.delete(),
      faceEnrolledAt: new Date().toISOString(),
      faceEnrolledBy: (req as any).email || 'admin',
    });
    await logAudit({
      actor: (req as any).email || 'admin', via: 'admin', role: 'admin',
      action: 'face_alta_confirmada',
      entity: 'reservation', entityId: req.params.id, branchId: r.sucursalId,
      detail: { cliente: r.customerName || '', baulera: r.bauleraCodigo || r.storageRoomId || null, fotoBorrada: !!r.facePhotoPath },
    });
    res.json({ message: 'Alta de Face ID confirmada — el cliente ya ve "Acceso activo"' });
  } catch (err) {
    console.error('POST /admin/reservations/:id/face-enrolled error:', err);
    res.status(500).json({ error: 'No se pudo confirmar el alta' });
  }
});

// POST /admin/reservations/:id/face-reject — la foto NO sirve (borrosa, con lentes, etc.):
// se borra del Storage y el cliente ve "Error al activar — intentá de nuevo" en su portal.
adminReservationsRouter.post('/:id/face-reject', requireAuth, async (req, res: Response) => {
  try {
    const snap = await db.collection('reservations').doc(req.params.id).get();
    if (!snap.exists) { res.status(404).json({ error: 'Reservation not found' }); return; }
    const r = snap.data() as any;
    if (r.facePhotoPath) {
      try { await storage.bucket('mc-nordelta-2026.firebasestorage.app').file(String(r.facePhotoPath)).delete(); }
      catch (e) { console.warn('face-reject: no se pudo borrar la foto:', e); }
    }
    await db.collection('reservations').doc(req.params.id).update({
      faceEnrollStatus: 'failed',
      facePhotoPath: admin.firestore.FieldValue.delete(),
    });
    await logAudit({
      actor: (req as any).email || 'admin', via: 'admin', role: 'admin',
      action: 'face_foto_rechazada',
      entity: 'reservation', entityId: req.params.id, branchId: r.sucursalId,
      detail: { cliente: r.customerName || '', baulera: r.bauleraCodigo || r.storageRoomId || null },
    });
    res.json({ message: 'Foto rechazada — el cliente puede subir otra desde su portal' });
  } catch (err) {
    console.error('POST /admin/reservations/:id/face-reject error:', err);
    res.status(500).json({ error: 'No se pudo rechazar la foto' });
  }
});

// POST /admin/reservations/:id/resend-activation — reenvía el mail de activación del portal
// (crear contraseña + confirmar email). Útil cuando el mail original no llegó (ej. el bug del
// remitente resend.dev, arreglado el 11/07) o el cliente lo perdió.
adminReservationsRouter.post('/:id/resend-activation', requireAuth, async (req, res: Response) => {
  try {
    const snap = await db.collection('reservations').doc(req.params.id).get();
    if (!snap.exists) { res.status(404).json({ error: 'Reservation not found' }); return; }
    const r = snap.data() as any;
    const email = String(r.customerEmail || '').trim().toLowerCase();
    if (!email) { res.status(400).json({ error: 'La reserva no tiene email de cliente' }); return; }
    await sendActivationEmail(email, String(r.customerName || ''));
    await logAudit({
      actor: (req as any).email || (req as any).uid || 'admin',
      via: 'admin', role: 'admin',
      action: 'reenvio_activacion',
      entity: 'reservation', entityId: req.params.id, branchId: r.sucursalId,
      detail: { cliente: r.customerName || '', email },
    });
    res.json({ message: 'Mail de activación enviado', to: email });
  } catch (err) {
    console.error('POST /admin/reservations/:id/resend-activation error:', err);
    res.status(500).json({ error: 'No se pudo reenviar el mail de activación' });
  }
});

// POST /admin/reservations/:id/cancel — DAR DE BAJA desde el panel (Ventas en curso).
// Si tiene suscripción MP la CANCELA en MP (corta el cobro de verdad — a diferencia de Eliminar,
// que solo borra el registro). Marca la reserva cancelada y LIBERA la baulera. Para pago único
// (sin sub) marca + libera. El webhook de MP puede llegar después con la misma baja: es idempotente.
adminReservationsRouter.post('/:id/cancel', requireAuth, async (req, res: Response) => {
  try {
    const snap = await db.collection('reservations').doc(req.params.id).get();
    if (!snap.exists) { res.status(404).json({ error: 'Reservation not found' }); return; }
    const r = snap.data() as any;
    if (r.status === 'cancelled') { res.json({ message: 'Ya estaba dada de baja' }); return; }

    // 1) Cortar el cobro en MP (lo importante). Si MP falla, verificar el estado real:
    //    solo seguimos si la sub ya está cancelada; si no, NO marcamos nada (evita
    //    "cancelada local pero cobrando en MP").
    if (r.mpPreapprovalId) {
      try {
        await cancelSubscription(String(r.mpPreapprovalId));
      } catch (e) {
        const st = await getSubscriptionStatus(String(r.mpPreapprovalId));
        if (st !== 'cancelled') {
          res.status(502).json({ error: 'MP no aceptó la cancelación de la suscripción. Cancelala desde el panel de MP y reintentá.' });
          return;
        }
      }
    }

    // 1.b) MATAR EL LINK (31/07 — regla de Lucas: un solo link vivo por baulera; al dar de baja,
    // el link de esa venta muere y recién ahí la baulera se vuelve a ofrecer).
    //  - Venta por PLAN: cancelar el plan en MP. Desde plan-por-venta (aa214dc) el plan es de ESTA
    //    venta y de nadie más, así que matarlo no afecta a ningún otro cliente. Se hace SIEMPRE que
    //    haya mpPlanId (aunque ya se haya autorizado: el link del plan seguiría aceptando
    //    suscriptores nuevos si quedara vivo).
    //  - PAGO ÚNICO sin pagar: VENCER la preferencia (una preference no se cancela, se vence).
    // Best-effort: si MP falla acá NO se frena la baja (lo importante —cortar el cobro— ya pasó en
    // el paso 1); queda asentado en la auditoría qué se pudo matar y qué no.
    let linkMuerto: string | null = null;
    if (r.mpPlanId && !String(r.mpPlanId).startsWith('emu-')) {
      try { await cancelPlan(String(r.mpPlanId)); linkMuerto = 'plan'; }
      catch (e) { linkMuerto = 'plan_fallo'; console.warn('[cancel] no se pudo cancelar el plan en MP', e); }
    } else if (r.paymentMode === 'onetime' && r.mpPreferenceId && r.status === 'pending_payment' && !String(r.mpPreferenceId).startsWith('emu-')) {
      try { await expirePreference(String(r.mpPreferenceId)); linkMuerto = 'pago_unico'; }
      catch (e) { linkMuerto = 'pago_unico_fallo'; console.warn('[cancel] no se pudo vencer la preferencia en MP', e); }
    }

    // 2) Marcar la reserva de baja (mismo shape que la baja vía webhook)
    await db.collection('reservations').doc(req.params.id).update({
      status: 'cancelled',
      mpSubscriptionStatus: 'cancelled',
      cancelledAt: admin.firestore.Timestamp.now(),
      cancelledBy: 'admin',
      bajaGestionada: true,
    });

    // 3) Liberar la baulera — y DESANEXAR al inquilino por todas las vías (auditoría integridad
    // 16/07 + fix 05/08): si queda un puntero vivo, el fallback de la ficha trae los datos del
    // inquilino anterior. Ver desanexarInquilinoDeBaulera.
    // BAJA CON FECHA (02/12/2026): un cliente ACTIVO conserva la baulera hasta el fin del período y
    // después pasa a pago pendiente. Una venta que nunca se pagó (link pendiente) se libera ya, como antes.
    let ocupaHasta: string | null = null;
    if (r.storageRoomId && r.status === 'active') {
      try { ocupaHasta = await programarBaja({ ...r, id: req.params.id }); }
      catch (e) { console.warn('[cancel] no se pudo programar la baja (libero ahora)', e); }
    }
    // REGISTRO DE BAJAS (16/12/2026): la baja de un cliente que alquilaba queda asentada, con una
    // foto de sus datos. Va ANTES de borrar al inquilino de la ficha. Una venta que nunca se pagó
    // no es una baja y no se registra.
    if (r.storageRoomId && r.status === 'active') {
      await registrarBajaSinFrenar({ roomId: String(r.storageRoomId), venta: { ...r, id: req.params.id }, pedidaPor: 'empresa', origen: 'dar_de_baja', operador: String((req as any).email || (req as any).uid || 'admin'), ocupaHasta });
    }
    if (r.storageRoomId && !ocupaHasta) {
      const roomRef = db.collection('storageRooms').doc(String(r.storageRoomId));
      try {
        const rs = await roomRef.get();
        await desanexarInquilinoDeBaulera(roomRef, rs.exists ? (rs.data() as Record<string, unknown>) : {});
      } catch (e) { console.warn('[cancel] no se pudo desanexar el inquilino de la baulera', e); }
    }

    await logAudit({
      actor: (req as any).email || (req as any).uid || 'admin',
      via: 'admin',
      role: 'admin',
      action: 'baja_suscripcion',
      entity: 'reservation', entityId: req.params.id, branchId: r.sucursalId,
      detail: { cliente: r.customerName || '', baulera: r.bauleraCodigo || r.storageRoomId || null, dadaDeBajaPor: 'admin', teniaSubMP: !!r.mpPreapprovalId, paymentMode: r.paymentMode || 'subscription', linkMuerto, ocupaHasta },
    });

    // Invalidar cachés (auditoría ventas 16/07 — C2): sin esto, la sub recién cancelada seguía
    // figurando "viva" en el snapshot → aparecía como candidata en "Vincular MP" y podía atarse
    // a OTRA baulera; y el titileo de rechazados quedaba con el estado viejo.
    invalidateSubsCache();
    invalidateRechazadosCache();

    res.json({ message: 'Dada de baja', mpCancelled: !!r.mpPreapprovalId, roomFreed: !!r.storageRoomId && !ocupaHasta, ocupaHasta });
  } catch (err) {
    console.error('POST /admin/reservations/:id/cancel error:', err);
    res.status(500).json({ error: 'No se pudo dar de baja' });
  }
});

// DESANEXAR EL INQUILINO DE UNA BAULERA — deja la baulera SIN rastro del cliente anterior.
// (Bug real 05/08: tras liberar, la ficha seguía mostrando al cliente viejo.) Antes se limpiaba
// SOLO el customer apuntado por room.customerId, y quedaban tres fugas:
//   1. Bauleras LEGACY sin customerId → no se limpiaba NINGÚN customer, y el customer seguía con
//      su bauleraCodigo apuntando acá → el fallback de la ficha lo volvía a traer.
//   2. Podía haber MÁS de un customer apuntando a la misma baulera (inquilinos anteriores que
//      nunca se desanexaron) → alcanzaba con que quedara uno.
//   3. tenantEmail / tenantDni viven en la BAULERA (los escribe el import de la planilla, sync.ts:41-42)
//      y no los borraba nadie → el mailing (leads.ts:31) le seguía escribiendo al inquilino viejo.
// Ahora se limpian los customers por las TRES vías (customerId, bauleraCodigo, storageRoomId) y se
// borran los datos de inquilino de la propia baulera.
// (La función vive ahora en services/bajas.service.ts: la usan también la baja con fecha y el webhook.)

// POST /admin/reservations/liberar-baulera — LIBERAR una baulera OCUPADA desde Inventario, incluso
// las LEGACY (vendidas antes de la web, sin reserva → no aparecen en Ventas). Body: { roomId }.
//
// LIBERAR = DEJAR LA BAULERA COMO NUEVA (orden Lucas 05/08). Hace SIEMPRE las cuatro cosas:
//   1. CORTA EL COBRO: cancela la suscripción anexada a esa baulera en MP. Ya no es opcional
//      (antes dependía de `cortarSub`, y liberar sin cortar dejaba al cliente pagando una baulera
//      que ya se había revendido).
//   2. MATA EL/LOS LINK(S): cancela en MP todo plan que nombre a esta baulera. Con plan por baulera
//      y por venta (30/07) una baulera puede tener varios planes vivos (uno por click de Vender);
//      si quedara alguno, ese link seguiría aceptando suscriptores NUEVOS sobre una baulera ya
//      revendida. Es la misma regla que "Dar de baja" (un solo link vivo por baulera, 31/07).
//   3. Cancela la reserva si existe.
//   4. Desanexa al cliente y marca la baulera disponible.
//
// El corte del cobro es BLOQUEANTE (si MP no acepta, se aborta y no se libera: la plata manda).
// Matar los links es best-effort: si MP falla ahí, la baja ya ocurrió y queda en la auditoría qué
// link no se pudo matar, para cancelarlo a mano desde Tarifas → Planes de MP.
adminReservationsRouter.post('/liberar-baulera', requireAuth, async (req, res: Response) => {
  try {
    const roomId = String(req.body?.roomId || '');
    if (!roomId) { res.status(400).json({ error: 'Falta roomId' }); return; }
    const roomRef = db.collection('storageRooms').doc(roomId);
    const roomSnap = await roomRef.get();
    if (!roomSnap.exists) { res.status(404).json({ error: 'Baulera no encontrada' }); return; }
    const room = roomSnap.data() as Record<string, unknown>;
    const code = String(room['space'] || room['name'] || '');

    // Reserva vinculada (si la baulera es de la web/Vender). Legacy puede no tener.
    // Se trae también el mpPlanId: es el link de ESA venta, el primero que hay que matar.
    let reserva: { id: string; mpPreapprovalId?: string; mpPlanId?: string } | null = null;
    const leerReserva = (id: string, d: Record<string, unknown>) => ({
      id,
      mpPreapprovalId: d['mpPreapprovalId'] ? String(d['mpPreapprovalId']) : undefined,
      mpPlanId: d['mpPlanId'] ? String(d['mpPlanId']) : undefined,
    });
    if (room['reservationId']) {
      const rs = await db.collection('reservations').doc(String(room['reservationId'])).get();
      if (rs.exists) reserva = leerReserva(rs.id, rs.data() as Record<string, unknown>);
    }
    if (!reserva) {
      const rs = await db.collection('reservations').where('storageRoomId', '==', roomId).where('status', '==', 'active').limit(1).get();
      if (!rs.empty) reserva = leerReserva(rs.docs[0].id, rs.docs[0].data() as Record<string, unknown>);
    }

    // Determinar la sub a cancelar (para el aviso y/o el corte).
    let subId = reserva?.mpPreapprovalId || '';
    if (!subId && code) {
      try {
        const subs = await searchSubscriptionsCached();
        // IGUALDAD EXACTA sobre el código canonizado, NO includes(). El includes() viejo fallaba de
        // las dos formas: no encontraba la sub si en MP figuraba "A2-25" y el inventario dice
        // "A2-025" (la baulera quedaba liberada pero el cliente seguía pagando), y podía enganchar
        // una referencia ajena cuyo código empezara igual. codigoDeRef además descarta las
        // referencias que no son una baulera (ids de reserva MC-, deudas, proporcionales).
        const hit = subs.find((s) => (s.status === 'authorized' || s.status === 'pending') && codigoDeRef(s.externalReference) === canon(code));
        if (hit) subId = hit.id;
      } catch (e) { console.warn('[liberar] no se pudo buscar la sub por código', e); }
    }

    // 1) CORTAR EL COBRO — SIEMPRE (ya no depende de un check). BLOQUEANTE: si MP no acepta, se
    //    aborta ANTES de liberar; si no, quedaría una baulera libre con un cliente pagándola.
    let subCancelada = false;
    if (subId) {
      try { await cancelSubscription(subId); subCancelada = true; }
      catch (e) {
        const st = await getSubscriptionStatus(subId);
        if (st !== 'cancelled') { res.status(502).json({ error: 'MP no aceptó cancelar la suscripción. Cancelala desde el panel de MP y reintentá.' }); return; }
        subCancelada = true;
      }
    }

    // 2) MATAR EL/LOS LINK(S) DE PLAN de esta baulera (best-effort, no frena la liberación).
    //    (a) el plan de la reserva; (b) TODO plan activo de MP cuyo título nombre esta baulera —
    //    cubre las LEGACY (sin reserva) y los planes de ventas anteriores de la misma baulera, que
    //    con plan-por-venta (30/07) pueden ser varios. Comparación por canon(), nunca includes().
    const planesMuertos: string[] = [];
    const planesFallados: string[] = [];
    const matarPlan = async (planId: string) => {
      if (!planId || planId.startsWith('emu-') || planesMuertos.includes(planId) || planesFallados.includes(planId)) return;
      try { await cancelPlan(planId); planesMuertos.push(planId); }
      catch (e) { planesFallados.push(planId); console.warn(`[liberar] no se pudo cancelar el plan ${planId} en MP`, e); }
    };
    if (reserva?.mpPlanId) await matarPlan(reserva.mpPlanId);
    if (code) {
      try {
        const planes = await searchPlans();
        for (const p of planes) {
          if (p.status !== 'active') continue;
          if (codigoDeRef(p.reason) !== canon(code)) continue; // solo los que nombran ESTA baulera
          await matarPlan(p.id);
        }
      } catch (e) { console.warn('[liberar] no se pudieron listar los planes de MP', e); }
    }

    // 3) Cancelar la reserva si existe (para que no quede activa colgando).
    if (reserva) {
      await db.collection('reservations').doc(reserva.id).update({
        status: 'cancelled', mpSubscriptionStatus: 'cancelled',
        cancelledAt: admin.firestore.Timestamp.now(), cancelledBy: 'admin', bajaGestionada: true,
      });
    }
    // 4) Desanexar al inquilino (por customerId, por bauleraCodigo y por storageRoomId) + borrar
    //    los datos de inquilino de la baulera + marcarla disponible. Adiós fichas fantasma.
    // REGISTRO DE BAJAS (16/12/2026): liberar es dar la baja y recibir la baulera. Si ya había una
    // baja pedida para esta baulera, se completa esa. Va ANTES de borrar al inquilino.
    if (room['status'] === 'occupied') {
      await registrarBajaSinFrenar({ roomId, room, ventaId: reserva?.id || null, pedidaPor: 'empresa', origen: 'liberar_baulera', operador: String((req as unknown as { email?: string }).email || 'admin'), entregada: true });
    }
    const customersDesanexados = await desanexarInquilinoDeBaulera(roomRef, room);

    await logAudit({
      actor: (req as unknown as { email?: string }).email || 'admin', via: 'admin', action: 'liberar_baulera',
      entity: 'storageRoom', entityId: roomId,
      detail: {
        baulera: code, subId: subId || null, subCancelada, teniaReserva: !!reserva,
        ocupanteAnterior: room['currentTenant'] || null, customersDesanexados,
        // Queda asentado qué links se mataron y cuáles NO (esos hay que cancelarlos a mano
        // desde Tarifas → Planes de MP, o seguirían aceptando suscriptores nuevos).
        planesMuertos, planesFallados,
      },
    });
    invalidateSubsCache();
    invalidateRechazadosCache();
    invalidatePlansCache(); // el snapshot cacheado tenía los planes recién cancelados como activos

    res.json({
      liberada: true, baulera: code,
      subEncontrada: !!subId, subCancelada, subId: subId || null,
      linksMuertos: planesMuertos.length, linksFallados: planesFallados,
    });
  } catch (err) {
    console.error('POST /admin/reservations/liberar-baulera error:', err);
    res.status(500).json({ error: 'No se pudo liberar la baulera' });
  }
});

// GET /admin/reservations/deuda-completa/:roomId — DEUDA COMPLETA de una baulera ocupada: todos los
// meses sin pagar, cada uno al precio de ese mes (criterio de Augusto, 02/12/2026). SOLO LEE: no
// genera links ni toca nada. El cálculo y sus reglas están en services/deudaCompleta.service.ts.
adminReservationsRouter.get('/deuda-completa/:roomId', requireAuth, async (req, res: Response) => {
  try {
    const roomSnap = await db.collection('storageRooms').doc(String(req.params.roomId)).get();
    if (!roomSnap.exists) { res.status(404).json({ error: 'Baulera no encontrada' }); return; }
    const room = roomSnap.data() as Record<string, unknown>;
    if (room['status'] !== 'occupied') { res.status(409).json({ error: 'La baulera no está ocupada' }); return; }
    const code = String(room['space'] || room['name'] || '');
    const resId = String(room['reservationId'] || '');
    const reserva = resId ? await getReservation(resId) : null;
    const cust = room['customerId'] ? (await db.collection('customers').doc(String(room['customerId'])).get()).data() as Record<string, unknown> | undefined : undefined;
    const emailInq = String(room['tenantEmail'] || reserva?.customerEmail || cust?.['email'] || '').trim().toLowerCase();

    // Mercado Pago es la fuente de los cobros: si no responde, NO se calcula (ni "debe todo" ni "no debe").
    // LOS COBROS salen de DOS fuentes que se suman (17/12/2026):
    //  (1) la lectura del estudio de morosidad: todos los pagos reales de la baulera y de este
    //      ocupante (débitos de cualquier suscripción suya, pagos manuales, links armados a mano);
    //  (2) el historial de SU suscripción, si se la encuentra (único lugar donde figura el primer
    //      mes sin cargo de un alta reciente).
    // Antes había solo (2), y la lista de suscripciones no trae las PAUSADAS: a quien Mercado Pago le
    // pausaba el débito por falta de pago, la ficha lo dejaba sin historial (pedía meses ya cobrados,
    // o no mostraba deuda). Un mes cobrado en cualquiera de las dos está pago.
    let subs: MpSubscription[];
    let lectura: Awaited<ReturnType<typeof historialDeDebitos>>;
    try {
      const [vivas, pausadas, l] = await Promise.all([searchSubscriptionsCached(), searchPausedSubscriptionsCached(), historialDeDebitos(hoyAR())]);
      subs = [...vivas, ...pausadas.filter((p) => !vivas.some((v) => v.id === p.id))];
      lectura = l;
    } catch { res.status(502).json({ error: 'Mercado Pago no responde: no se puede calcular la deuda ahora. Probá de nuevo en unos minutos.' }); return; }
    if (lectura.mesesConError.length) { res.status(502).json({ error: 'Mercado Pago no respondió para algunos meses: no se puede calcular la deuda ahora. Probá de nuevo en unos minutos.' }); return; }
    const delCodigo = subs.filter((s) => codigoDeRef(s.externalReference) === canon(code));
    const orden = ['authorized', 'paused', 'pending'];
    const porVenta = reserva?.mpPreapprovalId ? subs.find((s) => s.id === reserva.mpPreapprovalId) : undefined;
    const viva = delCodigo.filter((s) => orden.includes(s.status)).sort((a, b) => orden.indexOf(a.status) - orden.indexOf(b.status))[0];
    // Una suscripción CANCELADA solo vale si es del inquilino actual (mismo email): puede ser de uno anterior.
    const cancelada = delCodigo.filter((s) => s.status === 'cancelled' && !!emailInq && s.payerEmail.trim().toLowerCase() === emailInq)
      .sort((a, b) => String(b.lastModified || '').localeCompare(String(a.lastModified || '')))[0];
    const sub = porVenta || viva || cancelada || null;
    const historial = [...(lectura.porBaulera.get(canon(code)) || []), ...(sub ? await getChargeHistory(sub.id) : [])];

    const [deudas, transferidos, tablas] = await Promise.all([debtsByBaulera(), transferPeriodsByBaulera(), loadTablas(String(room['branchId'] || 'nordelta'))]);
    const est = deudas.get(code.trim().toUpperCase());
    const pagados = new Set<string>([...(est ? est.pagadas : []), ...(transferidos.get(canon(code)) || [])]);
    // Pago por adelantado (pago único): los meses que cubrió están pagos.
    // Pago pendiente cargado a mano (o por reventa sin pagar): el ocupante no nació con el marcado.
    // Vale el mes "debe desde" que se cargó; si no, el día del marcado tapaba los pagos anteriores.
    const debeDesde = room['pagoPendiente'] && room['pagoPendienteMotivo'] !== 'baja_vencida' && /^\d{4}-\d{2}/.test(String(room['pagoPendienteDesde'] || '')) ? String(room['pagoPendienteDesde']).slice(0, 7) : undefined;
    const inicioIso = String(reserva?.startDate || cust?.['startDate'] || debeDesde || room['assignedAt'] || sub?.dateCreated || '');
    if (reserva?.paymentMode === 'onetime' && /^\d{4}-\d{2}/.test(String(reserva.startDate || ''))) {
      mesesDesde(String(reserva.startDate).slice(0, 7), Math.min(24, Number(reserva.paidMonths) || Number(reserva.duration) || 0)).forEach((p) => pagados.add(p));
    }
    const pend = est?.pendiente || null;
    const r = calcularDeuda({
      hoy: hoyAR(), m2: Number(room['areaM2']) || 0,
      precioFicha: Number(room['price']) || 0,
      precioEspecial: (room['priceOverride'] !== undefined && room['priceOverride'] !== null) || room['lockPrice'] === true,
      sub: sub ? { status: sub.status } : null, historial, pagados,
      linkPendiente: pend ? { periodos: pend.periodos && pend.periodos.length ? pend.periodos : [pend.periodo], sentAt: String(pend.sentAt) } : null,
      tablas, inicio: /^\d{4}-\d{2}/.test(inicioIso) ? inicioIso.slice(0, 7) : undefined, debeDesde,
    });
    res.json({
      baulera: code, m2: Number(room['areaM2']) || 0, email: emailInq || null,
      debito: sub ? sub.status : null,
      linkPendiente: pend ? { id: pend.id, monto: pend.monto, sentAt: pend.sentAt, periodos: pend.periodos && pend.periodos.length ? pend.periodos : [pend.periodo] } : null,
      ...r,
    });
  } catch (err) {
    console.error('GET /admin/reservations/deuda-completa error:', err);
    res.status(500).json({ error: 'No se pudo calcular la deuda' });
  }
});

// POST /admin/reservations/deuda — SPEC cobros-alineados §5: genera un PAGO ÚNICO por un mes
// adeudado (o un proporcional). NO crea suscripción (la del cliente sigue viva sola). El webhook
// marca la deuda pagada cuando el cliente paga → apaga el titileo. Body: { bauleraCodigo, monto,
// tipo: 'mes_adeudado'|'proporcional', periodo?, desde?, hasta?, email, cliente?, reservationId? }.
adminReservationsRouter.post('/deuda', requireAuth, async (req, res: Response) => {
  try {
    const { bauleraCodigo, reservationId, monto, tipo, periodo, desde, hasta, email, cliente } = (req.body || {}) as Record<string, string | number | undefined>;
    const code = String(bauleraCodigo || '').trim().toUpperCase();
    const montoNum = Number(monto);
    const mail = String(email || '').trim().toLowerCase();
    if (!code) { res.status(400).json({ error: 'Falta la baulera' }); return; }
    if (!(montoNum > 0)) { res.status(400).json({ error: 'Poné el monto de la deuda' }); return; }
    if (!mail) { res.status(400).json({ error: 'Falta el email del cliente para mandarle el link' }); return; }
    // DEUDA COMPLETA (02/12/2026): el link puede cubrir VARIOS meses. `periodos` = todos los meses.
    const periodos = [...new Set((Array.isArray((req.body || {}).periodos) ? (req.body || {}).periodos as unknown[] : []).map(String))].sort();
    if (periodos.length > 12 || periodos.some((p) => !esMes(p))) { res.status(400).json({ error: 'Los meses de la deuda no son válidos' }); return; }

    // GUARD anti-doble-link EN EL SERVER (auditoría v3 C1): el guard del front depende de una
    // pantalla fresca — con 2 operadores (o una pestaña vieja) se generaban 2 links vivos para el
    // mismo mes → el cliente podía pagar dos veces. Si ya hay una deuda pendiente para esta
    // baulera, NO se crea otra: 409 con el link vigente (el front lo muestra para reenviar).
    let viva = await getPendingDebtByBaulera(code);
    // Reemplazo explícito: el link nuevo (deuda completa) ANULA el viejo en el mismo paso, así nunca
    // quedan dos links vivos. Solo si el operador lo confirmó y mandó el id del link que está viendo.
    if (viva && String((req.body || {}).reemplazarDeudaId || '') === viva.id) {
      let linkVencido = false;
      if (viva.mpPreferenceId && !String(viva.mpPreferenceId).startsWith('emu-')) {
        try { await expirePreference(String(viva.mpPreferenceId)); linkVencido = true; }
        catch (e) { console.warn(`[deuda] MP no venció la preference ${viva.mpPreferenceId} (anulo igual):`, e); }
      }
      const quien = String((req as unknown as { email?: string }).email || 'admin');
      await anularDebt(viva.id, quien);
      await logAudit({ actor: quien, via: 'admin', action: 'deuda_anulada', entity: 'debt', entityId: viva.id, detail: { baulera: viva.bauleraCodigo, periodo: viva.periodo, monto: viva.monto, linkVencido, motivo: 'reemplazada por un link de deuda completa' } });
      viva = null;
    }
    if (viva) {
      res.status(409).json({
        error: `Ya hay un link de deuda VIVO para ${code} ($${viva.monto.toLocaleString('es-AR')}, ${viva.tipo}, enviado el ${String(viva.sentAt).slice(0, 10)}). Reenviale ese — no se genera otro.`,
        debtId: viva.id, initPoint: viva.initPoint, monto: viva.monto, periodo: viva.periodo, tipo: viva.tipo, email: viva.email, sentAt: viva.sentAt,
      });
      return;
    }

    const t: DebtTipo = tipo === 'proporcional' ? 'proporcional' : 'mes_adeudado';
    const per = periodos[0] || String(periodo || new Date().toISOString().slice(0, 7));
    const pers = periodos.length ? periodos : [per];
    let perCobrado = per;

    // AVISO "ESTE MES YA SE COBRÓ" (13/08, caso A1-029): el débito rebotó el 5, MP reintentó y
    // cobró solo el 8, y el 11 igual se generó un link de deuda por ese mes → deuda que nadie iba
    // a pagar, titilando violeta para siempre (y si la pagaban, DOBLE COBRO). Antes de crear el
    // link se mira el historial REAL de cobros de la suscripción de esta baulera: si el período ya
    // tiene un cobro APROBADO, 409 con el detalle. `forzar:true` lo saltea (casos raros a criterio
    // del operador). Best-effort: si MP no responde, el link se genera igual (no frenar la cobranza).
    if (t === 'mes_adeudado' && (req.body || {}).forzar !== true) {
      try {
        const subs = await searchSubscriptionsCached();
        const sub = subs.find((s) => (s.status === 'authorized' || s.status === 'pending') && codigoDeRef(s.externalReference) === canon(code));
        // Fuente: los PAGOS reales (/v1/payments), no el invoice — el invoice puede seguir mostrando
        // el intento rechazado aunque el reintento haya entrado (caso A1-029, 13/08).
        let cobro: { amount: number; date: string } | null = null;
        for (const p of pers) { cobro = sub ? await findApprovedPaymentForPeriod(sub.externalReference, p) : null; if (cobro) { perCobrado = p; break; } }
        if (cobro) {
          res.status(409).json({
            error: `OJO: MP ya cobró ${perCobrado} de ${code} — $${cobro.amount.toLocaleString('es-AR')} aprobado el ${String(cobro.date).slice(0, 10)}. Si generás el link igual y el cliente lo paga, paga ese mes DOS VECES.`,
            yaCobrado: true, cobro: { fecha: cobro.date, monto: cobro.amount, periodo: perCobrado },
          });
          return;
        }
      } catch (e) { console.warn('[deuda] no se pudo verificar el historial de cobros (sigo):', e); }
    }

    const debtId = `deuda-${code}-${per}-${crypto.randomBytes(4).toString('hex')}`;
    const rango = `${desde ? String(desde) : ''}${hasta ? ' al ' + String(hasta) : ''}`.trim();
    const mmAaaa = (p: string) => `${p.slice(5)}/${p.slice(0, 4)}`;
    const titulo = pers.length > 1
      ? `Mi Container ${code} — ${pers.length} meses adeudados: ${mmAaaa(pers[0])} a ${mmAaaa(pers[pers.length - 1])}`
      : t === 'proporcional'
        ? `Mi Container ${code} — proporcional ${rango || per}`
        : `Mi Container ${code} — mes adeudado ${rango || per}`;
    // Con varios meses, el período que se muestra después ("✓ Pagó deuda") es del primero al último.
    const finDeMes = (p: string) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5)), 0)).toISOString().slice(0, 10);
    const desdeFinal = desde ? String(desde) : pers.length > 1 ? `${pers[0]}-01` : null;
    const hastaFinal = hasta ? String(hasta) : pers.length > 1 ? finDeMes(pers[pers.length - 1]) : null;

    const { preferenceId, initPoint } = process.env.FUNCTIONS_EMULATOR === 'true'
      ? { preferenceId: `emu-${debtId}`, initPoint: `https://www.mercadopago.com.ar/checkout/emulator?deuda=${debtId}` }
      : await createDebtPreference({ debtId, title: titulo, amount: montoNum, email: mail, backUrl: 'https://micontainer.com/#/portal' });

    await createDebt({
      id: debtId, bauleraCodigo: code, reservationId: reservationId ? String(reservationId) : null,
      periodo: per, periodos: pers.length > 1 ? pers : null, desde: desdeFinal, hasta: hastaFinal,
      tipo: t, monto: montoNum, sentAt: new Date().toISOString(),
      sentBy: String((req as unknown as { email?: string }).email || 'admin'),
      mpPreferenceId: preferenceId, initPoint, email: mail, cliente: cliente ? String(cliente) : null,
      paidAt: null, mpPaymentId: null,
    });

    await logAudit({
      actor: (req as unknown as { email?: string }).email || 'admin', via: 'admin', action: 'deuda_link_generado',
      entity: 'debt', entityId: debtId, detail: { baulera: code, monto: montoNum, tipo: t, periodo: per, periodos: pers, email: mail },
    });
    invalidateRechazadosCache(); // la baulera pasa a violeta (deuda con link enviado) al toque

    res.status(201).json({ debtId, initPoint, tipo: t, monto: montoNum, periodo: per, periodos: pers, email: mail });
  } catch (err) {
    console.error('POST /admin/reservations/deuda error:', err);
    res.status(500).json({ error: 'No se pudo generar el link de deuda', detail: err instanceof Error ? err.message : String(err) });
  }
});

// POST /admin/reservations/anular-deuda { debtId } — ANULA una deuda enviada POR ERROR (13/08,
// caso A1-029: el mes ya lo había cobrado MP con su reintento y el link del 11/08 sobraba; nadie
// lo iba a pagar → violeta eterno). Qué hace:
//   1. VENCE la preference en MP (el link muerto deja de ser pagable — si el cliente lo pagara
//      después, sería un DOBLE cobro). Best-effort: si MP falla, se anula igual y queda avisado.
//   2. Marca la deuda 'anulada' (nunca se borra: queda el rastro de quién la envió y quién la anuló).
//   3. La baulera deja de titilar violeta y se libera el guard anti-doble-link (se puede generar
//      un link nuevo si algún día hace falta de verdad).
// Una deuda PAGADA no se puede anular (eso sería reescribir historia: usá la auditoría).
adminReservationsRouter.post('/anular-deuda', requireAuth, async (req, res: Response) => {
  try {
    const debtId = String((req.body || {}).debtId || '').trim();
    if (!debtId) { res.status(400).json({ error: 'Falta debtId' }); return; }
    const d = await getDebt(debtId);
    if (!d) { res.status(404).json({ error: 'Esa deuda no existe' }); return; }
    if (d.status === 'paid') { res.status(409).json({ error: `Esa deuda ya está PAGADA (${String(d.paidAt).slice(0, 10)}) — no se puede anular.` }); return; }
    if (d.status === 'anulada') { res.json({ ok: true, debtId, baulera: d.bauleraCodigo, yaEstaba: true, linkVencido: false }); return; }

    let linkVencido = false;
    if (d.mpPreferenceId && !String(d.mpPreferenceId).startsWith('emu-')) {
      try { await expirePreference(String(d.mpPreferenceId)); linkVencido = true; }
      catch (e) { console.warn(`[anular-deuda] MP no venció la preference ${d.mpPreferenceId} (anulo igual):`, e); }
    }
    const actor = String((req as unknown as { email?: string }).email || 'admin');
    await anularDebt(debtId, actor);
    await logAudit({
      actor, via: 'admin', action: 'deuda_anulada', entity: 'debt', entityId: debtId,
      detail: { baulera: d.bauleraCodigo, periodo: d.periodo, tipo: d.tipo, monto: d.monto, sentAt: d.sentAt, sentBy: d.sentBy || null, linkVencido, motivo: 'anulada por operador (no corresponde el cobro)' },
    });
    invalidateRechazadosCache(); // el violeta se apaga al toque
    res.json({ ok: true, debtId, baulera: d.bauleraCodigo, linkVencido });
  } catch (err) {
    console.error('POST /admin/reservations/anular-deuda error:', err);
    res.status(500).json({ error: 'No se pudo anular la deuda', detail: err instanceof Error ? err.message : String(err) });
  }
});

// POST /admin/reservations/rebill — REENVIAR LINK DE COBRO tras un pago rechazado.
// Flujo (pedido Lucas 13/07): la sub rechazada se CANCELA en MP (deja de reintentar), se crea
// una sub NUEVA atada a la MISMA reserva/baulera (no se abre nada nuevo), el link se manda al
// cliente por mail y queda guardado; si lo paga, el webhook lo reactiva solo con toda su info.
// ORDEN CRÍTICO: crear la nueva → reapuntar la reserva → RECIÉN AHÍ cancelar la vieja. Si se
// cancelara primero, el evento 'cancelled' del webhook procesaría la BAJA y liberaría la baulera.
// Body: { subId, baulera?, amount?, email?, cliente? } — subId = preapproval rechazado (viene
// de /pricing-engine/cobros-rechazados). Cubre subs legacy SIN reserva en nuestra base: se les
// crea una reserva mínima anexada a su baulera (matcheable por el webhook de ahí en más).
adminReservationsRouter.post('/rebill', requireAuth, async (req, res: Response) => {
  // DESHABILITADO (SPEC cobros-alineados): el recobro ya NO crea una suscripción nueva ni cancela
  // la del cliente. Las deudas se cobran con PAGO ÚNICO (POST /admin/reservations/deuda). Neutralizada
  // para que ningún bundle viejo pueda crear una suscripción por error. (El flag typed 'boolean' evita
  // el error "unreachable code": el cuerpo viejo queda type-check-eable pero MUERTO en runtime.)
  const REBILL_DISABLED: boolean = true;
  if (REBILL_DISABLED) {
    res.status(410).json({ error: 'Ruta discontinuada. Usá POST /admin/reservations/deuda (pago único).' });
    return;
  }
  try {
    const { subId, baulera, amount, email, cliente } = (req.body || {}) as Record<string, string | number | undefined>;
    // subId es OPCIONAL (caso MANUAL: MP muestra el rechazo pero la web no lo detectó —
    // sub sin external_reference matcheable, pausada, etc.). Con baulera alcanza: la sub
    // vieja se busca en MP por código/email para cancelarla igual.
    if (!subId && !baulera) { res.status(400).json({ error: 'Falta subId o baulera' }); return; }

    // 1) Reserva existente (por sub, o por código de baulera) — puede NO existir (sub legacy).
    let reservation = subId ? await getReservationByMpPreapprovalId(String(subId)) : null;
    if (!reservation && baulera) reservation = await getReservationByBauleraCodigo(String(baulera));

    // 2) Baulera real (para anexar todo: room + tenant + precio).
    let room: Record<string, unknown> | null = null;
    let roomId: string | null = reservation?.storageRoomId || null;
    const code = String(baulera || reservation?.bauleraCodigo || '');
    if (code) {
      const rs = await db.collection('storageRooms').where('space', '==', code).limit(1).get();
      if (!rs.empty) { room = rs.docs[0].data() as Record<string, unknown>; roomId = rs.docs[0].id; }
    }
    if (!room && roomId) {
      const rd = await db.collection('storageRooms').doc(String(roomId)).get();
      if (rd.exists) room = rd.data() as Record<string, unknown>;
    }

    const monto = Number(amount) > 0 ? Number(amount) : (reservation?.monthly || Number(room?.['price']) || 0);
    const mailCliente = String(email || reservation?.customerEmail || (room?.['tenantEmail'] as string) || '').toLowerCase().trim();
    const nombre = String(cliente || reservation?.customerName || (room?.['currentTenant'] as string) || '');
    const m2 = Number(reservation?.m2 || room?.['areaM2']) || 0;
    if (!(monto > 0)) { res.status(400).json({ error: 'No pude determinar el monto mensual (mandalo en amount)' }); return; }
    if (!mailCliente) { res.status(400).json({ error: 'Sin email del cliente: cargalo para poder mandarle el link' }); return; }

    // 2b) Sub VIEJA a cancelar: la clickeada (rechazados), la de la reserva, o BUSCARLA en MP
    // por código de baulera / email — incluye 'paused' (MP pausa tras agotar reintentos).
    let oldSubId = String(subId || reservation?.mpPreapprovalId || '');
    if (!oldSubId) {
      try {
        // canon/codeOf: import de utils/bauleraCode (fuente única desde el 30/07; era una copia local).
        const subs = (await searchSubscriptionsCached()).filter((s) => s.status === 'authorized' || s.status === 'pending' || s.status === 'paused');
        const target = canon(code);
        let hit = target ? subs.find((s) => codeOf(s.externalReference) === target) : undefined;
        if (!hit && mailCliente) hit = subs.find((s) => s.payerEmail.trim().toLowerCase() === mailCliente);
        if (hit) oldSubId = hit.id;
      } catch { /* sin acceso a MP: seguimos sin cancelar (se avisa en la respuesta) */ }
    }

    // 3) Crear la sub NUEVA (idempotency key propia: con la de la reserva, MP devolvería la vieja).
    const resId = reservation?.id || generateReservationId();
    const { preapprovalId: nuevaSubId, initPoint } = await createSubscription({
      reservationId: resId,
      categoryLabel: reservation?.category || `Baulera ${m2}m2`,
      m2, amount: monto, email: mailCliente,
      backUrl: 'https://micontainer.com/#/portal',
      bauleraCodigo: code || undefined,
      idempotencyKey: `rebill-${oldSubId || 'manual'}-${Date.now()}`,
    });

    // 4) Reapuntar/crear la reserva ANTES de cancelar la vieja (ver ORDEN CRÍTICO arriba).
    const rebillFields = {
      mpPreapprovalId: nuevaSubId, mpInitPoint: initPoint, mpSubscriptionStatus: 'pending' as const,
      rebillAt: new Date().toISOString(),
      rebillBy: String((req as unknown as { email?: string }).email || 'admin'),
      rebillPrevPreapprovalId: oldSubId,
    };
    if (reservation) {
      await updateReservation(reservation.id, {
        ...rebillFields,
        // El link nuevo DEFINE lo que paga: la reserva queda con el monto real (el importe
        // correcto de lo que debe/paga — pedido Lucas), no con el configurado viejo.
        monthly: monto,
        // Si MP ya la había dado de baja (3 cuotas rechazadas), vuelve a pending_payment: al
        // pagar el link nuevo el webhook la ACTIVA de nuevo y le reasigna la baulera solo.
        ...(reservation.status === 'cancelled' ? { status: 'pending_payment' as const } : {}),
      });
    } else {
      // Sub legacy sin reserva: crear una mínima anexada a su baulera. status 'active' porque
      // el cliente YA la ocupa — no se abre ni se asigna nada nuevo.
      const uid = `manual_${crypto.createHash('sha1').update(mailCliente).digest('hex').slice(0, 16)}`;
      await createReservation({
        id: resId, userUid: uid, sucursalId: String(room?.['branchId'] || 'nordelta'),
        category: `Baulera ${m2}m2`, m2, monthly: monto, firstMonth: monto,
        startDate: new Date().toISOString().slice(0, 10), duration: 1,
        addons: [], promosApplied: [], status: 'active',
        faceEnrollStatus: 'not_started', faceEnrollAttempts: 0,
        customerName: nombre, customerEmail: mailCliente,
        storageRoomId: roomId || undefined, bauleraCodigo: code || undefined,
        source: 'rebill-legacy', paymentMode: 'subscription',
        ...rebillFields,
      });
    }

    // 5) AHORA sí: cancelar la sub vieja en MP (acá paran los reintentos). Si MP falla y no
    // quedó cancelada, devolvemos el link nuevo igual con aviso (cancelarla desde el panel MP).
    // Caso manual sin sub encontrada: no hay nada que cancelar → se avisa en la respuesta.
    let viejaCancelada = false;
    if (oldSubId) {
      viejaCancelada = true;
      try { await cancelSubscription(oldSubId); }
      catch {
        const st = await getSubscriptionStatus(oldSubId);
        viejaCancelada = st === 'cancelled';
      }
    }

    // 6) Mail al cliente + caches + auditoría.
    let emailEnviado = false;
    try { await sendRebillEmail(mailCliente, nombre, initPoint, code || undefined, monto); emailEnviado = true; }
    catch (e) { console.warn('[rebill] mail fail', e); }
    invalidateSubsCache();
    invalidateRechazadosCache();
    await logAudit({
      actor: String((req as unknown as { email?: string }).email || 'admin'), via: 'admin', role: 'admin',
      action: 'reenvio_link_cobro', entity: 'reservation', entityId: resId,
      branchId: String(room?.['branchId'] || reservation?.sucursalId || 'nordelta'),
      detail: { baulera: code || null, cliente: nombre, monto, subVieja: oldSubId || null, subNueva: nuevaSubId, viejaCancelada, emailEnviado, legacy: !reservation },
    });

    res.json({ ok: true, reservationId: resId, initPoint, viejaCancelada, subViejaEncontrada: !!oldSubId, emailEnviado, email: mailCliente });
  } catch (err) {
    console.error('POST /admin/reservations/rebill error:', err);
    res.status(500).json({ error: 'No se pudo generar el nuevo link de cobro', detail: err instanceof Error ? err.message : String(err) });
  }
});

// GET /admin/reservations/:id/mp-candidates — para VINCULAR una suscripción de MP a esta reserva.
// Caso real (15/07, Rivas): alta MANUAL o cliente que pagó con OTRA cuenta de MP → la sub quedó
// "suelta" (sin código de baulera, sin linkear) → los cobros/rechazos futuros no se detectan.
// Busca subs MP vivas candidatas (mismo email del cliente, o monto cercano ±30%) para que el
// operador ELIJA (la identidad la confirma el humano — nunca se ata sola, igual que el anti-cruce).
adminReservationsRouter.get('/:id/mp-candidates', requireAuth, async (req, res: Response) => {
  try {
    const r = await getReservation(req.params.id);
    if (!r) { res.status(404).json({ error: 'Reserva no encontrada' }); return; }
    const code = String(r.bauleraCodigo || '').trim().toUpperCase();
    const email = String(r.customerEmail || '').trim().toLowerCase();
    const monthly = Number(r.monthly) || 0;
    const all = await searchSubscriptionsCached();
    const cand = all
      .filter((s) => s.status === 'authorized' || s.status === 'pending')
      .map((s) => {
        const refUp = String(s.externalReference || '').toUpperCase();
        const mismoEmail = !!email && String(s.payerEmail || '').toLowerCase() === email;
        const yaEstaBaulera = !!code && refUp.includes(code);
        const yaOtraBaulera = /BAULERA/.test(refUp) && !yaEstaBaulera;
        const cerca = monthly > 0 ? Math.abs(s.amount - monthly) / monthly : 1;
        return { id: s.id, amount: s.amount, status: s.status, payerEmail: s.payerEmail || '', ref: s.externalReference || '', mismoEmail, yaEstaBaulera, yaOtraBaulera, cerca };
      })
      .filter((c) => c.mismoEmail || c.yaEstaBaulera || c.cerca <= 0.30)
      .sort((a, b) => (Number(b.mismoEmail) - Number(a.mismoEmail)) || (Number(a.yaOtraBaulera) - Number(b.yaOtraBaulera)) || (a.cerca - b.cerca))
      .slice(0, 20);
    res.json({ baulera: code, email, monthly, candidatos: cand });
  } catch (err) {
    console.error('GET /admin/reservations/:id/mp-candidates error:', err);
    res.status(500).json({ error: 'No se pudieron buscar suscripciones' });
  }
});

// POST /admin/reservations/:id/vincular-mp  { subId, forzar? } — ATA una suscripción de MP a la
// reserva: (1) estampa el CÓDIGO DE BAULERA en la referencia externa de la sub (así los cobros y
// rechazos futuros SÍ se detectan/titilan y el ticket de MP muestra la baulera), (2) guarda el
// preapprovalId en la reserva, (3) la activa + asigna la baulera si estaba pendiente. Cierra el
// cabo suelto del alta manual. Guard: si la sub ya nombra OTRA baulera, no la pisa sin `forzar`.
adminReservationsRouter.post('/:id/vincular-mp', requireAuth, async (req, res: Response) => {
  try {
    const subId = String((req.body || {}).subId || '').trim();
    if (!subId) { res.status(400).json({ error: 'Elegí la suscripción a vincular' }); return; }
    const r = await getReservation(req.params.id);
    if (!r) { res.status(404).json({ error: 'Reserva no encontrada' }); return; }
    const code = String(r.bauleraCodigo || '').trim().toUpperCase();
    const det = await getPreapprovalDetail(subId);
    if (!det) { res.status(404).json({ error: 'La suscripción no existe en MP' }); return; }
    const refUp = String(det.externalReference || '').toUpperCase();
    if (/BAULERA/.test(refUp) && code && !refUp.includes(code) && (req.body || {}).forzar !== true) {
      res.status(409).json({ error: `Esa suscripción ya figura vinculada a otra baulera (${det.externalReference}). Revisá antes de reasignarla.`, refActual: det.externalReference });
      return;
    }
    const stamped = code ? await setPreapprovalExternalReference(subId, `MiContainer Baulera ${r.bauleraCodigo}`) : false;
    const activar = r.status === 'pending_payment' && (det.status === 'authorized' || det.status === 'pending');
    await updateReservation(r.id, {
      mpPreapprovalId: subId,
      mpSubscriptionStatus: det.status === 'authorized' ? 'authorized' : 'pending',
      ...(activar ? { status: 'active' } : {}),
    } as never);
    let assignedRoom: string | null = null;
    if (activar) assignedRoom = await assignRoomForReservation({ ...r, status: 'active', mpPreapprovalId: subId } as never, r.storageRoomId);
    invalidateSubsCache();
    invalidateRechazadosCache();
    await logAudit({
      actor: (req as unknown as { email?: string }).email || 'admin', via: 'admin',
      action: 'sub_vinculada', entity: 'reservation', entityId: r.id,
      detail: { baulera: code || null, subId, refEstampada: stamped, activada: activar, room: assignedRoom, payerEmail: det.payerEmail || null },
    });
    res.json({ ok: true, subId, refEstampada: stamped, activada: activar, baulera: code, room: assignedRoom });
  } catch (err) {
    console.error('POST /admin/reservations/:id/vincular-mp error:', err);
    res.status(500).json({ error: 'No se pudo vincular la suscripción', detail: err instanceof Error ? err.message : String(err) });
  }
});

// Helper compartido: aplica el cambio de monto a la sub de MP de una reserva + sincroniza la base
// (reservations.monthly + orden espejo + storageRooms.price) + auditoría. Lo usan el cambio por
// reserva (:id) y el cambio por baulera (botón de Tarifas). El caller garantiza mpPreapprovalId.
// El monto nuevo rige para los PRÓXIMOS cobros (no retroactivo). NO manda mail al cliente.
async function aplicarCambioPrecioSub(
  r: { id: string; monthly?: number; mpPreapprovalId?: string; bauleraCodigo?: string | null; storageRoomId?: string | null },
  nuevo: number, actor: string,
): Promise<number> {
  const anterior = Number(r.monthly) || 0;
  // 1) MP: cambia el monto de ESTA suscripción. Si nació de un plan, igual toma el PUT individual y
  //    se desacopla del monto del plan (mismo comportamiento probado del reprice por medida).
  await updateSubscriptionAmount(String(r.mpPreapprovalId), nuevo);
  // 2) Sincroniza la base igual que applyTarget del reprice: reserva + orden espejo + ficha de baulera
  //    (Inventario y el cobro manual leen room.price — sin esto quedaba el precio viejo tras el cambio).
  await updateReservation(r.id, { monthly: nuevo } as never);
  try {
    const orderRef = db.collection('reservationOrders').doc(`order-online-${r.id}`);
    const orderSnap = await orderRef.get();
    if (orderSnap.exists) await orderRef.set({ monthlyPrice: nuevo, updatedAt: new Date().toISOString() }, { merge: true });
    if (r.storageRoomId) await db.collection('storageRooms').doc(String(r.storageRoomId)).set({ price: nuevo, updatedAt: new Date().toISOString() }, { merge: true });
  } catch (e) { console.warn('[cambiar-precio] sync base parcial:', e); }
  invalidateSubsCache();
  await logAudit({
    actor: actor || 'admin', via: 'admin',
    action: 'precio_sub_cambiado', entity: 'reservation', entityId: r.id,
    detail: { baulera: r.bauleraCodigo || null, subId: r.mpPreapprovalId, anterior, nuevo },
  });
  return anterior;
}

// POST /admin/reservations/:id/cambiar-precio  { nuevo } — cambia el monto mensual de la suscripción
// de UN cliente puntual (reprice individual estilo Netflix, NO por medida como Tarifas). Requiere la
// sub ya vinculada (mpPreapprovalId) — si está suelta, primero se usa el botón Vincular MP.
adminReservationsRouter.post('/:id/cambiar-precio', requireAuth, async (req, res: Response) => {
  try {
    const nuevo = Math.round(Number((req.body || {}).nuevo));
    if (!Number.isFinite(nuevo) || nuevo <= 0) { res.status(400).json({ error: 'Monto inválido' }); return; }
    const r = await getReservation(req.params.id);
    if (!r) { res.status(404).json({ error: 'Reserva no encontrada' }); return; }
    if (!r.mpPreapprovalId) {
      res.status(409).json({ error: 'Esta reserva no tiene una suscripción de MP vinculada. Vinculá la sub primero (botón Vincular MP).' });
      return;
    }
    const anterior = await aplicarCambioPrecioSub(r as never, nuevo, (req as unknown as { email?: string }).email || 'admin');
    res.json({ ok: true, subId: r.mpPreapprovalId, anterior, nuevo, baulera: r.bauleraCodigo || null });
  } catch (err) {
    console.error('POST /admin/reservations/:id/cambiar-precio error:', err);
    res.status(500).json({ error: 'No se pudo cambiar el precio en MP', detail: err instanceof Error ? err.message : String(err) });
  }
});

// POST /admin/reservations/cambiar-precio-baulera  { code, nuevo } — MISMO cambio pero ubicando la
// reserva por CÓDIGO de baulera (botón de Tarifas → "Ajuste por baulera"). Toma la reserva ACTIVA de
// esa baulera (getReservationByBauleraCodigo prioriza activa > pendiente > última). Es el punto de uso
// natural: ahí se ve baulera + inquilino + precio. Requiere alquiler activo con sub vinculada.
adminReservationsRouter.post('/cambiar-precio-baulera', requireAuth, async (req, res: Response) => {
  try {
    const code = String((req.body || {}).code || '').trim().toUpperCase();
    const nuevo = Math.round(Number((req.body || {}).nuevo));
    if (!code) { res.status(400).json({ error: 'Falta el código de baulera' }); return; }
    if (!Number.isFinite(nuevo) || nuevo <= 0) { res.status(400).json({ error: 'Monto inválido' }); return; }
    const r = await getReservationByBauleraCodigo(code);
    if (!r) { res.status(404).json({ error: `No hay reserva para la baulera ${code}` }); return; }
    if (r.status !== 'active') { res.status(409).json({ error: `La baulera ${code} no tiene un alquiler activo (estado: ${r.status}).` }); return; }
    if (!r.mpPreapprovalId) { res.status(409).json({ error: `La baulera ${code} no tiene una suscripción de MP vinculada. Vinculála primero desde Ventas → Vincular MP.` }); return; }
    const anterior = await aplicarCambioPrecioSub(r as never, nuevo, (req as unknown as { email?: string }).email || 'admin');
    res.json({ ok: true, code, cliente: r.customerName || r.customerEmail || '', subId: r.mpPreapprovalId, anterior, nuevo });
  } catch (err) {
    console.error('POST /admin/reservations/cambiar-precio-baulera error:', err);
    res.status(500).json({ error: 'No se pudo cambiar el precio en MP', detail: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /admin/reservations/:id — eliminar una solicitud/reserva (ej. pendiente sin pagar).
// Deja AUDITORÍA con una copia de los datos (14/07: se borró la reserva activa de A3-037 sin
// rastro de quién/cuándo — el snapshot en audit_log permite reconstruirla si fue un error).
adminReservationsRouter.delete('/:id', requireAuth, async (req, res: Response) => {
  try {
    const ref = db.collection('reservations').doc(req.params.id);
    const snap = await ref.get();
    const datos = snap.exists ? (snap.data() as Record<string, unknown>) : null;
    await ref.delete();
    await logAudit({
      actor: (req as unknown as { email?: string }).email || (req as unknown as { uid?: string }).uid || 'admin',
      via: 'admin', action: 'reserva_eliminada', entity: 'reservation', entityId: req.params.id,
      detail: { baulera: (datos?.['bauleraCodigo'] as string) || null, status: (datos?.['status'] as string) || null, copia: datos || null },
    });
    res.json({ message: 'Deleted' });
  } catch (err) {
    console.error('DELETE /admin/reservations/:id error:', err);
    res.status(500).json({ error: 'Could not delete reservation' });
  }
});
