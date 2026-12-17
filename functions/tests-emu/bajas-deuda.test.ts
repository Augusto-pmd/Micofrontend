import request from 'supertest';
import express from 'express';

process.env['FUNCTIONS_EMULATOR'] = 'true';
delete process.env['MP_WEBHOOK_SECRET'];

let subs: Array<Record<string, string>> | Error = [];
let historial: Array<Record<string, unknown>> = [];
let estadoSub = 'cancelled';
let pausadas: Array<Record<string, string>> | Error = [];
let sinLeer: string[] = [];
let historialSub: Array<Record<string, unknown>> = [];
let lecturaCaida = false;
jest.mock('../src/services/mercadopago.service', () => ({
  ...jest.requireActual('../src/services/mercadopago.service'),
  searchSubscriptionsCached: jest.fn(async () => { if (subs instanceof Error) throw subs; return subs; }),
  searchPausedSubscriptionsCached: jest.fn(async () => { if (pausadas instanceof Error) throw pausadas; return pausadas; }),
  getChargeHistory: jest.fn(async () => historialSub),
  getSubscriptionStatus: jest.fn(async () => estadoSub),
  cancelSubscription: jest.fn(async () => undefined),
  findApprovedPaymentForPeriod: jest.fn(async () => null),
}));
// Los cobros salen de la misma lectura que el estudio de morosidad (por baulera y ocupante).
jest.mock('../src/services/morosidad.service', () => ({
  ...jest.requireActual('../src/services/morosidad.service'),
  historialDeDebitos: jest.fn(async () => { if (lecturaCaida) throw new Error('Mercado Pago no responde'); return { porBaulera: new Map([['A17', historial]]), mesesConError: sinLeer }; }),
}));
jest.mock('../src/services/pricing.service', () => ({
  ...jest.requireActual('../src/services/pricing.service'),
  getPricingByM2: jest.fn(async () => ({ '11.25': 322000, '5': 173000 })),
}));

import { db } from '../src/config/firebase';
import { adminReservationsRouter } from '../src/routes/admin/reservations';
import { mpWebhookRouter } from '../src/routes/webhooks/mercadopago';
import { finDePeriodo, vencerBajas } from '../src/services/bajas.service';
import { recordTariffSnapshot, loadTablas } from '../src/services/deudaCompleta.service';
import { debtsByBaulera, markDebtPaid } from '../src/services/debts.service';
import { hoyAR } from '../src/services/transfer.service';

jest.setTimeout(30000);
const app = express();
app.use(express.json());
app.use('/r', adminReservationsRouter);
app.use('/w', mpWebhookRouter);

const COLS = ['storageRooms', 'reservations', 'reservationOrders', 'customers', 'debts', 'payments', 'transferMonths', 'audit_log', 'pricingHistory', 'saleOps'];
const hoy = hoyAR();
const finMes = new Date(Date.UTC(Number(hoy.slice(0, 4)), Number(hoy.slice(5, 7)), 0)).toISOString().slice(0, 10);
const room = async (id = 'r1') => (await db.collection('storageRooms').doc(id).get()).data() as Record<string, unknown>;
const reserva = async (id = 'MC-1') => (await db.collection('reservations').doc(id).get()).data() as Record<string, unknown>;
const acciones = async () => (await db.collection('audit_log').get()).docs.map((d) => d.data()['action']);

// Cliente ACTIVO con débito mensual en la baulera r1 (A1-007).
async function clienteActivo(x: Record<string, unknown> = {}) {
  await db.collection('storageRooms').doc('r1').set({ space: 'A1-007', status: 'occupied', areaM2: 11.25, price: 291000, branchId: 'nordelta', customerId: 'c1', currentTenant: 'Ana Prueba', reservationId: 'MC-1', tenantEmail: 'ana@test.com' });
  await db.collection('customers').doc('c1').set({ fullName: 'Ana Prueba', email: 'ana@test.com', bauleraCodigo: 'A1-007', storageRoomId: 'r1' });
  await db.collection('reservations').doc('MC-1').set({ id: 'MC-1', status: 'active', mpSubscriptionStatus: 'authorized', mpPreapprovalId: 'pre-1', storageRoomId: 'r1', bauleraCodigo: 'A1-007', paymentMode: 'plan', m2: 11.25, monthly: 291000, startDate: '2026-06-15', customerEmail: 'ana@test.com', customerName: 'Ana Prueba', sucursalId: 'nordelta', ...x });
}

