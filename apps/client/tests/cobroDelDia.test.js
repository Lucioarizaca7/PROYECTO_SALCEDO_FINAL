/**
 * Puestos del día al cobrar (RN-22) y zona del día en un puesto sin zona confirmada (RN-05): src/lib/cobroDelDia.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { faltaZonaDelDia, montoDePuestos, puestosParaElegir, pagadoTrasCobro, requeridosConPuestos, sinPuestoParaCobrar, diaDeHoyCerrado } from '../src/lib/cobroDelDia.js';

const puestos = [
  { id: 1, codigo: 'A-01', zona_id: 10, zona_por_confirmar: false },
  { id: 2, codigo: 'A-02', zona_id: 10, zona_por_confirmar: false },
  { id: 3, codigo: 'B-07', zona_id: 20, zona_por_confirmar: true }
];
const S3 = { serie: 'S3', valor: 3 };
const S2 = { serie: 'S2', valor: 2 };
const serieDePuesto = (puesto) => (puesto.zona_id === 10 ? S3 : S2);

test('se elige entre los puestos solo con dos o más y sin marca de hoy', () => {
  assert.deepEqual(puestosParaElegir({ puestos, marcado_hoy: false }, true), puestos);
  assert.deepEqual(puestosParaElegir({ puestos, marcado_hoy: true }, true), [], 'con marca mandan las marcas');
  assert.deepEqual(puestosParaElegir({ puestos: puestos.slice(0, 1), marcado_hoy: false }, true), []);
  assert.deepEqual(puestosParaElegir({ puestos, marcado_hoy: false }, false), [], 'un mes atrasado no marca el día');
  assert.deepEqual(puestosParaElegir(null, true), []);
});

test('cada puesto elegido suma un ticket de la serie de su zona; el principal ya venía contado', () => {
  const base = [{ serie: 'S3', valor: 3, cantidad: 1 }];
  assert.deepEqual(requeridosConPuestos(base, { puestos, elegidos: [1, 2, 3], serieDePuesto }),
    [{ serie: 'S3', valor: 3, cantidad: 2 }, { serie: 'S2', valor: 2, cantidad: 1 }]);
  assert.deepEqual(requeridosConPuestos(base, { puestos, elegidos: [1], serieDePuesto }), base);
  assert.deepEqual(requeridosConPuestos(base, { puestos, elegidos: [3], serieDePuesto }),
    [{ serie: 'S3', valor: 3, cantidad: 0 }, { serie: 'S2', valor: 2, cantidad: 1 }], 'el principal no abrió');
  assert.deepEqual(base, [{ serie: 'S3', valor: 3, cantidad: 1 }], 'no cambia la lista recibida');
});

test('con zona del día todos los puestos elegidos van a la serie de esa zona', () => {
  const base = [{ serie: 'S2', valor: 2, cantidad: 1 }, { serie: 'S3', valor: 3, cantidad: 0 }];
  assert.deepEqual(requeridosConPuestos(base, { puestos, elegidos: [1, 2, 3], serieDePuesto, serieZona: S2 }),
    [{ serie: 'S2', valor: 2, cantidad: 3 }, { serie: 'S3', valor: 3, cantidad: 0 }]);
});

test('sin tickets, el monto de hoy es la suma del precio de cada puesto elegido', () => {
  const precioDePuesto = (puesto) => (puesto.zona_id === 10 ? 3 : 2);
  assert.equal(montoDePuestos({ puestos, elegidos: [1, 3], precioDePuesto }), 5);
  assert.equal(montoDePuestos({ puestos, elegidos: [1, 2, 3], precioDePuesto, precioZona: 2 }), 6);
  assert.equal(montoDePuestos({ puestos, elegidos: [3], precioDePuesto: () => null }), null, 'una zona sin precio no se suma a ciegas');
});

test('un puesto sin zona confirmada pide la zona de hoy, salvo que ya esté marcado', () => {
  const delDia = { puestos, marcado_hoy: false };
  assert.equal(faltaZonaDelDia(delDia, { elegidos: [1, 2] }), false);
  assert.equal(faltaZonaDelDia(delDia, { elegidos: [1, 3] }), true);
  assert.equal(faltaZonaDelDia(delDia, { elegidos: [1, 3], zonaDia: '20' }), false);
  assert.equal(faltaZonaDelDia({ puestos, marcado_hoy: true }, { elegidos: [3] }), false);
  // Sin selector, el cobro marca el puesto principal.
  assert.equal(faltaZonaDelDia({ puestos: [puestos[2]], marcado_hoy: false }), true);
  assert.equal(faltaZonaDelDia({ puestos: [puestos[0]], marcado_hoy: false }), false);
  assert.equal(faltaZonaDelDia(delDia, { elegidos: [3], cobraHoy: false }), false);
});

test('después de un cobro en línea «Pagado» suma lo cobrado y el saldo es el que dio el servidor', () => {
  const antes = { periodo: '2026-11', monto_total: 3, monto_pagado: 0, saldo: 3, estado: 'pendiente' };
  assert.deepEqual(pagadoTrasCobro(antes, { monto: '3.00', saldo_restante: 0 }), { ...antes, monto_pagado: 3, saldo: 0, estado: 'pagado' });
  const parcial = pagadoTrasCobro({ ...antes, monto_total: 5, saldo: 5 }, { monto: 2, saldo_restante: '3.00' });
  assert.equal(parcial.monto_pagado, 2);
  assert.equal(parcial.saldo, 3);
  assert.equal(parcial.estado, 'pendiente');
  assert.equal(antes.monto_pagado, 0, 'no modifica la liquidación anterior');
});

test('sin puesto no se puede cobrar el día; con deuda o sin señal, sí', () => {
  const sinPuestos = { saldo: 0, puestos_del_dia: { puestos: [], marcado_hoy: false } };
  assert.equal(sinPuestoParaCobrar(sinPuestos, true), true);
  assert.equal(sinPuestoParaCobrar(sinPuestos, false), false, 'pagando un mes anterior no se marca el día');
  assert.equal(sinPuestoParaCobrar({ ...sinPuestos, saldo: 6 }, true), false, 'la deuda de antes se puede pagar');
  assert.equal(sinPuestoParaCobrar({ ...sinPuestos, offline: true }, true), false, 'sin señal el cobro entra observado');
  assert.equal(sinPuestoParaCobrar({ saldo: 0 }, true), false, 'sin datos de puestos no se bloquea');
  assert.equal(sinPuestoParaCobrar({ saldo: 0, puestos_del_dia: { puestos } }, true), false);
});

test('el día de hoy ya pagado o marcado sin cobro no se vuelve a cobrar', () => {
  const hoy = '2026-12-07';
  const pagado = { saldo: 0, dias_cobrados: [{ fecha: hoy, puesto_id: 1, monto: 3 }], puestos_del_dia: { puestos, marcado_hoy: true } };
  assert.equal(diaDeHoyCerrado(pagado, true, hoy), 'pagado');
  assert.equal(diaDeHoyCerrado({ ...pagado, dias_cobrados: [] }, true, hoy), 'sin_cobro', 'marcado «no salió»');
  assert.equal(diaDeHoyCerrado({ ...pagado, saldo: 3 }, true, hoy), null, 'con saldo se cobra');
  assert.equal(diaDeHoyCerrado({ ...pagado, puestos_del_dia: { puestos, marcado_hoy: false } }, true, hoy), null, 'sin marca el cobro marca el día');
  assert.equal(diaDeHoyCerrado({ ...pagado, offline: true }, true, hoy), null, 'sin señal no se bloquea');
  assert.equal(diaDeHoyCerrado(pagado, false, hoy), null, 'pagando un mes anterior');
});
