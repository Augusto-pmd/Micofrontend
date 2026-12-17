import request from 'supertest';
import express from 'express';

process.env['FUNCTIONS_EMULATOR'] = 'true';
delete process.env['MP_WEBHOOK_SECRET'];

type Sub = { id: string; status: string; externalReference?: string; planId?: string; payerEmail?: string };
let subs: Sub[] | Error = [];
let planes: Array<Record<string, string>> = [];
let detalle: Record<string, { status: string; planId: string; externalReference: string; payerEmail: string; payerId: string }> = {};
const llamadas: string[] = [];
const planPedido: Array<Record<string, unknown>> = [];
let fallaPlan = false;
let fallaCancelSub = false;
jest.mock('../src/services/mercadopago.service', () => ({
  ...jest.requireActual('../src/services/mercadopago.service'),
  searchSubscriptionsCached: jest.fn(async () => { if (subs instanceof Error) throw subs; return subs; }),
  searchPausedSubscriptionsCached: jest.fn(async () => []),
  searchPlans: jest.fn(async () => planes),
  invalidatePlansCache: jest.fn(),
  invalidateSubsCache: jest.fn(),
  cancelPlan: jest.fn(async (id: string) => { llamadas.push('plan:' + id); if (fallaPlan) throw new Error('MP plan cancel 500'); }),
  cancelSubscription: jest.fn(async (id: string) => {
    llamadas.push('sub:' + id);
    if (fallaCancelSub) throw new Error('MP sub cancel 500');
    const s = Array.isArray(subs) ? subs.find((x) => x.id === id) : undefined;
    if (s) s.status = 'cancelled';
  }),
  getSubscriptionStatus: jest.fn(async (id: string) => (Array.isArray(subs) ? subs.find((x) => x.id === id)?.status : undefined) || 'cancelled'),
  getPreapprovalDetail: jest.fn(async (id: string) => detalle[id] || null),
  setPreapprovalExternalReference: jest.fn(async (id: string, ref: string) => { llamadas.push(`rotulo:${id}:${ref}`); return true; }),
}));
jest.mock('../src/services/morosidad.service', () => ({
  ...jest.requireActual('../src/services/morosidad.service'),
  historialDeDebitos: jest.fn(async () => ({ porBaulera: new Map(), mesesConError: [] })),
}));
jest.mock('../src/services/planCatalog.service', () => ({
  ...jest.requireActual('../src/services/planCatalog.service'),
  getOrCreateAlignedPlan: jest.fn(async (p: Record<string, unknown>) => { planPedido.push(p); return { planId: 'plan-real-1', initPoint: 'https://mp.test/plan-real-1' }; }),
}));

import { db } from '../src/config/firebase';
import { adminReservationsRouter } from '../src/routes/admin/reservations';
import { pagoPendienteRouter } from '../src/routes/admin/pagoPendiente';
import { mpWebhookRouter } from '../src/routes/webhooks/mercadopago';
import { diasHastaEl1, vencerResuscripciones, mismoNombre, diaDebeDesde } from '../src/services/pagoPendiente.service';
import { vencerLinks, HORAS_LINK } from '../src/services/vencimientoLinks.service';
import { registerTransfer, hoyAR } from '../src/services/transfer.service';

jest.setTimeout(30000);
const app = express();
app.use(express.json());
app.use('/p', pagoPendienteRouter);
app.use('/r', adminReservationsRouter);
app.use('/w', mpWebhookRouter);

const COLS = ['storageRooms', 'reservations', 'reservationOrders', 'customers', 'debts', 'payments', 'transferMonths', 'audit_log'];
const AHORA = Date.now();
const room = async (id = 'r1') => (await db.collection('storageRooms').doc(id).get()).data() as Record<string, unknown>;
const reserva = async (id = 'MC-1') => (await db.collection('reservations').doc(id).get()).data() as Record<string, unknown>;
const acciones = async () => (await db.collection('audit_log').get()).docs.map((d) => String(d.data()['action'])).sort();
const aviso = (id: string) => request(app).post('/w').send({ type: 'subscription_preapproval', data: { id } });

