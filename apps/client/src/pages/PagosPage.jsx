import { Link } from 'react-router-dom';
import { useSisrec } from '../app/SisrecContext';
import { AsistenciaDelCobro, AsistenciaFerialPanel } from '../features/offline/AsistenciaFerialPanel';
import { useAsistenciaFerial } from '../features/offline/useAsistenciaFerial';
import { FieldWorkPanel } from '../features/offline/FieldWorkPanel';
import { QrScanner } from '../features/payments/QrScanner';
import { imprimirReciboEnNavegador, lineasRecibo, shareViaWhatsApp } from '../features/payments/recibo';
import { enviarReciboOficial } from '../features/payments/reciboOficial';
import { usePagos } from '../hooks/usePagos';
import { textoMetodo, textoTarifa } from '../lib/formato';
import { textoTicket } from '../services/ticketsOffline';
import '../features/payments/pagos.css';

// Meses con saldo desde el inicio de cobro; el cobro se aplica al mes elegido (por omisión, el más antiguo).
function UnpaidMonths({ balance, onSelect }) {
  const deuda = balance?.deuda_acumulada;
  const impagos = (deuda?.periodos || []).filter((item) => item.saldo > 0);
  // Se muestra si debe algún mes anterior o más de un mes; si solo debe el mes en curso, basta el desglose.
  if (!deuda || !impagos.length || (impagos.length === 1 && !impagos[0].vencida)) return null;
  return (
    <div className="debt-months">
      <div><span>Deuda acumulada desde {deuda.desde}</span><strong>S/ {Number(deuda.deuda_total).toFixed(2)}</strong></div>
      <label>
        <span>Aplicar el cobro a</span>
        <select value={balance.periodo} onChange={(event) => onSelect(event.target.value)}>
          {impagos.map((item) => <option key={item.periodo} value={item.periodo}>{item.periodo} · debe S/ {item.saldo.toFixed(2)}{item.vencida ? ' (vencido)' : ''}</option>)}
        </select>
      </label>
    </div>
  );
}

function DebtBreakdown({ balance }) {
  if (!balance) return <div className="empty-state">Busca un comerciante para mostrar su liquidación.</div>;
  return (
    <div className="debt-breakdown">
      {balance.cobro_diario
        ? <><div><span>Cobro del día (eventual)</span><strong>S/ {Number(balance.monto_total || 0).toFixed(2)}</strong></div><div><span>Día</span><strong>{balance.dia}</strong></div></>
        : <><div><span>Días cobrados</span><strong>{textoTarifa(balance)}</strong></div><div><span>Periodo</span><strong>{balance.periodo}</strong></div></>}
      <div><span>Pagado</span><strong>S/ {Number(balance.monto_pagado || 0).toFixed(2)}</strong></div>
      <div className="debt-total"><span>Saldo pendiente</span><strong>S/ {balance.saldo.toFixed(2)}</strong></div>
    </div>
  );
}

// Tickets preimpresos: qué números entregar (los siguientes del lote del cobrador), cuántos por serie y
// el botón para anular uno dañado. El monto del cobro es lo que valen los tickets.
function TicketsDelCobro({ pagos }) {
  const { requeridos, entrega, cambiarTickets, anularTicket, tickets } = pagos;
  const monto = requeridos.reduce((total, item) => total + item.valor * item.cantidad, 0);
  return (
    <div className="ticket-panel" aria-label="Tickets a entregar">
      {requeridos.map((item) => (
        <div className="ticket-row" key={item.serie}>
          <span>Tickets de S/ {item.valor.toFixed(2)} ({item.serie}) · quedan {tickets.estado.series[item.serie]?.disponibles.length ?? 0}</span>
          <div className="ticket-stepper">
            <button className="secondary-button compact" type="button" aria-label={`Un ticket ${item.serie} menos`} onClick={() => cambiarTickets(item.serie, -1)}>−</button>
            <strong>{item.cantidad}</strong>
            <button className="secondary-button compact" type="button" aria-label={`Un ticket ${item.serie} más`} onClick={() => cambiarTickets(item.serie, 1)}>+</button>
          </div>
        </div>
      ))}
      <div className="ticket-entrega">
        <span>Cobrar S/ {monto.toFixed(2)}</span>
        <strong>{entrega.tickets.length ? `Entregar ${entrega.tickets.length === 1 ? 'ticket' : 'tickets'} ${entrega.tickets.map((ticket) => textoTicket(ticket.serie, ticket.numero)).join(', ')}` : 'Sin tickets que entregar'}</strong>
      </div>
      {entrega.faltan.length > 0 && <div className="form-message">No te quedan tickets suficientes de {entrega.faltan.map((item) => item.serie).join(' y ')}.</div>}
      <div className="ticket-chips">
        {entrega.tickets.map((ticket) => (
          <button key={`${ticket.serie}-${ticket.numero}`} className="secondary-button compact" type="button" onClick={() => anularTicket(ticket)}>Anular {textoTicket(ticket.serie, ticket.numero)}</button>
        ))}
      </div>
      {tickets.anulacionesPendientes > 0 && <small>{tickets.anulacionesPendientes} anulación(es) por subir.</small>}
      {/* Respuesta del servidor al subir anulaciones (p. ej. un ticket que ya no es del cobrador). */}
      {tickets.mensaje && <small className="form-message">{tickets.mensaje}</small>}
    </div>
  );
}

