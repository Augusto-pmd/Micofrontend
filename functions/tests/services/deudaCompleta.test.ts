import { calcularDeuda, tarifaDelMes, sumarMes, EntradaDeuda, TablaTarifas } from '../../src/services/deudaCompleta.service';
import type { MpCharge } from '../../src/services/mercadopago.service';

// Tarifas reales reconstruidas de 11,25 m² y 5 m² (aumentos del 10/07, 01/10 y 01/12 de 2026).
const TABLAS: TablaTarifas[] = [
  { from: '2026-05-29', byM2: { '11.25': 259875, '5.1': 139230, '2': 71400 } },
  { from: '2026-07-10', byM2: { '11.25': 291000, '5': 156000, '2': 80000 } },
  { from: '2026-10-01', byM2: { '11.25': 309000, '5': 166000 } },
  { from: '2026-12-01', byM2: { '11.25': 322000, '5': 173000, '5.1': 173000, '2': 89000 } },
];
const c = (period: string, status: MpCharge['status'], amount = 291000): MpCharge => ({ period, date: `${period}-01T10:00:00.000-04:00`, amount, status });
const base = (x: Partial<EntradaDeuda> = {}): EntradaDeuda => ({
  hoy: '2026-12-02', m2: 11.25, precioFicha: 291000, precioEspecial: false, sub: { status: 'paused' },
  historial: [], pagados: new Set(), linkPendiente: null, tablas: TABLAS, ...x,
});

describe('tarifa de cada mes', () => {
  it('usa la tabla vigente el día 1 del mes', () => {
    expect(tarifaDelMes(TABLAS, 11.25, '2026-07')).toBe(259875); // el aumento fue el 10/07: julio va con la anterior
    expect(tarifaDelMes(TABLAS, 11.25, '2026-08')).toBe(291000);
    expect(tarifaDelMes(TABLAS, 11.25, '2026-10')).toBe(309000);
    expect(tarifaDelMes(TABLAS, 11.25, '2026-12')).toBe(322000);
  });
  it('5,1 y 5 son la misma medida', () => {
    expect(tarifaDelMes(TABLAS, 5, '2026-06')).toBe(139230);
    expect(tarifaDelMes(TABLAS, 5.1, '2026-11')).toBe(166000);
  });
  it('sin dato de ese mes devuelve vacío, no el de otro mes', () => {
    expect(tarifaDelMes(TABLAS, 2, '2026-10')).toBeNull();
    expect(tarifaDelMes(TABLAS, 99, '2026-12')).toBeNull();
    expect(tarifaDelMes(TABLAS, 11.25, '2026-01')).toBeNull();
  });
  it('sumar meses cruza el año', () => { expect(sumarMes('2026-11', 3)).toBe('2027-02'); });
});