const poner = (x: Record<string, unknown>, id = 'r1') => db.collection('storageRooms').doc(id).set({ space: 'A0-011', status: 'available', areaM2: 9, price: 250000, branchId: 'nordelta', ...x });
// Ocupante con pago pendiente y un link de suscripción generado hace `horas` horas.
const conLink = (horas = 1, x: Record<string, unknown> = {}) => poner({
  status: 'occupied', currentTenant: 'Ana Prueba', customerId: 'c1', pagoPendiente: true, pagoPendienteDesde: '2026-12-01', pagoPendienteMotivo: 'baja_vencida',
  resuscripcion: { planId: 'plan-rs-1', initPoint: 'https://mp.test/plan-rs-1', monto: 300000, desde: 'hoy', creadaAt: new Date(AHORA - horas * 3600_000).toISOString(), creadaPor: 'am@test.com', vence: '' },
  ...x,
});
const adhiere = (estado = 'authorized') => {
  (subs as Sub[]).push({ id: 'pre-nueva', status: estado, planId: 'plan-rs-1', payerEmail: 'ana@test.com' });
  detalle['pre-nueva'] = { status: estado, planId: 'plan-rs-1', externalReference: '', payerEmail: 'ana@test.com', payerId: '9' };
};

beforeEach(async () => {
  subs = []; planes = []; detalle = {}; llamadas.length = 0; planPedido.length = 0; fallaPlan = false; fallaCancelSub = false;
  process.env['FUNCTIONS_EMULATOR'] = 'true';
  for (const c of COLS) { const s = await db.collection(c).get(); await Promise.all(s.docs.map((d) => d.ref.delete())); }
});

