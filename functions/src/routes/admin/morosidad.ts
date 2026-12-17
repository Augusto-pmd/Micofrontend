import { Router, Request, Response } from 'express';
import { leerEstudio, MESES_MAX } from '../../services/morosidad.service';
import { hoyAR } from '../../services/transfer.service';

// ESTUDIO DE MOROSIDAD — solo dueños (requireOwner se monta en index.ts). SOLO LECTURA.
export const morosidadRouter = Router();

// GET /admin/morosidad?meses=12&refresh=1   (&diag=1 agrega como viene cada pago desde Mercado Pago, sin datos personales)
morosidadRouter.get('/', async (req: Request, res: Response) => {
  try {
    const pedido = Number(req.query['meses']);
    const meses = Number.isFinite(pedido) && pedido >= 1 ? Math.min(MESES_MAX, Math.floor(pedido)) : 12;
    res.json(await leerEstudio(meses, hoyAR(), req.query['refresh'] === '1', req.query['diag'] === '1'));
  } catch (err) {
    // Sin dato de Mercado Pago no hay estudio: se avisa, nunca se muestra un cero.
    console.error('[morosidad] GET:', err);
    res.status(502).json({ error: 'Mercado Pago no responde. Probá de nuevo en unos minutos.' });
  }
});
