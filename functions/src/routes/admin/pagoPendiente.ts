import { Router, Request, Response } from 'express';
import { AuthenticatedRequest } from '../../middleware/requireAuth';
import { marcarPagoPendiente, marcarAlDia, cambiarDebeDesde, generarLinkResuscripcion, PagoPendienteError } from '../../services/pagoPendiente.service';
import { invalidateRechazadosCache } from './pricing';

// OCUPADA · PAGO PENDIENTE y link de re-suscripción (ficha de Inventario). Montado con
// requireAuth + requireStaff. Las reglas están en services/pagoPendiente.service.ts.
export const pagoPendienteRouter = Router();
const actorOf = (req: Request) => (req as AuthenticatedRequest).email || 'admin';

function fail(res: Response, err: unknown, donde: string): void {
  if (err instanceof PagoPendienteError) {
    res.status(err.code === 'no_existe' ? 404 : err.code === 'invalido' ? 400 : err.code === 'mp' ? 502 : 409).json({ code: err.code, error: err.message });
    return;
  }
  console.error(`[pago-pendiente] ${donde}:`, err);
  res.status(500).json({ error: 'No se pudo completar la operación' });
}

// POST /admin/pago-pendiente/:roomId/marcar { nombre, email?, telefono?, dni?, debeDesde?: 'YYYY-MM' }
// Baulera que figura libre o bloqueada pero tiene a alguien adentro → ocupada con pago pendiente.
pagoPendienteRouter.post('/:roomId/marcar', async (req: Request, res: Response) => {
  try {
    const b = (req.body || {}) as Record<string, string | undefined>;
    const r = await marcarPagoPendiente(req.params['roomId'], { nombre: b['nombre'], email: b['email'], telefono: b['telefono'], dni: b['dni'], debeDesde: b['debeDesde'] }, actorOf(req));
    invalidateRechazadosCache();
    res.json({ ok: true, ...r });
  } catch (err) { fail(res, err, 'marcar'); }
});

// POST /admin/pago-pendiente/:roomId/desde { debeDesde: 'YYYY-MM' } — corregir desde qué mes debe.
pagoPendienteRouter.post('/:roomId/desde', async (req: Request, res: Response) => {
  try {
    const r = await cambiarDebeDesde(req.params['roomId'], (req.body || {})['debeDesde'], actorOf(req));
    res.json({ ok: true, ...r });
  } catch (err) { fail(res, err, 'desde'); }
});

// POST /admin/pago-pendiente/:roomId/al-dia { nota? } — el cliente regularizó por otro medio.
pagoPendienteRouter.post('/:roomId/al-dia', async (req: Request, res: Response) => {
  try {
    const r = await marcarAlDia(req.params['roomId'], actorOf(req), String((req.body || {})['nota'] || ''));
    invalidateRechazadosCache();
    res.json({ ok: true, ...r });
  } catch (err) { fail(res, err, 'al-dia'); }
});

// POST /admin/pago-pendiente/:roomId/link { monto?, desde?: 'hoy' | 'proximo_1' }
// Link de suscripción para quien YA ocupa la baulera. Vale 48 horas; uno solo vivo por baulera.
pagoPendienteRouter.post('/:roomId/link', async (req: Request, res: Response) => {
  try {
    const b = (req.body || {}) as Record<string, unknown>;
    const monto = b['monto'] === undefined || b['monto'] === null || b['monto'] === '' ? undefined : Number(b['monto']);
    if (monto !== undefined && !(Number.isFinite(monto) && monto > 0)) { res.status(400).json({ code: 'invalido', error: 'El importe mensual no es válido' }); return; }
    const r = await generarLinkResuscripcion({ roomId: req.params['roomId'], monto, desde: String(b['desde'] || 'hoy'), actor: actorOf(req) });
    res.status(201).json({ ok: true, ...r });
  } catch (err) { fail(res, err, 'link'); }
});
