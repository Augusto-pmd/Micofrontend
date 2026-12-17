import request from 'supertest';
import express from 'express';

process.env['FUNCTIONS_EMULATOR'] = 'true';

// Mercado Pago simulado: lo que devuelve cada mes, o un error. Datos INVENTADOS.
type Pago = Record<string, unknown>;
let porMes: Record<string, Pago[] | Error> = {};
let lecturas: string[] = [];
jest.mock('../src/services/mpPayments.service', () => ({
  ...jest.requireActual('../src/services/mpPayments.service'),
  miCuenta: jest.fn(async () => ({ id: '99', nombre: 'CUENTA DE PRUEBA' })),
  buscarCreados: jest.fn(async (mes: string) => { lecturas.push(mes); const r = porMes[mes]; if (r instanceof Error) throw r; return r || []; }),
}));

import { db } from '../src/config/firebase';
import { morosidadRouter } from '../src/routes/admin/morosidad';
import { vaciarCacheMorosidad, historialDeDebitos } from '../src/services/morosidad.service';
import { hoyAR } from '../src/services/transfer.service';

jest.setTimeout(30000);
const app = express();
app.use('/m', morosidadRouter);
const COLS = ['storageRooms', 'reservations', 'payments', 'debts'];
const mesHoy = hoyAR().slice(0, 7);
const mesN = (n: number) => { const [y, m] = mesHoy.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7); };
let n = 1;
const debito = (mes: string, dia: string, baulera: string, sub: string, status = 'approved'): Pago => ({
  id: n++, status, status_detail: status === 'rejected' ? 'cc_rejected_insufficient_amount' : 'accredited', operation_type: 'recurring_payment',
  transaction_amount: 200000, collector_id: 99, date_created: `${mes}-${dia}T09:00:00.000-03:00`, date_approved: status === 'approved' ? `${mes}-${dia}T09:00:05.000-03:00` : null,
  external_reference: `MiContainer Baulera ${baulera}`, payer: { id: 1, email: 'x@prueba.test' }, point_of_interaction: { type: 'SUBSCRIPTIONS', transaction_data: { subscription_id: sub } },
  fee_details: [{ amount: 1, fee_payer: 'collector' }], card: { last_four_digits: '0000' },
});
const room = (id: string, space: string, x: Record<string, unknown> = {}) => db.collection('storageRooms').doc(id).set({ space, name: space, status: 'occupied', price: 200000, currentTenant: 'Cliente de prueba', tenantEmail: '', ...x });

beforeEach(async () => {
  porMes = {}; lecturas = []; vaciarCacheMorosidad();
  for (const c of COLS) { const s = await db.collection(c).get(); await Promise.all(s.docs.map((d) => d.ref.delete())); }
});

