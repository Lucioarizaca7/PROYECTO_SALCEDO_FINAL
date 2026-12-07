import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';

import { pool, withTransaction, closePool, testSchema } from './pg.js';
import { config } from './config.js';
import { ValidationError, NotFoundError, ConflictError, ForbiddenError } from './errors.js';
import { pronosticarSeries } from './prediccion.js';
import { veredictoRecaudacion } from './veredictoRecaudacion.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

// Las fechas se guardan en UTC (TIMESTAMPTZ); se muestran y agrupan por día y mes de Lima,
// así un cobro de las 19:30 del 31 en Salcedo no cuenta para el mes siguiente.
const LOCAL = (column) => `(${column} AT TIME ZONE '${config.timeZone}')`;
const TS = (column) => `to_char(${LOCAL(column)}, 'YYYY-MM-DD HH24:MI:SS')`;
const DAY = (column) => `to_char(${column}, 'YYYY-MM-DD')`; // solo para columnas DATE

const rows = async (db, text, params = []) => (await db.query(text, params)).rows;
const first = async (db, text, params = []) => (await rows(db, text, params))[0] ?? null;
const cleanText = (value, max) => String(value ?? '').trim().slice(0, max) || null;

function toJson(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') return JSON.stringify(value);
  try {
    JSON.parse(value);
    return value;
  } catch {
    return JSON.stringify({ raw: value });
  }
}

const limaDate = new Intl.DateTimeFormat('en-CA', { timeZone: config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });

// Fecha (AAAA-MM-DD) y periodo (AAAA-MM) según el calendario de Salcedo, no el de UTC.
export const todayInLima = (date = new Date()) => limaDate.format(date);
export const currentPeriod = (date = new Date()) => todayInLima(date).slice(0, 7);

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

// ---------------------------------------------------------------------------
// Inicialización: migraciones versionadas + datos base
// ---------------------------------------------------------------------------

async function runMigrations() {
  if (testSchema) {
    // Limpia esquemas de ejecuciones de prueba anteriores cuyo proceso ya terminó.
    const stale = await rows(pool, `SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'sisrec\\_test\\_%'`);
    for (const { schema_name: name } of stale) {
      const pid = Number(name.replace('sisrec_test_', ''));
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      if (!alive && name !== testSchema) await pool.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
    }
    await pool.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${testSchema}`);
  }

  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, aplicada_en TIMESTAMPTZ NOT NULL DEFAULT now())');
  const files = readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort();
  const applied = new Set((await rows(pool, 'SELECT name FROM schema_migrations')).map((row) => row.name));

  // Base creada antes del registro de migraciones (script migrate-sqlite-to-pg).
  if (!applied.size) {
    const legacy = await first(pool, `SELECT to_regclass(current_schema() || '.comerciantes') AS t`);
    if (legacy?.t) {
      await pool.query(`INSERT INTO schema_migrations(name) VALUES ('0001_esquema_sisrec.sql') ON CONFLICT DO NOTHING`);
      applied.add('0001_esquema_sisrec.sql');
    }
  }

  for (const file of files) {
    if (applied.has(file)) continue;
    await pool.query(readFileSync(join(migrationsDir, file), 'utf8'));
    await pool.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
  }
}

// Catálogo de rubros: hace falta en cualquier entorno para registrar comerciantes.
async function seedCatalogs() {
  const rubros = [
    ['comida', 'Comida y venta de alimentos'],
    ['ropa', 'Venta de ropa y textiles'],
    ['zapatillas', 'Calzado y zapatillas'],
    ['otros', 'Otros rubros']
  ];
  for (const [nombre, descripcion] of rubros) {
    await pool.query('INSERT INTO rubros (nombre, descripcion) VALUES ($1, $2) ON CONFLICT (nombre) DO NOTHING', [nombre, descripcion]);
  }
}

// Usuarios con claves conocidas y datos de ejemplo: nunca en producción.
// En producción el primer administrador se crea con `npm run crear-admin`.
async function seedDemoData() {
  const hasUsers = await first(pool, 'SELECT 1 AS ok FROM usuarios LIMIT 1');
  if (config.isProduction) {
    if (!hasUsers) console.warn('No hay usuarios. Cree el primer administrador con: npm run crear-admin');
    return;
  }
  if (hasUsers) return;

  await withTransaction(async (client) => {
    const roleRows = await rows(client, 'SELECT id, codigo FROM roles');
    const roleId = Object.fromEntries(roleRows.map((row) => [row.codigo, row.id]));
    const demoUsers = [
      ['Administrador', 'admin@salcedo.gob.pe', 'admin123', 'super_admin'],
      ['Cobrador Principal', 'cobrador@salcedo.gob.pe', 'cobro123', 'cobrador'],
      ['Auditor Municipal', 'auditor@salcedo.gob.pe', 'audit123', 'auditor'],
      ['Comerciante Demo', 'comerciante@salcedo.gob.pe', 'comercio123', 'comerciante']
    ];
    for (const [nombre, email, password, rol] of demoUsers) {
      await client.query(
        'INSERT INTO usuarios (nombre, email, password_hash, rol_id) VALUES ($1, $2, $3, $4)',
        [nombre, email, bcrypt.hashSync(password, config.bcryptSaltRounds), roleId[rol]]
      );
    }

    // Cada zona es un sector con su tipo de vía y su precio por día (13/11/2026): S/ 3 asfaltada, S/ 2 sin asfaltar.
    const zonas = [
      ['Mercado Central', 'Zona central del mercado', 'asfaltada', 3],
      ['Parque Principal', 'Zona comercial del parque', 'sin_asfaltar', 2],
      ['Zona Norte', 'Sector norte del centro poblado', 'sin_asfaltar', 2]
    ];
    for (const [nombre, descripcion, tipoVia] of zonas) {
      await client.query('INSERT INTO zonas (nombre, descripcion, tipo_via) VALUES ($1, $2, $3) ON CONFLICT (nombre) DO NOTHING', [nombre, descripcion, tipoVia]);
    }

    const zonaId = async (nombre) => (await first(client, 'SELECT id FROM zonas WHERE nombre = $1', [nombre])).id;
    const rubroId = async (nombre) => (await first(client, 'SELECT id FROM rubros WHERE nombre = $1', [nombre])).id;

    for (const [nombre, , , precio] of zonas) {
      await client.query(
        `INSERT INTO tarifas (zona_id, tipo_tarifa, monto_fijo, monto_variable, unidad_medida, vigencia_inicio, norma)
         SELECT $1, 'fija', $2, 0, 'dia', '2026-01-01', 'Datos de demostración'
         WHERE NOT EXISTS (SELECT 1 FROM tarifas WHERE zona_id = $1 AND activo)`,
        [await zonaId(nombre), precio]
      );
    }

    const admin = await first(client, `SELECT id FROM usuarios WHERE email = 'admin@salcedo.gob.pe'`);
    const demo = await first(client, `
      INSERT INTO comerciantes (dni_ruc, nombre, rubro_id, zona_id, tipo_comerciante, estado, usuario_creador_id)
      VALUES ('20123456780', 'Comerciante Demo', $1, $2, 'ferial', 'activo', $3) RETURNING id`,
    [await rubroId('comida'), await zonaId('Mercado Central'), admin.id]);
    await client.query(
      `INSERT INTO puestos (comerciante_id, zona_id, codigo_puesto, direccion, metros_cuadrados, estado, latitud, longitud)
       VALUES ($1, $2, 'S-001', 'Mercado Central - Local 1', 12, 'ocupado', -15.8997, -70.5881)`,
      [demo.id, await zonaId('Mercado Central')]
    );
    await client.query(
      `INSERT INTO comerciante_preferencias (comerciante_id, clave, valor) VALUES ($1, 'notificaciones_activadas', 'true'), ($1, 'moneda_preferida', 'PEN')`,
      [demo.id]
    );
  });
}

// La pantalla de acceso del cliente anuncia admin@sisrec.demo; solo existe fuera de producción.
async function ensureDemoAdmin() {
  if (config.isProduction) return;
  await pool.query(`
    INSERT INTO usuarios (nombre, email, password_hash, rol_id)
    SELECT 'Administrador Demo', 'admin@sisrec.demo', $1, r.id FROM roles r WHERE r.codigo = 'super_admin'
    ON CONFLICT (email) DO NOTHING`, [bcrypt.hashSync('sisrec2026', config.bcryptSaltRounds)]);
}

// Dinero en céntimos, como NUMERIC(12,2): la base guarda exacto y pg lo entrega como número JS (pg.js), así que
// toda suma o monto de entrada se redondea a 2 decimales antes de compararlo o escribirlo.
const dinero = (value) => Number(Number(value || 0).toFixed(2));

export async function initializeDatabase({ seed = true } = {}) {
  await runMigrations();
  await seedCatalogs();
  if (seed) {
    await seedDemoData();
    await ensureDemoAdmin();
  }
  return pool;
}

// Cuentas reales del personal (en producción no hay semilla): super_admin, cobrador o auditor.
const ROLES_PERSONAL = ['super_admin', 'cobrador', 'auditor'];

export async function createUser({ nombre, email, password, rol = 'cobrador' }, db = pool) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanName = String(nombre || '').trim();
  const cleanRol = String(rol || '').trim();
  if (!ROLES_PERSONAL.includes(cleanRol)) throw new ValidationError(`El rol debe ser uno de: ${ROLES_PERSONAL.join(', ')}`);
  if (!cleanName) throw new ValidationError('El nombre es obligatorio');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw new ValidationError('Correo no válido');
  if (String(password || '').length < MIN_CLAVE) throw new ValidationError(`La contraseña debe tener al menos ${MIN_CLAVE} caracteres`);

  const created = await first(db, `
    INSERT INTO usuarios (nombre, email, password_hash, rol_id)
    SELECT $1, $2, $3, r.id FROM roles r WHERE r.codigo = $4
    ON CONFLICT (email) DO NOTHING
    RETURNING id`, [cleanName, cleanEmail, bcrypt.hashSync(String(password), config.bcryptSaltRounds), cleanRol]);
  if (!created) throw new ConflictError(`Ya existe un usuario con el correo ${cleanEmail}`);
  return { id: Number(created.id), nombre: cleanName, email: cleanEmail, rol: cleanRol };
}

export async function createAdminUser({ nombre, email, password }) {
  return createUser({ nombre, email, password, rol: 'super_admin' });
}

// ---------------------------------------------------------------------------
// Usuarios del personal: pantalla Usuarios (solo super_admin; decisiones del usuario, 13/11/2026)
// ---------------------------------------------------------------------------
// Se crean super_admin, cobradores y auditores. Un usuario no se borra, se desactiva: sus cobros, cierres de
// caja y la auditoría guardan quién los hizo. La clave nueva no obliga a cambiarla al entrar.

export const MIN_CLAVE = 10;

const USUARIO_SELECT = `
  SELECT u.id, u.nombre, u.email, r.codigo AS rol, u.activo, u.creado_en,
         (SELECT max(s.ultimo_uso_en) FROM sesiones_dispositivo s WHERE s.usuario_id = u.id) AS ultimo_ingreso,
         (SELECT COALESCE(json_agg(cz.zona_id ORDER BY cz.zona_id), '[]'::json) FROM cobrador_zonas cz WHERE cz.cobrador_id = u.id) AS zonas_asignadas
  FROM usuarios u JOIN roles r ON r.id = u.rol_id`;

const usuarioFila = (row) => row && { ...row, id: Number(row.id) };

// Nunca devuelve el hash de la clave: lo usan la pantalla y la auditoría (payload previo y nuevo).
export async function getUsuario(db, id) {
  return usuarioFila(await first(db, `${USUARIO_SELECT} WHERE u.id = $1`, [Number(id)]));
}

export async function getUsuarios(db) {
  return (await rows(db, `${USUARIO_SELECT} WHERE r.codigo = ANY($1) ORDER BY u.activo DESC, r.codigo, u.nombre`, [ROLES_PERSONAL]))
    .map(usuarioFila);
}

// Cierra todas las sesiones del usuario y devuelve sus ids, para que la ruta corte también los tokens de
// acceso que siguen vigentes (markSessionRevoked); si no, el usuario seguiría hasta 15 minutos más.
async function cerrarSesionesDe(client, usuarioId, { revocadoPor, motivo, excepto = null }) {
  const cerradas = await rows(client, `
    UPDATE sesiones_dispositivo SET revocado_en = now(), revocado_por = $2, motivo_revocacion = $3
    WHERE usuario_id = $1 AND revocado_en IS NULL AND ($4::bigint IS NULL OR id <> $4)
    RETURNING id`, [Number(usuarioId), revocadoPor ? Number(revocadoPor) : null, motivo, excepto ? Number(excepto) : null]);
  return cerradas.map((row) => Number(row.id));
}

/**
 * Desactiva o reactiva una cuenta. Desactivar cierra sus sesiones al instante.
 * No se puede desactivar la propia cuenta ni al último super_admin activo: nadie podría volver a entrar
 * a administrar (bloquea las filas de super_admin para que dos desactivaciones a la vez no dejen cero).
 */
export async function cambiarEstadoUsuario(db, id, activo, { actorId }) {
  const usuarioId = Number(id);
  const quiereActivo = activo === true || activo === 'true';
  if (activo !== true && activo !== false && activo !== 'true' && activo !== 'false') throw new ValidationError('Indique si la cuenta queda activa o desactivada');
  return withTransaction(async (client) => {
    const actual = await first(client, `
      SELECT u.id, u.activo, r.codigo AS rol FROM usuarios u JOIN roles r ON r.id = u.rol_id
      WHERE u.id = $1 FOR UPDATE OF u`, [usuarioId]);
    if (!actual || !ROLES_PERSONAL.includes(actual.rol)) throw new NotFoundError('Usuario no encontrado');
    if (actual.activo === quiereActivo) return { usuario: await getUsuario(client, usuarioId), sesionesCerradas: [], sinCambio: true };

    let sesionesCerradas = [];
    if (!quiereActivo) {
      if (usuarioId === Number(actorId)) throw new ValidationError('No puede desactivar su propia cuenta');
      if (actual.rol === 'super_admin') {
        const otros = await rows(client, `
          SELECT u.id FROM usuarios u JOIN roles r ON r.id = u.rol_id
          WHERE r.codigo = 'super_admin' AND u.activo AND u.id <> $1 FOR UPDATE OF u`, [usuarioId]);
        if (!otros.length) throw new ConflictError('Es el último super administrador activo: cree o active otro antes de desactivarlo');
      }
      sesionesCerradas = await cerrarSesionesDe(client, usuarioId, { revocadoPor: actorId, motivo: 'Cuenta desactivada' });
    }
    await client.query('UPDATE usuarios SET activo = $1 WHERE id = $2', [quiereActivo, usuarioId]);
    return { usuario: await getUsuario(client, usuarioId), sesionesCerradas, sinCambio: false };
  });
}

/**
 * Pone una clave nueva (el super_admin se la dice a la persona; no se le pide cambiarla al entrar).
 * Cierra las sesiones abiertas del usuario por si alguien más conocía la clave anterior; si es la propia
 * cuenta, conserva la sesión desde la que se cambia.
 */
export async function cambiarClaveUsuario(db, id, password, { actorId, sesionActual = null }) {
  const usuarioId = Number(id);
  if (String(password || '').length < MIN_CLAVE) throw new ValidationError(`La contraseña debe tener al menos ${MIN_CLAVE} caracteres`);
  return withTransaction(async (client) => {
    const actual = await first(client, `
      SELECT u.id, r.codigo AS rol FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE u.id = $1 FOR UPDATE OF u`, [usuarioId]);
    if (!actual || !ROLES_PERSONAL.includes(actual.rol)) throw new NotFoundError('Usuario no encontrado');
    await client.query('UPDATE usuarios SET password_hash = $1 WHERE id = $2',
      [bcrypt.hashSync(String(password), config.bcryptSaltRounds), usuarioId]);
    const sesionesCerradas = await cerrarSesionesDe(client, usuarioId, {
      revocadoPor: actorId, motivo: 'Clave cambiada', excepto: usuarioId === Number(actorId) ? sesionActual : null
    });
    return { usuario: await getUsuario(client, usuarioId), sesionesCerradas };
  });
}

/**
 * Cada persona del personal cambia su propia clave (decisión del usuario, 13/11/2026), por ejemplo la que
 * le entregó el super_admin al crear la cuenta o al ponerle una clave nueva. No es obligatorio.
 * Pide la clave actual: quien encuentre la sesión abierta en un celular ajeno no puede cambiarla.
 * Responde 400 (no 401) si la actual no coincide: un 401 haría que el cliente creyera vencida la sesión.
 * Cierra las otras sesiones de la persona y conserva la del dispositivo desde el que la cambia.
 */
export async function cambiarMiClave(db, usuarioId, { actual, nueva, sesionActual = null }) {
  const id = Number(usuarioId);
  if (!actual) throw new ValidationError('Escriba su clave actual');
  if (String(nueva || '').length < MIN_CLAVE) throw new ValidationError(`La clave nueva debe tener al menos ${MIN_CLAVE} caracteres`);
  if (String(nueva) === String(actual)) throw new ValidationError('La clave nueva debe ser distinta de la actual');
  return withTransaction(async (client) => {
    const fila = await first(client, `
      SELECT u.id, u.password_hash, r.codigo AS rol FROM usuarios u JOIN roles r ON r.id = u.rol_id
      WHERE u.id = $1 AND u.activo FOR UPDATE OF u`, [id]);
    if (!fila || !ROLES_PERSONAL.includes(fila.rol)) throw new NotFoundError('Usuario no encontrado');
    if (!(await bcrypt.compare(String(actual), fila.password_hash))) throw new ValidationError('La clave actual no es correcta');
    await client.query('UPDATE usuarios SET password_hash = $1 WHERE id = $2', [bcrypt.hashSync(String(nueva), config.bcryptSaltRounds), id]);
    const sesionesCerradas = await cerrarSesionesDe(client, id, { revocadoPor: id, motivo: 'La persona cambió su clave', excepto: sesionActual });
    return { usuario: await getUsuario(client, id), sesionesCerradas };
  });
}

// Puestos con coordenadas lejos del centro de Salcedo (p. ej. S-001 de la semilla, a ~60 km): casi
// siempre un error al cargar el padrón o al ubicar el puesto en el mapa.
const CENTRO_SALCEDO = { lat: -15.8740, lng: -69.9966 };

export function distanciaKm(a, b) {
  const rad = (grados) => (grados * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

export async function puestosLejosDelCentro(db = pool, { maxKm = 2 } = {}) {
  const puestos = await rows(db, `
    SELECT p.id, p.codigo_puesto, p.direccion, p.latitud, p.longitud, p.estado, c.nombre AS comerciante
    FROM puestos p LEFT JOIN comerciantes c ON c.id = p.comerciante_id
    WHERE p.latitud IS NOT NULL AND p.longitud IS NOT NULL AND p.estado <> 'inactivo'`);
  return puestos
    .map((p) => ({ ...p, id: Number(p.id), latitud: Number(p.latitud), longitud: Number(p.longitud),
      distancia_km: Number(distanciaKm(CENTRO_SALCEDO, { lat: Number(p.latitud), lng: Number(p.longitud) }).toFixed(2)) }))
    .filter((p) => p.distancia_km > maxKm)
    .sort((a, b) => b.distancia_km - a.distancia_km);
}

// Con PostgreSQL cada mutación ya es durable; se conserva por compatibilidad.
export async function persistDatabase() {
  return undefined;
}

export async function closeDatabase() {
  await closePool();
}

export async function dropTestSchema() {
  if (testSchema) await pool.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE`);
}

export async function getDbStats(db) {
  const row = await first(db, `
    SELECT
      (SELECT COUNT(*) FROM usuarios) AS usuarios,
      (SELECT COUNT(*) FROM zonas) AS zonas,
      (SELECT COUNT(*) FROM rubros) AS rubros,
      (SELECT COUNT(*) FROM comerciantes) AS comerciantes,
      (SELECT COUNT(*) FROM tarifas) AS tarifas,
      (SELECT COUNT(*) FROM transacciones) AS cobros,
      (SELECT COUNT(*) FROM auditoria_logs) AS auditoria
  `);
  return {
    totalUsuarios: Number(row.usuarios),
    totalZonas: Number(row.zonas),
    totalRubros: Number(row.rubros),
    totalComerciantes: Number(row.comerciantes),
    totalTarifas: Number(row.tarifas),
    totalCobros: Number(row.cobros),
    totalEventosAuditoria: Number(row.auditoria)
  };
}

// ---------------------------------------------------------------------------
// Auditoría (solo anexado, con cadena de hash)
// ---------------------------------------------------------------------------

export async function recordAudit(_db, {
  usuarioId = 1,
  usuarioRol = 'anonimo',
  rolUsuario = null,
  entidad,
  accion,
  detalle = '',
  metodoHttp = 'POST',
  ipOrigen = 'unknown',
  rutaEndpoint = null,
  recursoId = null,
  payloadPrevio = null,
  payloadNuevo = null
}) {
  await withTransaction((client) => appendAudit(client, {
    usuarioId, usuarioRol, rolUsuario, entidad, accion, detalle, metodoHttp, ipOrigen, rutaEndpoint, recursoId, payloadPrevio, payloadNuevo
  }));
}

// Anexa un evento de auditoría dentro de la transacción del llamador (client).
async function appendAudit(client, {
  usuarioId = 1,
  usuarioRol = 'anonimo',
  rolUsuario = null,
  entidad,
  accion,
  detalle = '',
  metodoHttp = 'POST',
  ipOrigen = 'unknown',
  rutaEndpoint = null,
  recursoId = null,
  payloadPrevio = null,
  payloadNuevo = null
}) {
  const ip = /^[0-9a-fA-F:.]+$/.test(String(ipOrigen || '')) ? String(ipOrigen) : null;
  const rol = String(rolUsuario || usuarioRol || 'anonimo');

  {
    await client.query('SELECT pg_advisory_xact_lock(7001)');
    const last = await first(client, 'SELECT hash_actual FROM auditoria_logs ORDER BY id DESC LIMIT 1');
    const hashPrev = last?.hash_actual ?? null;
    const body = JSON.stringify([usuarioId, rol, entidad, accion, detalle, metodoHttp, rutaEndpoint, recursoId, toJson(payloadPrevio), toJson(payloadNuevo), Date.now()]);
    const hashActual = createHash('sha256').update(`${hashPrev || ''}${body}`).digest('hex');

    const user = await first(client, 'SELECT id FROM usuarios WHERE id = $1', [Number(usuarioId)]);
    await client.query(
      `INSERT INTO auditoria_logs
         (usuario_id, rol, entidad, accion, detalle, metodo_http, ip_origen, ruta, recurso_id, payload_previo, payload_nuevo, hash_prev, hash_actual)
       VALUES ($1,$2,$3,$4,$5,$6,$7::inet,$8,$9,$10::jsonb,$11::jsonb,$12,$13)`,
      [
        user ? Number(usuarioId) : null, rol, entidad, accion, detalle, metodoHttp, ip,
        rutaEndpoint === null || rutaEndpoint === undefined ? null : String(rutaEndpoint),
        recursoId === null || recursoId === undefined ? null : String(recursoId),
        toJson(payloadPrevio), toJson(payloadNuevo), hashPrev, hashActual
      ]
    );
  }
}