describe('marcar a mano una baulera que tiene a alguien adentro', () => {
  it('bloqueada → ocupada con pago pendiente, con su ocupante y sin el bloqueo', async () => {
    await poner({ status: 'blocked', blockReason: 'Ocupada, pendiente de regularizar el pago' });
    const res = await request(app).post('/p/r1/marcar').send({ nombre: 'Ana Prueba', email: 'ANA@test.com', telefono: '11 5555', dni: '30111222' });
    expect(res.status).toBe(200);
    expect(await room()).toMatchObject({ status: 'occupied', currentTenant: 'Ana Prueba', customerId: 'cust-manual-r1', pagoPendiente: true, pagoPendienteDesde: `${hoyAR().slice(0, 7)}-01`, pagoPendienteMotivo: 'manual', blockReason: null });
    expect((await db.collection('customers').doc('cust-manual-r1').get()).data()).toMatchObject({ fullName: 'Ana Prueba', email: 'ana@test.com', phone: '11 5555', dni: '30111222', bauleraCodigo: 'A0-011', storageRoomId: 'r1' });
    expect(await acciones()).toEqual(['pago_pendiente_marcado']);
  });
  it('disponible → también', async () => {
    await poner({});
    expect((await request(app).post('/p/r1/marcar').send({ nombre: 'Ana Prueba' })).status).toBe(200);
    expect(await room()).toMatchObject({ status: 'occupied', pagoPendiente: true });
  });
  it('con una venta en curso no la toca', async () => {
    await poner({ status: 'reserved', heldByReservationId: 'MC-9' });
    expect((await request(app).post('/p/r1/marcar').send({ nombre: 'Ana Prueba' })).status).toBe(409);
    expect(await room()).toMatchObject({ status: 'reserved', heldByReservationId: 'MC-9' });
  });
  it('ya ocupada: no la toca', async () => {
    await poner({ status: 'occupied', currentTenant: 'Otro Cliente', customerId: 'c9' });
    expect((await request(app).post('/p/r1/marcar').send({ nombre: 'Ana Prueba' })).status).toBe(409);
    expect(await room()).toMatchObject({ currentTenant: 'Otro Cliente', customerId: 'c9' });
    expect((await room())['pagoPendiente']).toBeUndefined();
  });
  it('sin nombre o con email inválido → 400; baulera inexistente → 404', async () => {
    await poner({});
    expect((await request(app).post('/p/r1/marcar').send({ nombre: ' ' })).status).toBe(400);
    expect((await request(app).post('/p/r1/marcar').send({ nombre: 'Ana Prueba', email: 'ana@' })).status).toBe(400);
    expect((await request(app).post('/p/nada/marcar').send({ nombre: 'Ana Prueba' })).status).toBe(404);
    expect((await room())['status']).toBe('available');
  });
  const mesRel = (n: number) => { const [y, m] = hoyAR().split('-').map(Number); return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7); };
  it('con "debe desde": queda guardado y Deuda completa lista desde ese mes, sin débito ni transferencias', async () => {
    await poner({});
    // un mes anterior pagado con link de deuda (por este mismo ocupante, antes de quedar sin pago)
    await db.collection('debts').doc('d1').set({ id: 'd1', bauleraCodigo: 'A0-011', periodo: mesRel(-2), tipo: 'mes_adeudado', monto: 1000, status: 'paid', sentAt: '2026-01-01T00:00:00.000Z', paidAt: '2026-01-02T00:00:00.000Z' });
    expect((await request(app).post('/p/r1/marcar').send({ nombre: 'Ana Prueba', debeDesde: mesRel(-1) })).status).toBe(200);
    expect(await room()).toMatchObject({ status: 'occupied', pagoPendiente: true, pagoPendienteDesde: `${mesRel(-1)}-01` });
    const res = await request(app).get('/r/deuda-completa/r1');
    expect(res.status).toBe(200);
    expect(res.body.estado).toBe('ok');
    expect(res.body.meses.map((x: { periodo: string }) => x.periodo)).toEqual([mesRel(-1), mesRel(0)]);
  });
  it('"debe desde" inválido o futuro → 400 y no marca', async () => {
    await poner({});
    expect((await request(app).post('/p/r1/marcar').send({ nombre: 'Ana Prueba', debeDesde: mesRel(1) })).status).toBe(400);
    expect((await request(app).post('/p/r1/marcar').send({ nombre: 'Ana Prueba', debeDesde: 'noviembre' })).status).toBe(400);
    expect((await room())['status']).toBe('available');
  });
  it('se puede corregir desde qué mes debe una baulera ya marcada', async () => {
    await poner({});
    await request(app).post('/p/r1/marcar').send({ nombre: 'Ana Prueba' });
    expect((await request(app).post('/p/r1/desde').send({ debeDesde: mesRel(-3) })).status).toBe(200);
    expect(await room()).toMatchObject({ pagoPendiente: true, pagoPendienteDesde: `${mesRel(-3)}-01`, currentTenant: 'Ana Prueba' });
    expect((await request(app).post('/p/r1/desde').send({ debeDesde: mesRel(2) })).status).toBe(400);
    expect((await request(app).post('/p/r1/desde').send({})).status).toBe(400);
    await request(app).post('/p/r1/al-dia').send({ nota: 'pagó' });
    expect((await request(app).post('/p/r1/desde').send({ debeDesde: mesRel(-1) })).status).toBe(409);
    expect(await acciones()).toEqual(['pago_pendiente_desde_cambiado', 'pago_pendiente_marcado', 'pago_pendiente_resuelto']);
  });
  it('"marcar al día" saca la marca y la baulera sigue ocupada; sin marca → 409', async () => {
    await poner({ status: 'occupied', currentTenant: 'Ana Prueba', pagoPendiente: true, pagoPendienteDesde: '2026-12-01', pagoPendienteMotivo: 'manual' });
    expect((await request(app).post('/p/r1/al-dia').send({ nota: 'pagó en efectivo' })).status).toBe(200);
    expect(await room()).toMatchObject({ status: 'occupied', currentTenant: 'Ana Prueba', pagoPendiente: null, pagoPendienteDesde: null });
    expect((await request(app).post('/p/r1/al-dia').send({})).status).toBe(409);
    expect(await acciones()).toEqual(['pago_pendiente_resuelto']);
  });
  it('"Liberar baulera" la deja disponible y sin marca ni link', async () => {
    await conLink();
    expect((await request(app).post('/r/liberar-baulera').send({ roomId: 'r1' })).status).toBe(200);
    expect(await room()).toMatchObject({ status: 'available', currentTenant: null, pagoPendiente: null, pagoPendienteDesde: null, pagoPendienteMotivo: null, resuscripcion: null });
  });
});

