import request from 'supertest';
import express from 'express';
import { Timestamp } from 'firebase-admin/firestore';

process.env['FUNCTIONS_EMULATOR'] = 'true';
delete process.env['MP_WEBHOOK_SECRET'];

jest.mock('../src/services/mercadopago.service', () => ({
  ...jest.requireActual('../src/services/mercadopago.service'),
  searchSubscriptionsCached: jest.fn(async () => []),
  searchPlans: jest.fn(async () => []),
  cancelPlan: jest.fn(async () => undefined),
  cancelSubscription: jest.fn(async () => undefined),
  getSubscriptionStatus: jest.fn(async () => 'cancelled'),
  getAuthorizedPayment: jest.fn(async () => null),
}));

import { db } from '../src/config/firebase';
import { adminReservationsRouter } from '../src/routes/admin/reservations';
import { pagoPendienteRouter } from '../src/routes/admin/pagoPendiente';
import { bajasRouter } from '../src/routes/admin/bajas';
import { mpWebhookRouter } from '../src/routes/webhooks/mercadopago';
import { hoyAR } from '../src/services/transfer.service';

jest.setTimeout(30000);
const app = express();
app.use(express.json());
app.use('/r', adminReservationsRouter);
app.use('/p', pagoPendienteRouter);
app.use('/b', bajasRouter);
app.use('/w', mpWebhookRouter);

const COLS = ['storageRooms', 'reservations', 'reservationOrders', 'customers', 'debts', 'payments', 'audit_log', 'bajas', 'counters'];
const hoy = hoyAR();
const finMes = new Date(Date.UTC(Number(hoy.slice(0, 4)), Number(hoy.slice(5, 7)), 0)).toISOString().slice(0, 10);
const lista = async () => (await request(app).get('/b')).body.data as Array<Record<string, any>>;
const room = async (id = 'r1') => (await db.collection('storageRooms').doc(id).get()).data() as Record<string, unknown>;

// Cliente ACTIVO con venta en la baulera r1 (A1-007).
async function clienteActivo() {
  await db.collection('storageRooms').doc('r1').set({ space: 'A1-007', status: 'occupied', areaM2: 11.25, price: 322000, branchId: 'nordelta', customerId: 'c1', currentTenant: 'Ana Prueba', reservationId: 'MC-1' });
  await db.collection('customers').doc('c1').set({ fullName: 'Ana Prueba', email: 'ana@test.com', bauleraCodigo: 'A1-007', storageRoomId: 'r1' });
  await db.collection('reservations').doc('MC-1').set({ id: 'MC-1', status: 'active', mpSubscriptionStatus: 'authorized', mpPreapprovalId: 'pre-1', storageRoomId: 'r1', bauleraCodigo: 'A1-007', paymentMode: 'plan', m2: 11.25, monthly: 322000, startDate: '2026-06-15', customerEmail: 'Ana@Test.com', customerName: 'Ana Prueba', customerDni: '30.111.222', customerPhone: '11 5555-0001', sucursalId: 'nordelta', createdAt: Timestamp.now() });
}
// Baulera HISTÓRICA: ocupada, sin venta en el sistema; el cliente está por número de contrato.
async function historica() {
  await db.collection('storageRooms').doc('r2').set({ space: 'A2-010', status: 'occupied', areaM2: 9, price: 257000, branchId: 'nordelta', currentTenant: 'Beto Viejo', contractNumber: 72, assignedAt: '2025-03-01T10:00:00.000Z' });
  await db.collection('customers').doc('cust-nordelta-72').set({ firstName: 'Beto', lastName: 'Viejo', dni: '20.999.888', email: 'beto@test.com', phone: '11 4444', contractNumber: 72, bauleraCodigo: 'A2-010', startDate: '2025-03-01' });
}

beforeEach(async () => {
  for (const c of COLS) { const s = await db.collection(c).get(); await Promise.all(s.docs.map((d) => d.ref.delete())); }
});