// Filtros de la auditoría: comerciante, entidad, usuario, rango de días de Lima y texto libre.
function filtrosAuditoria(options = {}) {
  const comercianteId = Number(options.comerciante_id || 0);
  const entidad = String(options.entidad || '').trim();
  const usuarioId = Number(options.usuario_id || 0);
  const buscar = String(options.buscar || '').trim().slice(0, 100);
  const conditions = [];
  const params = [];
  if (comercianteId) {
    // Por id exacto (con LIKE, el 3 coincidiría con el 13): el comerciante en sí (recurso_id, o el id
    // del alta, que no tiene :id en la ruta) y lo que lo referencia, como cobros y puestos.
    params.push(String(comercianteId));
    const n = `$${params.length}`;
    conditions.push(`(
      (a.recurso_id = ${n} AND a.entidad IN ('comerciantes', 'comerciante_preferencias', 'comerciante_portal_acceso'))
      OR (a.entidad = 'comerciantes' AND a.payload_nuevo->>'id' = ${n})
      OR a.payload_nuevo->>'comerciante_id' = ${n}
      OR a.payload_previo->>'comerciante_id' = ${n})`);
  }
  if (entidad) {
    params.push(entidad);
    conditions.push(`a.entidad = $${params.length}`);
  }
  if (usuarioId) {
    params.push(usuarioId);
    conditions.push(`a.usuario_id = $${params.length}`);
  }
  if (FECHA_RE.test(String(options.desde || ''))) {
    params.push(options.desde);
    conditions.push(`${LOCAL('a.fecha')}::date >= $${params.length}::date`);
  }
  if (FECHA_RE.test(String(options.hasta || ''))) {
    params.push(options.hasta);
    conditions.push(`${LOCAL('a.fecha')}::date <= $${params.length}::date`);
  }
  if (buscar) {
    // strpos y no ILIKE: así un % o un _ que escriba el auditor se busca tal cual.
    params.push(buscar.toLowerCase());
    const n = `$${params.length}`;
    conditions.push(`(strpos(lower(coalesce(a.detalle, '')), ${n}) > 0 OR strpos(lower(a.accion), ${n}) > 0 OR strpos(lower(a.entidad), ${n}) > 0)`);
  }
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

// Tope por página de la auditoría. Antes la pantalla mostraba siempre los últimos 200 registros, sin fechas
// ni páginas: en un día de feria el auditor no llegaba más allá de unas horas (revisión del 11/11/2026).
const MAX_AUDITORIA_POR_PAGINA = 200;

export async function getAuditTrail(db, options = {}) {
  const { where, params } = filtrosAuditoria(options);
  const limit = Math.min(Math.max(Number(options.limit) || MAX_AUDITORIA_POR_PAGINA, 1), MAX_AUDITORIA_POR_PAGINA);
  const page = Math.max(Number(options.page) || 1, 1);
  params.push(limit, (page - 1) * limit);
  return rows(db, `
    SELECT a.id, a.usuario_id, u.nombre AS usuario, a.entidad, a.accion, a.detalle,
           a.metodo_http, host(a.ip_origen) AS ip_origen, a.ruta AS ruta_endpoint,
           a.rol AS usuario_rol, a.rol AS rol_usuario, ${TS('a.fecha')} AS fecha
    FROM auditoria_logs a LEFT JOIN usuarios u ON u.id = a.usuario_id
    ${where} ORDER BY a.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}
  `, params);
}

export async function contarAuditoria(db, options = {}) {
  const { where, params } = filtrosAuditoria(options);
  return Number((await first(db, `SELECT COUNT(*)::int AS total FROM auditoria_logs a ${where}`, params)).total);
}

export async function verifyAuditChain(db) {
  const all = await rows(db, 'SELECT id, hash_prev, hash_actual FROM auditoria_logs ORDER BY id');
  let previous = null;
  for (const entry of all) {
    if ((entry.hash_prev ?? null) !== previous) return { valid: false, broken_at: entry.id };
    previous = entry.hash_actual;
  }
  return { valid: true, total: all.length };
}

// ---------------------------------------------------------------------------
// Dashboard, analítica y reportes
// ---------------------------------------------------------------------------

const PAYMENT_DAY = TS('co.fecha_cobro_cliente');
// Zona y rubro que tenía el comerciante el día (de Lima) del cobro: el panel, los reportes y la proyección
// agrupan cada cobro donde se cobró. Antes usaban los de hoy y mover a un comerciante de zona cambiaba la
// recaudación ya cerrada de los meses pasados. La foto queda en la fila del cobro al registrarlo (0028); una
// fila NULL (escrita fuera de la API) cae al valor actual. Así los informes leen una columna y no una consulta
// por fila sobre la tabla de cambios, que multiplicaba por 50 (función SQL) o por 2 (LATERAL con UNION) el
// tiempo de la proyección, medido con 24 000 cobros. Requiere tener a mano `comerciantes c`.
const ZONA_DEL_COBRO = 'COALESCE(co.zona_cobro_id, c.zona_id)';
const RUBRO_DEL_COBRO = 'COALESCE(co.rubro_cobro_id, c.rubro_id)';
// Las marcas de asistencia no llevan esa foto (su zona propia, 0019, es la del puesto, no la del comerciante):
// la zona del comerciante el día de la marca se resuelve con una sonda LATERAL solo para quienes alguna vez
// cambiaron de zona; el resto va por la rama sin sondas (anti-join por hash contra la tabla de cambios).
const CAMBIO_POSTERIOR = (alias, campo, comerciante, fecha) => `
      LEFT JOIN LATERAL (
        SELECT valor_anterior FROM comerciantes_datos_cambios
        WHERE comerciante_id = ${comerciante} AND campo = '${campo}' AND desde > ${fecha}
        ORDER BY desde, id LIMIT 1
      ) ${alias} ON TRUE`;

export async function getOperationalDashboard(db, options = {}) {
  const period = String(options.periodo || currentPeriod());
  const like = `${period}%`;
  const totals = await first(db, `
    SELECT COALESCE(SUM(co.monto), 0) AS total, COUNT(*) AS cantidad
    FROM transacciones co WHERE co.estado = 'confirmado' AND ${PAYMENT_DAY} LIKE $1`, [like]);
  // Cada cobro cuenta en la zona y el rubro del día del cobro (0028). "comerciantes" sí es el padrón de hoy
  // (sin dados de baja, que antes se contaban): dónde está cada quien es un dato del presente.
  // Por zona, con su precio de hoy y sus puestos: el precio lo pone la zona (13/11/2026). El panel ya no muestra
  // pagos por rubro (decisión del usuario, 24/11/2026): el rubro no cambia lo que se cobra.
  const byZone = await rows(db, `
    SELECT z.nombre AS zona,
           (SELECT COUNT(*) FROM comerciantes c WHERE c.zona_id = z.id AND c.estado <> 'inactivo')::int AS comerciantes,
           (SELECT COUNT(*) FROM puestos p WHERE p.zona_id = z.id AND p.estado <> 'inactivo')::int AS puestos,
           (SELECT COUNT(*) FROM puestos p WHERE p.zona_id = z.id AND p.estado = 'ocupado')::int AS ocupados,
           (SELECT t.monto_fijo FROM tarifas t WHERE t.zona_id = z.id AND t.activo AND t.vigencia_inicio <= $2::date
              AND (t.vigencia_fin IS NULL OR t.vigencia_fin >= $2::date) ORDER BY t.vigencia_inicio DESC LIMIT 1) AS precio_dia,
           COALESCE(cobros.recaudado, 0) AS recaudado, COALESCE(cobros.pagos, 0)::int AS pagos
    FROM zonas z LEFT JOIN (
      SELECT ${ZONA_DEL_COBRO} AS zona_id, SUM(co.monto) AS recaudado, COUNT(*) AS pagos
      FROM transacciones co JOIN comerciantes c ON c.id = co.comerciante_id
      WHERE co.estado = 'confirmado' AND ${PAYMENT_DAY} LIKE $1 GROUP BY 1
    ) cobros ON cobros.zona_id = z.id
    ORDER BY recaudado DESC, z.nombre`, [like, todayInLima()]);
  // Recaudación de cada día del periodo (día de Lima del cobro), para el gráfico de columnas del panel.
  const byDay = await rows(db, `
    SELECT left(${PAYMENT_DAY}, 10) AS dia, SUM(co.monto) AS recaudado, COUNT(*)::int AS pagos
    FROM transacciones co WHERE co.estado = 'confirmado' AND ${PAYMENT_DAY} LIKE $1
    GROUP BY 1 ORDER BY 1`, [like]);
  const byCollector = await rows(db, `
    SELECT COALESCE(u.nombre, 'Sin asignar') AS cobrador, COALESCE(SUM(co.monto), 0) AS recaudado, COUNT(co.id) AS pagos
    FROM transacciones co LEFT JOIN usuarios u ON u.id = co.cobrador_id
    WHERE co.estado = 'confirmado' AND ${PAYMENT_DAY} LIKE $1
    GROUP BY co.cobrador_id, u.nombre ORDER BY recaudado DESC`, [like]);
  const active = await first(db, `SELECT COUNT(*) AS total FROM comerciantes WHERE estado = 'activo'`);

  return {
    periodo: period,
    recaudacion: Number(totals.total),
    pagos: Number(totals.cantidad),
    deudaPendiente: await getPendingDebt(db, period),
    comerciantesActivos: Number(active.total),
    porZona: byZone,
    porDia: byDay,
    porCobrador: byCollector
  };
}

// Indicadores del panel. Morosidad = parte de lo devengado en el periodo que sigue impaga:
// deuda pendiente / (deuda pendiente + lo cobrado). Antes se dividía la deuda entre sí misma y daba 0 % o 100 %.
export function indicadoresPanel(metrics) {
  const recaudacion = Number(metrics.recaudacion || 0);
  const pagos = Number(metrics.pagos || 0);
  const deudaPendiente = Number(metrics.deudaPendiente || 0);
  const devengado = deudaPendiente + recaudacion;
  const comerciantesActivos = Number(metrics.comerciantesActivos || 0);
  return {
    recaudacion,
    pagos,
    deudaPendiente,
    deudaTotal: Number(devengado.toFixed(2)),
    comerciantesActivos,
    morosidad: devengado > 0 ? Number(((deudaPendiente / devengado) * 100).toFixed(1)) : 0,
    totalRecaudado: recaudacion,
    totalCobros: pagos,
    totalComerciantes: comerciantesActivos
  };
}

// Comerciantes a quienes se cobra: el pendiente de regularización paga igual que el activo (2026-10-27).
// Sin él, el panel no sumaba su deuda y el padrón de la jornada no lo traía (no se le marcaba asistencia).
const ESTADOS_QUE_PAGAN_SQL = `('activo', 'pendiente')`;

// La deuda se devenga por liquidación (tarifa vigente - cobros del periodo), de TODOS los comerciantes que
// pagan. Antes se cortaba en los primeros 300 y, con el padrón importado, el panel mostraba menos deuda.
// Se calculan de a LIQUIDACIONES_EN_PARALELO para no hacer esperar al panel con un padrón grande.
const LIQUIDACIONES_EN_PARALELO = 8;

export async function getPendingDebt(db, period = currentPeriod()) {
  const merchants = await rows(db, `SELECT id FROM comerciantes WHERE estado IN ${ESTADOS_QUE_PAGAN_SQL} ORDER BY id`);
  const saldoDe = async (merchant) => {
    try {
      const liquidation = await calcularLiquidacion(db, merchant.id, period);
      return liquidation.cobro_diario ? 0 : Number(liquidation.saldo || 0);
    } catch {
      return 0; // sin tarifa vigente: no devenga
    }
  };
  const saldos = await enGrupos(db, merchants, saldoDe);
  return Number(saldos.reduce((suma, saldo) => suma + saldo, 0).toFixed(2));
}

// Aplica `fn` a cada elemento de a LIQUIDACIONES_EN_PARALELO y devuelve los resultados en el mismo orden.
// Con un cliente de transacción (PoolClient) las consultas van una tras otra: un cliente no admite
// consultas simultáneas. Con el pool, en paralelo.
async function enGrupos(db, lista, fn) {
  const enParalelo = typeof db?.release === 'function' ? 1 : LIQUIDACIONES_EN_PARALELO;
  const resultados = [];
  for (let inicio = 0; inicio < lista.length; inicio += enParalelo) {
    resultados.push(...await Promise.all(lista.slice(inicio, inicio + enParalelo).map(fn)));
  }
  return resultados;
}

// Proyección de recaudación: series mensuales reales (cobros confirmados, meses de Lima, sin el mes en
// curso) y suavizado exponencial con su error medido. La calcula el microservicio Python; si no responde
// en 3 s, el respaldo local con el mismo algoritmo (prediccion.js). Nada de factores fijos.
const MESES_HISTORIA = 12;

// Días marcados por mes y zona de la marca (donde se vendió ese día, 0033), la misma zona con la que se
// agrupan los cobros en la proyección. Una marca sin zona cae a la del comerciante ese día (0028).
// Sirve para saber si una caída viene de menos asistencia o de que asisten y no pagan. Como en la liquidación,
// la marca de la app manda sobre las del Excel de ese puesto y día.
function diasMarcadosPorZona(db, desde, hasta) {
  return rows(db, `
    SELECT to_char(a.fecha, 'YYYY-MM') AS mes, a.zona_id, z.nombre AS zona, COUNT(DISTINCT (a.puesto_id, a.fecha))::int AS dias
    FROM (
      SELECT a.puesto_id, a.fecha, a.sesion, a.asistio, COALESCE(a.zona_id, c.zona_id) AS zona_id
      FROM asistencias_feriales a JOIN comerciantes c ON c.id = a.comerciante_id
      WHERE NOT EXISTS (SELECT 1 FROM comerciantes_datos_cambios d WHERE d.comerciante_id = a.comerciante_id AND d.campo = 'zona_id')
      UNION ALL
      SELECT a.puesto_id, a.fecha, a.sesion, a.asistio, COALESCE(a.zona_id, zc.valor_anterior, c.zona_id)
      FROM asistencias_feriales a JOIN comerciantes c ON c.id = a.comerciante_id
      ${CAMBIO_POSTERIOR('zc', 'zona_id', 'a.comerciante_id', 'a.fecha')}
      WHERE EXISTS (SELECT 1 FROM comerciantes_datos_cambios d WHERE d.comerciante_id = a.comerciante_id AND d.campo = 'zona_id')
    ) a
    LEFT JOIN zonas z ON z.id = a.zona_id
    WHERE a.asistio AND to_char(a.fecha, 'YYYY-MM') BETWEEN $1 AND $2
      AND (a.sesion = '' OR NOT EXISTS (
        SELECT 1 FROM asistencias_feriales app WHERE app.puesto_id = a.puesto_id AND app.fecha = a.fecha AND app.sesion = ''))
    GROUP BY 1, 2, 3`, [desde, hasta]);
}

async function proyectarSeries(series, horizonteMeses) {
  if (config.analyticsUrl) {
    try {
      const response = await fetch(`${config.analyticsUrl}/api/recaudacion/proyeccion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ series, horizonte_meses: horizonteMeses }),
        signal: AbortSignal.timeout(3000)
      });
      if (response.ok) {
        const body = await response.json();
        if (body?.resultados) return { resultados: body.resultados, fuente: 'analytics' };
      }
      console.warn(`Analítica respondió ${response.status}; se usa el respaldo local`);
    } catch (error) {
      console.warn(`Analítica no disponible (${error.message}); se usa el respaldo local`);
    }
  }
  return { resultados: pronosticarSeries(series, horizonteMeses), fuente: 'respaldo_local' };
}

export async function generateForecastProjection(db, options = {}) {
  const period = PERIODO_RE.test(String(options.period || '')) ? String(options.period) : currentPeriod();
  const horizonDays = Math.min(Math.max(Number(options.horizonteDias || options.horizonDays || 90), 1), 365);
  const horizonteMeses = Math.max(1, Math.ceil(horizonDays / 30));

  // Meses de historia: los MESES_HISTORIA anteriores al periodo, pero no antes del primer cobro.
  const meses = [];
  let mes = period;
  for (let i = 0; i < MESES_HISTORIA; i += 1) {
    const [anio, m] = mes.split('-').map(Number);
    mes = m === 1 ? `${anio - 1}-12` : `${anio}-${String(m - 1).padStart(2, '0')}`;
    meses.unshift(mes);
  }
  const filas = await rows(db, `
    SELECT t.mes, t.zona_id, z.nombre AS zona, SUM(t.monto) AS monto
    FROM (
      SELECT to_char(${LOCAL('co.fecha_cobro_cliente')}, 'YYYY-MM') AS mes, ${ZONA_DEL_COBRO} AS zona_id, co.monto
      FROM transacciones co JOIN comerciantes c ON c.id = co.comerciante_id
      WHERE co.estado = 'confirmado' AND to_char(${LOCAL('co.fecha_cobro_cliente')}, 'YYYY-MM') BETWEEN $1 AND $2
    ) t
    LEFT JOIN zonas z ON z.id = t.zona_id
    GROUP BY 1, 2, 3`, [meses[0], meses[meses.length - 1]]);
  const primerMes = filas.reduce((min, fila) => (fila.mes < min ? fila.mes : min), meses[meses.length - 1]);
  const usados = filas.length ? meses.filter((item) => item >= primerMes) : [];

  const series = { total: usados.map(() => 0) };
  const nombres = {};
  for (const fila of filas) {
    const indice = usados.indexOf(fila.mes);
    if (indice < 0) continue;
    const monto = Number(fila.monto);
    series.total[indice] += monto;
    // Solo por zona: sin serie por rubro desde el 24/11/2026 (el precio lo pone la zona, no el rubro).
    const clave = `zona:${fila.zona_id}`;
    series[clave] = series[clave] || usados.map(() => 0);
    series[clave][indice] += monto;
    nombres[clave] = fila.zona || 'Sin nombre';
  }
  for (const clave of Object.keys(series)) series[clave] = series[clave].map((valor) => Number(valor.toFixed(2)));

  const { resultados, fuente } = await proyectarSeries(series, horizonteMeses);
  const total = resultados.total;
  // La proyección es mensual; se lleva al horizonte en días pedido.
  const alHorizonte = (resultado) => Number(((resultado?.total || 0) * (horizonDays / (horizonteMeses * 30))).toFixed(2));
  const sumar = (lista) => Number(lista.reduce((a, b) => a + b, 0).toFixed(2));
  const desglose = (prefijo, campoId, campoNombre) => Object.keys(series)
    .filter((clave) => clave.startsWith(prefijo))
    .map((clave) => ({
      [campoId]: Number(clave.slice(prefijo.length)),
      [campoNombre]: nombres[clave],
      recaudado: sumar(series[clave]),
      proyectado: alHorizonte(resultados[clave]),
      mape: resultados[clave]?.mape ?? null
    }))
    .sort((a, b) => b.proyectado - a.proyectado);

  const totalProyectado = alHorizonte(total);

  // Una zona con marcas y sin cobros también cuenta: es justo el caso de "asisten y no pagan".
  const zonasVeredicto = new Map(Object.keys(series).filter((clave) => clave.startsWith('zona:')).map((clave) => [clave, {
    zona: nombres[clave], cobrado: series[clave], dias: usados.map(() => 0)
  }]));
  if (usados.length) {
    for (const fila of await diasMarcadosPorZona(db, usados[0], usados[usados.length - 1])) {
      const clave = `zona:${fila.zona_id}`;
      if (!zonasVeredicto.has(clave)) zonasVeredicto.set(clave, { zona: fila.zona || 'Sin nombre', cobrado: usados.map(() => 0), dias: usados.map(() => 0) });
      zonasVeredicto.get(clave).dias[usados.indexOf(fila.mes)] = fila.dias;
    }
  }

  const result = {
    periodo: period,
    horizonte_dias: horizonDays,
    totalHistorico: sumar(series.total),
    totalProyectado,
    promedioDiario: Number((totalProyectado / horizonDays).toFixed(2)),
    modelo: {
      nombre: total?.modelo || 'sin_datos',
      alpha: total?.alpha ?? null,
      beta: total?.beta ?? null,
      // Error porcentual medio de los pronósticos a un mes sobre la historia (walk-forward). null = poca historia.
      mape: total?.mape ?? null,
      meses_historia: usados.length,
      desde: usados[0] ?? null,
      hasta: usados[usados.length - 1] ?? null,
      fuente
    },
    serie: usados.map((periodo, i) => ({ periodo, monto: series.total[i] })),
    proyeccion_mensual: total?.proyeccion_mensual || [],
    veredicto: veredictoRecaudacion({
      serie: series.total,
      proyectado: total?.proyeccion_mensual?.[0] ?? 0,
      mape: total?.mape ?? null,
      zonas: [...zonasVeredicto.values()]
    }),
    porZona: desglose('zona:', 'zona_id', 'zona')
  };

  await db.query(
    `INSERT INTO modelos_ia_metricas (modelo, version, entidad_tipo, periodo, valor_predicho, valor_real, metricas)
     VALUES ('proyeccion_ingresos', $1, 'global', $2, $3, $4, $5::jsonb)`,
    [`${result.modelo.nombre}-v2`, period, result.totalProyectado, result.totalHistorico,
      JSON.stringify({ horizonte_dias: horizonDays, mape: result.modelo.mape, alpha: result.modelo.alpha, beta: result.modelo.beta, meses_historia: usados.length, fuente })]
  );

  return result;
}

// ---------------------------------------------------------------------------
// Riesgo de morosidad (heurístico, una vez por día de Lima)
// ---------------------------------------------------------------------------

// Versión de la fórmula guardada con cada puntaje. Al cambiarla, el puntaje del día se recalcula aunque ya
// hubiera uno de hoy con la versión anterior (puntuadoHoy solo cuenta los de esta versión).
const VERSION_RIESGO = 'heuristico-v2';

// Fórmula única del puntaje: la usan el cálculo de un comerciante y el del padrón completo.
// Sin deuda no hay morosidad (decisión del usuario, 24/11/2026): se cobra solo el día que el cobrador lo encuentra,
// así que quien no tiene días cobrados impagos no debe nada aunque no haya pagado nunca o lleve semanas sin venir.
// Antes la v1 le daba 45 % de cumplimiento y el máximo por días sin pagar: 50 de 52 comerciantes salían «medio».
export function puntuarMorosidad({ estado, deudaTotal, totalPagos, montoPagado, ultimaFecha }, ahora = Date.now()) {
  const sinDeuda = !(deudaTotal > 0);
  const fechaPago = ultimaFecha ? new Date(ultimaFecha) : null;
  const diasSinPago = fechaPago ? Math.max(0, (ahora - fechaPago.getTime()) / 86400000) : 90;
  const deudaRatio = sinDeuda ? 0 : clamp(deudaTotal / Math.max(1, montoPagado + deudaTotal), 0, 1);
  // Con deuda y sin ningún pago no hay historial: se mantiene el 45 % neutro de la v1.
  const cumplimiento = sinDeuda ? 1 : totalPagos > 0 ? clamp(montoPagado / Math.max(1, deudaTotal + montoPagado), 0, 1) : 0.45;
  // Los días sin pagar solo pesan si hay algo que pagar.
  const recencyPenalty = sinDeuda ? 0 : clamp(diasSinPago / 90, 0, 1);
  const estadoPenalty = estado === 'pendiente' ? 0.2 : estado === 'inactivo' ? 0.3 : 0;

  const score = clamp(0.45 * deudaRatio + 0.25 * (1 - cumplimiento) + 0.20 * recencyPenalty + 0.10 * estadoPenalty, 0, 1);
  let nivel = 'bajo';
  if (score > 0.85) nivel = 'critico';
  else if (score > 0.66) nivel = 'alto';
  else if (score > 0.33) nivel = 'medio';

  let motivo = 'Pago regular y cumplimiento estable';
  if (!sinDeuda && score >= 0.5) motivo = 'Existe deuda pendiente acumulada con historial de pagos intermitentes';
  else if (!sinDeuda && diasSinPago > 45) motivo = 'Tiene días cobrados sin pagar y no registra pagos recientes';
  else if (estado === 'pendiente') motivo = 'El comerciante requiere seguimiento por estado de padrón';
  else if (sinDeuda && !(totalPagos > 0)) motivo = 'Sin días cobrados impagos: no tiene deuda';

  return { score: Number(score.toFixed(4)), nivel, motivo };
}

// La deuda del puntaje es la acumulada (meses atrasados + días cobrados sin pagar), la misma que ve Pagos.
// Antes era solo el saldo del mes y, a quien paga por día, se le contaba 0: con meses atrasados salía "bajo".
async function deudaParaRiesgo(db, comercianteId) {
  try {
    return Number((await calcularDeudaAcumulada(db, comercianteId)).deuda_total || 0);
  } catch {
    return 0; // sin tarifa vigente: no devenga
  }
}

const SELECT_PAGOS_RIESGO = `
  SELECT comerciante_id, COUNT(*) AS total_pagos, COALESCE(SUM(monto), 0) AS monto_pagado,
         to_char(MAX(fecha_cobro_cliente), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ultima_fecha
  FROM transacciones WHERE estado = 'confirmado'`;

const filaDeRiesgo = (merchant, deudaTotal, pagos) => {
  const { score, nivel, motivo } = puntuarMorosidad({
    estado: merchant.estado,
    deudaTotal,
    totalPagos: Number(pagos?.total_pagos || 0),
    montoPagado: Number(pagos?.monto_pagado || 0),
    ultimaFecha: pagos?.ultima_fecha || null
  });
  return { comerciante_id: Number(merchant.id), nombre: merchant.nombre, score, nivel, motivo_principal: motivo, deuda_total: Number(deudaTotal.toFixed(2)) };
};

const metricasDeRiesgo = (fila) => JSON.stringify({
  motivo_principal: fila.motivo_principal,
  deuda_total: fila.deuda_total,
  alerta: ['alto', 'critico'].includes(fila.nivel)
});

export async function scoreMorosidadComerciante(db, comercianteId) {
  const merchant = await findComerciante(db, comercianteId);
  if (!merchant) throw new NotFoundError('Comerciante no encontrado');
  const deudaTotal = await deudaParaRiesgo(db, merchant.id);
  const pagos = await first(db, `${SELECT_PAGOS_RIESGO} AND comerciante_id = $1 GROUP BY comerciante_id`, [merchant.id]);
  const fila = filaDeRiesgo(merchant, deudaTotal, pagos);

  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO modelos_ia_metricas (modelo, version, entidad_tipo, entidad_id, periodo, score, nivel, metricas)
     VALUES ('riesgo_morosidad', $6, 'comerciante', $1, $2, $3, $4, $5::jsonb)`,
    [merchant.id, currentPeriod(), fila.score, fila.nivel, metricasDeRiesgo(fila), VERSION_RIESGO]
  );
  return { ...fila, fecha_calculo: now };
}

// Filas por INSERT al guardar el puntaje del padrón (cada fila lleva 5 arreglos de parámetros).
const FILAS_RIESGO_POR_INSERT = 1000;
// Llave del candado de PostgreSQL que impide que dos instancias guarden el puntaje del mismo día.
const CANDADO_RIESGO = 7002;

// `fecha`: el último puntaje de cualquier versión (se muestra mientras se recalcula). `hoy`: ya hay puntaje de
// hoy con la fórmula vigente. Al cambiar VERSION_RIESGO, la primera carga muestra el anterior y recalcula por detrás.
const puntuadoHoy = async (db) => {
  const ultimo = await first(db, `
    SELECT MAX(generado_en) AS fecha, MAX(generado_en) FILTER (WHERE version = $1) AS fecha_vigente
    FROM modelos_ia_metricas
    WHERE modelo = 'riesgo_morosidad' AND entidad_tipo = 'comerciante'`, [VERSION_RIESGO]);
  const vigente = ultimo?.fecha_vigente ? new Date(ultimo.fecha_vigente) : null;
  return { fecha: ultimo?.fecha || null, hoy: Boolean(vigente) && todayInLima(vigente) === todayInLima() };
};

/**
 * Puntúa a TODO el padrón no dado de baja (antes solo los primeros 300 por id). Los pagos salen de una
 * sola consulta agrupada y la deuda se calcula de a LIQUIDACIONES_EN_PARALELO. Se guarda todo junto en
 * una transacción: nunca queda medio padrón puntuado, y si otra instancia ya lo guardó hoy, no se repite.
 */
export async function recalcularRiesgoMorosidad(db = pool) {
  const merchants = await rows(db, `SELECT id, nombre, estado FROM comerciantes WHERE estado <> 'inactivo' ORDER BY id`);
  const pagosPorComerciante = new Map(
    (await rows(db, `${SELECT_PAGOS_RIESGO} GROUP BY comerciante_id`)).map((fila) => [Number(fila.comerciante_id), fila])
  );
  const deudas = await enGrupos(db, merchants, (merchant) => deudaParaRiesgo(db, merchant.id));
  const filas = merchants.map((merchant, i) => filaDeRiesgo(merchant, deudas[i], pagosPorComerciante.get(Number(merchant.id))));

  const guardar = async (client) => {
    const { rows: [candado] } = await client.query('SELECT pg_try_advisory_xact_lock($1) AS tomado', [CANDADO_RIESGO]);
    if (!candado.tomado || (await puntuadoHoy(client)).hoy) return { puntuados: 0, guardado: false };
    for (let inicio = 0; inicio < filas.length; inicio += FILAS_RIESGO_POR_INSERT) {
      const tanda = filas.slice(inicio, inicio + FILAS_RIESGO_POR_INSERT);
      await client.query(
        `INSERT INTO modelos_ia_metricas (modelo, version, entidad_tipo, entidad_id, periodo, score, nivel, metricas)
         SELECT 'riesgo_morosidad', $6, 'comerciante', t.id, $1, t.score, t.nivel, t.metricas
         FROM unnest($2::bigint[], $3::numeric[], $4::text[], $5::jsonb[]) AS t (id, score, nivel, metricas)`,
        [currentPeriod(), tanda.map((f) => f.comerciante_id), tanda.map((f) => f.score), tanda.map((f) => f.nivel), tanda.map(metricasDeRiesgo), VERSION_RIESGO]
      );
    }
    return { puntuados: filas.length, guardado: true };
  };
  return typeof db?.release === 'function' ? guardar(db) : withTransaction(guardar);
}

// Recálculo en marcha en esta instancia: evita lanzar dos a la vez cuando varios abren el panel.
let recalculoRiesgo = null;

function lanzarRecalculoRiesgo(db) {
  if (!recalculoRiesgo) {
    recalculoRiesgo = recalcularRiesgoMorosidad(db)
      .catch((error) => { console.warn(`No se pudo recalcular el riesgo de morosidad: ${error.message}`); })
      .finally(() => { recalculoRiesgo = null; });
  }
  return recalculoRiesgo;
}

// Para las pruebas: la promesa del recálculo en marcha, o null si no hay ninguno.
export const esperarRecalculoRiesgo = () => recalculoRiesgo;

export async function getRiskDashboard(db, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit || 5), 1), 20);
  // El puntaje vale por el día de Lima. Si el de hoy falta, se recalcula por detrás y mientras tanto se
  // muestra el anterior con `actualizando` (decisión del usuario, 11/11/2026): con miles de comerciantes la
  // primera carga del día tardaría. Solo si nunca se puntuó (base nueva) se espera el cálculo.
  let estado = await puntuadoHoy(db);
  let actualizando = false;
  if (!estado.hoy) {
    const enMarcha = lanzarRecalculoRiesgo(db);
    if (!estado.fecha) {
      await enMarcha;
      estado = await puntuadoHoy(db);
    } else {
      actualizando = true;
    }
  }

  const records = await rows(db, `
    SELECT * FROM (
      SELECT DISTINCT ON (m.entidad_id)
             m.id, m.entidad_id AS comerciante_id, c.nombre, c.dni_ruc,
             m.score AS score_riesgo, m.nivel AS nivel_riesgo,
             m.metricas->>'motivo_principal' AS motivo_principal,
             ${TS('m.generado_en')} AS fecha_calculo
      FROM modelos_ia_metricas m
      JOIN comerciantes c ON c.id = m.entidad_id
      WHERE m.modelo = 'riesgo_morosidad' AND m.entidad_tipo = 'comerciante' AND c.estado <> 'inactivo'
      ORDER BY m.entidad_id, m.generado_en DESC, m.id DESC
    ) latest
    ORDER BY score_riesgo DESC, id DESC
    LIMIT $1`, [limit]);

  // El resumen cuenta a TODOS los comerciantes puntuados, no solo a los `limit` que se listan (antes "riesgo
  // alto" y "críticos" nunca pasaban de 5).
  const conteo = await first(db, `
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE nivel = 'bajo')::int AS bajo,
           COUNT(*) FILTER (WHERE nivel = 'medio')::int AS medio,
           COUNT(*) FILTER (WHERE nivel = 'alto')::int AS alto,
           COUNT(*) FILTER (WHERE nivel = 'critico')::int AS critico
    FROM (
      SELECT DISTINCT ON (m.entidad_id) m.nivel
      FROM modelos_ia_metricas m JOIN comerciantes c ON c.id = m.entidad_id
      WHERE m.modelo = 'riesgo_morosidad' AND m.entidad_tipo = 'comerciante' AND c.estado <> 'inactivo'
      ORDER BY m.entidad_id, m.generado_en DESC, m.id DESC
    ) ultimos`);

  return {
    calculado_el: estado.fecha ? new Date(estado.fecha).toISOString() : null,
    actualizando,
    summary: {
      total: Number(conteo?.total || 0),
      bajo: Number(conteo?.bajo || 0),
      medio: Number(conteo?.medio || 0),
      alto: Number(conteo?.alto || 0),
      critico: Number(conteo?.critico || 0)
    },
    records: records.map(({ id, ...item }) => ({
      ...item,
      score_riesgo: Number(item.score_riesgo || 0),
      nivel_riesgo: String(item.nivel_riesgo || 'bajo')
    }))
  };
}

export async function getReportRows(db, options = {}) {
  const conditions = [];
  const params = [];
  const period = String(options.periodo || '').trim();
  // Un mes (AAAA-MM) o un día (AAAA-MM-DD, reporte del día y resumen impreso de caja, 24/11/2026). Antes cualquier
  // texto valía como prefijo de la fecha: "2" traía todo el siglo y "%" todo el registro.
  if (period && !/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/.test(period)) {
    throw new ValidationError('El periodo del reporte debe ser un mes (AAAA-MM) o un día (AAAA-MM-DD)');
  }
  if (period) { params.push(`${period}%`); conditions.push(`${PAYMENT_DAY} LIKE $${params.length}`); }
  // El filtro y las columnas de zona y rubro son los del día del cobro (0028), así el reporte de un mes
  // cerrado no cambia al corregir el padrón.
  if (options.zona_id) { params.push(Number(options.zona_id)); conditions.push(`${ZONA_DEL_COBRO} = $${params.length}`); }
  if (options.rubro_id) { params.push(Number(options.rubro_id)); conditions.push(`${RUBRO_DEL_COBRO} = $${params.length}`); }
  if (options.cobrador_id) { params.push(Number(options.cobrador_id)); conditions.push(`co.cobrador_id = $${params.length}`); }
  if (options.comerciante_id) { params.push(Number(options.comerciante_id)); conditions.push(`co.comerciante_id = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return rows(db, `
    SELECT co.id, ${PAYMENT_DAY} AS fecha, co.comerciante_id, c.codigo AS comerciante_codigo,
      c.nombre AS comerciante, r.nombre AS rubro, z.nombre AS zona, u.nombre AS cobrador,
      co.monto, co.metodo_pago, co.codigo_operacion, co.estado, cp.numero_correlativo AS comprobante,
      co.observaciones, co.tickets, co.motivo_anulacion, an.nombre AS anulado_por, ${TS('co.anulado_en')} AS fecha_anulacion
    FROM transacciones co JOIN comerciantes c ON c.id = co.comerciante_id
      LEFT JOIN rubros r ON r.id = ${RUBRO_DEL_COBRO} LEFT JOIN zonas z ON z.id = ${ZONA_DEL_COBRO}
      LEFT JOIN usuarios u ON u.id = co.cobrador_id LEFT JOIN comprobantes cp ON cp.id = co.comprobante_id
      LEFT JOIN usuarios an ON an.id = co.anulado_por
    ${where} ORDER BY co.fecha_cobro_cliente DESC`, params);
}

/**
 * Una celda del CSV. Un texto que empieza con = + - @ (o tabulación / retorno) Excel lo ejecuta como fórmula:
 * un nombre de comerciante como =HYPERLINK(...) se activaría al abrir el reporte. Se le antepone ' para que
 * quede como texto. Los montos (números) no se tocan.
 */
export function celdaCsv(value) {
  if (value === null || value === undefined) return '';
  let texto = String(value);
  if (typeof value !== 'number' && /^[=+\-@\t\r]/.test(texto)) texto = `'${texto}`;
  return /[",\n\r]/.test(texto) ? `"${texto.replace(/"/g, '""')}"` : texto;
}

export async function buildReportCsv(db, options = {}) {
  const data = await getReportRows(db, options);
  const headers = ['fecha', 'comerciante_codigo', 'comerciante', 'rubro', 'zona', 'cobrador', 'monto', 'metodo_pago', 'estado', 'comprobante', 'tickets', 'observaciones', 'motivo_anulacion'];

  if (!data.length) return `${headers.join(',')}\n`;
  const lines = [headers.join(',')];
  const celda = (row, header) => header === 'tickets' ? textoTicketsCobro(row.tickets) : row[header];
  for (const row of data) lines.push(headers.map((header) => celdaCsv(celda(row, header))).join(','));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Catálogos: rubros y zonas. Una zona es un área con un solo precio por día (su tipo de vía).
// No hay calles (decisión del usuario, 14/11/2026): nada las usaba y el comerciante se mueve dentro de la feria.
// ---------------------------------------------------------------------------

export async function getRubros(db) {
  return rows(db, 'SELECT id, codigo, nombre, descripcion FROM rubros WHERE activo ORDER BY nombre ASC');
}

// Cada zona con su precio por día vigente hoy (precio_dia NULL = el super_admin aún no lo puso) y el id de esa
// tarifa, para cambiarlo desde Zonas y tarifas. El paquete de jornada la usa para cobrar sin señal.
export async function getZonas(db) {
  return rows(db, `
    SELECT z.id, z.codigo, z.nombre, z.descripcion, z.tipo_via,
           (SELECT COUNT(*)::int FROM puestos p WHERE p.zona_id = z.id) AS total_puestos,
           precio.monto_fijo AS precio_dia, precio.id AS precio_tarifa_id, ${DAY('precio.vigencia_inicio')} AS precio_desde
    FROM zonas z
    LEFT JOIN LATERAL (
      SELECT t.id, t.monto_fijo, t.vigencia_inicio FROM tarifas t
      WHERE t.zona_id = z.id AND t.activo AND t.vigencia_inicio <= $1::date AND (t.vigencia_fin IS NULL OR t.vigencia_fin >= $1::date)
      ORDER BY t.vigencia_inicio DESC, t.id DESC LIMIT 1
    ) precio ON true
    ORDER BY z.nombre ASC`, [todayInLima()]);
}

const TIPOS_VIA = ['asfaltada', 'sin_asfaltar'];

// '' o null = sin dato; cualquier otro valor debe ser asfaltada o sin_asfaltar.
function parseTipoVia(value) {
  if (value === undefined) return undefined;
  const tipo = String(value ?? '').trim().toLowerCase();
  if (!tipo) return null;
  if (!TIPOS_VIA.includes(tipo)) throw new ValidationError('El tipo de vía debe ser "asfaltada" o "sin_asfaltar"');
  return tipo;
}

export async function insertZona(db, payload) {
  const nombre = String(payload.nombre || '').trim();
  const descripcion = String(payload.descripcion || '').trim();
  const tipoVia = parseTipoVia(payload.tipo_via) ?? null;
  if (!nombre) throw new ValidationError('El nombre de la zona es obligatorio');

  // Precio por día opcional (decisión del 14/11/2026): la zona nace con su precio, que rige desde hoy, en vez
  // de quedar "sin precio" hasta que alguien le ponga uno. Cambiarlo después es con "Cambiar precio" (Zonas y tarifas).
  const conPrecio = !vacio(payload.precio_dia);
  const precio = conPrecio ? Number(Number(payload.precio_dia).toFixed(2)) : null;
  if (conPrecio && (!Number.isFinite(precio) || precio <= 0)) throw new ValidationError('El precio por día debe ser mayor que cero');
  const norma = conPrecio ? normaDelPrecio(payload.norma) : null;

  const duplicate = await first(db, 'SELECT id FROM zonas WHERE lower(btrim(nombre)) = lower(btrim($1))', [nombre]);
  if (duplicate) throw new ConflictError('Ya existe una zona con ese nombre');

  // La zona y su precio se guardan juntos: si falla el precio, no queda la zona a medias.
  const crear = async (client) => {
    const zona = await first(client, 'INSERT INTO zonas (nombre, descripcion, tipo_via) VALUES ($1, $2, $3) RETURNING id, codigo, nombre, descripcion, tipo_via', [nombre, descripcion, tipoVia]);
    if (!conPrecio) return zona;
    const tarifa = validateTariff({ zona_id: zona.id, monto_fijo: precio, vigencia_inicio: todayInLima() });
    await client.query(`
      INSERT INTO tarifas (rubro_id, zona_id, tipo_via, tipo_tarifa, monto_fijo, monto_variable, unidad_medida, vigencia_inicio, vigencia_fin, activo, version, norma)
      VALUES (NULL, $1, NULL, $2, $3, 0, $4, $5, NULL, TRUE, 1, $6)`,
    [tarifa.zonaId, tarifa.tipoTarifa, tarifa.montoFijo, tarifa.unidadMedida, tarifa.vigenciaInicio, norma]);
    return { ...zona, precio_dia: tarifa.montoFijo.toFixed(2), precio_desde: tarifa.vigenciaInicio };
  };
  return db === pool ? withTransaction(crear) : crear(db);
}

export async function updateZona(db, id, payload) {
  const current = await first(db, 'SELECT id, nombre, descripcion, tipo_via FROM zonas WHERE id = $1', [Number(id)]);
  if (!current) throw new NotFoundError('Zona no encontrada');

  const nombre = payload.nombre === undefined ? current.nombre : String(payload.nombre).trim();
  const descripcion = payload.descripcion === undefined ? current.descripcion : String(payload.descripcion).trim();
  const tipoVia = payload.tipo_via === undefined ? current.tipo_via : parseTipoVia(payload.tipo_via);
  if (!nombre) throw new ValidationError('El nombre de la zona es obligatorio');

  const duplicate = await first(db, 'SELECT id FROM zonas WHERE lower(btrim(nombre)) = lower(btrim($1)) AND id <> $2', [nombre, Number(id)]);
  if (duplicate) throw new ConflictError('Ya existe una zona con ese nombre');

  return first(db, 'UPDATE zonas SET nombre = $1, descripcion = $2, tipo_via = $3 WHERE id = $4 RETURNING id, codigo, nombre, descripcion, tipo_via', [nombre, descripcion, tipoVia, Number(id)]);
}

export async function deleteZona(db, id) {
  const zonaId = Number(id);
  const existing = await first(db, 'SELECT id FROM zonas WHERE id = $1', [zonaId]);
  if (!existing) throw new NotFoundError('Zona no encontrada');
  try {
    await db.query('DELETE FROM zonas WHERE id = $1', [zonaId]);
  } catch (error) {
    if (error.code === '23503') throw new ConflictError('No se puede eliminar la zona: tiene comerciantes, puestos o tarifas asociados');
    throw error;
  }
  return { id: zonaId, eliminado: true };
}

// ---------------------------------------------------------------------------
// Preferencias del comerciante
// ---------------------------------------------------------------------------

export async function getComerciantePreferencias(db, comercianteId) {
  return rows(db, 'SELECT id, clave, valor FROM comerciante_preferencias WHERE comerciante_id = $1 ORDER BY id', [Number(comercianteId)]);
}

// Preferencias: se actualizan solo las claves enviadas. Antes se borraban todas y cada cobro (que guarda la
// sugerencia express) se llevaba las demás, como notificaciones_activadas.
const MAX_PREFERENCIAS = 30;
const MAX_VALOR_PREFERENCIA = 200;

export async function updateComerciantePreferencias(db, comercianteId, payload) {
  // Sin esta comprobación un cuerpo vacío respondía "actualizadas" para un comerciante que no existe.
  if (!(await first(db, 'SELECT 1 FROM comerciantes WHERE id = $1', [Number(comercianteId) || 0]))) {
    throw new NotFoundError('Comerciante no encontrado');
  }
  const entradas = Object.entries(payload && typeof payload === 'object' ? payload : {});
  if (entradas.length > MAX_PREFERENCIAS) throw new ValidationError(`Envíe hasta ${MAX_PREFERENCIAS} preferencias`);
  for (const [clave] of entradas) {
    if (!/^[a-z0-9_]{1,50}$/.test(clave)) throw new ValidationError(`La preferencia "${String(clave).slice(0, 50)}" no es válida`);
  }
  await withTransaction(async (client) => {
    for (const [clave, valor] of entradas) {
      await client.query(
        `INSERT INTO comerciante_preferencias (comerciante_id, clave, valor) VALUES ($1, $2, $3)
         ON CONFLICT (comerciante_id, clave) DO UPDATE SET valor = EXCLUDED.valor`,
        [Number(comercianteId), clave, String(valor ?? '').slice(0, MAX_VALOR_PREFERENCIA)]
      );
    }
  });
  return getComerciantePreferencias(db, comercianteId);
}

// ---------------------------------------------------------------------------
// Comerciantes
// ---------------------------------------------------------------------------

const COMERCIANTE_COLUMNS = `
  c.id, c.correlativo, c.codigo, c.dni_ruc, c.nombre, c.tipo_comerciante AS categoria, c.tipo_comerciante,
  c.estado, c.estado_empadronamiento, ${TS('c.creado_en')} AS fecha_registro,
  c.rubro_id, c.zona_id, r.nombre AS rubro, z.nombre AS zona,
  'SISREC://comerciante/' || c.codigo AS qr_code,
  -- Solo la fecha del carnet: la huella de la llave nunca sale de comerciante_portal_acceso.
  (SELECT to_char(${LOCAL('a.llave_emitida_en')}, 'YYYY-MM-DD') FROM comerciante_portal_acceso a
    WHERE a.comerciante_id = c.id AND a.llave_hash IS NOT NULL) AS carnet_emitido_en`;

export async function findComerciante(db, id) {
  return first(db, `
    SELECT ${COMERCIANTE_COLUMNS}
    FROM comerciantes c JOIN rubros r ON r.id = c.rubro_id JOIN zonas z ON z.id = c.zona_id
    WHERE c.id = $1`, [Number(id)]);
}

function comercianteFilter(options, params) {
  const search = String(options.search || '').trim();
  const rubroId = Number(options.rubro_id || 0);
  const zonaId = Number(options.zona_id || 0);
  const conditions = [];

  if (options.includeInactive !== true) conditions.push("c.estado <> 'inactivo'");
  if (search) {
    params.push(`%${search}%`);
    const n = `$${params.length}`;
    conditions.push(`(c.nombre ILIKE ${n} OR c.dni_ruc ILIKE ${n} OR c.codigo ILIKE ${n} OR lpad(c.correlativo::text, 4, '0') LIKE ${n}
      OR EXISTS (SELECT 1 FROM comerciante_codigos_historicos h WHERE h.comerciante_id = c.id AND h.codigo ILIKE ${n}))`);
  }
  if (rubroId) { params.push(rubroId); conditions.push(`c.rubro_id = $${params.length}`); }
  if (zonaId) { params.push(zonaId); conditions.push(`c.zona_id = $${params.length}`); }
  return conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
}

export async function getComerciantes(db, options = {}) {
  const page = Math.max(Number(options.page || 1), 1);
  const limit = Math.min(Math.max(Number(options.limit || 10), 1), 1000);
  const params = [];
  const where = comercianteFilter(options, params);
  params.push(limit, (page - 1) * limit);
  return rows(db, `
    SELECT ${COMERCIANTE_COLUMNS}
    FROM comerciantes c JOIN rubros r ON r.id = c.rubro_id JOIN zonas z ON z.id = c.zona_id
    ${where}
    ORDER BY c.id DESC
    LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
}

export async function countComerciantes(db, options = {}) {
  const params = [];
  const where = comercianteFilter(options, params);
  const result = await first(db, `SELECT COUNT(*) AS total FROM comerciantes c ${where}`, params);
  return Number(result.total);
}

// Documento provisional de un titular del padrón sin DNI (TEMP_DNI_ + huella del nombre): lo genera la
// importación del padrón o la semilla ferial; nadie lo escribe a mano desde la API.
const DOCUMENTO_TEMPORAL_RE = /^TEMP_[A-Z0-9_]+$/;
export const esDocumentoTemporal = (value) => DOCUMENTO_TEMPORAL_RE.test(String(value || ''));

export function validateDocument(value, { temporal = false } = {}) {
  const document = String(value || '').trim();
  if (temporal && esDocumentoTemporal(document)) return document;
  const isDni = /^\d{8}$/.test(document);
  const isRuc = /^(10|15|17|20)\d{9}$/.test(document);
  if (!isDni && !isRuc) {
    throw new ValidationError('DNI debe tener 8 dígitos o RUC debe tener 11 dígitos válido');
  }
  return document;
}

async function ensureUniqueActiveDocument(db, dniRuc, excludeId = null) {
  const result = excludeId
    ? await first(db, `SELECT id FROM comerciantes WHERE dni_ruc = $1 AND id <> $2 AND estado IN ('activo', 'pendiente')`, [dniRuc, Number(excludeId)])
    : await first(db, `SELECT id FROM comerciantes WHERE dni_ruc = $1 AND estado IN ('activo', 'pendiente')`, [dniRuc]);
  if (result) throw new ConflictError('Ya existe un comerciante activo con ese DNI/RUC');
}

// Un solo tipo de comerciante (decisión del usuario, 23/11/2026; migración 0039, reemplaza RN-07 y RN-52): a todos
// se les cobra el día que están presentes, y un día presente sin pagar queda como deuda. Se guarda como 'ferial',
// que ya cobraba así. Un tipo que llegue en el pedido (pantalla antigua, cola sin señal, padrón) se ignora: no hay
// otro que elegir. Los meses en que alguien fue eventual se siguen liquidando como entonces (0023).
const TIPO_COMERCIANTE = 'ferial';
const ESTADOS_COMERCIANTE = ['activo', 'inactivo', 'pendiente'];

// documentoTemporal: solo la importación del padrón lo activa, para el titular sin DNI. Ese comerciante
// queda PENDIENTE_REGULARIZACION hasta que se registre su DNI real.
export async function insertComerciante(db, payload, { documentoTemporal = false } = {}) {
  const dniRuc = validateDocument(payload.dni_ruc, { temporal: documentoTemporal });
  const empadronamiento = esDocumentoTemporal(dniRuc) ? 'PENDIENTE_REGULARIZACION' : 'REGULARIZADO';
  const nombre = String(payload.nombre || '').trim();
  const rubroId = Number(payload.rubro_id);
  const zonaId = Number(payload.zona_id);
  const tipoComerciante = TIPO_COMERCIANTE;
  const estado = String(payload.estado || 'activo').trim();
  const usuarioCreador = Number(payload.usuario_creador || 1);

  if (!dniRuc || !nombre || !rubroId || !zonaId) throw new ValidationError('DNI/RUC, nombre, rubro y zona son obligatorios');
  if (!ESTADOS_COMERCIANTE.includes(estado)) throw new ValidationError('Estado de comerciante no válido');

  await ensureUniqueActiveDocument(db, dniRuc);

  const creator = await first(db, 'SELECT id FROM usuarios WHERE id = $1', [usuarioCreador]);
  const creatorId = creator ? usuarioCreador : null;

  // La baja es lógica: si el documento pertenece a un comerciante dado de baja, se reactiva.
  const dormant = await first(db, `SELECT id FROM comerciantes WHERE dni_ruc = $1 AND estado = 'inactivo'`, [dniRuc]);
  let id;
  if (dormant) {
    await db.query(`
      UPDATE comerciantes
      SET nombre = $1, rubro_id = $2, zona_id = $3, tipo_comerciante = $4, estado = $5,
          usuario_creador_id = $6, fecha_baja = NULL, estado_empadronamiento = $8
      WHERE id = $7`, [nombre, rubroId, zonaId, tipoComerciante, estado, creatorId, dormant.id, empadronamiento]);
    id = dormant.id;
  } else {
    const created = await first(db, `
      INSERT INTO comerciantes (dni_ruc, nombre, rubro_id, zona_id, tipo_comerciante, estado, usuario_creador_id, estado_empadronamiento)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [dniRuc, nombre, rubroId, zonaId, tipoComerciante, estado, creatorId, empadronamiento]);
    id = created.id;
  }

  const { codigo, correlativo } = await first(db, 'SELECT codigo, correlativo FROM comerciantes WHERE id = $1', [id]);
  return {
    id,
    correlativo,
    codigo,
    dni_ruc: dniRuc,
    nombre,
    rubro_id: rubroId,
    zona_id: zonaId,
    categoria: tipoComerciante,
    tipo_comerciante: tipoComerciante,
    estado,
    usuario_creador: usuarioCreador
  };
}

export async function updateComerciante(db, id, payload, { zonaDelPuesto = false } = {}) {
  const current = await findComerciante(db, id);
  if (!current) throw new NotFoundError('Comerciante no encontrado');

  // El documento provisional se conserva mientras no se envíe otro; uno nuevo tiene que ser un DNI/RUC real.
  const sameDocument = payload.dni_ruc === undefined || String(payload.dni_ruc).trim() === current.dni_ruc;
  const dniRuc = sameDocument ? current.dni_ruc : validateDocument(payload.dni_ruc);
  // Registrar el DNI real de un titular importado sin DNI lo regulariza.
  const regulariza = !sameDocument && esDocumentoTemporal(current.dni_ruc);
  const nombre = payload.nombre === undefined ? current.nombre : String(payload.nombre).trim();
  const rubroId = payload.rubro_id === undefined ? current.rubro_id : Number(payload.rubro_id);
  const zonaId = payload.zona_id === undefined ? current.zona_id : Number(payload.zona_id);
  const tipoComerciante = TIPO_COMERCIANTE;
  // Al regularizarse, el pendiente pasa a activo salvo que se pida otro estado.
  const estado = payload.estado === undefined
    ? (regulariza && current.estado === 'pendiente' ? 'activo' : current.estado)
    : String(payload.estado).trim();

  if (!nombre || !rubroId || !zonaId) throw new ValidationError('Nombre, rubro y zona son obligatorios');
  if (!ESTADOS_COMERCIANTE.includes(estado)) throw new ValidationError('Estado de comerciante no válido');
  // RN-06 (decisión del usuario, 15/11/2026): la zona de quien tiene puesto es la de su puesto principal; la base
  // la sigue sola (trigger de la 0036). zonaDelPuesto: la pantalla avisa en vez de ignorar el cambio en silencio.
  // La importación del padrón no lo pide: actualiza al comerciante antes que a su puesto y la base lo acomoda.
  if (zonaDelPuesto && zonaId !== Number(current.zona_id)) {
    const principal = await first(db, `
      SELECT p.zona_id, z.nombre FROM puestos p JOIN zonas z ON z.id = p.zona_id
      WHERE p.comerciante_id = $1 AND p.estado NOT IN ('disponible', 'inactivo') ORDER BY p.id LIMIT 1`, [Number(id)]);
    if (principal && Number(principal.zona_id) !== zonaId) {
      throw new ValidationError(`La zona del comerciante es la de su puesto principal (${principal.nombre}): para cambiarla, cambie la zona del puesto`);
    }
  }

  await ensureUniqueActiveDocument(db, dniRuc, Number(id));
  // El documento es único en la base aunque su dueño esté dado de baja: antes el UPDATE chocaba con el UNIQUE y la
  // pantalla decía solo "El registro ya existe" (12/11/2026). Se dice de quién es, para reactivarlo en vez de duplicarlo.
  if (!sameDocument) {
    const dueno = await first(db, `SELECT codigo FROM comerciantes WHERE dni_ruc = $1 AND id <> $2`, [dniRuc, Number(id)]);
    if (dueno) throw new ConflictError(`Ese DNI/RUC es del comerciante dado de baja ${dueno.codigo}: reactívelo en lugar de registrar el documento en otro comerciante`);
  }

  await db.query(`
    UPDATE comerciantes
    SET dni_ruc = $1, nombre = $2, rubro_id = $3, zona_id = $4, tipo_comerciante = $5, estado = $6,
        estado_empadronamiento = CASE WHEN $8 THEN 'REGULARIZADO' ELSE estado_empadronamiento END
    WHERE id = $7`, [dniRuc, nombre, rubroId, zonaId, tipoComerciante, estado, Number(id), regulariza]);

  // Pasar a inactivo editando el estado es una baja como la de deactivateComerciante: sus puestos dejan
  // de generar deuda. Al reactivarlo se limpia la fecha de baja; los puestos se vuelven a asignar.
  if (estado === 'inactivo' && current.estado !== 'inactivo') await darDeBajaComerciante(db, id);
  if (estado !== 'inactivo' && current.estado === 'inactivo') {
    await db.query('UPDATE comerciantes SET fecha_baja = NULL WHERE id = $1', [Number(id)]);
  }

  return findComerciante(db, id);
}

// Una sola sentencia: los puestos y el comerciante se dan de baja juntos aunque no haya transacción.
// La baja también anula la llave del portal, para que una reactivación no reviva un carnet viejo.
async function darDeBajaComerciante(db, id) {
  await db.query(`
    WITH baja AS (UPDATE puestos SET estado = 'inactivo' WHERE comerciante_id = $1),
         sin_portal AS (DELETE FROM comerciante_portal_acceso WHERE comerciante_id = $1)
    UPDATE comerciantes SET estado = 'inactivo', fecha_baja = now() WHERE id = $1`, [Number(id)]);
}

// Baja lógica: se conserva el historial de cobros y notificaciones.
export async function deactivateComerciante(db, id) {
  const merchantId = Number(id);
  if (!(await first(db, 'SELECT id FROM comerciantes WHERE id = $1', [merchantId]))) throw new NotFoundError('Comerciante no encontrado');
  await darDeBajaComerciante(db, merchantId);
  return { id: merchantId, eliminado: true };
}

// ---------------------------------------------------------------------------
// Puestos
// ---------------------------------------------------------------------------

const PUESTO_SELECT = `
  SELECT p.id, p.comerciante_id, c.nombre AS comerciante, c.estado AS comerciante_estado,
         p.zona_id, z.nombre AS zona, p.direccion, p.metros_cuadrados, p.estado,
         p.codigo_puesto AS codigo, p.latitud, p.longitud, p.zona_por_regularizar,
         c.tipo_comerciante AS categoria, c.tipo_comerciante, c.codigo AS comerciante_codigo
  FROM puestos p
  LEFT JOIN comerciantes c ON c.id = p.comerciante_id
  JOIN zonas z ON z.id = p.zona_id`;

// Estado de pago de cada puesto en el periodo. La deuda es del comerciante: se calcula con
// calcularLiquidacion (la misma de Pagos) y se muestra en su puesto principal, el de menor id
// entre los cobrables (mismo criterio que findMerchantPost); sus otros puestos salen "incluido".
async function withPaymentStatus(db, puestos, periodo = currentPeriod()) {
  const merchantIds = [...new Set(puestos.filter((p) => p.comerciante_id).map((p) => Number(p.comerciante_id)))];
  const principalPorComerciante = new Map(
    merchantIds.length
      ? (await rows(db, `
          SELECT DISTINCT ON (comerciante_id) comerciante_id, id, codigo_puesto
          FROM puestos
          WHERE comerciante_id = ANY($1::bigint[]) AND estado NOT IN ('disponible', 'inactivo')
          ORDER BY comerciante_id, id`, [merchantIds])).map((row) => [Number(row.comerciante_id), row])
      : []
  );

  // De a LIQUIDACIONES_EN_PARALELO: una por una, el mapa con ~3000 comerciantes tardaba 7,4 s (11/11/2026).
  const liquidaciones = new Map(await enGrupos(db, [...principalPorComerciante.keys()], async (merchantId) => {
    try {
      return [merchantId, await calcularLiquidacion(db, merchantId, periodo)];
    } catch (error) {
      return [merchantId, { error: error.message }];
    }
  }));

  return puestos.map((puesto) => {
    const result = { ...puesto, periodo, saldo_pendiente: 0, monto_total: 0, monto_pagado: 0, cobro_diario: false, puesto_principal: null, motivo: null };
    if (puesto.estado === 'inactivo') return { ...result, estado_pago: 'inactivo' };
    if (!puesto.comerciante_id) return { ...result, estado_pago: puesto.estado === 'reservado' ? 'reservado' : 'libre' };
    // Ferial ausente: el puesto queda disponible pero conserva a su titular; no devenga.
    if (puesto.estado === 'disponible') return { ...result, estado_pago: 'ausente' };

    const principal = principalPorComerciante.get(Number(puesto.comerciante_id));
    if (principal && Number(principal.id) !== Number(puesto.id)) {
      return { ...result, estado_pago: 'incluido', puesto_principal: principal.codigo_puesto };
    }
    const liquidacion = liquidaciones.get(Number(puesto.comerciante_id));
    if (!liquidacion || liquidacion.error) return { ...result, estado_pago: 'sin_tarifa', motivo: liquidacion?.error || null };
    const montos = {
      saldo_pendiente: Number(liquidacion.saldo || 0),
      monto_total: Number(liquidacion.monto_total || 0),
      monto_pagado: Number(liquidacion.monto_pagado || 0),
      cobro_diario: Boolean(liquidacion.cobro_diario)
    };
    if (liquidacion.no_devengo) return { ...result, ...montos, estado_pago: 'no_devenga', motivo: liquidacion.motivo || null };
    return { ...result, ...montos, estado_pago: montos.saldo_pendiente > 0 ? 'pendiente' : 'pagado' };
  });
}

// conPagos: false cuando solo hace falta contar o ubicar puestos (evita recorrer las liquidaciones).
export async function getPuestos(db, { incluirInactivos = false, conPagos = true, periodo } = {}) {
  const puestos = await rows(db, `${PUESTO_SELECT} ${incluirInactivos ? '' : `WHERE p.estado <> 'inactivo'`} ORDER BY p.id DESC`);
  return conPagos ? withPaymentStatus(db, puestos, periodo) : puestos;
}

async function findPuesto(db, id) {
  const puesto = await first(db, `${PUESTO_SELECT} WHERE p.id = $1`, [Number(id)]);
  return puesto ? (await withPaymentStatus(db, [puesto]))[0] : null;
}

// undefined = no se envió; null, '' o 0 = sin titular (puesto libre).
function parseComercianteId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '' || Number(value) === 0) return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id < 0) throw new ValidationError('Comerciante no válido');
  return id;
}

// Coordenada del puesto: vacía (null, '' o no numérica) queda null; Number(null) daría 0 (golfo de Guinea).
function parseCoord(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function validatePuestoPlacement(db, { comercianteId, zonaId, direccion, estado, excludeId = null }) {
  if (!['ocupado', 'disponible', 'reservado', 'inactivo'].includes(estado)) throw new ValidationError('Estado de puesto no válido');
  if (estado === 'ocupado' && !comercianteId) throw new ValidationError('Un puesto ocupado necesita un comerciante titular');
  if (!(await first(db, 'SELECT id FROM zonas WHERE id = $1', [zonaId]))) throw new ValidationError('La zona elegida no existe');
  if (comercianteId) {
    const merchant = await first(db, `SELECT id FROM comerciantes WHERE id = $1 AND estado <> 'inactivo'`, [comercianteId]);
    if (!merchant) throw new ValidationError('El comerciante no existe o está inactivo');
  }
  // Un mismo lugar (zona + dirección) no puede tener puestos activos de titulares distintos.
  const duplicate = await first(db, `
    SELECT id FROM puestos
    WHERE zona_id = $1 AND lower(btrim(direccion)) = lower(btrim($2)) AND estado <> 'inactivo'
      AND comerciante_id IS DISTINCT FROM $3 AND ($4::bigint IS NULL OR id <> $4)`,
  [zonaId, direccion, comercianteId, excludeId]);
  if (duplicate) throw new ConflictError('El puesto físico ya está asignado a otro comerciante');
}

// devolver: false evita recalcular el estado de pago del puesto (findPuesto) cuando el llamador no lo usa,
// como la importación del padrón, que guarda miles de puestos seguidos.
// soloZonaDelTitular: el cobrador (decisión del usuario, 11/11/2026). Un puesto con titular queda en la zona
// del comerciante: si no, crear un puesto en una zona más barata rodeaba la prohibición de cambiar la zona.
// Un puesto sin titular no genera deuda hasta que el administrador se lo asigna.
export async function insertPuesto(db, payload, { devolver = true, soloZonaDelTitular = false } = {}) {
  const comercianteId = parseComercianteId(payload.comerciante_id) ?? null;
  const zonaId = Number(payload.zona_id);
  const direccion = String(payload.direccion || '').trim();
  // null = sin metraje: el cobro es por día y no usa metros (13/11/2026); el metraje queda como dato.
  const metros = payload.metros_cuadrados === null || payload.metros_cuadrados === undefined || payload.metros_cuadrados === ''
    ? null : Number(payload.metros_cuadrados);
  const estado = String(payload.estado || (comercianteId ? 'ocupado' : 'disponible')).trim();
  const codigo = String(payload.codigo_puesto || payload.codigoPuesto || '').trim() || null;
  const latitud = parseCoord(payload.latitud);
  const longitud = parseCoord(payload.longitud);
  // Solo la importación del padrón la envía (migrations/0018_zona_por_regularizar.sql).
  const zonaPorRegularizar = payload.zona_por_regularizar ?? null;
  // Clave que genera el celular por cada alta (migrations/0022_puesto_clave_cliente.sql): un reenvío de la
  // cola del mapa, cuando la respuesta se perdió, devuelve el puesto ya creado en vez de crear otro igual.
  const claveCliente = parseClaveCliente(payload.clave_cliente ?? payload.claveCliente);
  if (claveCliente) {
    const previo = await first(db, 'SELECT id FROM puestos WHERE clave_cliente = $1', [claveCliente]);
    if (previo) return puestoYaRegistrado(db, previo.id, devolver);
  }

  if (!zonaId || !direccion || (metros !== null && (!Number.isFinite(metros) || metros <= 0))) {
    throw new ValidationError('Zona y dirección son obligatorias, y los metros cuadrados, si se envían, deben ser mayores que cero');
  }
  if (estado === 'inactivo') throw new ValidationError('Estado de puesto no válido');
  if (soloZonaDelTitular && comercianteId) {
    const titular = await first(db, 'SELECT zona_id FROM comerciantes WHERE id = $1', [comercianteId]);
    if (titular && Number(titular.zona_id) !== zonaId) {
      throw new ForbiddenError('El puesto de un comerciante va en la zona del comerciante: otra zona la asigna el super administrador');
    }
  }
  await validatePuestoPlacement(db, { comercianteId, zonaId, direccion, estado });

  const next = await first(db, `SELECT nextval(pg_get_serial_sequence('puestos', 'id')) AS id`);
  const finalCode = codigo || `S-${String(next.id).padStart(3, '0')}`;
  try {
    await db.query(`
      INSERT INTO puestos (id, comerciante_id, zona_id, direccion, metros_cuadrados, estado, codigo_puesto, latitud, longitud, zona_por_regularizar, clave_cliente)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [next.id, comercianteId, zonaId, direccion, metros, estado, finalCode, latitud, longitud, zonaPorRegularizar, claveCliente]);
  } catch (error) {
    // Dos envíos del mismo alta a la vez: el segundo choca con la clave del primero y recibe ese puesto.
    if (error.code === '23505' && error.constraint === 'uq_puestos_clave_cliente') {
      const previo = await first(pool, 'SELECT id FROM puestos WHERE clave_cliente = $1', [claveCliente]);
      if (previo) return puestoYaRegistrado(pool, previo.id, devolver);
    }
    if (error.code === '23505') throw new ConflictError(`El código de puesto ${finalCode} ya está asignado`);
    throw error;
  }
  return devolver ? findPuesto(db, next.id) : { id: Number(next.id) };
}

const CLAVE_CLIENTE_RE = /^[A-Za-z0-9-]{8,80}$/;

function parseClaveCliente(value) {
  if (value === undefined || value === null || value === '') return null;
  const clave = String(value).trim();
  if (!CLAVE_CLIENTE_RE.test(clave)) throw new ValidationError('La clave del puesto nuevo no es válida');
  return clave;
}

async function puestoYaRegistrado(db, id, devolver) {
  const puesto = devolver ? await findPuesto(db, id) : { id: Number(id) };
  return { ...puesto, ya_registrado: true };
}

// Si se envía comerciante_id sin estado: con titular pasa a ocupado; con null queda libre (disponible).
// puedeCambiarZona: false para quien no es super_admin (decisión del usuario, 28/10/2026). La zona del puesto
// fija la tarifa del cobro por día, así que el cobrador no la cambia ni confirma una "zona por regularizar";
// sí mueve el puesto en el mapa.
// soloUbicacion: también el cobrador (decisión del usuario, 11/11/2026). Solo corrige la ubicación GPS y la
// dirección; cambiar el titular (la deuda pasaría a otro), el estado o el metraje es del super administrador.
// Se compara con lo guardado: la cola del mapa reenvía el puesto completo.
export async function updatePuesto(db, id, payload, { devolver = true, puedeCambiarZona = true, soloUbicacion = false } = {}) {
  const puestoId = Number(id);
  const current = await first(db, 'SELECT * FROM puestos WHERE id = $1', [puestoId]);
  if (!current) throw new NotFoundError('Puesto no encontrado');

  const requested = parseComercianteId(payload.comerciante_id);
  const comercianteId = requested === undefined ? current.comerciante_id : requested;
  const zonaId = Number(payload.zona_id ?? current.zona_id);
  if (!puedeCambiarZona && zonaId !== Number(current.zona_id)) {
    throw new ForbiddenError('Solo el super administrador puede cambiar la zona de un puesto: la zona fija la tarifa que se cobra');
  }
  const direccion = String(payload.direccion ?? current.direccion ?? '').trim();
  // El metraje es opcional (el cobro es por día): se respeta mientras no se envíe uno; '' o null lo borra.
  const metros = payload.metros_cuadrados === undefined ? current.metros_cuadrados
    : payload.metros_cuadrados === null || payload.metros_cuadrados === '' ? null : Number(payload.metros_cuadrados);
  const estado = String(payload.estado ?? (requested === undefined ? current.estado : requested ? 'ocupado' : 'disponible')).trim();
  if (soloUbicacion) {
    const mismo = (a, b) => (a === null || a === undefined ? null : Number(a)) === (b === null || b === undefined ? null : Number(b));
    if (!mismo(comercianteId, current.comerciante_id)) {
      throw new ForbiddenError('Solo el super administrador cambia el titular de un puesto: la deuda pasaría a otro comerciante');
    }
    if (estado !== current.estado) throw new ForbiddenError('Solo el super administrador cambia el estado de un puesto');
    if (!mismo(metros, current.metros_cuadrados)) throw new ForbiddenError('Solo el super administrador cambia el metraje de un puesto');
  }
  // Sin coordenada en el pedido se conserva la actual (también si es null).
  const latitud = payload.latitud === undefined ? parseCoord(current.latitud) : parseCoord(payload.latitud);
  const longitud = payload.longitud === undefined ? parseCoord(current.longitud) : parseCoord(payload.longitud);
  // Enviar una zona la confirma y borra la marca "zona por regularizar"; el padrón envía la marca explícita.
  const zonaPorRegularizar = payload.zona_por_regularizar !== undefined ? payload.zona_por_regularizar
    : payload.zona_id !== undefined && puedeCambiarZona ? null : current.zona_por_regularizar;

  if (!zonaId || !direccion || (metros !== null && (!Number.isFinite(metros) || metros <= 0))) {
    throw new ValidationError('Zona y dirección son obligatorias, y los metros cuadrados, si se envían, deben ser mayores que cero');
  }
  await validatePuestoPlacement(db, { comercianteId, zonaId, direccion, estado, excludeId: puestoId });

  await db.query(`
    UPDATE puestos
    SET comerciante_id = $1, zona_id = $2, direccion = $3, metros_cuadrados = $4, estado = $5, latitud = $6, longitud = $7,
        zona_por_regularizar = $8
    WHERE id = $9`,
  [comercianteId, zonaId, direccion, metros, estado, latitud, longitud, zonaPorRegularizar, puestoId]);

  return devolver ? findPuesto(db, puestoId) : { id: puestoId };
}

// Deja el puesto físico sin titular para asignarlo a otro comerciante; los cobros pasados no cambian.
export async function liberarPuesto(db, id) {
  const puestoId = Number(id);
  const current = await first(db, 'SELECT estado, comerciante_id FROM puestos WHERE id = $1', [puestoId]);
  if (!current) throw new NotFoundError('Puesto no encontrado');
  if (current.estado === 'inactivo') throw new ValidationError('El puesto está dado de baja');
  // Reenviar la liberación (la cola del mapa con señal débil, 12/11/2026) no es un error: ya está libre.
  if (current.estado === 'disponible' && current.comerciante_id === null) return { ...(await findPuesto(db, puestoId)), ya_libre: true };
  await db.query(`UPDATE puestos SET comerciante_id = NULL, estado = 'disponible' WHERE id = $1`, [puestoId]);
  return findPuesto(db, puestoId);
}

export async function deactivatePuesto(db, id) {
  const puestoId = Number(id);
  const current = await first(db, 'SELECT estado FROM puestos WHERE id = $1', [puestoId]);
  if (!current) throw new NotFoundError('Puesto no encontrado');
  // Reenviar la baja (la cola del mapa con señal débil, 12/11/2026) no es un error: ya estaba dado de baja.
  if (current.estado === 'inactivo') return { ...(await findPuesto(db, puestoId)), ya_dado_de_baja: true };
  await db.query(`UPDATE puestos SET estado = 'inactivo' WHERE id = $1`, [puestoId]);
  return findPuesto(db, puestoId);
}

// ---------------------------------------------------------------------------
// Tarifas y liquidación
// ---------------------------------------------------------------------------

const TARIFA_SELECT = `
  SELECT t.id, t.rubro_id, COALESCE(r.nombre, 'Todos los rubros') AS rubro, t.zona_id, zt.nombre AS zona, t.tipo_via, t.tipo_tarifa,
         t.monto_fijo, t.monto_variable, t.unidad_medida, ${DAY('t.vigencia_inicio')} AS vigencia_inicio, ${DAY('t.vigencia_fin')} AS vigencia_fin,
         CASE WHEN t.activo THEN 1 ELSE 0 END AS estado, t.version, t.norma
  FROM tarifas t LEFT JOIN rubros r ON r.id = t.rubro_id LEFT JOIN zonas zt ON zt.id = t.zona_id`;

// Historial de precios por día de las zonas; las tarifas del cobro anterior (por rubro, mensuales) salen inactivas.
export async function getTarifas(db, options = {}) {
  const zonaId = Number(options.zona_id || 0);
  return rows(db, `${TARIFA_SELECT} ${zonaId ? 'WHERE t.zona_id = $1' : ''} ORDER BY t.activo DESC, zt.nombre, t.vigencia_inicio DESC, t.id DESC`, zonaId ? [zonaId] : []);
}

async function findTarifa(db, id) {
  return first(db, `${TARIFA_SELECT} WHERE t.id = $1`, [Number(id)]);
}

// Una tarifa es el precio de un día en una zona (decisión del usuario, 13/11/2026; migración 0032): la fija el
// super_admin y se cobra por cada día cobrado. Ya no hay tarifas por rubro, por tipo de vía, mensuales ni por m²:
// se rechazan con un mensaje claro en vez de guardarse sin efecto.
const vacio = (value) => value === undefined || value === null || value === '';

// La ordenanza o resolución que respalda un precio (RN-15, decisión del usuario del 15/11/2026): obligatoria en
// todo precio nuevo. La base lo repite (tarifas_con_norma, 0036); los precios anteriores pueden no tenerla.
function normaDelPrecio(valor) {
  const norma = cleanText(valor, 120) || '';
  if (norma.length < 3) throw new ValidationError('Indique la ordenanza o resolución que respalda el precio');
  return norma;
}

function validateTariff(payload) {
  const zonaId = vacio(payload.zona_id) ? null : Number(payload.zona_id);
  const montoFijo = Number(Number(payload.monto_fijo || 0).toFixed(2));
  const vigenciaInicio = String(payload.vigencia_inicio || '').trim();
  const vigenciaFin = payload.vigencia_fin ? String(payload.vigencia_fin).trim() : null;
  const version = Number(payload.version ?? 1);

  if (!(zonaId > 0)) throw new ValidationError('Elija la zona: el precio por día se fija para cada zona');
  if (!vacio(payload.rubro_id)) throw new ValidationError('El precio es de la zona, no del rubro: se cobra igual a todos los rubros');
  if (!vacio(payload.tipo_via)) throw new ValidationError('El tipo de vía es de la zona: ponga el precio a la zona');
  if (!vacio(payload.unidad_medida) && payload.unidad_medida !== 'dia') {
    throw new ValidationError('Solo se cobra por día cobrado: no hay tarifas mensuales, semanales ni por metro cuadrado');
  }
  if (Number(payload.monto_variable || 0) !== 0) throw new ValidationError('El precio por día es un monto fijo por puesto, sin metros');
  if (!Number.isFinite(montoFijo) || montoFijo <= 0) throw new ValidationError('El precio por día debe ser mayor que cero');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(vigenciaInicio)) throw new ValidationError('La fecha desde la que rige debe usar formato AAAA-MM-DD');
  if (vigenciaFin && vigenciaFin < vigenciaInicio) throw new ValidationError('La vigencia final no puede ser anterior a la inicial');
  if (!Number.isFinite(version) || version < 1) throw new ValidationError('La versión de la tarifa no es válida');

  return {
    rubroId: null, zonaId, tipoVia: null, tipoTarifa: 'fija', montoFijo, montoVariable: 0, unidadMedida: 'dia',
    vigenciaInicio, vigenciaFin, version
  };
}

// Tarifas activas de la misma zona cuyas fechas se cruzan con las indicadas (migración 0020).
function tarifasQueSeCruzan(db, tariff, excluirId = null) {
  return rows(db, `
    SELECT id, vigencia_inicio::text AS vigencia_inicio, vigencia_fin::text AS vigencia_fin FROM tarifas
    WHERE activo AND id <> COALESCE($1::int, 0)
      AND rubro_id IS NOT DISTINCT FROM $2::int AND zona_id IS NOT DISTINCT FROM $3::int AND tipo_via IS NOT DISTINCT FROM $4::text
      AND daterange(vigencia_inicio, vigencia_fin, '[]') && daterange($5::date, $6::date, '[]')
    ORDER BY vigencia_inicio`,
  [excluirId, tariff.rubroId, tariff.zonaId, tariff.tipoVia, tariff.vigenciaInicio, tariff.vigenciaFin]);
}

function errorCruceTarifa({ vigencia_inicio: inicio, vigencia_fin: fin }) {
  const fechas = fin ? `del ${inicio} al ${fin}` : `desde el ${inicio} en adelante`;
  return new ConflictError(`La zona ya tiene un precio vigente ${fechas}. Corrija las fechas para que no se crucen`);
}

// Una tarifa que empieza después cierra la anterior el día previo; los meses pasados no cambian. Si empieza el
// mismo día o antes, o termina antes que la anterior (quedaría un tramo sin tarifa), se rechaza.
// Una tarifa nueva no empieza antes de hoy (decisión del usuario, 11/11/2026): con una fecha pasada cerraba la
// anterior hacia atrás y recalculaba meses ya cobrados, lo mismo que se prohibió al editar (updateTarifa). Si una
// ordenanza llega tarde, la diferencia se cobra aparte. permitirInicioPasado solo lo usan las pruebas para armar
// historia; la API nunca lo pasa.
export async function insertTarifa(db, payload, { permitirInicioPasado = false } = {}) {
  const tariff = validateTariff({ ...payload, version: payload.version ?? 1 });
  const norma = normaDelPrecio(payload.norma);
  if (!permitirInicioPasado && tariff.vigenciaInicio < todayInLima()) {
    throw new ValidationError(`Un precio nuevo no puede empezar antes de hoy (${todayInLima()}): cambiaría lo que ya se cobró`);
  }
  if (!(await first(db, 'SELECT id FROM zonas WHERE id = $1', [tariff.zonaId]))) throw new ValidationError('La zona no existe');
  const { id, cerradas } = await withTransaction(async (client) => {
    const cruces = await tarifasQueSeCruzan(client, tariff);
    const noSeCierra = cruces.find((otra) => otra.vigencia_inicio >= tariff.vigenciaInicio
      || (tariff.vigenciaFin && (!otra.vigencia_fin || otra.vigencia_fin > tariff.vigenciaFin)));
    if (noSeCierra) throw errorCruceTarifa(noSeCierra);

    const cierre = cruces.length ? await client.query(`
      UPDATE tarifas SET vigencia_fin = $1::date - 1, version = version + 1
      WHERE id = ANY($2::int[]) RETURNING id, vigencia_fin::text AS vigencia_fin`,
    [tariff.vigenciaInicio, cruces.map((otra) => otra.id)]) : { rows: [] };

    const created = await first(client, `
      INSERT INTO tarifas (rubro_id, zona_id, tipo_via, tipo_tarifa, monto_fijo, monto_variable, unidad_medida, vigencia_inicio, vigencia_fin, activo, version, norma)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE, $10, $11) RETURNING id`,
    [tariff.rubroId, tariff.zonaId, tariff.tipoVia, tariff.tipoTarifa, tariff.montoFijo, tariff.montoVariable, tariff.unidadMedida, tariff.vigenciaInicio, tariff.vigenciaFin, tariff.version, norma]);
    return { id: created.id, cerradas: cierre.rows };
  });
  // Va en la respuesta para que la auditoría de la ruta registre también el cierre de la anterior.
  return { ...(await findTarifa(db, id)), tarifas_cerradas: cerradas };
}

export async function updateTarifa(db, id, payload) {
  const current = await findTarifa(db, id);
  if (!current) throw new NotFoundError('Tarifa no encontrada');

  const receivedVersion = payload.version === undefined ? current.version : Number(payload.version);
  if (!Number.isFinite(receivedVersion) || receivedVersion !== current.version) {
    throw new ConflictError('La tarifa fue actualizada por otro usuario; recargue la versión antes de continuar');
  }

  // Una tarifa del cobro anterior (por rubro, mensual…) quedó inactiva con la 0032: no se edita.
  if (current.unidad_medida !== 'dia') {
    throw new ValidationError('Esta tarifa es del cobro anterior (por rubro o por mes) y ya no se usa: ponga el precio por día de la zona');
  }
  const tariff = validateTariff({
    rubro_id: payload.rubro_id,
    zona_id: payload.zona_id === undefined ? current.zona_id : payload.zona_id,
    tipo_via: payload.tipo_via,
    monto_fijo: payload.monto_fijo ?? current.monto_fijo,
    monto_variable: payload.monto_variable,
    unidad_medida: payload.unidad_medida,
    vigencia_inicio: payload.vigencia_inicio ?? current.vigencia_inicio,
    vigencia_fin: payload.vigencia_fin ?? current.vigencia_fin,
    version: current.version + 1
  });

  // Una tarifa que ya empezó a regir no cambia lo que cobra (decisión del usuario, 11/11/2026): editarla
  // recalculaba los meses pasados y un mes pagado aparecía con deuda o saldo a favor. Para otro monto se crea
  // una tarifa nueva, que cierra esta sola. Sí se puede cerrar con vigencia_fin, pero no antes de hoy.
  const hoy = todayInLima();
  // Una tarifa que todavía no empieza tampoco se mueve a una fecha pasada: sería crearla hacia atrás.
  if (current.vigencia_inicio > hoy && tariff.vigenciaInicio < hoy) {
    throw new ValidationError(`La tarifa no puede empezar antes de hoy (${hoy}): cambiaría lo que ya se cobró`);
  }
  if (current.vigencia_inicio <= hoy) {
    const cambiaCobro = ['rubro_id', 'zona_id', 'tipo_via', 'tipo_tarifa', 'monto_fijo', 'monto_variable', 'unidad_medida', 'vigencia_inicio']
      .filter((campo) => payload[campo] !== undefined)
      .filter((campo) => {
        const antes = { rubro_id: current.rubro_id, zona_id: current.zona_id, tipo_via: current.tipo_via }[campo] ?? current[campo];
        const despues = payload[campo] === '' ? null : payload[campo];
        if (['monto_fijo', 'monto_variable', 'rubro_id', 'zona_id'].includes(campo)) {
          return (antes === null || antes === undefined ? null : Number(antes)) !== (despues === null ? null : Number(despues));
        }
        return String(antes ?? '') !== String(despues ?? '');
      });
    if (cambiaCobro.length) {
      throw new ValidationError(`Este precio rige desde el ${current.vigencia_inicio}: para cambiar ${cambiaCobro.includes('monto_fijo') ? 'el monto' : 'lo que cobra'} registre un precio nuevo desde el día que corresponda; el anterior se cierra solo`);
    }
    if (payload.vigencia_fin !== undefined && payload.vigencia_fin && String(payload.vigencia_fin) < hoy) {
      throw new ValidationError('Una tarifa que ya rigió no se puede cerrar antes de hoy: cambiaría la deuda de días pasados');
    }
  }

  // Editar nunca cierra otra tarifa: solo crear lo hace. Una tarifa inactiva no choca con ninguna.
  if (current.estado) {
    const [cruce] = await tarifasQueSeCruzan(db, tariff, Number(id));
    if (cruce) throw errorCruceTarifa(cruce);
  }

  const updated = await db.query(`
    UPDATE tarifas
    SET rubro_id = $1, zona_id = $2, tipo_tarifa = $3, monto_fijo = $4, monto_variable = $5, unidad_medida = $6,
        vigencia_inicio = $7, vigencia_fin = $8, version = $9, tipo_via = $12, norma = $13
    WHERE id = $10 AND version = $11`,
  [tariff.rubroId, tariff.zonaId, tariff.tipoTarifa, tariff.montoFijo, tariff.montoVariable, tariff.unidadMedida,
    tariff.vigenciaInicio, tariff.vigenciaFin, tariff.version, Number(id), current.version, tariff.tipoVia,
    // La norma se puede escribir o corregir siempre: no cambia lo que se cobra.
    payload.norma === undefined ? current.norma : normaDelPrecio(payload.norma)]);
  if (!updated.rowCount) throw new ConflictError('La tarifa fue actualizada por otro usuario; recargue la versión antes de continuar');

  return findTarifa(db, id);
}


// Puestos que tuvo el comerciante algún día del mes (puestos_tenencia, 0031). El eventual paga un día por cada
// uno (decisión del usuario, 12/11/2026). fecha: los metros que tenía el puesto ese día; sin ella, los de hoy.
async function puestosDelMes(db, merchantId, periodo, fecha = null) {
  return rows(db, `
    SELECT p.id, ${fecha ? 'metros_de_puesto(p.id, $4::date)' : 'p.metros_cuadrados'} AS metros_cuadrados FROM puestos p
    WHERE EXISTS (SELECT 1 FROM puestos_tenencia t
                  WHERE t.puesto_id = p.id AND t.comerciante_id = $1
                    AND t.desde <= $3::date AND (t.hasta IS NULL OR t.hasta >= $2::date))
    ORDER BY p.id`, fecha ? [merchantId, `${periodo}-01`, finDeMes(periodo), fecha] : [merchantId, `${periodo}-01`, finDeMes(periodo)]);
}
const finDeMes = (periodo) => {
  const [anio, mes] = periodo.split('-').map(Number);
  return `${periodo}-${String(new Date(Date.UTC(anio, mes, 0)).getUTCDate()).padStart(2, '0')}`;
};

async function findMerchantPost(db, merchantId, fecha = null) {
  return first(db, `
    SELECT id, ${fecha ? 'metros_de_puesto(id, $2::date)' : 'metros_cuadrados'} AS metros_cuadrados, estado FROM puestos
    WHERE comerciante_id = $1 AND estado NOT IN ('disponible', 'inactivo')
    ORDER BY id LIMIT 1`, fecha ? [merchantId, fecha] : [merchantId]);
}

// Cómo era el comerciante en un mes pasado, en una sola consulta: el rubro y la zona del día 1 de ese mes
// (migración 0025) y sus cambios de tipo (0023, para tipoEnPeriodo). Rige desde el cambio: antes un mes pasado se
// liquidaba con los datos de hoy y corregir un rubro recalculaba meses ya pagados. El mes en curso usa los de hoy.
// Va en la misma consulta que ya se hacía por los cambios de tipo, así un mes pasado no suma consultas (medido con
// 3051 comerciantes: el recálculo del riesgo y la jornada quedan igual). metrosCambiaron evita metros_de_puesto
// cuando el comerciante nunca cambió un metraje (casi siempre).
// Ya no se mira si estuvo de baja el mes (0027): sin cuota mensual, un dado de baja no tiene días cobrados.
async function comercianteDelMes(db, merchant, periodo) {
  if (periodo >= currentPeriod()) return { merchant, cambiosTipo: [], metrosCambiaron: false };
  const datos = await first(db, `
    SELECT (SELECT valor_anterior FROM comerciantes_datos_cambios
             WHERE comerciante_id = $1 AND campo = 'rubro_id' AND desde > $2::date ORDER BY desde, id LIMIT 1) AS rubro_previo,
           (SELECT valor_anterior FROM comerciantes_datos_cambios
             WHERE comerciante_id = $1 AND campo = 'zona_id' AND desde > $2::date ORDER BY desde, id LIMIT 1) AS zona_previa,
           COALESCE((SELECT json_agg(json_build_object('tipo_anterior', tipo_anterior, 'tipo_nuevo', tipo_nuevo,
                       'desde', ${DAY('desde')}) ORDER BY desde, id)
                     FROM comerciantes_tipo_cambios WHERE comerciante_id = $1), '[]'::json) AS cambios_tipo,
           EXISTS (SELECT 1 FROM puestos_metros_cambios m JOIN puestos p ON p.id = m.puesto_id
                    WHERE p.comerciante_id = $1 AND m.desde > $2::date) AS metros_cambiaron`,
  [merchant.id, `${periodo}-01`]);
  const conCambios = datos.rubro_previo !== null || datos.zona_previa !== null;
  return {
    merchant: conCambios ? {
      ...merchant,
      rubro_id: datos.rubro_previo === null ? merchant.rubro_id : Number(datos.rubro_previo),
      zona_id: datos.zona_previa === null ? merchant.zona_id : Number(datos.zona_previa)
    } : merchant,
    cambiosTipo: datos.cambios_tipo,
    metrosCambiaron: datos.metros_cambiaron
  };
}

// Monto de un día: el precio de la zona (migración 0032), igual para todo rubro y sin metros.
function dailyTariffAmount(tarifa) {
  return Number(Number(tarifa.monto_fijo || 0).toFixed(2));
}

// Precio por día de la zona del comerciante (merchant.zona_id) vigente el día indicado; sin `dia`, el del día 1
// del periodo. Lo fija el super_admin (decisión del usuario, 13/11/2026): no depende del rubro ni de los metros.
// null = la zona no tiene precio ese día.
async function findApplicableTariff(db, merchant, periodo, opciones = {}) {
  const fecha = opciones.dia || `${periodo}-01`;
  return first(db, `
    ${TARIFA_SELECT}
    WHERE t.zona_id = $1 AND t.activo
      AND t.vigencia_inicio <= $2::date AND (t.vigencia_fin IS NULL OR t.vigencia_fin >= $2::date)
    ORDER BY t.vigencia_inicio DESC, t.id DESC LIMIT 1`,
  [merchant.zona_id, fecha]);
}

// Precios de la zona que rigen algún día del mes. Con ellos se elige el de cada día sin una consulta por día
// (tarifaDelDia): cada día se cobra con el precio vigente ese día (decisión del usuario, 11/11/2026).
async function tarifasDelMes(db, merchant, periodo) {
  return rows(db, `
    ${TARIFA_SELECT}
    WHERE t.zona_id = $1 AND t.activo
      AND t.vigencia_inicio <= $3::date AND (t.vigencia_fin IS NULL OR t.vigencia_fin >= $2::date)
    ORDER BY t.vigencia_inicio DESC, t.id DESC`,
  [merchant.zona_id, `${periodo}-01`, ultimoDiaDelMes(periodo)]);
}

const tarifaDelDia = (candidatas, dia) =>
  candidatas.find((tarifa) => tarifa.vigencia_inicio <= dia && (!tarifa.vigencia_fin || tarifa.vigencia_fin >= dia)) || null;

function ultimoDiaDelMes(periodo) {
  const [anio, mes] = periodo.split('-').map(Number);
  return `${periodo}-${String(new Date(Date.UTC(anio, mes, 0)).getUTCDate()).padStart(2, '0')}`;
}

// Días con asistencia en el mes, por puesto: cada puesto marcado un día se cobra ese día (dos puestos el
// mismo día son dos cobros). Cuenta también el puesto que conserva como ausente. Varias marcas del mismo
// puesto y día cuentan una vez, y la marca de la app (sesion '') manda sobre las del Excel de ese puesto y
// día: si el cobrador marcó "no salió", la P importada no cuenta.
// Los días son del titular de cada marca (a.comerciante_id, migración 0015), no del que tiene el puesto hoy:
// si el puesto pasó a otro o se liberó, lo marcado antes lo sigue debiendo quien lo tenía.
// La zona también es la de la marca (migración 0019, y la zona del día elegida en campo): si el puesto vendió en
// otra zona, sale una fila por cada zona, porque cada día se paga con el precio de su zona.
// diaMetros: los metros de los puestos ese día (0025, un mes pasado con cambios de metraje); NULL, los de hoy.
async function asistenciasPorPuesto(db, merchantId, periodo, diaMetros = null) {
  const data = await rows(db, `
    SELECT p.id AS puesto_id, p.codigo_puesto, a.zona_id, z.nombre AS zona,
           CASE WHEN $3::date IS NULL THEN p.metros_cuadrados ELSE metros_de_puesto(p.id, $3::date) END AS metros_cuadrados,
           COUNT(DISTINCT a.fecha)::int AS dias,
           array_agg(DISTINCT ${DAY('a.fecha')} ORDER BY ${DAY('a.fecha')}) AS fechas
    FROM asistencias_feriales a JOIN puestos p ON p.id = a.puesto_id JOIN zonas z ON z.id = a.zona_id
    WHERE a.comerciante_id = $1 AND a.asistio AND to_char(a.fecha, 'YYYY-MM') = $2
      AND (a.sesion = '' OR NOT EXISTS (
        SELECT 1 FROM asistencias_feriales app WHERE app.puesto_id = a.puesto_id AND app.fecha = a.fecha AND app.sesion = ''))
    GROUP BY p.id, a.zona_id, z.nombre ORDER BY p.id, MIN(a.fecha)`,
  [merchantId, periodo, diaMetros]);
  return data.map((fila) => ({ ...fila, puesto_id: Number(fila.puesto_id), zona_id: Number(fila.zona_id) }));
}

// Todos pagan por día cobrado (13/11/2026): al ferial y al permanente se les marca el día; al eventual se le
// cobra el día en que se le encuentra, sin marca. Queda async y con la firma de antes para sus llamadores.
// Desde el 23/11/2026 (0039) nadie es eventual: a todos se les marca el día. Se conserva por los datos antiguos.
async function cobraPorAsistencia(_db, merchant) {
  return String(merchant.tipo_comerciante || '').trim().toLowerCase() !== 'eventual';
}

// Todo lo pagado en el mes cuenta, con la tarifa que fuera: si se registra una tarifa nueva
// vigente desde el día 1, lo ya cobrado sigue descontando del saldo.
// Un cobro cuenta para el mes al que se aplicó (periodo_aplicado) o, si no lo tiene, el mes en que se hizo.
// Excepción (23/11/2026, 0039): el cobro de un día en que el comerciante era eventual pagó ese día, que nunca fue
// deuda (sin periodo_aplicado). Si en ese mes deja de ser eventual, ese cobro no descuenta sus días presentes
// después del cambio: si no, un día presente sin pagar salía cubierto por lo que pagó como eventual.
async function paidInPeriod(db, merchantId, periodo) {
  const pagos = await rows(db, `
    SELECT monto, periodo_aplicado, to_char(${LOCAL('fecha_cobro_cliente')}, 'YYYY-MM-DD') AS dia FROM transacciones
    WHERE comerciante_id = $1 AND estado = 'confirmado'
      AND COALESCE(periodo_aplicado, to_char(${LOCAL('fecha_cobro_cliente')}, 'YYYY-MM')) = $2`, [merchantId, periodo]);
  let cuentan = pagos;
  if (pagos.some((pago) => pago.periodo_aplicado === null)) {
    const cambios = await cambiosDeTipo(db, merchantId);
    if (cambios.some((cambio) => cambio.tipo_anterior === 'eventual')) {
      cuentan = pagos.filter((pago) => pago.periodo_aplicado !== null || tipoEnDia(cambios, pago.dia) !== 'eventual');
    }
  }
  return dinero(cuentan.reduce((total, pago) => total + Number(pago.monto), 0));
}

// Tipo que tenía el comerciante un día según sus cambios (0023): el del último cambio hasta ese día o, antes del
// primero, el anterior a ese primer cambio. Solo se usa con cambios.
export function tipoEnDia(cambios, dia) {
  const previos = cambios.filter((cambio) => cambio.desde <= dia);
  return previos.length ? previos[previos.length - 1].tipo_nuevo : cambios[0].tipo_anterior;
}

// ---------------------------------------------------------------------------
// Parámetros del sistema y deuda acumulada
// ---------------------------------------------------------------------------

const PERIODO_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_MESES_DEUDA = 60;

export async function getParametros(db) {
  return rows(db, `SELECT clave, valor, descripcion, ${TS('actualizado_en')} AS actualizado_en FROM parametros_sistema ORDER BY clave`);
}

export async function getInicioCobro(db) {
  const fila = await first(db, `SELECT valor FROM parametros_sistema WHERE clave = 'inicio_cobro'`);
  return fila?.valor || currentPeriod();
}

export async function setInicioCobro(db, valor, { usuarioId = null } = {}) {
  const periodo = String(valor || '').trim();
  if (!PERIODO_RE.test(periodo)) throw new ValidationError('El inicio de cobro debe tener formato AAAA-MM');
  if (periodo > currentPeriod()) throw new ValidationError('El inicio de cobro no puede ser un mes futuro');
  return first(db, `
    INSERT INTO parametros_sistema (clave, valor, actualizado_por) VALUES ('inicio_cobro', $1, $2)
    ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado_por = EXCLUDED.actualizado_por, actualizado_en = now()
    RETURNING clave, valor, ${TS('actualizado_en')} AS actualizado_en`, [periodo, usuarioId ? Number(usuarioId) : null]);
}

// El comerciante no tiene tarifa aplicable (zona sin tipo de vía y rubro sin tarifa, o un mes sin tarifa). La marca
// sinTarifa deja que el cobro sin señal y el portal lo distingan de otros errores de datos.
// La zona no tiene precio por día ese día: lo pone el super_admin en Zonas y tarifas. No se inventa un monto.
function sinTarifaVigente(zona = null) {
  const donde = zona ? `La zona ${zona}` : 'La zona';
  return Object.assign(new ValidationError(`${donde} no tiene precio por día: el super administrador debe ponerlo en Zonas y tarifas`), { sinTarifa: true });
}

// Tipo con que se liquida un mes (migración 0023, decisión del usuario del 11/11/2026): el cambio de tipo rige
// desde su día. El mes en curso usa el tipo actual (la pantalla de cobro lo necesita así). Un mes pasado usa el
// que tenía; si en ese mes fue ferial o permanente aunque sea unos días, se liquida con ese tipo (sus días
// marcados se deben) y no como eventual, que no acumula. cambios: los de comerciantes_tipo_cambios en orden.
export function tipoEnPeriodo(tipoActual, cambios, periodo, actual = currentPeriod()) {
  const tipo = String(tipoActual || '').trim().toLowerCase();
  if (periodo >= actual) return tipo;
  const primerDia = `${periodo}-01`;
  const finDelMes = `${siguientePeriodo(periodo)}-01`;
  const posteriores = cambios.filter((cambio) => cambio.desde > primerDia);
  if (!posteriores.length) return tipo;
  const tipos = [posteriores[0].tipo_anterior, ...posteriores.filter((cambio) => cambio.desde < finDelMes).map((cambio) => cambio.tipo_nuevo)];
  const acumulan = tipos.filter((item) => item !== 'eventual');
  return acumulan.length ? acumulan[acumulan.length - 1] : 'eventual';
}

async function cambiosDeTipo(db, comercianteId) {
  return rows(db, `
    SELECT tipo_anterior, tipo_nuevo, ${DAY('desde')} AS desde FROM comerciantes_tipo_cambios
    WHERE comerciante_id = $1 ORDER BY desde, id`, [Number(comercianteId)]);
}

function siguientePeriodo(periodo) {
  const [anio, mes] = periodo.split('-').map(Number);
  return mes === 12 ? `${anio + 1}-01` : `${anio}-${String(mes + 1).padStart(2, '0')}`;
}

// Meses impagos del comerciante: desde su mes de alta (nunca antes de inicio_cobro) hasta el actual.
// Cada mes se liquida con calcularLiquidacion, así la regla del cobro vive en un solo lugar.
// El eventual no acumula: paga el día en que se le encuentra.
export async function calcularDeudaAcumulada(db, comercianteId, { hasta = currentPeriod() } = {}) {
  const merchant = await findComerciante(db, comercianteId);
  if (!merchant) throw new NotFoundError('Comerciante no encontrado');
  const inicioCobro = await getInicioCobro(db);
  const alta = (await first(db, `SELECT to_char(${LOCAL('creado_en')}, 'YYYY-MM') AS mes FROM comerciantes WHERE id = $1`, [merchant.id])).mes;
  const tipo = String(merchant.tipo_comerciante || '').toLowerCase();
  // Los meses en que fue ferial o permanente se deben aunque hoy sea eventual (0023).
  const cambios = await cambiosDeTipo(db, merchant.id);

  let desde = alta > inicioCobro ? alta : inicioCobro;
  if (desde > hasta) desde = hasta;
  const periodos = [];
  if (tipo !== 'eventual' || cambios.length) {
    let periodo = desde;
    // Si el rango es más largo que MAX_MESES_DEUDA, se toman los últimos meses.
    const meses = [];
    while (periodo <= hasta) { meses.push(periodo); periodo = siguientePeriodo(periodo); }
    for (const mes of meses.slice(-MAX_MESES_DEUDA)) {
      // El eventual no acumula: un mes en que lo fue (o el mes en curso, si lo es hoy) no entra en la deuda.
      if (tipoEnPeriodo(tipo, cambios, mes) === 'eventual') continue;
      try {
        const liquidacion = await calcularLiquidacion(db, merchant.id, mes);
        if (liquidacion.no_devengo && !liquidacion.monto_pagado) continue;
        periodos.push({
          periodo: mes,
          monto_total: Number(liquidacion.monto_total || 0),
          monto_pagado: Number(liquidacion.monto_pagado || 0),
          saldo: Number(liquidacion.saldo || 0),
          vencida: mes < currentPeriod() && Number(liquidacion.saldo || 0) > 0,
          no_devengo: Boolean(liquidacion.no_devengo),
          dias_asistidos: liquidacion.dias_asistidos ?? null,
          monto_baja: Number(liquidacion.monto_baja || 0),
          primer_dia_impago: Number(liquidacion.saldo || 0) > 0
            ? primerDiaImpago(liquidacion.dias_cobrados || [], Number(liquidacion.monto_pagado || 0) + Number(liquidacion.monto_baja || 0)) : null
        });
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        periodos.push({ periodo: mes, monto_total: 0, monto_pagado: 0, saldo: 0, vencida: false, sin_tarifa: true });
      }
    }
  }
  const actual = currentPeriod();
  const suma = (lista) => Number(lista.reduce((total, item) => total + item.saldo, 0).toFixed(2));
  const impagos = periodos.filter((item) => item.saldo > 0);
  return {
    comerciante_id: Number(merchant.id),
    inicio_cobro: inicioCobro,
    desde,
    hasta,
    periodos,
    meses_impagos: impagos.map((item) => item.periodo),
    // El mes más antiguo con saldo: es el que se cobra primero.
    periodo_mas_antiguo: impagos[0]?.periodo ?? null,
    // El día cobrado sin pagar más antiguo: desde él se cuentan los 30 días del aviso de deuda (RN-53).
    dia_impago_mas_antiguo: impagos.map((item) => item.primer_dia_impago).filter(Boolean).sort()[0] ?? null,
    deuda_vencida: suma(periodos.filter((item) => item.periodo < actual)),
    deuda_mes: suma(periodos.filter((item) => item.periodo === actual)),
    deuda_total: suma(periodos)
  };
}

// Por cada puesto, sus días cobrados × el precio por día de la zona donde vendió esos días. Dos puestos en
// zonas de distinto precio pagan cada uno el suyo aunque sean del mismo comerciante.
async function liquidarPorAsistencia(db, { merchant, periodo, tarifa, puesto, asistencias }) {
  const metros = Number(puesto?.metros_cuadrados || 1);
  const puestosCobrados = [];
  const diasCobrados = [];
  let tarifaUltimoDia = null;
  for (const item of asistencias) {
    // El precio vigente cada día: si en el mes entra un precio nuevo, los días de antes van con el anterior y
    // los de después con el nuevo (dos filas). Un día sin precio en su zona no se cobra con el de otra zona.
    const candidatas = await tarifasDelMes(db, { ...merchant, zona_id: item.zona_id }, periodo);
    const porTarifa = new Map();
    for (const dia of item.fechas) {
      const tarifaDia = tarifaDelDia(candidatas, dia);
      if (!tarifaDia) throw sinTarifaVigente(item.zona);
      const tramo = porTarifa.get(tarifaDia.id) || { tarifa: tarifaDia, dias: 0, primerDia: dia };
      tramo.dias += 1;
      porTarifa.set(tarifaDia.id, tramo);
      tarifaUltimoDia = tarifaDia;
      diasCobrados.push({ fecha: dia, puesto_id: item.puesto_id, monto: dailyTariffAmount(tarifaDia) });
    }
    for (const tramo of porTarifa.values()) {
      const montoDia = dailyTariffAmount(tramo.tarifa);
      puestosCobrados.push({ puesto_id: item.puesto_id, codigo_puesto: item.codigo_puesto, dias: tramo.dias, monto_dia: montoDia, tarifa_id: tramo.tarifa.id });
    }
  }
  const dias = puestosCobrados.reduce((total, item) => total + item.dias, 0);
  const montos = new Set(puestosCobrados.map((item) => item.monto_dia));
  // Con un solo monto por día se informa; con montos distintos por puesto, el detalle va en puestos_cobrados.
  const montoDia = montos.size === 1 ? [...montos][0] : null;
  const montoTotal = Number(puestosCobrados.reduce((total, item) => total + item.monto_dia * item.dias, 0).toFixed(2));
  const montoPagado = await paidInPeriod(db, merchant.id, periodo);
  // Lo dado de baja con resolución (RN-54, 0035) resta del saldo como lo pagado, pero no es dinero recaudado.
  const montoBaja = await bajaEnPeriodo(db, merchant.id, periodo);
  const saldo = Number(Math.max(montoTotal - montoPagado - montoBaja, 0).toFixed(2));
  return {
    comerciante: merchant,
    // La del último día cobrado: la que rige ahora si el mes trajo una tarifa nueva.
    tarifa: tarifaUltimoDia || tarifa,
    periodo,
    metros_cuadrados: metros,
    dias_asistidos: dias,
    puestos_cobrados: puestosCobrados,
    monto_dia: montoDia,
    monto_total: montoTotal,
    monto_pagado: montoPagado,
    monto_baja: montoBaja,
    // Cada día cobrado con su precio, en orden: de aquí sale el día impago más antiguo (avisos de deuda, RN-53).
    dias_cobrados: diasCobrados.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.puesto_id - b.puesto_id),
    saldo,
    estado: saldo === 0 ? 'pagado' : 'pendiente',
    vencida: saldo > 0 && periodo < currentPeriod(),
    no_devengo: false
  };
}

// El primer día cobrado que lo pagado (o dado de baja) no alcanza a cubrir: los pagos cubren primero los días
// más antiguos, igual que cubren primero el mes más antiguo (RN-51). null si todo está cubierto.
export function primerDiaImpago(diasCobrados, cubierto) {
  let resto = dinero(cubierto);
  for (const dia of diasCobrados) {
    if (resto >= dia.monto) { resto = dinero(resto - dia.monto); continue; }
    return dia.fecha;
  }
  return null;
}

// Todos pagan solo por día cobrado (decisión del usuario, 13/11/2026), con el precio de la zona de cada día:
//   - eventual: el día en que el cobrador lo encuentra (dia, AAAA-MM-DD en Lima; por omisión hoy), un día por
//     cada puesto; en otro periodo no devenga;
//   - ferial y permanente: los días marcados en el mes (asistencia o el propio cobro), por puesto.
// Sin días cobrados no hay deuda: una feria que sale los miércoles paga solo los miércoles.
export async function calcularLiquidacion(db, comercianteId, periodo, { dia = null } = {}) {
  periodo = periodo || (dia ? dia.slice(0, 7) : currentPeriod());
  const actual = await findComerciante(db, comercianteId);
  if (!actual) throw new NotFoundError('Comerciante no encontrado');
  // Un mes pasado se liquida con el rubro y la zona que tenía el día 1 de ese mes (0025).
  const { merchant, cambiosTipo, metrosCambiaron } = await comercianteDelMes(db, actual, periodo);
  // Los metros del día 1 solo se buscan si algún puesto del comerciante cambió de metraje después de esa fecha.
  const diaDelMes = metrosCambiaron ? `${periodo}-01` : null;

  // Un mes pasado se liquida con el tipo que tenía ese mes (0023); el mes en curso, con el actual.
  const merchantType = periodo < currentPeriod()
    ? tipoEnPeriodo(merchant.tipo_comerciante, cambiosTipo, periodo)
    : String(merchant.tipo_comerciante || '').trim().toLowerCase();
  // Un pendiente de regularización (titular sin DNI) paga igual que cualquier otro: decisión del usuario,
  // 2026-10-27. Antes no devengaba si le faltaba el metraje.
  const puesto = await findMerchantPost(db, merchant.id, diaDelMes);

  const noDevengo = (motivo, extra = {}) => ({
    comerciante: merchant,
    tarifa: null,
    periodo,
    metros_cuadrados: 0,
    monto_total: 0,
    monto_pagado: 0,
    saldo: 0,
    estado: 'pagado',
    vencida: false,
    no_devengo: true,
    motivo,
    ...extra
  });

  if (merchantType === 'eventual') {
    const day = dia || todayInLima();
    if (day.slice(0, 7) !== periodo) return noDevengo('eventual');
    // A un eventual dado de baja no se le cobra el día (0027).
    if (actual.estado === 'inactivo') return noDevengo('dado_de_baja');
    // El eventual paga el día en que se le encuentra, con el precio de su zona ese día.
    const tarifa = await findApplicableTariff(db, merchant, periodo, { dia: day });
    if (!tarifa) throw sinTarifaVigente((await first(db, 'SELECT nombre FROM zonas WHERE id = $1', [merchant.zona_id]))?.nombre);
    // Un día por cada puesto que tenga; sin puesto, un día.
    const puestosEventual = Math.max((await puestosDelMes(db, merchant.id, periodo)).length, 1);
    const montoDia = Number((dailyTariffAmount(tarifa) * puestosEventual).toFixed(2));
    const paidToday = await first(db, `
      SELECT COALESCE(SUM(monto), 0) AS pagado FROM transacciones
      WHERE comerciante_id = $1 AND estado = 'confirmado'
        AND to_char(${LOCAL('fecha_cobro_cliente')}, 'YYYY-MM-DD') = $2`, [merchant.id, day]);
    const pagadoDia = Number(paidToday.pagado);
    const saldoDia = Number(Math.max(montoDia - pagadoDia, 0).toFixed(2));
    return {
      comerciante: merchant,
      tarifa,
      periodo,
      dia: day,
      cobro_diario: true,
      cantidad_puestos: puestosEventual,
      metros_cuadrados: Number(puesto?.metros_cuadrados || 1),
      monto_total: montoDia,
      monto_pagado: pagadoDia,
      saldo: saldoDia,
      estado: saldoDia === 0 ? 'pagado' : 'pendiente',
      vencida: false,
      no_devengo: false
    };
  }
  // Ferial y permanente: los días cobrados del mes, en cualquiera de sus puestos (también el que conserva como
  // ausente). Varias marcas del mismo puesto y día cuentan una vez. Cada día busca el precio de su zona.
  const asistencias = await asistenciasPorPuesto(db, merchant.id, periodo, diaDelMes);
  if (!asistencias.length) {
    return noDevengo('sin_dias_cobrados', {
      tarifa: await findApplicableTariff(db, merchant, periodo, { dia: periodo === currentPeriod() ? todayInLima() : null }),
      dias_asistidos: 0,
      monto_pagado: await paidInPeriod(db, merchant.id, periodo)
    });
  }
  return liquidarPorAsistencia(db, { merchant, periodo, tarifa: null, puesto, asistencias });
}

// ---------------------------------------------------------------------------
// Cobros / transacciones
// ---------------------------------------------------------------------------

// Listado para las pantallas (cobros recientes, sugerencia express): los más recientes primero. Los totales y
// los reportes van por /reportes; sin tope, la respuesta crecería con cada cobro del año.
export const MAX_COBROS_LISTADO = 500;

/** cobradorId: solo los cobros de ese cobrador (el cobrador ve los suyos; decisión del usuario, 2026-10-22). */
export async function getCobros(db, { cobradorId = null, limit = MAX_COBROS_LISTADO } = {}) {
  const tope = Math.min(Math.max(Number(limit) || MAX_COBROS_LISTADO, 1), MAX_COBROS_LISTADO);
  const params = [tope];
  let filtro = '';
  if (cobradorId) { params.push(Number(cobradorId)); filtro = `WHERE co.cobrador_id = $${params.length}`; }
  return rows(db, `
    SELECT co.id, co.comerciante_id, c.nombre AS comerciante, co.tarifa_id, co.cobrador_id,
           co.monto, co.concepto, co.metodo_pago, co.codigo_operacion, co.observaciones,
           CASE WHEN ob.estado = 'pendiente' THEN 'observado' ELSE co.estado END AS estado, ob.motivo AS observacion,
           ${PAYMENT_DAY} AS fecha_cobro, cp.numero_correlativo AS comprobante,
           co.motivo_anulacion, ${TS('co.anulado_en')} AS fecha_anulacion, an.nombre AS anulado_por,
           EXTRACT(EPOCH FROM (co.fecha_cobro_cliente - co.inicio_atencion))::int AS segundos_atencion
    FROM transacciones co
    JOIN comerciantes c ON c.id = co.comerciante_id
    LEFT JOIN comprobantes cp ON cp.id = co.comprobante_id
    LEFT JOIN cobros_observados ob ON ob.transaccion_id = co.id
    LEFT JOIN usuarios an ON an.id = co.anulado_por
    ${filtro}
    ORDER BY co.id DESC
    LIMIT $1`, params);
}

// Tiempo de atención por cobro (indicador de −50 % frente a la línea base del DAP). Solo cobros con
// inicio_atencion; días en hora de Lima. Mediana y percentil 90 en segundos, por día y por cobrador.
export async function getTiemposCobro(db, { desde, hasta } = {}) {
  const hoy = todayInLima();
  const inicio = /^\d{4}-\d{2}-\d{2}$/.test(String(desde || '')) ? desde : `${hoy.slice(0, 7)}-01`;
  const fin = /^\d{4}-\d{2}-\d{2}$/.test(String(hasta || '')) ? hasta : hoy;
  if (inicio > fin) throw new ValidationError('La fecha inicial no puede ser posterior a la final');
  const filas = await rows(db, `
    WITH medidos AS (
      SELECT co.cobrador_id, u.nombre AS cobrador, to_char(${LOCAL('co.fecha_cobro_cliente')}, 'YYYY-MM-DD') AS dia,
             EXTRACT(EPOCH FROM (co.fecha_cobro_cliente - co.inicio_atencion)) AS segundos
      FROM transacciones co JOIN usuarios u ON u.id = co.cobrador_id
      WHERE co.inicio_atencion IS NOT NULL AND co.estado = 'confirmado'
        AND ${LOCAL('co.fecha_cobro_cliente')}::date BETWEEN $1::date AND $2::date
    )
    SELECT dia, cobrador_id, cobrador, COUNT(*)::int AS cobros,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY segundos))::int AS mediana_segundos,
           round(percentile_cont(0.9) WITHIN GROUP (ORDER BY segundos))::int AS p90_segundos,
           round(SUM(segundos))::int AS total_segundos
    FROM medidos GROUP BY dia, cobrador_id, cobrador ORDER BY dia, cobrador`, [inicio, fin]);
  const general = await first(db, `
    SELECT COUNT(*)::int AS cobros,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY s))::int AS mediana_segundos,
           round(percentile_cont(0.9) WITHIN GROUP (ORDER BY s))::int AS p90_segundos
    FROM (SELECT EXTRACT(EPOCH FROM (fecha_cobro_cliente - inicio_atencion)) AS s FROM transacciones
          WHERE inicio_atencion IS NOT NULL AND estado = 'confirmado'
            AND ${LOCAL('fecha_cobro_cliente')}::date BETWEEN $1::date AND $2::date) m`, [inicio, fin]);
  return {
    desde: inicio,
    hasta: fin,
    // Línea base del DAP: unos 240 minutos por jornada de ~120 comerciantes (2 min por comerciante).
    linea_base: { minutos_jornada: 240, comerciantes: 120, segundos_por_cobro: 120 },
    general: { ...general, cobros: Number(general?.cobros || 0) },
    detalle: filas.map((fila) => ({ ...fila, cobrador_id: Number(fila.cobrador_id) }))
  };
}

// ---------------------------------------------------------------------------
// Asistencia ferial
// ---------------------------------------------------------------------------

// Puestos de quienes cobran por día cobrado (el ferial, también el ausente que conserva su puesto, y el
// permanente con tarifa por día cobrado) y su marca del día, con la observación del cobrador.
export async function getAsistencias(db, { fecha } = {}) {
  const dia = /^\d{4}-\d{2}-\d{2}$/.test(String(fecha || '')) ? fecha : todayInLima();
  const data = await rows(db, `
    SELECT p.id AS puesto_id, p.codigo_puesto, p.estado AS estado_puesto, c.id AS comerciante_id, c.nombre AS comerciante,
           c.codigo AS comerciante_codigo, c.tipo_comerciante, c.rubro_id, c.zona_id, z.nombre AS zona,
           a.marca, a.asistio, a.motivo, a.observacion, ${TS('a.registrado_en')} AS registrado_en, u.nombre AS registrado_por,
           (p.zona_por_regularizar IS NOT NULL) AS zona_por_confirmar
    FROM puestos p
    JOIN comerciantes c ON c.id = p.comerciante_id
    LEFT JOIN zonas z ON z.id = p.zona_id
    LEFT JOIN asistencias_feriales a ON a.puesto_id = p.id AND a.fecha = $1::date AND a.sesion = '' AND a.comerciante_id = c.id
    LEFT JOIN usuarios u ON u.id = a.registrado_por
    WHERE c.tipo_comerciante IN ('ferial', 'permanente') AND c.estado <> 'inactivo' AND p.estado <> 'inactivo'
    ORDER BY z.nombre NULLS LAST, p.codigo_puesto NULLS LAST, p.id`, [dia]);
  // La tarifa depende del rubro y la zona: se consulta una vez por combinación.
  const porTarifa = new Map();
  const puestos = [];
  for (const { rubro_id: rubroId, zona_id: zonaId, ...fila } of data) {
    const clave = `${fila.tipo_comerciante}|${rubroId}|${zonaId}`;
    if (!porTarifa.has(clave)) {
      porTarifa.set(clave, await cobraPorAsistencia(db, { tipo_comerciante: fila.tipo_comerciante, rubro_id: rubroId, zona_id: zonaId }, dia.slice(0, 7)));
    }
    if (porTarifa.get(clave)) puestos.push({ ...fila, puesto_id: Number(fila.puesto_id), comerciante_id: Number(fila.comerciante_id) });
  }
  return { fecha: dia, puestos };
}

// Reporte del cobrador sobre el día. no_salio es una falta (no genera deuda); no_vendio y se_nego_a_pagar
// son asistencias: el comerciante estuvo y el día se debe aunque ponga una excusa. otro va con cualquier marca.
const MOTIVOS_ASISTENCIA = { no_salio: false, no_vendio: true, se_nego_a_pagar: true, otro: null };

function parseMarcaAsistencia(marca) {
  const motivo = marca?.motivo === undefined || marca?.motivo === null || marca?.motivo === '' ? null : String(marca.motivo).trim();
  if (motivo !== null && !Object.hasOwn(MOTIVOS_ASISTENCIA, motivo)) throw new ValidationError('El motivo de la observación no es válido');
  const implicada = motivo === null ? null : MOTIVOS_ASISTENCIA[motivo];
  let asistio = marca?.asistio;
  if (asistio === undefined && implicada !== null) asistio = implicada;
  if (typeof asistio !== 'boolean') throw new ValidationError('Indique si asistió (true) o faltó (false)');
  if (implicada !== null && implicada !== asistio) {
    throw new ValidationError(`El motivo ${motivo} corresponde a ${implicada ? 'una asistencia' : 'una falta'}`);
  }
  const observacion = marca?.observacion === undefined || marca?.observacion === null ? null : String(marca.observacion).trim();
  if (observacion && observacion.length > 300) throw new ValidationError('La observación no puede pasar de 300 caracteres');
  return { asistio, motivo, observacion: observacion || null };
}

// Marca asistencia (asistio: true) o falta de uno o varios puestos que cobran por día cobrado, con un
// motivo y una observación opcionales. Repetir la misma marca no duplica nada (upsert por puesto y fecha),
// así una marca hecha sin señal se puede reenviar sin riesgo. No se aceptan:
// - fechas futuras ni puestos de quien no cobra por día;
// - para el cobrador, días de más de DIAS_COBRO_SIN_SENAL atrás: la misma ventana que el cobro sin señal
//   (decisión del 22/10/2026). Antes podía marcar un día de hace un año y crear deuda sin revisión. Las
//   fechas más antiguas las registra el super_admin, y quedan en la auditoría;
// - comerciantes dados de baja ni puestos inactivos (decisión del usuario, 11/11/2026): una marca que llega
//   tarde desde un celular sin señal les generaba deuda.
// `parcial`: un lote (lo guardado sin señal) responde marca por marca, { guardadas, rechazadas }. Antes una
// sola marca inválida rechazaba todo el lote y el celular lo reintentaba sin fin.
// La zona del día que eligió el cobrador, o null si no eligió (la marca toma la de su puesto).
async function zonaDelDia(db, valor) {
  if (valor === undefined || valor === null || valor === '') return null;
  const zonaId = Number(valor);
  if (!Number.isInteger(zonaId) || zonaId <= 0 || !(await first(db, 'SELECT id FROM zonas WHERE id = $1', [zonaId]))) {
    throw new ValidationError('La zona del día no existe');
  }
  return zonaId;
}

export async function marcarAsistencias(_db, marcas, { usuarioId = null, audit = null, rol = 'super_admin', parcial = false } = {}) {
  const lista = Array.isArray(marcas) ? marcas : [marcas];
  if (!lista.length || lista.length > 500) throw new ValidationError('Envíe entre 1 y 500 marcas de asistencia');
  const hoy = todayInLima();
  const desde = rol === 'super_admin' ? null : todayInLima(new Date(Date.now() - DIAS_COBRO_SIN_SENAL * DIA_MS));
  return withTransaction(async (client) => {
    const guardadas = [];
    const rechazadas = [];
    for (const marca of lista) {
      const puestoId = Number(marca?.puesto_id ?? marca?.puestoId);
      const fecha = String(marca?.fecha || hoy);
      try {
        if (!puestoId) throw new ValidationError('Indique el puesto de la asistencia');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(fecha))) throw new ValidationError('La fecha de asistencia debe usar formato AAAA-MM-DD');
        if (fecha > hoy) throw new ValidationError('No se puede marcar asistencia de un día que todavía no llega');
        if (desde && fecha < desde) {
          throw new ValidationError(`La asistencia del ${fecha} tiene más de ${DIAS_COBRO_SIN_SENAL} días: la registra el administrador`);
        }
        const { asistio, motivo, observacion } = parseMarcaAsistencia(marca);
        // Zona del día (decisión del usuario, 12/11/2026): si ese día vende en otra zona, el cobrador la elige y el
        // día se cobra con la tarifa de esa zona. Sin ella, la del puesto (trigger de la 0019).
        const zonaDia = await zonaDelDia(client, marca?.zona_id ?? marca?.zonaId);

        const puesto = await first(client, `
          SELECT p.id, p.estado AS estado_puesto, p.zona_id AS zona_puesto, p.zona_por_regularizar, p.codigo_puesto, c.id AS comerciante_id, c.nombre, c.estado, c.tipo_comerciante, c.rubro_id, c.zona_id
          FROM puestos p JOIN comerciantes c ON c.id = p.comerciante_id WHERE p.id = $1`, [puestoId]);
        if (!puesto) throw new NotFoundError(`El puesto ${puestoId} no existe o no tiene titular`);
        if (puesto.estado === 'inactivo') throw new ValidationError(`${puesto.nombre} está dado de baja: no se registra su asistencia`);
        if (puesto.estado_puesto === 'inactivo') throw new ValidationError(`El puesto ${puestoId} está dado de baja: no se registra asistencia`);
        if (!(await cobraPorAsistencia(client, puesto, fecha.slice(0, 7)))) {
          throw new ValidationError(`El puesto ${puestoId} es de un comerciante eventual: se le cobra el día en que se le encuentra, sin marcar asistencia`);
        }

        // RN-05 (decisión del usuario, 15/11/2026): un puesto sin zona confirmada no tiene precio propio. Para marcarlo
        // como presente hay que decir en qué zona vende ese día; una falta no necesita precio.
        if (asistio && puesto.zona_por_regularizar !== null && !zonaDia) {
          throw new ValidationError(`El puesto ${puesto.codigo_puesto || puestoId} no tiene zona confirmada: elija la zona donde vende ese día`);
        }

        // Corregir una marca no cambia de quién es: el titular queda el de la primera marca de ese día.
        const fila = await first(client, `
          INSERT INTO asistencias_feriales (puesto_id, fecha, sesion, marca, fuente, registrado_por, motivo, observacion, comerciante_id, zona_id)
          VALUES ($1, $2, '', $3, 'app', $4, $5, $6, $7, $8)
          ON CONFLICT (puesto_id, fecha, sesion) DO UPDATE
            SET marca = EXCLUDED.marca, fuente = EXCLUDED.fuente, registrado_por = EXCLUDED.registrado_por, registrado_en = now(),
                motivo = EXCLUDED.motivo, observacion = EXCLUDED.observacion,
                zona_id = COALESCE($8::int, asistencias_feriales.zona_id)
          RETURNING id, puesto_id, comerciante_id, ${DAY('fecha')} AS fecha, marca, asistio, motivo, observacion, zona_id`,
        [puestoId, fecha, asistio ? 'P' : 'F', usuarioId ? Number(usuarioId) : null, motivo, observacion, Number(puesto.comerciante_id), zonaDia]);
        guardadas.push({
          ...fila, id: Number(fila.id), puesto_id: Number(fila.puesto_id), comerciante_id: Number(fila.comerciante_id), zona_id: Number(fila.zona_id),
          en_otra_zona: Number(fila.zona_id) !== Number(puesto.zona_puesto)
        });
      } catch (error) {
        // Solo los errores del dato se reportan por marca; uno de la base corta la transacción.
        if (!parcial || !(error instanceof ValidationError || error instanceof NotFoundError)) throw error;
        rechazadas.push({ puesto_id: puestoId || null, fecha, error: error.message });
      }
    }
    // RN-64: la marca hecha en una zona que el cobrador no tiene asignada queda señalada (no se impide).
    const fuera = new Set(await senalarFueraDeAsignacion(client, guardadas.map((marca) => marca.id)));
    for (const marca of guardadas) marca.fuera_de_asignacion = fuera.has(marca.id);
    if (audit && guardadas.length) {
      await appendAudit(client, {
        ...audit,
        usuarioId: audit.usuarioId ?? usuarioId,
        entidad: 'asistencias_feriales',
        detalle: `${guardadas.length} marca(s) de asistencia: ${guardadas.filter((g) => g.asistio).length} asistió, ${guardadas.filter((g) => !g.asistio).length} faltó, ${guardadas.filter((g) => g.motivo || g.observacion).length} con observación${guardadas.some((g) => g.en_otra_zona) ? `, ${guardadas.filter((g) => g.en_otra_zona).length} en otra zona` : ''}${fuera.size ? `, ${fuera.size} fuera de las zonas asignadas al cobrador` : ''}${rechazadas.length ? `; ${rechazadas.length} rechazada(s)` : ''}`,
        recursoId: guardadas[0]?.id ?? null,
        payloadNuevo: guardadas
      });
    }
    return parcial ? { guardadas, rechazadas } : guardadas;
  });
}

// Observaciones de cobro, entre dos fechas (por omisión, del día 1 del mes a hoy):
//  - origen 'asistencia': las marcas de asistencia con motivo u observación;
//  - origen 'cobro': la nota que el cobrador escribe al cobrar (transacciones.observaciones). Antes no salía
//    en ninguna pantalla del administrador aunque se guardaba (fallo reportado el 10/11/2026).
// cobradorId limita a las que registró ese cobrador.
export async function getObservacionesCobro(db, { desde, hasta, comercianteId, cobradorId } = {}) {
  const hoy = todayInLima();
  const fin = hasta ? String(hasta) : hoy;
  const inicio = desde ? String(desde) : `${fin.slice(0, 7)}-01`;
  for (const fecha of [inicio, fin]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(fecha))) throw new ValidationError('Las fechas deben usar formato AAAA-MM-DD');
  }
  if (inicio > fin) throw new ValidationError('La fecha inicial no puede ser posterior a la final');
  const params = [inicio, fin];
  let filtros = '';
  if (Number(comercianteId)) { params.push(Number(comercianteId)); filtros += ` AND c.id = $${params.length}`; }
  if (Number(cobradorId)) { params.push(Number(cobradorId)); filtros += ` AND a.registrado_por = $${params.length}`; }
  const filtrosCobro = filtros.replace('a.registrado_por', 'co.cobrador_id');
  const notas = await rows(db, `
    SELECT co.id, to_char(${LOCAL('co.fecha_cobro_cliente')}, 'YYYY-MM-DD') AS fecha, NULL::boolean AS asistio, NULL AS motivo,
           co.observaciones AS observacion, NULL::int AS puesto_id, NULL AS codigo_puesto,
           c.id AS comerciante_id, c.nombre AS comerciante, c.codigo AS comerciante_codigo, z.nombre AS zona,
           u.nombre AS registrado_por, ${TS('co.fecha_cobro_cliente')} AS registrado_en,
           co.monto, co.estado AS estado_cobro, cp.numero_correlativo AS comprobante
    FROM transacciones co
    JOIN comerciantes c ON c.id = co.comerciante_id
    LEFT JOIN zonas z ON z.id = c.zona_id
    LEFT JOIN usuarios u ON u.id = co.cobrador_id
    LEFT JOIN comprobantes cp ON cp.id = co.comprobante_id
    WHERE NULLIF(BTRIM(co.observaciones), '') IS NOT NULL
      AND (${LOCAL('co.fecha_cobro_cliente')})::date BETWEEN $1::date AND $2::date${filtrosCobro}
    ORDER BY co.fecha_cobro_cliente DESC, co.id DESC LIMIT 500`, params);
  const data = await rows(db, `
    SELECT a.id, ${DAY('a.fecha')} AS fecha, a.asistio, a.motivo,
           -- Zona del día (12/11/2026): un día cobrado en otra zona que la de su puesto sale aquí, para que el
           -- administrador lo vea (sin asfaltar se cobra S/ 1 menos).
           COALESCE(a.observacion, CASE WHEN a.en_otra_zona THEN 'Cobrado en otra zona: ' || zd.nombre || ' (su puesto es de ' || zp.nombre || ')' END) AS observacion,
           a.en_otra_zona, zd.nombre AS zona_del_dia,
           p.id AS puesto_id, p.codigo_puesto, c.id AS comerciante_id, c.nombre AS comerciante, c.codigo AS comerciante_codigo,
           z.nombre AS zona, u.nombre AS registrado_por, ${TS('a.registrado_en')} AS registrado_en
    FROM (SELECT a.*, a.zona_id IS DISTINCT FROM zona_de_asistencia(a.puesto_id, a.fecha) AS en_otra_zona,
                 zona_de_asistencia(a.puesto_id, a.fecha) AS zona_puesto_id
          FROM asistencias_feriales a WHERE a.fecha BETWEEN $1::date AND $2::date) a
    JOIN puestos p ON p.id = a.puesto_id
    -- El comerciante de la observación es el de la marca, aunque el puesto ya tenga otro titular.
    JOIN comerciantes c ON c.id = a.comerciante_id
    LEFT JOIN zonas z ON z.id = p.zona_id
    LEFT JOIN zonas zd ON zd.id = a.zona_id
    LEFT JOIN zonas zp ON zp.id = a.zona_puesto_id
    LEFT JOIN usuarios u ON u.id = a.registrado_por
    WHERE (a.motivo IS NOT NULL OR a.observacion IS NOT NULL OR (a.en_otra_zona AND a.asistio))${filtros}
    ORDER BY a.fecha DESC, a.id DESC LIMIT 500`, params);
  return {
    desde: inicio,
    hasta: fin,
    observaciones: [
      ...data.map((fila) => ({ ...fila, origen: 'asistencia', id: Number(fila.id), puesto_id: Number(fila.puesto_id), comerciante_id: Number(fila.comerciante_id) })),
      ...notas.map((fila) => ({ ...fila, origen: 'cobro', id: Number(fila.id), puesto_id: null, comerciante_id: Number(fila.comerciante_id), monto: Number(fila.monto) }))
    ].sort((a, b) => `${b.fecha} ${b.registrado_en || ''}`.localeCompare(`${a.fecha} ${a.registrado_en || ''}`)).slice(0, 500)
  };
}