beforeEach(async () => {
  subs = []; historial = []; estadoSub = 'cancelled'; pausadas = []; sinLeer = []; lecturaCaida = false; historialSub = [];
  for (const c of COLS) { const s = await db.collection(c).get(); await Promise.all(s.docs.map((d) => d.ref.delete())); }
});

describe('hasta cuándo conserva la baulera', () => {
  it('débito mensual: hasta el último día del mes de la baja', () => {
    expect(finDePeriodo({ paymentMode: 'plan' }, '2026-12-01')).toBe('2026-12-31');
    expect(finDePeriodo({}, '2028-02-10')).toBe('2028-02-29');
  });
  it('pago por adelantado: hasta el último día que pagó', () => {
    expect(finDePeriodo({ paymentMode: 'onetime', startDate: '2026-12-01', duration: 6 }, '2026-12-15')).toBe('2027-05-31');
    expect(finDePeriodo({ paymentMode: 'transfer', startDate: '2026-11-10', paidMonths: 3 }, '2026-12-15')).toBe('2027-02-09');
  });
  it('adelanto ya vencido: fin del mes en curso', () => {
    expect(finDePeriodo({ paymentMode: 'onetime', startDate: '2026-01-01', duration: 6 }, '2026-12-15')).toBe('2026-12-31');
  });
});

describe('baja con fecha', () => {
  it('"Dar de baja" a un cliente activo: corta la venta pero la baulera sigue ocupada hasta fin de mes', async () => {
    await clienteActivo();
    const res = await request(app).post('/r/MC-1/cancel').send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ roomFreed: false, ocupaHasta: finMes });
    expect(await room()).toMatchObject({ status: 'occupied', customerId: 'c1', currentTenant: 'Ana Prueba', reservationId: 'MC-1', bajaProgramada: finMes, bajaReservationId: 'MC-1' });
    expect(await reserva()).toMatchObject({ status: 'cancelled', ocupaHasta: finMes });
    expect((await db.collection('customers').doc('c1').get()).data()).toMatchObject({ bauleraCodigo: 'A1-007' });
  });
  it('baja hecha por el cliente en Mercado Pago: igual, sigue ocupada hasta fin de mes', async () => {
    await clienteActivo();
    const res = await request(app).post('/w').send({ type: 'subscription_preapproval', data: { id: 'pre-1' } });
    expect(res.status).toBe(200);
    expect(await room()).toMatchObject({ status: 'occupied', currentTenant: 'Ana Prueba', bajaProgramada: finMes });
    expect(await reserva()).toMatchObject({ status: 'cancelled', cancelledBy: 'cliente', bajaGestionada: false, ocupaHasta: finMes });
    // el mismo aviso repetido no cambia nada
    await request(app).post('/w').send({ type: 'subscription_preapproval', data: { id: 'pre-1' } });
    expect(await room()).toMatchObject({ status: 'occupied', bajaProgramada: finMes });
  });
  it('una venta que nunca se pagó se libera en el acto, como antes', async () => {
    await db.collection('storageRooms').doc('r1').set({ space: 'A1-007', status: 'reserved', areaM2: 11.25, heldByReservationId: 'MC-1', holdIndefinido: true });
    await db.collection('reservations').doc('MC-1').set({ id: 'MC-1', status: 'pending_payment', storageRoomId: 'r1', paymentMode: 'plan', mpPlanId: 'emu-plan-x' });
    const res = await request(app).post('/r/MC-1/cancel').send({});
    expect(res.body).toMatchObject({ roomFreed: true, ocupaHasta: null });
    expect(await room()).toMatchObject({ status: 'available', heldByReservationId: null });
  });
  it('antes de la fecha no cambia; al día siguiente pasa a PAGO PENDIENTE (no se libera sola) y deja rastro', async () => {
    await clienteActivo();
    await request(app).post('/r/MC-1/cancel').send({});
    expect(await vencerBajas(finMes, true)).toEqual([]); // el último día todavía es suya
    expect((await room())['pagoPendiente']).toBeUndefined();
    const diaSiguiente = new Date(Date.parse(finMes + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
    expect(await vencerBajas(diaSiguiente, true)).toEqual(['A1-007']);
    // Sigue ocupada por la misma persona: no se ofrece ni se puede vender.
    expect(await room()).toMatchObject({ status: 'occupied', customerId: 'c1', currentTenant: 'Ana Prueba', reservationId: 'MC-1', tenantEmail: 'ana@test.com', bajaProgramada: null, bajaReservationId: null, pagoPendiente: true, pagoPendienteDesde: diaSiguiente, pagoPendienteMotivo: 'baja_vencida' });
    expect((await db.collection('customers').doc('c1').get()).data()).toMatchObject({ bauleraCodigo: 'A1-007', storageRoomId: 'r1' });
    expect(await acciones()).toContain('baja_vencida_pago_pendiente');
    expect(await acciones()).not.toContain('baja_liberada_automatica');
    expect(await vencerBajas(diaSiguiente, true)).toEqual([]); // repetir no hace nada
  });
  it('si el cliente volvió a estar activo, NO se marca', async () => {
    await clienteActivo();
    await request(app).post('/r/MC-1/cancel').send({});
    await db.collection('reservations').doc('MC-1').update({ status: 'active' });
    expect(await vencerBajas('2099-01-01', true)).toEqual([]);
    expect(await room()).toMatchObject({ status: 'occupied', currentTenant: 'Ana Prueba', bajaProgramada: null });
    expect(await acciones()).toContain('baja_programada_descartada');
  });
  it('si la baulera pasó a otra venta, NO se toca al nuevo ocupante', async () => {
    await clienteActivo();
    await request(app).post('/r/MC-1/cancel').send({});
    await db.collection('storageRooms').doc('r1').update({ reservationId: 'MC-2', currentTenant: 'Otro Cliente', customerId: 'c2' });
    expect(await vencerBajas('2099-01-01', true)).toEqual([]);
    expect(await room()).toMatchObject({ status: 'occupied', currentTenant: 'Otro Cliente', reservationId: 'MC-2', bajaProgramada: null });
  });
  it('"Liberar baulera" sigue liberando en el acto y borra la fecha de baja', async () => {
    await clienteActivo();
    await request(app).post('/r/MC-1/cancel').send({});
    const res = await request(app).post('/r/liberar-baulera').send({ roomId: 'r1' });
    expect(res.status).toBe(200);
    expect(await room()).toMatchObject({ status: 'available', currentTenant: null, bajaProgramada: null });
  });
});

