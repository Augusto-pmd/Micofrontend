import { db } from '../src/config/firebase';
import {
  registerTransfer, voidTransfer, listRoomTransfers, transfersOfMonth, transferPeriodsByBaulera,
  roomsMissingTransfer, mesesDesde, esFecha, hoyAR, TransferInput,
} from '../src/services/transfer.service';

jest.setTimeout(30000);

const room = (id: string, x: Record<string, unknown> = {}) => db.collection('storageRooms').doc(id).set({
  space: 'A1-001', status: 'occupied', areaM2: 5, currentTenant: 'Cliente Prueba', reservationId: null, price: 100, ...x,
});
const base = (x: Partial<TransferInput> = {}): TransferInput => ({
  roomId: 'r1', amount: 100, paidOn: '2026-11-05', periods: ['2026-11'], actor: 'op@test', markRoom: true, ...x,
});

beforeEach(async () => {
  for (const c of ['storageRooms', 'payments', 'transferMonths']) {
    const s = await db.collection(c).get();
    await Promise.all(s.docs.map((d) => d.ref.delete()));
  }
  await room('r1');
});

describe('transferencias', () => {
  it('guarda el importe entero, una sola vez, aunque cubra varios meses', async () => {
    await registerTransfer(base({ amount: 1200, periods: mesesDesde('2026-11', 12) }));
    const ts = await transfersOfMonth('2026-11');
    expect(ts).toHaveLength(1);
    expect(ts[0].amount).toBe(1200);
    expect(ts[0].periods).toContain('2027-10');
    expect(await transfersOfMonth('2026-12')).toHaveLength(0);
    expect((await db.collection('storageRooms').doc('r1').get()).data()?.['paymentMethod']).toBe('transferencia');
  });

  it('no deja cargar dos veces el mismo mes', async () => {
    await registerTransfer(base());
    await expect(registerTransfer(base({ paidOn: '2026-11-06' }))).rejects.toMatchObject({ code: 'mes_duplicado' });
    expect(await listRoomTransfers('r1')).toHaveLength(1);
  });

  it('dos operadores a la vez: entra una sola', async () => {
    const r = await Promise.allSettled([registerTransfer(base()), registerTransfer(base()), registerTransfer(base())]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await listRoomTransfers('r1')).toHaveLength(1);
  });

  it('si un mes choca, no guarda nada (todo o nada)', async () => {
    await registerTransfer(base({ periods: ['2026-12'], paidOn: '2026-11-20' }));
    await expect(registerTransfer(base({ periods: ['2026-11', '2026-12'] }))).rejects.toMatchObject({ code: 'mes_duplicado' });
    await registerTransfer(base({ periods: ['2026-11'] }));
    expect(await listRoomTransfers('r1')).toHaveLength(2);
  });

  it('anular deja rastro, no suma y permite volver a cargar', async () => {
    const t = await registerTransfer(base());
    const v = await voidTransfer(t.id, 'jefe@test', 'importe mal');
    expect(v).toMatchObject({ status: 'cancelled', voidedBy: 'jefe@test', voidReason: 'importe mal' });
    expect(await transfersOfMonth('2026-11')).toHaveLength(0);
    const t2 = await registerTransfer(base({ amount: 150 }));
    await voidTransfer(t.id, 'otro@test', 'de nuevo'); // anular dos veces no suelta el mes de la nueva
    await expect(registerTransfer(base())).rejects.toMatchObject({ code: 'mes_duplicado' });
    expect((await transfersOfMonth('2026-11')).map((x) => x.id)).toEqual([t2.id]);
    expect(await listRoomTransfers('r1')).toHaveLength(2);
  });

  it('si se re-alquila en el mismo mes, el inquilino nuevo puede pagar y no hereda los meses', async () => {
    await room('r1', { reservationId: 'MC-1' });
    await registerTransfer(base());
    await room('r1', { reservationId: 'MC-2', paymentMethod: 'transferencia' });
    expect((await transferPeriodsByBaulera()).size).toBe(0);
    expect(await roomsMissingTransfer('2026-11')).toHaveLength(1);
    await registerTransfer(base({ paidOn: '2026-11-25' }));
    expect(await roomsMissingTransfer('2026-11')).toHaveLength(0);
  });

  it('venta nueva: acepta una baulera en hold; sin venta, exige que esté ocupada', async () => {
    await room('r1', { status: 'reserved' });
    await expect(registerTransfer(base())).rejects.toMatchObject({ code: 'no_ocupada' });
    const t = await registerTransfer(base({ reservationId: 'MC-9' }));
    expect(t.occupancy).toBe('MC-9');
  });

  it('avisa quién falta y cuál fue su último mes', async () => {
    await registerTransfer(base());
    expect(await roomsMissingTransfer('2026-11')).toEqual([]);
    expect(await roomsMissingTransfer('2026-12')).toEqual([{ roomId: 'r1', baulera: 'A1-001', cliente: 'Cliente Prueba', ultimoMes: '2026-11' }]);
  });

  it.each([
    ['importe cero', { amount: 0 }], ['importe negativo', { amount: -5 }], ['importe no numérico', { amount: NaN }],
    ['fecha inexistente', { paidOn: '2026-02-30' }], ['fecha futura', { paidOn: '2099-01-01' }],
    ['sin meses', { periods: [] }], ['mes inválido', { periods: ['2026-13'] }], ['mes repetido', { periods: ['2026-11', '2026-11'] }],
  ])('rechaza %s', async (_n, x) => {
    await expect(registerTransfer(base(x as Partial<TransferInput>))).rejects.toMatchObject({ code: 'invalido' });
    expect(await listRoomTransfers('r1')).toHaveLength(0);
  });

  it('fechas en hora argentina', () => {
    expect(hoyAR(new Date('2026-12-01T02:59:00Z'))).toBe('2026-11-30');
    expect(hoyAR(new Date('2026-12-01T03:00:00Z'))).toBe('2026-12-01');
    expect(esFecha('2026-11-05')).toBe(true);
    expect(mesesDesde('2026-11', 3)).toEqual(['2026-11', '2026-12', '2027-01']);
  });
});