// Precio por día de una zona en la fecha de la marca (la tarifa vigente ese día, como en la liquidación).
const PRECIO_DE_ZONA_EL_DIA = (zona, fecha) => `(
  SELECT t.monto_fijo FROM tarifas t
  WHERE t.zona_id = ${zona} AND t.activo AND t.vigencia_inicio <= ${fecha} AND (t.vigencia_fin IS NULL OR t.vigencia_fin >= ${fecha})
  ORDER BY t.vigencia_inicio DESC, t.id DESC LIMIT 1)`;

// Cobros en otra zona, por cobrador (RN-63, plan de reglas del 15/11/2026). El cobrador puede elegir la zona
// del día, y en una zona sin asfaltar el día vale menos: este reporte deja ver cuánto usa cada cobrador esa
// opción y cuánto dinero mueve, para la revisión mensual del super_admin. No cambia ningún monto.
//  - Cuenta las marcas de la app con asistencia (sesion '', asistio), por quien las registró.
//  - "En otra zona" = la zona de la marca no es la del puesto ese día (zona_de_asistencia, 0019).
//  - diferencia = precio de la zona del puesto − precio de la zona del día, sumado: positivo es dinero que se
//    dejó de cobrar frente a la zona del puesto. Si alguna de las dos zonas no tenía precio ese día, la marca
//    cuenta en sin_precio y no entra en la diferencia (no se inventa un monto).
export async function getCobrosEnOtraZona(db, { desde, hasta } = {}) {
  const hoy = todayInLima();
  const fin = hasta ? String(hasta) : hoy;
  const inicio = desde ? String(desde) : `${fin.slice(0, 7)}-01`;
  for (const fecha of [inicio, fin]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(fecha))) throw new ValidationError('Las fechas deben usar formato AAAA-MM-DD');
  }
  if (inicio > fin) throw new ValidationError('La fecha inicial no puede ser posterior a la final');
  const MARCAS = `
    SELECT m.*, m.zona_dia IS DISTINCT FROM m.zona_puesto AS otra,
           ${PRECIO_DE_ZONA_EL_DIA('m.zona_dia', 'm.fecha')} AS precio_dia,
           ${PRECIO_DE_ZONA_EL_DIA('m.zona_puesto', 'm.fecha')} AS precio_puesto
    FROM (
      SELECT a.registrado_por, a.fecha, a.zona_id AS zona_dia, zona_de_asistencia(a.puesto_id, a.fecha) AS zona_puesto
      FROM asistencias_feriales a
      WHERE a.sesion = '' AND a.asistio AND a.fecha BETWEEN $1::date AND $2::date
    ) m`;
  const cobradores = await rows(db, `
    SELECT m.registrado_por AS cobrador_id, COALESCE(u.nombre, 'Sin dato') AS cobrador,
           COUNT(*)::int AS dias_marcados,
           COUNT(*) FILTER (WHERE m.otra)::int AS dias_otra_zona,
           COUNT(*) FILTER (WHERE m.otra AND m.precio_dia < m.precio_puesto)::int AS a_zona_mas_barata,
           COUNT(*) FILTER (WHERE m.otra AND m.precio_dia > m.precio_puesto)::int AS a_zona_mas_cara,
           COUNT(*) FILTER (WHERE m.otra AND m.precio_dia = m.precio_puesto)::int AS mismo_precio,
           COUNT(*) FILTER (WHERE m.otra AND (m.precio_dia IS NULL OR m.precio_puesto IS NULL))::int AS sin_precio,
           COALESCE(SUM(m.precio_puesto - m.precio_dia) FILTER (WHERE m.otra), 0) AS diferencia
    FROM (${MARCAS}) m
    LEFT JOIN usuarios u ON u.id = m.registrado_por
    GROUP BY m.registrado_por, u.nombre
    HAVING COUNT(*) FILTER (WHERE m.otra) > 0
    ORDER BY COALESCE(SUM(m.precio_puesto - m.precio_dia) FILTER (WHERE m.otra), 0) DESC, COUNT(*) FILTER (WHERE m.otra) DESC, u.nombre NULLS LAST`, [inicio, fin]);
  const detalle = await rows(db, `
    SELECT m.registrado_por AS cobrador_id, zp.nombre AS zona_puesto, zd.nombre AS zona_dia, COUNT(*)::int AS dias,
           MIN(m.precio_puesto) AS precio_puesto, MIN(m.precio_dia) AS precio_dia,
           COALESCE(SUM(m.precio_puesto - m.precio_dia), 0) AS diferencia
    FROM (${MARCAS}) m
    LEFT JOIN zonas zp ON zp.id = m.zona_puesto
    LEFT JOIN zonas zd ON zd.id = m.zona_dia
    WHERE m.otra
    GROUP BY m.registrado_por, zp.nombre, zd.nombre
    ORDER BY COUNT(*) DESC, zp.nombre, zd.nombre`, [inicio, fin]);
  const monto = (valor) => (valor === null ? null : Number(valor));
  const id = (valor) => (valor === null ? null : Number(valor));
  return {
    desde: inicio,
    hasta: fin,
    cobradores: cobradores.map((fila) => ({
      ...fila,
      cobrador_id: id(fila.cobrador_id),
      diferencia: Number(fila.diferencia),
      porcentaje: Number(((fila.dias_otra_zona * 100) / fila.dias_marcados).toFixed(1)),
      detalle: detalle.filter((item) => id(item.cobrador_id) === id(fila.cobrador_id))
        .map(({ cobrador_id: _omitido, ...item }) => ({ ...item, precio_puesto: monto(item.precio_puesto), precio_dia: monto(item.precio_dia), diferencia: Number(item.diferencia) }))
    }))
  };
}

