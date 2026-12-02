/**
 * Asistencia ferial en el celular (src/services/asistenciaOffline.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { aplicarMarca, estadoDelDia, ferialesDelPadron, listaDeAsistencia, marcarEnviadas, marcasPendientes, observacionQueSeConserva, marcadosDeLaLista, puestosSinMarcar, zonaDelDiaEditable } from '../src/services/asistenciaOffline.js';
import { normalizarComerciante } from '../src/services/jornadaOffline.js';

test('la zona de hoy no se ofrece a quien está marcado «Faltó» (no se le cobra el día sin querer)', () => {
  assert.equal(zonaDelDiaEditable(undefined), true, 'sin marca: elegir la zona lo marca presente');
  assert.equal(zonaDelDiaEditable({ asistio: true, zonaId: 3 }), true);
  assert.equal(zonaDelDiaEditable({ asistio: false }), false);
  assert.equal(zonaDelDiaEditable({ asistio: false, motivo: 'no_salio' }), false);
});

test('el contador de marcados solo cuenta a los de la lista de hoy', () => {
  const feriales = [{ puestoFerialId: 10 }, { puestoFerialId: 11 }, { puestoFerialId: 12 }];
  // El 99 ya no está en el padrón (se dio de baja después de marcarlo): no cuenta.
  const marcas = { 10: { asistio: true }, 12: { asistio: false }, 99: { asistio: true } };
  assert.equal(marcadosDeLaLista(feriales, marcas), 2);
  assert.equal(marcadosDeLaLista([], marcas), 0);
  assert.equal(marcadosDeLaLista(feriales), 0);
});

const padron = [
  { id: 1, nombre: 'Zoila Ferial', tipo_comerciante: 'ferial', codigo_puesto: 'ZAP-02', puesto_ferial_id: 12 },
  { id: 2, nombre: 'Ana Ferial', tipo_comerciante: 'ferial', codigo_puesto: 'ZAP-01', puesto_ferial_id: 11 },
  { id: 3, nombre: 'Sin Puesto', tipo_comerciante: 'ferial', puesto_ferial_id: null },
  { id: 4, nombre: 'Permanente', tipo_comerciante: 'permanente', codigo_puesto: 'S-01' },
  // Permanente con tarifa por día cobrado: el servidor le entrega el puesto donde se marca.
  { id: 5, nombre: 'Permanente Por Día', tipo_comerciante: 'permanente', codigo_puesto: 'ZAP-03', puesto_ferial_id: 13 }
].map((item) => normalizarComerciante(item));

test('lista a quienes cobran por día con puesto, ordenados por puesto', () => {
  assert.deepEqual(ferialesDelPadron(padron).map((item) => item.puestoFerialId), [11, 12, 13]);
});

// 01/12/2026: con la lista entera, en una feria llena costaba ubicar a quien se está cobrando.
test('la asistencia se busca por nombre o puesto, se filtra por marca y aparta a quien se está cobrando', () => {
  const feriales = ferialesDelPadron(padron);
  const marcas = { 11: { asistio: true } };
  const nombres = ({ lista }) => lista.map((item) => item.nombresRazonSocial);
  assert.deepEqual(nombres(listaDeAsistencia(feriales, marcas)), ['Ana Ferial', 'Zoila Ferial', 'Permanente Por Día']);
  assert.deepEqual(nombres(listaDeAsistencia(feriales, marcas, { consulta: 'zoila' })), ['Zoila Ferial']);
  assert.deepEqual(nombres(listaDeAsistencia(feriales, marcas, { consulta: 'zap-03' })), ['Permanente Por Día']);
  assert.deepEqual(nombres(listaDeAsistencia(feriales, marcas, { consulta: 'nadie' })), []);
  assert.deepEqual(nombres(listaDeAsistencia(feriales, marcas, { filtro: 'sin_marcar' })), ['Zoila Ferial', 'Permanente Por Día']);
  assert.deepEqual(nombres(listaDeAsistencia(feriales, marcas, { filtro: 'marcados' })), ['Ana Ferial']);

  // El que se está cobrando (id del comerciante) sale aparte; uno que no cobra por día no aparece.
  const cobrando = listaDeAsistencia(feriales, marcas, { actualId: 1 });
  assert.equal(cobrando.actual.nombresRazonSocial, 'Zoila Ferial');
  assert.ok(!nombres(cobrando).includes('Zoila Ferial'));
  assert.equal(listaDeAsistencia(feriales, marcas, { actualId: 4 }).actual, null);
  assert.equal(listaDeAsistencia(feriales, marcas, { actualId: null }).actual, null);
});

test('otro día empieza vacío, pero lo de ayer que no subió se sigue enviando con su fecha', () => {
  let ayer = aplicarMarca(estadoDelDia(null, '2026-11-09'), 11, true);
  ayer = aplicarMarca(ayer, 12, false, new Date(), { motivo: 'no_salio' });
  ayer = marcarEnviadas(ayer, [{ puesto_id: 12, fecha: '2026-11-09', asistio: false, motivo: 'no_salio' }]);
  const hoy = estadoDelDia(ayer, '2026-11-10');
  assert.deepEqual(hoy.marcas, {});
  // Antes se perdía: un día entero sin señal no generaba deuda.
  assert.deepEqual(marcasPendientes(hoy), [{ puesto_id: 11, fecha: '2026-11-09', asistio: true }]);
  assert.deepEqual(estadoDelDia(ayer, '2026-11-09').marcas, ayer.marcas);

  // Pasan dos días sin señal: sigue pendiente, y una vez subida ya no se reenvía.
  const pasado = estadoDelDia(aplicarMarca(hoy, 13, true), '2026-11-11');
  assert.deepEqual(marcasPendientes(pasado).map((item) => [item.puesto_id, item.fecha]), [[11, '2026-11-09'], [13, '2026-11-10']]);
  const subido = marcarEnviadas(pasado, marcasPendientes(pasado));
  assert.deepEqual(marcasPendientes(subido), []);
});

test('una marca rechazada por el servidor no se reintenta y queda con su motivo', () => {
  let estado = aplicarMarca(estadoDelDia(null, '2026-11-10'), 11, true);
  estado = aplicarMarca(estado, 12, true);
  estado = { ...estado, anteriores: [{ puesto_id: 14, fecha: '2026-11-01', asistio: true }] };
  const rechazadas = [
    { puesto_id: 12, fecha: '2026-11-10', error: 'Ana está dada de baja' },
    { puesto_id: 14, fecha: '2026-11-01', error: 'tiene más de 3 días' }
  ];
  const despues = marcarEnviadas(estado, [{ puesto_id: 11, fecha: '2026-11-10', asistio: true }], rechazadas);
  assert.deepEqual(marcasPendientes(despues), []);
  assert.equal(despues.marcas['12'].rechazo, 'Ana está dada de baja');
});

test('las pendientes se suben una vez y un cambio posterior vuelve a quedar pendiente', () => {
  let estado = estadoDelDia(null, '2026-11-10');
  estado = aplicarMarca(estado, 11, true);
  estado = aplicarMarca(estado, 12, false);
  const pendientes = marcasPendientes(estado);
  assert.deepEqual(pendientes, [
    { puesto_id: 11, fecha: '2026-11-10', asistio: true },
    { puesto_id: 12, fecha: '2026-11-10', asistio: false }
  ]);

  // Mientras se subía, el cobrador corrigió el puesto 12: esa marca sigue pendiente.
  const corregido = aplicarMarca(estado, 12, true);
  const tras = marcarEnviadas(corregido, pendientes);
  assert.equal(tras.marcas['11'].enviado, true);
  assert.deepEqual(marcasPendientes(tras), [{ puesto_id: 12, fecha: '2026-11-10', asistio: true }]);
});

test('la observación del cobrador viaja con la marca y un cambio de nota vuelve a quedar pendiente', () => {
  let estado = estadoDelDia(null, '2026-11-10');
  estado = aplicarMarca(estado, 11, true, new Date('2026-11-10T15:00:00Z'), { motivo: 'no_vendio', observacion: '  Dice que no vendió  ' });
  const pendientes = marcasPendientes(estado);
  assert.deepEqual(pendientes, [{ puesto_id: 11, fecha: '2026-11-10', asistio: true, motivo: 'no_vendio', observacion: 'Dice que no vendió' }]);

  const otraNota = aplicarMarca(estado, 11, true, new Date(), { motivo: 'no_vendio', observacion: 'Volver el domingo' });
  assert.equal(marcarEnviadas(otraNota, pendientes).marcas['11'].enviado, false);
  assert.equal(marcarEnviadas(estado, pendientes).marcas['11'].enviado, true);
});

test('volver a tocar Asistió o Faltó conserva la observación solo si sigue siendo coherente', () => {
  const noVendio = { asistio: true, motivo: 'no_vendio', observacion: 'Dice que no vendió' };
  assert.deepEqual(observacionQueSeConserva(noVendio, true), { motivo: 'no_vendio', observacion: 'Dice que no vendió' });
  assert.deepEqual(observacionQueSeConserva(noVendio, false), {}, '"no vendió" no puede ir con una falta');
  assert.deepEqual(observacionQueSeConserva({ asistio: false, motivo: 'no_salio' }, true), {});
  assert.deepEqual(observacionQueSeConserva({ asistio: true, motivo: 'otro', observacion: 'Llegó tarde' }, false), { motivo: 'otro', observacion: 'Llegó tarde' });
  assert.deepEqual(observacionQueSeConserva({ asistio: true }, false), {});
  assert.deepEqual(observacionQueSeConserva(undefined, true), {});
});

test('sin marcar hoy: solo las zonas donde ya se marcó a alguien, con los puestos que faltan', () => {
  const puestos = [
    { puesto_id: 1, zona: 'Feria sábado', comerciante: 'Ana', asistio: true },
    { puesto_id: 2, zona: 'Feria sábado', comerciante: 'Beto', asistio: null },
    { puesto_id: 3, zona: 'Feria sábado', comerciante: 'Caro', asistio: false },
    // La feria del miércoles hoy no sale: nadie marcado, no es un pendiente.
    { puesto_id: 4, zona: 'Feria miércoles', comerciante: 'Dina', asistio: null },
    { puesto_id: 5, zona: 'Feria miércoles', comerciante: 'Elio' },
    // Zona completa: no aparece.
    { puesto_id: 6, zona: 'Mercado', comerciante: 'Fany', asistio: true }
  ];
  const pendientes = puestosSinMarcar(puestos);
  assert.deepEqual(pendientes.map((zona) => [zona.zona, zona.total, zona.sinMarcar.map((puesto) => puesto.puesto_id)]), [['Feria sábado', 3, [2]]]);
  assert.deepEqual(puestosSinMarcar([]), []);
});