describe('link de suscripción para quien ya ocupa', () => {
  it('lo genera con el precio de la ficha y lo guarda con su vencimiento a 48 h', async () => {
    await poner({ status: 'occupied', currentTenant: 'Ana Prueba', pagoPendiente: true });
    const res = await request(app).post('/p/r1/link').send({});
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ baulera: 'A0-011', monto: 250000, desde: 'hoy' });
    expect(res.body.initPoint).toContain('mercadopago');
    const link = (await room())['resuscripcion'] as Record<string, unknown>;
    expect(link).toMatchObject({ planId: res.body.planId, monto: 250000, desde: 'hoy' });
    expect(Date.parse(String(link['vence'])) - Date.parse(String(link['creadaAt']))).toBe(HORAS_LINK * 3600_000);
    expect(await room()).toMatchObject({ status: 'occupied', pagoPendiente: true }); // sigue pendiente hasta que se adhiera
    expect(await acciones()).toEqual(['resuscripcion_link_generado']);
  });
  it('contra Mercado Pago: plan propio de la baulera, cobrando desde hoy o desde el próximo 1°', async () => {
    delete process.env['FUNCTIONS_EMULATOR'];
    await poner({ status: 'occupied', currentTenant: 'Ana Prueba' });
    expect((await request(app).post('/p/r1/link').send({ monto: 280000 })).body).toMatchObject({ planId: 'plan-real-1', monto: 280000, desde: 'hoy' });
    expect(planPedido[0]).toMatchObject({ m2: 9, amount: 280000, freeQty: 0, freeUnit: 'days', bauleraCodigo: 'A0-011' });
    expect(String(planPedido[0]['ventaId'])).toMatch(/^RS/);
    fallaPlan = false;
    expect((await request(app).post('/p/r1/link').send({ desde: 'proximo_1' })).body).toMatchObject({ desde: 'proximo_1', monto: 250000 });
    expect(planPedido[1]).toMatchObject({ amount: 250000, freeQty: diasHastaEl1(hoyAR()), leyenda: 'primer debito el 1' });
    expect(planPedido[0]['leyenda']).toBeUndefined();
    expect(llamadas).toEqual(['plan:plan-real-1']); // el segundo link mató al primero
  });
  it('baulera libre → 409; sin precio → 400; importe inválido → 400', async () => {
    await poner({});
    expect((await request(app).post('/p/r1/link').send({})).status).toBe(409);
    await poner({ status: 'occupied', price: 0 });
    expect((await request(app).post('/p/r1/link').send({})).status).toBe(400);
    expect((await request(app).post('/p/r1/link').send({ monto: -5 })).status).toBe(400);
    expect((await room())['resuscripcion']).toBeUndefined();
  });
  it('si ya tiene un débito autorizado, no genera otro link', async () => {
    await poner({ status: 'occupied', currentTenant: 'Ana Prueba' });
    subs = [{ id: 'pre-1', status: 'authorized', externalReference: 'MiContainer Baulera A0-11' }];
    const res = await request(app).post('/p/r1/link').send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ya_debita');
    expect((await room())['resuscripcion']).toBeUndefined();
  });
  it('con la suscripción pausada sí lo genera', async () => {
    await poner({ status: 'occupied', currentTenant: 'Ana Prueba' });
    subs = [{ id: 'pre-1', status: 'paused', externalReference: 'MiContainer Baulera A0-011' }];
    expect((await request(app).post('/p/r1/link').send({})).status).toBe(201);
  });
  it('si Mercado Pago no responde, no genera nada', async () => {
    await poner({ status: 'occupied', currentTenant: 'Ana Prueba' });
    subs = new Error('MP caído');
    expect((await request(app).post('/p/r1/link').send({})).status).toBe(502);
    expect((await room())['resuscripcion']).toBeUndefined();
  });
  it('un solo link vivo: el nuevo mata al anterior; si MP no confirma, queda el anterior', async () => {
    await conLink();
    fallaPlan = true; planes = [{ id: 'plan-rs-1', status: 'active' }];
    expect((await request(app).post('/p/r1/link').send({})).status).toBe(502);
    expect((await room())['resuscripcion']).toMatchObject({ planId: 'plan-rs-1' });
    fallaPlan = false;
    const res = await request(app).post('/p/r1/link').send({});
    expect(res.status).toBe(201);
    expect(llamadas.filter((x) => x === 'plan:plan-rs-1').length).toBe(2);
    expect((await room())['resuscripcion']).toMatchObject({ planId: res.body.planId });
    expect(res.body.planId).not.toBe('plan-rs-1');
  });
});

