// SERVIDOR DE PRUEBA: backend compilado + emulador de Firestore + Mercado Pago SIMULADO.
// No lee .env, no usa credenciales y se niega a arrancar sin emulador: no puede tocar datos reales.
// Uso: FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node tests-emu/servidor-local.js
if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Falta FIRESTORE_EMULATOR_HOST');
process.env.GCLOUD_PROJECT = 'demo-micontainer';
process.env.FUNCTIONS_EMULATOR = 'true';
delete process.env.MP_ACCESS_TOKEN;
delete process.env.RESEND_API_KEY;

const http = require('http');
const mp = require('../lib/services/mpPayments.service.js');
const subs = require('../lib/services/mercadopago.service.js');
mp.fetchMonth = async () => ({
  cobros: 12100000, cantidad: 61, devoluciones: 121000, comisiones: 350000, otros: { cantidad: 2, total: 800000 },
  cuenta: { id: '1', nombre: 'CUENTA DE PRUEBA' }, at: new Date().toISOString(), viejo: false,
});
// Caso de prueba A1-007: débito pausado desde agosto (julio se pagó con un link de deuda).
subs.searchSubscriptionsCached = async () => [{ id: 'sub-a1007', status: 'paused', externalReference: 'MiContainer Baulera A1-007', payerEmail: 'siete@prueba.test', amount: 291000, reason: '', lastModified: '2026-08-20' }];
subs.getChargeHistory = async (id) => (id === 'sub-a1007' ? [
  { period: '2026-08', date: '2026-08-05T10:00:00.000-03:00', amount: 291000, status: 'rejected' },
  { period: '2026-07', date: '2026-07-03T10:00:00.000-03:00', amount: 259875, status: 'rejected' },
  { period: '2026-06', date: '2026-06-01T10:00:00.000-03:00', amount: 259875, status: 'approved' },
] : []);
const { api } = require('../lib/index.js');
const { db } = require('../lib/config/firebase.js');

(async () => {
  for (const c of ['storageRooms', 'payments', 'transferMonths', 'reservations', 'reservationOrders', 'customers', 'debts', 'saleOps', 'expenses', 'monthlyClose', 'audit_log', 'pricingHistory']) {
    const s = await db.collection(c).get();
    await Promise.all(s.docs.map((d) => d.ref.delete()));
  }
  const now = new Date().toISOString();
  const room = (id, x) => db.collection('storageRooms').doc(id).set({ space: id, name: id, areaM2: 5, floor: 1, branchId: 'nordelta', buildingId: 'edificio-a', price: 100000, status: 'available', images: [], createdAt: now, updatedAt: now, ...x });
  await room('A1-001', { status: 'occupied', currentTenant: 'Cliente Uno', customerId: 'c1' });
  await room('A1-002', {});
  await room('A1-003', {});
  // Piso 3 inventado (mismas medidas que el sistema real, clientes ficticios) para ver el plano.
  const m2p3 = (n) => (n <= 13 ? 3 : n === 14 ? 8 : n <= 31 ? 1.5 : n <= 34 ? 2 : n <= 51 ? 1.5 : n <= 63 ? 5 : 6);
  for (let n = 1; n <= 64; n++) {
    const code = 'A3-' + String(n).padStart(3, '0');
    const status = n === 22 ? 'reserved' : n === 39 ? 'blocked' : n === 40 ? 'available' : 'occupied';
    await room(code, { floor: '3', areaM2: m2p3(n), status, currentTenant: status === 'occupied' ? (n === 5 ? 'Prueba <img src=x onerror=alert(1)> & Cia' : 'Cliente ' + n) : null, ...(n === 39 ? { blockReason: 'finaliza contrato', blockedUntil: '2026-12-31' } : {}) });
  }
  await room('A1-007', { areaM2: 11.25, price: 291000, status: 'occupied', currentTenant: 'Cliente Siete', customerId: 'c7', tenantEmail: 'siete@prueba.test' });
  await db.collection('customers').doc('c7').set({ fullName: 'Cliente Siete', firstName: 'Cliente', lastName: 'Siete', email: 'siete@prueba.test', phone: '1155550007', dni: '30777000', startDate: '2026-03-01', createdAt: now, bauleraCodigo: 'A1-007', storageRoomId: 'A1-007' });
  await db.collection('debts').doc('deuda-A1-007-2026-07-aaaa1111').set({ id: 'deuda-A1-007-2026-07-aaaa1111', bauleraCodigo: 'A1-007', periodo: '2026-07', tipo: 'mes_adeudado', monto: 259875, status: 'paid', sentAt: '2026-07-18T12:00:00.000Z', paidAt: '2026-07-24T12:00:00.000Z', mpPreferenceId: 'emu-1', initPoint: 'https://ejemplo.test/1', email: 'siete@prueba.test' });
  await db.collection('debts').doc('deuda-A1-007-2026-08-bbbb2222').set({ id: 'deuda-A1-007-2026-08-bbbb2222', bauleraCodigo: 'A1-007', periodo: '2026-08', tipo: 'mes_adeudado', monto: 291000, status: 'pending', sentAt: '2026-08-11T12:00:00.000Z', paidAt: null, mpPreferenceId: 'emu-2', initPoint: 'https://ejemplo.test/2', email: 'siete@prueba.test' });
  for (const [from, v] of [['2026-05-29', 259875], ['2026-07-10', 291000], ['2026-10-01', 309000], ['2026-12-01', 322000]]) {
    await db.collection('pricingHistory').doc('nordelta__' + from).set({ branchId: 'nordelta', from, byM2: { '11.25': v }, source: 'prueba' });
  }
  // Baja en curso: el cliente se dio de baja y conserva la baulera hasta fin de mes.
  await db.collection('storageRooms').doc('A3-010').set({ bajaProgramada: '2026-12-31', bajaReservationId: '' }, { merge: true });
  await db.collection('customers').doc('c1').set({ fullName: 'Cliente Uno', firstName: 'Cliente', lastName: 'Uno', email: 'uno@prueba.test', phone: '1155550001', dni: '30111222', createdAt: now, bauleraCodigo: 'A1-001', storageRoomId: 'A1-001' });
  await db.collection('customers').doc('c2').set({ fullName: 'Cliente Sin Mail', firstName: 'Cliente', lastName: 'Sin Mail', email: '-', phone: '-', dni: '30-11111111-4', createdAt: now });
  http.createServer(api).listen(5055, '127.0.0.1', () => console.log('listo en http://127.0.0.1:5055'));
})();