function AvisoPocosTickets({ tickets }) {
  if (!tickets.pocos.length) return null;
  return (
    <div className="offline-banner" role="status">
      {tickets.pocos.map((item) => `Te quedan ${item.quedan} tickets de S/ ${item.valor.toFixed(2)} (${item.serie})`).join(' · ')}. Pide un lote nuevo a la oficina.
    </div>
  );
}

// Puestos del día (RN-22): con varios puestos y sin marca de hoy, el cobrador desmarca los que no abrieron.
// Cada puesto marcado paga su día; el servidor marca la asistencia de cada uno con el cobro.
function PuestosDelDia({ pagos }) {
  return (
    <fieldset className="zona-del-dia">
      <legend>Puestos que abrieron hoy</legend>
      {pagos.puestosDia.map((puesto) => (
        <label key={puesto.id}>
          <input type="checkbox" checked={pagos.puestosElegidos.includes(Number(puesto.id))} onChange={() => pagos.alternarPuesto(puesto.id)} />
          {' '}{puesto.codigo || `Puesto ${puesto.id}`}{puesto.zona ? ` · ${puesto.zona}` : ''}{puesto.zona_por_confirmar ? ' · zona sin confirmar' : ''}
        </label>
      ))}
      <small>Cada puesto marcado paga su día.</small>
    </fieldset>
  );
}

// Zona del día (12/11/2026): si hoy vende en otra zona porque faltaron otros, se cobra con el precio de esa zona.
// Queda en la auditoría y el administrador la ve en Observaciones.
function ZonaDelDia({ pagos, merchant }) {
  const precio = (zona) => (zona.precio_dia == null ? 'sin precio' : `S/ ${Number(zona.precio_dia).toFixed(2)} por día`);
  return (
    <label className="zona-del-dia">
      <span>Zona de hoy</span>
      <select aria-label="Zona de hoy" value={pagos.zonaDia} onChange={(event) => pagos.setZonaDia(event.target.value)}>
        <option value="">Sin cambio: la ya marcada hoy o la de su puesto{merchant?.zona ? ` (${merchant.zona})` : ''}</option>
        {pagos.zonas.map((zona) => <option key={zona.id} value={zona.id}>{zona.nombre} · {precio(zona)}</option>)}
      </select>
      {pagos.zonaDia && <small>Hoy se cobra con el precio de esa zona. Queda registrado para la oficina.</small>}
      {pagos.faltaZona && <small role="alert">Este puesto no tiene zona confirmada: elige dónde vende hoy.</small>}
    </label>
  );
}

