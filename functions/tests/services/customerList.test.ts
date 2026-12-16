import { unaFilaPorCliente, buscarClientes, ClienteDoc } from '../../src/services/customerList.service';

const c = (id: string, x: Record<string, unknown> = {}): ClienteDoc => ({ id, firstName: 'Ana', lastName: 'Prueba', ...x });
const ids = (l: ClienteDoc[]) => l.map((x) => x.id);

describe('lista de clientes: aparecen todos', () => {
  it('los que no tienen fecha de alta también aparecen, después de los que sí', () => {
    const l = unaFilaPorCliente([
      c('sin-fecha-b', { firstName: 'Zoe' }), c('viejo', { createdAt: '2026-01-10T10:00:00.000Z', firstName: 'Beto' }),
      c('sin-fecha-a', { firstName: 'Abel' }), c('nuevo', { createdAt: '2026-11-03T10:00:00.000Z', firstName: 'Caro' }),
    ], new Set());
    expect(ids(l)).toEqual(['nuevo', 'viejo', 'sin-fecha-a', 'sin-fecha-b']);
  });
  it('una fecha de alta que no es una fecha no rompe nada', () => {
    expect(ids(unaFilaPorCliente([c('a', { createdAt: 'ayer' }), c('b', { createdAt: null })], new Set())).sort()).toEqual(['a', 'b']);
  });
});

describe('lista de clientes: las copias del mismo contrato salen una sola vez', () => {
  it('junta las dos copias de la importación (mismo contrato y mismo nombre)', () => {
    const l = unaFilaPorCliente([c('cust-72', { contractNumber: 72 }), c('cust-nordelta-72', { contractNumber: '72', branchId: 'nordelta', firstName: 'ANA', lastName: 'Prueba' })], new Set());
    expect(l.length).toBe(1);
  });
  it('muestra la copia a la que apunta la baulera; si ninguna, la que tiene fecha; si ninguna, la del portal', () => {
    const par = [c('cust-72', { contractNumber: 72, createdAt: '2026-05-01T00:00:00.000Z' }), c('cust-nordelta-72', { contractNumber: 72 })];
    expect(ids(unaFilaPorCliente(par, new Set(['cust-nordelta-72'])))).toEqual(['cust-nordelta-72']);
    expect(ids(unaFilaPorCliente(par, new Set()))).toEqual(['cust-72']);
    expect(ids(unaFilaPorCliente([c('a', { contractNumber: 5 }), c('b', { contractNumber: 5, uid: 'u1' })], new Set()))).toEqual(['b']);
  });
  it('la pareja se ordena por la fecha de la copia que la tiene, aunque se muestre la otra', () => {
    const l = unaFilaPorCliente([
      c('cust-72', { contractNumber: 72, createdAt: '2026-12-01T00:00:00.000Z' }), c('cust-nordelta-72', { contractNumber: 72 }),
      c('otro', { firstName: 'Beto', createdAt: '2026-06-01T00:00:00.000Z' }),
    ], new Set(['cust-nordelta-72']));
    expect(ids(l)).toEqual(['cust-nordelta-72', 'otro']);
  });
  it('NO junta: mismo contrato con otro nombre, contratos distintos de la misma persona, ni clientes sin contrato', () => {
    expect(unaFilaPorCliente([c('a', { contractNumber: 72 }), c('b', { contractNumber: 72, firstName: 'Juan' })], new Set()).length).toBe(2);
    expect(unaFilaPorCliente([c('a', { contractNumber: 72 }), c('b', { contractNumber: 73 })], new Set()).length).toBe(2);
    expect(unaFilaPorCliente([c('a'), c('b')], new Set()).length).toBe(2);
    expect(unaFilaPorCliente([c('a', { contractNumber: 0 }), c('b', { contractNumber: '' })], new Set()).length).toBe(2);
  });
  it('no pierde a nadie: cada registro queda en la lista o representado por su pareja', () => {
    const docs = [c('a', { contractNumber: 1 }), c('b', { contractNumber: 1 }), c('d', { contractNumber: 2 }), c('e')];
    expect(unaFilaPorCliente(docs, new Set()).length).toBe(3);
  });
});

describe('buscar en la lista de clientes', () => {
  const lista = [
    c('a', { firstName: 'María José', lastName: 'Gómez', email: 'MJ@Test.com', dni: '30.111.222', phone: '11 5555-0001', bauleraCodigo: 'A1-002', contractNumber: 72 }),
    c('b', { user: { firstName: 'Beto', lastName: 'Pérez', email: 'beto@test.com' }, firstName: undefined, lastName: undefined, bauleraCodigo: 'A2-010' }),
  ];
  it('por nombre sin acentos, email, DNI, teléfono, contrato y código de baulera', () => {
    expect(ids(buscarClientes(lista, 'maria jose'))).toEqual(['a']);
    expect(ids(buscarClientes(lista, 'GOMEZ'))).toEqual(['a']);
    expect(ids(buscarClientes(lista, 'mj@test'))).toEqual(['a']);
    expect(ids(buscarClientes(lista, '30111222'))).toEqual(['a']);
    expect(ids(buscarClientes(lista, '5555-0001'))).toEqual(['a']);
    expect(ids(buscarClientes(lista, 'a1-002'))).toEqual(['a']);
    expect(ids(buscarClientes(lista, 'A1002'))).toEqual(['a']);
    expect(ids(buscarClientes(lista, 'perez'))).toEqual(['b']);
    expect(ids(buscarClientes(lista, 'beto@'))).toEqual(['b']);
  });
  it('buscar una baulera no trae a quien solo tiene esos números en el teléfono o el DNI', () => {
    const otra = [...lista, c('tel', { phone: '11 4100-2233', dni: '21.002.555', bauleraCodigo: 'A3-050' })];
    expect(ids(buscarClientes(otra, 'A1-002'))).toEqual(['a']);
    // solo números: puede ser un teléfono, un DNI o el número de una baulera
    expect(ids(buscarClientes(otra, '1002'))).toEqual(['a', 'tel']);
    expect(ids(buscarClientes(otra, '4100-2233'))).toEqual(['tel']);
  });
  it('sin texto devuelve todo; sin coincidencias, nada', () => {
    expect(buscarClientes(lista, '  ').length).toBe(2);
    expect(buscarClientes(lista, 'zzz')).toEqual([]);
  });
});