describe('deuda completa', () => {
  it('pago pendiente cargado a mano: sin ningún pago registrado, arranca en el mes "debe desde"', () => {
    const r = calcularDeuda(base({ sub: null, inicio: '2026-11', debeDesde: '2026-11', pagados: new Set(['2026-10']) }));
    expect(r.estado).toBe('ok');
    expect(r.meses.map((m) => [m.periodo, m.monto])).toEqual([['2026-11', 309000], ['2026-12', 322000]]);
    expect(r.total).toBe(631000);
    // sin "debe desde" y sin pagos, el sistema no inventa
    expect(calcularDeuda(base({ sub: null, inicio: '2026-11', pagados: new Set(['2026-10']) })).estado).toBe('sin_datos');
    // si hay un pago posterior registrado, manda el pago: debe desde el mes siguiente
    expect(calcularDeuda(base({ sub: null, inicio: '2026-11', debeDesde: '2026-11', pagados: new Set(['2026-11']) })).meses.map((m) => m.periodo)).toEqual(['2026-12']);
  });
  it('caso A1-007: julio pagado por link, agosto rechazado, después el débito quedó pausado', () => {
    const r = calcularDeuda(base({
      historial: [c('2026-07', 'rejected', 259875), c('2026-08', 'rejected', 291000)],
      pagados: new Set(['2026-07']),
      linkPendiente: { periodos: ['2026-08'], sentAt: '2026-08-11T12:00:00Z' },
    }));
    expect(r.meses.map((m) => [m.periodo, m.monto, m.origen])).toEqual([
      ['2026-08', 291000, 'mercado_pago'], ['2026-09', 291000, 'tarifa'], ['2026-10', 309000, 'tarifa'], ['2026-11', 309000, 'tarifa'], ['2026-12', 322000, 'tarifa'],
    ]);
    expect(r.total).toBe(1522000);
    expect(r.meses[0].nota).toContain('link enviado el 11/08');
    expect(r.avisos.join(' ')).toContain('PAUSADO');
  });
  it('al día: no debe nada', () => {
    const r = calcularDeuda(base({ sub: { status: 'authorized' }, historial: [c('2026-11', 'approved'), c('2026-12', 'approved')] }));
    expect(r.meses).toEqual([]);
    expect(r.total).toBe(0);
  });
  it('débito vivo y el mes en curso todavía sin intento: no es deuda', () => {
    const r = calcularDeuda(base({ sub: { status: 'authorized' }, historial: [c('2026-11', 'approved')] }));
    expect(r.meses).toEqual([]);
  });
  it('rechazo del mes en curso con débito vivo: aparece sin tildar y avisa del doble pago', () => {
    const r = calcularDeuda(base({ sub: { status: 'authorized' }, historial: [c('2026-11', 'approved'), c('2026-12', 'rejected', 322000)] }));
    expect(r.meses).toHaveLength(1);
    expect(r.meses[0]).toMatchObject({ periodo: '2026-12', monto: 322000, origen: 'mercado_pago', sugerido: false });
    expect(r.meses[0].nota).toContain('doble pago');
    expect(r.total).toBe(0);
  });
  it('un mes pagado por transferencia o por link en el medio no se cobra', () => {
    const r = calcularDeuda(base({ historial: [c('2026-08', 'approved')], pagados: new Set(['2026-10']) }));
    expect(r.meses.map((m) => m.periodo)).toEqual(['2026-11', '2026-12']);
  });
  it('un rechazo seguido de un cobro aprobado el mismo mes está pago', () => {
    const r = calcularDeuda(base({ sub: { status: 'authorized' }, historial: [c('2026-12', 'approved'), c('2026-12', 'rejected'), c('2026-11', 'approved')] }));
    expect(r.meses).toEqual([]);
  });
  it('precio especial: usa el de la ficha', () => {
    const r = calcularDeuda(base({ precioEspecial: true, precioFicha: 250000, historial: [c('2026-10', 'approved')] }));
    expect(r.meses.map((m) => [m.monto, m.origen])).toEqual([[250000, 'ficha'], [250000, 'ficha']]);
  });
  it('sin tarifa de ese mes: importe vacío y no suma', () => {
    const r = calcularDeuda(base({ m2: 2, historial: [c('2026-09', 'approved', 80000)] }));
    expect(r.meses.map((m) => [m.periodo, m.monto, m.origen])).toEqual([['2026-10', null, 'sin_precio'], ['2026-11', null, 'sin_precio'], ['2026-12', 89000, 'tarifa']]);
    expect(r.total).toBe(89000);
  });
  it('sin débito ni pagos registrados: no calcula', () => {
    const r = calcularDeuda(base({ sub: null }));
    expect(r.estado).toBe('sin_datos');
    expect(r.meses).toEqual([]);
  });
  it('paga por transferencia: debe desde el mes siguiente a la última', () => {
    const r = calcularDeuda(base({ sub: null, pagados: new Set(['2026-09', '2026-10']) }));
    expect(r.meses.map((m) => m.periodo)).toEqual(['2026-11', '2026-12']);
    expect(r.avisos.join(' ')).toContain('no tiene débito automático');
  });
  it('nunca pagó nada: arranca en el primer intento de cobro', () => {
    const r = calcularDeuda(base({ historial: [c('2026-10', 'rejected', 309000)] }));
    expect(r.meses.map((m) => m.periodo)).toEqual(['2026-10', '2026-11', '2026-12']);
  });
  it('deuda de más de un año: muestra 12 meses y avisa', () => {
    const r = calcularDeuda(base({ hoy: '2027-12-02', pagados: new Set(['2026-06']) }));
    expect(r.meses).toHaveLength(12);
    expect(r.meses[0].periodo).toBe('2027-01');
    expect(r.avisos.join(' ')).toContain('últimos 12 meses');
  });
  it('un pago adelantado a futuro no esconde la deuda de hoy', () => {
    const r = calcularDeuda(base({ sub: null, pagados: new Set(['2026-10', '2027-03']) }));
    expect(r.meses.map((m) => m.periodo)).toEqual(['2026-11', '2026-12']);
  });
});
