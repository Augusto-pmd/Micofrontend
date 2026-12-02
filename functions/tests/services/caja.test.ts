import { armarCaja, missingFixed, mesAnterior, pendienteDelMes, Expense } from '../../src/services/caja.service';
import { sumarMes, mesAR, rangoMes, MpPay } from '../../src/services/mpPayments.service';
import { isOwner } from '../../src/middleware/requireOwner';

let n = 0;
const g = (provider: string, month: string, amountNet: number, x: Partial<Expense> = {}): Expense => ({
  id: `g${n++}`, month, date: `${month}-10`, provider, amountNet, type: 'operativo', fixed: false, note: null, createdBy: 't', createdAt: '', ...x,
});
const CTA = { id: '99', nombre: 'CORDIS' };
const pay = (x: Partial<MpPay>): MpPay => ({ id: n++, status: 'approved', operation_type: 'regular_payment', transaction_amount: 100, date_approved: '2026-09-10T12:00:00.000-04:00', collector_id: 99, ...x });

describe('fee', () => {
  it('reproduce septiembre del PDF enviado a Hernán', () => {
    const c = armarCaja({
      month: '2026-09', mp: { cobros: 0, devoluciones: 0 }, transfers: 0,
      expenses: [g('con factura', '2026-09', 1636169.36), g('sin factura', '2026-09', 8677554.34), g('Posanli', '2026-09', 23860.54, { type: 'obra' }), g('SEC', '2026-09', 101714.01, { type: 'no_computa' })],
      close: { month: '2026-09', invoicedNet: 22121872.12, by: 't', at: '' },
    });
    expect(c.resultado).toBe(11808148.42);
    expect(c.fee).toBe(2361629.68);
    expect(c.feeIva).toBe(495942.23);
    expect(c.feeTotal).toBe(2857571.91);
    expect(c.estado).toBe('confirmado');
  });
  it('sin facturado real usa lo cobrado sin IVA y queda estimado', () => {
    const c = armarCaja({ month: '2026-12', mp: { cobros: 1210, devoluciones: 121 }, transfers: 605, expenses: [], close: null });
    expect(c.cobradoTotal).toBe(1694);
    expect(c.ingresosBase).toBe(1400);
    expect(c.fee).toBe(280);
    expect(c.estado).toBe('estimado');
  });
  it('el mes en curso nunca queda confirmado', () => {
    const hoy = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 7);
    const c = armarCaja({ month: hoy, mp: { cobros: 0, devoluciones: 0 }, transfers: 0, expenses: [], close: { month: hoy, invoicedNet: 100, by: 't', at: '' } });
    expect(c.estado).toBe('estimado');
  });
  it('con pérdida el fee es cero', () => {
    const c = armarCaja({ month: '2026-12', mp: { cobros: 121, devoluciones: 0 }, transfers: 0, expenses: [g('x', '2026-12', 500)], close: null });
    expect(c.resultado).toBe(-400);
    expect(c.fee).toBe(0);
  });
  it('obra y no computa no restan; lo anulado tampoco; la nota de crédito suma', () => {
    const c = armarCaja({ month: '2026-12', mp: { cobros: 1210, devoluciones: 0 }, transfers: 0, close: null, expenses: [
      g('a', '2026-12', 300), g('a', '2026-12', -100), g('b', '2026-12', 999, { type: 'obra' }), g('c', '2026-12', 999, { type: 'no_computa' }), g('d', '2026-12', 999, { voidedAt: 'x' }),
    ] });
    expect(c.gastosOperativos).toBe(200);
    expect(c.resultado).toBe(800);
  });
  it('con facturado real pero gastos estimados sigue estimado y muestra la diferencia', () => {
    const c = armarCaja({ month: '2026-12', mp: { cobros: 1210, devoluciones: 0 }, transfers: 0, expenses: [g('Sueldos', '2026-11', 400, { fixed: true })], close: { month: '2026-12', invoicedNet: 1500, by: 't', at: '' } });
    expect(c.estado).toBe('estimado');
    expect(c.diferencia).toBe(500);
    expect(c.resultado).toBe(1100);
  });
});

describe('gastos fijos que faltan', () => {
  it('usa el último mes cargado y desaparece cuando se carga el real', () => {
    const h = [g('Edenor', '2026-09', 10, { fixed: true }), g('Edenor', '2026-10', 30, { fixed: true }), g('Edenor', '2026-10', 5, { fixed: true })];
    expect(missingFixed(h, '2026-12')).toEqual([{ provider: 'Edenor', amountNet: 35, fromMonth: '2026-10' }]);
    expect(missingFixed([...h, g(' EDENOR ', '2026-12', 40)], '2026-12')).toEqual([]);
  });
  it('no estima lo no fijo, lo anulado, lo de obra ni lo de hace más de 6 meses', () => {
    expect(missingFixed([
      g('a', '2026-11', 1), g('b', '2026-11', 1, { fixed: true, voidedAt: 'x' }), g('c', '2026-11', 1, { fixed: true, type: 'obra' }), g('d', '2026-05', 1, { fixed: true }),
      g('e', '2026-10', 1, { fixed: true }), g('e', '2026-11', 1, { fixed: false }),
    ], '2026-12')).toEqual([]);
  });
  it('mes anterior cruza el año', () => { expect(mesAnterior('2027-01')).toBe('2026-12'); });
});

