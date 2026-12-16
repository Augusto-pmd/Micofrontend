import request from 'supertest';
import express from 'express';

process.env['FUNCTIONS_EMULATOR'] = 'true';

import { Timestamp } from 'firebase-admin/firestore';
import { db } from '../src/config/firebase';
import { adminReservationsRouter } from '../src/routes/admin/reservations';

jest.setTimeout(30000);
const app = express();
app.use(express.json());
app.use('/r', adminReservationsRouter);

const venta = async () => (await db.collection('reservations').doc('MC-1').get()).data() as Record<string, unknown>;
const marcar = (body: Record<string, unknown>, id = 'MC-1') => request(app).post(`/r/${id}/addon-entregado`).send(body);

beforeEach(async () => {
  for (const c of ['reservations', 'audit_log', 'storageRooms']) { const s = await db.collection(c).get(); await Promise.all(s.docs.map((d) => d.ref.delete())); }
  await db.collection('reservations').doc('MC-1').set({ id: 'MC-1', status: 'active', bauleraCodigo: 'A2-003', storageRoomId: 'r1', addons: ['pickup', 'pack', 'lock'], customerName: 'Ana Prueba', monthly: 100, sucursalId: 'nordelta', createdAt: Timestamp.now() });
});

describe('entregas de candado y kit', () => {
  it('marca un adicional como entregado, con fecha y quién, sin tocar nada más de la venta', async () => {
    const antes = await venta();
    expect((await marcar({ addon: 'lock' })).status).toBe(200);
    const v = await venta();
    expect((v['addonsEntregados'] as Record<string, { at: string; by: string }>)['lock']).toMatchObject({ by: expect.any(String), at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    expect({ ...v, addonsEntregados: undefined }).toEqual({ ...antes, addonsEntregados: undefined });
    expect((await db.collection('audit_log').get()).docs.map((d) => d.data()['action'])).toEqual(['adicional_entregado']);
  });
  it('cada adicional se marca por separado y se puede deshacer', async () => {
    await marcar({ addon: 'lock' }); await marcar({ addon: 'pack' });
    expect(Object.keys((await venta())['addonsEntregados'] as object).sort()).toEqual(['lock', 'pack']);
    expect((await marcar({ addon: 'lock', hecho: false })).status).toBe(200);
    expect(Object.keys((await venta())['addonsEntregados'] as object)).toEqual(['pack']);
  });
  it('la lista de ventas informa lo entregado', async () => {
    await marcar({ addon: 'pack' });
    const res = await request(app).get('/r?limit=10');
    expect(res.status).toBe(200);
    const fila = res.body.data.find((x: { id: string }) => x.id === 'MC-1');
    expect(fila.addons).toEqual(['pickup', 'pack', 'lock']);
    expect(Object.keys(fila.addonsEntregados)).toEqual(['pack']);
  });
  it('adicional inválido → 400; la venta no lo tiene → 409; venta inexistente → 404', async () => {
    expect((await marcar({ addon: 'insure' })).status).toBe(400);
    expect((await marcar({})).status).toBe(400);
    await db.collection('reservations').doc('MC-1').update({ addons: ['lock'] });
    expect((await marcar({ addon: 'pack' })).status).toBe(409);
    expect((await marcar({ addon: 'lock' }, 'MC-NO')).status).toBe(404);
    expect((await venta())['addonsEntregados']).toBeUndefined();
  });
});