describe('link de deuda por varios meses', () => {
  const pedir = (x: Record<string, unknown> = {}) => request(app).post('/r/deuda').send({ bauleraCodigo: 'A1-007', monto: 1522000, tipo: 'mes_adeudado', email: 'ana@test.com', cliente: 'Ana', periodos: ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12'], ...x });
  it('un solo link por todos los meses; al pagarse quedan saldados todos', async () => {
    const res = await pedir();
    expect(res.status).toBe(201);
    expect(res.body.periodos).toHaveLength(5);
    const d = (await db.collection('debts').doc(res.body.debtId).get()).data()!;
    expect(d).toMatchObject({ monto: 1522000, periodo: '2026-08', desde: '2026-08-01', hasta: '2026-12-31', status: 'pending' });
    expect(d['periodos']).toEqual(['2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    await markDebtPaid(res.body.debtId, 'pago-1');
    expect([...(await debtsByBaulera()).get('A1-007')!.pagadas].sort()).toEqual(['2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
  });
  it('con un link viejo vivo: frena, salvo que se pida reemplazar ESE link', async () => {
    const viejo = await pedir({ periodos: undefined, periodo: '2026-08', monto: 291000 });
    expect((await pedir()).status).toBe(409);
    expect((await pedir({ reemplazarDeudaId: 'otro-id' })).status).toBe(409);
    const nuevo = await pedir({ reemplazarDeudaId: viejo.body.debtId });
    expect(nuevo.status).toBe(201);
    expect((await db.collection('debts').doc(viejo.body.debtId).get()).data()!['status']).toBe('anulada');
    expect((await db.collection('debts').where('status', '==', 'pending').get()).size).toBe(1);
  });
  it('rechaza meses inválidos o más de 12', async () => {
    expect((await pedir({ periodos: ['2026-13'] })).status).toBe(400);
    expect((await pedir({ periodos: Array.from({ length: 13 }, (_, i) => `2025-${String((i % 12) + 1).padStart(2, '0')}`).concat('2026-01') })).status).toBe(400);
    expect(await (await db.collection('debts').get()).size).toBe(0);
  });
  it('un link de un solo mes funciona igual que antes', async () => {
    const res = await pedir({ periodos: undefined, periodo: '2026-11', monto: 309000 });
    expect(res.status).toBe(201);
    const d = (await db.collection('debts').doc(res.body.debtId).get()).data()!;
    expect(d).toMatchObject({ periodo: '2026-11', periodos: null, desde: null, hasta: null });
  });
});

describe('consulta de la deuda completa', () => {
  const TARIFAS = [['2026-05-29', 259875], ['2026-07-10', 291000], ['2026-10-01', 309000], ['2026-12-01', 322000]] as const;
  beforeEach(async () => {
    for (const [from, v] of TARIFAS) await db.collection('pricingHistory').doc(`nordelta__${from}`).set({ branchId: 'nordelta', from, byM2: { '11.25': v } });
  });
  it('caso A1-007: lista agosto a diciembre, cada mes a su precio', async () => {
    await clienteActivo({ mpPreapprovalId: 'pre-1' });
    // Mercado Pago PAUSA la suscripción al agotar los reintentos: la lista común (activas y pendientes) no la trae.
    pausadas = [{ id: 'pre-1', status: 'paused', externalReference: 'MiContainer Baulera A1-007', payerEmail: 'ana@test.com' }];
    historial = [{ period: '2026-08', date: '2026-08-05T10:00:00Z', amount: 291000, status: 'rejected' }, { period: '2026-07', date: '2026-07-01T10:00:00Z', amount: 259875, status: 'approved' }];
    const res = await request(app).get('/r/deuda-completa/r1');
    expect(res.status).toBe(200);
    // el test corre "hoy": se comprueban los meses fijos del caso
    const m = Object.fromEntries(res.body.meses.map((x: { periodo: string; monto: number }) => [x.periodo, x.monto]));
    expect(m['2026-08']).toBe(291000);
    expect(m['2026-09']).toBe(291000);
    expect(m['2026-10']).toBe(309000);
    expect(m['2026-11']).toBe(309000);
    expect(m['2026-12']).toBe(322000);
    expect(m['2026-07']).toBeUndefined();
    expect(res.body.debito).toBe('paused');
    expect(res.body.avisos.join(' ')).toContain('PAUSADO');
  });
  it('lo que pagó un inquilino ANTERIOR de la misma baulera no cuenta', async () => {
    await clienteActivo({ startDate: '2026-10-05' });
    subs = [{ id: 'pre-1', status: 'paused', externalReference: 'MiContainer Baulera A1-007', payerEmail: 'ana@test.com' }];
    await db.collection('debts').doc('vieja').set({ bauleraCodigo: 'A1-007', periodo: '2026-07', status: 'paid', monto: 1, tipo: 'mes_adeudado', sentAt: '2026-07-01' });
    historial = [{ period: '2026-10', date: '2026-10-05T10:00:00Z', amount: 309000, status: 'approved' }];
    const res = await request(app).get('/r/deuda-completa/r1');
    expect(res.body.meses.map((x: { periodo: string }) => x.periodo).filter((p: string) => p < '2026-11')).toEqual([]);
  });
  it('caso real A1-001: sin suscripción a la vista, los meses que Mercado Pago sí cobró no se piden', async () => {
    await clienteActivo({ mpPreapprovalId: 'pre-vieja' });
    await db.collection('debts').doc('d-ago').set({ bauleraCodigo: 'A1-007', periodo: '2026-08', status: 'paid', monto: 291000, tipo: 'mes_adeudado', sentAt: '2026-08-10' });
    historial = [{ period: '2026-09', date: '2026-09-07T10:00:00Z', amount: 291000, status: 'approved' }, { period: '2026-10', date: '2026-10-07T10:00:00Z', amount: 309000, status: 'approved' }];
    const res = await request(app).get('/r/deuda-completa/r1');
    expect(res.status).toBe(200);
    expect(res.body.debito).toBeNull();
    expect(res.body.ultimoPago).toBe('2026-10');
    expect(res.body.meses.map((x: { periodo: string }) => x.periodo).filter((p: string) => p < '2026-11')).toEqual([]);
    expect(res.body.meses.map((x: { periodo: string }) => x.periodo)).toContain('2026-11');
  });
  it('casos reales A2-048 y A3-054: suscripción pausada con débitos rechazados → hay deuda, no «sin datos»', async () => {
    await clienteActivo({ mpPreapprovalId: 'pre-1', startDate: '2026-08-03' });
    pausadas = [{ id: 'pre-1', status: 'paused', externalReference: 'MiContainer Baulera A1-007', payerEmail: 'ana@test.com' }];
    historial = [{ period: '2026-08', date: '2026-08-03T10:00:00Z', amount: 174374.19, status: 'approved' }, { period: '2026-09', date: '2026-09-01T10:00:00Z', amount: 233000, status: 'rejected' }, { period: '2026-10', date: '2026-10-01T10:00:00Z', amount: 247000, status: 'rejected' }];
    const res = await request(app).get('/r/deuda-completa/r1');
    expect(res.body.estado).toBe('ok');
    const m = Object.fromEntries(res.body.meses.map((x: { periodo: string; monto: number }) => [x.periodo, x.monto]));
    expect(m['2026-09']).toBe(233000);
    expect(m['2026-10']).toBe(247000);
    expect(m['2026-11']).toBe(309000);
    expect(res.body.debito).toBe('paused');
  });
  it('alta reciente: el cobro figura solo en el historial de su suscripción → se toma igual (nunca sabe menos que antes)', async () => {
    await clienteActivo({ mpPreapprovalId: 'pre-1', startDate: '2026-12-01' });
    subs = [{ id: 'pre-1', status: 'authorized', externalReference: 'MiContainer Baulera A1-007', payerEmail: 'ana@test.com' }];
    historialSub = [{ period: '2026-12', date: '2026-12-01T10:00:00Z', amount: 0, status: 'approved' }];
    const res = await request(app).get('/r/deuda-completa/r1');
    expect(res.body).toMatchObject({ estado: 'ok', ultimoPago: '2026-12', debito: 'authorized' });
    expect(res.body.meses.map((x: { periodo: string }) => x.periodo).filter((p: string) => p <= '2026-12')).toEqual([]);
  });
  it('las dos fuentes se suman: lo que cobró una u otra está pago; el rechazo vale si nadie lo cobró', async () => {
    await clienteActivo({ mpPreapprovalId: 'pre-1' });
    pausadas = [{ id: 'pre-1', status: 'paused', externalReference: 'MiContainer Baulera A1-007', payerEmail: 'ana@test.com' }];
    historialSub = [{ period: '2026-09', date: '2026-09-01T10:00:00Z', amount: 291000, status: 'rejected' }, { period: '2026-10', date: '2026-10-01T10:00:00Z', amount: 309000, status: 'rejected' }];
    historial = [{ period: '2026-08', date: '2026-08-01T10:00:00Z', amount: 291000, status: 'approved' }, { period: '2026-09', date: '2026-09-06T10:00:00Z', amount: 291000, status: 'approved' }]; // septiembre lo pagó a mano
    const res = await request(app).get('/r/deuda-completa/r1');
    const p = res.body.meses.map((x: { periodo: string }) => x.periodo);
    expect(p).not.toContain('2026-09');
    expect(p).toContain('2026-10');
    expect(res.body.ultimoPago).toBe('2026-09');
  });
  it('si la lectura de pagos quedó incompleta o cayó, no calcula (ni «debe todo» ni «no debe»)', async () => {
    await clienteActivo();
    sinLeer = ['2026-10'];
    expect((await request(app).get('/r/deuda-completa/r1')).status).toBe(502);
    sinLeer = []; lecturaCaida = true;
    expect((await request(app).get('/r/deuda-completa/r1')).status).toBe(502);
    lecturaCaida = false; pausadas = new Error('caído');
    expect((await request(app).get('/r/deuda-completa/r1')).status).toBe(502);
  });
  it('si Mercado Pago no responde, no calcula', async () => {
    await clienteActivo();
    subs = new Error('caído');
    const res = await request(app).get('/r/deuda-completa/r1');
    expect(res.status).toBe(502);
  });
  it('baulera libre: no hay deuda que calcular', async () => {
    await db.collection('storageRooms').doc('r1').set({ space: 'A1-007', status: 'available' });
    expect((await request(app).get('/r/deuda-completa/r1')).status).toBe(409);
  });
});

describe('historia de tarifas', () => {
  it('guarda un tramo cuando cambia la tarifa y no lo repite', async () => {
    expect(await recordTariffSnapshot('nordelta', '2026-12-01')).toBe(true);
    expect(await recordTariffSnapshot('nordelta', '2026-12-15')).toBe(false);
    expect(await recordTariffSnapshot('nordelta', '2027-01-01', { '11.25': 340000, '5': 173000 })).toBe(true);
    const t = await loadTablas('nordelta');
    expect(t.map((x) => x.from)).toEqual(['2026-12-01', '2027-01-01']);
    expect(t[1].byM2['11.25']).toBe(340000);
  });
});
