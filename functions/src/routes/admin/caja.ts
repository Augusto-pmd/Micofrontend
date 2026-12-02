import { Router, Request, Response } from 'express';
import { AuthenticatedRequest } from '../../middleware/requireAuth';
import { fetchMonth } from '../../services/mpPayments.service';
import { transfersOfMonth, esMes, hoyAR } from '../../services/transfer.service';
import { armarCaja, addExpense, voidExpense, expensesUpTo, getClose, setClose, pendienteDelMes, CajaError } from '../../services/caja.service';
import { searchSubscriptionsCached } from '../../services/mercadopago.service';
import { logAudit } from '../../services/audit.service';

// CAJA DEL MES — solo dueños (requireOwner se monta en index.ts).
export const cajaRouter = Router();
const actorOf = (req: Request) => (req as AuthenticatedRequest).email || 'dueño';

function fail(res: Response, err: unknown, donde: string): void {
  if (err instanceof CajaError) { res.status(err.code === 'no_existe' ? 404 : 400).json({ error: err.message }); return; }
  console.error(`[caja] ${donde}:`, err);
  res.status(500).json({ error: 'No se pudo completar la operación' });
}

// POST /admin/caja/expenses — cargar un gasto
cajaRouter.post('/expenses', async (req: Request, res: Response) => {
  try {
    const e = await addExpense((req.body || {}) as Record<string, unknown>, actorOf(req));
    await logAudit({ actor: actorOf(req), action: 'gasto_cargado', entity: 'expense', entityId: e.id, detail: { mes: e.month, proveedor: e.provider, neto: e.amountNet, tipo: e.type } });
    res.status(201).json(e);
  } catch (err) { fail(res, err, 'POST expenses'); }
});

// POST /admin/caja/expenses/:id/void — anular (no se borra)
cajaRouter.post('/expenses/:id/void', async (req: Request, res: Response) => {
  try {
    const e = await voidExpense(String(req.params['id']), actorOf(req));
    await logAudit({ actor: actorOf(req), action: 'gasto_anulado', entity: 'expense', entityId: e.id, detail: { mes: e.month, proveedor: e.provider, neto: e.amountNet } });
    res.json(e);
  } catch (err) { fail(res, err, 'void expense'); }
});

// PUT /admin/caja/:month/close { invoicedNet } — facturado real de CORDIS (null = sacarlo)
cajaRouter.put('/:month/close', async (req: Request, res: Response) => {
  try {
    const month = String(req.params['month']);
    const raw = (req.body || {})['invoicedNet'];
    const neto = raw === null || raw === undefined || raw === '' ? null : Number(raw);
    await setClose(month, neto, actorOf(req));
    await logAudit({ actor: actorOf(req), action: neto === null ? 'facturado_real_quitado' : 'facturado_real_cargado', entity: 'monthlyClose', entityId: month, detail: { neto } });
    res.json({ ok: true });
  } catch (err) { fail(res, err, 'PUT close'); }
});

// GET /admin/caja/:month?refresh=1
cajaRouter.get('/:month', async (req: Request, res: Response) => {
  try {
    const month = String(req.params['month']);
    if (!esMes(month) || month > hoyAR().slice(0, 7)) { res.status(400).json({ error: 'Mes inválido' }); return; }
    const [mp, transfers, expenses, close] = await Promise.all([
      fetchMonth(month, req.query['refresh'] === '1').catch((e: unknown) => ({ error: e instanceof Error ? e.message : 'Mercado Pago no responde' })),
      transfersOfMonth(month), expensesUpTo(month), getClose(month),
    ]);
    const totalTransf = transfers.reduce((s, t) => s + t.amount, 0);
    const gastos = expenses.filter((e) => e.month === month).sort((a, b) => b.date.localeCompare(a.date));
    // Sin dato de MP no hay caja: se avisa, NUNCA se muestra un total con cero.
    if ('error' in mp) {
      res.json({ month, mpError: mp.error, caja: null, mp: null, transfers, gastos, close });
      return;
    }
    // Solo en el mes en curso: lo esperado por suscripciones y lo que falta debitar. Es un dato
    // aparte (no entra en ningún total); si Mercado Pago no lo da, simplemente no se muestra.
    const pendienteMp = month === hoyAR().slice(0, 7)
      ? await searchSubscriptionsCached().then((subs) => pendienteDelMes(month, subs)).catch(() => null)
      : null;
    res.json({ month, mpError: null, mp, caja: armarCaja({ month, mp, transfers: totalTransf, expenses, close }), pendienteMp, transfers, gastos, close });
  } catch (err) { fail(res, err, 'GET'); }
});