// ---------------------------------------------------------------------------
// Cierre de caja diario
// ---------------------------------------------------------------------------

const METODOS_CAJA = ['efectivo', 'yape', 'plin', 'pos'];
const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
// Tope de la justificación (decisión del usuario, 15/11/2026; RN-42): cualquier faltante se justifica; un
// sobrante, desde este monto. La base repite la regla (cierres_caja_diferencia_justificada, 0034).
const SOBRANTE_SIN_JUSTIFICAR = 5;
const pideJustificacion = (diferencia) => diferencia < 0 || diferencia >= SOBRANTE_SIN_JUSTIFICAR;

const CIERRE_SELECT = `
  SELECT cc.id, cc.cobrador_id, u.nombre AS cobrador, ${DAY('cc.fecha')} AS fecha, cc.cobros,
         cc.esperado_efectivo, cc.esperado_yape, cc.esperado_plin, cc.esperado_pos,
         cc.declarado_efectivo, cc.declarado_yape, cc.declarado_plin, cc.declarado_pos,
         cc.diferencia, cc.observaciones, cc.justificacion, cc.tickets, ${TS('cc.cerrado_en')} AS cerrado_en,
         (SELECT COALESCE(json_agg(json_build_object('id', e.id, 'tipo', e.tipo, 'monto', e.monto, 'recibido_por', ur.nombre,
                   'recibido_en', ${TS('e.recibido_en')}, 'observaciones', e.observaciones) ORDER BY e.id), '[]'::json)
          FROM entregas_caja e JOIN usuarios ur ON ur.id = e.recibido_por WHERE e.cierre_id = cc.id) AS entregas,
         (SELECT json_build_object('declarado_efectivo', r.declarado_efectivo, 'declarado_yape', r.declarado_yape,
                   'declarado_plin', r.declarado_plin, 'declarado_pos', r.declarado_pos, 'motivo', r.motivo,
                   'rectificado_por', ux.nombre, 'rectificado_en', ${TS('r.rectificado_en')})
          FROM cierres_caja_rectificaciones r JOIN usuarios ux ON ux.id = r.rectificado_por
          WHERE r.cierre_id = cc.id ORDER BY r.id DESC LIMIT 1) AS rectificacion
  FROM cierres_caja cc JOIN usuarios u ON u.id = cc.cobrador_id`;

