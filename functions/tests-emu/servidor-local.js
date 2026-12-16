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
// MOROSIDAD: un año de débitos INVENTADOS del piso 3 (rechazos, pagos con atraso, un cliente que
// dejó de pagar, uno que se fue debiendo y uno que pagó con link). Ningún dato real.
const hoyDia = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
const mesRel = (k) => { const [y, m] = hoyDia.slice(0, 7).split('-').map(Number); return new Date(Date.UTC(y, m - 1 + k, 1)).toISOString().slice(0, 7); };
let idPago = 900000;
const debitoDemo = (mes, dia, n, status) => ({
  id: idPago++, status, status_detail: status === 'rejected' ? (n % 4 === 0 ? 'cc_rejected_card_disabled' : n % 7 === 0 ? 'cc_rejected_high_risk' : 'cc_rejected_insufficient_amount') : 'accredited',
  operation_type: 'recurring_payment', transaction_amount: 100000 + (n % 5) * 40000, collector_id: 1,
  date_created: mes + '-' + String(dia).padStart(2, '0') + 'T09:00:00.000-03:00', date_approved: status === 'approved' ? mes + '-' + String(dia).padStart(2, '0') + 'T09:00:05.000-03:00' : null,
  external_reference: 'MiContainer Baulera A3-' + String(n).padStart(3, '0'), payer: { id: 1000 + n, email: 'p' + n + '@prueba.test' },
  point_of_interaction: { type: 'SUBSCRIPTIONS', transaction_data: { subscription_id: 'sub-a3-' + n } },
});
const pagosDemo = (mes) => {
  const k = [-14, -13, -12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0].find((x) => mesRel(x) === mes);
  if (k === undefined) return [];
  const out = [];
  for (let n = 1; n <= 64; n++) {
    if (n === 22 || n === 39) continue;
    const R = (...dias) => dias.forEach((d) => out.push(debitoDemo(mes, d, n, 'rejected')));
    const OK = (d) => out.push(debitoDemo(mes, d, n, 'approved'));
    if (n === 40) { if (k < -5) OK(1); else if (k === -5) R(1, 4, 6); continue; }        // se fue debiendo: hoy la baulera está libre
    if (n === 10) { if (k < -4) OK(1); else if (k <= -2) R(1, 4, 6); continue; }         // dejó de pagar y sigue adentro (después, pago pendiente)
    if (n === 15 && k === -1) { R(1, 4, 7); continue; }                                  // debe el mes pasado
    if (n === 30 && k === -2) { R(1, 4, 6); continue; }                                  // lo pagó con un link de deuda
    if (n === 12 && k === 0) { R(Math.max(1, Number(hoyDia.slice(8, 10)) - 2)); continue; } // rebotó hace dos días: Mercado Pago reintenta
    const h = (n * 7 + (k + 14) * 5) % 13;
    if (h === 0) { R(1); OK(4); } else if (h === 1 && n % 2) { R(1, 4); OK(9); } else if (h === 2 && n % 3 === 0) { R(1, 4, 6); OK(19); } else OK(1);
  }
  return out.filter((x) => x.date_created.slice(0, 10) <= hoyDia);
};
mp.buscarCreados = async (mes) => pagosDemo(mes);
mp.miCuenta = async () => ({ id: '1', nombre: 'CUENTA DE PRUEBA' });

