import { db } from '../config/firebase';
import { logAudit } from './audit.service';

// REGISTRO DE BAJAS (16/12/2026, pedido Augusto). Antes una baja no tenía un lugar propio: era una
// venta cancelada (mezclada con las ventas que nunca se pagaron) o, en las bauleras históricas, un
// renglón de auditoría con solo el nombre. Ahora cada baja deja UN registro con numeración
// correlativa y una FOTO de los datos de ese momento (la ficha del cliente se borra al liberar), del
// que sale el contrato de baja para imprimir.
//  - Nace sola: cuando el cliente cancela en Mercado Pago, con «Dar de baja» o con «Liberar baulera».
//  - Una baja por ocupación: si ya hay una abierta para esa baulera, se completa esa (no se duplica).
//  - Estados: solicitada (sigue ocupando) → entregada (devolvió la baulera). anulada = se arrepintió
//    o fue un error.
//  - Una venta que nunca se pagó NO es una baja: no se registra.
//  - Si el registro falla, la baja real (corte del cobro, liberación) NO se frena: queda avisado
//    en la auditoría.
export type EstadoBaja = 'solicitada' | 'entregada' | 'anulada';
export interface Baja {
  id: string; numero: number; estado: EstadoBaja;
  pedidaPor: 'cliente' | 'empresa';
  origen: string;                 // mercado_pago | dar_de_baja | liberar_baulera | historica
  solicitadaAt: string;           // ISO
  ocupaHasta: string | null;      // 'YYYY-MM-DD': último día que tiene pago
  entregadaAt: string | null;     // ISO: cuándo devolvió la baulera
  cliente: { nombre: string; dni: string; email: string; telefono: string };
  baulera: { codigo: string; roomId: string; m2: number; precio: number };
  reservationId: string | null;
  inicio: string | null;          // 'YYYY-MM-DD' desde cuándo alquilaba
  saldo: number | null;           // deuda al momento de la baja (la carga el operador)
  motivo: string; nota: string;
  operador: string;
  historica?: boolean; incompleta?: boolean;
  createdAt: string; updatedAt: string;
}

const bajas = () => db.collection('bajas');
const txt = (v: unknown): string => String(v ?? '').trim();
const dia = (v: unknown): string | null => { const m = txt(v).match(/^\d{4}-\d{2}-\d{2}/); return m ? m[0] : null; };

type Room = Record<string, unknown>;
type Venta = Record<string, unknown> & { id?: string };

// Foto del cliente: primero la venta; si no hay, la ficha del cliente de esa baulera.
async function fotoCliente(roomId: string, room: Room, venta: Venta | null): Promise<{ cliente: Baja['cliente']; inicio: string | null }> {
  let c: Record<string, unknown> = {};
  try {
    if (room['customerId']) c = (await db.collection('customers').doc(String(room['customerId'])).get()).data() || {};
    if (!Object.keys(c).length && room['contractNumber'] !== undefined && room['contractNumber'] !== null && room['contractNumber'] !== '') {
      const s = await db.collection('customers').where('contractNumber', '==', room['contractNumber']).limit(1).get();
      if (!s.empty) c = s.docs[0].data();
    }
    if (!Object.keys(c).length) {
      const s = await db.collection('customers').where('storageRoomId', '==', roomId).limit(1).get();
      if (!s.empty) c = s.docs[0].data();
    }
  } catch (e) { console.warn('[bajas] no se pudo leer la ficha del cliente', e); }
  const nombreFicha = txt(c['fullName']) || `${txt(c['firstName'])} ${txt(c['lastName'])}`.trim();
  return {
    cliente: {
      nombre: txt(venta?.['customerName']) || nombreFicha || txt(room['currentTenant']),
      dni: txt(venta?.['customerDni']) || txt(c['dni']) || txt(c['cuit']) || txt(room['tenantDni']),
      email: (txt(venta?.['customerEmail']) || txt(c['email']) || txt(room['tenantEmail'])).toLowerCase(),
      telefono: txt(venta?.['customerPhone']) || txt(c['phone']),
    },
    inicio: dia(venta?.['startDate']) || dia(c['startDate']) || dia(room['assignedAt']),
  };
}

async function abierta(roomId: string): Promise<FirebaseFirestore.QueryDocumentSnapshot | null> {
  const s = await bajas().where('baulera.roomId', '==', roomId).where('estado', '==', 'solicitada').limit(1).get();
  return s.empty ? null : s.docs[0];
}