function normalizarCierre(fila) {
  if (!fila) return null;
  const out = { ...fila, id: Number(fila.id), cobrador_id: Number(fila.cobrador_id), cobros: Number(fila.cobros) };
  for (const clave of Object.keys(out)) if (/^(esperado|declarado)_|^diferencia$/.test(clave)) out[clave] = Number(out[clave]);
  out.entregas = (fila.entregas || []).map((entrega) => ({ ...entrega, id: Number(entrega.id), monto: Number(entrega.monto) }));
  if (fila.rectificacion) {
    out.rectificacion = { ...fila.rectificacion };
    for (const metodo of METODOS_CAJA) out.rectificacion[`declarado_${metodo}`] = Number(fila.rectificacion[`declarado_${metodo}`]);
  } else out.rectificacion = null;
  // Lo que vale hoy: lo declarado al cerrar o, si hubo rectificación, lo de la última (0034).
  const fuente = out.rectificacion || out;
  out.vigente = Object.fromEntries(METODOS_CAJA.map((metodo) => [`declarado_${metodo}`, fuente[`declarado_${metodo}`]]));
  out.vigente.diferencia = dinero(METODOS_CAJA.reduce((suma, metodo) => suma + fuente[`declarado_${metodo}`] - out[`esperado_${metodo}`], 0));
  out.entregado = out.entregas.some((entrega) => entrega.tipo === 'cierre');
  return out;
}

// Lo que el cobrador debería tener el día indicado: sus cobros confirmados (día de Lima) por método.
// Si ya cerró, también los cobros que entraron después del cierre (p. ej. sincronizados tarde).
export async function resumenCaja(db, cobradorId, fecha) {
  const dia = FECHA_RE.test(String(fecha || '')) ? fecha : todayInLima();
  const porMetodo = await rows(db, `
    SELECT metodo_pago, COUNT(*)::int AS cobros, COALESCE(SUM(monto), 0) AS monto
    FROM transacciones
    WHERE cobrador_id = $1 AND estado = 'confirmado' AND ${LOCAL('fecha_cobro_cliente')}::date = $2::date
    GROUP BY metodo_pago`, [Number(cobradorId), dia]);
  const esperado = Object.fromEntries(METODOS_CAJA.map((metodo) => [metodo, 0]));
  let cobros = 0;
  for (const fila of porMetodo) { esperado[fila.metodo_pago] = dinero(fila.monto); cobros += fila.cobros; }

  const cierre = normalizarCierre(await first(db, `${CIERRE_SELECT} WHERE cc.cobrador_id = $1 AND cc.fecha = $2::date`, [Number(cobradorId), dia]));
  let posteriores = null;
  if (cierre) {
    const fila = await first(db, `
      SELECT COUNT(*)::int AS cobros, COALESCE(SUM(monto), 0) AS monto FROM transacciones
      WHERE cobrador_id = $1 AND estado = 'confirmado' AND ${LOCAL('fecha_cobro_cliente')}::date = $2::date
        AND fecha_registro_servidor > (SELECT cerrado_en FROM cierres_caja WHERE id = $3)`, [Number(cobradorId), dia, cierre.id]);
    posteriores = { cobros: fila.cobros, monto: dinero(fila.monto) };
  }
  return {
    cobrador_id: Number(cobradorId),
    fecha: dia,
    cobros,
    esperado,
    esperado_total: dinero(Object.values(esperado).reduce((a, b) => a + b, 0)),
    cierre,
    posteriores_al_cierre: posteriores,
    tickets: await resumenTickets(db, cobradorId, dia)
  };
}

// El cobrador declara lo que tiene por método. Lo esperado se calcula aquí, en la misma transacción.
export async function cerrarCaja(_db, cobradorId, payload = {}, { audit = null } = {}) {
  const dia = payload.fecha ? String(payload.fecha) : todayInLima();
  if (!FECHA_RE.test(dia)) throw new ValidationError('La fecha del cierre debe usar formato AAAA-MM-DD');
  if (dia > todayInLima()) throw new ValidationError('No se puede cerrar la caja de un día que todavía no llega');
  const declarado = {};
  for (const metodo of METODOS_CAJA) {
    const valor = Number(payload.declarado?.[metodo] ?? payload[`declarado_${metodo}`] ?? 0);
    if (!Number.isFinite(valor) || valor < 0) throw new ValidationError(`El monto declarado en ${metodo} no es válido`);
    declarado[metodo] = dinero(valor);
  }
  const observaciones = cleanText(payload.observaciones, 500) || null;
  const justificacion = cleanText(payload.justificacion, 500) || null;

  return withTransaction(async (client) => {
    // Un cobrador no cierra dos veces el mismo día; el bloqueo evita dos cierres simultáneos.
    await client.query('SELECT id FROM usuarios WHERE id = $1 FOR UPDATE', [Number(cobradorId)]);
    if (await first(client, 'SELECT id FROM cierres_caja WHERE cobrador_id = $1 AND fecha = $2::date', [Number(cobradorId), dia])) {
      throw new ConflictError('La caja de ese día ya fue cerrada');
    }
    const resumen = await resumenCaja(client, cobradorId, dia);
    const diferencia = dinero(METODOS_CAJA.reduce((suma, metodo) => suma + declarado[metodo], 0) - resumen.esperado_total);
    if (pideJustificacion(diferencia) && (justificacion || '').length < 5) {
      throw new ValidationError(`${diferencia < 0 ? `Faltan S/ ${Math.abs(diferencia).toFixed(2)}` : `Sobran S/ ${diferencia.toFixed(2)}`}: escriba la justificación de la diferencia (al menos 5 caracteres)`);
    }
    const creado = await first(client, `
      INSERT INTO cierres_caja (cobrador_id, fecha, cobros, esperado_efectivo, esperado_yape, esperado_plin, esperado_pos,
                                declarado_efectivo, declarado_yape, declarado_plin, declarado_pos, observaciones, tickets, justificacion)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14) RETURNING id`,
    [Number(cobradorId), dia, resumen.cobros, resumen.esperado.efectivo, resumen.esperado.yape, resumen.esperado.plin, resumen.esperado.pos,
      declarado.efectivo, declarado.yape, declarado.plin, declarado.pos, observaciones,
      resumen.tickets.series.length ? JSON.stringify(resumen.tickets) : null, justificacion]);
    const cierre = normalizarCierre(await first(client, `${CIERRE_SELECT} WHERE cc.id = $1`, [creado.id]));
    if (audit) {
      await appendAudit(client, {
        ...audit,
        usuarioId: audit.usuarioId ?? cobradorId,
        entidad: 'cierres_caja',
        detalle: `Cierre de caja ${dia}: esperado S/ ${resumen.esperado_total.toFixed(2)}, diferencia S/ ${cierre.diferencia.toFixed(2)}${resumen.tickets.series.length
          ? `; tickets usados ${resumen.tickets.series.map((item) => `${item.serie} ${item.usados}`).join(', ')}, alertas ${resumen.tickets.alertas}` : ''}`,
        recursoId: cierre.id,
        payloadNuevo: cierre
      });
    }
    return cierre;
  });
}

// Entrega del dinero (RN-41 y RN-44, decisión del usuario del 15/11/2026): el super_admin registra que recibió
// el efectivo de un cierre. Yape, Plin y POS no se entregan: llegan a la cuenta; su conciliación queda para
// después. tipo 'cierre' = el efectivo declarado (una sola vez); 'complementaria' = cobros de ese día que
// entraron después del cierre. Quien recibe no puede ser quien cerró esa caja: nadie se entrega a sí mismo.
export async function registrarEntregaCaja(_db, cierreId, payload = {}, { usuarioId = null, audit = null } = {}) {
  const tipo = payload.tipo === undefined || payload.tipo === null || payload.tipo === '' ? 'cierre' : String(payload.tipo);
  if (!['cierre', 'complementaria'].includes(tipo)) throw new ValidationError('El tipo de entrega no es válido');
  const monto = Number(payload.monto);
  if (payload.monto === undefined || payload.monto === null || payload.monto === '' || !Number.isFinite(monto) || monto < 0) {
    throw new ValidationError('Indique el monto recibido en efectivo');
  }
  const observaciones = cleanText(payload.observaciones, 500) || null;

  return withTransaction(async (client) => {
    const fila = await first(client, 'SELECT id, cobrador_id FROM cierres_caja WHERE id = $1 FOR UPDATE', [Number(cierreId)]);
    if (!fila) throw new NotFoundError('Cierre de caja no encontrado');
    if (Number(fila.cobrador_id) === Number(usuarioId)) throw new ConflictError('No puede registrar la entrega de su propia caja: debe recibirla otro super administrador');
    const cierre = normalizarCierre(await first(client, `${CIERRE_SELECT} WHERE cc.id = $1`, [fila.id]));
    if (tipo === 'cierre') {
      if (cierre.entregas.some((entrega) => entrega.tipo === 'cierre')) throw new ConflictError('La entrega de ese cierre ya fue registrada');
      if (dinero(monto) !== cierre.vigente.declarado_efectivo && !observaciones) {
        throw new ValidationError(`El cobrador declaró S/ ${cierre.vigente.declarado_efectivo.toFixed(2)} en efectivo: si recibe otro monto, explique por qué en observaciones`);
      }
    } else {
      const { posteriores_al_cierre: posteriores } = await resumenCaja(client, cierre.cobrador_id, cierre.fecha);
      if (!posteriores?.cobros) throw new ConflictError('No hay cobros posteriores al cierre: no corresponde una entrega complementaria');
      if (monto <= 0) throw new ValidationError('El monto de la entrega complementaria debe ser mayor que cero');
    }
    await client.query('INSERT INTO entregas_caja (cierre_id, tipo, monto, recibido_por, observaciones) VALUES ($1, $2, $3, $4, $5)',
      [cierre.id, tipo, dinero(monto), Number(usuarioId), observaciones]);
    const actualizado = normalizarCierre(await first(client, `${CIERRE_SELECT} WHERE cc.id = $1`, [cierre.id]));
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? usuarioId, entidad: 'entregas_caja', recursoId: cierre.id,
        detalle: `Entrega ${tipo === 'cierre' ? 'del cierre' : 'complementaria'} de caja ${cierre.fecha} de ${cierre.cobrador}: recibido S/ ${dinero(monto).toFixed(2)} en efectivo`,
        payloadPrevio: cierre, payloadNuevo: actualizado
      });
    }
    return actualizado;
  });
}

// Rectificación de un cierre (RN-43, decisión del usuario del 15/11/2026): el cierre no se edita. El super_admin
// registra los montos declarados corregidos y el motivo; vale la última rectificación y el original se conserva.
export async function rectificarCierreCaja(_db, cierreId, payload = {}, { usuarioId = null, audit = null } = {}) {
  const motivo = cleanText(payload.motivo, 500) || '';
  if (motivo.length < 5) throw new ValidationError('Indique el motivo de la rectificación (al menos 5 caracteres)');
  const declarado = {};
  for (const metodo of METODOS_CAJA) {
    const valor = Number(payload.declarado?.[metodo] ?? payload[`declarado_${metodo}`] ?? NaN);
    if (!Number.isFinite(valor) || valor < 0) throw new ValidationError(`Indique el monto corregido en ${metodo}`);
    declarado[metodo] = dinero(valor);
  }
  return withTransaction(async (client) => {
    const fila = await first(client, 'SELECT id FROM cierres_caja WHERE id = $1 FOR UPDATE', [Number(cierreId)]);
    if (!fila) throw new NotFoundError('Cierre de caja no encontrado');
    const previo = normalizarCierre(await first(client, `${CIERRE_SELECT} WHERE cc.id = $1`, [fila.id]));
    if (METODOS_CAJA.every((metodo) => declarado[metodo] === previo.vigente[`declarado_${metodo}`])) {
      throw new ConflictError('Los montos son los mismos que ya tiene el cierre: no hay nada que rectificar');
    }
    await client.query(`
      INSERT INTO cierres_caja_rectificaciones (cierre_id, declarado_efectivo, declarado_yape, declarado_plin, declarado_pos, motivo, rectificado_por)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`, [fila.id, declarado.efectivo, declarado.yape, declarado.plin, declarado.pos, motivo, Number(usuarioId)]);
    const actualizado = normalizarCierre(await first(client, `${CIERRE_SELECT} WHERE cc.id = $1`, [fila.id]));
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? usuarioId, entidad: 'cierres_caja', recursoId: fila.id,
        detalle: `Rectificación del cierre de caja ${previo.fecha} de ${previo.cobrador}: diferencia de S/ ${previo.vigente.diferencia.toFixed(2)} a S/ ${actualizado.vigente.diferencia.toFixed(2)}. Motivo: ${motivo}`,
        payloadPrevio: previo, payloadNuevo: actualizado
      });
    }
    return actualizado;
  });
}

export async function getCierresCaja(db, { desde, hasta } = {}) {
  const hoy = todayInLima();
  const inicio = FECHA_RE.test(String(desde || '')) ? desde : `${hoy.slice(0, 7)}-01`;
  const fin = FECHA_RE.test(String(hasta || '')) ? hasta : hoy;
  return (await rows(db, `${CIERRE_SELECT} WHERE cc.fecha BETWEEN $1::date AND $2::date ORDER BY cc.fecha DESC, u.nombre`, [inicio, fin]))
    .map(normalizarCierre);
}

// Anula un cobro: deja de contar en la recaudación y en lo pagado del comerciante, pero no se borra.
// Solo el administrador (lo controla la ruta); el motivo y quién lo anuló quedan en la fila y en la auditoría.
// Si db ya es una conexión dentro de una transacción (revisión de observados) se reutiliza.
// Un cobro de otro día o de una caja ya cerrada no se anula aquí: queda pedido y lo aprueba el otro super_admin
// (RN-38, 0035); entonces devuelve { pendiente_aprobacion: true, solicitud }. aprobada: true salta esa puerta
// (la aprobación ya dada, o la revisión de un cobro observado, que es su propio control).
export async function anularCobro(db, id, { motivo, usuarioId, audit = null, aprobada = false }) {
  if (typeof db?.release !== 'function') {
    return withTransaction((client) => anularCobro(client, id, { motivo, usuarioId, audit, aprobada }));
  }
  const razon = String(motivo || '').trim();
  if (razon.length < 5) throw new ValidationError('Indique el motivo de la anulación (al menos 5 caracteres)');
  if (razon.length > MAX_MOTIVO_ANULACION) throw new ValidationError(`El motivo de la anulación no puede pasar de ${MAX_MOTIVO_ANULACION} caracteres`);

  const previous = await first(db, 'SELECT * FROM transacciones WHERE id = $1 FOR UPDATE', [Number(id)]);
  if (!previous) throw new NotFoundError('Cobro no encontrado');
  if (previous.estado === 'anulado') throw new ConflictError('El cobro ya estaba anulado');
  // Sin otro super_admin activo que la apruebe, la anula él solo y queda señalada para la revisión mensual
  // (decisión del 18/11/2026, migración 0038).
  let sinSegundo = null;
  if (!aprobada) {
    const porque = await porQuePideAprobacion(db, previous.id);
    if (porque) {
      if (await hayOtroSuperAdminActivo(db, usuarioId)) return solicitarAnulacion(db, previous, { razon, usuarioId, audit, porque });
      sinSegundo = await registrarAnulacionSinSegundo(db, previous, { razon, usuarioId, porque });
    }
  }

  const updated = await first(db, `
    UPDATE transacciones SET estado = 'anulado', anulado_en = now(), anulado_por = $2, motivo_anulacion = $3
    WHERE id = $1 RETURNING id, comerciante_id, monto, estado, motivo_anulacion, ${TS('anulado_en')} AS fecha_anulacion`,
  [Number(id), Number(usuarioId), razon]);
  const result = { ...updated, id: Number(updated.id), comerciante_id: Number(updated.comerciante_id), monto: Number(updated.monto) };
  // Los tickets entregados por ese cobro quedan anulados (no vuelven a estar disponibles).
  const ticketsAnulados = await rows(db, `
    UPDATE tickets SET estado = 'anulado', motivo = $2, baja_en = now(), registrado_por = $3
    WHERE transaccion_id = $1 AND estado = 'usado' RETURNING serie, numero`,
  [Number(id), `Cobro ${id} anulado: ${razon}`.slice(0, 300), Number(usuarioId)]);
  result.tickets_anulados = ticketsAnulados.map((item) => textoTicket(item.serie, item.numero));
  // La asistencia que puso este cobro (marcarDiaCobrado, fuente 'cobro') se va con él si no queda otro cobro
  // confirmado del comerciante ese día (decisión del usuario, 11/11/2026): si se anuló por ser del comerciante
  // equivocado, ese día ya no se le cobra. Si sí estuvo, el cobrador vuelve a marcarlo. Las marcas de la app
  // o del Excel no se tocan.
  const asistenciasQuitadas = await rows(db, `
    DELETE FROM asistencias_feriales a
    WHERE a.comerciante_id = $1 AND a.fecha = ${LOCAL('$2::timestamptz')}::date AND a.sesion = '' AND a.fuente = 'cobro'
      AND NOT EXISTS (
        SELECT 1 FROM transacciones t
        WHERE t.comerciante_id = $1 AND t.id <> $3 AND t.estado = 'confirmado'
          AND ${LOCAL('t.fecha_cobro_cliente')}::date = a.fecha)
    RETURNING ${DAY('a.fecha')} AS fecha`, [Number(previous.comerciante_id), previous.fecha_cobro_cliente, Number(id)]);
  result.asistencias_quitadas = asistenciasQuitadas.map((fila) => fila.fecha);
  // Un cobro sin señal observado y anulado desde la lista de cobros cierra su revisión con el mismo motivo
  // (revisión del 11/11/2026). Antes la revisión seguía pendiente para siempre: anularla respondía 409 y
  // aceptarla dejaba como pago válido un cobro anulado. Desde la revisión (resolveCobroObservado) ya no está
  // pendiente cuando se llega aquí.
  const observacion = await first(db, `
    UPDATE cobros_observados SET estado = 'anulado', resolucion = $2, revisado_por = $3, revisado_en = now()
    WHERE transaccion_id = $1 AND estado = 'pendiente' RETURNING id`, [Number(id), razon, Number(usuarioId)]);
  result.observacion_cerrada = observacion ? Number(observacion.id) : null;
  if (sinSegundo) Object.assign(result, { sin_segunda_aprobacion: true, porque: sinSegundo.porque, solicitud_id: sinSegundo.id });

  if (audit) {
    await appendAudit(db, {
      ...audit,
      usuarioId: audit.usuarioId ?? usuarioId,
      entidad: 'cobros',
      detalle: `Cobro ${id} por S/ ${result.monto.toFixed(2)} anulado${sinSegundo
        ? ` sin segunda aprobación (${sinSegundo.porque}; no hay otro super administrador activo; queda para la revisión mensual)` : ''}: ${razon}${result.asistencias_quitadas.length
        ? `. Se quitó la asistencia del ${result.asistencias_quitadas.join(', ')} que había puesto el cobro` : ''}${result.observacion_cerrada
        ? `. Se cerró su revisión pendiente (observado ${result.observacion_cerrada})` : ''}`,
      recursoId: result.id,
      payloadPrevio: previous,
      payloadNuevo: result
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Anulación con segunda aprobación (RN-38; migrations/0035_anulaciones_avisos_bajas_y_reclamos.sql)
// ---------------------------------------------------------------------------
// Decisión del usuario, 15/11/2026: un super_admin anula solo un cobro de hoy cuya caja sigue abierta. Si el
// cobro es de otro día, o el cobrador ya cerró la caja de ese día, la anulación queda pedida y la aprueba o la
// rechaza el otro super_admin (titular y suplente, RN-61). Devuelve el porqué, o null si puede anular solo.
async function porQuePideAprobacion(db, cobroId) {
  const fila = await first(db, `
    SELECT ${LOCAL('t.fecha_cobro_cliente')}::date <> $2::date AS otro_dia,
           EXISTS (SELECT 1 FROM cierres_caja cc WHERE cc.cobrador_id = t.cobrador_id
                   AND cc.fecha = ${LOCAL('t.fecha_cobro_cliente')}::date) AS caja_cerrada
    FROM transacciones t WHERE t.id = $1`, [Number(cobroId), todayInLima()]);
  if (fila.caja_cerrada) return 'la caja de ese día ya está cerrada';
  if (fila.otro_dia) return 'el cobro no es de hoy';
  return null;
}

// ¿Hay otro super_admin activo que pueda aprobar? Bloquea esas filas para que nadie se active o desactive a la
// mitad de la anulación (cambiarEstadoUsuario bloquea igual).
async function hayOtroSuperAdminActivo(db, usuarioId) {
  const otros = await rows(db, `
    SELECT u.id FROM usuarios u JOIN roles r ON r.id = u.rol_id
    WHERE r.codigo = 'super_admin' AND u.activo AND u.id <> $1 FOR SHARE OF u`, [Number(usuarioId)]);
  return otros.length > 0;
}

// Deja escrita la anulación que hizo un único super_admin activo: aprobada por él mismo y señalada. Si él mismo
// la había pedido cuando había otro (que luego se desactivó), esa solicitud pendiente es la que se cierra.
async function registrarAnulacionSinSegundo(db, cobro, { razon, usuarioId, porque }) {
  const resolucion = `Sin otro super administrador activo (${porque}): anulada por quien la pidió; queda para la revisión mensual`;
  const pendiente = await first(db, `SELECT id, solicitado_por FROM anulaciones_solicitadas WHERE transaccion_id = $1 AND estado = 'pendiente' FOR UPDATE`, [Number(cobro.id)]);
  if (pendiente && Number(pendiente.solicitado_por) !== Number(usuarioId)) {
    throw new ConflictError('Ese cobro ya tiene una anulación pedida por otro super administrador: apruébela o recházela en Deuda y reclamos');
  }
  const fila = pendiente
    ? await first(db, `
        UPDATE anulaciones_solicitadas SET estado = 'aprobada', sin_segundo_admin = true, resuelto_por = solicitado_por,
          resuelto_en = now(), resolucion = $2, motivo = $3 WHERE id = $1 RETURNING id`, [pendiente.id, resolucion, razon])
    : await first(db, `
        INSERT INTO anulaciones_solicitadas (transaccion_id, motivo, solicitado_por, estado, resuelto_por, resuelto_en, resolucion, sin_segundo_admin)
        VALUES ($1, $2, $3, 'aprobada', $3, now(), $4, true) RETURNING id`, [Number(cobro.id), razon, Number(usuarioId), resolucion]);
  return { id: Number(fila.id), porque };
}

const ANULACION_SELECT = `
  SELECT s.id, s.transaccion_id, s.motivo, s.estado, s.resolucion, s.solicitado_por AS solicitado_por_id,
         us.nombre AS solicitado_por, ${TS('s.solicitado_en')} AS solicitado_en,
         ur.nombre AS resuelto_por, ${TS('s.resuelto_en')} AS resuelto_en,
         s.sin_segundo_admin, uv.nombre AS revisada_por, ${TS('s.revisada_en')} AS revisada_en, s.revision,
         t.monto, t.metodo_pago, t.estado AS estado_cobro, to_char(${LOCAL('t.fecha_cobro_cliente')}, 'YYYY-MM-DD') AS fecha_cobro,
         cp.numero_correlativo AS comprobante, c.nombre AS comerciante, uc.nombre AS cobrador
  FROM anulaciones_solicitadas s
  JOIN transacciones t ON t.id = s.transaccion_id
  JOIN comerciantes c ON c.id = t.comerciante_id
  LEFT JOIN comprobantes cp ON cp.id = t.comprobante_id
  LEFT JOIN usuarios uc ON uc.id = t.cobrador_id
  JOIN usuarios us ON us.id = s.solicitado_por
  LEFT JOIN usuarios ur ON ur.id = s.resuelto_por
  LEFT JOIN usuarios uv ON uv.id = s.revisada_por`;

const normalizarAnulacion = (fila) => fila && {
  ...fila, id: Number(fila.id), transaccion_id: Number(fila.transaccion_id), solicitado_por_id: Number(fila.solicitado_por_id), monto: Number(fila.monto)
};

// Deja pedida la anulación (dentro de la transacción de anularCobro, con el cobro bloqueado).
async function solicitarAnulacion(db, cobro, { razon, usuarioId, audit, porque }) {
  if (await first(db, `SELECT id FROM anulaciones_solicitadas WHERE transaccion_id = $1 AND estado = 'pendiente'`, [Number(cobro.id)])) {
    throw new ConflictError('Ese cobro ya tiene una anulación pendiente de aprobación');
  }
  const creada = await first(db, 'INSERT INTO anulaciones_solicitadas (transaccion_id, motivo, solicitado_por) VALUES ($1, $2, $3) RETURNING id',
    [Number(cobro.id), razon, Number(usuarioId)]);
  const solicitud = normalizarAnulacion(await first(db, `${ANULACION_SELECT} WHERE s.id = $1`, [creada.id]));
  if (audit) {
    await appendAudit(db, {
      ...audit, accion: 'SOLICITAR_ANULACION', usuarioId: audit.usuarioId ?? usuarioId, entidad: 'cobros', recursoId: Number(cobro.id),
      detalle: `Anulación pedida del cobro ${cobro.id} por S/ ${Number(cobro.monto).toFixed(2)} (${porque}): ${razon}`,
      payloadNuevo: solicitud
    });
  }
  return { id: Number(cobro.id), estado: cobro.estado, pendiente_aprobacion: true, porque, solicitud };
}

// estado: pendiente, aprobada o rechazada; o 'sin_segunda_aprobacion': las que anuló un único super_admin activo
// (todas, primero las que faltan revisar), para la revisión mensual.
export async function getAnulacionesSolicitadas(db, { estado = 'pendiente' } = {}) {
  if (estado === 'sin_segunda_aprobacion') {
    return (await rows(db, `${ANULACION_SELECT} WHERE s.sin_segundo_admin ORDER BY (s.revisada_por IS NULL) DESC, s.id DESC LIMIT 200`)).map(normalizarAnulacion);
  }
  const filtro = ['pendiente', 'aprobada', 'rechazada'].includes(estado) ? estado : 'pendiente';
  return (await rows(db, `${ANULACION_SELECT} WHERE s.estado = $1 ORDER BY s.id DESC LIMIT 200`, [filtro])).map(normalizarAnulacion);
}

// Revisión mensual (RN-61) de una anulación hecha sin segunda aprobación: la marca revisada otro super_admin,
// nunca quien la anuló. Revisarla no deshace la anulación; si estuvo mal, se registra el cobro de nuevo.
export async function revisarAnulacionSinSegundo(_db, id, { revision, usuarioId, audit = null }) {
  const nota = cleanText(revision, 300) || null;
  return withTransaction(async (client) => {
    const previa = await first(client, 'SELECT * FROM anulaciones_solicitadas WHERE id = $1 FOR UPDATE', [Number(id)]);
    if (!previa || !previa.sin_segundo_admin) throw new NotFoundError('Anulación sin segunda aprobación no encontrada');
    if (previa.revisada_por) throw new ConflictError('Esa anulación ya fue revisada');
    if (Number(previa.solicitado_por) === Number(usuarioId)) {
      throw new ConflictError('No puede revisar una anulación que usted mismo hizo: debe revisarla otro super administrador');
    }
    await client.query('UPDATE anulaciones_solicitadas SET revisada_por = $2, revisada_en = now(), revision = $3 WHERE id = $1', [previa.id, Number(usuarioId), nota]);
    const solicitud = normalizarAnulacion(await first(client, `${ANULACION_SELECT} WHERE s.id = $1`, [previa.id]));
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? usuarioId, entidad: 'cobros', recursoId: Number(previa.transaccion_id),
        detalle: `Revisada la anulación sin segunda aprobación del cobro ${previa.transaccion_id} (la hizo ${solicitud.solicitado_por})${nota ? `: ${nota}` : ''}`,
        payloadPrevio: previa, payloadNuevo: solicitud
      });
    }
    return solicitud;
  });
}

// El otro super_admin aprueba (el cobro se anula con el motivo de quien la pidió) o rechaza (el cobro sigue válido).
export async function resolverAnulacion(_db, id, { decision, resolucion, usuarioId, audit = null }) {
  if (!['aprobar', 'rechazar'].includes(decision)) throw new ValidationError('La decisión debe ser "aprobar" o "rechazar"');
  const nota = cleanText(resolucion, 300) || '';
  if (decision === 'rechazar' && nota.length < 5) throw new ValidationError('Explique por qué rechaza la anulación (al menos 5 caracteres)');

  return withTransaction(async (client) => {
    const previa = await first(client, 'SELECT * FROM anulaciones_solicitadas WHERE id = $1 FOR UPDATE', [Number(id)]);
    if (!previa) throw new NotFoundError('Solicitud de anulación no encontrada');
    if (previa.estado !== 'pendiente') throw new ConflictError(`La solicitud ya fue resuelta (${previa.estado})`);
    if (Number(previa.solicitado_por) === Number(usuarioId)) {
      throw new ConflictError('No puede resolver una anulación que usted mismo pidió: debe hacerlo el otro super administrador');
    }
    const cobro = await first(client, 'SELECT id, estado FROM transacciones WHERE id = $1 FOR UPDATE', [Number(previa.transaccion_id)]);
    let anulado = null;
    // Si el cobro ya quedó anulado por otro camino (revisión de un observado), la solicitud solo se cierra.
    if (decision === 'aprobar' && cobro.estado !== 'anulado') {
      anulado = await anularCobro(client, cobro.id, { motivo: previa.motivo, usuarioId: Number(previa.solicitado_por), aprobada: true });
    }
    await client.query(`
      UPDATE anulaciones_solicitadas SET estado = $2, resolucion = $3, resuelto_por = $4, resuelto_en = now() WHERE id = $1`,
    [previa.id, decision === 'aprobar' ? 'aprobada' : 'rechazada', nota || null, Number(usuarioId)]);
    const solicitud = normalizarAnulacion(await first(client, `${ANULACION_SELECT} WHERE s.id = $1`, [previa.id]));
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? usuarioId, entidad: 'cobros', recursoId: Number(cobro.id),
        detalle: `Anulación del cobro ${cobro.id} por S/ ${solicitud.monto.toFixed(2)} ${decision === 'aprobar' ? 'aprobada' : 'rechazada'}; la pidió ${solicitud.solicitado_por}: ${previa.motivo}${nota ? `. Respuesta: ${nota}` : ''}`,
        payloadPrevio: previa, payloadNuevo: { solicitud, anulado }
      });
    }
    return { ...solicitud, anulado };
  });
}

