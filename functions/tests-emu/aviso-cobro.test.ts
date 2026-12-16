import request from 'supertest';
import express from 'express';

process.env['FUNCTIONS_EMULATOR'] = 'true';
delete process.env['MP_WEBHOOK_SECRET'];

type Aviso = { preapprovalId: string; paymentId: string; paymentStatus: string };
type Pago = { externalReference: string; amount: number; status: string; date: string };
let avisos: Record<string, Aviso> = {};
let pagos: Record<string, Pago> = {};
let mpCaido = false;
jest.mock('../src/services/mercadopago.service', () => ({
  ...jest.requireActual('../src/services/mercadopago.service'),
  getAuthorizedPayment: jest.fn(async (id: string) => { if (mpCaido) throw new Error('MP authorized_payment 500'); return avisos[id] || null; }),
  getPaymentDetail: jest.fn(async (id: string) => pagos[id] || null),
}));

import { db } from '../src/config/firebase';
import { mpWebhookRouter } from '../src/routes/webhooks/mercadopago';

jest.setTimeout(30000);
const app = express();
app.use(express.json());
app.use('/w', mpWebhookRouter);
const aviso = (id: string) => request(app).post('/w').send({ type: 'subscription_authorized_payment', data: { id } });
const cobros = async () => (await db.collection('payments').get()).docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, unknown>));
const COLS = ['storageRooms', 'reservations', 'payments', 'audit_log', 'customers', 'debts'];

const reserva = (x: Record<string, unknown> = {}) => db.collection('reservations').doc('MC-1').set({ id: 'MC-1', userUid: 'u1', status: 'active', mpPreapprovalId: 'pre-1', bauleraCodigo: 'A1-007', storageRoomId: 'r1', paymentMode: 'plan', monthly: 291000, ...x });

beforeEach(async () => {
  mpCaido = false;
  avisos = { '7000000001': { preapprovalId: 'pre-1', paymentId: '180000000001', paymentStatus: 'approved' } };
  pagos = { '180000000001': { externalReference: 'MiContainer Baulera A1-007', amount: 291000, status: 'approved', date: '2026-12-05T10:00:00.000-04:00' } };
  for (const c of COLS) { const s = await db.collection(c).get(); await Promise.all(s.docs.map((d) => d.ref.delete())); }
});

describe('aviso de cobro de suscripción (subscription_authorized_payment)', () => {
  it('responde 200 y registra el cobro con el id del PAGO', async () => {
    await reserva();
    expect((await aviso('7000000001')).status).toBe(200);
    expect(await cobros()).toMatchObject([{ id: '180000000001-2026-12', reservationId: 'MC-1', mpPaymentId: '180000000001', type: 'recurring_payment', amount: 291000, status: 'approved', period: '2026-12' }]);
    expect((await aviso('7000000001')).status).toBe(200); // reenvío de MP
    expect((await cobros()).length).toBe(1);
  });
  it('si el aviso de pago ya lo registró, no lo toca', async () => {
    await reserva();
    await db.collection('payments').doc('180000000001-2026-12').set({ id: '180000000001-2026-12', mpPaymentId: '180000000001', status: 'approved', type: 'initial', amount: 291000, marca: 'original' });
    expect((await aviso('7000000001')).status).toBe(200);
    expect(await cobros()).toMatchObject([{ type: 'initial', marca: 'original' }]);
  });
  it('si el pago cambió de estado (rechazado → aprobado) lo actualiza sin duplicar', async () => {
    await reserva();
    await db.collection('payments').doc('180000000001-2026-12').set({ id: '180000000001-2026-12', mpPaymentId: '180000000001', status: 'rejected', type: 'initial' });
    await aviso('7000000001');
    expect(await cobros()).toMatchObject([{ status: 'approved', type: 'initial' }]);
  });
  it('encuentra la venta por la baulera si la suscripción no está vinculada', async () => {
    await reserva({ mpPreapprovalId: 'otra' });
    await aviso('7000000001');
    expect((await cobros()).length).toBe(1);
  });
  it('NO activa una venta pendiente ni registra nada: eso lo hace el aviso de pago', async () => {
    await reserva({ status: 'pending_payment' });
    expect((await aviso('7000000001')).status).toBe(200);
    expect(await cobros()).toEqual([]);
    expect(((await db.collection('reservations').doc('MC-1').get()).data() as Record<string, unknown>)['status']).toBe('pending_payment');
    expect((await db.collection('audit_log').get()).size).toBe(0);
  });
  it('cobro programado sin pago todavía, o de una suscripción que no está en el sistema → 200 y nada', async () => {
    avisos['7000000002'] = { preapprovalId: 'pre-x', paymentId: '', paymentStatus: '' };
    expect((await aviso('7000000002')).status).toBe(200);
    avisos['7000000001'].preapprovalId = 'pre-x'; pagos['180000000001'].externalReference = '';
    expect((await aviso('7000000001')).status).toBe(200);
    expect(await cobros()).toEqual([]);
  });
  it('si Mercado Pago no responde → 500, para que reintente', async () => {
    mpCaido = true;
    expect((await aviso('7000000001')).status).toBe(500);
    mpCaido = false; pagos = {};
    await reserva();
    expect((await aviso('7000000001')).status).toBe(500);
    expect(await cobros()).toEqual([]);
  });
  it('si el id no es de un cobro de suscripción, sigue por el camino anterior', async () => {
    await reserva();
    pagos['180000000009'] = { externalReference: 'MiContainer Baulera A1-007', amount: 100, status: 'approved', date: '2026-12-06T10:00:00.000-04:00' };
    expect((await aviso('180000000009')).status).toBe(200);
    expect(await cobros()).toMatchObject([{ mpPaymentId: '180000000009', amount: 100 }]);
  });
});
