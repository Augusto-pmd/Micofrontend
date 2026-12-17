import { aIntento, armarCuotas, armarEstudio, EntradaEstudio, MpPago, RoomEst } from '../../src/services/morosidad.service';

// Datos INVENTADOS. Ningún nombre, mail ni baulera de un cliente real.
const CTA = { id: '99', nombre: 'CORDIS' };
let n = 1;
const pago = (x: Partial<MpPago>): MpPago => ({
  id: n++, status: 'approved', operation_type: 'recurring_payment', transaction_amount: 100000, collector_id: 99,
  date_created: '2026-09-01T09:00:00.000-04:00', date_approved: '2026-09-01T09:00:05.000-04:00',
  external_reference: 'MiContainer Baulera Z1-001', payer: { id: 500, email: 'uno@prueba.test' },
  point_of_interaction: { type: 'SUBSCRIPTIONS', transaction_data: { subscription_id: 'sub-1' } }, ...x,
});
const ok = (dia: string, x: Partial<MpPago> = {}) => pago({ date_created: `${dia}T09:00:00.000-03:00`, date_approved: `${dia}T09:00:05.000-03:00`, ...x });
const rech = (dia: string, x: Partial<MpPago> = {}) => pago({ status: 'rejected', status_detail: 'cc_rejected_insufficient_amount', date_created: `${dia}T09:00:00.000-03:00`, date_approved: null, ...x });
const room = (space: string, x: Partial<RoomEst> = {}): RoomEst => ({ id: `r-${space}`, space, status: 'occupied', price: 100000, tenantEmail: '', currentTenant: 'Cliente de prueba', reservationId: '', assignedAt: '2026-01-10T12:00:00.000Z', ...x });
const entrada = (x: Partial<EntradaEstudio>): EntradaEstudio => ({
  hoy: '2026-12-16', meses: ['2026-09', '2026-10', '2026-11', '2026-12'], mesesConError: [], pagos: [], cuenta: CTA,
  deudas: [], transferencias: [], reservas: [], rooms: [room('Z1-001')], ...x,
});
const z2 = { external_reference: 'MiContainer Baulera Z1-002', payer: { id: 501, email: 'dos@prueba.test' }, point_of_interaction: { type: 'SUBSCRIPTIONS', transaction_data: { subscription_id: 'sub-2' } } };
const mesDe = (e: ReturnType<typeof armarEstudio>, m: string) => e.meses.find((x) => x.mes === m)!;

describe('qué pago es un intento de débito', () => {
  it('un débito de suscripción a esta cuenta se toma, con su baulera y su suscripción', () => {
    const i = aIntento(rech('2026-09-01'), '99')!;
    expect(i).toMatchObject({ estado: 'rechazado', baulera: 'Z11', subId: 'sub-1', monto: 100000, motivo: 'cc_rejected_insufficient_amount' });
  });
  it('un link de pago, un pago a otra cuenta o un pago hecho por la cuenta NO son débitos', () => {
    expect(aIntento(pago({ operation_type: 'regular_payment', point_of_interaction: { type: 'CHECKOUT' }, external_reference: 'DEUDA abc' }), '99')).toBeNull();
    expect(aIntento(pago({ collector_id: 12345 }), '99')).toBeNull();
    expect(aIntento(pago({ operation_type: 'money_transfer', point_of_interaction: undefined }), '99')).toBeNull();
  });
  it('sin el dato de suscripción igual se toma si la operación es un débito recurrente', () => {
    const i = aIntento(pago({ point_of_interaction: undefined, metadata: { preapproval_id: 'sub-9' } }), '99')!;
    expect(i.subId).toBe('sub-9');
  });
  it('un contracargo cuenta como no pagado; una devolución, como pagado', () => {
    expect(aIntento(pago({ status: 'charged_back' }), '99')!.estado).toBe('rechazado');
    expect(aIntento(pago({ status: 'refunded' }), '99')!.estado).toBe('aprobado');
  });
});

