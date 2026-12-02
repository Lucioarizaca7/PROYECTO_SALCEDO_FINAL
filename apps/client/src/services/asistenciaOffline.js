/**
 * Asistencia del día en el celular: lista de quienes cobran por día cobrado (el ferial y el permanente con
 * tarifa por día) del padrón de la jornada, y marcas del día (asistió / faltó, con una observación opcional)
 * que esperan subir al servidor. Lógica pura; el almacenamiento lo pone el hook.
 *
 * Estado guardado: { clave: 'asistencias', fecha: 'AAAA-MM-DD',
 *                    marcas: { [puestoId]: { asistio, motivo, observacion, enviado, marcadoEn } } }
 */

import { buscarEnPadron } from './jornadaOffline.js';

export const CLAVE_ASISTENCIAS = 'asistencias';

/**
 * Observaciones del cobrador. "No salió" es una falta: no genera deuda. "No vendió" y "Se negó a pagar" son
 * asistencias: el comerciante estuvo y el día se debe. "Otro" va con la marca que elija el cobrador.
 */
export const MOTIVOS_OBSERVACION = [
  { value: 'no_salio', label: 'No salió', asistio: false },
  { value: 'no_vendio', label: 'Dice que no vendió', asistio: true },
  { value: 'se_nego_a_pagar', label: 'Se negó a pagar', asistio: true },
  { value: 'otro', label: 'Otro', asistio: null }
];

export const textoMotivo = (motivo) => MOTIVOS_OBSERVACION.find((item) => item.value === motivo)?.label || '';

/**
 * Al tocar Asistió / Faltó sobre una marca con observación, la observación se conserva si sigue siendo
 * coherente con la nueva marca ("no vendió" con asistió, "otro" con cualquiera); si no, se descarta.
 */
export function observacionQueSeConserva(marca, asistio) {
  if (!marca?.motivo && !marca?.observacion) return {};
  const implicada = MOTIVOS_OBSERVACION.find((item) => item.value === marca.motivo)?.asistio ?? null;
  if (implicada !== null && implicada !== Boolean(asistio)) return {};
  return { motivo: marca.motivo ?? null, observacion: marca.observacion ?? null };
}

/**
 * Elegir la zona de hoy marca «Asistió» (vende hoy en esa zona). Con la marca en «Faltó» no se ofrece:
 * antes cambiarla pasaba al comerciante a «Asistió» y se le cobraba el día sin que nadie lo pidiera
 * (auditoría del 18/11/2026). Para elegirla, primero se toca «Asistió».
 */
export const zonaDelDiaEditable = (marca) => marca?.asistio !== false;

/**
 * Cuántos de la lista ya tienen marca hoy. Solo cuenta los puestos de la lista: una marca de alguien que
 * salió del padrón (dado de baja después de marcarlo) se conserva para subirla, pero no infla el
 * contador ("45 de 41 marcados", auditoría del 18/11/2026).
 */
export function marcadosDeLaLista(feriales = [], marcas = {}) {
  return feriales.filter((ferial) => marcas[String(ferial.puestoFerialId)]).length;
}

/** Comerciantes del padrón con el puesto donde se marca su asistencia, ordenados por puesto y nombre. */
export function ferialesDelPadron(padron = []) {
  // El servidor solo entrega puesto_ferial_id a quien cobra por día cobrado.
  return padron
    .filter((item) => item.puestoFerialId)
    .sort((a, b) => String(a.codigoPuesto || '~').localeCompare(String(b.codigoPuesto || '~'))
      || String(a.nombresRazonSocial).localeCompare(String(b.nombresRazonSocial)));
}

export const FILTROS_ASISTENCIA = [
  { value: 'sin_marcar', label: 'Sin marcar' },
  { value: 'marcados', label: 'Marcados' },
  { value: 'todos', label: 'Todos' }
];

/**
 * Lo que muestra el panel de asistencia (01/12/2026: con la lista entera, en una feria llena costaba ubicar
 * a quien se está cobrando).
 *   actual  el comerciante abierto en el cobro (actualId), si cobra por día: se muestra aparte, arriba.
 *   lista   el resto, filtrado por la búsqueda (nombre, DNI/RUC, código o puesto, como el buscador del cobro)
 *           y por la marca: 'sin_marcar', 'marcados' o 'todos'.
 */
export function listaDeAsistencia(feriales = [], marcas = {}, { consulta = '', filtro = 'todos', actualId = null } = {}) {
  const marcado = (ferial) => Boolean(marcas[String(ferial.puestoFerialId)]);
  const pasa = (ferial) => (filtro === 'sin_marcar' ? !marcado(ferial) : filtro === 'marcados' ? marcado(ferial) : true);
  const actual = actualId === null || actualId === undefined || actualId === ''
    ? null
    : feriales.find((ferial) => String(ferial.id) === String(actualId)) || null;
  const encontrados = String(consulta || '').trim() ? buscarEnPadron(feriales, consulta, feriales.length) : feriales;
  return { actual, lista: encontrados.filter((ferial) => ferial !== actual && pasa(ferial)) };
}