// Caso de prueba A1-007: débito pausado desde agosto (julio se pagó con un link de deuda).
subs.searchSubscriptionsCached = async () => [{ id: 'sub-a1007', status: 'paused', externalReference: 'MiContainer Baulera A1-007', payerEmail: 'siete@prueba.test', amount: 291000, reason: '', lastModified: '2026-08-20' }];
// Caja del mes en curso: 3 suscripciones autorizadas de prueba; a dos les falta el débito de este mes.
const subsBase = subs.searchSubscriptionsCached;
const mesHoy = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 7);
const mesSig = new Date(Date.UTC(Number(mesHoy.slice(0, 4)), Number(mesHoy.slice(5, 7)), 1)).toISOString().slice(0, 7);
subs.searchSubscriptionsCached = async () => [...(await subsBase()),
  { id: 'sub-p1', status: 'authorized', externalReference: 'MiContainer Baulera A3-001', payerEmail: 'p1@prueba.test', amount: 9000000, reason: '', nextPaymentDate: mesSig + '-01T10:00:00.000-04:00' },
  { id: 'sub-p2', status: 'authorized', externalReference: 'MiContainer Baulera A3-002', payerEmail: 'p2@prueba.test', amount: 4000000, reason: '', nextPaymentDate: mesHoy + '-05T10:00:00.000-04:00' },
  { id: 'sub-p3', status: 'authorized', externalReference: 'MiContainer Baulera A3-003', payerEmail: 'p3@prueba.test', amount: 2500000, reason: '', nextPaymentDate: mesHoy + '-20T10:00:00.000-04:00' },
];
subs.getChargeHistory = async (id) => (id === 'sub-a1007' ? [
  { period: '2026-08', date: '2026-08-05T10:00:00.000-03:00', amount: 291000, status: 'rejected' },
  { period: '2026-07', date: '2026-07-03T10:00:00.000-03:00', amount: 259875, status: 'rejected' },
  { period: '2026-06', date: '2026-06-01T10:00:00.000-03:00', amount: 259875, status: 'approved' },
] : []);
// Re-suscripcion simulada: el aviso de Mercado Pago con id "sim-<planId>" equivale a que el cliente
// se adhirio con ese link (POST /webhooks/mp {type:'subscription_preapproval',data:{id}}).
subs.getPreapprovalDetail = async (id) => (String(id).startsWith('sim-') ? { status: 'authorized', planId: String(id).slice(4), externalReference: '', payerEmail: 'cliente@prueba.test', payerId: '1' } : null);
subs.setPreapprovalExternalReference = async () => true;
subs.cancelSubscription = async () => undefined;
subs.getSubscriptionStatus = async () => 'paused';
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
  // Reventa a quien ya ocupaba (caso A1-010): liberada y vendida un minuto después a la misma
  // persona; el link lleva 50 h sin pagarse. Al abrir Inventario debe pasar a pago pendiente, no a libre.
  const { Timestamp } = require('firebase-admin/firestore');
  const hace50 = Date.now() - 50 * 3600000;
  await room('A1-010', { areaM2: 11.25, price: 322000, status: 'reserved', heldByReservationId: 'MC-REVENTA', holdIndefinido: true });
  await db.collection('reservations').doc('MC-REVENTA').set({ id: 'MC-REVENTA', status: 'pending_payment', mpSubscriptionStatus: 'pending', storageRoomId: 'A1-010', bauleraCodigo: 'A1-010', paymentMode: 'plan', mpPlanId: 'emu-plan-reventa', m2: 11.25, monthly: 322000, customerName: 'Cliente Diez', customerEmail: 'diez@prueba.test', customerPhone: '1155550010', customerDni: '30101010', sucursalId: 'nordelta', createdAt: Timestamp.fromMillis(hace50), source: 'manual_admin' });
  await db.collection('audit_log').add({ actor: 'prueba', via: 'admin', action: 'liberar_baulera', entity: 'storageRoom', entityId: 'A1-010', ts: Timestamp.fromMillis(hace50 - 60000), detail: { baulera: 'A1-010', ocupanteAnterior: 'Cliente Diez' } });
  // Entregas (16/12): dos ventas activas con adicionales por entregar / coordinar.
  const ventaCon = (id, code, nombre, addons) => db.collection('reservations').doc(id).set({ id, status: 'active', mpSubscriptionStatus: 'authorized', mpPreapprovalId: 'sub-' + id, storageRoomId: code, bauleraCodigo: code, paymentMode: 'plan', category: 'Baulera', m2: 1.5, monthly: 67000, firstMonth: 0, startDate: '2026-12-11', duration: 1, addons, promosApplied: [], customerName: nombre, customerEmail: nombre.toLowerCase().replace(/ /g, '.') + '@prueba.test', customerPhone: '1155550099', customerDni: '30999000', sucursalId: 'nordelta', source: 'web', createdAt: Timestamp.fromMillis(Date.now() - 3 * 86400000) });
  await ventaCon('MC-ENTREGA-1', 'A3-003', 'Cliente Tres', ['pickup', 'pack', 'lock']);
  await ventaCon('MC-ENTREGA-2', 'A3-004', 'Cliente Cuatro', ['lock']);
  // Lista de clientes (16/12): cliente de la importación vieja, SIN fecha de alta y cargado dos veces
  // con el mismo contrato (caso A1-002), más uno sin fecha y sin pareja.
  await room('A1-002', { status: 'occupied', currentTenant: 'Cliente Importado', contractNumber: 72 });
  const importado = { fullName: 'Cliente Importado', firstName: 'Cliente', lastName: 'Importado', contractNumber: 72, email: 'importado@prueba.test', phone: '1155550072', dni: '30727272', bauleraCodigo: 'A1-002', isActive: true };
  await db.collection('customers').doc('cust-72').set(importado);
  await db.collection('customers').doc('cust-nordelta-72').set({ ...importado, branchId: 'nordelta' });
  await db.collection('customers').doc('cust-nordelta-80').set({ fullName: 'Cliente Viejo Solo', firstName: 'Cliente', lastName: 'Viejo Solo', contractNumber: 80, email: 'viejo@prueba.test', branchId: 'nordelta', isActive: true });
  // Pago pendiente: A0-011 bloqueada con alguien adentro (para marcarla a mano); A3-012 ya marcada
  // por una baja vencida; A3-020 marcada y con un link de suscripcion al que le quedan 4 horas.
  await room('A0-011', { floor: 'PB', areaM2: 9, price: 250000, status: 'blocked', blockReason: 'Ocupada, pendiente de regularizar el pago' });
  await db.collection('storageRooms').doc('A3-012').set({ pagoPendiente: true, pagoPendienteDesde: '2026-12-01', pagoPendienteMotivo: 'baja_vencida', customerId: 'c12' }, { merge: true });
  await db.collection('customers').doc('c12').set({ fullName: 'Cliente 12', firstName: 'Cliente', lastName: '12', email: 'doce@prueba.test', phone: '1155550012', dni: '30121212', createdAt: now, bauleraCodigo: 'A3-012', storageRoomId: 'A3-012' });
  const hace44 = new Date(Date.now() - 44 * 3600000).toISOString();
  await db.collection('storageRooms').doc('A3-020').set({ pagoPendiente: true, pagoPendienteDesde: '2026-11-01', pagoPendienteMotivo: 'manual', resuscripcion: { planId: 'emu-plan-rs-A320-prueba', initPoint: 'https://www.mercadopago.com.ar/subscriptions/emulator-plan?rs=A3-020', monto: 100000, desde: 'hoy', creadaAt: hace44, creadaPor: 'prueba', vence: new Date(Date.now() + 4 * 3600000).toISOString() } }, { merge: true });
  await db.collection('customers').doc('c1').set({ fullName: 'Cliente Uno', firstName: 'Cliente', lastName: 'Uno', email: 'uno@prueba.test', phone: '1155550001', dni: '30111222', createdAt: now, bauleraCodigo: 'A1-001', storageRoomId: 'A1-001' });
  await db.collection('customers').doc('c2').set({ fullName: 'Cliente Sin Mail', firstName: 'Cliente', lastName: 'Sin Mail', email: '-', phone: '-', dni: '30-11111111-4', createdAt: now });
  // Morosidad (datos inventados): A3-010 con pago pendiente desde el mes pasado; A3-030 pagó con link.
  await db.collection('storageRooms').doc('A3-010').update({ pagoPendiente: true, pagoPendienteDesde: mesRel(-1) + '-01', pagoPendienteMotivo: 'manual' });
  await db.collection('debts').doc('demo-a3030').set({ id: 'demo-a3030', tipo: 'mes_adeudado', status: 'paid', bauleraCodigo: 'A3-030', cliente: 'Cliente 30', email: 'p30@prueba.test', periodo: mesRel(-2), monto: 100000, sentAt: mesRel(-2) + '-15T12:00:00.000Z', paidAt: mesRel(-2) + '-18T15:00:00.000Z', reservationId: '' });
  http.createServer(api).listen(5055, '127.0.0.1', () => console.log('listo en http://127.0.0.1:5055'));
})();
