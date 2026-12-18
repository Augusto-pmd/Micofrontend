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
import { hoyAR } from '../src/services/transfer.service';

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

// Caso real A1-025 (18/12/2026): el cliente pagó el link de deuda de noviembre y diciembre, el
// sistema marcó la deuda pagada, pero la baulera siguió figurando «ocupada · pago pendiente».
describe('link de deuda pagado (aviso payment con referencia DEUDA)', () => {
  const mesHoy = hoyAR().slice(0, 7);
  const mesRel = (n: number) => { const [y, m] = mesHoy.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7); };
  const pagoAviso = (id: string) => request(app).post('/w').send({ type: 'payment', data: { id } });
  const baulera = async () => (await db.collection('storageRooms').doc('r25').get()).data() as Record<string, unknown>;
  const deudaDoc = async () => (await db.collection('debts').doc('d1').get()).data() as Record<string, unknown>;
  const resueltos = async () => (await db.collection('audit_log').where('action', '==', 'pago_pendiente_resuelto').get()).docs.map((d) => d.data());
  const preparar = async (deuda: Record<string, unknown> = {}, room: Record<string, unknown> = {}) => {
    await db.collection('storageRooms').doc('r25').set({ space: 'A1-025', name: 'A1-025', status: 'occupied', price: 291000, currentTenant: 'Cliente de prueba', pagoPendiente: true, pagoPendienteDesde: `${mesRel(-1)}-01`, pagoPendienteMotivo: 'manual', branchId: 'nordelta', ...room });
    await db.collection('debts').doc('d1').set({ id: 'd1', bauleraCodigo: 'A1-025', tipo: 'mes_adeudado', status: 'pending', periodo: mesRel(-1), periodos: [mesRel(-1), mesHoy], monto: 631000, sentAt: '2026-12-04T12:00:00.000Z', ...deuda });
    pagos['196000000001'] = { externalReference: 'DEUDA d1', amount: 631000, status: 'approved', date: `${mesHoy}-18T09:39:00.000-03:00` };
  };

  it('si el link cubre el mes en curso, la deuda queda pagada Y la baulera deja de figurar con pago pendiente', async () => {
    await preparar();
    expect((await pagoAviso('196000000001')).status).toBe(200);
    expect(await deudaDoc()).toMatchObject({ status: 'paid', mpPaymentId: '196000000001' });
    const r = await baulera();
    expect(r['status']).toBe('occupied');
    expect(r['pagoPendiente']).toBeFalsy();
    expect(r['pagoPendienteDesde']).toBeFalsy();
    expect(r['pagoPendienteMotivo']).toBeFalsy();
    expect(await resueltos()).toMatchObject([{ via: 'mercadopago', entityId: 'r25', detail: { baulera: 'A1-025', deuda: 'd1', por: 'link de deuda pagado' } }]);
  });
  it('el reenvío del aviso no repite nada', async () => {
    await preparar();
    await pagoAviso('196000000001');
    expect((await pagoAviso('196000000001')).status).toBe(200);
    expect(await resueltos()).toHaveLength(1);
  });
  it('si el link NO cubre el mes en curso, la deuda queda pagada pero la marca sigue: todavía debe', async () => {
    await preparar({ periodo: mesRel(-2), periodos: [mesRel(-2), mesRel(-1)] }, { pagoPendienteDesde: `${mesRel(-2)}-01` });
    expect((await pagoAviso('196000000001')).status).toBe(200);
    expect((await deudaDoc())['status']).toBe('paid');
    expect((await baulera())['pagoPendiente']).toBe(true);
    expect(await resueltos()).toHaveLength(0);
  });
  it('un link de un solo mes (el actual) también la deja al día', async () => {
    await preparar({ periodo: mesHoy, periodos: null });
    await pagoAviso('196000000001');
    expect((await baulera())['pagoPendiente']).toBeFalsy();
  });
  it('un proporcional pagado o un pago no aprobado no tocan la marca', async () => {
    await preparar({ tipo: 'proporcional' });
    await pagoAviso('196000000001');
    expect((await baulera())['pagoPendiente']).toBe(true);
    await preparar();
    pagos['196000000001'].status = 'rejected';
    await pagoAviso('196000000001');
    expect((await deudaDoc())['status']).toBe('pending');
    expect((await baulera())['pagoPendiente']).toBe(true);
  });
  it('si la baulera no tenía la marca, no pasa nada raro', async () => {
    await preparar({}, { pagoPendiente: null, pagoPendienteDesde: null, pagoPendienteMotivo: null });
    expect((await pagoAviso('196000000001')).status).toBe(200);
    expect((await deudaDoc())['status']).toBe('paid');
    expect(await resueltos()).toHaveLength(0);
  });
});