describe('el cliente se adhiere con el link', () => {
  const ventaDeBaja = () => db.collection('reservations').doc('MC-1').set({ id: 'MC-1', status: 'cancelled', mpSubscriptionStatus: 'cancelled', mpPreapprovalId: 'pre-vieja', storageRoomId: 'r1', bauleraCodigo: 'A0-011', paymentMode: 'plan', m2: 9, monthly: 250000, cancelledBy: 'cliente', bajaGestionada: false, ocupaHasta: '2026-11-30', customerEmail: 'ana@test.com', sucursalId: 'nordelta' });

  it('queda al día, la venta vuelve a activa con la suscripción nueva y la vieja se cancela', async () => {
    await conLink(1, { reservationId: 'MC-1', paymentMethod: 'transferencia' });
    await ventaDeBaja();
    subs = [{ id: 'pre-vieja', status: 'paused', externalReference: 'MiContainer Baulera A0-011' }, { id: 'pre-otra', status: 'authorized', externalReference: 'MiContainer Baulera A0-012' }];
    adhiere();
    expect((await aviso('pre-nueva')).status).toBe(200);
    expect(await room()).toMatchObject({ status: 'occupied', currentTenant: 'Ana Prueba', customerId: 'c1', pagoPendiente: null, pagoPendienteDesde: null, resuscripcion: null, price: 300000, paymentMethod: null });
    const r = await reserva();
    expect(r).toMatchObject({ status: 'active', mpSubscriptionStatus: 'authorized', mpPreapprovalId: 'pre-nueva', mpPlanId: 'plan-rs-1', monthly: 300000, subAnterior: 'pre-vieja' });
    expect(r['cancelledBy']).toBeUndefined(); expect(r['ocupaHasta']).toBeUndefined();
    expect(llamadas).toEqual(['rotulo:pre-nueva:MiContainer Baulera A0-011', 'sub:pre-vieja', 'plan:plan-rs-1']); // la de OTRA baulera no se toca
    expect(await acciones()).toEqual(['resuscripcion_alta']);

    // Mercado Pago reenvía el aviso, y además avisa la baja de la suscripción vieja: nada cambia.
    await aviso('pre-nueva');
    detalle['pre-vieja'] = { status: 'cancelled', planId: 'plan-viejo', externalReference: 'MiContainer Baulera A0-011', payerEmail: 'ana@test.com', payerId: '9' };
    await aviso('pre-vieja');
    expect(await room()).toMatchObject({ status: 'occupied', pagoPendiente: null, resuscripcion: null });
    expect((await room())['bajaProgramada']).toBeFalsy();
    expect(await reserva()).toMatchObject({ status: 'active', mpPreapprovalId: 'pre-nueva' });
    expect(await acciones()).toEqual(['resuscripcion_alta']);
  });
  it('baulera histórica sin venta: queda al día y rotulada, sin inventar una venta', async () => {
    await conLink();
    adhiere();
    await aviso('pre-nueva');
    expect(await room()).toMatchObject({ status: 'occupied', pagoPendiente: null, resuscripcion: null, ultimaResuscripcion: { preapprovalId: 'pre-nueva', monto: 300000 } });
    expect((await db.collection('reservations').get()).size).toBe(0);
    expect(llamadas).toContain('rotulo:pre-nueva:MiContainer Baulera A0-011');
  });
  it('mientras Mercado Pago no la autoriza sigue con pago pendiente; al autorizarla queda al día', async () => {
    await conLink();
    adhiere('pending');
    await aviso('pre-nueva');
    expect(await room()).toMatchObject({ pagoPendiente: true, resuscripcion: { planId: 'plan-rs-1' } });
    (subs as Sub[])[0].status = 'authorized'; detalle['pre-nueva'].status = 'authorized';
    await aviso('pre-nueva');
    expect(await room()).toMatchObject({ pagoPendiente: null, resuscripcion: null });
  });
  it('si la suscripción vieja no se puede cancelar, queda al día igual y lo deja GRITANDO', async () => {
    await conLink();
    subs = [{ id: 'pre-vieja', status: 'paused', externalReference: 'MiContainer Baulera A0-011' }];
    adhiere(); fallaCancelSub = true;
    await aviso('pre-nueva');
    expect(await room()).toMatchObject({ pagoPendiente: null, resuscripcion: null });
    expect(await acciones()).toEqual(['RESUSCRIPCION_SUB_VIEJA_VIVA', 'resuscripcion_alta']);
  });
  it('una suscripción de OTRO plan no toca la baulera', async () => {
    await conLink();
    detalle['pre-x'] = { status: 'authorized', planId: 'plan-ajeno', externalReference: '', payerEmail: 'x@test.com', payerId: '1' };
    expect((await aviso('pre-x')).status).toBe(200);
    expect(await room()).toMatchObject({ pagoPendiente: true, resuscripcion: { planId: 'plan-rs-1' } });
    expect(llamadas).toEqual([]);
  });
});