// ---------------------------------------------------------------------------
// Avisos de deuda y baja de deuda con resolución (RN-53 y RN-54; migración 0035)
// ---------------------------------------------------------------------------

// Un comerciante entra en la lista de avisos cuando su día cobrado sin pagar más antiguo tiene 30 días o más
// (decisión del usuario, 15/11/2026). El sistema lista y registra el aviso; la suspensión la decide la municipalidad.
export const DIAS_PARA_AVISO_DE_DEUDA = 30;

const diasEntre = (desde, hasta) => Math.round((Date.parse(hasta) - Date.parse(desde)) / DIA_MS);

// Deuda de un comerciante para el aviso: null si no debe nada o su deuda no llega a los 30 días.
async function deudaParaAviso(db, comercianteId, hoy = todayInLima()) {
  const deuda = await calcularDeudaAcumulada(db, comercianteId);
  if (!deuda.dia_impago_mas_antiguo || deuda.deuda_total <= 0) return null;
  const atraso = diasEntre(deuda.dia_impago_mas_antiguo, hoy);
  if (atraso < DIAS_PARA_AVISO_DE_DEUDA) return null;
  return { deuda_total: deuda.deuda_total, dia_impago: deuda.dia_impago_mas_antiguo, dias_de_atraso: atraso, meses_impagos: deuda.meses_impagos };
}

const AVISO_SELECT = `
  SELECT a.id, a.comerciante_id, c.nombre AS comerciante, c.codigo AS comerciante_codigo, a.deuda, ${DAY('a.dia_impago')} AS dia_impago,
         u.nombre AS emitido_por, ${TS('a.emitido_en')} AS emitido_en, a.observaciones
  FROM avisos_deuda a JOIN comerciantes c ON c.id = a.comerciante_id JOIN usuarios u ON u.id = a.emitido_por`;

const normalizarAviso = (fila) => fila && { ...fila, id: Number(fila.id), comerciante_id: Number(fila.comerciante_id), deuda: Number(fila.deuda) };

// por_emitir: quienes hoy cumplen la regla y no tienen aviso por ese día impago. emitidos: los últimos avisos.
// Solo se liquidan los comerciantes con algún día marcado hace 30 días o más: el resto no puede entrar.
export async function getAvisosDeuda(db) {
  const hoy = todayInLima();
  const candidatos = await rows(db, `
    SELECT c.id, c.nombre, c.codigo,
           (SELECT p.codigo_puesto FROM puestos p WHERE p.comerciante_id = c.id AND p.estado NOT IN ('disponible', 'inactivo') ORDER BY p.id LIMIT 1) AS puesto
    FROM comerciantes c
    WHERE EXISTS (SELECT 1 FROM asistencias_feriales a WHERE a.comerciante_id = c.id AND a.asistio AND a.fecha <= $1::date - $2::int)
    ORDER BY c.nombre, c.id`, [hoy, DIAS_PARA_AVISO_DE_DEUDA]);
  const deudas = await enGrupos(db, candidatos, async (comerciante) => {
    try {
      return await deudaParaAviso(db, comerciante.id, hoy);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return null;
    }
  });
  const emitidos = (await rows(db, `${AVISO_SELECT} ORDER BY a.id DESC LIMIT 200`)).map(normalizarAviso);
  const yaAvisado = new Set((await rows(db, `SELECT comerciante_id, ${DAY('dia_impago')} AS dia FROM avisos_deuda`)).map((fila) => `${fila.comerciante_id}|${fila.dia}`));
  const porEmitir = candidatos
    .map((comerciante, i) => deudas[i] && { comerciante_id: Number(comerciante.id), comerciante: comerciante.nombre, comerciante_codigo: comerciante.codigo, puesto: comerciante.puesto, ...deudas[i] })
    .filter((fila) => fila && !yaAvisado.has(`${fila.comerciante_id}|${fila.dia_impago}`))
    .sort((a, b) => b.dias_de_atraso - a.dias_de_atraso);
  return { dias_para_aviso: DIAS_PARA_AVISO_DE_DEUDA, por_emitir: porEmitir, emitidos };
}

// Registra el aviso. La deuda se vuelve a calcular aquí: el cliente no decide a quién se avisa ni por cuánto.
export async function emitirAvisoDeuda(_db, payload = {}, { usuarioId = null, audit = null } = {}) {
  const comercianteId = Number(payload.comerciante_id);
  if (!comercianteId) throw new ValidationError('Indique el comerciante');
  const observaciones = cleanText(payload.observaciones, 500);
  return withTransaction(async (client) => {
    const comerciante = await first(client, 'SELECT id, nombre FROM comerciantes WHERE id = $1 FOR NO KEY UPDATE', [comercianteId]);
    if (!comerciante) throw new NotFoundError('Comerciante no encontrado');
    const deuda = await deudaParaAviso(client, comercianteId);
    if (!deuda) throw new ConflictError(`${comerciante.nombre} no tiene deuda de ${DIAS_PARA_AVISO_DE_DEUDA} días o más: no corresponde un aviso`);
    if (await first(client, 'SELECT id FROM avisos_deuda WHERE comerciante_id = $1 AND dia_impago = $2::date', [comercianteId, deuda.dia_impago])) {
      throw new ConflictError(`Ya se emitió el aviso de ${comerciante.nombre} por la deuda desde el ${deuda.dia_impago}`);
    }
    const creado = await first(client, `
      INSERT INTO avisos_deuda (comerciante_id, deuda, dia_impago, emitido_por, observaciones) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [comercianteId, deuda.deuda_total, deuda.dia_impago, Number(usuarioId), observaciones]);
    const aviso = normalizarAviso(await first(client, `${AVISO_SELECT} WHERE a.id = $1`, [creado.id]));
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? usuarioId, entidad: 'avisos_deuda', recursoId: aviso.id,
        detalle: `Aviso de deuda a ${comerciante.nombre}: S/ ${aviso.deuda.toFixed(2)}, impago desde el ${aviso.dia_impago} (${deuda.dias_de_atraso} días)`,
        payloadNuevo: aviso
      });
    }
    return { ...aviso, dias_de_atraso: deuda.dias_de_atraso };
  });
}

// Lo dado de baja en un mes: la liquidación lo resta del saldo, igual que lo pagado, pero no es recaudación.
async function bajaEnPeriodo(db, merchantId, periodo) {
  const fila = await first(db, 'SELECT COALESCE(SUM(monto), 0) AS baja FROM deuda_bajas WHERE comerciante_id = $1 AND periodo = $2', [merchantId, periodo]);
  return Number(fila.baja);
}

// Baja de deuda antigua (decisión del usuario, 15/11/2026): solo el super_admin, solo meses ya pasados y con el
// número de la resolución. Da de baja el saldo completo de cada mes vencido hasta `hasta_periodo`. No hay
// fraccionamiento. Los días cobrados no se borran: quedan en la liquidación junto a la baja.
export async function darDeBajaDeuda(_db, payload = {}, { usuarioId = null, audit = null } = {}) {
  const comercianteId = Number(payload.comerciante_id);
  if (!comercianteId) throw new ValidationError('Indique el comerciante');
  const resolucion = cleanText(payload.resolucion, 80) || '';
  if (resolucion.length < 3) throw new ValidationError('Indique el número de la resolución que autoriza la baja');
  const motivo = cleanText(payload.motivo, 500) || '';
  if (motivo.length < 5) throw new ValidationError('Indique el motivo de la baja (al menos 5 caracteres)');
  const actual = currentPeriod();
  const hasta = String(payload.hasta_periodo || '').trim();
  if (!PERIODO_RE.test(hasta)) throw new ValidationError('Indique hasta qué mes se da de baja (AAAA-MM)');
  if (hasta >= actual) throw new ValidationError('Solo se da de baja deuda de meses ya pasados, no la del mes en curso');

  return withTransaction(async (client) => {
    const comerciante = await first(client, 'SELECT id, nombre FROM comerciantes WHERE id = $1 FOR NO KEY UPDATE', [comercianteId]);
    if (!comerciante) throw new NotFoundError('Comerciante no encontrado');
    const deuda = await calcularDeudaAcumulada(client, comercianteId);
    const meses = deuda.periodos.filter((item) => item.periodo <= hasta && item.saldo > 0);
    if (!meses.length) throw new ConflictError(`${comerciante.nombre} no tiene deuda hasta ${hasta}`);
    for (const mes of meses) {
      await client.query('INSERT INTO deuda_bajas (comerciante_id, periodo, monto, resolucion, motivo, registrado_por) VALUES ($1, $2, $3, $4, $5, $6)',
        [comercianteId, mes.periodo, mes.saldo, resolucion, motivo, Number(usuarioId)]);
    }
    const resultado = {
      comerciante_id: comercianteId, comerciante: comerciante.nombre, resolucion, motivo,
      periodos: meses.map((mes) => ({ periodo: mes.periodo, monto: mes.saldo })),
      total: dinero(meses.reduce((suma, mes) => suma + mes.saldo, 0))
    };
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? usuarioId, entidad: 'deuda_bajas', recursoId: comercianteId,
        detalle: `Baja de deuda de ${comerciante.nombre} por S/ ${resultado.total.toFixed(2)} (${meses.map((mes) => mes.periodo).join(', ')}), resolución ${resolucion}: ${motivo}`,
        payloadPrevio: { deuda_total: deuda.deuda_total }, payloadNuevo: resultado
      });
    }
    return resultado;
  });
}

export async function getBajasDeuda(db) {
  return (await rows(db, `
    SELECT b.id, b.comerciante_id, c.nombre AS comerciante, c.codigo AS comerciante_codigo, b.periodo, b.monto, b.resolucion, b.motivo,
           u.nombre AS registrado_por, ${TS('b.registrado_en')} AS registrado_en
    FROM deuda_bajas b JOIN comerciantes c ON c.id = b.comerciante_id JOIN usuarios u ON u.id = b.registrado_por
    ORDER BY b.id DESC LIMIT 300`)).map((fila) => ({ ...fila, id: Number(fila.id), comerciante_id: Number(fila.comerciante_id), monto: Number(fila.monto) }));
}

// ---------------------------------------------------------------------------
// Reclamo de un día marcado (RN-27; migración 0035)
// ---------------------------------------------------------------------------

// El comerciante reclama hasta 7 días después del día marcado (decisión del usuario, 15/11/2026).
export const DIAS_PARA_RECLAMAR = 7;
const TIPOS_RECLAMO = { no_asistio: 'ese día no asistió', ya_pago: 'ya pagó ese día' };

const RECLAMO_SELECT = `
  SELECT r.id, r.comerciante_id, c.nombre AS comerciante, c.codigo AS comerciante_codigo, ${DAY('r.fecha')} AS fecha, r.tipo, r.detalle,
         r.estado, r.resolucion, ur.nombre AS registrado_por, ${TS('r.registrado_en')} AS registrado_en,
         ux.nombre AS resuelto_por, ${TS('r.resuelto_en')} AS resuelto_en
  FROM reclamos_dia r JOIN comerciantes c ON c.id = r.comerciante_id JOIN usuarios ur ON ur.id = r.registrado_por
  LEFT JOIN usuarios ux ON ux.id = r.resuelto_por`;

const normalizarReclamo = (fila) => fila && { ...fila, id: Number(fila.id), comerciante_id: Number(fila.comerciante_id) };

// Puestos del comerciante marcados como asistió ese día (la marca de la app manda sobre las del Excel, como en la liquidación).
async function marcasDelDia(db, comercianteId, fecha) {
  return rows(db, `
    SELECT DISTINCT a.puesto_id FROM asistencias_feriales a
    WHERE a.comerciante_id = $1 AND a.fecha = $2::date AND a.asistio
      AND (a.sesion = '' OR NOT EXISTS (
        SELECT 1 FROM asistencias_feriales app WHERE app.puesto_id = a.puesto_id AND app.fecha = a.fecha AND app.sesion = ''))`,
  [Number(comercianteId), fecha]);
}

export async function getReclamos(db, { estado = null } = {}) {
  const filtro = ['pendiente', 'procedente', 'no_procedente'].includes(estado) ? estado : null;
  return (await rows(db, `${RECLAMO_SELECT} ${filtro ? 'WHERE r.estado = $1' : ''} ORDER BY (r.estado = 'pendiente') DESC, r.id DESC LIMIT 300`, filtro ? [filtro] : []))
    .map(normalizarReclamo);
}

// Lo registra el super_admin en nombre del comerciante. Solo se reclama un día que el sistema le marcó.
export async function registrarReclamo(_db, payload = {}, { usuarioId = null, audit = null } = {}) {
  const comercianteId = Number(payload.comerciante_id);
  if (!comercianteId) throw new ValidationError('Indique el comerciante');
  const fecha = String(payload.fecha || '');
  if (!FECHA_RE.test(fecha) || Number.isNaN(Date.parse(fecha))) throw new ValidationError('La fecha reclamada debe usar formato AAAA-MM-DD');
  const tipo = String(payload.tipo || '');
  if (!Object.hasOwn(TIPOS_RECLAMO, tipo)) throw new ValidationError('El tipo de reclamo no es válido');
  const detalle = cleanText(payload.detalle, 500) || '';
  if (detalle.length < 5) throw new ValidationError('Escriba lo que reclama el comerciante (al menos 5 caracteres)');
  const hoy = todayInLima();
  if (fecha > hoy) throw new ValidationError('No se reclama un día que todavía no llega');
  if (diasEntre(fecha, hoy) > DIAS_PARA_RECLAMAR) {
    throw new ValidationError(`El plazo para reclamar el ${fecha} ya venció: son ${DIAS_PARA_RECLAMAR} días desde el día marcado`);
  }

  return withTransaction(async (client) => {
    const comerciante = await first(client, 'SELECT id, nombre FROM comerciantes WHERE id = $1 FOR NO KEY UPDATE', [comercianteId]);
    if (!comerciante) throw new NotFoundError('Comerciante no encontrado');
    if (!(await marcasDelDia(client, comercianteId, fecha)).length) {
      throw new ConflictError(`${comerciante.nombre} no tiene un día cobrado el ${fecha}: no hay nada que reclamar`);
    }
    if (await first(client, `SELECT id FROM reclamos_dia WHERE comerciante_id = $1 AND fecha = $2::date AND estado = 'pendiente'`, [comercianteId, fecha])) {
      throw new ConflictError(`Ya hay un reclamo pendiente de ${comerciante.nombre} por el ${fecha}`);
    }
    const creado = await first(client, `
      INSERT INTO reclamos_dia (comerciante_id, fecha, tipo, detalle, registrado_por) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [comercianteId, fecha, tipo, detalle, Number(usuarioId)]);
    const reclamo = normalizarReclamo(await first(client, `${RECLAMO_SELECT} WHERE r.id = $1`, [creado.id]));
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? usuarioId, entidad: 'reclamos_dia', recursoId: reclamo.id,
        detalle: `Reclamo de ${comerciante.nombre} por el ${fecha} (${TIPOS_RECLAMO[tipo]}): ${detalle}`,
        payloadNuevo: reclamo
      });
    }
    return reclamo;
  });
}

// Procedente y «no asistió»: el día deja de deberse. Se corrige la marca a falta («no salió») en cada puesto
// marcado, con la misma regla que marcarAsistencias (la marca de la app manda). Si ese día tiene un cobro
// confirmado, primero se anula el cobro (con sus propias reglas): un reclamo no devuelve dinero por su cuenta.
// Procedente y «ya pagó»: el sistema no inventa un pago; la resolución dice qué se hizo.
export async function resolverReclamo(_db, id, { decision, resolucion, usuarioId, audit = null }) {
  if (!['procedente', 'no_procedente'].includes(decision)) throw new ValidationError('La decisión debe ser "procedente" o "no_procedente"');
  const nota = cleanText(resolucion, 500) || '';
  if (nota.length < 5) throw new ValidationError('Explique la decisión (al menos 5 caracteres)');

  return withTransaction(async (client) => {
    const previo = await first(client, `SELECT r.*, ${DAY('r.fecha')} AS dia FROM reclamos_dia r WHERE r.id = $1 FOR UPDATE OF r`, [Number(id)]);
    if (!previo) throw new NotFoundError('Reclamo no encontrado');
    if (previo.estado !== 'pendiente') throw new ConflictError(`El reclamo ya fue resuelto (${previo.estado})`);
    let marcasCorregidas = 0;
    if (decision === 'procedente' && previo.tipo === 'no_asistio') {
      const cobro = await first(client, `
        SELECT t.id FROM transacciones t
        WHERE t.comerciante_id = $1 AND t.estado = 'confirmado' AND ${LOCAL('t.fecha_cobro_cliente')}::date = $2::date LIMIT 1`,
      [Number(previo.comerciante_id), previo.dia]);
      if (cobro) throw new ConflictError(`Ese día tiene un cobro confirmado (cobro ${cobro.id}): anule primero el cobro y luego resuelva el reclamo`);
      for (const marca of await marcasDelDia(client, previo.comerciante_id, previo.dia)) {
        await client.query(`
          INSERT INTO asistencias_feriales (puesto_id, fecha, sesion, marca, fuente, registrado_por, motivo, observacion, comerciante_id)
          VALUES ($1, $2::date, '', 'F', 'app', $3, 'no_salio', $4, $5)
          ON CONFLICT (puesto_id, fecha, sesion) DO UPDATE
            SET marca = 'F', fuente = 'app', registrado_por = EXCLUDED.registrado_por, registrado_en = now(),
                motivo = 'no_salio', observacion = EXCLUDED.observacion`,
        [Number(marca.puesto_id), previo.dia, Number(usuarioId), `Reclamo ${previo.id} procedente`, Number(previo.comerciante_id)]);
        marcasCorregidas += 1;
      }
    }
    await client.query('UPDATE reclamos_dia SET estado = $2, resolucion = $3, resuelto_por = $4, resuelto_en = now() WHERE id = $1',
      [previo.id, decision, nota, Number(usuarioId)]);
    const reclamo = normalizarReclamo(await first(client, `${RECLAMO_SELECT} WHERE r.id = $1`, [previo.id]));
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? usuarioId, entidad: 'reclamos_dia', recursoId: reclamo.id,
        detalle: `Reclamo ${reclamo.id} de ${reclamo.comerciante} por el ${reclamo.fecha} ${decision === 'procedente' ? 'procedente' : 'no procedente'}: ${nota}${marcasCorregidas
          ? `. El día dejó de deberse (${marcasCorregidas} marca(s) corregida(s) a «no salió»)` : ''}`,
        payloadPrevio: previo, payloadNuevo: reclamo
      });
    }
    return { ...reclamo, marcas_corregidas: marcasCorregidas };
  });
}

// ---------------------------------------------------------------------------
// Etapa 4 del plan de reglas (migrations/0036_norma_del_precio_zonas_del_cobrador_y_zona_unica.sql)
// ---------------------------------------------------------------------------

// Zonas asignadas a un cobrador (RN-64, decisión del usuario del 15/11/2026). Reemplaza la lista completa. Un
// cobrador sin zonas asignadas cobra en todas. Cobrar fuera de las asignadas no se impide: la marca queda
// señalada (asistencias_feriales.fuera_de_asignacion) y sale en getMarcasFueraDeAsignacion.
export async function asignarZonasCobrador(_db, usuarioId, zonaIds, { asignadoPor = null, audit = null } = {}) {
  if (!Array.isArray(zonaIds)) throw new ValidationError('Envíe la lista de zonas del cobrador');
  const zonas = [...new Set(zonaIds.map(Number))];
  if (zonas.some((id) => !Number.isInteger(id) || id <= 0)) throw new ValidationError('Una de las zonas no es válida');
  return withTransaction(async (client) => {
    const usuario = await first(client, 'SELECT u.id, u.nombre, r.codigo AS rol FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE u.id = $1 FOR UPDATE OF u', [Number(usuarioId)]);
    if (!usuario) throw new NotFoundError('Usuario no encontrado');
    if (usuario.rol !== 'cobrador') throw new ValidationError('Solo a un cobrador se le asignan zonas');
    const existentes = await rows(client, 'SELECT id, nombre FROM zonas WHERE id = ANY($1::int[]) ORDER BY nombre', [zonas]);
    if (existentes.length !== zonas.length) throw new ValidationError('Una de las zonas no existe');
    const previas = (await rows(client, 'SELECT zona_id FROM cobrador_zonas WHERE cobrador_id = $1 ORDER BY zona_id', [usuario.id])).map((fila) => Number(fila.zona_id));
    await client.query('DELETE FROM cobrador_zonas WHERE cobrador_id = $1 AND NOT (zona_id = ANY($2::int[]))', [usuario.id, zonas]);
    await client.query(`
      INSERT INTO cobrador_zonas (cobrador_id, zona_id, asignado_por)
      SELECT $1, zona, $3 FROM unnest($2::int[]) AS zona ON CONFLICT DO NOTHING`, [usuario.id, zonas, Number(asignadoPor)]);
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? asignadoPor, entidad: 'cobrador_zonas', recursoId: Number(usuario.id),
        detalle: `Zonas de ${usuario.nombre}: ${existentes.length ? existentes.map((zona) => zona.nombre).join(', ') : 'todas (sin asignación)'}`,
        payloadPrevio: { zonas: previas }, payloadNuevo: { zonas: [...zonas].sort((a, b) => a - b) }
      });
    }
    return getUsuario(client, usuario.id);
  });
}

// Deja en cada marca si su zona estaba fuera de las asignadas a quien la registró. Se guarda en la marca: la
// asignación cambia con el tiempo y lo ya marcado no debe cambiar con ella.
async function senalarFueraDeAsignacion(db, marcaIds) {
  if (!marcaIds.length) return [];
  return (await rows(db, `
    UPDATE asistencias_feriales a
    SET fuera_de_asignacion = (EXISTS (SELECT 1 FROM cobrador_zonas cz WHERE cz.cobrador_id = a.registrado_por)
      AND NOT EXISTS (SELECT 1 FROM cobrador_zonas cz WHERE cz.cobrador_id = a.registrado_por AND cz.zona_id = a.zona_id))
    WHERE a.id = ANY($1::bigint[]) RETURNING a.id, a.fuera_de_asignacion`, [marcaIds.map(Number)]))
    .filter((fila) => fila.fuera_de_asignacion).map((fila) => Number(fila.id));
}

// Reporte de RN-64, entre dos fechas (por omisión, del día 1 del mes a hoy): por cobrador, cuántas marcas hizo
// y cuántas en una zona que no tenía asignada, con el detalle.
export async function getMarcasFueraDeAsignacion(db, { desde, hasta } = {}) {
  const hoy = todayInLima();
  const inicio = FECHA_RE.test(String(desde || '')) ? desde : `${hoy.slice(0, 7)}-01`;
  const fin = FECHA_RE.test(String(hasta || '')) ? hasta : hoy;
  const cobradores = await rows(db, `
    SELECT u.id AS cobrador_id, u.nombre AS cobrador, COUNT(*)::int AS marcas,
           COUNT(*) FILTER (WHERE a.fuera_de_asignacion)::int AS fuera,
           (SELECT COALESCE(json_agg(z.nombre ORDER BY z.nombre), '[]'::json) FROM cobrador_zonas cz JOIN zonas z ON z.id = cz.zona_id
             WHERE cz.cobrador_id = u.id) AS zonas_asignadas
    FROM asistencias_feriales a JOIN usuarios u ON u.id = a.registrado_por
    WHERE a.sesion = '' AND a.fecha BETWEEN $1::date AND $2::date
    GROUP BY u.id, u.nombre HAVING COUNT(*) FILTER (WHERE a.fuera_de_asignacion) > 0
    ORDER BY fuera DESC, u.nombre`, [inicio, fin]);
  const detalle = await rows(db, `
    SELECT a.registrado_por AS cobrador_id, ${DAY('a.fecha')} AS fecha, c.nombre AS comerciante, p.codigo_puesto AS puesto, z.nombre AS zona, a.asistio
    FROM asistencias_feriales a JOIN comerciantes c ON c.id = a.comerciante_id JOIN puestos p ON p.id = a.puesto_id
    LEFT JOIN zonas z ON z.id = a.zona_id
    WHERE a.sesion = '' AND a.fuera_de_asignacion AND a.fecha BETWEEN $1::date AND $2::date
    ORDER BY a.fecha DESC, c.nombre LIMIT 500`, [inicio, fin]);
  return {
    desde: inicio, hasta: fin,
    cobradores: cobradores.map((fila) => ({
      ...fila, cobrador_id: Number(fila.cobrador_id),
      porcentaje: fila.marcas ? Number(((fila.fuera / fila.marcas) * 100).toFixed(1)) : 0,
      detalle: detalle.filter((item) => Number(item.cobrador_id) === Number(fila.cobrador_id)).map(({ cobrador_id: _id, ...item }) => item)
    }))
  };
}

// Talonario perdido o robado (RN-33): el super_admin anula de una vez todos los tickets disponibles del lote, con
// motivo. Los usados no se tocan (ya son cobros); los anulados no vuelven a estar disponibles.
export async function anularDisponiblesDelLote(_db, loteId, payload = {}, { usuarioId = null, audit = null } = {}) {
  const motivo = cleanText(payload.motivo, 300) || '';
  if (motivo.length < 5) throw new ValidationError('Indique el motivo (pérdida, robo…), con al menos 5 caracteres');
  return withTransaction(async (client) => {
    const lote = await first(client, 'SELECT id, serie, cobrador_id FROM ticket_lotes WHERE id = $1 FOR UPDATE', [Number(loteId)]);
    if (!lote) throw new NotFoundError('Lote no encontrado');
    const anulados = await rows(client, `
      UPDATE tickets SET estado = 'anulado', motivo = $2, baja_en = now(), registrado_por = $3
      WHERE lote_id = $1 AND estado = 'disponible' RETURNING numero`, [lote.id, motivo, Number(usuarioId)]);
    if (!anulados.length) throw new ConflictError('Ese lote no tiene tickets disponibles que anular');
    await cerrarLotesAgotados(client, [lote.id]);
    const numeros = anulados.map((fila) => Number(fila.numero)).sort((a, b) => a - b);
    const resultado = { lote_id: Number(lote.id), serie: lote.serie, anulados: numeros.length, desde: numeros[0], hasta: numeros[numeros.length - 1], motivo };
    if (audit) {
      await appendAudit(client, {
        ...audit, usuarioId: audit.usuarioId ?? usuarioId, entidad: 'tickets', recursoId: Number(lote.id),
        detalle: `Lote ${lote.id}: ${numeros.length} tickets disponibles anulados, del ${textoTicket(lote.serie, numeros[0])} al ${textoTicket(lote.serie, numeros[numeros.length - 1])}. Motivo: ${motivo}`,
        payloadNuevo: resultado
      });
    }
    return resultado;
  });
}

// Puestos del comerciante que el cobro puede marcar hoy (RN-22) y si ya tiene una marca de hoy: con marca, mandan
// las marcas; sin marca, el cobrador elige en la pantalla de cobro qué puestos abrieron.
// zona_por_confirmar: el puesto no tiene zona confirmada y pide la zona del día (RN-05).
const PUESTOS_PARA_COBRAR_SQL = `
  SELECT p.id, p.codigo_puesto AS codigo, p.zona_id, z.nombre AS zona, (p.zona_por_regularizar IS NOT NULL) AS zona_por_confirmar
  FROM puestos p LEFT JOIN zonas z ON z.id = p.zona_id
  WHERE p.comerciante_id = $1 AND p.estado <> 'inactivo' ORDER BY p.id`;

export async function puestosDelDia(db, comercianteId, dia = todayInLima()) {
  const puestos = await rows(db, PUESTOS_PARA_COBRAR_SQL, [Number(comercianteId)]);
  const marcado = await first(db, `SELECT 1 AS ok FROM asistencias_feriales WHERE comerciante_id = $1 AND fecha = $2::date AND sesion = '' LIMIT 1`, [Number(comercianteId), dia]);
  return {
    puestos: puestos.map((puesto) => ({ ...puesto, id: Number(puesto.id), zona_id: puesto.zona_id === null ? null : Number(puesto.zona_id) })),
    marcado_hoy: Boolean(marcado)
  };
}

// La lista de puestos que llega con el cobro: ids enteros positivos, sin repetir; null si no vino.
function parsePuestosDia(valor) {
  if (!Array.isArray(valor) || !valor.length) return null;
  const ids = [...new Set(valor.map(Number))].filter((id) => Number.isInteger(id) && id > 0);
  return ids.length ? ids.slice(0, 50) : null;
}

/**
 * Encuentra al comerciante por lo que la gente tiene a mano: su código actual (COM-0004-…), un código
 * anterior impreso en un QR o recibo (CM-004 o un COM-… previo), el correlativo (0004, CM-004) o el DNI/RUC.
 * Devuelve el id interno o null.
 */