/**
 * Las marcas en pantalla son las del día: otro día empieza vacío. Las de un día anterior que no llegaron a
 * subir pasan a `anteriores` y se siguen enviando con su fecha. Antes se perdían: un día entero sin señal
 * no generaba deuda (revisión del 11/11/2026).
 */
export function estadoDelDia(guardado, hoy) {
  if (guardado && guardado.fecha === hoy) return { ...guardado, anteriores: guardado.anteriores || [] };
  const anteriores = guardado ? marcasPendientes(guardado) : [];
  return { clave: CLAVE_ASISTENCIAS, fecha: hoy, marcas: {}, anteriores };
}

// zonaId: la zona del día (12/11/2026), si hoy vende en otra zona que la de su puesto; null = la de su puesto.
// Sin zonaId nueva se conserva la que ya tenía la marca.
export function aplicarMarca(estado, puestoId, asistio, ahora = new Date(), { motivo = null, observacion = null, zonaId } = {}) {
  const nota = String(observacion || '').trim().slice(0, 300);
  const anterior = estado.marcas[String(puestoId)];
  const zona = zonaId === undefined ? (anterior?.zonaId ?? null) : (zonaId ? Number(zonaId) : null);
  return {
    ...estado,
    marcas: {
      ...estado.marcas,
      [String(puestoId)]: { asistio: Boolean(asistio), motivo: motivo || null, observacion: nota || null, zonaId: zona, enviado: false, marcadoEn: ahora.toISOString() }
    }
  };
}

/** Lo que falta subir (de días anteriores y de hoy), con la forma que espera POST /asistencias. */
export function marcasPendientes(estado) {
  return [...(estado.anteriores || []), ...Object.entries(estado.marcas)
    .filter(([, marca]) => !marca.enviado)
    .map(([puestoId, marca]) => ({
      puesto_id: Number(puestoId),
      fecha: estado.fecha,
      asistio: marca.asistio,
      ...(marca.motivo ? { motivo: marca.motivo } : {}),
      ...(marca.observacion ? { observacion: marca.observacion } : {}),
      ...(marca.zonaId ? { zona_id: Number(marca.zonaId) } : {})
    }))];
}

const mismaMarca = (actual, enviada) => actual.asistio === enviada.asistio
  && (actual.motivo ?? null) === (enviada.motivo ?? null)
  && (actual.observacion ?? null) === (enviada.observacion ?? null)
  && Number(actual.zonaId ?? actual.zona_id ?? 0) === Number(enviada.zona_id ?? enviada.zonaId ?? 0);

const mismoDia = (item, otra) => Number(item.puesto_id) === Number(otra.puesto_id) && item.fecha === otra.fecha;

/**
 * Tras subirlas: solo se marcan como enviadas las que no cambiaron mientras tanto. Las que el servidor
 * rechazó (dado de baja, fecha muy antigua) tampoco se reintentan: reenviarlas daría el mismo error.
 */
export function marcarEnviadas(estado, enviadas, rechazadas = []) {
  const marcas = { ...estado.marcas };
  for (const item of enviadas) {
    const actual = item.fecha === estado.fecha ? marcas[String(item.puesto_id)] : null;
    if (actual && mismaMarca(actual, item)) marcas[String(item.puesto_id)] = { ...actual, enviado: true };
  }
  for (const item of rechazadas) {
    const actual = item.fecha === estado.fecha ? marcas[String(item.puesto_id)] : null;
    if (actual) marcas[String(item.puesto_id)] = { ...actual, enviado: true, rechazo: item.error || 'Rechazada' };
  }
  const anteriores = (estado.anteriores || []).filter((item) => !enviadas.some((otra) => mismoDia(item, otra) && mismaMarca(item, otra))
    && !rechazadas.some((otra) => mismoDia(item, otra)));
  return { ...estado, marcas, anteriores };
}

/**
 * Puestos sin marcar hoy, por zona (RN-26): lo que el cobrador revisa antes de cerrar su caja.
 * Recibe los puestos de GET /asistencias del día. Solo entran las zonas donde hoy ya se marcó al menos un
 * puesto: una feria que hoy no sale no tiene nada pendiente, y sin esto saldría entera como "sin marcar".
 */
export function puestosSinMarcar(puestos = []) {
  const zonas = new Map();
  for (const puesto of puestos) {
    const nombre = puesto.zona || 'Sin zona';
    if (!zonas.has(nombre)) zonas.set(nombre, { zona: nombre, total: 0, sinMarcar: [] });
    const zona = zonas.get(nombre);
    zona.total += 1;
    if (typeof puesto.asistio !== 'boolean') zona.sinMarcar.push(puesto);
  }
  return [...zonas.values()].filter((zona) => zona.sinMarcar.length && zona.sinMarcar.length < zona.total);
}
