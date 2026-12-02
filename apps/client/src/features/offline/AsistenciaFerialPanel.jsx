import { useState } from 'react';

import { FILTROS_ASISTENCIA, listaDeAsistencia, marcadosDeLaLista, MOTIVOS_OBSERVACION, textoMotivo, zonaDelDiaEditable } from '../../services/asistenciaOffline';

const SIN_NOTA = { motivo: 'no_salio', observacion: '', asistio: false };

function BotonesDeMarca({ asistencia, ferial, marca }) {
  return (
    <>
      <button type="button" className={marca?.asistio === true ? 'primary-button compact' : 'secondary-button compact'} aria-pressed={marca?.asistio === true} onClick={() => asistencia.marcar(ferial.puestoFerialId, true)}>Asistió</button>
      <button type="button" className={marca?.asistio === false ? 'primary-button compact' : 'secondary-button compact'} aria-pressed={marca?.asistio === false} onClick={() => asistencia.marcar(ferial.puestoFerialId, false)}>Faltó</button>
    </>
  );
}

const textoMarca = (marca) => {
  if (!marca) return 'Sin marcar hoy';
  return `${marca.asistio ? 'Asistió' : 'Faltó'}${marca.enviado ? '' : ' · sin subir'}`;
};

/**
 * Asistencia del comerciante que se está cobrando (01/12/2026), dentro del formulario del cobro: se marca
 * ahí mismo, sin buscarlo en la lista del día. Solo aparece si cobra por día y tiene puesto en el padrón.
 */
export function AsistenciaDelCobro({ asistencia, comercianteId }) {
  const { actual } = listaDeAsistencia(asistencia.feriales, asistencia.estado.marcas, { actualId: comercianteId });
  if (!actual) return null;
  const marca = asistencia.estado.marcas[String(actual.puestoFerialId)];
  return (
    <div className="asistencia-del-cobro" aria-label={`Asistencia de hoy de ${actual.nombresRazonSocial}`}>
      <div>
        <span>Asistencia de hoy · {actual.codigoPuesto || 'Puesto conservado'}</span>
        <strong>{textoMarca(marca)}</strong>
        {marca?.rechazo && <small className="status danger">No se registró: {marca.rechazo}</small>}
        {/* RN-05: sin zona confirmada, «Asistió» pide antes la zona de hoy (se elige en la lista del día). */}
        {actual.zonaPorConfirmar && !marca?.zonaId && <small>Su puesto no tiene zona confirmada: elige la zona de hoy en «Asistencia de hoy».</small>}
      </div>
      <div className="asistencia-del-cobro-botones">
        <BotonesDeMarca asistencia={asistencia} ferial={actual} marca={marca} />
      </div>
    </div>
  );
}

/**
 * Panel del cobrador: asistencia del día de quienes cobran por día cobrado (feriales y permanentes con
 * tarifa por día). Se paga solo el día cobrado. El cobrador puede dejar una observación: "no salió" no
 * genera deuda; "no vendió" sí. Funciona sin señal sobre el padrón descargado.
 * Se busca por nombre, DNI/RUC, código o puesto y se filtra por marca (01/12/2026: en una feria llena la
 * lista entera no servía para ubicar a alguien).
 */
