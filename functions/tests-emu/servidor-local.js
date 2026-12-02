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
subs.searchSubscriptionsCached = async () => [];
const { api } = require('../lib/index.js');
const { db } = require('../lib/config/firebase.js');

(async () => {
  for (const c of ['storageRooms', 'payments', 'transferMonths', 'reservations', 'reservationOrders', 'customers', 'debts', 'saleOps', 'expenses', 'monthlyClose', 'audit_log']) {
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
  await db.collection('customers').doc('c1').set({ fullName: 'Cliente Uno', firstName: 'Cliente', lastName: 'Uno', email: 'uno@prueba.test', phone: '1155550001', dni: '30111222', createdAt: now, bauleraCodigo: 'A1-001', storageRoomId: 'A1-001' });
  await db.collection('customers').doc('c2').set({ fullName: 'Cliente Sin Mail', firstName: 'Cliente', lastName: 'Sin Mail', email: '-', phone: '-', dni: '30-11111111-4', createdAt: now });
  http.createServer(api).listen(5055, '127.0.0.1', () => console.log('listo en http://127.0.0.1:5055'));
})();
