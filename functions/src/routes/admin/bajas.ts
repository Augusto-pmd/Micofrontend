import { Router, Request, Response } from 'express';
import { AuthenticatedRequest } from '../../middleware/requireAuth';
import { listarBajas, editarBaja, BajaError } from '../../services/registroBajas.service';

// REGISTRO DE BAJAS (pantalla «Bajas» del panel). Montado con requireAuth + requireStaff.
// Las bajas nacen solas (ver services/registroBajas.service.ts): acá solo se listan y se completan.
export const bajasRouter = Router();
const actorOf = (req: Request) => (req as AuthenticatedRequest).email || 'admin';

// GET /admin/bajas — todas, la más reciente primero
bajasRouter.get('/', async (_req: Request, res: Response) => {
  try {
    const data = await listarBajas();
    res.json({ data, total: data.length });
  } catch (err) {
    console.error('[bajas] GET:', err);
    res.status(500).json({ error: 'No se pudieron leer las bajas' });
  }
});

// PATCH /admin/bajas/:id { motivo?, nota?, saldo?, pedidaPor?, ocupaHasta?, inicio?, entregadaEl?, estado?, cliente? }
// Completar o corregir el registro. No toca bauleras, ventas ni Mercado Pago.
// OJO: index.ts convierte todo PATCH en PUT (salvo /admin/reservations), así que en la aplicación
// real esta ruta llega como PUT. Se registra con los dos verbos (lo atrapó el ensayo general del 16/12).
const guardar = async (req: Request, res: Response) => {
  try {
    res.json(await editarBaja(String(req.params['id']), (req.body || {}) as Record<string, unknown>, actorOf(req)));
  } catch (err) {
    if (err instanceof BajaError) { res.status(err.code === 'no_existe' ? 404 : 400).json({ code: err.code, error: err.message }); return; }
    console.error('[bajas] PATCH:', err);
    res.status(500).json({ error: 'No se pudo guardar la baja' });
  }
};
bajasRouter.put('/:id', guardar);
bajasRouter.patch('/:id', guardar);