export async function buscarComerciantePorCodigo(db, identifier) {
  const value = String(identifier || '').trim().replace(/^SISREC:\/\/comerciante\//i, '').toUpperCase();
  if (!value) return null;
  const correlativo = value.match(/^(?:CM-?|COM-)?0*(\d{1,7})$/)?.[1];
  const found = await first(db, `
    SELECT c.id FROM comerciantes c
    WHERE c.codigo = $1 OR c.dni_ruc = $1 OR c.correlativo = $2
       OR c.id IN (SELECT h.comerciante_id FROM comerciante_codigos_historicos h WHERE upper(h.codigo) = $1)
    ORDER BY (c.codigo = $1) DESC, (c.estado <> 'inactivo') DESC
    LIMIT 1`, [value, Number(correlativo) || 0]);
  return found ? Number(found.id) : null;
}

export async function obtenerPortalComerciante(db, identifier) {
  const id = await buscarComerciantePorCodigo(db, identifier);
  const merchant = id && await first(db, `
    SELECT c.id, c.correlativo, c.codigo, c.dni_ruc, c.nombre, c.tipo_comerciante AS categoria, c.tipo_comerciante, c.estado,
           ${TS('c.creado_en')} AS fecha_registro, r.nombre AS rubro, z.nombre AS zona
    FROM comerciantes c JOIN rubros r ON r.id = c.rubro_id JOIN zonas z ON z.id = c.zona_id
    WHERE c.id = $1 AND c.estado <> 'inactivo'`, [id]);
  if (!merchant) throw new NotFoundError('DNI o código de comerciante no encontrado');

  const payments = await rows(db, `
    SELECT co.id, ${PAYMENT_DAY} AS fecha, co.concepto, co.monto, co.metodo_pago, co.estado,
           cp.numero_correlativo AS comprobante
    FROM transacciones co LEFT JOIN comprobantes cp ON cp.id = co.comprobante_id
    WHERE co.comerciante_id = $1 ORDER BY co.fecha_cobro_cliente DESC`, [merchant.id]);
  const liquidation = await calcularLiquidacion(db, merchant.id);
  return { comerciante: merchant, pagos: payments, deuda: liquidation };
}

// Un mensaje de WhatsApp o SMS cabe de sobra; antes no tenía tope y el cuerpo admitía hasta 1 MB (11/11/2026).
const MAX_MENSAJE_NOTIFICACION = 1000;
const TIPO_NOTIFICACION_RE = /^[a-z_]{3,40}$/;

export async function createNotification(db, payload) {
  const merchantId = Number(payload.comerciante_id);
  const tipo = String(payload.tipo || 'recordatorio_deuda').trim();
  const canal = String(payload.canal || 'whatsapp');
  const mensaje = String(payload.mensaje || '').trim();
  if (!merchantId || !mensaje || !['whatsapp', 'sms', 'email'].includes(canal)) {
    throw new ValidationError('Comerciante, canal y mensaje son obligatorios');
  }
  if (!TIPO_NOTIFICACION_RE.test(tipo)) throw new ValidationError('El tipo de notificación no es válido (minúsculas y guion bajo)');
  if (mensaje.length > MAX_MENSAJE_NOTIFICACION) {
    throw new ValidationError(`El mensaje no puede pasar de ${MAX_MENSAJE_NOTIFICACION} caracteres`);
  }
  if (!(await first(db, 'SELECT id FROM comerciantes WHERE id = $1', [merchantId]))) throw new ValidationError('Comerciante no encontrado');
  const created = await first(db,
    `INSERT INTO notificaciones (comerciante_id, tipo, canal, mensaje, estado) VALUES ($1, $2, $3, $4, 'preparada') RETURNING id`,
    [merchantId, tipo, canal, mensaje]);
  return { id: Number(created.id), comerciante_id: merchantId, tipo, canal, mensaje, estado: 'preparada' };
}

export async function getNotifications(db, comercianteId) {
  return rows(db, `
    SELECT id, comerciante_id, tipo, canal, mensaje, estado,
           ${TS('creado_en')} AS fecha_creacion, ${TS('enviado_en')} AS fecha_envio
    FROM notificaciones WHERE comerciante_id = $1 ORDER BY id DESC`, [Number(comercianteId)]);
}

// Hora en que el cobrador abrió al comerciante. Solo se guarda si es creíble: antes del cobro y no más de
// 2 horas antes (un celular con la hora mal o una pantalla olvidada abierta no deben ensuciar el indicador).
const MAX_ATENCION_MS = 2 * 60 * 60 * 1000;
export function parseInicioAtencion(value, fechaCobro) {
  if (!value || Number.isNaN(Date.parse(value))) return null;
  const inicio = new Date(value);
  const diff = fechaCobro.getTime() - inicio.getTime();
  return diff >= 0 && diff <= MAX_ATENCION_MS ? inicio : null;
}

// La fecha del cobro decide en qué caja diaria cuenta. Si el celular pudiera poner cualquier fecha, un cobro
// podría caer en un día sin cierre y su dinero no aparecería en ninguna caja.
// - Sin señal se acepta la hora del celular hasta DIAS_COBRO_SIN_SENAL días atrás (decisión del usuario,
//   2026-10-22) y hasta TOLERANCIA_RELOJ_MS en el futuro (relojes desfasados). Fuera de eso el cobro no se
//   descarta (el dinero ya se recibió): queda observado.
// - En línea manda la hora del servidor; la del celular solo se usa si difiere menos de TOLERANCIA_RELOJ_MS,
//   para que el tiempo de atención se mida con el mismo reloj que su inicio.
export const DIAS_COBRO_SIN_SENAL = 3;
const TOLERANCIA_RELOJ_MS = 5 * 60 * 1000;
const DIA_MS = 24 * 60 * 60 * 1000;

/** Motivo por el que la fecha de un cobro sin señal no es creíble, o null si está dentro del rango. */
export function fechaCobroFueraDeRango(fecha, ahora = new Date()) {
  const atraso = ahora.getTime() - fecha.getTime();
  if (atraso < -TOLERANCIA_RELOJ_MS) return 'la fecha del celular está en el futuro';
  if (atraso > DIAS_COBRO_SIN_SENAL * DIA_MS) return `la fecha del celular tiene más de ${DIAS_COBRO_SIN_SENAL} días`;
  return null;
}

/** Fecha (ISO) con la que se registra un cobro en línea. */
export function fechaCobroEnLinea(valor, ahora = new Date()) {
  const fecha = Date.parse(valor || '');
  return Number.isFinite(fecha) && Math.abs(ahora.getTime() - fecha) <= TOLERANCIA_RELOJ_MS
    ? new Date(fecha).toISOString()
    : ahora.toISOString();
}

// El código de operación es el número de Yape/Plin/POS. En efectivo no existe: si llega uno (un formulario que
// arrastró el del cobro digital anterior), se ignora; si no, el cobro en efectivo chocaba con el anterior
// (409 en línea, "duplicado" sin señal y el cobro se perdía). Fallo corregido el 10/11/2026.
function codigoOperacionDelPago(payload, metodoPago) {
  const digital = String(payload.codigo_operacion || payload.codigoOperacion || '').trim();
  const idempotencia = String(payload.idempotency_key || '').trim();
  return metodoPago === 'efectivo' ? idempotencia : (digital || idempotencia);
}

// Otro cobro ya usó ese número de operación. Es un error de datos (reintentar no lo arregla): en línea responde
// 409 y sin señal queda rechazado a la vista, en el celular y en los errores de sincronización.
function codigoOperacionRepetido(metodoPago, codigo, comprobante) {
  return Object.assign(
    new ConflictError(`El código de operación ${codigo} de ${metodoPago.toUpperCase()} ya se usó en el cobro ${comprobante || 'anterior'}: revise el número del pago`),
    { permanent: true, codigoRepetido: true });
}

function createTransactionHash({ comercianteId, cobradorId, monto, concepto, periodo, metodoPago, salt }) {
  const seed = [comercianteId, cobradorId, monto, concepto, periodo || 'sin-periodo', metodoPago, salt || Date.now()].join('|');
  return createHash('sha256').update(seed).digest('hex');
}

// Comprobante, transacción, notificación y auditoría se graban juntos o no se graba nada.
// Si db ya es una conexión dentro de una transacción (PoolClient) se reutiliza.
// allowExcess (cobros offline): el dinero ya se recibió en campo, así que un cobro que excede el saldo
// o cae en un periodo sin devengo no se rechaza: se registra y queda "observado" para revisión manual.
const MAX_CONCEPTO_COBRO = 200;
const MAX_NOTA_COBRO = 500;
const MAX_MOTIVO_ANULACION = 300;

async function tienePuestoActivo(db, comercianteId) {
  return Boolean(await first(db, `SELECT 1 AS ok FROM puestos WHERE comerciante_id = $1 AND estado <> 'inactivo' LIMIT 1`, [comercianteId]));
}

export async function registrarCobro(db, payload, { audit = null, allowExcess = false } = {}) {
  if (typeof db?.release !== 'function') {
    return withTransaction((client) => registrarCobro(client, payload, { audit, allowExcess }));
  }

  const comercianteId = Number(payload.comerciante_id);
  const cobradorId = Number(payload.cobrador_id);
  // El monto se lleva a céntimos aquí, como lo guarda NUMERIC(12,2): antes 0.004 llegaba a la base y su CHECK
  // (monto > 0) respondía con un error interno, 3.004 se rechazaba por exceder un saldo de S/ 3.00 aunque se
  // guardaría S/ 3.00, y una suma del celular como 0.1 + 0.2 volvía en la respuesta como 0.30000000000000004.
  const monto = dinero(payload.monto);
  const metodoPago = String(payload.metodo_pago || '').trim();
  // Textos libres con tope (antes sin largo máximo, auditoría del 22/10/2026). Se recortan en vez de rechazar:
  // un cobro sin señal ya tiene el dinero recibido y no se pierde por una nota larga.
  const concepto = cleanText(payload.concepto, MAX_CONCEPTO_COBRO) || 'Liquidación de deuda';
  const codigoOperacion = codigoOperacionDelPago(payload, metodoPago);
  const observaciones = cleanText(payload.observaciones, MAX_NOTA_COBRO) || '';
  const allowedMethods = ['efectivo', 'yape', 'plin', 'pos'];

  if (!comercianteId || !cobradorId || !Number.isFinite(monto) || monto <= 0 || !allowedMethods.includes(metodoPago)) {
    throw new ValidationError('Comerciante, monto positivo y método de pago válido son obligatorios');
  }
  // RN-34 (decisión del 17/11/2026): solo se cobra en efectivo. En línea un cobro por Yape, Plin o POS se rechaza.
  // Sin señal el dinero ya se recibió (un celular que tenía el cobro guardado antes del cambio): entra y queda
  // observado, más abajo. La base lo cuida igual (migración 0037).
  const pagoDigital = metodoPago !== 'efectivo';
  if (pagoDigital && !allowExcess) {
    throw new ValidationError('Solo se cobra en efectivo: Yape, Plin y POS ya no se aceptan');
  }
  if (pagoDigital && !codigoOperacion) {
    throw new ValidationError('El código de operación es obligatorio para pagos digitales');
  }

  // Dos cobros a la vez del mismo comerciante (dos cobradores, doble toque, un lote offline que llega
  // mientras se cobra en línea) se atienden uno tras otro: el segundo ve el saldo que dejó el primero.
  // NO KEY UPDATE no bloquea a quien solo referencia al comerciante (puestos, notificaciones).
  await db.query('SELECT id FROM comerciantes WHERE id = $1 FOR NO KEY UPDATE', [comercianteId]);

  const uniqueCode = codigoOperacion || `COB-${Date.now()}-${comercianteId}-${Math.random().toString(16).slice(2, 10)}`;
  const hashTransaccion = payload.hash_transaccion || payload.hashTransaccion || createTransactionHash({
    comercianteId,
    cobradorId,
    monto,
    concepto,
    periodo: payload.periodo || currentPeriod(),
    metodoPago,
    salt: uniqueCode
  });

  // El mismo hash es el mismo cobro reenviado. El mismo código de operación con otro hash es OTRO cobro que
  // repite el número de Yape/Plin/POS (mal digitado o el mismo pago contado dos veces): no es un reenvío, y
  // sin señal no puede darse por "ya registrado" (el celular lo borraba y el dinero no entraba). El número
  // es único por método (uq_transacciones_operacion): un Yape y un POS con el mismo número no chocan.
  const duplicate = await first(db, `
    SELECT t.id, t.hash_transaccion = $2 AS mismo_hash, cp.numero_correlativo AS comprobante
    FROM transacciones t LEFT JOIN comprobantes cp ON cp.id = t.comprobante_id
    WHERE (t.metodo_pago = $3 AND t.codigo_operacion = $1) OR t.hash_transaccion = $2
    ORDER BY (t.hash_transaccion = $2) DESC LIMIT 1`, [uniqueCode, hashTransaccion, metodoPago]);
  if (duplicate?.mismo_hash) throw new ConflictError('Ya existe un cobro registrado con ese hash transaccional');
  if (duplicate) throw codigoOperacionRepetido(metodoPago, uniqueCode, duplicate.comprobante);

  const clientDate = payload.fecha_cobro && !Number.isNaN(Date.parse(payload.fecha_cobro)) ? new Date(payload.fecha_cobro) : new Date();
  const inicioAtencion = parseInicioAtencion(payload.inicio_atencion ?? payload.inicioAtencion, clientDate);
  if (payload.periodo && !PERIODO_RE.test(String(payload.periodo))) throw new ValidationError('El periodo debe tener formato AAAA-MM');
  // Solo sin señal la fecha viene del celular (en línea la fija fechaCobroEnLinea en la ruta).
  const fechaDudosa = allowExcess ? fechaCobroFueraDeRango(clientDate) : null;
  // Una fecha que no es creíble no marca el día (revisión del 12/11/2026): el cobro queda observado y ese día no
  // se vuelve día cobrado. Antes un celular con la hora mal marcaba un día futuro o de hace semanas y creaba deuda
  // en otro mes, saltándose la ventana de DIAS_COBRO_SIN_SENAL de las marcas de la app (decisión del 22/10/2026).
  // Zona del día elegida al cobrar (12/11/2026). Sin señal una zona que ya no existe no rechaza el cobro: marca con
  // la del puesto, porque el dinero ya se recibió.
  let zonaDia = null;
  try {
    zonaDia = await zonaDelDia(db, payload.zona_dia ?? payload.zonaDia);
  } catch (error) {
    if (!allowExcess) throw error;
  }
  const marcaDelCobro = fechaDudosa ? { sinZonaConfirmada: false }
    : await marcarDiaCobrado(db, comercianteId, cobradorId, todayInLima(clientDate), payload.periodo, zonaDia,
      { puestosDia: parsePuestosDia(payload.puestos_dia ?? payload.puestosDia), estricto: !allowExcess });
  // RN-05: en línea no se cobra un puesto sin zona confirmada sin decir dónde vende hoy. Sin señal el dinero ya se
  // recibió: el cobro entra con la zona provisional y queda observado (más abajo).
  if (marcaDelCobro.sinZonaConfirmada && !allowExcess) {
    throw new ValidationError('El puesto no tiene zona confirmada: elija la zona donde vende hoy antes de cobrar');
  }
  // Sin señal el dinero ya se recibió: un comerciante sin tarifa vigente no rechaza el cobro, lo deja observado
  // (migración 0024). En línea se sigue rechazando.
  let liquidation;
  try {
    liquidation = await calcularLiquidacion(db, comercianteId, payload.periodo, { dia: todayInLima(clientDate) });
  } catch (error) {
    if (!allowExcess || !error.sinTarifa) throw error;
    const comerciante = await findComerciante(db, comercianteId);
    if (!comerciante) throw new ValidationError('El comerciante indicado no existe');
    liquidation = {
      comerciante, tarifa: null, periodo: payload.periodo || todayInLima(clientDate).slice(0, 7),
      monto_total: 0, monto_pagado: 0, saldo: 0, sin_tarifa: true
    };
  }
  // El mes al que se aplica el pago (puede ser uno anterior con deuda). El eventual paga el día: no lleva mes.
  const periodoAplicado = liquidation.cobro_diario ? null : liquidation.periodo;
  let observacion = null;
  let tarifaId = liquidation.tarifa?.id;
  if (monto > liquidation.saldo) {
    // Sin puesto no hay dónde marcar el día (marcarDiaCobrado): su saldo queda en 0 y el cobro se rechazaba con
    // «excede el saldo de S/ 0.00», que se leía como un cobro ya hecho (07/12/2026). Se dice qué falta.
    const cobraHoySinSaldo = liquidation.saldo <= 0 && liquidation.periodo === todayInLima(clientDate).slice(0, 7);
    if (!allowExcess && cobraHoySinSaldo && !(await tienePuestoActivo(db, comercianteId))) {
      throw new ValidationError(`${liquidation.comerciante?.nombre || 'El comerciante'} no tiene puesto: asígnele uno en Sitios de venta para cobrarle el día`);
    }
    // Hoy ya marcado y sin saldo: ya pagó su día o está marcado «no salió». Antes «excede el saldo de S/ 0.00».
    if (!allowExcess && cobraHoySinSaldo) {
      const hoy = await first(db, `
        SELECT bool_or(asistio) AS asistio FROM asistencias_feriales
        WHERE comerciante_id = $1 AND fecha = $2::date AND sesion = ''`, [comercianteId, todayInLima(clientDate)]);
      if (hoy?.asistio === true) throw new ValidationError(`${liquidation.comerciante?.nombre || 'El comerciante'} ya pagó su día de hoy: no hay nada más que cobrarle`);
      if (hoy?.asistio === false) throw new ValidationError(`${liquidation.comerciante?.nombre || 'El comerciante'} está marcado hoy como que no salió: ese día no se cobra`);
    }
    if (!allowExcess) throw new ValidationError(`El monto excede el saldo pendiente de S/ ${liquidation.saldo.toFixed(2)}`);
    observacion = liquidation.sin_tarifa
      ? 'Cobro offline de un comerciante cuya zona no tiene precio por día: póngalo en Zonas y tarifas'
      : liquidation.no_devengo
        ? `Cobro offline en un periodo sin devengo (${liquidation.motivo})`
        : `Cobro offline de S/ ${monto.toFixed(2)} excede el saldo pendiente de S/ ${liquidation.saldo.toFixed(2)}`;
    // Sin tarifa aplicable el cobro va sin tarifa_id (NULL, 0024): queda observado y lo revisa el administrador.
    if (!tarifaId) tarifaId = (await findApplicableTariff(db, liquidation.comerciante, liquidation.periodo))?.id ?? null;
  }

  // Tickets preimpresos: uno por puesto y día cobrado, de los lotes del cobrador; su suma es el monto.
  const ticketsDeclarados = parseTicketsDeclarados(payload.tickets);
  const tickets = await validarTicketsCobro(db, {
    merchant: liquidation.comerciante, cobradorId, periodo: liquidation.periodo, monto, declarados: ticketsDeclarados
  });
  if (tickets.problema) {
    if (!allowExcess) throw new ValidationError(tickets.problema);
    observacion = observacion ? `${observacion}. ${tickets.problema}` : `Cobro offline con tickets observados: ${tickets.problema}`;
  }
  if (fechaDudosa) {
    observacion = observacion ? `${observacion}. Fecha fuera de rango: ${fechaDudosa}` : `Cobro offline con fecha fuera de rango: ${fechaDudosa}`;
  }
  if (marcaDelCobro.sinZonaConfirmada) {
    const aviso = 'Puesto sin zona confirmada y cobro sin zona del día: se usó la zona provisional. Confirme la zona del puesto';
    observacion = observacion ? `${observacion}. ${aviso}` : `Cobro offline observado. ${aviso}`;
  }
  if (pagoDigital) {
    const aviso = `Pago por ${metodoPago.toUpperCase()} (operación ${codigoOperacion}): ya solo se cobra en efectivo. Compruebe que el pago llegó a la cuenta municipal`;
    observacion = observacion ? `${observacion}. ${aviso}` : `Cobro offline observado. ${aviso}`;
  }

  const collector = await first(db, 'SELECT id FROM usuarios WHERE id = $1', [cobradorId]);
  if (!collector) throw new ValidationError('El cobrador indicado no existe');

  const sequence = await first(db, `SELECT nextval('comprobantes_recibo_seq') AS n`);
  const number = `R-${String(sequence.n).padStart(6, '0')}`;
  const comprobante = await first(db, `INSERT INTO comprobantes (numero_correlativo, tipo) VALUES ($1, 'recibo') RETURNING id`, [number]);

  const cobro = await first(db, `
    INSERT INTO transacciones
      (comerciante_id, tarifa_id, cobrador_id, comprobante_id, monto, concepto, metodo_pago, codigo_operacion,
       hash_transaccion, observaciones, estado, fecha_cobro_cliente, inicio_atencion, periodo_aplicado, tickets,
       zona_cobro_id, rubro_cobro_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'confirmado', $11, $12, $13, $14::jsonb,
      -- La zona y el rubro del día del cobro quedan en la fila (0028): un cobro sin señal fechado días atrás
      -- toma el valor de ese día, por si el comerciante cambió entre el cobro y la sincronización.
      -- La zona es la del día (0033, decisión del 14/11/2026): donde vendió ese día según su marca (la que
      -- eligió el cobrador o la de su puesto). Sin marca ese día (mes atrasado, eventual, fecha dudosa), la
      -- zona del comerciante.
      COALESCE((SELECT a.zona_id FROM asistencias_feriales a
                 WHERE a.comerciante_id = $1 AND a.fecha = ${LOCAL('$11::timestamptz')}::date AND a.sesion = ''
                   AND a.asistio AND a.zona_id IS NOT NULL
                 ORDER BY a.puesto_id LIMIT 1),
               (SELECT valor_anterior FROM comerciantes_datos_cambios
                 WHERE comerciante_id = $1 AND campo = 'zona_id' AND desde > ${LOCAL('$11::timestamptz')}::date
                 ORDER BY desde, id LIMIT 1), (SELECT zona_id FROM comerciantes WHERE id = $1)),
      COALESCE((SELECT valor_anterior FROM comerciantes_datos_cambios
                 WHERE comerciante_id = $1 AND campo = 'rubro_id' AND desde > ${LOCAL('$11::timestamptz')}::date
                 ORDER BY desde, id LIMIT 1), (SELECT rubro_id FROM comerciantes WHERE id = $1)))
    RETURNING id`,
  [comercianteId, tarifaId, cobradorId, comprobante.id, monto, concepto, metodoPago, uniqueCode,
    hashTransaccion, observaciones || null, clientDate, inicioAtencion, periodoAplicado,
    ticketsDeclarados.length ? JSON.stringify(ticketsDeclarados) : null]);

  // Solo los tickets válidos quedan usados por este cobro; los observados los ve la revisión.
  if (tickets.validos.length) {
    const usados = await rows(db, `
      UPDATE tickets SET estado = 'usado', transaccion_id = $2, usado_en = $3, registrado_por = $4
      WHERE id = ANY($1::bigint[]) RETURNING lote_id`, [tickets.validos, cobro.id, clientDate, cobradorId]);
    await cerrarLotesAgotados(db, [...new Set(usados.map((fila) => Number(fila.lote_id)))]);
  }
  const textoTickets = ticketsDeclarados.map((item) => textoTicket(item.serie, item.numero)).join(', ');

  if (observacion) {
    await db.query(`
      INSERT INTO cobros_observados (transaccion_id, motivo, saldo_al_sincronizar, monto, device_id)
      VALUES ($1, $2, $3, $4, $5)`, [cobro.id, observacion, liquidation.saldo, monto, cleanText(payload.device_id, 100)]);
  }

  await createNotification(db, {
    comerciante_id: comercianteId,
    tipo: 'cobro_confirmado',
    canal: 'whatsapp',
    mensaje: `Cobro confirmado para ${liquidation.comerciante?.nombre || 'comerciante'} por S/ ${Number(monto).toFixed(2)}. Comprobante ${number}.${textoTickets ? ` Tickets ${textoTickets}.` : ''}`
  });

  const result = {
    id: Number(cobro.id),
    comprobante: number,
    comerciante_id: comercianteId,
    cobrador_id: cobradorId,
    monto,
    metodo_pago: metodoPago,
    codigo_operacion: uniqueCode,
    hash_transaccion: hashTransaccion,
    observaciones,
    fecha_cobro: clientDate.toISOString(),
    periodo_aplicado: periodoAplicado,
    tickets: ticketsDeclarados.map((item) => ({ ...item, texto: textoTicket(item.serie, item.numero) })),
    estado: observacion ? 'observado' : 'confirmado',
    observacion,
    saldo_restante: Number(Math.max(liquidation.saldo - monto, 0).toFixed(2))
  };

  if (audit) {
    await appendAudit(db, {
      ...audit,
      usuarioId: audit.usuarioId ?? cobradorId,
      entidad: 'cobros',
      detalle: audit.detalle || `Cobro ${number} por S/ ${monto.toFixed(2)} al comerciante ${comercianteId}${textoTickets ? `, tickets ${textoTickets}` : ''}${observacion ? ` (observado: ${observacion})` : ''}${observaciones ? `. Nota del cobrador: ${observaciones}` : ''}`,
      recursoId: result.id,
      payloadNuevo: result
    });
  }
  return result;
}

// Cobrar a quien paga por día cobrado prueba que el cobrador lo encontró ese día: si nadie marcó el día
// en la app, el cobro lo marca como asistencia en su puesto principal. Así un cobro sin señal que llega
// antes que la marca no termina en revisión, y en línea no hace falta marcar antes de cobrar.
// No pisa una marca de la app (si dice "no salió", el cobro queda observado) y no marca nada cuando se
// paga un mes anterior. Va dentro de la transacción del cobro: si el cobro se rechaza, la marca no queda.
// puestosDia (RN-22, decisión del usuario del 15/11/2026): los puestos que el cobrador dijo que abrieron hoy. El
// cobro marca cada uno que todavía no tenga marca de la app (no pisa un "no salió"). Sin la lista, como antes: solo
// el puesto principal y solo si nadie marcó el día. estricto: en línea un puesto ajeno o dado de baja rechaza el
// cobro; sin señal se ignora, porque el dinero ya se recibió.
// Devuelve sinZonaConfirmada: marcó un puesto sin zona confirmada y sin zona del día (RN-05).
async function marcarDiaCobrado(db, comercianteId, cobradorId, dia, periodo, zonaDia = null, { puestosDia = null, estricto = true } = {}) {
  const nada = { sinZonaConfirmada: false };
  if (periodo && periodo !== dia.slice(0, 7)) return nada;
  const merchant = await findComerciante(db, comercianteId);
  if (!merchant || !(await cobraPorAsistencia(db, merchant, dia.slice(0, 7)))) return nada;
  let elegidos = null;
  if (puestosDia) {
    elegidos = (await rows(db, `SELECT id FROM puestos WHERE comerciante_id = $1 AND estado <> 'inactivo' AND id = ANY($2::bigint[])`, [comercianteId, puestosDia]))
      .map((fila) => Number(fila.id));
    if (estricto && elegidos.length !== puestosDia.length) throw new ValidationError('Uno de los puestos elegidos no es de ese comerciante o está dado de baja');
    if (!elegidos.length) elegidos = null;
  }
  const marcado = await first(db, `
    SELECT 1 AS ok FROM asistencias_feriales a
    WHERE a.comerciante_id = $1 AND a.fecha = $2::date AND a.sesion = '' LIMIT 1`, [comercianteId, dia]);
  if (marcado) {
    // Ya marcado: si al cobrar se eligió la zona del día, sus marcas de asistencia de ese día pasan a esa zona
    // (el comerciante se movió entero; el tipo de vía lo pone el trigger de la 0021).
    if (zonaDia) {
      await db.query(`
        UPDATE asistencias_feriales SET zona_id = $3
        WHERE comerciante_id = $1 AND fecha = $2::date AND sesion = '' AND asistio AND zona_id IS DISTINCT FROM $3`, [comercianteId, dia, zonaDia]);
      // Los cobros de ese día ya registrados cuentan en la misma zona en los reportes (0033).
      await db.query(`
        UPDATE transacciones SET zona_cobro_id = $3
        WHERE comerciante_id = $1 AND ${LOCAL('fecha_cobro_cliente')}::date = $2::date AND estado = 'confirmado'
          AND zona_cobro_id IS DISTINCT FROM $3`, [comercianteId, dia, zonaDia]);
    }
    if (!elegidos) return nada;
  }
  const nuevas = await rows(db, `
    INSERT INTO asistencias_feriales (puesto_id, fecha, sesion, marca, fuente, registrado_por, zona_id)
    SELECT p.id, $2::date, '', 'P', 'cobro', $3, $4 FROM puestos p
    WHERE p.comerciante_id = $1 AND p.estado <> 'inactivo' AND ($5::bigint[] IS NULL OR p.id = ANY($5::bigint[]))
    ORDER BY p.id LIMIT $6
    ON CONFLICT (puesto_id, fecha, sesion) DO NOTHING RETURNING id, puesto_id`,
  [comercianteId, dia, cobradorId, zonaDia, elegidos, elegidos ? elegidos.length : 1]);
  await senalarFueraDeAsignacion(db, nuevas.map((fila) => fila.id));
  if (zonaDia || !nuevas.length) return nada;
  const sinZona = await first(db, 'SELECT 1 AS ok FROM puestos WHERE id = ANY($1::bigint[]) AND zona_por_regularizar IS NOT NULL LIMIT 1', [nuevas.map((fila) => Number(fila.puesto_id))]);
  return { sinZonaConfirmada: Boolean(sinZona) };
}

async function logSyncQueue({ deviceId, hash, payload, estado, error }) {
  try {
    await pool.query(`
      INSERT INTO colas_sincronizacion (device_id, entidad, hash_transaccion, payload, estado, intentos, error, procesado_en)
      VALUES ($1, 'transacciones', $2, $3::jsonb, $4, 1, $5, now())
      ON CONFLICT (hash_transaccion) DO UPDATE
        SET intentos = colas_sincronizacion.intentos + 1, estado = EXCLUDED.estado, error = EXCLUDED.error, procesado_en = now()`,
    [deviceId || 'api', hash, JSON.stringify(payload), estado, error || null]);
  } catch (logError) {
    console.error('No se pudo registrar la cola de sincronización:', logError.message);
  }
}

// Un error de datos (comerciante inexistente, método inválido, restricción de la base) no se arregla
// reintentando: es "permanente". Una caída de conexión o un fallo interno sí puede reintentarse.
function isPermanentSyncError(error) {
  const code = String(error?.code || '');
  if (!code) return true;
  return code.startsWith('22') || code.startsWith('23');
}

// Sincroniza un cobro hecho sin señal. Nunca rechaza un cobro válido por el saldo: si lo excede,
// lo registra como observado (status OBSERVED). Devuelve IGNORED si ya se había recibido (idempotencia).
export async function syncOfflineCobro(_db, payload, { audit = null } = {}) {
  const normalized = {
    ...payload,
    comerciante_id: Number(payload.comerciante_id ?? payload.comercianteId ?? 0),
    cobrador_id: Number(payload.cobrador_id ?? payload.cobradorId ?? 0),
    monto: dinero(payload.monto),
    metodo_pago: String(payload.metodo_pago ?? payload.metodoPago ?? 'efectivo').trim(),
    concepto: String(payload.concepto || 'Liquidación de deuda').trim(),
    codigo_operacion: codigoOperacionDelPago(payload, String(payload.metodo_pago ?? payload.metodoPago ?? 'efectivo').trim()),
    hash_transaccion: String(payload.hash_transaccion || payload.hashTransaccion || '').trim(),
    fecha_cobro: payload.fecha_cobro || payload.fechaCobro || new Date().toISOString(),
    periodo: payload.periodo || currentPeriod(),
    device_id: payload.device_id || payload.deviceId || null
  };

  const hashValue = normalized.hash_transaccion || createTransactionHash({
    comercianteId: normalized.comerciante_id,
    cobradorId: normalized.cobrador_id,
    monto: normalized.monto,
    concepto: normalized.concepto,
    periodo: normalized.periodo,
    metodoPago: normalized.metodo_pago,
    salt: normalized.codigo_operacion || normalized.fecha_cobro
  });
  const deviceId = normalized.device_id;

  if (!normalized.comerciante_id || !normalized.cobrador_id || !Number.isFinite(normalized.monto) || normalized.monto <= 0) {
    const message = 'Cobro offline incompleto: faltan comerciante, cobrador o monto válido';
    await logSyncQueue({ deviceId, hash: hashValue, payload: normalized, estado: 'error', error: message });
    throw Object.assign(new Error(message), { permanent: true });
  }

  const ignored = (message = 'El cobro ya fue registrado anteriormente (idempotencia aplicada)') => ({
    status: 'IGNORED',
    message,
    hash_transaccion: hashValue
  });

  try {
    const result = await withTransaction(async (client) => {
      // Solo el mismo hash es un reenvío. Un código de operación repetido lo rechaza registrarCobro.
      const duplicate = await first(client, 'SELECT id FROM transacciones WHERE hash_transaccion = $1', [hashValue]);
      if (duplicate) return null;
      return registrarCobro(client, { ...normalized, hash_transaccion: hashValue }, { audit, allowExcess: true });
    });

    if (!result) {
      await logSyncQueue({ deviceId, hash: hashValue, payload: normalized, estado: 'duplicado' });
      return ignored();
    }
    if (result.estado === 'observado') {
      await logSyncQueue({ deviceId, hash: hashValue, payload: normalized, estado: 'observado', error: result.observacion });
      return { status: 'OBSERVED', message: `Cobro registrado y enviado a revisión: ${result.observacion}`, data: result };
    }
    await logSyncQueue({ deviceId, hash: hashValue, payload: normalized, estado: 'procesado' });
    return { status: 'SUCCESS', message: 'Cobro sincronizado correctamente', data: result };
  } catch (error) {
    // Dos envíos del mismo cobro a la vez: el segundo choca con el hash del primero y es un reenvío. Cualquier
    // otro choque (el código de operación de otro cobro) es un error a la vista, nunca un "duplicado" mudo.
    if (error.code === '23505' && error.constraint === 'uq_transacciones_operacion') {
      error = codigoOperacionRepetido(normalized.metodo_pago, normalized.codigo_operacion, null);
    } else if ((error.code === '23505' && error.constraint === 'transacciones_hash_transaccion_key')
      || /ya existe un cobro registrado con ese hash/i.test(String(error.message || ''))) {
      await logSyncQueue({ deviceId, hash: hashValue, payload: normalized, estado: 'duplicado' });
      return ignored();
    }
    const message = String(error.message || '');
    await logSyncQueue({ deviceId, hash: hashValue, payload: normalized, estado: 'error', error: message });
    if (error.permanent === undefined) error.permanent = isPermanentSyncError(error);
    throw error;
  }
}

export const MAX_LOTE_COBROS = 100;

// Sube varios cobros offline en una petición. Cada cobro va en su propia transacción: uno que falla
// no detiene ni deshace a los demás. Se procesan en el orden en que se cobraron (hora del celular).
export async function syncOfflineBatch(db, cobros, { cobradorId = null, deviceId = null, audit = null } = {}) {
  if (!Array.isArray(cobros) || !cobros.length) throw new ValidationError('El lote no contiene cobros');
  if (cobros.length > MAX_LOTE_COBROS) throw new ValidationError(`El lote admite como máximo ${MAX_LOTE_COBROS} cobros`);

  const when = (cobro) => Date.parse(cobro.fecha_cobro || cobro.fechaCobro) || 0;
  const ordered = cobros
    .map((cobro, index) => ({ cobro: cobro && typeof cobro === 'object' ? cobro : {}, index }))
    .sort((a, b) => when(a.cobro) - when(b.cobro) || a.index - b.index);

  const resultados = new Array(cobros.length);
  for (const { cobro, index } of ordered) {
    const hash = String(cobro.hash_transaccion || cobro.hashTransaccion || '').trim() || null;
    try {
      const result = await syncOfflineCobro(db, {
        ...cobro,
        // El cobrador es quien inició sesión, nunca el que diga el celular.
        cobrador_id: cobradorId,
        device_id: deviceId || cobro.device_id || cobro.deviceId
      }, { audit });
      const estado = result.status === 'IGNORED' ? 'duplicado' : result.status === 'OBSERVED' ? 'observado' : 'sincronizado';
      resultados[index] = {
        hash_transaccion: result.hash_transaccion || result.data?.hash_transaccion || hash,
        estado,
        mensaje: result.message,
        comprobante: result.data?.comprobante ?? null,
        id: result.data?.id ?? null
      };
    } catch (error) {
      const temporal = error.permanent === false;
      if (temporal) console.error('Error temporal al sincronizar cobro offline:', error);
      resultados[index] = {
        hash_transaccion: hash,
        estado: temporal ? 'error' : 'rechazado',
        mensaje: temporal ? 'Error temporal del servidor; se reintentará' : String(error.message || 'Cobro rechazado')
      };
    }
  }

  const resumen = { total: resultados.length, sincronizado: 0, duplicado: 0, observado: 0, rechazado: 0, error: 0 };
  for (const item of resultados) resumen[item.estado] += 1;
  return { resultados, resumen };
}

// ---------------------------------------------------------------------------
// Revisión manual de cobros offline
// ---------------------------------------------------------------------------

export async function getCobrosObservados(db, { estado = 'pendiente' } = {}) {
  const params = [];
  let where = '';
  if (estado && estado !== 'todos') { params.push(String(estado)); where = 'WHERE ob.estado = $1'; }
  return rows(db, `
    SELECT ob.id, ob.transaccion_id, ob.motivo, ob.saldo_al_sincronizar, ob.monto, ob.device_id, ob.estado,
           ob.resolucion, ${TS('ob.creado_en')} AS fecha_observacion, ${TS('ob.revisado_en')} AS fecha_revision,
           rv.nombre AS revisado_por,
           co.comerciante_id, c.nombre AS comerciante, c.dni_ruc, co.metodo_pago, co.codigo_operacion,
           co.observaciones, co.tickets, co.estado AS estado_cobro, ${TS('co.fecha_cobro_cliente')} AS fecha_cobro,
           cp.numero_correlativo AS comprobante, u.nombre AS cobrador
    FROM cobros_observados ob
    JOIN transacciones co ON co.id = ob.transaccion_id
    JOIN comerciantes c ON c.id = co.comerciante_id
    JOIN usuarios u ON u.id = co.cobrador_id
    LEFT JOIN comprobantes cp ON cp.id = co.comprobante_id
    LEFT JOIN usuarios rv ON rv.id = ob.revisado_por
    ${where}
    ORDER BY ob.id DESC LIMIT 500`, params);
}

// Aceptar deja el cobro como pago válido (p. ej. un adelanto); anular lo saca de la recaudación
// (se devuelve el dinero). La decisión y la auditoría se graban en la misma transacción.
export async function resolveCobroObservado(_db, id, { decision, resolucion, usuarioId, audit = null }) {
  if (!['aceptado', 'anulado'].includes(decision)) throw new ValidationError('La decisión debe ser "aceptado" o "anulado"');
  const nota = String(resolucion || '').trim();
  if (nota.length < 5) throw new ValidationError('Explique la decisión (al menos 5 caracteres)');

  return withTransaction(async (client) => {
    const previous = await first(client, 'SELECT * FROM cobros_observados WHERE id = $1 FOR UPDATE', [Number(id)]);
    if (!previous) throw new NotFoundError('Cobro observado no encontrado');
    if (previous.estado !== 'pendiente') throw new ConflictError(`El cobro ya fue revisado (${previous.estado})`);
    // Un cobro anulado no vuelve a ser pago válido. Antes de la 0026 podía quedar una revisión pendiente de un
    // cobro ya anulado: se cierra como anulada sin volver a anular el cobro (antes respondía 409 y no se cerraba).
    const cobro = await first(client, 'SELECT estado FROM transacciones WHERE id = $1 FOR UPDATE', [Number(previous.transaccion_id)]);
    const yaAnulado = cobro?.estado === 'anulado';
    if (yaAnulado && decision === 'aceptado') {
      throw new ConflictError('El cobro ya está anulado: no se puede aceptar como pago. Cierre la revisión como anulada');
    }

    const updated = await first(client, `
      UPDATE cobros_observados SET estado = $2, resolucion = $3, revisado_por = $4, revisado_en = now()
      WHERE id = $1 RETURNING id, transaccion_id, estado, resolucion`, [Number(id), decision, nota, Number(usuarioId)]);
    if (decision === 'anulado' && !yaAnulado) {
      await anularCobro(client, previous.transaccion_id, { motivo: nota, usuarioId, aprobada: true });
    }
    if (audit) {
      await appendAudit(client, {
        ...audit,
        usuarioId: audit.usuarioId ?? usuarioId,
        entidad: 'cobros_observados',
        detalle: `Cobro observado ${id} (transacción ${previous.transaccion_id}) ${decision}: ${nota}`,
        recursoId: Number(id),
        payloadPrevio: previous,
        payloadNuevo: updated
      });
    }
    return { ...updated, id: Number(updated.id), transaccion_id: Number(updated.transaccion_id) };
  });
}

// Cobros offline que el servidor rechazó por datos inválidos: el dinero se cobró pero no entró al sistema.
export async function getSyncErrors(db) {
  return rows(db, `
    SELECT q.id, q.device_id, q.hash_transaccion, q.payload, q.error, q.intentos, c.nombre AS comerciante,
           ${TS('q.recibido_en')} AS recibido, ${TS('q.procesado_en')} AS procesado
    FROM colas_sincronizacion q
    -- El payload trae solo el id del comerciante: se muestra su nombre (antes la tabla decía "#123").
    LEFT JOIN comerciantes c ON c.id = CASE WHEN q.payload->>'comerciante_id' ~ '^[0-9]+$' THEN (q.payload->>'comerciante_id')::bigint END
    WHERE q.estado = 'error' ORDER BY q.procesado_en DESC NULLS LAST LIMIT 200`);
}

// ---------------------------------------------------------------------------
// Tickets preimpresos (migrations/0014_tickets_preimpresos.sql)
// ---------------------------------------------------------------------------

// El comerciante recibe un ticket de papel por cada puesto y día cobrado: S/ 3 (serie S3, vía asfaltada) o
// S/ 2 (serie S2, sin asfaltar). El administrador entrega rangos de números (lotes) a cada cobrador y el
// celular le indica qué número entregar. Un cobrador sin tickets asignados sigue cobrando sin ticket.

const MAX_TICKETS_LOTE = 5000;
const MAX_TICKETS_COBRO = 60;
export const MAX_LOTE_ANULACIONES = 100;

export const textoTicket = (serie, numero) => `${serie} N° ${String(numero).padStart(6, '0')}`;
/** Los tickets que guarda transacciones.tickets (JSONB [{serie, numero}]) en una línea: "S3 N° 000012, S2 N° 000004". */
export const textoTicketsCobro = (tickets) => (Array.isArray(tickets) ? tickets : [])
  .filter((item) => item && item.serie && item.numero).map((item) => textoTicket(item.serie, item.numero)).join(', ');

function parseNumeroTicket(value) {
  const numero = Number(value);
  return Number.isInteger(numero) && numero > 0 && numero <= 2147483647 ? numero : null;
}

// Tickets que declaró el celular para un cobro: [{ serie, numero }], sin repetidos.
function parseTicketsDeclarados(value) {
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(value)) throw new ValidationError('Los tickets deben enviarse como una lista de { serie, numero }');
  if (value.length > MAX_TICKETS_COBRO) throw new ValidationError(`Un cobro admite como máximo ${MAX_TICKETS_COBRO} tickets`);
  const vistos = new Set();
  return value.map((item) => {
    const serie = String(item?.serie || '').trim().toUpperCase();
    const numero = parseNumeroTicket(item?.numero);
    if (!serie || !numero) throw new ValidationError('Cada ticket necesita su serie y su número');
    if (vistos.has(`${serie}-${numero}`)) throw new ValidationError(`El ticket ${textoTicket(serie, numero)} está repetido en el cobro`);
    vistos.add(`${serie}-${numero}`);
    return { serie, numero };
  });
}

async function getUmbralTickets(db) {
  const fila = await first(db, `SELECT valor FROM parametros_sistema WHERE clave = 'tickets_umbral_aviso'`);
  const umbral = Number(fila?.valor);
  return Number.isInteger(umbral) && umbral >= 0 ? umbral : 20;
}

// Series con las que se cobra al comerciante en el periodo: por cada zona donde tiene puestos o días marcados,
// la serie activa cuyo valor impreso es el precio por día de esa zona (migración 0032: las series se buscan por
// su valor, S3 = S/ 3). Si la zona tiene un precio sin serie, ese tramo se cobra solo con el recibo R-. Sin
// puestos (el eventual) cuenta la zona del comerciante. Una lista vacía significa que el cobro no lleva ticket.
export async function seriesDelComerciante(db, merchant, periodo = currentPeriod()) {
  const enCurso = periodo === currentPeriod();
  // Hoy en el mes en curso; el día 1 en un mes pasado.
  const diaTarifa = enCurso ? todayInLima() : `${periodo}-01`;
  // El precio de cada zona y día sale de sus precios del mes (una consulta por zona). Si la zona cambió de precio
  // en el mes, los días de antes van con la serie del precio anterior y los nuevos con la del nuevo.
  const preciosDelMes = new Map();
  const precioDe = async (zonaId, dia) => {
    if (!preciosDelMes.has(Number(zonaId))) preciosDelMes.set(Number(zonaId), await tarifasDelMes(db, { zona_id: zonaId }, periodo));
    const tarifa = tarifaDelDia(preciosDelMes.get(Number(zonaId)), dia);
    return tarifa ? dailyTariffAmount(tarifa) : null;
  };
  const activas = await rows(db, 'SELECT codigo, valor FROM ticket_series WHERE activa');
  const serieDe = async (zonaId, dia) => {
    const precio = await precioDe(zonaId, dia);
    return precio === null ? null : activas.find((serie) => Number(serie.valor) === precio) || null;
  };
  const series = new Map();
  const entrada = (serie) => {
    if (!series.has(serie.codigo)) series.set(serie.codigo, { serie: serie.codigo, valor: Number(serie.valor), puestos: 0, ...(enCurso ? { puestos_hoy: 0 } : {}) });
    return series.get(serie.codigo);
  };

  // Puestos que se cobran con cada serie: cada puesto actual con el precio de hoy de su zona, y cada día marcado
  // con el precio de su zona (la zona del día) ese día. Un puesto cuenta una vez por serie.
  const puestosPorSerie = new Map();
  const sumar = (serie, puestoId) => {
    if (!serie) return;
    if (!puestosPorSerie.has(serie.codigo)) puestosPorSerie.set(serie.codigo, { serie, puestos: new Set() });
    puestosPorSerie.get(serie.codigo).puestos.add(String(puestoId));
  };
  const actuales = await rows(db, `SELECT id, zona_id FROM puestos WHERE comerciante_id = $1 AND estado <> 'inactivo'`, [merchant.id]);
  for (const fila of actuales) sumar(await serieDe(fila.zona_id, diaTarifa), fila.id);
  const marcados = await rows(db, `
    SELECT DISTINCT puesto_id, zona_id, ${DAY('fecha')} AS fecha FROM asistencias_feriales
    WHERE comerciante_id = $1 AND asistio AND to_char(fecha, 'YYYY-MM') = $2`, [merchant.id, periodo]);
  for (const fila of marcados) sumar(await serieDe(fila.zona_id, fila.fecha), fila.puesto_id);
  // Sin puestos ni marcas (el eventual sin puesto): la zona del comerciante, un ticket.
  if (!actuales.length && !marcados.length && merchant.zona_id) sumar(await serieDe(merchant.zona_id, diaTarifa), 'comerciante');
  for (const { serie, puestos } of puestosPorSerie.values()) entrada(serie).puestos += puestos.size;
  // puestos_hoy: los tickets de hoy, es decir lo que se le cobra hoy (12/11/2026). Con marcas de hoy, cada puesto
  // marcado "asistió" en la zona de su marca (la zona del día); uno marcado "faltó" no cuenta. Sin ninguna marca,
  // solo el puesto principal, que es el que marca el cobro (marcarDiaCobrado). Antes contaba todos los puestos y
  // también al que faltó: se sugerían tickets que el servidor luego rechazaba por exceder el saldo.
  if (enCurso) {
    for (const fila of await rows(db, `
      WITH marcas_hoy AS (
        SELECT a.zona_id, a.asistio FROM asistencias_feriales a
        WHERE a.comerciante_id = $1 AND a.fecha = $2::date AND a.sesion = ''
      ), principal AS (
        SELECT p.zona_id FROM puestos p
        WHERE p.comerciante_id = $1 AND p.estado <> 'inactivo' ORDER BY p.id LIMIT 1
      )
      SELECT zona_id, COUNT(*)::int AS puestos FROM (
        SELECT zona_id FROM marcas_hoy WHERE asistio
        UNION ALL
        SELECT zona_id FROM principal WHERE NOT EXISTS (SELECT 1 FROM marcas_hoy)
      ) hoy GROUP BY zona_id`, [merchant.id, diaTarifa])) {
      const serie = await serieDe(fila.zona_id, diaTarifa);
      if (serie) entrada(serie).puestos_hoy += fila.puestos;
    }
  }
  return [...series.values()];
}