describe('cómo se arman las cuotas', () => {
  const cuotas = (ps: MpPago[]) => armarCuotas(ps.map((p) => aIntento(p, '99')!).filter(Boolean));
  it('un débito aprobado es una cuota pagada al primer intento', () => {
    const c = cuotas([ok('2026-09-01')]);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ mes: '2026-09', rechazos: 0, via: 'debito' });
    expect(c[0].pagada).toBeTruthy();
  });
  it('rechazos y un reintento aprobado son UNA cuota pagada con atraso', () => {
    const c = cuotas([rech('2026-09-01'), rech('2026-09-04'), ok('2026-09-08')]);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ mes: '2026-09', rechazos: 2, intentos: 3, motivo: 'cc_rejected_insufficient_amount' });
    expect(c[0].pagada!.slice(0, 10)).toBe('2026-09-08');
  });
  it('un mes que nunca se cobró y el siguiente que sí son DOS cuotas', () => {
    const c = cuotas([rech('2026-10-01'), rech('2026-10-04'), rech('2026-10-06'), ok('2026-11-01')]);
    expect(c.map((x) => [x.mes, !!x.pagada])).toEqual([['2026-10', false], ['2026-11', true]]);
  });
  it('si el débito es a fin de mes, el reintento del mes siguiente sigue siendo la misma cuota', () => {
    const c = cuotas([rech('2026-08-28'), ok('2026-09-02')]);
    expect(c).toHaveLength(1);
    expect(c[0].mes).toBe('2026-08');
  });
  it('une los pagos de una misma suscripción aunque solo algunos traigan la baulera', () => {
    const c = cuotas([rech('2026-09-01', { external_reference: null }), ok('2026-09-05')]);
    expect(c).toHaveLength(1);
    expect(c[0].baulera).toBe('Z11');
  });
  it('dos bauleras del mismo pagador no se mezclan', () => {
    const c = cuotas([ok('2026-09-01'), ok('2026-09-01', z2)]);
    expect(c).toHaveLength(2);
  });
});