describe('registro de bajas: nace solo', () => {
  it('«Dar de baja» a un cliente que alquilaba: queda la baja N° 1, solicitada, con la foto de sus datos', async () => {
    await clienteActivo();
    expect((await request(app).post('/r/MC-1/cancel').send({})).status).toBe(200);
    const l = await lista();
    expect(l.length).toBe(1);
    expect(l[0]).toMatchObject({
      id: 'baja-0001', numero: 1, estado: 'solicitada', pedidaPor: 'empresa', origen: 'dar_de_baja', ocupaHasta: finMes, entregadaAt: null,
      cliente: { nombre: 'Ana Prueba', dni: '30.111.222', email: 'ana@test.com', telefono: '11 5555-0001' },
      baulera: { codigo: 'A1-007', roomId: 'r1', m2: 11.25, precio: 322000 },
      reservationId: 'MC-1', inicio: '2026-06-15', incompleta: false,
    });
    expect((await room())['status']).toBe('occupied'); // la baja real sigue igual que antes
  });
  it('el cliente cancela en Mercado Pago: baja pedida por el cliente; el aviso repetido no la duplica', async () => {
    await clienteActivo();
    await request(app).post('/w').send({ type: 'subscription_preapproval', data: { id: 'pre-1' } });
    await request(app).post('/w').send({ type: 'subscription_preapproval', data: { id: 'pre-1' } });
    const l = await lista();
    expect(l.length).toBe(1);
    expect(l[0]).toMatchObject({ numero: 1, estado: 'solicitada', pedidaPor: 'cliente', origen: 'mercado_pago', ocupaHasta: finMes });
  });
  it('después «Liberar baulera»: la MISMA baja pasa a entregada, con su fecha; no se crea otra', async () => {
    await clienteActivo();
    await request(app).post('/r/MC-1/cancel').send({});
    expect((await request(app).post('/r/liberar-baulera').send({ roomId: 'r1' })).status).toBe(200);
    const l = await lista();
    expect(l.length).toBe(1);
    expect(l[0]).toMatchObject({ numero: 1, estado: 'entregada', cliente: { nombre: 'Ana Prueba' } });
    expect(l[0].entregadaAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await room()).toMatchObject({ status: 'available', currentTenant: null });
  });
  it('«Liberar baulera» directo en una histórica: baja entregada con los datos de la ficha; numeración correlativa', async () => {
    await clienteActivo(); await historica();
    await request(app).post('/r/liberar-baulera').send({ roomId: 'r1' });
    await request(app).post('/r/liberar-baulera').send({ roomId: 'r2' });
    const l = (await lista()).sort((a, b) => a.numero - b.numero);
    expect(l.map((x) => x.numero)).toEqual([1, 2]);
    expect(l[1]).toMatchObject({
      id: 'baja-0002', estado: 'entregada', pedidaPor: 'empresa', origen: 'liberar_baulera', reservationId: null,
      cliente: { nombre: 'Beto Viejo', dni: '20.999.888', email: 'beto@test.com', telefono: '11 4444' },
      baulera: { codigo: 'A2-010', m2: 9, precio: 257000 }, inicio: '2025-03-01',
    });
    expect((await db.collection('counters').doc('bajas').get()).data()).toMatchObject({ n: 2 });
  });
  it('una venta que nunca se pagó NO es una baja', async () => {
    await db.collection('storageRooms').doc('r1').set({ space: 'A1-007', status: 'reserved', areaM2: 11.25, heldByReservationId: 'MC-1', holdIndefinido: true });
    await db.collection('reservations').doc('MC-1').set({ id: 'MC-1', status: 'pending_payment', storageRoomId: 'r1', paymentMode: 'plan', mpPlanId: 'emu-plan-x', customerName: 'Ana Prueba', createdAt: Timestamp.now() });
    await request(app).post('/r/MC-1/cancel').send({});
    expect(await lista()).toEqual([]);
  });
  it('si regulariza y sigue alquilando («marcar al día»), la baja abierta queda anulada', async () => {
    await clienteActivo();
    await request(app).post('/r/MC-1/cancel').send({});
    await db.collection('storageRooms').doc('r1').update({ pagoPendiente: true, pagoPendienteDesde: '2026-12-01', bajaProgramada: null });
    expect((await request(app).post('/p/r1/al-dia').send({ nota: 'pagó por transferencia' })).status).toBe(200);
    expect((await lista())[0]).toMatchObject({ estado: 'anulada', anuladaMotivo: 'regularizó el pago y sigue alquilando' });
    // y una baja nueva de la misma baulera es OTRA baja
    await db.collection('reservations').doc('MC-1').update({ status: 'active' });
    await request(app).post('/r/MC-1/cancel').send({});
    expect((await lista()).map((x) => [x.numero, x.estado]).sort()).toEqual([[1, 'anulada'], [2, 'solicitada']]);
  });
  it('queda asentado en la auditoría', async () => {
    await clienteActivo();
    await request(app).post('/r/MC-1/cancel').send({});
    expect((await db.collection('audit_log').get()).docs.map((d) => d.data()['action'])).toEqual(expect.arrayContaining(['baja_registrada', 'baja_suscripcion']));
  });
});