describe('GET /admin/morosidad', () => {
  it('arma el estudio con lo de Mercado Pago, los links de deuda, las transferencias y las bauleras', async () => {
    await room('r1', 'Z1-001'); await room('r2', 'Z1-002'); await room('r3', 'Z1-003'); await room('r4', 'Z1-004', { status: 'blocked' });
    porMes[mesN(-3)] = [debito(mesN(-3), '01', 'Z1-001', 's1'), debito(mesN(-3), '01', 'Z1-002', 's2'), debito(mesN(-3), '01', 'Z1-003', 's3')];
    porMes[mesN(-2)] = [
      debito(mesN(-2), '01', 'Z1-001', 's1'),
      debito(mesN(-2), '01', 'Z1-002', 's2', 'rejected'), debito(mesN(-2), '05', 'Z1-002', 's2'),      // pagó con atraso
      debito(mesN(-2), '01', 'Z1-003', 's3', 'rejected'),                                             // pagó por link
    ];
    porMes[mesN(-1)] = [debito(mesN(-1), '01', 'Z1-001', 's1'), debito(mesN(-1), '01', 'Z1-002', 's2', 'rejected'), debito(mesN(-1), '01', 'Z1-003', 's3', 'rejected')]; // Z1-002 por transferencia, Z1-003 impaga
    // Este mes los tres tienen su débito: si faltara, el estudio lo contaría como mes sin débito.
    porMes[mesHoy] = [debito(mesHoy, '01', 'Z1-001', 's1'), debito(mesHoy, '01', 'Z1-002', 's2'), debito(mesHoy, '01', 'Z1-003', 's3')];
    await db.collection('debts').doc('d1').set({ tipo: 'mes_adeudado', status: 'paid', bauleraCodigo: 'Z1-003', periodo: mesN(-2), paidAt: `${mesN(-2)}-15T15:00:00.000Z` });
    await db.collection('payments').doc('t1').set({ type: 'transfer', status: 'approved', bauleraCodigo: 'Z1-002', periods: [mesN(-1)], period: mesN(-1), paidOn: `${mesN(-1)}-10` });
    await db.collection('payments').doc('t2').set({ type: 'transfer', status: 'cancelled', bauleraCodigo: 'Z1-003', periods: [mesN(-1)], period: mesN(-1), paidOn: `${mesN(-1)}-10` });

    const r = await request(app).get('/m?meses=3');
    expect(r.status).toBe(200);
    expect(r.body.meses.map((m: { mes: string }) => m.mes)).toEqual([mesN(-2), mesN(-1), mesHoy]);
    expect(lecturas.sort()).toEqual(Array.from({ length: 13 }, (_, k) => mesN(k - 12))); // siempre lee un año: la deuda de hoy no depende del período
    expect(r.body.meses[0]).toMatchObject({ cuotas: 3, primerIntento: 1, atrasoMismoMes: 2, sinPagar: 0 });
    expect(r.body.meses[1]).toMatchObject({ cuotas: 3, primerIntento: 1, atrasoMismoMes: 1, sinPagar: 1 });
    expect(r.body.totales).toMatchObject({ cuotas: 6, conAtraso: 3, porLink: 1, porTransferencia: 1, sinPagar: 1, montoSinPagar: 200000 });
    expect(r.body.abierta.casos).toMatchObject([{ baulera: 'Z1-003', mes: mesN(-1), monto: 200000, motivo: 'Fondos insuficientes' }]);
    expect(r.body.ocupacion).toMatchObject({ ocupadas: 3, habilitadas: 3, bloqueadas: 1, pct: 100 });
    expect(r.body.calidad).toMatchObject({ debitos: 13, vinculo: { baulera: 13, suscripcion: 0, pagador: 0, ninguno: 0 }, cuenta: { nombre: 'CUENTA DE PRUEBA' }, ocupadasSinDato: [], cuotasDebitoCortado: 0 });
    expect(r.body.abierta.debitoCortado).toEqual([]);
    expect(typeof r.body.at).toBe('string');
  });

  it('no vuelve a pedirle todo a Mercado Pago en cada consulta, salvo que se pida actualizar', async () => {
    await room('r1', 'Z1-001');
    await request(app).get('/m?meses=2');
    const primera = lecturas.length;
    await request(app).get('/m?meses=2');
    expect(lecturas.length).toBe(primera);
    await request(app).get('/m?meses=2&refresh=1');
    expect(lecturas.length).toBe(primera * 2);
  });

  it('si un mes no se pudo leer, lo dice y sigue con el resto', async () => {
    await room('r1', 'Z1-001');
    porMes[mesN(-1)] = new Error('Mercado Pago respondió 500');
    porMes[mesN(-2)] = [debito(mesN(-2), '01', 'Z1-001', 's1')];
    const r = await request(app).get('/m?meses=3');
    expect(r.status).toBe(200);
    expect(r.body.calidad.mesesConError).toEqual([mesN(-1)]);
    expect(r.body.meses[1]).toMatchObject({ mes: mesN(-1), error: true });
    expect(r.body.totales).toMatchObject({ meses: 1, cuotas: 1 });
  });

  it('si Mercado Pago no responde nada, avisa en vez de mostrar ceros', async () => {
    for (let k = -12; k <= 0; k++) porMes[mesN(k)] = new Error('Mercado Pago respondió 500');
    const r = await request(app).get('/m?meses=3');
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/Mercado Pago no responde/);
  });

  it('da los cobros reales por baulera para la «Deuda completa» de la ficha, y avisa si la lectura quedó incompleta', async () => {
    await room('r1', 'Z1-001');
    porMes[mesN(-3)] = [debito(mesN(-3), '01', 'Z1-001', 's1')];
    porMes[mesN(-2)] = [debito(mesN(-2), '01', 'Z1-001', 's1', 'rejected')];
    const h = await historialDeDebitos(hoyAR());
    expect(h.mesesConError).toEqual([]);
    expect(h.porBaulera.get('Z11')!.map((c) => [c.period, c.status, c.amount])).toEqual([[mesN(-3), 'approved', 200000], [mesN(-2), 'rejected', 200000]]);
    vaciarCacheMorosidad();
    porMes[mesN(-1)] = new Error('Mercado Pago respondió 500');
    expect((await historialDeDebitos(hoyAR())).mesesConError).toEqual([mesN(-1)]);
  });

  it('acota el período pedido', async () => {
    await room('r1', 'Z1-001');
    expect((await request(app).get('/m?meses=999')).body.meses).toHaveLength(24);
    expect((await request(app).get('/m?meses=abc')).body.meses).toHaveLength(12);
  });
});