describe('cobros de Mercado Pago', () => {
  it('cada cobro cuenta una vez aunque venga repetido', () => {
    const p = pay({});
    expect(sumarMes('2026-09', [p, p], CTA)).toMatchObject({ cobros: 100, cantidad: 1 });
  });
  it('el último minuto del mes argentino entra en su mes', () => {
    expect(mesAR('2026-10-01T02:59:59.000Z')).toBe('2026-09');
    expect(mesAR('2026-10-01T03:00:00.000Z')).toBe('2026-10');
    expect(rangoMes('2028-02').end).toBe('2028-02-29T23:59:59.999-03:00');
  });
  it('no suma rechazados, transferencias entrantes ni pagos a otra cuenta', () => {
    const r = sumarMes('2026-09', [pay({ status: 'rejected' }), pay({ status: 'in_process' }), pay({ operation_type: 'money_transfer' }), pay({ operation_type: 'account_fund' }), pay({ collector_id: 5 })], CTA);
    expect(r.cobros).toBe(0);
    expect(r.otros).toEqual({ cantidad: 3, total: 300 });
  });
  it('la devolución resta en el mes en que ocurre', () => {
    const p = pay({ status: 'refunded', transaction_amount_refunded: 100, refunds: [{ amount: 100, date_created: '2026-10-03T10:00:00.000-04:00' }] });
    expect(sumarMes('2026-09', [p], CTA)).toMatchObject({ cobros: 100, devoluciones: 0 });
    expect(sumarMes('2026-10', [p], CTA)).toMatchObject({ cobros: 0, devoluciones: 100 });
  });
  it('contracargo y devolución sin detalle usan la fecha del último cambio', () => {
    expect(sumarMes('2026-10', [pay({ status: 'charged_back', date_last_updated: '2026-10-05T00:00:00.000-03:00' })], CTA).devoluciones).toBe(100);
    expect(sumarMes('2026-10', [pay({ transaction_amount_refunded: 40, date_last_updated: '2026-10-05T00:00:00.000-03:00' })], CTA).devoluciones).toBe(40);
  });
  it('informa las comisiones sin restarlas', () => {
    expect(sumarMes('2026-09', [pay({ fee_details: [{ amount: 6, fee_payer: 'collector' }, { amount: 9, fee_payer: 'payer' }] })], CTA)).toMatchObject({ cobros: 100, comisiones: 6 });
  });
});

describe('lo que falta debitar en el mes en curso', () => {
  const s = (amount: number, nextPaymentDate: string, status = 'authorized') => ({ status, amount, nextPaymentDate });
  it('cuenta las autorizadas con próximo débito dentro del mes; las ya cobradas (próximo débito el mes que viene) no', () => {
    const r = pendienteDelMes('2026-12', [s(100, '2026-12-05T10:00:00.000-04:00'), s(200, '2026-12-20T10:00:00.000-04:00'), s(300, '2027-01-01T10:00:00.000-04:00'), s(999, '2026-12-09T10:00:00.000-04:00', 'pending'), s(999, '2026-12-09T10:00:00.000-04:00', 'paused')]);
    expect(r).toEqual({ suscripciones: 3, mensual: 600, faltan: { cantidad: 2, total: 300, proximo: '2026-12-05' } });
  });
  it('el mes se mide en hora argentina', () => {
    expect(pendienteDelMes('2026-12', [s(100, '2027-01-01T02:00:00.000Z')]).faltan).toEqual({ cantidad: 1, total: 100, proximo: '2026-12-31' });
  });
  it('si Mercado Pago no informa la fecha de próximo débito, no estima', () => {
    expect(pendienteDelMes('2026-12', [s(100, ''), s(200, '')])).toEqual({ suscripciones: 2, mensual: 300, faltan: null });
    expect(pendienteDelMes('2026-12', [])).toEqual({ suscripciones: 0, mensual: 0, faltan: null });
  });
  it('todo cobrado: faltan cero', () => {
    expect(pendienteDelMes('2026-12', [s(100, '2027-01-05T10:00:00.000-04:00')]).faltan).toEqual({ cantidad: 0, total: 0, proximo: null });
  });
});

describe('quién ve la caja', () => {
  it.each([
    ['am@micontainer.com', true, true], ['GF@micontainer.com', true, true], ['augustomn29@gmail.com', true, true],
    ['am@micontainer.com', false, false], ['comercial@micontainer.com', true, false], ['administracion@micontainer.com', true, false],
    ['l.lanzalot@pmdarquitectura.com', true, false], ['', true, false],
  ])('%s (verificado: %s) → %s', (e, v, ok) => { expect(isOwner(e, v)).toBe(ok); });
});
