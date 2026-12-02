import { Timestamp } from 'firebase-admin/firestore';

process.env['FUNCTIONS_EMULATOR'] = 'true';

let subs: Array<Record<string, string>> | Error = [];
let planes: Array<Record<string, string>> = [];
const llamadas: string[] = [];
let fallaPlan = false;
jest.mock('../src/services/mercadopago.service', () => ({
  ...jest.requireActual('../src/services/mercadopago.service'),
  searchSubscriptionsCached: jest.fn(async () => { if (subs instanceof Error) throw subs; return subs; }),
  searchPlans: jest.fn(async () => planes),
  invalidatePlansCache: jest.fn(),
  cancelPlan: jest.fn(async (id: string) => { llamadas.push('plan:' + id); if (fallaPlan) throw new Error('MP plan cancel 500'); }),
  expirePreference: jest.fn(async (id: string) => { llamadas.push('pref:' + id); }),
  cancelSubscription: jest.fn(async (id: string) => { llamadas.push('sub:' + id); }),
  getSubscriptionStatus: jest.fn(async () => 'cancelled'),
}));

import { db } from '../src/config/firebase';
import { vencerLinks, venceLink, HORAS_LINK } from '../src/services/vencimientoLinks.service';

jest.setTimeout(30000);
const AHORA = Date.parse('2026-12-02T16:00:00Z');
const hace = (h: number) => Timestamp.fromMillis(AHORA - h * 3600_000);
const room = async (id = 'r1') => (await db.collection('storageRooms').doc(id).get()).data() as Record<string, unknown>;
const res = async (id = 'MC-1') => (await db.collection('reservations').doc(id).get()).data() as Record<string, unknown>;
async function venta(horas: number, x: Record<string, unknown> = {}, r: Record<string, unknown> = {}) {
  await db.collection('storageRooms').doc('r1').set({ space: 'A1-010', status: 'reserved', areaM2: 9, heldByReservationId: 'MC-1', holdIndefinido: true, heldUntil: null, ...r });
  await db.collection('reservations').doc('MC-1').set({ id: 'MC-1', status: 'pending_payment', mpSubscriptionStatus: 'pending', storageRoomId: 'r1', bauleraCodigo: 'A1-010', paymentMode: 'plan', mpPlanId: 'plan-1', customerName: 'Prueba', sucursalId: 'nordelta', createdAt: hace(horas), ...x });
}

beforeEach(async () => {
  subs = []; planes = []; llamadas.length = 0; fallaPlan = false;
  for (const c of ['storageRooms', 'reservations', 'audit_log']) { const s = await db.collection(c).get(); await Promise.all(s.docs.map((d) => d.ref.delete())); }
});

describe('links de venta: tope de 48 horas', () => {
  it('a las 48 h sin pagar: mata el link, cancela la venta y libera la baulera', async () => {
    await venta(49);
    expect(await vencerLinks(AHORA, true)).toEqual(['A1-010']);
    expect(llamadas).toEqual(['plan:plan-1']);
    expect(await res()).toMatchObject({ status: 'cancelled', cancelledBy: 'sistema (48 h sin pagar)', bajaGestionada: true });
    expect(await room()).toMatchObject({ status: 'available', heldByReservationId: null, holdIndefinido: null });
    expect((await db.collection('audit_log').get()).docs.map((d) => d.data()['action'])).toEqual(['link_vencido_48h']);
    expect(await vencerLinks(AHORA, true)).toEqual([]); // repetir no hace nada
  });
  it('a las 47 h todavía no', async () => {
    await venta(47);
    expect(await vencerLinks(AHORA, true)).toEqual([]);
    expect(llamadas).toEqual([]);
    expect((await room())['status']).toBe('reserved');
  });
  it('si Mercado Pago no confirma que el link murió, NO libera la baulera', async () => {
    await venta(60); fallaPlan = true; planes = [{ id: 'plan-1', status: 'active' }];
    expect(await vencerLinks(AHORA, true)).toEqual([]);
    expect((await res())['status']).toBe('pending_payment');
    expect((await room())['status']).toBe('reserved');
  });
  it('si el link ya estaba muerto en Mercado Pago, libera igual', async () => {
    await venta(60); fallaPlan = true; planes = [{ id: 'plan-1', status: 'cancelled' }];
    expect(await vencerLinks(AHORA, true)).toEqual(['A1-010']);
    expect((await room())['status']).toBe('available');
  });
  it('si ya hay una suscripción hecha con ese link, no lo toca y avisa una sola vez', async () => {
    await venta(60); subs = [{ id: 's1', status: 'authorized', planId: 'plan-1', externalReference: '', payerEmail: '' }];
    expect(await vencerLinks(AHORA, true)).toEqual([]);
    await vencerLinks(AHORA, true);
    expect(llamadas).toEqual([]);
    expect((await res())['status']).toBe('pending_payment');
    expect((await db.collection('audit_log').get()).docs.map((d) => d.data()['action'])).toEqual(['link_48h_con_pago_en_curso']);
  });
  it('si Mercado Pago no responde, no decide nada', async () => {
    await venta(60); subs = new Error('caído');
    expect(await vencerLinks(AHORA, true)).toEqual([]);
    expect((await room())['status']).toBe('reserved');
  });
  it('pago único: vence la preferencia', async () => {
    await venta(50, { paymentMode: 'onetime', mpPlanId: null, mpPreferenceId: 'pref-9' });
    expect(await vencerLinks(AHORA, true)).toEqual(['A1-010']);
    expect(llamadas).toEqual(['pref:pref-9']);
  });
  it('no toca recobros ni ventas ya pagadas', async () => {
    await venta(500, { rebillAt: '2026-11-01T00:00:00Z' });
    expect(await vencerLinks(AHORA, true)).toEqual([]);
    await venta(500, { status: 'active' }, { status: 'occupied' });
    expect(await vencerLinks(AHORA, true)).toEqual([]);
    expect((await room())['status']).toBe('occupied');
  });
  it('si la baulera ya la tiene otra venta, cancela la vieja pero no toca la baulera', async () => {
    await venta(60, {}, { heldByReservationId: 'MC-2' });
    expect(await vencerLinks(AHORA, true)).toEqual(['A1-010']);
    expect(await room()).toMatchObject({ status: 'reserved', heldByReservationId: 'MC-2' });
  });
  it('la fecha de vencimiento es la creación más 48 h', () => {
    expect(HORAS_LINK).toBe(48);
    expect(venceLink(Date.parse('2026-12-01T13:56:00Z'))).toBe('2026-12-03T13:56:00.000Z');
  });
});