describe('registro de bajas: completar a mano', () => {
  it('motivo, saldo, quién la pidió y datos del cliente; deja de figurar incompleta', async () => {
    await historica();
    await db.collection('customers').doc('cust-nordelta-72').update({ dni: '', startDate: '' });
    await db.collection('storageRooms').doc('r2').update({ assignedAt: null });
    await request(app).post('/r/liberar-baulera').send({ roomId: 'r2' });
    expect((await lista())[0]).toMatchObject({ incompleta: true, inicio: null });
    const res = await request(app).patch('/b/baja-0001').send({ motivo: 'Se muda', saldo: 257000, pedidaPor: 'cliente', inicio: '2025-03-01', entregadaEl: '2026-12-10', cliente: { dni: '20999888' } });
    expect(res.status).toBe(200);
    expect((await lista())[0]).toMatchObject({ motivo: 'Se muda', saldo: 257000, pedidaPor: 'cliente', inicio: '2025-03-01', entregadaAt: '2026-12-10T12:00:00.000Z', incompleta: false, cliente: { nombre: 'Beto Viejo', dni: '20999888', email: 'beto@test.com' } });
    expect(await room('r2')).toMatchObject({ status: 'available' }); // editar el registro no toca la baulera
  });
  it('también por PUT: la aplicación real convierte los PATCH del panel en PUT', async () => {
    await historica();
    await request(app).post('/r/liberar-baulera').send({ roomId: 'r2' });
    expect((await request(app).put('/b/baja-0001').send({ motivo: 'Se muda' })).status).toBe(200);
    expect((await lista())[0]).toMatchObject({ motivo: 'Se muda' });
  });
  it('se puede anular un registro cargado por error', async () => {
    await historica();
    await request(app).post('/r/liberar-baulera').send({ roomId: 'r2' });
    expect((await request(app).patch('/b/baja-0001').send({ estado: 'anulada', nota: 'era una prueba' })).status).toBe(200);
    expect((await lista())[0]).toMatchObject({ estado: 'anulada', nota: 'era una prueba', numero: 1 });
  });
  it('datos inválidos → 400 y no cambia nada; baja inexistente → 404', async () => {
    await historica();
    await request(app).post('/r/liberar-baulera').send({ roomId: 'r2' });
    const antes = (await lista())[0];
    for (const b of [{ saldo: -1 }, { saldo: 'mucho' }, { pedidaPor: 'otro' }, { estado: 'borrada' }, { inicio: '10/12/2026' }, { cliente: { nombre: '' } }, {}]) {
      expect((await request(app).patch('/b/baja-0001').send(b)).status).toBe(400);
    }
    expect((await lista())[0]).toEqual(antes);
    expect((await request(app).patch('/b/baja-9999').send({ motivo: 'x' })).status).toBe(404);
  });
});