// El recibo en pantalla, con las mismas filas que la imagen que se manda por WhatsApp (lineasRecibo).
function ReceiptCard({ receipt }) {
  const recibo = lineasRecibo(receipt);
  return (
    <div className="receipt-card" id="receiptCard">
      <div className="receipt-header"><strong>{recibo.titulo}</strong><span>{recibo.subtitulo}</span></div>
      <div className="receipt-number">{recibo.numero}</div>
      {recibo.aviso && <div className="receipt-provisional">{recibo.aviso}</div>}
      <div className="receipt-lines">
        {recibo.filas.map(([etiqueta, valor]) => <div key={etiqueta}><span>{etiqueta}</span><strong>{valor}</strong></div>)}
        <div className="receipt-total"><span>Total pagado</span><strong>{recibo.total}</strong></div>
      </div>
      {recibo.qr && (
        <div className="receipt-verify">
          <img src={recibo.qr} alt={`QR para verificar el recibo ${recibo.numero}`} width="120" height="120" />
          <a href={recibo.verificacion} target="_blank" rel="noreferrer">Verificar recibo</a>
        </div>
      )}
      <div className="receipt-actions">
        {/* Sin impresora térmica (12/11/2026): el recibo se manda por WhatsApp como imagen o se guarda en PDF. */}
        <button className="primary-button" type="button" onClick={() => shareViaWhatsApp(receipt)}>Enviar por WhatsApp</button>
        <button className="secondary-button" type="button" onClick={imprimirReciboEnNavegador}>Guardar PDF</button>
      </div>
    </div>
  );
}

function RecentPayments({ cobros, puedeAnular, onAnular, onEnviarRecibo }) {
  return (
    <div className="panel payment-history">
      <div className="panel-heading"><div><div className="panel-title">Cobros recientes</div><div className="panel-subtitle">Estado actualizado al instante</div></div></div>
      {cobros.slice(0, 6).map((item, index) => (
        <div className="payment-row" key={item.comprobante || index}>
          <div><strong>{item.comprobante || `#${item.id}`}</strong><span>{item.comerciante} · {textoMetodo(item.metodo_pago)}</span></div>
          <div><strong>{typeof item.monto === 'number' ? `S/ ${item.monto.toFixed(2)}` : item.monto}</strong><span className={`status ${item.estado === 'observado' ? 'pending' : item.estado === 'anulado' ? 'danger' : 'paid'}`}>{item.estado}</span></div>
          {item.observaciones && <small className="payment-note">Nota del cobrador: {item.observaciones}</small>}
          {item.estado === 'observado' && item.observacion && <small className="payment-note">En revisión: {item.observacion}</small>}
          {item.estado === 'anulado' && item.motivo_anulacion && <small className="payment-void-reason">Anulado{item.anulado_por ? ` por ${item.anulado_por}` : ''}: {item.motivo_anulacion}</small>}
          {/* El recibo oficial con su QR, para volver a mandarlo por WhatsApp (12/11/2026). */}
          {item.comprobante && <button className="secondary-button compact payment-resend" type="button" onClick={() => onEnviarRecibo(item.comprobante)}>Enviar recibo por WhatsApp</button>}
          {puedeAnular && item.estado === 'confirmado' && <button className="secondary-button payment-void" type="button" onClick={() => onAnular(item)}>Anular</button>}
        </div>
      ))}
    </div>
  );
}

