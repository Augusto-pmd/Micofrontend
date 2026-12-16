// LISTA DE CLIENTES DEL PANEL (16/12/2026, pedido Augusto — caso A1-002).
// Problema: la lista pedía los clientes ordenados por fecha de alta, y la base deja AFUERA a todo
// registro que no tenga ese campo. Los clientes de las importaciones viejas no lo tienen: 99 de 241
// registros no aparecían (33 personas, 24 con baulera ocupada).
// Ahora se leen todos y se ordenan acá. Reglas:
//  - Aparecen TODOS, tengan o no fecha de alta. Primero los que tienen fecha (más nuevos arriba),
//    después los que no, por nombre.
//  - Las importaciones cargaron a muchos clientes DOS veces con el mismo contrato (cust-72 y
//    cust-nordelta-72). Esas copias se muestran como UNA fila. Solo se unifican si coinciden el
//    número de contrato Y el nombre; un cliente con varios contratos sigue saliendo una vez por contrato.
//  - De cada pareja se muestra la copia que el sistema usa: la que tiene una baulera apuntándole;
//    si ninguna, la que tiene fecha de alta; si ninguna, la que tiene cuenta del portal.
//  - No se modifica ningún dato: es solo cómo se arma la lista.
export type ClienteDoc = Record<string, unknown> & { id: string };

const txt = (v: unknown): string => String(v ?? '').trim();
const plano = (v: unknown): string => txt(v).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
export const nombreDe = (c: ClienteDoc): string => {
  const u = (c['user'] || {}) as Record<string, unknown>;
  return txt(c['fullName']) || `${txt(c['firstName'] ?? u['firstName'])} ${txt(c['lastName'] ?? u['lastName'])}`.trim();
};
const claveNombre = (c: ClienteDoc): string => plano(nombreDe(c)).replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
const fechaDe = (c: ClienteDoc): string => { const f = txt(c['createdAt']); return /^\d{4}-\d{2}-\d{2}/.test(f) ? f : ''; };

// Una fila por cliente: junta las copias del MISMO contrato con el MISMO nombre.
// `referenciados`: ids de cliente a los que apunta alguna baulera (customerId).
export function unaFilaPorCliente(docs: ClienteDoc[], referenciados: Set<string>): ClienteDoc[] {
  const grupos = new Map<string, ClienteDoc[]>();
  for (const c of docs) {
    const contrato = txt(c['contractNumber']);
    const nombre = claveNombre(c);
    // La sucursal no entra en la clave: las copias de la importación vieja no la tienen cargada.
    const clave = contrato && nombre ? `c|${contrato}|${nombre}` : `id|${c.id}`;
    if (!grupos.has(clave)) grupos.set(clave, []);
    grupos.get(clave)!.push(c);
  }
  const puntos = (c: ClienteDoc) => (referenciados.has(c.id) ? 8 : 0) + (fechaDe(c) ? 4 : 0) + (txt(c['uid']) || txt(c['userId']) ? 2 : 0);
  const filas = [...grupos.values()].map((g) => {
    const elegido = [...g].sort((a, b) => puntos(b) - puntos(a) || txt(b['updatedAt']).localeCompare(txt(a['updatedAt'])) || a.id.localeCompare(b.id))[0];
    return { elegido, fecha: g.map(fechaDe).sort().pop() || '' };
  });
  filas.sort((a, b) => (a.fecha && b.fecha ? b.fecha.localeCompare(a.fecha) : a.fecha ? -1 : b.fecha ? 1 : 0)
    || plano(nombreDe(a.elegido)).localeCompare(plano(nombreDe(b.elegido))) || a.elegido.id.localeCompare(b.elegido.id));
  return filas.map((f) => f.elegido);
}

// Búsqueda por nombre, email, DNI/CUIT, teléfono, código de baulera o número de contrato.
export function buscarClientes(lista: ClienteDoc[], search: string): ClienteDoc[] {
  const q = plano(search);
  if (!q) return lista;
  const qDig = q.replace(/\D/g, '');
  const qCod = q.replace(/[^a-z0-9]/g, '');
  return lista.filter((c) => {
    const u = (c['user'] || {}) as Record<string, unknown>;
    if ([nombreDe(c), c['firstName'], c['lastName'], c['email'], u['email'], c['dni'], c['cuit'], c['contractNumber']].some((v) => plano(v).includes(q))) return true;
    // Por números (teléfono, DNI, CUIT) solo si lo buscado no tiene letras: 'A1-002' es una baulera, no un teléfono.
    if (!/[a-z]/.test(q) && qDig.length >= 4 && [c['phone'], c['dni'], c['cuit']].some((v) => txt(v).replace(/\D/g, '').includes(qDig))) return true;
    return qCod.length >= 3 && plano(c['bauleraCodigo']).replace(/[^a-z0-9]/g, '').includes(qCod);
  });
}
