import request from 'supertest';
import express from 'express';

// Las consolas de diagnóstico leen datos de clientes y de Mercado Pago.
// Este test garantiza que NINGUNA responde sin el token (x-diag-token = SYNC_TOKEN).
// Si alguien saca el candado de diagopen.ts o de diag.ts, este test falla.

jest.mock('../../src/services/mercadopago.service', () => ({
  getPreapprovalDetail: jest.fn(),
  searchSubscriptions: jest.fn(),
}));
jest.mock('../../src/services/pricing.service', () => ({
  getPricingByM2: jest.fn(),
}));

import { diagOpenRouter } from '../../src/routes/diagopen';
import { diagRouter } from '../../src/routes/diag';

const app = express();
app.use('/kx7m-consola', diagOpenRouter);
app.use('/diag', diagRouter);

const CONSOLAS = ['/kx7m-consola/?what=panorama', '/kx7m-consola/?what=deudas', '/diag/?what=audit'];

describe('consolas de diagnóstico: candado por token', () => {
  const original = process.env['SYNC_TOKEN'];
  afterEach(() => {
    if (original === undefined) delete process.env['SYNC_TOKEN'];
    else process.env['SYNC_TOKEN'] = original;
  });

  it.each(CONSOLAS)('%s sin token -> 401', async (url) => {
    process.env['SYNC_TOKEN'] = 'token-de-prueba';
    const res = await request(app).get(url);
    expect(res.status).toBe(401);
  });

  it.each(CONSOLAS)('%s con token equivocado -> 401', async (url) => {
    process.env['SYNC_TOKEN'] = 'token-de-prueba';
    const res = await request(app).get(url).set('x-diag-token', 'otro');
    expect(res.status).toBe(401);
  });

  it.each(CONSOLAS)('%s sin SYNC_TOKEN configurado -> 503 (cerrada)', async (url) => {
    delete process.env['SYNC_TOKEN'];
    const res = await request(app).get(url).set('x-diag-token', '');
    expect(res.status).toBe(503);
  });

  it('con el token correcto pasa el candado (no 401/503)', async () => {
    process.env['SYNC_TOKEN'] = 'token-de-prueba';
    const res = await request(app).get('/kx7m-consola/?what=inexistente').set('x-diag-token', 'token-de-prueba');
    expect([401, 503]).not.toContain(res.status);
  });
});
