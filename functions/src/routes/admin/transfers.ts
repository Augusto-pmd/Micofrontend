import { Router, Request, Response } from 'express';
import { AuthenticatedRequest } from '../../middleware/requireAuth';
import { db } from '../../config/firebase';
import { registerTransfer, voidTransfer, listRoomTransfers, roomsMissingTransfer, validarTransferencia, mesesDesde, esMes, hoyAR, TransferError } from '../../services/transfer.service';
import { getPendingDebtByBaulera } from '../../services/debts.service';
import { searchSubscriptionsCached } from '../../services/mercadopago.service';
import { canon, codigoDeRef } from '../../utils/bauleraCode';
import { invalidateRechazadosCache } from './pricing';
import { logAudit } from '../../services/audit.service';

// TRANSFERENCIAS MENSUALES (ficha de Inventario). Montado con requireAuth + requireStaff.
export const transfersRouter = Router();
const DIA_AVISO = 10; // desde este día se avisa quién no tiene cargado el mes (propuesta 02/12/2026)
const actorOf = (req: Request) => (req as AuthenticatedRequest).email || 'admin';

function fail(res: Response, err: unknown, donde: string): void {
  if (err instanceof TransferError) {
    res.status(err.code === 'no_existe' ? 404 : err.code === 'invalido' ? 400 : 409).json({ code: err.code, error: err.message });
    return;
  }
  console.error(`[transfers] ${donde}:`, err);
  res.status(500).json({ error: 'No se pudo completar la operación' });
}

// POST /admin/transfers { roomId, amount, paidOn, firstPeriod, months, receipt?, confirmar? }
transfersRouter.post('/', async (req: Request, res: Response) => {
  try {
    const b = (req.body || {}) as Record<string, unknown>;
    const roomId = String(b['roomId'] || '');
    const amount = Number(b['amount']);
    const paidOn = String(b['paidOn'] || '');
    const primerMes = String(b['firstPeriod'] || '');
    const months = Math.round(Number(b['months']) || 1);
    if (!roomId) throw new TransferError('invalido', 'Falta la baulera');
    if (!esMes(primerMes) || !(months >= 1 && months <= 24)) throw new TransferError('invalido', 'Elegí qué meses cubre (entre 1 y 24)');
    const periods = mesesDesde(primerMes, months);
    validarTransferencia({ amount, paidOn, periods });

    const snap = await db.collection('storageRooms').doc(roomId).get();
    if (!snap.exists) throw new TransferError('no_existe', 'Baulera no encontrada');
    const room = snap.data() as Record<string, unknown>;
    const code = String(room['space'] || room['name'] || '');

    // Link de deuda vivo: se frena. Si el cliente lo paga después, pagaría dos veces.
    const deuda = await getPendingDebtByBaulera(code);
    if (deuda) {
      res.status(409).json({ code: 'deuda_viva', error: `${code} tiene un link de deuda sin pagar ($${Number(deuda.monto).toLocaleString('es-AR')}). Anulá ese link primero, así el cliente no paga dos veces.` });
      return;
    }

    // Débito automático vivo. Si Mercado Pago no responde, no se asume que no hay: se avisa.
    const avisos: string[] = [];
    let subViva = false;
    try {
      const subs = await searchSubscriptionsCached();
      subViva = subs.some((s) => (s.status === 'authorized' || s.status === 'paused') && codigoDeRef(s.externalReference) === canon(code));
      if (subViva) avisos.push(`${code} tiene débito automático en Mercado Pago: también le puede cobrar estos meses.`);
    } catch {
      subViva = true; // sin dato: no se marca como "paga por transferencia"
      avisos.push('No se pudo consultar Mercado Pago: revisá que la baulera no tenga débito automático.');
    }
    const esperado = (Number(room['price']) || 0) * months;
    if (esperado > 0 && Math.abs(esperado - amount) > 1) {
      avisos.push(`El importe es $${amount.toLocaleString('es-AR')} y lo esperado es $${esperado.toLocaleString('es-AR')} (${months} ${months === 1 ? 'mes' : 'meses'}).`);
    }
    if (avisos.length && b['confirmar'] !== true) { res.status(409).json({ code: 'confirmar', avisos, error: 'Hay avisos para confirmar' }); return; }

    const t = await registerTransfer({ roomId, amount, paidOn, periods, receipt: b['receipt'] ? String(b['receipt']) : null, actor: actorOf(req), markRoom: !subViva });
    invalidateRechazadosCache();
    await logAudit({ actor: actorOf(req), action: 'transferencia_cargada', entity: 'payment', entityId: t.id, detail: { baulera: code, cliente: t.customerName, importe: t.amount, fecha: t.paidOn, meses: t.periods, avisosConfirmados: avisos } });
    res.status(201).json(t);
  } catch (err) { fail(res, err, 'POST'); }
});

// GET /admin/transfers/missing — quién paga por transferencia y no tiene cargado el mes en curso
transfersRouter.get('/missing', async (_req: Request, res: Response) => {
  try {
    const hoy = hoyAR();
    const month = hoy.slice(0, 7);
    const activo = Number(hoy.slice(8, 10)) >= DIA_AVISO;
    res.json({ month, desdeDia: DIA_AVISO, activo, data: activo ? await roomsMissingTransfer(month) : [] });
  } catch (err) { fail(res, err, 'missing'); }
});

// GET /admin/transfers/room/:roomId
transfersRouter.get('/room/:roomId', async (req: Request, res: Response) => {
  try { res.json({ data: await listRoomTransfers(String(req.params['roomId'])) }); }
  catch (err) { fail(res, err, 'GET room'); }
});

// POST /admin/transfers/:id/void { reason }
transfersRouter.post('/:id/void', async (req: Request, res: Response) => {
  try {
    const reason = String((req.body || {})['reason'] || '').trim().slice(0, 200);
    if (!reason) throw new TransferError('invalido', 'Poné el motivo de la anulación');
    const t = await voidTransfer(String(req.params['id']), actorOf(req), reason);
    invalidateRechazadosCache();
    await logAudit({ actor: actorOf(req), action: 'transferencia_anulada', entity: 'payment', entityId: t.id, detail: { baulera: t.bauleraCodigo, importe: t.amount, meses: t.periods, motivo: reason } });
    res.json(t);
  } catch (err) { fail(res, err, 'void'); }
});