describe('el estudio', () => {
  it('cuenta por mes: al primer intento, con atraso y sin pagar', () => {
    const e = armarEstudio(entrada({
      rooms: [room('Z1-001'), room('Z1-002')],
      pagos: [
        ok('2026-09-01'), ok('2026-10-01'), ok('2026-11-01'),
        rech('2026-09-01', z2), ok('2026-09-06', z2),                       // septiembre: con atraso, 5 días
        rech('2026-10-01', z2), rech('2026-10-05', z2),                     // octubre: nunca entró
        rech('2026-11-01', z2),                                             // noviembre: pagó el mes siguiente, con un link
      ],
      deudas: [{ id: 'd9', tipo: 'mes_adeudado', status: 'paid', bauleraCodigo: 'Z1-002', reservationId: '', email: '', periodo: '2026-11', periodos: [], paidAt: '2026-12-03T15:00:00.000Z' }],
    }));
    expect(mesDe(e, '2026-09')).toMatchObject({ cuotas: 2, primerIntento: 1, atrasoMismoMes: 1, sinPagar: 0, pctNoATermino: 50 });
    expect(mesDe(e, '2026-10')).toMatchObject({ cuotas: 2, primerIntento: 1, sinPagar: 1, enMora: 1, montoSinPagar: 100000, pctSinCobrar: 50 });
    expect(mesDe(e, '2026-11')).toMatchObject({ cuotas: 2, primerIntento: 1, atrasoMesSiguiente: 1, sinPagar: 0 });
    expect(e.totales).toMatchObject({ cuotas: 6, primerIntento: 3, conAtraso: 2, sinPagar: 1, pctNoATermino: 50, pctRecuperado: 66.7 });
  });
  it('mide cuántos días tardan en pagar los que pagan con atraso', () => {
    const e = armarEstudio(entrada({ pagos: [rech('2026-09-01'), ok('2026-09-06'), rech('2026-10-01'), ok('2026-10-21'), rech('2026-11-01'), ok('2026-11-03')] }));
    expect(e.demoras).toMatchObject({ casos: 3, mediana: 5 });
    expect(e.demoras.tramos.map((t) => t.n)).toEqual([1, 1, 1, 0, 0]); // 2 días, 5 días, 20 días
  });
  it('un link de deuda pagado cuenta como pago de esa cuota', () => {
    const e = armarEstudio(entrada({
      pagos: [rech('2026-10-01')],
      deudas: [{ id: 'd1', tipo: 'mes_adeudado', status: 'paid', bauleraCodigo: 'Z1-001', reservationId: '', email: '', periodo: '2026-10', periodos: [], paidAt: '2026-10-20T15:00:00.000Z' }],
    }));
    expect(mesDe(e, '2026-10')).toMatchObject({ cuotas: 1, sinPagar: 0, atrasoMismoMes: 1 });
    expect(e.demoras.mediana).toBe(19);
    expect(e.totales.porLink).toBe(1);
  });
  it('un link de proporcional, uno sin pagar o de otra baulera NO apaga la cuota', () => {
    const d = { id: 'd', tipo: 'mes_adeudado', status: 'paid', bauleraCodigo: 'Z1-001', reservationId: '', email: '', periodo: '2026-10', periodos: [] as string[], paidAt: '2026-10-20T15:00:00.000Z' };
    const e = armarEstudio(entrada({ pagos: [rech('2026-10-01')], deudas: [{ ...d, id: 'a', tipo: 'proporcional' }, { ...d, id: 'b', status: 'pending', paidAt: null }, { ...d, id: 'c', bauleraCodigo: 'Z1-009' }] }));
    expect(mesDe(e, '2026-10').sinPagar).toBe(1);
  });
  it('una transferencia cargada para ese mes cuenta como pago', () => {
    const e = armarEstudio(entrada({ pagos: [rech('2026-10-01')], transferencias: [{ bauleraCodigo: 'Z1-001', periods: ['2026-10'], paidOn: '2026-10-09' }] }));
    expect(mesDe(e, '2026-10')).toMatchObject({ sinPagar: 0, atrasoMismoMes: 1 });
    expect(e.totales.porTransferencia).toBe(1);
  });
  it('una baulera con pago pendiente suma los meses que debe aunque Mercado Pago ya no intente cobrar', () => {
    const e = armarEstudio(entrada({
      rooms: [room('Z1-001', { pagoPendiente: true, pagoPendienteDesde: '2026-11-01', price: '250000' })],
      pagos: [ok('2026-09-01'), ok('2026-10-01')],
    }));
    expect(mesDe(e, '2026-11')).toMatchObject({ cuotas: 1, sinPagar: 1, montoSinPagar: 250000 });
    expect(mesDe(e, '2026-12')).toMatchObject({ cuotas: 1, sinPagar: 1 });
    expect(e.abierta.casos.filter((c) => c.sinDebito)).toHaveLength(2);
    expect(e.calidad.cuotasSinDebito).toBe(2);
  });
  it('si ese mes ya tiene un intento de débito, no lo duplica', () => {
    const e = armarEstudio(entrada({ rooms: [room('Z1-001', { pagoPendiente: true, pagoPendienteDesde: '2026-11-01' })], pagos: [ok('2026-10-01'), rech('2026-11-01')] }));
    expect(mesDe(e, '2026-11').cuotas).toBe(1);
  });
  it('clasifica lo impago: en reintento, en mora o incobrable', () => {
    const e = armarEstudio(entrada({
      hoy: '2026-12-10',
      rooms: [room('Z1-001'), room('Z1-002'), room('Z1-003', { status: 'available' }), room('Z1-004', { assignedAt: '2026-11-20T12:00:00.000Z', tenantEmail: 'nuevo@prueba.test' })],
      pagos: [
        ok('2026-08-01'), rech('2026-12-01'),                                                                                        // 9 días: Mercado Pago sigue reintentando
        ok('2026-08-01', z2), rech('2026-11-01', z2),                                                                                 // 39 días y sigue adentro: en mora
        ok('2026-08-01', { external_reference: 'MiContainer Baulera Z1-003', point_of_interaction: { type: 'SUBSCRIPTIONS', transaction_data: { subscription_id: 'sub-3' } } }),
        rech('2026-11-01', { external_reference: 'MiContainer Baulera Z1-003', point_of_interaction: { type: 'SUBSCRIPTIONS', transaction_data: { subscription_id: 'sub-3' } } }), // la baulera hoy está libre: se fue
        ok('2026-08-01', { external_reference: 'MiContainer Baulera Z1-004', payer: { id: 7, email: 'viejo@prueba.test' }, point_of_interaction: { type: 'SUBSCRIPTIONS', transaction_data: { subscription_id: 'sub-4' } } }),
        rech('2026-10-01', { external_reference: 'MiContainer Baulera Z1-004', payer: { id: 7, email: 'viejo@prueba.test' }, point_of_interaction: { type: 'SUBSCRIPTIONS', transaction_data: { subscription_id: 'sub-4' } } }), // se realquiló después: se fue
      ],
    }));
    const estados = Object.fromEntries(e.abierta.casos.map((c) => [c.baulera, c.estado]));
    expect(estados).toEqual({ 'Z1-001': 'en_reintento', 'Z1-002': 'en_mora', 'Z1-003': 'incobrable', 'Z1-004': 'incobrable' });
    expect(e.abierta).toMatchObject({ cantidad: 4, total: 400000, incobrable: 200000 });
  });
  it('con más de 90 días es incobrable aunque siga adentro', () => {
    const e = armarEstudio(entrada({ meses: ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12'], pagos: [ok('2026-07-01'), rech('2026-08-01')] }));
    expect(e.abierta.casos[0]).toMatchObject({ estado: 'incobrable', dias: 137 });
  });
  it('una venta que nunca se concretó no cuenta como mora', () => {
    const e = armarEstudio(entrada({
      rooms: [room('Z1-001'), room('Z1-005', { status: 'available' })],
      pagos: [ok('2026-10-01'), rech('2026-10-12', { external_reference: 'MiContainer Baulera Z1-005', payer: { id: 9 }, point_of_interaction: { type: 'SUBSCRIPTIONS', transaction_data: { subscription_id: 'sub-5' } } })],
    }));
    expect(mesDe(e, '2026-10')).toMatchObject({ cuotas: 1, sinPagar: 0 });
    expect(e.calidad.altasNoConcretadas).toBe(1);
  });
  it('el mes en curso sale marcado como parcial y no entra en los totales', () => {
    const e = armarEstudio(entrada({ pagos: [ok('2026-11-01'), ok('2026-12-01')] }));
    expect(mesDe(e, '2026-12').parcial).toBe(true);
    expect(e.totales.cuotas).toBe(1);
  });
  it('lo anterior al período pedido se usa para entender pero no se informa', () => {
    const e = armarEstudio(entrada({ meses: ['2026-10', '2026-11'], hoy: '2026-12-16', pagos: [rech('2026-09-28'), ok('2026-10-02'), ok('2026-10-28')] }));
    expect(e.meses.map((m) => m.mes)).toEqual(['2026-10', '2026-11']);
    expect(mesDe(e, '2026-10').cuotas).toBe(1); // la de fines de septiembre es de septiembre
  });
  it('informa la ocupación de hoy', () => {
    const e = armarEstudio(entrada({ rooms: [room('Z1-001'), room('Z1-002'), room('Z1-003', { status: 'available' }), room('Z1-004', { status: 'blocked' }), room('Z1-005', { pagoPendiente: true, pagoPendienteDesde: '2026-12-01' })] }));
    expect(e.ocupacion).toMatchObject({ ocupadas: 3, habilitadas: 4, bloqueadas: 1, total: 5, pct: 75, pagoPendiente: 1 });
  });
  it('dice si los que no pagan a término son siempre los mismos', () => {
    const e = armarEstudio(entrada({
      rooms: [room('Z1-001'), room('Z1-002')],
      pagos: [ok('2026-09-01'), ok('2026-10-01'), ok('2026-11-01'), rech('2026-09-01', z2), ok('2026-09-03', z2), rech('2026-10-01', z2), ok('2026-10-03', z2), ok('2026-11-01', z2)],
    }));
    expect(e.reincidencia).toMatchObject({ clientes: 2, conAtraso: 1, reincidentes: 1, pctDeLosAtrasos: 100 });
  });
  it('agrupa los motivos de rechazo en castellano', () => {
    const e = armarEstudio(entrada({ pagos: [rech('2026-09-01'), ok('2026-09-03'), rech('2026-10-01', { status_detail: 'cc_rejected_card_disabled' }), ok('2026-10-03')] }));
    expect(e.motivos).toEqual([{ motivo: 'Fondos insuficientes', n: 1 }, { motivo: 'Tarjeta inhabilitada', n: 1 }]);
  });
  it('avisa qué meses no se pudieron leer y cómo se vinculó cada débito', () => {
    const e = armarEstudio(entrada({ mesesConError: ['2026-10'], pagos: [ok('2026-09-01'), ok('2026-11-01', { external_reference: null, description: '', point_of_interaction: undefined, payer: { id: 77 } })] }));
    expect(mesDe(e, '2026-10').error).toBe(true);
    expect(e.calidad).toMatchObject({ mesesConError: ['2026-10'], debitos: 2, vinculo: { baulera: 1, suscripcion: 0, pagador: 1, ninguno: 0 } });
    expect(e.totales.cuotas).toBe(2);
  });
});

// Casos hallados al leer Mercado Pago real (17/12/2026): tres formas de pagar que no son el débito
// automático y que el estudio daba por impagas.
describe('pagos que no son el débito automático', () => {
  const manual = (dia: string, x: Partial<MpPago> = {}) => ok(dia, { operation_type: 'regular_payment', point_of_interaction: undefined, metadata: { preapproval_id: 'sub-1' }, ...x });
  const aMano = (dia: string, x: Partial<MpPago> = {}) => ok(dia, { operation_type: 'regular_payment', point_of_interaction: { type: 'CHECKOUT' }, external_reference: null, description: 'Mes baulera Z1-001', payer: { id: 900 }, ...x });
  const deuda = (x: Record<string, unknown> = {}) => ({ id: 'd1', tipo: 'mes_adeudado', status: 'paid', bauleraCodigo: 'Z1-001', reservationId: '', email: '', periodo: '2026-11', periodos: [] as string[], paidAt: '2026-11-18T15:00:00.000Z', ...x });

  it('el pago manual de la suscripción (otro tipo de operación, misma suscripción) paga la cuota', () => {
    expect(aIntento(manual('2026-10-08'), '99')).toMatchObject({ estado: 'aprobado', subId: 'sub-1', baulera: 'Z11' });
    const e = armarEstudio(entrada({ pagos: [rech('2026-10-03'), rech('2026-10-06'), manual('2026-10-08')] }));
    expect(mesDe(e, '2026-10')).toMatchObject({ cuotas: 1, sinPagar: 0, atrasoMismoMes: 1 });
    expect(e.abierta.cantidad).toBe(0);
  });
  it('un pago común sin suscripción sigue sin ser un débito', () => {
    expect(aIntento(aMano('2026-10-08'), '99')).toBeNull();
  });

  it('un link de deuda cargado en el mes siguiente paga la cuota debitada a fin de mes', () => {
    const e = armarEstudio(entrada({ pagos: [rech('2026-10-31'), rech('2026-11-01'), rech('2026-11-03')], deudas: [deuda()] }));
    expect(mesDe(e, '2026-10')).toMatchObject({ cuotas: 1, sinPagar: 0 });
    expect(e.totales.porLink).toBe(1);
  });
  it('el link del mes anterior no paga la cuota debitada a principio de mes (caso real: había otro link pendiente por ese mes)', () => {
    const e = armarEstudio(entrada({ pagos: [ok('2026-10-01'), rech('2026-12-01'), rech('2026-12-04')], deudas: [deuda({ periodo: '2026-11', paidAt: '2026-12-01T12:27:00.000Z' })] }));
    expect(mesDe(e, '2026-12').sinPagar).toBe(1);
  });
  it('ni el del mes siguiente si es por otro importe', () => {
    const e = armarEstudio(entrada({ pagos: [rech('2026-10-31')], deudas: [deuda({ monto: 80000 })] }));
    expect(mesDe(e, '2026-10').sinPagar).toBe(1);
    const igual = armarEstudio(entrada({ pagos: [rech('2026-10-31')], deudas: [deuda({ monto: 100000 })] }));
    expect(mesDe(igual, '2026-10').sinPagar).toBe(0);
  });
  it('ese link no paga dos cuotas, ni una que no sea de fin de mes', () => {
    const dos = armarEstudio(entrada({ pagos: [rech('2026-10-31'), rech('2026-11-30')], deudas: [deuda()] }));
    expect(dos.abierta.cantidad).toBe(1);
    const medio = armarEstudio(entrada({ pagos: [rech('2026-10-15')], deudas: [deuda()] }));
    expect(mesDe(medio, '2026-10').sinPagar).toBe(1);
  });
  it('el link del mismo mes se usa antes que el del mes de al lado', () => {
    const e = armarEstudio(entrada({ pagos: [rech('2026-10-31'), rech('2026-11-28')], deudas: [deuda({ id: 'a', periodo: '2026-11', paidAt: '2026-12-02T15:00:00.000Z' })] }));
    expect(mesDe(e, '2026-11').sinPagar).toBe(0);
    expect(mesDe(e, '2026-10').sinPagar).toBe(1);
  });

  it('un link armado a mano por el mismo importe y con la baulera en la descripción paga la cuota', () => {
    const e = armarEstudio(entrada({ pagos: [rech('2026-09-18'), rech('2026-09-22'), aMano('2026-10-25')] }));
    expect(mesDe(e, '2026-09')).toMatchObject({ cuotas: 1, sinPagar: 0, atrasoMesSiguiente: 1 });
    expect(e.totales.porOtroPago).toBe(1);
    expect(e.demoras.mediana).toBe(37);
  });
  it('no lo toma si el importe es otro, si es de otra baulera, si es anterior o si fue devuelto', () => {
    const sin = (p: MpPago) => mesDe(armarEstudio(entrada({ pagos: [rech('2026-10-01'), p] })), '2026-10').sinPagar;
    expect(sin(aMano('2026-10-20', { transaction_amount: 60000 }))).toBe(1);
    expect(sin(aMano('2026-10-20', { description: 'Mes baulera Z1-009' }))).toBe(1);
    expect(sin(aMano('2026-09-20'))).toBe(1);
    expect(sin(aMano('2026-10-20', { status: 'refunded' }))).toBe(1);
    expect(sin(aMano('2026-10-20'))).toBe(0);
  });
  it('un mismo pago a mano no paga dos cuotas', () => {
    const e = armarEstudio(entrada({ pagos: [rech('2026-09-01'), rech('2026-10-01'), aMano('2026-10-20')] }));
    expect(e.abierta.cantidad).toBe(1);
    expect(mesDe(e, '2026-09').sinPagar).toBe(0);
  });
  it('el pago de alta de un ocupante nuevo no paga la deuda del anterior', () => {
    const e = armarEstudio(entrada({
      rooms: [room('Z1-001', { assignedAt: '2026-11-20T12:00:00.000Z', tenantEmail: 'nuevo@prueba.test' })],
      pagos: [ok('2026-09-01'), rech('2026-10-01'), aMano('2026-11-19')],
    }));
    expect(mesDe(e, '2026-10')).toMatchObject({ sinPagar: 1, incobrable: 1 });
  });
});

describe('débito cortado: Mercado Pago dejó de intentar y la baulera sigue ocupada', () => {
  it('avisa la baulera, desde cuándo y cuántos meses quedaron sin débito', () => {
    const e = armarEstudio(entrada({ rooms: [room('Z1-001', { price: 120000 })], pagos: [ok('2026-08-01'), rech('2026-09-01'), rech('2026-09-04'), rech('2026-10-01'), rech('2026-10-04')] }));
    expect(e.abierta.debitoCortado).toEqual([{ baulera: 'Z1-001', desde: '2026-10', mesesSinDebito: 2, estimado: 240000 }]);
  });
  it('no avisa si la última cuota se pagó, si es reciente, si ya tiene pago pendiente o si el cliente se fue', () => {
    const cortado = (x: Partial<EntradaEstudio>) => armarEstudio(entrada(x)).abierta.debitoCortado;
    expect(cortado({ pagos: [rech('2026-10-01'), ok('2026-10-05')] })).toEqual([]);
    expect(cortado({ pagos: [ok('2026-11-01'), rech('2026-12-01')] })).toEqual([]);
    expect(cortado({ rooms: [room('Z1-001', { pagoPendiente: true, pagoPendienteDesde: '2026-10-01' })], pagos: [ok('2026-09-01'), rech('2026-10-01')] })).toEqual([]);
    expect(cortado({ rooms: [room('Z1-001', { status: 'available' })], pagos: [ok('2026-09-01'), rech('2026-10-01')] })).toEqual([]);
  });
  it('el mes en curso cuenta recién cuando pasó el día del débito', () => {
    const e = armarEstudio(entrada({ hoy: '2026-12-16', pagos: [ok('2026-09-20'), rech('2026-10-20')] }));
    expect(e.abierta.debitoCortado).toEqual([{ baulera: 'Z1-001', desde: '2026-10', mesesSinDebito: 1, estimado: 100000 }]);
  });
});
