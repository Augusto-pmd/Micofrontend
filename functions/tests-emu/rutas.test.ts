import request from 'supertest';
import express from 'express';

process.env['FUNCTIONS_EMULATOR'] = 'true'; // identidad de prueba y sin emails

let subs: Array<Record<string, string>> | Error = [];
jest.mock('../src/services/mercadopago.service', () => ({
  ...jest.requireActual('../src/services/mercadopago.service'),
  searchSubscriptionsCached: jest.fn(async () => { if (subs instanceof Error) throw subs; return subs; }),
}));
let mpMes: unknown = { cobros: 1210, devoluciones: 0 };
jest.mock('../src/services/mpPayments.service', () => ({
  fetchMonth: jest.fn(async () => { if (mpMes instanceof Error) throw mpMes; return mpMes; }),
}));
let precio: number | null = 100;
jest.mock('../src/services/pricing.service', () => ({
  getPricingByM2: jest.fn(async () => new Map()),
  recurringFor: jest.fn(() => precio),
}));
let fallaAsignar = false;
jest.mock('../src/services/assignment.service', () => {
  const real = jest.requireActual('../src/services/assignment.service');
  return { ...real, assignRoomForReservation: jest.fn((...a: unknown[]) => (fallaAsignar ? Promise.resolve(null) : real.assignRoomForReservation(...a))) };
});

import { db } from '../src/config/firebase';
import { adminReservationsRouter } from '../src/routes/admin/reservations';
import { transfersRouter } from '../src/routes/admin/transfers';
import { cajaRouter } from '../src/routes/admin/caja';
import { requireOwner } from '../src/middleware/requireOwner';
import { createDebt } from '../src/services/debts.service';

jest.setTimeout(30000);
const app = express();
app.use(express.json());
app.use('/r', adminReservationsRouter);
app.use('/t', transfersRouter);
app.use('/c', cajaRouter);

const COLS = ['storageRooms', 'payments', 'transferMonths', 'reservations', 'reservationOrders', 'customers', 'debts', 'saleOps', 'expenses', 'monthlyClose', 'audit_log'];
beforeEach(async () => {
  subs = []; precio = 100; fallaAsignar = false; mpMes = { cobros: 1210, devoluciones: 0 };
  for (const c of COLS) { const s = await db.collection(c).get(); await Promise.all(s.docs.map((d) => d.ref.delete())); }
  await db.collection('storageRooms').doc('r1').set({ space: 'A1-001', status: 'available', areaM2: 5, branchId: 'nordelta', price: 100 });
});
const room = async (id = 'r1') => (await db.collection('storageRooms').doc(id).get()).data() as Record<string, unknown>;
const n = async (c: string) => (await db.collection(c).get()).size;
const venta = (x: Record<string, unknown> = {}) => request(app).post('/r/sell-transfer').send({
  m2: 5, storageRoomId: 'r1', name: 'Ana Prueba', email: 'ana@test.com', dni: '30111222', amount: 100, paidOn: '2026-11-05', firstPeriod: '2026-11', durationMonths: 1, opId: 'op-1', ...x,
});