// Valida los tickets de un cobro dentro de su transacción (bloquea cada ticket, así dos celulares que
// declaran el mismo número se atienden uno tras otro). Devuelve los ids de los tickets válidos, que se
// marcan usados, y el problema si algo no cuadra: en línea se rechaza el cobro; sin señal el dinero ya se
// recibió, así que el cobro se registra observado.
async function validarTicketsCobro(db, { merchant, cobradorId, periodo, monto, declarados }) {
  const series = await seriesDelComerciante(db, merchant, periodo);
  const problemas = [];
  const validos = [];
  const resultado = () => ({ validos, problema: problemas.join('; ') || null });

  if (!series.length) {
    if (declarados.length) problemas.push('Este cobro no lleva ticket: la zona no tiene precio por día o su precio no tiene serie de tickets');
    return resultado();
  }
  if (!declarados.length) {
    const tieneLotes = await first(db, 'SELECT 1 AS ok FROM ticket_lotes WHERE cobrador_id = $1 AND serie = ANY($2::text[]) LIMIT 1',
      [cobradorId, series.map((item) => item.serie)]);
    if (tieneLotes) problemas.push(`Falta el ticket: el cobro de S/ ${monto.toFixed(2)} debe indicar los tickets entregados`);
    return resultado();
  }

  const valores = Object.fromEntries(series.map((item) => [item.serie, item.valor]));
  let suma = 0;
  for (const item of declarados) {
    const texto = textoTicket(item.serie, item.numero);
    if (!(item.serie in valores)) {
      problemas.push(`El ticket ${texto} es de una serie que no corresponde a los puestos del comerciante`);
      continue;
    }
    suma += valores[item.serie];
    const ticket = await first(db, `
      SELECT t.id, t.estado, t.transaccion_id, l.cobrador_id FROM tickets t JOIN ticket_lotes l ON l.id = t.lote_id
      WHERE t.serie = $1 AND t.numero = $2 FOR UPDATE OF t`, [item.serie, item.numero]);
    if (!ticket) problemas.push(`El ticket ${texto} no está asignado a ningún cobrador`);
    else if (Number(ticket.cobrador_id) !== cobradorId) problemas.push(`El ticket ${texto} no es del lote del cobrador`);
    else if (ticket.estado === 'usado') problemas.push(`El ticket ${texto} ya fue usado en el cobro ${ticket.transaccion_id}`);
    else if (ticket.estado !== 'disponible') problemas.push(`El ticket ${texto} está ${ticket.estado}`);
    else validos.push(Number(ticket.id));
  }
  if (Math.abs(dinero(suma) - monto) > 0.001) {
    problemas.push(`Los tickets suman S/ ${dinero(suma).toFixed(2)} y el cobro es de S/ ${monto.toFixed(2)}`);
  }
  return resultado();
}

async function cerrarLotesAgotados(db, loteIds) {
  if (!loteIds.length) return;
  await db.query(`
    UPDATE ticket_lotes l SET estado = 'cerrado'
    WHERE l.id = ANY($1::bigint[]) AND l.estado = 'activo'
      AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.lote_id = l.id AND t.estado = 'disponible')`, [loteIds.map(Number)]);
}

const LOTE_SELECT = `
  SELECT l.id, l.serie, s.valor, l.numero_desde, l.numero_hasta, l.cobrador_id, u.nombre AS cobrador,
         l.asignado_por, ua.nombre AS asignado_por_nombre, ${TS('l.asignado_en')} AS asignado_en, l.estado,
         l.lote_origen_id, l.observacion,
         COUNT(t.id)::int AS total,
         COUNT(t.id) FILTER (WHERE t.estado = 'disponible')::int AS disponibles,
         COUNT(t.id) FILTER (WHERE t.estado = 'usado')::int AS usados,
         COUNT(t.id) FILTER (WHERE t.estado = 'anulado')::int AS anulados,
         COUNT(t.id) FILTER (WHERE t.estado = 'devuelto')::int AS devueltos,
         MIN(t.numero) FILTER (WHERE t.estado = 'disponible') AS siguiente
  FROM ticket_lotes l
  JOIN ticket_series s ON s.codigo = l.serie
  JOIN usuarios u ON u.id = l.cobrador_id
  LEFT JOIN usuarios ua ON ua.id = l.asignado_por
  LEFT JOIN tickets t ON t.lote_id = l.id`;
const LOTE_GROUP = 'GROUP BY l.id, s.valor, u.nombre, ua.nombre';
const idONull = (value) => (value === null || value === undefined ? null : Number(value));

function normalizarLote(fila) {
  if (!fila) return null;
  return {
    ...fila,
    id: Number(fila.id),
    valor: Number(fila.valor),
    cobrador_id: Number(fila.cobrador_id),
    asignado_por: idONull(fila.asignado_por),
    lote_origen_id: idONull(fila.lote_origen_id),
    siguiente: idONull(fila.siguiente)
  };
}

const getLote = async (db, id) => normalizarLote(await first(db, `${LOTE_SELECT} WHERE l.id = $1 ${LOTE_GROUP}`, [Number(id)]));

export async function getLotes(db, { cobradorId = null, estado = null } = {}) {
  const params = [];
  const where = [];
  if (Number(cobradorId)) { params.push(Number(cobradorId)); where.push(`l.cobrador_id = $${params.length}`); }
  if (['activo', 'cerrado'].includes(estado)) { params.push(estado); where.push(`l.estado = $${params.length}`); }
  return (await rows(db, `${LOTE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ${LOTE_GROUP}
    ORDER BY l.estado, l.serie, l.numero_desde`, params)).map(normalizarLote);
}

// Detalle de un lote: cada ticket que ya no está disponible (usado, anulado o devuelto), con su motivo,
// cuándo, quién lo registró y el comprobante del cobro. getLotes da solo los conteos; sin esto el motivo de
// una anulación o una devolución se guardaba y no se veía en ninguna pantalla.
export async function getTicketsDelLote(db, loteId) {
  const lote = await getLote(db, loteId);
  if (!lote) throw new NotFoundError('Lote de tickets no encontrado');
  const tickets = await rows(db, `
    SELECT t.serie, t.numero, t.estado, t.motivo,
           ${TS('COALESCE(t.baja_en, t.usado_en)')} AS fecha, u.nombre AS registrado_por,
           cp.numero_correlativo AS comprobante, c.nombre AS comerciante
    FROM tickets t
    LEFT JOIN usuarios u ON u.id = t.registrado_por
    LEFT JOIN transacciones co ON co.id = t.transaccion_id
    LEFT JOIN comprobantes cp ON cp.id = co.comprobante_id
    LEFT JOIN comerciantes c ON c.id = co.comerciante_id
    WHERE t.lote_id = $1 AND t.estado <> 'disponible'
    ORDER BY t.numero`, [Number(loteId)]);
  return {
    lote,
    tickets: tickets.map((item) => ({ ...item, numero: Number(item.numero), texto: textoTicket(item.serie, item.numero) }))
  };
}

async function cobradorParaLote(db, value) {
  const cobrador = await first(db, `
    SELECT u.id, u.nombre FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE u.id = $1 AND r.codigo = 'cobrador'`, [Number(value) || 0]);
  if (!cobrador) throw new ValidationError('Los tickets se asignan a un usuario con rol cobrador');
  return { id: Number(cobrador.id), nombre: cobrador.nombre };
}

// Tramo de un lote para reasignar o devolver: por omisión, el lote entero.
function tramoDelLote(lote, payload) {
  const vacio = (value) => value === undefined || value === null || value === '';
  const desde = vacio(payload.numero_desde) ? Number(lote.numero_desde) : parseNumeroTicket(payload.numero_desde);
  const hasta = vacio(payload.numero_hasta) ? Number(lote.numero_hasta) : parseNumeroTicket(payload.numero_hasta);
  if (!desde || !hasta || hasta < desde) throw new ValidationError('Indique el tramo: número desde y hasta, de menor a mayor');
  if (desde < Number(lote.numero_desde) || hasta > Number(lote.numero_hasta)) {
    throw new ValidationError(`El tramo debe estar dentro del lote (${lote.numero_desde} a ${lote.numero_hasta})`);
  }
  return { desde, hasta };
}

// El administrador entrega un rango de números a un cobrador. Un número existe una sola vez por serie, así
// que un rango que se cruza con otro lote se rechaza, salvo por los tickets devueltos: volvieron a la oficina
// sin usarse, así que se asignan de nuevo con su mismo número (pasan al lote nuevo como disponibles; la
// devolución queda en la auditoría). Antes un devuelto quedaba bloqueado para siempre (01/12/2026).
export async function asignarLote(_db, payload = {}, { usuarioId = null, audit = null } = {}) {
  const serie = String(payload.serie || '').trim().toUpperCase();
  const desde = parseNumeroTicket(payload.numero_desde);
  const hasta = parseNumeroTicket(payload.numero_hasta);
  if (!desde || !hasta || hasta < desde) throw new ValidationError('Indique el rango de números: desde y hasta, de menor a mayor');
  if (hasta - desde >= MAX_TICKETS_LOTE) throw new ValidationError(`Un lote admite como máximo ${MAX_TICKETS_LOTE} tickets`);
  const observacion = cleanText(payload.observacion, 300);

  try {
    return await withTransaction(async (client) => {
      if (!(await first(client, 'SELECT 1 AS ok FROM ticket_series WHERE codigo = $1 AND activa', [serie]))) {
        throw new ValidationError('Serie de ticket no válida');
      }
      const cobrador = await cobradorParaLote(client, payload.cobrador_id);
      // FOR UPDATE: dos asignaciones a la vez que toman los mismos devueltos se atienden una tras otra, y la
      // segunda los ve ya disponibles en el lote de la primera.
      const existentes = await rows(client, `
        SELECT id, numero, lote_id, estado FROM tickets WHERE serie = $1 AND numero BETWEEN $2 AND $3
        ORDER BY numero FOR UPDATE`, [serie, desde, hasta]);
      const cruce = existentes.find((ticket) => ticket.estado !== 'devuelto');
      if (cruce) {
        throw new ConflictError(`El rango se cruza con el lote ${cruce.lote_id}: el ticket ${textoTicket(serie, cruce.numero)} está ${cruce.estado}. Solo los tickets devueltos se pueden volver a asignar`);
      }
      const lotesDevueltos = [...new Set(existentes.map((ticket) => Number(ticket.lote_id)))];
      const deDevueltos = existentes.length
        ? `Incluye ${existentes.length} ticket(s) devuelto(s) del lote ${lotesDevueltos.join(', ')}`
        : null;

      const creado = await first(client, `
        INSERT INTO ticket_lotes (serie, numero_desde, numero_hasta, cobrador_id, asignado_por, lote_origen_id, observacion)
        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [serie, desde, hasta, cobrador.id, idONull(usuarioId), lotesDevueltos.length === 1 ? lotesDevueltos[0] : null,
        [observacion, deDevueltos].filter(Boolean).join('. ').slice(0, 300) || null]);
      if (existentes.length) {
        await client.query(`
          UPDATE tickets SET lote_id = $2, estado = 'disponible', motivo = NULL, baja_en = NULL, registrado_por = NULL
          WHERE id = ANY($1::bigint[])`, [existentes.map((ticket) => Number(ticket.id)), creado.id]);
      }
      await client.query(`
        INSERT INTO tickets (serie, numero, lote_id)
        SELECT $1, n, $2 FROM generate_series($3::int, $4::int) AS n
        WHERE NOT (n = ANY($5::int[]))`, [serie, creado.id, desde, hasta, existentes.map((ticket) => Number(ticket.numero))]);
      const lote = await getLote(client, creado.id);
      if (audit) {
        await appendAudit(client, {
          ...audit,
          usuarioId: audit.usuarioId ?? usuarioId,
          entidad: 'ticket_lotes',
          detalle: `Lote ${lote.id}: tickets ${textoTicket(serie, desde)} a ${textoTicket(serie, hasta)} asignados a ${cobrador.nombre}${deDevueltos ? ` (${deDevueltos.charAt(0).toLowerCase()}${deDevueltos.slice(1)}, que vuelven a usarse)` : ''}`,
          recursoId: lote.id,
          payloadNuevo: lote
        });
      }
      return lote;
    });
  } catch (error) {
    // Dos asignaciones a la vez con rangos que se cruzan: la segunda choca con el UNIQUE (serie, numero).
    if (error.code === '23505') throw new ConflictError('El rango se cruza con otro lote de la misma serie');
    throw error;
  }
}

// Pasa a otro cobrador los tickets disponibles del lote (entero o un tramo). Los usados, anulados y
// devueltos se quedan en el lote original.
export async function reasignarTickets(_db, loteId, payload = {}, { usuarioId = null, audit = null } = {}) {
  return withTransaction(async (client) => {
    const origen = await first(client, 'SELECT * FROM ticket_lotes WHERE id = $1 FOR UPDATE', [Number(loteId)]);
    if (!origen) throw new NotFoundError('Lote no encontrado');
    const cobrador = await cobradorParaLote(client, payload.cobrador_id);
    if (cobrador.id === Number(origen.cobrador_id)) throw new ValidationError('El lote ya es de ese cobrador');
    const { desde, hasta } = tramoDelLote(origen, payload);

    const movidos = await rows(client, `
      SELECT id, numero FROM tickets WHERE lote_id = $1 AND estado = 'disponible' AND numero BETWEEN $2 AND $3
      ORDER BY numero FOR UPDATE`, [origen.id, desde, hasta]);
    if (!movidos.length) throw new ValidationError('No hay tickets disponibles en ese tramo del lote');
    const primero = movidos[0].numero;
    const ultimo = movidos[movidos.length - 1].numero;

    const creado = await first(client, `
      INSERT INTO ticket_lotes (serie, numero_desde, numero_hasta, cobrador_id, asignado_por, lote_origen_id, observacion)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [origen.serie, primero, ultimo, cobrador.id, idONull(usuarioId), origen.id,
      cleanText(payload.observacion, 300) || `Reasignado desde el lote ${origen.id}`]);
    await client.query('UPDATE tickets SET lote_id = $2 WHERE id = ANY($1::bigint[])', [movidos.map((item) => Number(item.id)), creado.id]);
    await cerrarLotesAgotados(client, [origen.id]);

    const anterior = await getLote(client, origen.id);
    const nuevo = await getLote(client, creado.id);
    if (audit) {
      await appendAudit(client, {
        ...audit,
        usuarioId: audit.usuarioId ?? usuarioId,
        entidad: 'ticket_lotes',
        detalle: `${movidos.length} tickets (${textoTicket(origen.serie, primero)} a ${textoTicket(origen.serie, ultimo)}) del lote ${origen.id} reasignados a ${cobrador.nombre} en el lote ${nuevo.id}`,
        recursoId: Number(origen.id),
        payloadPrevio: origen,
        payloadNuevo: nuevo
      });
    }
    return { origen: anterior, nuevo, movidos: movidos.length };
  });
}

// El cobrador devuelve a la oficina los tickets que no usó: quedan como devueltos y no se pueden usar en un
// cobro hasta que la oficina los vuelva a asignar en un lote (asignarLote, con su mismo número).
export async function devolverTickets(_db, loteId, payload = {}, { usuarioId = null, audit = null } = {}) {
  const motivo = String(payload.motivo || '').trim().slice(0, 300);
  if (motivo.length < 5) throw new ValidationError('Indique el motivo de la devolución (al menos 5 caracteres)');
  return withTransaction(async (client) => {
    const lote = await first(client, 'SELECT * FROM ticket_lotes WHERE id = $1 FOR UPDATE', [Number(loteId)]);
    if (!lote) throw new NotFoundError('Lote no encontrado');
    const { desde, hasta } = tramoDelLote(lote, payload);
    const devueltos = await rows(client, `
      UPDATE tickets SET estado = 'devuelto', motivo = $4, baja_en = now(), registrado_por = $5
      WHERE lote_id = $1 AND estado = 'disponible' AND numero BETWEEN $2 AND $3 RETURNING numero`,
    [lote.id, desde, hasta, motivo, idONull(usuarioId)]);
    if (!devueltos.length) throw new ValidationError('No hay tickets disponibles en ese tramo del lote');
    await cerrarLotesAgotados(client, [lote.id]);
    const actualizado = await getLote(client, lote.id);
    if (audit) {
      await appendAudit(client, {
        ...audit,
        usuarioId: audit.usuarioId ?? usuarioId,
        entidad: 'ticket_lotes',
        detalle: `${devueltos.length} tickets del lote ${lote.id} devueltos (${textoTicket(lote.serie, desde)} a ${textoTicket(lote.serie, hasta)}): ${motivo}`,
        recursoId: Number(lote.id),
        payloadPrevio: lote,
        payloadNuevo: actualizado
      });
    }
    return { lote: actualizado, devueltos: devueltos.length };
  });
}

// El cobrador anula un ticket dañado o mal cortado, con motivo, y el celular pasa al siguiente. Las
// anulaciones hechas sin señal llegan en lote: cada una va en su propia transacción y reenviar una que ya
// se hizo no falla. El cobrador solo anula tickets de sus lotes; el administrador, cualquiera disponible.
export async function anularTickets(_db, items, { usuarioId = null, rol = 'cobrador', audit = null } = {}) {
  const lista = Array.isArray(items) ? items : [items];
  if (!lista.length) throw new ValidationError('No hay tickets para anular');
  if (lista.length > MAX_LOTE_ANULACIONES) throw new ValidationError(`Se pueden anular como máximo ${MAX_LOTE_ANULACIONES} tickets por envío`);

  const resultados = [];
  for (const item of lista) {
    const serie = String(item?.serie || '').trim().toUpperCase();
    const numero = parseNumeroTicket(item?.numero);
    const motivo = String(item?.motivo || '').trim().slice(0, 300);
    const base = { serie, numero };
    if (!serie || !numero) { resultados.push({ ...base, estado: 'rechazado', mensaje: 'Falta la serie o el número del ticket' }); continue; }
    if (motivo.length < 5) { resultados.push({ ...base, estado: 'rechazado', mensaje: 'Indique el motivo de la anulación (al menos 5 caracteres)' }); continue; }
    // La hora del celular, si es creíble (no en el futuro).
    const hora = Date.parse(item?.fecha || '');
    const fecha = Number.isFinite(hora) && hora <= Date.now() + 5 * 60 * 1000 ? new Date(hora) : new Date();
    const texto = textoTicket(serie, numero);

    try {
      resultados.push({ ...base, ...(await withTransaction(async (client) => {
        const ticket = await first(client, `
          SELECT t.id, t.estado, t.transaccion_id, t.lote_id, l.cobrador_id FROM tickets t JOIN ticket_lotes l ON l.id = t.lote_id
          WHERE t.serie = $1 AND t.numero = $2 FOR UPDATE OF t`, [serie, numero]);
        if (!ticket) return { estado: 'rechazado', mensaje: `El ticket ${texto} no está asignado` };
        if (rol !== 'super_admin' && Number(ticket.cobrador_id) !== Number(usuarioId)) return { estado: 'rechazado', mensaje: `El ticket ${texto} no es de sus lotes` };
        if (ticket.estado === 'anulado') return { estado: 'ya_anulado', mensaje: `El ticket ${texto} ya estaba anulado` };
        if (ticket.estado !== 'disponible') {
          return { estado: 'rechazado', mensaje: ticket.estado === 'usado' ? `El ticket ${texto} ya se usó en el cobro ${ticket.transaccion_id}` : `El ticket ${texto} está ${ticket.estado}` };
        }
        await client.query(`UPDATE tickets SET estado = 'anulado', motivo = $2, baja_en = $3, registrado_por = $4 WHERE id = $1`,
          [ticket.id, motivo, fecha, Number(usuarioId)]);
        await cerrarLotesAgotados(client, [ticket.lote_id]);
        if (audit) {
          await appendAudit(client, {
            ...audit,
            usuarioId: audit.usuarioId ?? usuarioId,
            entidad: 'tickets',
            detalle: `Ticket ${texto} anulado: ${motivo}`,
            recursoId: Number(ticket.id),
            payloadNuevo: { serie, numero, motivo, fecha: fecha.toISOString() }
          });
        }
        return { estado: 'anulado', mensaje: `Ticket ${texto} anulado` };
      })) });
    } catch (error) {
      console.error('Error al anular ticket:', error);
      resultados.push({ ...base, estado: 'error', mensaje: 'Error temporal del servidor; se reintentará' });
    }
  }
  return { resultados };
}

// Lo que el celular del cobrador necesita para cobrar sin señal: por serie, los números disponibles en
// orden y si le quedan pocos.
export async function ticketsDelCobrador(db, cobradorId) {
  const umbral = await getUmbralTickets(db);
  const filas = await rows(db, `
    SELECT s.codigo AS serie, s.valor, s.tipo_via,
           COALESCE(array_agg(t.numero ORDER BY t.numero) FILTER (WHERE t.estado = 'disponible'), '{}') AS disponibles
    FROM ticket_series s
    JOIN ticket_lotes l ON l.serie = s.codigo AND l.cobrador_id = $1
    LEFT JOIN tickets t ON t.lote_id = l.id
    GROUP BY s.codigo, s.valor, s.tipo_via ORDER BY s.valor DESC`, [Number(cobradorId)]);
  return {
    cobrador_id: Number(cobradorId),
    umbral,
    generado_en: new Date().toISOString(),
    series: filas.map((fila) => {
      const disponibles = (fila.disponibles || []).map(Number);
      return { serie: fila.serie, valor: Number(fila.valor), tipo_via: fila.tipo_via, disponibles, quedan: disponibles.length, pocos: disponibles.length <= umbral };
    })
  };
}

// Cobradores a quienes se puede asignar un lote, con cuántos tickets disponibles tienen por serie.
export async function getCobradoresTickets(db) {
  return (await rows(db, `
    SELECT u.id, u.nombre,
           COUNT(t.id) FILTER (WHERE t.estado = 'disponible' AND t.serie = 'S3')::int AS disponibles_s3,
           COUNT(t.id) FILTER (WHERE t.estado = 'disponible' AND t.serie = 'S2')::int AS disponibles_s2
    FROM usuarios u JOIN roles r ON r.id = u.rol_id
    LEFT JOIN ticket_lotes l ON l.cobrador_id = u.id
    LEFT JOIN tickets t ON t.lote_id = l.id
    WHERE r.codigo = 'cobrador'
    GROUP BY u.id, u.nombre ORDER BY u.nombre`)).map((fila) => ({ ...fila, id: Number(fila.id) }));
}

export async function getSeriesTicket(db) {
  return (await rows(db, 'SELECT codigo AS serie, valor, tipo_via, activa FROM ticket_series ORDER BY valor DESC'))
    .map((fila) => ({ ...fila, valor: Number(fila.valor) }));
}

// Tickets del cobrador en el día (Lima), por serie, y lo que hay que revisar al cerrar la caja:
//   saltos      números anteriores al último usado de su mismo lote que siguen disponibles: puede ser un
//               ticket entregado sin cobro registrado (o uno que falta anular). Se compara dentro del lote:
//               un lote de tickets devueltos que se volvieron a asignar trae números bajos que no son saltos.
//   observados  cobros del día observados por un ticket: repetido, de otro lote, faltante o que no cuadra.
//   diferencia  lo cobrado con ticket menos lo que valen los tickets usados (debe ser 0).
export async function resumenTickets(db, cobradorId, fecha) {
  const dia = FECHA_RE.test(String(fecha || '')) ? fecha : todayInLima();
  const cobrador = Number(cobradorId);
  const filas = await rows(db, `
    SELECT s.codigo AS serie, s.valor,
           COUNT(t.id)::int AS asignados,
           COUNT(t.id) FILTER (WHERE t.estado = 'disponible')::int AS disponibles,
           COUNT(t.id) FILTER (WHERE t.estado = 'usado' AND ${LOCAL('t.usado_en')}::date = $2::date)::int AS usados,
           COUNT(t.id) FILTER (WHERE t.estado = 'anulado' AND ${LOCAL('t.baja_en')}::date = $2::date)::int AS anulados,
           COUNT(t.id) FILTER (WHERE t.estado = 'devuelto' AND ${LOCAL('t.baja_en')}::date = $2::date)::int AS devueltos,
           MAX(t.numero) FILTER (WHERE t.estado = 'usado') AS ultimo_usado
    FROM ticket_series s
    JOIN ticket_lotes l ON l.serie = s.codigo AND l.cobrador_id = $1
    LEFT JOIN tickets t ON t.lote_id = l.id
    GROUP BY s.codigo, s.valor ORDER BY s.valor DESC`, [cobrador, dia]);

  const series = [];
  for (const fila of filas) {
    const saltos = fila.ultimo_usado === null ? [] : (await rows(db, `
      SELECT t.numero FROM tickets t JOIN ticket_lotes l ON l.id = t.lote_id
      WHERE l.cobrador_id = $1 AND t.serie = $2 AND t.estado = 'disponible'
        AND t.numero < (SELECT MAX(u.numero) FROM tickets u WHERE u.lote_id = t.lote_id AND u.estado = 'usado')
      ORDER BY t.numero LIMIT 50`, [cobrador, fila.serie])).map((item) => Number(item.numero));
    const valor = Number(fila.valor);
    series.push({
      serie: fila.serie,
      valor,
      asignados: fila.asignados,
      disponibles: fila.disponibles,
      usados: fila.usados,
      anulados: fila.anulados,
      devueltos: fila.devueltos,
      monto_tickets: dinero(fila.usados * valor),
      ultimo_usado: idONull(fila.ultimo_usado),
      saltos
    });
  }

  const cobrado = await first(db, `
    SELECT COUNT(*)::int AS cobros, COALESCE(SUM(monto), 0) AS monto FROM transacciones
    WHERE cobrador_id = $1 AND estado = 'confirmado' AND tickets IS NOT NULL AND ${LOCAL('fecha_cobro_cliente')}::date = $2::date`,
  [cobrador, dia]);
  const observados = (await rows(db, `
    SELECT ob.id, ob.transaccion_id, ob.motivo, ob.estado, co.monto, co.tickets, c.nombre AS comerciante,
           ${TS('co.fecha_cobro_cliente')} AS fecha_cobro, cp.numero_correlativo AS comprobante
    FROM cobros_observados ob
    JOIN transacciones co ON co.id = ob.transaccion_id
    JOIN comerciantes c ON c.id = co.comerciante_id
    LEFT JOIN comprobantes cp ON cp.id = co.comprobante_id
    WHERE co.cobrador_id = $1 AND ${LOCAL('co.fecha_cobro_cliente')}::date = $2::date AND ob.motivo ILIKE '%ticket%'
    ORDER BY co.fecha_cobro_cliente`, [cobrador, dia]))
    .map((fila) => ({ ...fila, id: Number(fila.id), transaccion_id: Number(fila.transaccion_id), monto: Number(fila.monto) }));

  const montoTickets = dinero(series.reduce((total, item) => total + item.monto_tickets, 0));
  const cobradoConTicket = dinero(cobrado.monto);
  const diferencia = dinero(cobradoConTicket - montoTickets);
  const saltos = series.reduce((total, item) => total + item.saltos.length, 0);
  return {
    fecha: dia,
    series,
    monto_tickets: montoTickets,
    cobros_con_ticket: cobrado.cobros,
    cobrado_con_ticket: cobradoConTicket,
    diferencia,
    observados,
    alertas: saltos + observados.length + (diferencia === 0 ? 0 : 1)
  };
}

// ---------------------------------------------------------------------------
// Paquete de jornada: padrón, saldos y tarifas para buscar y cobrar sin señal
// ---------------------------------------------------------------------------

export async function getJornadaPackage(db, { periodo = currentPeriod() } = {}) {
  const merchants = await rows(db, `
    SELECT c.id, c.correlativo, c.codigo, c.dni_ruc, c.nombre, c.tipo_comerciante,
           ARRAY(SELECT h.codigo FROM comerciante_codigos_historicos h WHERE h.comerciante_id = c.id) AS codigos_anteriores,
           c.tipo_comerciante AS categoria, c.rubro_id, r.nombre AS rubro,
           c.zona_id, z.nombre AS zona,
           (SELECT p.codigo_puesto FROM puestos p
             WHERE p.comerciante_id = c.id AND p.estado NOT IN ('disponible', 'inactivo') ORDER BY p.id LIMIT 1) AS codigo_puesto,
           -- Sus puestos: en la pantalla de cobro el cobrador elige cuáles abrieron hoy (RN-22). zona_por_confirmar: pide la zona del día (RN-05).
           (SELECT COALESCE(json_agg(json_build_object('id', p.id, 'codigo', p.codigo_puesto, 'zona_id', p.zona_id,
                     'zona_por_confirmar', p.zona_por_regularizar IS NOT NULL) ORDER BY p.id), '[]'::json)
             FROM puestos p WHERE p.comerciante_id = c.id AND p.estado <> 'inactivo') AS puestos,
           -- Puesto donde el cobrador marca la asistencia (también el que conserva como ausente). Todos menos el
           -- eventual pagan por día marcado (13/11/2026).
           CASE WHEN c.tipo_comerciante <> 'eventual' THEN (SELECT p.id FROM puestos p
             WHERE p.comerciante_id = c.id AND p.estado <> 'inactivo' ORDER BY p.id LIMIT 1) END AS puesto_ferial_id,
           -- Zona de ese puesto: es la que el celular propone como "zona de hoy" (la zona del día, 12/11/2026).
           (SELECT p.zona_id FROM puestos p
             WHERE p.comerciante_id = c.id AND p.estado <> 'inactivo' ORDER BY p.id LIMIT 1) AS zona_puesto_id
    FROM comerciantes c JOIN rubros r ON r.id = c.rubro_id JOIN zonas z ON z.id = c.zona_id
    WHERE c.estado IN ${ESTADOS_QUE_PAGAN_SQL} ORDER BY c.nombre`);

  // De a LIQUIDACIONES_EN_PARALELO: uno por uno, el paquete de ~3000 comerciantes tardaba 22,5 s y el
  // celular esperaba con la pantalla de descarga (11/11/2026). enGrupos conserva el orden por nombre.
  const comerciantes = await enGrupos(db, merchants, async (merchant) => {
    let deuda = { monto_total: 0, monto_pagado: 0, saldo: 0, no_devengo: true, tarifa: null };
    let acumulada = null;
    try {
      deuda = await calcularLiquidacion(db, merchant.id, periodo);
      acumulada = await calcularDeudaAcumulada(db, merchant.id, { hasta: periodo });
    } catch {
      // Sin tarifa vigente: se descarga con saldo 0 (tampoco se podría cobrar en línea).
    }
    return {
      ...merchant,
      id: Number(merchant.id),
      periodo,
      tarifa_id: deuda.tarifa?.id ?? null,
      tarifa_monto_fijo: deuda.tarifa ? Number(deuda.tarifa.monto_fijo) : null,
      monto_total: Number(deuda.monto_total || 0),
      monto_pagado: Number(deuda.monto_pagado || 0),
      saldo: Number(deuda.saldo || 0),
      no_devengo: Boolean(deuda.no_devengo),
      cobro_diario: Boolean(deuda.cobro_diario),
      dia: deuda.dia ?? null,
      deuda_vencida: acumulada?.deuda_vencida ?? 0,
      meses_impagos: acumulada?.meses_impagos ?? [],
      // Saldo de cada mes impago: sin señal el cobrador ve la deuda atrasada y cobra primero el mes más antiguo.
      periodos_impagos: (acumulada?.periodos || []).filter((item) => Number(item.saldo) > 0)
        .map((item) => ({ periodo: item.periodo, saldo: Number(item.saldo) })),
      puesto_ferial_id: merchant.puesto_ferial_id ? Number(merchant.puesto_ferial_id) : null,
      zona_puesto_id: merchant.zona_puesto_id === null || merchant.zona_puesto_id === undefined ? null : Number(merchant.zona_puesto_id),
      // Puestos del eventual (paga un día por cada uno): sin señal la pantalla también dice "× N puestos".
      cantidad_puestos: Number(deuda.cantidad_puestos || 1),
      dias_asistidos: deuda.dias_asistidos ?? null,
      // Series de ticket con las que se le cobra (un ticket por puesto y día cobrado); vacía = sin ticket.
      series_cobro: await seriesDelComerciante(db, merchant, periodo)
    };
  });

  return {
    generado_en: new Date().toISOString(),
    periodo,
    comerciantes,
    tarifas: await getTarifas(db),
    rubros: await getRubros(db),
    zonas: await getZonas(db)
  };
}

// ---------------------------------------------------------------------------
// Sesiones por dispositivo (token de renovación)
// ---------------------------------------------------------------------------

// Solo se guarda el sha256 del token: quien lea la tabla no puede usarlo.
const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');

const SESSION_SELECT = `
  SELECT s.id, s.usuario_id, u.nombre AS usuario, u.email, r.codigo AS rol, s.device_id, s.device_nombre,
         s.ip_origen, s.user_agent, s.creado_en, s.ultimo_uso_en, s.expira_en, s.revocado_en, s.motivo_revocacion,
         (s.revocado_en IS NULL AND s.expira_en > now()) AS activa
  FROM sesiones_dispositivo s
  JOIN usuarios u ON u.id = s.usuario_id
  JOIN roles r ON r.id = u.rol_id`;

// Abre una sesión para el dispositivo y cierra la anterior del mismo usuario en ese dispositivo.
export async function createDeviceSession(_db, { usuarioId, deviceId = null, deviceNombre = null, ip = null, userAgent = null, ttlHours = config.refreshTokenTtlHours }) {
  const refreshToken = randomBytes(32).toString('base64url');
  const device = cleanText(deviceId, 100) || `sin-id-${randomBytes(6).toString('hex')}`;
  return withTransaction(async (client) => {
    await client.query(`
      UPDATE sesiones_dispositivo SET revocado_en = now(), motivo_revocacion = 'Nuevo inicio de sesión en el dispositivo'
      WHERE usuario_id = $1 AND device_id = $2 AND revocado_en IS NULL`, [Number(usuarioId), device]);
    const created = await first(client, `
      INSERT INTO sesiones_dispositivo (usuario_id, device_id, device_nombre, token_hash, ip_origen, user_agent, expira_en)
      VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(hours => $7))
      RETURNING id, expira_en`,
    [Number(usuarioId), device, cleanText(deviceNombre, 120), hashToken(refreshToken), cleanText(ip, 60), cleanText(userAgent, 300), Number(ttlHours)]);
    return { id: Number(created.id), deviceId: device, refreshToken, expiraEn: created.expira_en };
  });
}

// Sesión vigente (no revocada, no vencida, usuario activo) a la que pertenece el token; marca el último uso.
export async function findActiveSessionByToken(db, refreshToken) {
  if (!refreshToken) return null;
  const session = await first(db, `
    UPDATE sesiones_dispositivo s SET ultimo_uso_en = now()
    FROM usuarios u JOIN roles r ON r.id = u.rol_id
    WHERE u.id = s.usuario_id AND u.activo
      AND s.token_hash = $1 AND s.revocado_en IS NULL AND s.expira_en > now()
    RETURNING s.id, s.usuario_id, s.device_id, s.expira_en, u.nombre, u.email, r.codigo AS rol`, [hashToken(refreshToken)]);
  return session;
}

export async function isSessionActive(db, sessionId) {
  const row = await first(db, `SELECT 1 AS ok FROM sesiones_dispositivo WHERE id = $1 AND revocado_en IS NULL AND expira_en > now()`, [Number(sessionId)]);
  return Boolean(row);
}

export async function getDeviceSessions(db, { usuarioId = null, soloActivas = true } = {}) {
  const params = [];
  const where = [];
  if (usuarioId) { params.push(Number(usuarioId)); where.push(`s.usuario_id = $${params.length}`); }
  if (soloActivas) where.push('s.revocado_en IS NULL AND s.expira_en > now()');
  return rows(db, `${SESSION_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY s.ultimo_uso_en DESC LIMIT 200`, params);
}

// Revoca una sesión. Devuelve la sesión revocada o null si no existía o ya estaba cerrada.
export async function revokeDeviceSession(db, { sessionId = null, refreshToken = null, revocadoPor = null, motivo = 'Revocada', usuarioId = null }) {
  const params = [revocadoPor ? Number(revocadoPor) : null, cleanText(motivo, 200)];
  let match;
  if (refreshToken) { params.push(hashToken(refreshToken)); match = `token_hash = $${params.length}`; }
  else { params.push(Number(sessionId)); match = `id = $${params.length}`; }
  if (usuarioId) { params.push(Number(usuarioId)); match += ` AND usuario_id = $${params.length}`; }
  return first(db, `
    UPDATE sesiones_dispositivo SET revocado_en = now(), revocado_por = $1, motivo_revocacion = $2
    WHERE ${match} AND revocado_en IS NULL
    RETURNING id, usuario_id, device_id, device_nombre, revocado_en`, params);
}

export async function findUserByEmail(db, email) {
  return first(db, `
    SELECT u.id, u.nombre, u.email, u.password_hash, r.codigo AS rol
    FROM usuarios u JOIN roles r ON r.id = u.rol_id
    WHERE lower(u.email) = lower($1) AND u.activo`, [String(email || '').trim()]);
}