export interface DatosBaja {
  roomId: string;
  room?: Room;                    // la baulera como está AHORA (si no viene, se lee)
  venta?: Venta | null;           // la venta de esa ocupación, o su id en ventaId
  ventaId?: string | null;
  pedidaPor: 'cliente' | 'empresa'; origen: string; operador: string;
  ocupaHasta?: string | null;     // con fecha → queda "solicitada"; sin fecha → ya entregó
  entregada?: boolean;
  ahora?: string;
}

// Registra la baja de quien ocupa la baulera, o completa la que ya estaba abierta.
// Hay que llamarla ANTES de borrar al inquilino de la ficha.
export async function registrarBaja(p: DatosBaja): Promise<Baja | null> {
  const ahora = p.ahora || new Date().toISOString();
  const entregada = p.entregada === true || !p.ocupaHasta;
  const previa = await abierta(p.roomId);
  if (previa) {
    const patch: Record<string, unknown> = { updatedAt: ahora };
    if (entregada) { patch['estado'] = 'entregada'; patch['entregadaAt'] = ahora; patch['entregaOperador'] = p.operador; }
    else if (p.ocupaHasta) patch['ocupaHasta'] = p.ocupaHasta;
    await previa.ref.update(patch);
    return { ...(previa.data() as Baja), ...patch } as Baja;
  }
  const room: Room = p.room || (await db.collection('storageRooms').doc(p.roomId).get()).data() || {};
  let venta: Venta | null = p.venta || null;
  const ventaId = txt(venta?.id) || txt(p.ventaId) || txt(room['reservationId']);
  if (!venta && ventaId) { const v = await db.collection('reservations').doc(ventaId).get(); if (v.exists) venta = { ...(v.data() as Venta), id: v.id }; }
  const { cliente, inicio } = await fotoCliente(p.roomId, room, venta);
  if (!cliente.nombre) return null; // baulera sin ocupante: no hay baja que registrar
  const base = {
    estado: (entregada ? 'entregada' : 'solicitada') as EstadoBaja,
    pedidaPor: p.pedidaPor, origen: p.origen,
    solicitadaAt: ahora, ocupaHasta: p.ocupaHasta || null, entregadaAt: entregada ? ahora : null,
    cliente,
    baulera: { codigo: txt(room['space'] || room['name'] || venta?.['bauleraCodigo']), roomId: p.roomId, m2: Number(room['areaM2'] ?? venta?.['m2']) || 0, precio: Number(room['price'] ?? venta?.['monthly']) || 0 },
    reservationId: ventaId || null,
    inicio, saldo: null, motivo: '', nota: '', operador: p.operador,
    incompleta: !cliente.dni || !inicio,
    createdAt: ahora, updatedAt: ahora,
  };
  // Número correlativo: contador en una transacción, para que dos bajas simultáneas no lo repitan.
  const contador = db.collection('counters').doc('bajas');
  const baja = await db.runTransaction(async (tx) => {
    const n = (Number(((await tx.get(contador)).data() || {})['n']) || 0) + 1;
    const id = `baja-${String(n).padStart(4, '0')}`;
    const doc: Baja = { id, numero: n, ...base };
    tx.set(contador, { n, updatedAt: ahora }, { merge: true });
    tx.set(bajas().doc(id), doc);
    return doc;
  });
  await logAudit({ actor: p.operador, via: p.origen === 'mercado_pago' ? 'mercadopago' : 'admin', action: 'baja_registrada', entity: 'baja', entityId: baja.id, detail: { numero: baja.numero, baulera: baja.baulera.codigo, pedidaPor: baja.pedidaPor, estado: baja.estado, ocupaHasta: baja.ocupaHasta } });
  return baja;
}

// Igual que registrarBaja, pero NUNCA frena la operación que la llama.
export async function registrarBajaSinFrenar(p: DatosBaja): Promise<void> {
  try { await registrarBaja(p); }
  catch (e) {
    console.error('[bajas] no se pudo registrar la baja:', e);
    await logAudit({ actor: 'sistema', via: 'sistema', action: 'BAJA_NO_REGISTRADA', entity: 'storageRoom', entityId: p.roomId, detail: { baulera: p.room?.['space'] || null, origen: p.origen, accion: 'la baja se hizo pero no quedó en el registro de bajas: cargarla a mano' } });
  }
}