describe('el link de suscripción vence a las 48 horas', () => {
  it('a las 49 h el link se mata y se borra; la baulera sigue ocupada y con pago pendiente', async () => {
    await conLink(49);
    expect(await vencerResuscripciones(AHORA)).toEqual(['A0-011']);
    expect(llamadas).toEqual(['plan:plan-rs-1']);
    expect(await room()).toMatchObject({ status: 'occupied', currentTenant: 'Ana Prueba', pagoPendiente: true, resuscripcion: null });
    expect(await acciones()).toEqual(['resuscripcion_link_vencido_48h']);
    expect(await vencerResuscripciones(AHORA)).toEqual([]);
  });
  it('a las 47 h todavía no; y la pasada general de links también lo incluye', async () => {
    await conLink(47);
    expect(await vencerLinks(AHORA, true)).toEqual([]);
    expect((await room())['resuscripcion']).toMatchObject({ planId: 'plan-rs-1' });
    await conLink(50);
    await vencerLinks(AHORA, true);
    expect((await room())['resuscripcion']).toBeNull();
  });
  it('si Mercado Pago no confirma que el link murió, el link queda', async () => {
    await conLink(60); fallaPlan = true; planes = [{ id: 'plan-rs-1', status: 'active' }];
    expect(await vencerResuscripciones(AHORA)).toEqual([]);
    expect((await room())['resuscripcion']).toMatchObject({ planId: 'plan-rs-1' });
  });
  it('si con ese link ya hay una suscripción autorizada (aviso perdido), la toma: queda al día', async () => {
    await conLink(60);
    adhiere();
    expect(await vencerResuscripciones(AHORA)).toEqual([]);
    expect(await room()).toMatchObject({ pagoPendiente: null, resuscripcion: null, ultimaResuscripcion: { preapprovalId: 'pre-nueva' } });
    expect(await acciones()).toEqual(['resuscripcion_alta']);
  });
  it('si hay una suscripción sin autorizar hecha con el link, no lo mata y avisa una sola vez', async () => {
    await conLink(60);
    adhiere('pending');
    await vencerResuscripciones(AHORA); await vencerResuscripciones(AHORA);
    expect(llamadas).toEqual([]);
    expect(await room()).toMatchObject({ pagoPendiente: true, resuscripcion: { planId: 'plan-rs-1' } });
    expect(await acciones()).toEqual(['resuscripcion_48h_con_pago_en_curso']);
  });
});

describe('otros cruces', () => {
  it('una transferencia que cubre el mes en curso saca la marca; la de un mes viejo no', async () => {
    const mes = hoyAR().slice(0, 7);
    await poner({ status: 'occupied', currentTenant: 'Ana Prueba', pagoPendiente: true, pagoPendienteDesde: '2026-09-01', pagoPendienteMotivo: 'manual' });
    await registerTransfer({ roomId: 'r1', amount: 100, paidOn: hoyAR(), periods: ['2026-09'], actor: 'am@test.com', markRoom: true });
    expect(await room()).toMatchObject({ pagoPendiente: true, paymentMethod: 'transferencia' });
    await registerTransfer({ roomId: 'r1', amount: 100, paidOn: hoyAR(), periods: [mes], actor: 'am@test.com', markRoom: true });
    expect(await room()).toMatchObject({ status: 'occupied', pagoPendiente: null, pagoPendienteDesde: null, paymentMethod: 'transferencia' });
  });
  it('misma persona: dos palabras del nombre en común, sin acentos ni mayúsculas', () => {
    expect(mismoNombre('Ana María Prueba', 'ANA MARIA PRUEBA')).toBe(true);
    expect(mismoNombre('Prueba, Ana María', 'Ana Prueba')).toBe(true);
    expect(mismoNombre('Ana Prueba', 'Ana Otra')).toBe(false);
    expect(mismoNombre('Ana Prueba', 'Juan Prueba')).toBe(false);
    expect(mismoNombre('', 'Ana Prueba')).toBe(false);
    expect(mismoNombre('Prueba', 'Prueba')).toBe(true);
  });
  it('"debe desde": día 1 del mes; sin dato, el mes en curso', () => {
    expect(diaDebeDesde('2026-11', '2026-12-04')).toBe('2026-11-01');
    expect(diaDebeDesde(undefined, '2026-12-04')).toBe('2026-12-01');
    expect(() => diaDebeDesde('2027-01', '2026-12-04')).toThrow();
    expect(() => diaDebeDesde('2024-11', '2026-12-04')).toThrow();
  });
  it('días gratis hasta el próximo 1°', () => {
    expect(diasHastaEl1('2026-12-02')).toBe(30);
    expect(diasHastaEl1('2026-12-01')).toBe(0);
    expect(diasHastaEl1('2026-12-31')).toBe(1);
    expect(diasHastaEl1('2027-02-15')).toBe(14);
  });
});