describe('venta por transferencia', () => {
  it('ocupa la baulera, registra el pago y no crea nada de Mercado Pago', async () => {
    const res = await venta();
    expect(res.status).toBe(201);
    expect(await room()).toMatchObject({ status: 'occupied', currentTenant: 'Ana Prueba', paymentMethod: 'transferencia', reservationId: res.body.reservationId });
    const rsv = (await db.collection('reservations').doc(res.body.reservationId).get()).data()!;
    expect(rsv).toMatchObject({ status: 'active', paymentMode: 'transfer' });
    expect(rsv['mpPreapprovalId']).toBeUndefined();
    expect(rsv['mpInitPoint']).toBeUndefined();
    expect((await db.collection('reservationOrders').get()).docs[0].data()['source']).toBe('transfer');
    expect(await n('payments')).toBe(1);
  });
  it('doble clic: una sola venta', async () => {
    await db.collection('storageRooms').doc('r2').set({ space: 'A1-002', status: 'available', areaM2: 5, branchId: 'nordelta', price: 100 });
    const [a, b] = await Promise.all([venta({ storageRoomId: undefined }), venta({ storageRoomId: undefined })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await n('payments')).toBe(1);
    expect(await n('reservations')).toBe(1);
  });
  it('si no se puede asignar la baulera, no queda nada a medias y se puede reintentar', async () => {
    fallaAsignar = true;
    expect((await venta()).status).toBe(500);
    expect(await room()).toMatchObject({ status: 'available', paymentMethod: null });
    expect((await db.collection('payments').get()).docs.map((d) => d.data()['status'])).toEqual(['cancelled']);
    expect((await db.collection('reservations').get()).docs[0].data()['status']).toBe('cancelled');
    expect(await n('transferMonths')).toBe(0);
    fallaAsignar = false;
    expect((await venta()).status).toBe(201);
  });
  it('si la baulera elegida ya no está libre, frena y no usa otra', async () => {
    await db.collection('storageRooms').doc('r1').update({ status: 'occupied' });
    await db.collection('storageRooms').doc('r2').set({ space: 'A1-002', status: 'available', areaM2: 5, branchId: 'nordelta', price: 100 });
    const res = await venta();
    expect(res.status).toBe(409);
    expect((await room('r2'))['status']).toBe('available');
    expect(await n('payments')).toBe(0);
  });
  it('importe distinto pide confirmar; confirmado, pasa', async () => {
    const a = await venta({ amount: 90 });
    expect(a.status).toBe(409);
    expect(a.body.code).toBe('confirmar');
    expect((await room())['status']).toBe('available');
    expect((await venta({ amount: 90, confirmar: true })).status).toBe(201);
  });
  it.each([
    [{ email: '-' }], [{ email: '' }], [{ m2: 0 }], [{ amount: 0 }], [{ paidOn: '2099-01-01' }], [{ firstPeriod: '' }], [{ durationMonths: 99 }],
  ])('rechaza %j sin tocar nada', async (x) => {
    expect((await venta(x)).status).toBe(400);
    expect((await room())['status']).toBe('available');
    expect(await n('reservations')).toBe(0);
  });
  it('sin precio cargado no vende', async () => { precio = null; expect((await venta()).status).toBe(400); });
  it('la baja deja la baulera ocupada hasta el fin de lo pagado; al liberarla se borra la marca de transferencia', async () => {
    const v = await venta();
    const baja = await request(app).post(`/r/${v.body.reservationId}/cancel`).send({});
    expect(baja.status).toBe(200);
    expect(baja.body.roomFreed).toBe(false);
    expect(await room()).toMatchObject({ status: 'occupied', paymentMethod: 'transferencia', bajaProgramada: baja.body.ocupaHasta });
    expect((await request(app).post('/r/liberar-baulera').send({ roomId: 'r1' })).status).toBe(200);
    expect(await room()).toMatchObject({ status: 'available', paymentMethod: null, bajaProgramada: null });
  });
  it('al reasignar, la marca y los meses pagados siguen al cliente', async () => {
    await db.collection('storageRooms').doc('r2').set({ space: 'A1-002', status: 'available', areaM2: 5, branchId: 'nordelta', price: 100 });
    const v = await venta();
    expect((await request(app).post(`/r/${v.body.reservationId}/assign-room`).send({ storageRoomId: 'r2' })).status).toBe(200);
    expect(await room('r2')).toMatchObject({ status: 'occupied', paymentMethod: 'transferencia' });
    expect((await room('r1'))['paymentMethod']).toBeNull();
    expect((await request(app).get('/t/room/r2')).body.data).toHaveLength(1);
    const dup = await request(app).post('/t').send({ roomId: 'r2', amount: 100, paidOn: '2026-11-06', firstPeriod: '2026-11', months: 1 });
    expect(dup.body.code).toBe('mes_duplicado');
  });
});

describe('transferencia mensual', () => {
  const cargar = (x: Record<string, unknown> = {}) => request(app).post('/t').send({ roomId: 'r1', amount: 100, paidOn: '2026-11-05', firstPeriod: '2026-11', months: 1, ...x });
  beforeEach(async () => { await db.collection('storageRooms').doc('r1').update({ status: 'occupied', currentTenant: 'Ana' }); });

  it('la registra y marca la baulera', async () => {
    expect((await cargar()).status).toBe(201);
    expect((await room())['paymentMethod']).toBe('transferencia');
  });
  it('con link de deuda vivo, frena aunque se confirme', async () => {
    await createDebt({ id: 'd1', bauleraCodigo: 'A1-001', periodo: '2026-11', tipo: 'mes_adeudado', monto: 100, sentAt: '2026-11-01' });
    const r = await cargar({ confirmar: true });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('deuda_viva');
    expect(await n('payments')).toBe(0);
  });
  it('con débito automático avisa; confirmado, se carga pero la baulera sigue siendo de Mercado Pago', async () => {
    subs = [{ status: 'authorized', externalReference: 'MiContainer Baulera A1-1', payerEmail: '' }];
    expect((await cargar()).body.code).toBe('confirmar');
    expect((await cargar({ confirmar: true })).status).toBe(201);
    expect((await room())['paymentMethod']).toBeUndefined();
  });
  it('si Mercado Pago no responde, avisa y no marca la baulera', async () => {
    subs = new Error('caído');
    const r = await cargar();
    expect(r.body.code).toBe('confirmar');
    expect(r.body.avisos[0]).toContain('No se pudo consultar');
    await cargar({ confirmar: true });
    expect((await room())['paymentMethod']).toBeUndefined();
  });
  it('anular exige motivo', async () => {
    const t = await cargar();
    expect((await request(app).post(`/t/${t.body.id}/void`).send({})).status).toBe(400);
    expect((await request(app).post(`/t/${t.body.id}/void`).send({ reason: 'error' })).body.status).toBe('cancelled');
  });
  it('no deja anular un pago de Mercado Pago', async () => {
    await db.collection('payments').doc('mp1').set({ type: 'recurring_payment', status: 'approved' });
    expect((await request(app).post('/t/mp1/void').send({ reason: 'x' })).status).toBe(404);
  });
});

describe('caja', () => {
  const gasto = (x: Record<string, unknown> = {}) => request(app).post('/c/expenses').send({ date: '2026-11-05', provider: 'Sueldos', amountNet: 300, type: 'operativo', fixed: true, ...x });
  it('suma Mercado Pago + transferencias − gastos y calcula el fee', async () => {
    await venta({ amount: 605, confirmar: true });
    await gasto();
    const r = await request(app).get('/c/2026-11');
    expect(r.body.caja).toMatchObject({ mercadoPago: 1210, transferencias: 605, cobradoSinIva: 1500, gastosOperativos: 300, resultado: 1200, fee: 240, estado: 'estimado' });
  });
  it('si Mercado Pago falla avisa y no muestra ningún total', async () => {
    mpMes = new Error('Mercado Pago respondió 500');
    const r = await request(app).get('/c/2026-11');
    expect(r.status).toBe(200);
    expect(r.body.caja).toBeNull();
    expect(r.body.mpError).toContain('500');
  });
  it('facturado real: se carga, confirma y se puede sacar', async () => {
    await request(app).put('/c/2026-11/close').send({ invoicedNet: 2000 });
    expect((await request(app).get('/c/2026-11')).body.caja).toMatchObject({ estado: 'confirmado', resultado: 2000, fee: 400, diferencia: 1000 });
    await request(app).put('/c/2026-11/close').send({ invoicedNet: null });
    expect((await request(app).get('/c/2026-11')).body.caja.estado).toBe('estimado');
  });
  it('el gasto fijo aparece estimado al mes siguiente; anulado, no', async () => {
    const g = await gasto();
    expect((await request(app).get('/c/2026-12')).body.caja).toMatchObject({ gastosOperativos: 0, gastosEstimados: 300 });
    await request(app).post(`/c/expenses/${g.body.id}/void`).send({});
    expect((await request(app).get('/c/2026-12')).body.caja.gastosEstimados).toBe(0);
    expect(await n('expenses')).toBe(1); // anulado, no borrado
  });
  it.each([[{ amountNet: 0 }], [{ amountNet: 'abc' }], [{ provider: ' ' }], [{ type: 'otro' }], [{ date: '2026-02-30' }], [{ month: '2026-13' }]])('rechaza gasto %j', async (x) => {
    expect((await gasto(x)).status).toBe(400);
  });
  it('mes futuro o inválido → 400', async () => {
    expect((await request(app).get('/c/2099-01')).status).toBe(400);
    expect((await request(app).get('/c/hola')).status).toBe(400);
  });
  it('en producción, sin ser dueño → 403', async () => {
    process.env['FUNCTIONS_EMULATOR'] = 'false';
    const a = express();
    a.use((req, _r, next) => { Object.assign(req, { email: 'comercial@micontainer.com', emailVerified: true }); next(); });
    a.use('/c', requireOwner, cajaRouter);
    expect((await request(a).get('/c/2026-11')).status).toBe(403);
    process.env['FUNCTIONS_EMULATOR'] = 'true';
  });
});