// El cliente volvió a adherirse (o fue un error): la baja abierta de esa baulera queda anulada.
export async function anularBajaAbierta(roomId: string, motivo: string, actor: string): Promise<void> {
  try {
    const previa = await abierta(roomId);
    if (!previa) return;
    const ahora = new Date().toISOString();
    await previa.ref.update({ estado: 'anulada', anuladaAt: ahora, anuladaMotivo: motivo, updatedAt: ahora });
    await logAudit({ actor, via: 'sistema', action: 'baja_anulada', entity: 'baja', entityId: previa.id, detail: { baulera: (previa.data() as Baja).baulera.codigo, motivo } });
  } catch (e) { console.error('[bajas] no se pudo anular la baja abierta:', e); }
}

export async function listarBajas(): Promise<Baja[]> {
  const s = await bajas().limit(3000).get();
  return s.docs.map((d) => d.data() as Baja).sort((a, b) => txt(b.solicitadaAt).localeCompare(txt(a.solicitadaAt)) || b.numero - a.numero);
}

export class BajaError extends Error {
  constructor(public code: 'no_existe' | 'invalido', message: string) { super(message); }
}

// Lo que el operador puede completar o corregir a mano. No toca bauleras, ventas ni Mercado Pago.
export async function editarBaja(id: string, b: Record<string, unknown>, actor: string): Promise<Baja> {
  const ref = bajas().doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new BajaError('no_existe', 'Baja no encontrada');
  const antes = snap.data() as Baja;
  const patch: Record<string, unknown> = {};
  const fecha = (v: unknown, campo: string): string | null => {
    if (v === null || v === '') return null;
    const d = dia(v);
    if (!d || Number.isNaN(Date.parse(d))) throw new BajaError('invalido', `La fecha de ${campo} no es válida`);
    return d;
  };
  if ('motivo' in b) patch['motivo'] = txt(b['motivo']).slice(0, 300);
  if ('nota' in b) patch['nota'] = txt(b['nota']).slice(0, 1000);
  if ('saldo' in b) {
    const n = b['saldo'] === null || b['saldo'] === '' ? null : Number(b['saldo']);
    if (n !== null && !(Number.isFinite(n) && n >= 0)) throw new BajaError('invalido', 'El saldo adeudado no es válido');
    patch['saldo'] = n;
  }
  if ('pedidaPor' in b) {
    if (b['pedidaPor'] !== 'cliente' && b['pedidaPor'] !== 'empresa') throw new BajaError('invalido', 'Indicá si la pidió el cliente o la empresa');
    patch['pedidaPor'] = b['pedidaPor'];
  }
  if ('ocupaHasta' in b) patch['ocupaHasta'] = fecha(b['ocupaHasta'], '«ocupa hasta»');
  if ('inicio' in b) patch['inicio'] = fecha(b['inicio'], 'inicio');
  if ('entregadaEl' in b) { const d = fecha(b['entregadaEl'], 'entrega'); patch['entregadaAt'] = d ? `${d}T12:00:00.000Z` : null; }
  if ('estado' in b) {
    if (!['solicitada', 'entregada', 'anulada'].includes(String(b['estado']))) throw new BajaError('invalido', 'Estado inválido');
    patch['estado'] = b['estado'];
    if (b['estado'] === 'entregada' && !antes.entregadaAt && !('entregadaEl' in b)) patch['entregadaAt'] = new Date().toISOString();
  }
  const c = b['cliente'] as Record<string, unknown> | undefined;
  if (c && typeof c === 'object') {
    const cliente = { ...antes.cliente };
    for (const k of ['nombre', 'dni', 'email', 'telefono'] as const) if (k in c) cliente[k] = txt(c[k]).slice(0, 120);
    if (!cliente.nombre) throw new BajaError('invalido', 'El nombre del cliente no puede quedar vacío');
    patch['cliente'] = cliente;
  }
  if (!Object.keys(patch).length) throw new BajaError('invalido', 'No hay nada para cambiar');
  const despues = { ...antes, ...patch } as Baja;
  patch['incompleta'] = !despues.cliente.dni || !despues.inicio;
  patch['updatedAt'] = new Date().toISOString();
  await ref.update(patch);
  await logAudit({ actor, via: 'admin', action: 'baja_editada', entity: 'baja', entityId: id, detail: { numero: antes.numero, baulera: antes.baulera.codigo, campos: Object.keys(patch).filter((k) => k !== 'updatedAt' && k !== 'incompleta') } });
  return { ...despues, ...patch } as Baja;
}