export function PagosPage() {
  const { isOnline, jornada, offlineQueue, cobros } = useSisrec();
  const pagos = usePagos();
  const { form, setForm, merchant, balance, suggestion } = pagos;
  // Una sola asistencia para el formulario del cobro y el panel del día: marcar en uno se ve en el otro.
  const asistencia = useAsistenciaFerial({ isOnline, jornadaMeta: jornada.meta });

  return (
    <section className="page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">COBRO / CAMPO Y VENTANILLA</div>
          <h1>Cobro rápido</h1>
          <p>Localiza al comerciante, revisa su saldo y confirma el pago.</p>
        </div>
      </div>
      {!isOnline && <div className="offline-banner">Sin señal: la búsqueda usa el padrón guardado y los cobros se guardan en el celular.</div>}
      <AvisoPocosTickets tickets={pagos.tickets} />
      <div className="payment-workspace">
        <form className="panel payment-form" onSubmit={pagos.submit}>
          <div className="step-label">01 · Localizar comerciante</div>
          {/* Enter busca. El campo está dentro del formulario del cobro: sin el onKeyDown, Enter enviaba
              "Confirmar y emitir comprobante" y cobraba al comerciante que ya estaba en pantalla. */}
          <div className="payment-search">
            <input required aria-label="Buscar comerciante por documento, nombre, puesto o QR" placeholder="DNI, RUC, nombre, puesto o QR" value={form.search} onChange={(event) => setForm({ ...form, search: event.target.value })}
              onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); pagos.findMerchant(); } }} />
            <button className="primary-button" type="button" onClick={pagos.findMerchant}>Buscar</button>
            <button className="secondary-button qr-open-button" type="button" onClick={() => pagos.setShowQrScanner(true)} aria-label="Escanear código QR">▦ <span>Escanear QR</span></button>
          </div>
          {merchant && <div className="merchant-summary"><strong>{merchant.nombre}</strong><span>{merchant.dni_ruc} · {merchant.rubro} · {merchant.zona}</span>{merchant.codigo && <span>Código: {merchant.codigo}</span>}{merchant.codigo_puesto && <span>Puesto: {merchant.codigo_puesto}</span>}</div>}
          {merchant && <AsistenciaDelCobro asistencia={asistencia} comercianteId={merchant.id} />}
          {merchant && balance && (
            <div className="panel express-card">
              <div className="express-head">
                <div>
                  <div className="eyebrow">MODO EXPRESS</div>
                  <strong>{merchant.nombre}</strong>
                </div>
                <button className="primary-button" type="button" onClick={pagos.applySuggestion}>Cobrar sugerido</button>
              </div>
              <div className="express-grid">
                <div><span>Saldo pendiente</span><strong>S/ {Number(balance.saldo || 0).toFixed(2)}</strong></div>
                <div><span>Sugerencia</span><strong>S/ {Number(suggestion.suggestedAmount || 0).toFixed(2)}</strong></div>
              </div>
              <div className="express-last">{suggestion.lastLabel}</div>
            </div>
          )}
          <div className="step-label">02 · Revisar deuda</div>
          <UnpaidMonths balance={balance} onSelect={pagos.elegirPeriodo} />
          <DebtBreakdown balance={balance} />
          <div className="step-label">03 · Confirmar cobro</div>
          {/* Sin puesto no hay dónde marcar el día: el servidor rechazaba el cobro y parecía uno ya hecho (07/12/2026). */}
          {pagos.sinPuesto && (
            <div className="form-error" role="alert">
              {merchant.nombre} no tiene puesto: no se le puede cobrar el día. Asígnele uno en <Link to="/sitios">Sitios de venta</Link> y vuelva a buscarlo.
            </div>
          )}
          {/* Hoy ya pagado (o marcado «no salió»): volver a cobrar lo rechaza el servidor (07/12/2026). */}
          {pagos.hoyCerrado && <div className="form-message" role="status">{pagos.textoHoyCerrado}</div>}
          {pagos.puestosDia.length > 0 && <PuestosDelDia pagos={pagos} />}
          {pagos.muestraZonaDia && !pagos.hoyCerrado && !pagos.sinPuesto && <ZonaDelDia pagos={pagos} merchant={merchant} />}
          {pagos.usaTickets && !pagos.hoyCerrado && !pagos.sinPuesto && <TicketsDelCobro pagos={pagos} />}
          <div className="payment-fields">
            <input required min="0.01" max={pagos.cobraHoy ? undefined : balance?.saldo || undefined} step="0.01" type="number" placeholder="Monto a cobrar" aria-label="Monto a cobrar" readOnly={pagos.usaTickets} title={pagos.usaTickets ? 'El monto es lo que valen los tickets a entregar' : undefined} value={form.monto} onChange={(event) => setForm({ ...form, monto: event.target.value })} />
          </div>
          <input placeholder="Observaciones (opcional)" maxLength={500} value={form.observaciones} onChange={(event) => setForm({ ...form, observaciones: event.target.value })} />
          {pagos.message && <div className="form-message">{pagos.message}</div>}
          <button className="primary-button payment-submit" disabled={!merchant || !balance || pagos.sinPuesto || Boolean(pagos.hoyCerrado) || (balance.saldo <= 0 && !pagos.cobraHoy)} type="submit">Confirmar y emitir comprobante</button>
          {pagos.receipt && <ReceiptCard receipt={pagos.receipt} />}
        </form>
        <div className="payment-side">
          <FieldWorkPanel isOnline={isOnline} jornada={jornada} queue={offlineQueue} />
          <AsistenciaFerialPanel isOnline={isOnline} jornada={jornada} asistencia={asistencia} />
          <RecentPayments cobros={cobros} puedeAnular={pagos.puedeAnular} onAnular={pagos.anularCobro} onEnviarRecibo={pagos.enviarRecibo} />
        </div>
      </div>
      {pagos.showQrScanner && <QrScanner onScan={pagos.scanQr} onClose={() => pagos.setShowQrScanner(false)} />}
    </section>
  );
}