export function AsistenciaFerialPanel({ isOnline, jornada, asistencia }) {
  const { feriales, estado } = asistencia;
  const [observando, setObservando] = useState(null);
  const [nota, setNota] = useState(SIN_NOTA);
  const [consulta, setConsulta] = useState('');
  const [filtro, setFiltro] = useState('todos');
  if (!jornada.meta) return null;

  const { lista } = listaDeAsistencia(feriales, estado.marcas, { consulta, filtro });
  const marcados = marcadosDeLaLista(feriales, estado.marcas);
  const cuenta = { sin_marcar: feriales.length - marcados, marcados, todos: feriales.length };

  const abrirObservacion = (puestoId, marca) => {
    setObservando(puestoId);
    setNota(marca?.motivo ? { motivo: marca.motivo, observacion: marca.observacion || '', asistio: marca.asistio } : SIN_NOTA);
  };
  const motivoElegido = MOTIVOS_OBSERVACION.find((item) => item.value === nota.motivo);
  const guardarObservacion = async (event) => {
    event.preventDefault();
    const asistio = motivoElegido?.asistio ?? nota.asistio;
    await asistencia.marcar(observando, asistio, { motivo: nota.motivo, observacion: nota.observacion });
    setObservando(null);
  };

  return (
    <div className="panel field-panel">
      <div className="field-panel-row">
        <div>
          <div className="panel-title">Asistencia de hoy (cobro por día)</div>
          <div className="panel-subtitle">
            {feriales.length
              ? `${marcados} de ${feriales.length} marcados · ${asistencia.pendientes} por subir`
              : 'El padrón descargado no tiene comerciantes que cobren por día con puesto.'}
          </div>
        </div>
        {asistencia.pendientes > 0 && (
          <button type="button" className="secondary-button compact" disabled={!isOnline || asistencia.enviando} onClick={asistencia.enviar}>
            {asistencia.enviando ? 'Subiendo…' : 'Subir'}
          </button>
        )}
      </div>
      {asistencia.mensaje && <div className="form-message">{asistencia.mensaje}</div>}
      {feriales.length > 0 && (
        <div className="asistencia-busqueda">
          <input type="search" aria-label="Buscar en la asistencia por nombre, DNI, código o puesto" placeholder="Buscar: nombre, DNI, código o puesto"
            value={consulta} onChange={(event) => setConsulta(event.target.value)} />
          <div className="asistencia-filtros" role="group" aria-label="Mostrar">
            {FILTROS_ASISTENCIA.map((item) => (
              <button key={item.value} type="button" className={filtro === item.value ? 'primary-button compact' : 'secondary-button compact'}
                aria-pressed={filtro === item.value} onClick={() => setFiltro(item.value)}>
                {item.label} ({cuenta[item.value]})
              </button>
            ))}
          </div>
        </div>
      )}
      {feriales.length > 0 && !lista.length && (
        <div className="empty-state">
          {consulta.trim() ? `Nadie coincide con «${consulta.trim()}»${filtro === 'todos' ? '' : ' en esta vista'}.` : filtro === 'sin_marcar' ? 'Ya marcaste a todos.' : 'Todavía no marcaste a nadie.'}
        </div>
      )}
      <ul className="field-queue" aria-label="Asistencia del día">
        {lista.map((ferial) => {
          const marca = estado.marcas[String(ferial.puestoFerialId)];
          return (
            <li key={ferial.id} className="field-queue-item">
              <div>
                <strong>{ferial.nombresRazonSocial}</strong>
                <span>{ferial.codigoPuesto || 'Puesto conservado'} · {ferial.zona || 'Sin zona'}{marca && !marca.enviado ? ' · sin subir' : ''}</span>
                {marca?.rechazo && <span className="status danger">No se registró: {marca.rechazo}</span>}
                {marca?.motivo && <span>Observación: {textoMotivo(marca.motivo)}{marca.observacion ? ` — ${marca.observacion}` : ''}</span>}
                {/* Zona del día (12/11/2026): si hoy vende en otra zona, se le cobra con el precio de esa zona. */}
                {asistencia.zonas.length > 1 && (
                  <select className="zona-del-dia-select" aria-label={`Zona de hoy de ${ferial.nombresRazonSocial}`}
                    value={String(marca?.zonaId ?? '')}
                    disabled={!zonaDelDiaEditable(marca)}
                    title={zonaDelDiaEditable(marca) ? undefined : 'Marcó «Faltó»: toque «Asistió» para elegir la zona de hoy'}
                    onChange={(event) => asistencia.marcar(ferial.puestoFerialId, true, undefined, event.target.value ? Number(event.target.value) : null)}>
                    <option value="">{ferial.zonaPorConfirmar ? 'Zona sin confirmar: elige la de hoy' : 'Zona de hoy: la de su puesto'}</option>
                    {asistencia.zonas.filter((zona) => ferial.zonaPorConfirmar || String(zona.id) !== String(ferial.zonaPuestoId)).map((zona) => (
                      <option key={zona.id} value={zona.id}>Hoy en {zona.nombre}{zona.precio_dia == null ? ' (sin precio)' : ` (S/ ${Number(zona.precio_dia).toFixed(2)})`}</option>
                    ))}
                  </select>
                )}
              </div>
              <div className="field-queue-actions">
                <BotonesDeMarca asistencia={asistencia} ferial={ferial} marca={marca} />
                <button type="button" className="secondary-button compact" aria-expanded={observando === ferial.puestoFerialId} onClick={() => (observando === ferial.puestoFerialId ? setObservando(null) : abrirObservacion(ferial.puestoFerialId, marca))}>Observación</button>
              </div>
              {observando === ferial.puestoFerialId && (
                <form className="merchant-form-grid" onSubmit={guardarObservacion} aria-label={`Observación de ${ferial.nombresRazonSocial}`}>
                  <select aria-label="Motivo" value={nota.motivo} onChange={(event) => setNota({ ...nota, motivo: event.target.value })}>
                    {MOTIVOS_OBSERVACION.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                  </select>
                  {motivoElegido?.asistio === null && (
                    <select aria-label="Marca" value={nota.asistio ? 'si' : 'no'} onChange={(event) => setNota({ ...nota, asistio: event.target.value === 'si' })}>
                      <option value="si">Asistió</option>
                      <option value="no">Faltó</option>
                    </select>
                  )}
                  <input aria-label="Detalle" maxLength={300} placeholder="Detalle (opcional)" value={nota.observacion} onChange={(event) => setNota({ ...nota, observacion: event.target.value })} />
                  <span className="panel-subtitle">{motivoElegido?.asistio === false ? 'No se le cobra el día.' : motivoElegido?.asistio === true ? 'Estuvo: el día se le cobra igual.' : ''}</span>
                  <button className="primary-button compact" type="submit">Guardar observación</button>
                </form>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
