import request from 'supertest';
import express from 'express';

process.env['FUNCTIONS_EMULATOR'] = 'true';

import { db } from '../src/config/firebase';
import { customersRouter } from '../src/routes/admin/customers';

jest.setTimeout(30000);
const app = express();
app.use(express.json());
app.use('/c', customersRouter);

const poner = (id: string, x: Record<string, unknown>) => db.collection('customers').doc(id).set({ firstName: 'Ana', lastName: 'Prueba', ...x });

beforeEach(async () => {
  for (const col of ['customers', 'storageRooms']) { const s = await db.collection(col).get(); await Promise.all(s.docs.map((d) => d.ref.delete())); }
  await poner('nuevo', { firstName: 'Caro', createdAt: '2026-11-03T10:00:00.000Z', email: 'caro@test.com' });
  await poner('viejo', { firstName: 'Beto', createdAt: '2026-01-10T10:00:00.000Z' });
  // Cliente de la importación vieja: sin fecha de alta y cargado dos veces (caso A1-002).
  await poner('cust-72', { firstName: 'Dora', contractNumber: 72, bauleraCodigo: 'A1-002', dni: '30111222' });
  await poner('cust-nordelta-72', { firstName: 'Dora', contractNumber: 72, bauleraCodigo: 'A1-002', branchId: 'nordelta' });
  await poner('sin-fecha', { firstName: 'Abel' });
  await db.collection('storageRooms').doc('r1').set({ space: 'A1-002', status: 'occupied', customerId: 'cust-nordelta-72' });
});

describe('GET /customer', () => {
  it('lista a todos, tengan o no fecha de alta, y una sola vez a cada uno', async () => {
    const res = await request(app).get('/c?page=1&limit=10');
    expect(res.status).toBe(200);
    expect(res.body.data.map((c: { id: string }) => c.id)).toEqual(['nuevo', 'viejo', 'sin-fecha', 'cust-nordelta-72']);
    expect(res.body).toMatchObject({ total: 4, page: 1, limit: 10, totalPages: 1, nextCursor: null });
    expect(res.body.data[0]).toMatchObject({ fullName: 'Caro Prueba', user: { firstName: 'Caro', email: 'caro@test.com' } });
  });
  it('pagina sobre el total real', async () => {
    const p1 = await request(app).get('/c?page=1&limit=3');
    const p2 = await request(app).get('/c?page=2&limit=3');
    expect(p1.body).toMatchObject({ total: 4, totalPages: 2 });
    expect(p1.body.data.length).toBe(3);
    expect(p2.body.data.map((c: { id: string }) => c.id)).toEqual(['cust-nordelta-72']);
    expect((await request(app).get('/c?page=9&limit=3')).body.data).toEqual([]);
  });
  it('la búsqueda encuentra a un cliente sin fecha de alta, también por su baulera', async () => {
    expect((await request(app).get('/c?search=dora')).body.data.map((c: { id: string }) => c.id)).toEqual(['cust-nordelta-72']);
    expect((await request(app).get('/c?search=A1-002')).body.data.map((c: { id: string }) => c.id)).toEqual(['cust-nordelta-72']);
    expect((await request(app).get('/c?search=abel')).body.total).toBe(1);
    expect((await request(app).get('/c?search=nadie')).body).toMatchObject({ total: 0, totalPages: 1, data: [] });
  });
  it('no modifica ningún registro', async () => {
    const antes = (await db.collection('customers').get()).docs.map((d) => JSON.stringify(d.data())).sort();
    await request(app).get('/c?page=1&limit=10'); await request(app).get('/c?search=dora');
    expect((await db.collection('customers').get()).docs.map((d) => JSON.stringify(d.data())).sort()).toEqual(antes);
  });
});
