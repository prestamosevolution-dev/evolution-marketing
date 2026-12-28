/* ============================================================================
   Préstamos Evolution · Servidor del sistema de leads (Cloudflare Worker)
   ----------------------------------------------------------------------------
   Qué hace:
   1. Muestra el sistema (index.html publicado en GitHub Pages) detrás de un acceso con usuario y clave.
   2. Guarda leads, cambios, acciones y configuración en la base de datos D1.
   3. Recibe leads de Meta (webhook "leadgen") y de TikTok (webhook "LEAD") al instante.
   4. Copia cada hora las métricas reales de Meta Ads y TikTok Ads (inversión, impresiones, clics, leads).

   Variables (Cloudflare → tu Worker → Settings → Variables and Secrets):
     Obligatorias:  SESSION_SECRET (secreto), USUARIOS (secreto: "Ana:clave1;Kevin:clave2"), FRONTEND_URL
     Integración IA: INTEGRACION_KEY (secreto, 20+ caracteres; el flujo de IA la envía en la cabecera X-Api-Key), INTEGRACION_USUARIO (por defecto IA)
     WhatsApp:      WA_PHONE_ID, WA_WABA_ID, WA_TEMPLATE (plantilla de bienvenida), WA_TEMPLATE_LANG (es), WA_TOKEN (opcional; si falta usa META_SYSTEM_TOKEN)
     Meta:          META_SYSTEM_TOKEN, META_APP_SECRET, META_VERIFY_TOKEN (secretos), META_PAGE_ID,
                    META_AD_ACCOUNT_ID (una o varias cuentas separadas por coma: "221989396335849,123456789")
     Moneda:        Las métricas se muestran en soles. Si una cuenta usa otra moneda, define TIPO_CAMBIO
                    (soles por unidad): "USD:3.75,COP:0.00092". Sin ese dato, esa cuenta se omite y se avisa en Conexiones.
     TikTok:        TIKTOK_APP_ID, TIKTOK_SECRET (secreto), TIKTOK_ADVERTISER_ID  · opcionales: TIKTOK_PAGE_ID, TIKTOK_LEADS_METRIC
     Opcionales:    GRAPH_VERSION (por defecto v26.0), ASESORES ("Andrea Salas,Kevin Rojas")
   Base de datos: binding llamado DB.  Tarea programada (Cron Trigger): 0,15,30,45 * * * *
   Funciona en el plan GRATUITO de Cloudflare: el trabajo pesado (armar JSON, guardar en bloque) lo hace la base
   de datos con funciones SQL, cada ejecución hace pocas consultas y las cargas grandes se dividen en tramos.
   ============================================================================ */

const GRAPH = 'https://graph.facebook.com';
const TIKTOK = 'https://business-api.tiktok.com/open_api/v1.3';
const COOKIE = 'evm_s';
const LEAD_FIELDS_FULL = 'id,created_time,field_data,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform,is_organic';
const LEAD_FIELDS_BASIC = 'id,created_time,field_data,ad_id,form_id';
const INSIGHT_FIELDS = 'campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,reach,inline_link_clicks,actions';

export default {
  async fetch(request, env, ctx) {
    try { return await route(request, env, ctx); }
    catch (e) { if (e && e.status) return json({ error: e.message }, e.status); await logError(env, 'fetch', e); return json({ error: 'Error interno: ' + (e && e.message || e) }, 500); }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env, new Date(event.scheduledTime)));
  }
};

/* ============================== Rutas ============================== */
async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  // Públicas (protegidas por firma)
  if (path === '/webhooks/meta') return method === 'GET' ? metaVerify(url, env) : metaWebhook(request, env, ctx);
  if (path === '/webhooks/tiktok') return method === 'POST' ? tiktokWebhook(request, env, ctx) : new Response('ok');
  if (path === '/entrar') return method === 'POST' ? login(request, env) : html(loginPage());
  if (path === '/salir') return new Response(null, { status: 302, headers: { Location: '/entrar', 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` } });
  if (path === '/salud') return json({ ok: true, hora: new Date().toISOString() });
  if (path === '/privacidad') return html(privacyPage());
  if (path === '/eliminar-datos') return html(deletionPage());

  // Todo lo demás requiere sesión. El flujo de IA (u otra integración) entra con la clave INTEGRACION_KEY en la cabecera X-Api-Key
  // y sus acciones quedan registradas con el asesor "IA" (o INTEGRACION_USUARIO). No puede usar /api/admin.
  let user = await sessionUser(request, env);
  const apiKey = request.headers.get('X-Api-Key');
  if (!user && apiKey && path.startsWith('/api/') && !path.startsWith('/api/admin') && String(env.INTEGRACION_KEY || '').length >= 20 && await safeEqual(apiKey, env.INTEGRACION_KEY)) user = env.INTEGRACION_USUARIO || 'IA';
  if (!user) {
    if (path.startsWith('/api/')) return json({ error: 'Sesión requerida' }, 401);
    return new Response(null, { status: 302, headers: { Location: '/entrar' } });
  }

  const role = userRole(env, user);
  if (path === '/admin') { if (role !== 'admin') return new Response('Solo el perfil administrador puede entrar a Conexiones.', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }); return html(adminPage()); }
  if (path === '/tiktok/autorizado') return tiktokOAuth(url, env);

  if (path.startsWith('/api/')) {
    if (path.startsWith('/api/admin') && role !== 'admin') throw forbidden('Solo el perfil administrador puede usar Conexiones.');
    if (path === '/api/estado' && method === 'GET') { const st = await status(env, user, url.searchParams.get('detalle') === '1' && role === 'admin'); st.rol = role; return json(st); }
    if (path === '/api/leads' && method === 'GET') return rawJson(await listLeads(env, url.searchParams, role === 'asesor' ? user : null));
    if (path === '/api/leads' && method === 'POST') { const raw = await request.json(); if (role === 'asesor' && raw) { raw.crm = Object.assign({}, raw.crm || {}, { asesor: user }); } return json(await createLead(env, raw, user)); }
    if (path === '/api/leads/masivo' && method === 'POST') { if (role === 'asesor') throw forbidden(); return json(await bulkUpdate(env, await request.json())); }
    let m = path.match(/^\/api\/leads\/([^/]+)$/);
    if (m && method === 'PATCH') { const id = decodeURIComponent(m[1]), body = await request.json(); await assertOwner(env, id, user, role); if (role === 'asesor' && body) delete body.asesor; return json(await patchLead(env, id, body)); }
    if (m && method === 'DELETE') { if (role === 'asesor') throw forbidden('Solo administración o gerencia pueden eliminar leads.'); return json(await deleteLead(env, decodeURIComponent(m[1]), user)); }
    const mw = path.match(/^\/api\/leads\/([^/]+)\/whatsapp$/);
    if (mw && method === 'POST') { await assertOwner(env, decodeURIComponent(mw[1]), user, role); return json(await waReply(env, decodeURIComponent(mw[1]), await request.json(), user)); }
    const mm = path.match(/^\/api\/leads\/([^/]+)\/mensaje$/);
    if (mm && method === 'POST') { await assertOwner(env, decodeURIComponent(mm[1]), user, role); return json(await msReply(env, decodeURIComponent(mm[1]), await request.json(), user)); }
    m = path.match(/^\/api\/leads\/([^/]+)\/actividades$/);
    if (m && method === 'POST') {
      await assertOwner(env, decodeURIComponent(m[1]), user, role);
      const body = await request.json();
      if (role === 'asesor') body.asesor = user;
      if (apiKey && user === (env.INTEGRACION_USUARIO || 'IA')) body.asesor = user;   // las acciones del flujo de IA siempre quedan como IA
      return json(await addActivity(env, decodeURIComponent(m[1]), body));
    }
    if (path === '/api/meta/entidades' && method === 'GET') return rawJson(await listEntities(env));
    if (path === '/api/meta/insights-diarios' && method === 'GET') return rawJson(await listInsights(env, url.searchParams.get('since'), url.searchParams.get('until')));
    if (path === '/api/configuracion' && method === 'GET') return json(await kvGet(env, 'settings', null));
    if (path === '/api/configuracion' && method === 'PUT') { if (role !== 'admin') throw forbidden('Solo el perfil administrador puede cambiar la configuración.'); await kvSet(env, 'settings', await request.json()); return json({ ok: true }); }
    // Administración (botones de la página /admin)
    if (path === '/api/admin/sync' && method === 'POST') return json(await syncAdmin(env, url.searchParams));
    if (path === '/api/admin/meta/probar' && method === 'GET') return json(await metaTest(env));
    if (path === '/api/admin/meta/suscribir' && method === 'POST') return json(await metaSubscribe(env));
    if (path === '/api/admin/whatsapp/probar' && method === 'GET') return json(await waTest(env));
    if (path === '/api/admin/whatsapp/conectar' && method === 'POST') return json(await waSubscribe(env));
    if (path === '/api/admin/mensajes/probar' && method === 'GET') return json(await msTest(env));
    if (path === '/api/admin/whatsapp/pedir-codigo' && method === 'POST') return json(await waNumberStep(env, 'request_code', { code_method: (url.searchParams.get('metodo') || 'SMS').toUpperCase() === 'VOICE' ? 'VOICE' : 'SMS', language: 'es' }));
    if (path === '/api/admin/whatsapp/verificar-codigo' && method === 'POST') return json(await waNumberStep(env, 'verify_code', { code: String(url.searchParams.get('codigo') || '').replace(/\D/g, '') }));
    if (path === '/api/admin/whatsapp/desvincular' && method === 'POST') return json(await waNumberStep(env, 'deregister', {}));
    if (path === '/api/admin/whatsapp/registrar' && method === 'POST') return json(await waNumberStep(env, 'register', { messaging_product: 'whatsapp', pin: String(url.searchParams.get('pin') || '').replace(/\D/g, '') }));
    if (path === '/api/admin/whatsapp/prueba' && method === 'POST') return json(await waTestSend(env, url.searchParams.get('celular')));
    if (path === '/api/admin/meta/leads' && method === 'POST') return json(await metaPollLeads(env, clampInt(url.searchParams.get('dias'), 1, 90, 7), clampInt(url.searchParams.get('inicio'), 0, 100000, 0)));
    if (path === '/api/admin/tiktok/suscribir' && method === 'POST') return json(await tiktokSubscribe(env, url.origin));
    if (path === '/api/admin/tiktok/url' && method === 'GET') return json({ url: env.TIKTOK_APP_ID ? `https://business-api.tiktok.com/portal/auth?app_id=${env.TIKTOK_APP_ID}&state=evm&redirect_uri=${encodeURIComponent(url.origin + '/tiktok/autorizado')}` : null });
    return json({ error: 'Ruta no encontrada' }, 404);
  }

  if (method === 'GET') return serveFrontend(env);
  return json({ error: 'Método no permitido' }, 405);
}

/* ============================== Sesión ============================== */
// USUARIOS = "Nombre:clave:rol;Nombre:clave:rol"  ·  rol = admin | gerencia | asesor (sin rol = admin, como antes)
// El nombre de cada asesor debe ser igual al que figura en Configuración → Asesores: así solo ve sus leads.
const ROLES = ['admin', 'gerencia', 'asesor'];
function parseUsers(env) {
  return String(env.USUARIOS || '').split(';').map(x => x.trim()).filter(Boolean).map(x => {
    const parts = x.split(':');
    let role = 'admin';
    if (parts.length >= 3 && ROLES.indexOf(parts[parts.length - 1].trim().toLowerCase()) >= 0) role = parts.pop().trim().toLowerCase();
    const pass = (parts.pop() || '').trim();
    return { name: parts.join(':').trim(), pass, role };
  }).filter(u => u.name && u.pass);
}
function userRole(env, user) {
  if (!user) return null;
  if (user === (env.INTEGRACION_USUARIO || 'IA') && !parseUsers(env).some(u => u.name === user)) return 'gerencia';   // flujo de IA: ve todos los leads, sin acceso a Conexiones
  const u = parseUsers(env).find(x => x.name === user);
  return u ? u.role : null;
}
const OWNER_SQL = "COALESCE(json_extract(l.patch, '$.asesor'), json_extract(l.raw, '$.crm.asesor'), '')";
function forbidden(msg) { return httpError(403, msg || 'Tu perfil no tiene permiso para esta acción.'); }
async function assertOwner(env, id, user, role) {
  if (role !== 'asesor') return;
  const r = await env.DB.prepare(`SELECT ${OWNER_SQL} AS a FROM leads l WHERE l.id = ?1`).bind(id).first();
  if (!r) throw httpError(404, 'Lead no encontrado');
  if (r.a !== user) throw forbidden('Este lead está asignado a otro asesor.');
}
async function login(request, env) {
  const form = await request.formData();
  const name = String(form.get('usuario') || '').trim(), pass = String(form.get('clave') || '');
  const users = parseUsers(env);
  const u = users.find(x => x.name.toLowerCase() === name.toLowerCase());
  await sleep(400); // frena intentos repetidos
  if (!env.SESSION_SECRET || !users.length) return html(loginPage('Falta configurar USUARIOS o SESSION_SECRET en Cloudflare.'), 500);
  if (!u || !(await safeEqual(u.pass, pass))) return html(loginPage('Usuario o clave incorrectos.'), 401);
  const payload = b64url(JSON.stringify({ u: u.name, exp: Date.now() + 30 * 864e5 }));
  const sig = await hmacHex(env.SESSION_SECRET, payload);
  return new Response(null, { status: 302, headers: { Location: '/', 'Set-Cookie': `${COOKIE}=${payload}.${sig}; Path=/; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Lax` } });
}
async function sessionUser(request, env) {
  const c = (request.headers.get('Cookie') || '').split(/;\s*/).find(x => x.startsWith(COOKIE + '='));
  if (!c || !env.SESSION_SECRET) return null;
  const [payload, sig] = c.slice(COOKIE.length + 1).split('.');
  if (!payload || !sig || !(await safeEqual(sig, await hmacHex(env.SESSION_SECRET, payload)))) return null;
  try { const d = JSON.parse(unb64url(payload)); if (d.exp < Date.now()) return null; if (!parseUsers(env).some(u => u.name === d.u)) return null; return d.u; } catch (e) { return null; }
}

/* ============================== Página del sistema ============================== */
async function serveFrontend(env) {
  if (!env.FRONTEND_URL) return html('<p style="font-family:sans-serif;padding:24px">Falta la variable FRONTEND_URL (el link de GitHub Pages del sistema).</p>', 500);
  const res = await fetch(env.FRONTEND_URL, { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!res.ok) return html(`<p style="font-family:sans-serif;padding:24px">No se pudo cargar el sistema desde ${esc(env.FRONTEND_URL)} (código ${res.status}).</p>`, 502);
  let page = await res.text();
  const cfg = { dataSource: 'api', api: { baseUrl: '', credentials: 'same-origin' } };
  const inject = `<script>window.EVM_CONFIG=${JSON.stringify(cfg)};</script>`;
  page = page.includes('<script id="evm-script">') ? page.replace('<script id="evm-script">', inject + '\n<script id="evm-script">') : page.replace('</head>', inject + '</head>');
  return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN' } });
}

/* ============================== Leads (base de datos) ============================== */
// La base de datos arma el JSON (json_set / json_group_array): el Worker solo une textos, sin procesar cada lead.
// Paginado (?offset, ?limit) e incremental (?desde=fecha de última actualización) para no pasar los límites del plan gratuito.
async function listLeads(env, q, onlyAdvisor) {
  const limit = clampInt(q.get('limit'), 1, 500, 400), offset = clampInt(q.get('offset'), 0, 1e7, 0), desde = q.get('desde');
  // Los leads eliminados quedan como marca mínima (sin datos personales) para que Meta/TikTok no los vuelvan a traer;
  // solo se envían en el refresco incremental, para que las otras pantallas también los quiten.
  // Perfil asesor: solo sus leads. En el refresco, un lead que se reasignó a otro llega como "eliminado" para que salga de su pantalla.
  const mine = onlyAdvisor ? `${OWNER_SQL} = ?2` : '1';
  const where = desde ? 'WHERE l.updated_at > ?1' : `WHERE l.source <> 'eliminado' AND ${onlyAdvisor ? OWNER_SQL + ' = ?1' : '1'}`;
  const full = `json_set(l.raw, '$.patch', json(l.patch), '$.updated_at', l.updated_at,
      '$.acts', json((SELECT json_group_array(json(a.data)) FROM activities a WHERE a.lead_id = l.id)))`;
  const sel = desde && onlyAdvisor ? `CASE WHEN ${mine} THEN ${full} ELSE json_object('id', l.id, 'eliminado', json('true'), 'updated_at', l.updated_at) END` : full;
  const sql = `SELECT ${sel} AS j FROM leads l ${where} ORDER BY ${desde ? 'l.updated_at ASC, l.id ASC' : 'l.created_time DESC, l.id ASC'} LIMIT ${limit} OFFSET ${offset}`;
  const st = env.DB.prepare(sql);
  const args = desde ? (onlyAdvisor ? [desde, onlyAdvisor] : [desde]) : (onlyAdvisor ? [onlyAdvisor] : []);
  const rows = (await st.bind(...args).all()).results;
  return '[' + rows.map(r => r.j).join(',') + ']';
}
async function createLead(env, raw, user) {
  if (!raw || typeof raw !== 'object') throw new Error('Lead inválido');
  raw.id = String(raw.id || ('MAN-' + crypto.randomUUID()));
  raw.created_time = toIso(raw.created_time) || new Date().toISOString();
  raw.crm = Object.assign({ etapa: 'lead', estado: 'abierto', origen: 'Manual', actividades: [] }, raw.crm || {});
  raw.crm.creado_por = user;
  // "omitido": ese código ya existía o fue eliminado; la importación lo descuenta y lo avisa
  if (!(await insertLead(env, raw, raw.crm.origen))) raw.omitido = true;
  raw.patch = {};
  return raw;
}
// Si dos avisos de la misma persona llegan juntos, el segundo encuentra el lead ya creado y lo usa.
// Solo si ese id pertenece a un lead eliminado se crea uno nuevo con sufijo.
async function insertOrReuse(env, raw, source) {
  if (await insertLead(env, raw, source)) return raw.id;
  const ex = await env.DB.prepare('SELECT source FROM leads WHERE id = ?1').bind(raw.id).first();
  if (ex && ex.source !== 'eliminado') return raw.id;
  raw.id = raw.id + '_' + Date.now(); await insertLead(env, raw, source); return raw.id;
}
// Inserta un lead nuevo; si ya existe (mismo id) no lo duplica. Devuelve true si se insertó.
async function insertLead(env, raw, source) {
  const r = await env.DB.prepare('INSERT OR IGNORE INTO leads (id, created_time, source, raw, patch, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
    .bind(raw.id, raw.created_time, source || '', JSON.stringify(raw), '{}', new Date().toISOString()).run();
  return !!(r.meta && r.meta.changes);
}
async function patchLead(env, id, patch) {
  // json_patch une los cambios dentro de la base de datos: una sola consulta
  const r = await env.DB.prepare("UPDATE leads SET patch = json_patch(patch, ?1), updated_at = ?2 WHERE id = ?3 AND source <> 'eliminado'").bind(JSON.stringify(sanitizePatch(patch)), new Date().toISOString(), id).run();
  if (!(r.meta && r.meta.changes)) throw httpError(404, 'Lead no encontrado');
  return { ok: true };
}
// Eliminar un lead: borra sus datos y acciones; deja solo id + fecha para no volver a importarlo.
async function deleteLead(env, id, user) {
  const now = new Date().toISOString();
  const res = await env.DB.batch([
    env.DB.prepare("UPDATE leads SET source = 'eliminado', raw = json_object('id', id, 'created_time', created_time, 'eliminado', json('true'), 'eliminado_por', ?2, 'eliminado_en', ?3), patch = '{}', updated_at = ?3 WHERE id = ?1 AND source <> 'eliminado'").bind(id, String(user || ''), now),
    env.DB.prepare('DELETE FROM activities WHERE lead_id = ?1').bind(id)
  ]);
  if (!(res[0] && res[0].meta && res[0].meta.changes)) throw httpError(404, 'Lead no encontrado');
  return { ok: true };
}
function sanitizePatch(p) {
  const out = {};
  Object.keys(p || {}).forEach(k => { if (/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k) && k !== 'actividades') out[k] = p[k]; });
  return out;
}
async function addActivity(env, id, a) {
  const act = { id: String(a.id || crypto.randomUUID()), tipo: String(a.tipo || 'nota'), fecha: toIso(a.fecha) || new Date().toISOString(), asesor: String(a.asesor || ''), resultado: String(a.resultado || ''), nota: String(a.nota || '') };
  const res = await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO activities (id, lead_id, at, data) SELECT ?1, id, ?3, ?4 FROM leads WHERE id = ?2 AND source <> \'eliminado\' AND NOT EXISTS (SELECT 1 FROM activities x WHERE x.id = ?1 AND x.lead_id <> ?2)').bind(act.id, id, act.fecha, JSON.stringify(act)),
    env.DB.prepare("UPDATE leads SET updated_at = ?1 WHERE id = ?2 AND source <> 'eliminado'").bind(new Date().toISOString(), id)
  ]);
  if (!(res[0] && res[0].meta && res[0].meta.changes)) throw httpError(404, 'Lead no encontrado');
  return { ok: true };
}
// Reasignar asesor o mover etapa en bloque (desde la pestaña Configuración)
async function bulkUpdate(env, op) {
  const field = op && op.field;
  if (field !== 'asesor' && field !== 'stage') throw httpError(400, 'Campo no permitido');
  const crmPath = { asesor: '$.crm.asesor', stage: '$.crm.etapa' }[field];
  // Una sola consulta: el valor vigente es el del sistema (patch) o, si no hay, el original del formulario
  const r = await env.DB.prepare(`UPDATE leads SET patch = json_set(patch, '$.${field}', ?1), updated_at = ?2
    WHERE source <> 'eliminado' AND COALESCE(json_extract(patch, '$.${field}'), json_extract(raw, '${crmPath}'), '') = ?3
      AND (?4 = 0 OR COALESCE(json_extract(patch, '$.status'), json_extract(raw, '$.crm.estado'), 'abierto') = 'abierto')`)
    .bind(String(op.to == null ? '' : op.to), new Date().toISOString(), String(op.from == null ? '' : op.from), op.onlyOpen ? 1 : 0).run();
  return { ok: true, cambiados: (r.meta && r.meta.changes) || 0 };
}
// Asesor para un lead nuevo: reparte en orden entre los asesores de la configuración
async function nextAdvisor(env) {
  const rows = (await env.DB.prepare("SELECT k, v FROM kv WHERE k IN ('settings', 'rr')").all()).results;
  const get = k => { const x = rows.find(r => r.k === k); return x ? parse(x.v, null) : null; };
  const settings = get('settings');
  const list = (settings && Array.isArray(settings.advisors) && settings.advisors.length) ? settings.advisors : String(env.ASESORES || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!list.length) return '';
  const n = Number(get('rr')) || 0;
  await kvSet(env, 'rr', n + 1);
  return list[n % list.length];
}

/* ============================== Normalización de formularios ============================== */
// Convierte las preguntas del formulario (Meta o TikTok) a los nombres que entiende el sistema.
// Cada regla mira la pregunta y también la respuesta: así "¿Cuentas con los documentos?" (Sí) no termina en el DNI
// ni "¿Qué tipo de préstamo necesitas?" en el monto. La pregunta original se guarda en "label" para mostrarla tal cual.
// Si tus preguntas usan otras palabras, agrégalas aquí.
const YES_NO = /^\s*(si|no|s[ií]|claro|ok)\s*[.!]*\s*$/i;
const digits = v => String(v || '').replace(/\D/g, '');
// "12 meses, 15 mil": se quita el plazo y se mira si queda una cantidad de dinero
const sinPlazo = v => String(v || '').replace(/(^|[^\d.,])(\d{1,2}\s*(a|y|o|-)\s*)?\d{1,3}\s*(d[ií]as?|semanas?|mes|meses|a[nñ]os?|cuotas?)(?![a-záéíóúñ])/gi, '$1 ');
const isMoney = x => { const v = sinPlazo(x); return /\d/.test(v) && (digits(v).length >= 3 || /\d\s*(mil|k|mill[oó]n(es)?)(?![a-záéíóúñ])/i.test(v)); };
// Preguntan sin duda por el monto, aunque además mencionen plazo, cuotas o garantía
const ASKS_AMOUNT = /(monto|importe|cantidad|cuanto)_((de|del|dinero|deseas|quieres|te|a)_)*(necesit|solicit|requier|pedir|prestamo|credito)|que_prestamo_necesitas|que_monto_(buscas|deseas|quieres|te_gustaria)(?!_pagar)/;
// Preguntas con "cuánto" que no son el monto del préstamo: plazo, cuotas, ingresos, deudas o datos y precio del bien
const NOT_MONEY = /(tiempo|hace_cuanto|^cuanto_pagas|cuota|ingreso|gana|sueldo|cuando|(debes|deudas?_(tienes|tiene|actual)|(tienes|tiene)_.*deuda)|tu_deuda|kilomet|recorrid|_km|mide|metros|area|(valor|vale|cuesta|costo|precio|tasad).*(vehiculo|auto|carro|camioneta|moto|inmueble|casa|propiedad|terreno|departamento|garantia)|(vehiculo|auto|carro|camioneta|moto|inmueble|casa|propiedad|terreno|departamento).*(valor|vale|cuesta|costo|precio|tasad))/;
const NOT_AMOUNT = { test: k => NOT_MONEY.test(k) || (/(meses|anos)/.test(k) && !/(monto|necesit|solicit|prestamo)/.test(k)) };
// Versión de las reglas. Al subirla, los leads de Meta que ya estaban se vuelven a leer una vez con las reglas nuevas
const LABELS_V = 2;
const STANDARD_KEYS = ['full_name', 'phone_number', 'email', 'dni', 'distrito', 'monto_solicitado', 'tipo_de_garantia', 'detalle_garantia'];
const FIELD_RULES = [
  { re: /^(full_?name|name|nombres?|nombres?_completos?|nombres?_y_apellidos?|apellidos?_y_nombres?)$|^((cual_es|escribe|ingresa|indica|dinos)_)?(tu|su)_nombres?(_completos?)?$|^como_te_llamas$/, to: 'full_name', ok: v => /[a-záéíóúñ]{2}/i.test(v) && !/^\s*(si|sí|no)(?![a-záéíóúñ])/i.test(v) },
  { re: /(^|_)(phone|telefono|celular|whatsapp|movil)(_|$)/, to: 'phone_number', ok: v => digits(v).length >= 7 && digits(v).length <= 15 },
  { re: /(^|_)(e_?mail|correo)(_|$)/, to: 'email', ok: v => v.indexOf('@') > 0 },
  { re: /(^|_)(dni|documento|documento_de_identidad)(_|$)/, to: 'dni', ok: v => /^\D{0,6}\d[\d\s.]{6,13}$/.test(v) && digits(v).length >= 8 && digits(v).length <= 12 },
  { re: /(^|_)(distrito|city|ciudad|zona)(_|$)|donde_(vives|resides|te_encuentras)/, to: 'distrito', ok: v => /[a-záéíóúñ]{2}/i.test(v) && !YES_NO.test(v) },
  // Pregunta por un monto con todas sus letras y respuesta con cifras: es el monto aunque también mencione la garantía
  { re: ASKS_AMOUNT, not: /(credito|prestamo)_debes(?!_(ser|tener|contar|indicar)(_|$))/, to: 'monto_solicitado', ok: isMoney },
  { re: /(monto|importe|cuanto|cantidad)/, not: NOT_AMOUNT, to: 'monto_solicitado', ok: isMoney },
  { re: /(tipo|clase).*(garantia|prestamo|credito)|(^|_)garantia$|(que|cual)_(prestamo|credito|servicio|garantia)|(^|_)servicio(_|$)/, to: 'tipo_de_garantia', ok: v => !YES_NO.test(v) && /[a-z]{3}/i.test(v) },
  { re: /(prestamo|credito|dinero)/, not: /(tiempo|plazo|cuota|ingreso|gana|sueldo|cuando|para_que|tipo|meses|anos|deuda|_debes(?!_(ser|tener|contar|indicar)(_|$)))/, to: 'monto_solicitado', ok: isMoney },
  { re: /(^|_)(detalle|vehiculo|auto|carro|camioneta|moto|placa|marca|modelo|inmueble|propiedad|casa|terreno|departamento)(_|$)/, to: 'detalle_garantia', ok: v => !YES_NO.test(v) && v.trim().length > 1 }
];
function normKey(k) { return String(k || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''); }
function normalizeFields(list) {
  const rows = (list || []).map(f => ({ label: String(f.name || ''), nk: normKey(f.name), values: (f.values || []).filter(v => v != null).map(String), name: '' }));
  const taken = new Set();
  // 1) Campos estándar de Meta con su nombre exacto; 2) preguntas propias, por reglas
  rows.forEach(r => { if (STANDARD_KEYS.indexOf(r.nk) >= 0 && !taken.has(r.nk) && String(r.values[0] || '').trim()) { r.name = r.nk; taken.add(r.nk); } });
  const val = k => { const r = rows.find(x => x.nk === k); return r ? String(r.values[0] || '').trim() : ''; };
  // Formularios que piden nombre y apellido por separado: se unen antes de mirar las demás preguntas
  const pideNombre = rows.some(r => !r.name && FIELD_RULES[0].re.test(r.nk) && FIELD_RULES[0].ok(String(r.values[0] || '')));
  const partido = !taken.has('full_name') && !pideNombre && (val('first_name') || val('last_name')) ? (val('first_name') + ' ' + val('last_name')).trim() : '';
  if (partido) taken.add('full_name');
  rows.forEach(r => {
    if (r.name) return;
    const v = String(r.values[0] || '').replace(/_/g, ' ');
    const rule = FIELD_RULES.find(x => !taken.has(x.to) && x.re.test(r.nk) && !(x.not && x.not.test(r.nk)) && x.ok(v));
    if (rule) { r.name = rule.to; taken.add(rule.to); } else r.name = r.nk;
  });
  const out = rows.map(r => ({ name: r.name, label: r.label, values: r.values }));   // label = la pregunta original del formulario
  if (partido) out.unshift({ name: 'full_name', values: [partido] });
  return out;
}
function crmForNew(origen, asesor, actividades) {
  return { etapa: 'lead', estado: 'abierto', origen, asesor: asesor || '', actividades: actividades || [] };
}

/* ============================== Meta: webhook de leads ============================== */
function metaVerify(url, env) {
  if (url.searchParams.get('hub.mode') === 'subscribe' && env.META_VERIFY_TOKEN && url.searchParams.get('hub.verify_token') === env.META_VERIFY_TOKEN)
    return new Response(url.searchParams.get('hub.challenge') || '', { status: 200 });
  return new Response('Token de verificación incorrecto', { status: 403 });
}
// Páginas de Facebook de donde llegan leads: las de META_PAGE_ID (separadas por coma) + las que se descubren
// en las cuentas publicitarias (por ejemplo, la cuenta EVOLUTION puede anunciar con otra página).
async function pageIds(env) {
  const fixed = String(env.META_PAGE_ID || '').split(/[,;\s]+/).map(x => x.trim()).filter(Boolean);
  const found = await kvGet(env, 'meta_pages_auto', []);
  return Array.from(new Set(fixed.concat(Array.isArray(found) ? found.map(String) : [])));
}
async function metaWebhook(request, env, ctx) {
  const body = await request.text();
  const sig = (request.headers.get('X-Hub-Signature-256') || '').replace(/^sha256=/, '');
  if (!env.META_APP_SECRET || !sig || !(await safeEqual(sig, await hmacHex(env.META_APP_SECRET, body)))) return new Response('Firma inválida', { status: 401 });
  const data = parse(body, {});
  if (data.object === 'whatsapp_business_account') { ctx.waitUntil(waWebhook(env, data).catch(e => logError(env, 'whatsapp-webhook', e))); return new Response('EVENT_RECEIVED', { status: 200 }); }
  if ((data.object === 'page' || data.object === 'instagram') && (data.entry || []).some(e => (Array.isArray(e.messaging) && e.messaging.length) || (Array.isArray(e.standby) && e.standby.length)))
    ctx.waitUntil(msWebhook(env, data).catch(e => logError(env, 'mensajes-webhook', e)));
  if (data.object === 'instagram') return new Response('EVENT_RECEIVED', { status: 200 });
  const items = [];
  (data.entry || []).forEach(e => (e.changes || []).forEach(c => {
    if (c.field === 'leadgen' && c.value && c.value.leadgen_id) items.push({ id: String(c.value.leadgen_id), page: String(c.value.page_id || e.id || '') });
  }));
  // Se responde de inmediato a Meta y el lead se procesa después
  ctx.waitUntil((async () => { for (const it of items) { try { await metaImportLead(env, it.id, null, it.page); } catch (e) { await logError(env, 'meta-lead ' + it.id, e); } } })());
  return new Response('EVENT_RECEIVED', { status: 200 });
}
async function metaImportLead(env, leadId, preloaded, pageId) {
  const exists = await env.DB.prepare('SELECT 1 FROM leads WHERE id = ?1').bind(leadId).first();
  if (exists) return false;
  let lead = preloaded;
  if (!lead) {
    const token = await metaPageToken(env, pageId);
    try { lead = await graph(env, '/' + leadId, { fields: LEAD_FIELDS_FULL }, token); }
    catch (e) { lead = await graph(env, '/' + leadId, { fields: LEAD_FIELDS_BASIC }, token); }
  }
  // Nombres de campaña/conjunto/anuncio desde las entidades copiadas, si el lead no los trae (una consulta)
  if (lead.ad_id && (!lead.campaign_id || !lead.campaign_name || !lead.ad_name)) {
    const ad = await entityRow(env, 'meta', 'ad', String(lead.ad_id));
    if (ad) {
      lead.adset_id = lead.adset_id || ad.adset_id; lead.campaign_id = lead.campaign_id || ad.campaign_id; lead.ad_name = lead.ad_name || ad.name;
      const rows = (await env.DB.prepare("SELECT kind, row FROM entities WHERE platform = 'meta' AND ((kind = 'adset' AND id = ?1) OR (kind = 'campaign' AND id = ?2))").bind(str(lead.adset_id), str(lead.campaign_id)).all()).results;
      rows.forEach(x => { const e = parse(x.row, {}); if (x.kind === 'adset') lead.adset_name = lead.adset_name || e.name; else lead.campaign_name = lead.campaign_name || e.name; });
    }
  }
  const raw = {
    id: String(lead.id || leadId), created_time: toIso(lead.created_time) || new Date().toISOString(),
    campaign_id: str(lead.campaign_id), campaign_name: str(lead.campaign_name), adset_id: str(lead.adset_id), adset_name: str(lead.adset_name),
    ad_id: str(lead.ad_id), ad_name: str(lead.ad_name), form_id: str(lead.form_id), platform: str(lead.platform) || 'fb', is_organic: !!lead.is_organic,
    page_id: str(pageId), field_data: normalizeFields(lead.field_data || []), labels: LABELS_V,
    crm: crmForNew(lead.is_organic ? 'Meta · Orgánico' : 'Meta · Formulario', await nextAdvisor(env))
  };
  const ok = await insertLead(env, raw, 'meta');
  if (ok) await waWelcome(env, raw);
  return ok;
}
// Respaldo y recuperación: revisa los formularios de todas las páginas por tandas de 20.
// "inicio" indica desde qué formulario seguir; la respuesta trae "siguiente" mientras queden formularios.
// Guarda los leads nuevos en bloque (pocas consultas a la base, para el plan gratuito).
const POLL_CHUNK = 20;
async function metaPollLeads(env, days, inicio, opts) {
  opts = opts || {};
  const pages = await pageIds(env);
  if (!pages.length || !env.META_SYSTEM_TOKEN) return { ok: false, error: 'Falta META_PAGE_ID o META_SYSTEM_TOKEN' };
  const since = Math.floor(Date.now() / 1000) - Math.max(1, days || 2) * 86400;
  const filtering = JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: since }]);
  // Lista de formularios activos de todas las páginas (con su página)
  const all = [], errores = [];
  for (const pid of pages) {
    try {
      const token = await metaPageToken(env, pid);
      const forms = await graphAll(env, '/' + pid + '/leadgen_forms', { fields: 'id,name,status', limit: 100 }, token, 5);
      forms.filter(x => !x.status || x.status === 'ACTIVE').forEach(f => all.push({ id: String(f.id), page: pid, token }));
    } catch (e) { errores.push({ pagina: pid, error: e.message }); await logError(env, 'meta-forms ' + pid, e); }
  }
  let from = Math.max(0, Number(inicio) || 0); if (from >= all.length) from = 0;
  const chunk = all.slice(from, from + POLL_CHUNK);
  const found = [];
  for (const f of chunk) {
    try {
      let leads;
      try { leads = await graphAll(env, '/' + f.id + '/leads', { fields: LEAD_FIELDS_FULL, filtering, limit: 200 }, f.token, 5); }
      catch (e) { leads = await graphAll(env, '/' + f.id + '/leads', { fields: LEAD_FIELDS_BASIC, filtering, limit: 200 }, f.token, 5); }
      leads.forEach(l => found.push({ lead: l, page: f.page }));
    } catch (e) { errores.push({ formulario: f.id, error: e.message }); }
  }
  const nuevos = await importMetaLeadsBulk(env, found);
  const next = from + POLL_CHUNK < all.length ? from + POLL_CHUNK : null;
  if (!opts.silent) await kvSet(env, 'meta_last_poll_at', new Date().toISOString());
  const out = { ok: true, formularios: all.length, revisados: (from + 1) + '–' + (from + chunk.length), encontrados: found.length, nuevos, siguiente: next };
  if (errores.length) out.errores = errores.slice(0, 5);
  return out;
}
// Cron: cada 15 min revisa la siguiente tanda de formularios (ventana de 2 días, así ninguno se queda sin revisar)
async function metaPollCron(env) {
  const off = Number(await kvGet(env, 'meta_poll_offset', 0)) || 0;
  const r = await metaPollLeads(env, 2, off);
  if (r.ok) await kvSet(env, 'meta_poll_offset', r.siguiente || 0);
  return r;
}
// Guarda muchos leads de Meta con 4-5 consultas en total, sin importar cuántos sean
async function importMetaLeadsBulk(env, items) {
  if (!items.length) return 0;
  const ids = Array.from(new Set(items.map(x => String(x.lead.id))));
  const ya = (await env.DB.prepare("SELECT id, source <> 'eliminado' AND COALESCE(json_extract(raw, '$.labels'), 0) < " + LABELS_V + ' AS pend FROM leads WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(ids)).all()).results;
  const have = new Set(ya.map(r => String(r.id))), pend = new Set(ya.filter(r => r.pend).map(r => String(r.id)));
  const seen = new Set();
  // Leads que ya estaban: se completan las preguntas originales y se vuelven a ubicar con las reglas vigentes
  // (una sola consulta y una sola vez por lead; los cambios del sistema no se tocan)
  const upd = []; const seenU = new Set();
  items.forEach(x => { const id = String(x.lead.id); if (pend.has(id) && seenU.size < 200 && !seenU.has(id) && (x.lead.field_data || []).length) { seenU.add(id); upd.push({ id, fd: normalizeFields(x.lead.field_data) }); } });
  if (upd.length) await env.DB.prepare(`UPDATE leads SET raw = json_set(raw, '$.field_data', json((SELECT json_extract(j.value, '$.fd') FROM json_each(?1) j WHERE json_extract(j.value, '$.id') = leads.id)), '$.labels', ${LABELS_V}), updated_at = ?2
    WHERE source <> 'eliminado' AND id IN (SELECT json_extract(value, '$.id') FROM json_each(?1)) AND COALESCE(json_extract(raw, '$.labels'), 0) < ${LABELS_V}`).bind(JSON.stringify(upd), new Date().toISOString()).run();
  const fresh = items.filter(x => { const id = String(x.lead.id); if (have.has(id) || seen.has(id)) return false; seen.add(id); return true; })
    .sort((a, b) => String(a.lead.created_time).localeCompare(String(b.lead.created_time)));
  if (!fresh.length) return 0;
  // Nombres de campaña / conjunto / anuncio desde las entidades copiadas (una consulta)
  const entIds = new Set(); fresh.forEach(x => ['ad_id', 'adset_id', 'campaign_id'].forEach(k => { if (x.lead[k]) entIds.add(String(x.lead[k])); }));
  const ents = {};
  if (entIds.size) (await env.DB.prepare("SELECT kind, id, row FROM entities WHERE platform = 'meta' AND id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(Array.from(entIds))).all()).results
    .forEach(r => { ents[r.kind + ':' + r.id] = parse(r.row, {}); });
  // Asesores por turno (una lectura y una escritura)
  const kvRows = (await env.DB.prepare("SELECT k, v FROM kv WHERE k IN ('settings', 'rr')").all()).results;
  const getKv = k => { const x = kvRows.find(r => r.k === k); return x ? parse(x.v, null) : null; };
  const settings = getKv('settings');
  const advisors = (settings && Array.isArray(settings.advisors) && settings.advisors.length) ? settings.advisors : String(env.ASESORES || '').split(',').map(x => x.trim()).filter(Boolean);
  let rr = Number(getKv('rr')) || 0;
  const now = new Date().toISOString();
  const rows = fresh.map(({ lead, page }) => {
    const ad = lead.ad_id ? ents['ad:' + lead.ad_id] : null;
    const adsetId = str(lead.adset_id || (ad && ad.adset_id)), campId = str(lead.campaign_id || (ad && ad.campaign_id));
    const raw = {
      id: String(lead.id), created_time: toIso(lead.created_time) || now,
      campaign_id: campId, campaign_name: str(lead.campaign_name || (ents['campaign:' + campId] || {}).name),
      adset_id: adsetId, adset_name: str(lead.adset_name || (ents['adset:' + adsetId] || {}).name),
      ad_id: str(lead.ad_id), ad_name: str(lead.ad_name || (ad && ad.name)), form_id: str(lead.form_id), platform: str(lead.platform) || 'fb', is_organic: !!lead.is_organic,
      page_id: str(page), field_data: normalizeFields(lead.field_data || []), labels: LABELS_V,
      crm: crmForNew(lead.is_organic ? 'Meta · Orgánico' : 'Meta · Formulario', advisors.length ? advisors[(rr++) % advisors.length] : '')
    };
    return { id: raw.id, created_time: raw.created_time, raw: JSON.stringify(raw), _raw: raw };
  });
  const res = await env.DB.prepare("INSERT OR IGNORE INTO leads (id, created_time, source, raw, patch, updated_at) SELECT json_extract(value, '$.id'), json_extract(value, '$.created_time'), 'meta', json_extract(value, '$.raw'), '{}', ?2 FROM json_each(?1)")
    .bind(JSON.stringify(rows.map(({ _raw, ...x }) => x)), now).run();
  if (advisors.length) await kvSet(env, 'rr', rr);
  // Bienvenida por WhatsApp solo a los leads recientes (máx. 8 por vuelta, para el plan gratuito)
  let sent = 0;
  for (const r of rows) { if (sent >= 8) break; if (await waWelcome(env, r._raw)) sent++; }
  return (res.meta && res.meta.changes) || 0;
}
async function metaPageToken(env, pageId) {
  const pid = String(pageId || (await pageIds(env))[0] || '');
  if (!pid) return env.META_SYSTEM_TOKEN;
  const key = 'meta_page_token_' + pid;
  const cached = await kvGet(env, key, null);
  if (cached && cached.exp > Date.now()) return cached.token;
  try {
    const r = await graph(env, '/' + pid, { fields: 'access_token' }, env.META_SYSTEM_TOKEN);
    if (r.access_token) { await kvSet(env, key, { token: r.access_token, exp: Date.now() + 12 * 3600e3 }); return r.access_token; }
  } catch (e) { await logError(env, 'meta-page-token ' + pid, e); }
  return env.META_SYSTEM_TOKEN;
}
// Busca las páginas que usan las cuentas publicitarias, revisa el acceso y conecta las que se pueda
async function metaSubscribe(env) {
  const fixed = String(env.META_PAGE_ID || '').split(/[,;\s]+/).map(x => x.trim()).filter(Boolean);
  const found = new Map();
  fixed.forEach(id => found.set(id, { origen: 'META_PAGE_ID' }));
  for (const acc of adAccounts(env)) {
    try {
      const pp = await graph(env, '/act_' + acc + '/promote_pages', { fields: 'id,name', limit: 50 }, env.META_SYSTEM_TOKEN);
      (pp.data || []).forEach(p => { if (!found.has(String(p.id))) found.set(String(p.id), { origen: 'cuenta ' + acc, nombre: p.name }); });
    } catch (e) { await logError(env, 'meta-promote-pages ' + acc, e); }
    try {
      const ads = await graph(env, '/act_' + acc + '/ads', { fields: 'creative{object_story_spec{page_id},actor_id}', limit: 100,
        filtering: JSON.stringify([{ field: 'effective_status', operator: 'IN', value: ['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED', 'IN_PROCESS', 'WITH_ISSUES'] }]) }, env.META_SYSTEM_TOKEN);
      (ads.data || []).forEach(a => {
        const c = a.creative || {}, pid = String((c.object_story_spec && c.object_story_spec.page_id) || c.actor_id || '');
        if (pid && !found.has(pid)) found.set(pid, { origen: 'anuncios de la cuenta ' + acc });
      });
    } catch (e) { await logError(env, 'meta-ads-pages ' + acc, e); }
  }
  const paginas = [], ok = [];
  for (const [pid, info] of found) {
    const row = { id: pid, nombre: info.nombre || '', encontrada_en: info.origen };
    try {
      const pg = await graph(env, '/' + pid, { fields: 'name,access_token' }, env.META_SYSTEM_TOKEN);
      row.nombre = pg.name || row.nombre;
      if (!pg.access_token) throw new Error('sin acceso');
      await kvSet(env, 'meta_page_token_' + pid, { token: pg.access_token, exp: Date.now() + 12 * 3600e3 });
      let r;
      let subTok = pg.access_token;
      if (env.MSG_TOKEN) { try { subTok = await msPageToken(env, pid); } catch (e3) { /* sin acceso con el token de mensajes: se usa el principal */ } }
      try { r = await graphPost(env, '/' + pid + '/subscribed_apps', { subscribed_fields: 'leadgen,messages,message_echoes' }, subTok); row.mensajes = !!r.success; }
      catch (e2) {
        r = await graphPost(env, '/' + pid + '/subscribed_apps', { subscribed_fields: 'leadgen' }, pg.access_token);
        row.mensajes = false; row.aviso_mensajes = 'Formularios conectados, pero Messenger no: ' + e2.message;
      }
      row.conectada = !!r.success; if (r.success) ok.push(pid);
    } catch (e) {
      row.conectada = false;
      row.que_hacer = 'El usuario del sistema evolution-crm no tiene acceso a esta página. En Meta Business: Usuarios del sistema → evolution-crm → Asignar activos → Páginas → "' + (row.nombre || pid) + '" con control total. Si la página es de otro portafolio (por ejemplo, Colombia), primero hay que compartirla con el portafolio Prestamos Evolution.';
    }
    paginas.push(row);
  }
  await kvSet(env, 'meta_pages_auto', ok.filter(id => fixed.indexOf(id) < 0));
  return { ok: ok.length > 0, paginas_conectadas: ok.length, paginas };
}
async function metaTest(env) {
  const pages = await pageIds(env);
  const out = { token: !!env.META_SYSTEM_TOKEN, cuentas: adAccounts(env), paginas: pages };
  const aviso = tokenWarning(env.META_SYSTEM_TOKEN); if (aviso) out.aviso_token = aviso;
  try { out.usuario = await graph(env, '/me', { fields: 'id,name' }, env.META_SYSTEM_TOKEN); } catch (e) { out.error_token = e.message; }
  out.cuentas_publicitarias = [];
  for (const id of adAccounts(env)) {
    try { const a = await graph(env, '/act_' + id, { fields: 'name,currency,account_status,timezone_name' }, env.META_SYSTEM_TOKEN); a.tipo_cambio_a_soles = fxRate(env, a.currency); out.cuentas_publicitarias.push(a); }
    catch (e) { out.cuentas_publicitarias.push({ id, error: e.message }); }
  }
  out.formularios = [];
  for (const pid of pages.slice(0, 5)) {
    try { const t = await metaPageToken(env, pid); const f = (await graph(env, '/' + pid + '/leadgen_forms', { fields: 'id,name,status', limit: 25 }, t)).data || []; out.formularios.push({ pagina: pid, total: f.length, formularios: f.map(x => x.name + (x.status && x.status !== 'ACTIVE' ? ' (' + x.status + ')' : '')) }); }
    catch (e) { out.formularios.push({ pagina: pid, error: e.message }); }
  }
  return out;
}

/* ============================== WhatsApp (Cloud API) ==============================
   - Mensajes que llegan al número de WhatsApp → lead nuevo (WA · Orgánico, o WA · Campaña si vino de un anuncio)
     o se agregan al historial del lead que ya tiene ese celular.
   - Bienvenida automática (plantilla aprobada) a los leads de campaña que llegan con celular.
   - Respuestas desde la ficha del lead (solo dentro de las 24 h desde el último mensaje del cliente). */
function waToken(env) { return env.WA_TOKEN || env.META_SYSTEM_TOKEN; }
function waReady(env) { return !!(env.WA_PHONE_ID && waToken(env)); }
function last9(s) { return String(s || '').replace(/\D/g, '').slice(-9); }
function waTo(phone) { let d = String(phone || '').replace(/\D/g, ''); if (d.length === 9) d = '51' + d; return d; }
async function waPost(env, payload) {
  const token = waToken(env);
  let u = GRAPH + '/' + (env.GRAPH_VERSION || 'v26.0') + '/' + env.WA_PHONE_ID + '/messages';
  if (env.META_APP_SECRET) u += '?appsecret_proof=' + await hmacHex(env.META_APP_SECRET, token);
  return graphFetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(Object.assign({ messaging_product: 'whatsapp' }, payload)) });
}
async function addSysActivity(env, leadId, act) {
  const now = new Date().toISOString();
  const clean = {}; Object.keys(act || {}).forEach(k => { if (act[k] !== undefined) clean[k] = act[k]; });
  const a = Object.assign({ id: 'A' + crypto.randomUUID().replace(/-/g, '').slice(0, 14), fecha: now, asesor: '', resultado: '', nota: '' }, clean);
  const res = await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO activities (id, lead_id, at, data) VALUES (?1, ?2, ?3, ?4)').bind(a.id, leadId, a.fecha, JSON.stringify(a)),
    env.DB.prepare('UPDATE leads SET updated_at = ?1 WHERE id = ?2').bind(now, leadId)
  ]);
  return res[0] && res[0].meta && res[0].meta.changes ? a : null;
}
function fieldOf(raw, name) { const f = (raw.field_data || []).find(x => x.name === name); return f && f.values && f.values[0] ? String(f.values[0]) : ''; }
function serviceText(raw) {
  const t = normKey(fieldOf(raw, 'tipo_de_garantia') + ' ' + (raw.campaign_name || '') + ' ' + (raw.ad_name || ''));
  if (/vehic|auto|carro|moto|prenda/.test(t)) return 'préstamo con garantía vehicular';
  if (/inmueb|hipotec|casa|propiedad|terreno/.test(t)) return 'préstamo con garantía hipotecaria';
  return 'préstamo';
}
// Bienvenida automática: solo leads de campaña, con celular, que llegaron hace menos de 24 h
async function waWelcome(env, raw) {
  try {
    if (!waReady(env) || !env.WA_TEMPLATE || raw.is_organic) return false;
    const phone = fieldOf(raw, 'phone_number'); if (last9(phone).length < 9) return false;
    if (Date.now() - Date.parse(raw.created_time) > 24 * 3600e3) return false;
    const nombre = (fieldOf(raw, 'full_name').trim().split(/\s+/)[0] || 'Hola').replace(/[<>]/g, '').slice(0, 40);
    const params = String(env.WA_TEMPLATE_PARAMS || 'nombre,servicio').split(',').map(x => x.trim()).filter(Boolean)
      .map(k => ({ type: 'text', text: k === 'nombre' ? nombre : k === 'servicio' ? serviceText(raw) : '' }));
    const template = { name: env.WA_TEMPLATE, language: { code: env.WA_TEMPLATE_LANG || 'es' } };
    if (params.length) template.components = [{ type: 'body', parameters: params }];
    const r = await waPost(env, { to: waTo(phone), type: 'template', template });
    const mid = r.messages && r.messages[0] && r.messages[0].id;
    await addSysActivity(env, raw.id, { id: mid ? 'wa_' + mid : undefined, tipo: 'wa_auto', resultado: 'Bienvenida automática enviada', nota: 'Plantilla "' + env.WA_TEMPLATE + '" a ' + waTo(phone) });
    return true;
  } catch (e) {
    await logError(env, 'whatsapp-bienvenida ' + raw.id, e);
    await addSysActivity(env, raw.id, { tipo: 'nota', resultado: 'No se pudo enviar la bienvenida por WhatsApp', nota: redact(e.message).slice(0, 300) }).catch(() => {});
    return false;
  }
}
async function waFindLead(env, wa) {
  return env.DB.prepare(`SELECT id FROM leads WHERE source <> 'eliminado' AND (json_extract(raw, '$.wa_id') = ?1 OR substr(json_extract(patch, '$.celular'), -9) = ?2
    OR EXISTS (SELECT 1 FROM json_each(json_extract(raw, '$.field_data')) f WHERE json_extract(f.value, '$.name') = 'phone_number'
      AND substr(replace(replace(replace(json_extract(f.value, '$.values[0]'), ' ', ''), '+', ''), '-', ''), -9) = ?2))
    ORDER BY created_time DESC LIMIT 1`).bind(String(wa), last9(wa)).first();
}
function waText(m) {
  if (m.text && m.text.body) return m.text.body;
  if (m.button && m.button.text) return m.button.text;
  if (m.interactive) { const i = m.interactive; return (i.button_reply && i.button_reply.title) || (i.list_reply && i.list_reply.title) || '[respuesta]'; }
  const tipos = { image: '📷 Imagen', audio: '🎤 Audio', video: '🎬 Video', document: '📄 Documento', sticker: 'Sticker', location: '📍 Ubicación', contacts: '👤 Contacto', reaction: 'Reacción' };
  const cap = m[m.type] && m[m.type].caption ? ': ' + m[m.type].caption : '';
  return '[' + (tipos[m.type] || m.type || 'mensaje') + cap + ']';
}
async function waWebhook(env, data) {
  for (const e of data.entry || []) for (const c of e.changes || []) {
    if (c.field !== 'messages' || !c.value) continue;
    const v = c.value;
    if (env.WA_PHONE_ID && v.metadata && v.metadata.phone_number_id && String(v.metadata.phone_number_id) !== String(env.WA_PHONE_ID)) continue;
    for (const st of v.statuses || []) { try { await waStatus(env, st); } catch (e) { await logError(env, 'whatsapp-estado', e); } }
    for (const m of v.messages || []) {
      const from = String(m.from || ''); if (!from) continue;
      const contact = (v.contacts || []).find(x => String(x.wa_id) === from) || (v.contacts || [])[0] || {};
      const name = (contact.profile && contact.profile.name) || '';
      const when = m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : new Date().toISOString();
      let row = await waFindLead(env, from);
      let leadId = row && row.id;
      if (!leadId) {
        const ref = m.referral || null, adId = ref && ref.source_type === 'ad' ? str(ref.source_id) : '';
        let adset = '', camp = '', adName = '', adsetName = '', campName = '';
        if (adId) {
          const ad = await entityRow(env, 'meta', 'ad', adId);
          if (ad) { adset = str(ad.adset_id); camp = str(ad.campaign_id); adName = str(ad.name); const cm = camp ? await entityRow(env, 'meta', 'campaign', camp) : null; campName = cm ? str(cm.name) : ''; const as = adset ? await entityRow(env, 'meta', 'adset', adset) : null; adsetName = as ? str(as.name) : ''; }
        }
        const raw = {
          id: 'wa_' + from, created_time: when, platform: 'whatsapp', is_organic: !adId, wa_id: from,
          ad_id: adId, ad_name: adName || str(ref && ref.headline), adset_id: adset, adset_name: adsetName, campaign_id: camp, campaign_name: campName,
          field_data: [{ name: 'full_name', values: [name || ('WhatsApp +' + from)] }, { name: 'phone_number', values: ['+' + from] }],
          crm: crmForNew(adId ? 'WhatsApp · Anuncio' : 'WhatsApp directo', await nextAdvisor(env))
        };
        leadId = await insertOrReuse(env, raw, 'whatsapp');
      }
      await addSysActivity(env, leadId, { id: 'wa_' + m.id, fecha: when, tipo: 'wa_in', resultado: 'Mensaje recibido' + (name ? ' de ' + name : ''), nota: waText(m).slice(0, 2000) });
    }
  }
}
// Estado de un mensaje enviado: entregado, leído o no entregado. Se guarda en el historial del lead para que el asesor lo vea.
async function waStatus(env, st) {
  const estado = { delivered: 'entregado', read: 'leido', failed: 'fallido' }[st.status];
  if (!estado || !st.id) return;
  const err = (st.errors || [])[0] || {}, motivo = estado === 'fallido' ? redact(err.title || err.message || 'Mensaje no entregado').slice(0, 200) : '';
  if (estado === 'fallido') await logError(env, 'whatsapp-envio', new Error(motivo));
  const actId = 'wa_' + st.id;
  // "leído" no vuelve a "entregado" si los avisos llegan en desorden
  // Si el aviso llega antes de que el mensaje termine de guardarse, se espera un momento y se intenta una vez más
  if (estado === 'fallido' && !(await env.DB.prepare('SELECT id FROM activities WHERE id = ?1').bind(actId).first())) await sleep(1500);
  const r = await env.DB.prepare("UPDATE activities SET data = json_set(data, '$.estado', ?2, '$.error', ?3) WHERE id = ?1 AND COALESCE(json_extract(data, '$.estado'), '') NOT IN (?2, 'leido')")
    .bind(actId, estado, motivo).run();
  if (r.meta && r.meta.changes) await env.DB.prepare('UPDATE leads SET updated_at = ?1 WHERE id = (SELECT lead_id FROM activities WHERE id = ?2)').bind(new Date().toISOString(), actId).run();
}
async function leadPhone(env, id) {
  const r = await env.DB.prepare("SELECT raw, patch FROM leads WHERE id = ?1 AND source <> 'eliminado'").bind(id).first();
  if (!r) throw httpError(404, 'Lead no encontrado');
  const raw = parse(r.raw, {}), patch = parse(r.patch, {});
  return { raw, phone: (patch && patch.celular) || raw.wa_id || fieldOf(raw, 'phone_number') };
}
// Respuesta desde la ficha del lead
async function waReply(env, id, body, user) {
  if (!waReady(env)) throw httpError(400, 'WhatsApp no está configurado (falta WA_PHONE_ID).');
  const { raw, phone } = await leadPhone(env, id);
  if (last9(phone).length < 9) throw httpError(400, 'El lead no tiene un celular válido.');
  if (body && body.plantilla) {
    if (!env.WA_TEMPLATE) throw httpError(400, 'Falta la plantilla de bienvenida (WA_TEMPLATE).');
    const copy = Object.assign({}, raw, { is_organic: false, created_time: new Date().toISOString() });
    if (!(await waWelcome(env, copy))) throw httpError(502, 'No se pudo enviar la plantilla. Revisa los errores en Conexiones → Ver estado.');
    return { ok: true };
  }
  const texto = String((body && body.texto) || '').trim().slice(0, 4000);
  if (!texto) throw httpError(400, 'Escribe el mensaje.');
  const lastIn = await env.DB.prepare("SELECT MAX(at) AS t FROM activities WHERE lead_id = ?1 AND json_extract(data, '$.tipo') = 'wa_in'").bind(id).first();
  if (!lastIn || !lastIn.t || Date.now() - Date.parse(lastIn.t) > 24 * 3600e3)
    throw httpError(409, 'WhatsApp solo permite escribir libremente hasta 24 h después del último mensaje del cliente. Envía la plantilla de bienvenida para reabrir la conversación.');
  const r = await waPost(env, { to: waTo(phone), type: 'text', text: { body: texto, preview_url: false } });
  const mid = r.messages && r.messages[0] && r.messages[0].id;
  const a = await addSysActivity(env, id, { id: mid ? 'wa_' + mid : undefined, tipo: 'wa_out', asesor: String(user || ''), resultado: 'Mensaje enviado por WhatsApp', nota: texto });
  return { ok: true, actividad: a };
}
async function waTest(env) {
  const out = { configurado: waReady(env), numero: env.WA_PHONE_ID || null, cuenta_whatsapp: env.WA_WABA_ID || null, plantilla: env.WA_TEMPLATE || null };
  if (!waReady(env)) { out.que_hacer = 'Agrega la variable WA_PHONE_ID (identificador del número) en Cloudflare.'; return out; }
  out.token_usado = env.WA_TOKEN ? 'WA_TOKEN' : 'META_SYSTEM_TOKEN';
  try { const me = await graph(env, '/me', { fields: 'id,name' }, waToken(env)); out.usuario_token = me.name + ' (' + me.id + ')'; } catch (e) { out.error_usuario_token = e.message; }
  try { out.permisos_token = ((await graph(env, '/me/permissions', {}, waToken(env))).data || []).filter(p => p.status === 'granted').map(p => p.permission); } catch (e) { out.error_permisos = e.message; }
  try { out.datos_numero = await graph(env, '/' + env.WA_PHONE_ID, { fields: 'display_phone_number,verified_name,name_status,quality_rating,code_verification_status,platform_type' }, waToken(env)); }
  catch (e) { out.error_numero = e.message; }
  if (env.WA_WABA_ID) {
    try { const w = await graph(env, '/' + env.WA_WABA_ID, { fields: 'name,owner_business_info,on_behalf_of_business_info' }, waToken(env)); out.cuenta_datos = { nombre: w.name, dueno: w.owner_business_info && w.owner_business_info.name, en_nombre_de: w.on_behalf_of_business_info && w.on_behalf_of_business_info.name }; } catch (e) { out.error_cuenta = e.message; }
    try { out.plantillas = ((await graph(env, '/' + env.WA_WABA_ID + '/message_templates', { fields: 'name,status,category,language', limit: 50 }, waToken(env))).data || []).map(t => t.name + ' · ' + t.language + ' · ' + t.category + ' · ' + t.status); }
    catch (e) { out.error_plantillas = e.message; }
    try { out.apps_suscritas = ((await graph(env, '/' + env.WA_WABA_ID + '/subscribed_apps', {}, waToken(env))).data || []).map(a => (a.whatsapp_business_api_data && a.whatsapp_business_api_data.name) || a.name || 'app'); }
    catch (e) { out.error_suscripcion = e.message; }
  } else out.aviso = 'Agrega WA_WABA_ID para ver las plantillas y conectar los mensajes entrantes.';
  return out;
}
async function waSubscribe(env) {
  if (!env.WA_WABA_ID) return { ok: false, error: 'Falta la variable WA_WABA_ID (identificador de la cuenta de WhatsApp Business).' };
  const r = await graphPost(env, '/' + env.WA_WABA_ID + '/subscribed_apps', {}, waToken(env));
  return { ok: !!r.success, respuesta: r };
}
// Activación del número en la API de la nube: pedir código → verificar código → registrar con PIN de 6 dígitos.
async function waNumberStep(env, step, params) {
  if (!env.WA_PHONE_ID) return { ok: false, error: 'Falta la variable WA_PHONE_ID en Cloudflare.' };
  if (step === 'verify_code' && params.code.length !== 6) return { ok: false, error: 'Escribe el código de 6 dígitos que llegó al chip.' };
  if (step === 'register' && params.pin.length !== 6) return { ok: false, error: 'Escribe un PIN de 6 dígitos (créalo tú y guárdalo).' };
  const r = await graphPost(env, '/' + env.WA_PHONE_ID + '/' + step, params, waToken(env));
  const next = { request_code: 'Revisa el chip y escribe el código en "Verificar código".', verify_code: 'Número verificado. Ahora crea un PIN de 6 dígitos y pulsa "Activar número".', register: 'Número activo en la API. Pulsa "Conectar WhatsApp" y luego "Probar WhatsApp".', deregister: 'Número desvinculado. Ahora escribe tu PIN y pulsa "3. Activar número" para registrarlo en esta app.' };
  return { ok: !!(r && r.success !== false), paso: step, siguiente: next[step], respuesta: r };
}
async function waTestSend(env, celular) {
  if (last9(celular).length < 9) return { ok: false, error: 'Escribe un celular de 9 dígitos.' };
  if (!waReady(env) || !env.WA_TEMPLATE) return { ok: false, error: 'Faltan WA_PHONE_ID o WA_TEMPLATE.' };
  const raw = { id: 'prueba', created_time: new Date().toISOString(), campaign_name: 'vehicular', field_data: [{ name: 'full_name', values: ['Prueba'] }, { name: 'phone_number', values: [celular] }] };
  const nombre = 'Prueba';
  const params = String(env.WA_TEMPLATE_PARAMS || 'nombre,servicio').split(',').map(x => x.trim()).filter(Boolean).map(k => ({ type: 'text', text: k === 'nombre' ? nombre : k === 'servicio' ? serviceText(raw) : '' }));
  const template = { name: env.WA_TEMPLATE, language: { code: env.WA_TEMPLATE_LANG || 'es' } };
  if (params.length) template.components = [{ type: 'body', parameters: params }];
  const r = await waPost(env, { to: waTo(celular), type: 'template', template });
  return { ok: true, enviado_a: waTo(celular), respuesta: r };
}

/* ============================== Meta: métricas ============================== */
async function metaSyncEntities(env) {
  const t = env.META_SYSTEM_TOKEN, out = {};
  for (const id of adAccounts(env)) {
    const act = '/act_' + id;
    try {
    const camps = await graphAll(env, act + '/campaigns', { fields: 'id,name,effective_status,objective,daily_budget', limit: 500 }, t, 10);
    const sets = await graphAll(env, act + '/adsets', { fields: 'id,name,campaign_id,effective_status', limit: 500 }, t, 10);
    const ads = await graphAll(env, act + '/ads', { fields: 'id,name,adset_id,campaign_id,effective_status', limit: 500 }, t, 10);
    await saveEntities(env, 'meta', 'campaign', camps.map(c => Object.assign(c, { account_id: id })));
    await saveEntities(env, 'meta', 'adset', sets);
    await saveEntities(env, 'meta', 'ad', ads);
    out[id] = { campanas: camps.length, conjuntos: sets.length, anuncios: ads.length };
    } catch (e) { out[id] = { error: e.message }; await logError(env, 'meta-campañas cuenta ' + id, e); }
  }
  return out;
}
async function metaSyncInsights(env, since, until) {
  const out = {};
  for (const id of adAccounts(env)) {
    try {   // si una cuenta falla (sin permiso, bloqueada…), las demás se copian igual
    // moneda de la cuenta (se guarda para no consultarla cada vez)
    let cur = await kvGet(env, 'meta_currency_' + id, null);
    if (!cur) { const a = await graph(env, '/act_' + id, { fields: 'currency' }, env.META_SYSTEM_TOKEN); cur = a.currency || 'PEN'; await kvSet(env, 'meta_currency_' + id, cur); }
    const rate = fxRate(env, cur);
    if (rate == null) { out[id] = { omitida: true, moneda: cur, aviso: 'Define TIPO_CAMBIO para ' + cur + ' (por ejemplo "' + cur + ':0.001")' }; await logError(env, 'moneda ' + id, new Error('La cuenta ' + id + ' está en ' + cur + ': falta TIPO_CAMBIO')); continue; }
    const rows = await graphAll(env, '/act_' + id + '/insights', {
      level: 'ad', time_increment: 1, fields: INSIGHT_FIELDS, limit: 500,
      time_range: JSON.stringify({ since, until }),
      use_unified_attribution_setting: 'true'   // misma atribución que el Administrador de anuncios
    }, env.META_SYSTEM_TOKEN, 20);
    await saveInsights(env, 'meta', rows.map(r => ({ date_start: r.date_start, campaign_id: r.campaign_id, campaign_name: r.campaign_name, adset_id: r.adset_id, adset_name: r.adset_name,
      ad_id: r.ad_id, ad_name: r.ad_name, spend: (Number(r.spend || 0) * rate).toFixed(2), spend_original: r.spend || '0', currency: cur, account_id: id,
      impressions: r.impressions || '0', reach: r.reach || '0', inline_link_clicks: r.inline_link_clicks || '0', actions: r.actions || [] })));
    out[id] = { filas: rows.length, moneda: cur, desde: since, hasta: until };
    } catch (e) { out[id] = { error: e.message }; await logError(env, 'meta-métricas cuenta ' + id, e); }
  }
  return out;
}

/* ============================== TikTok ============================== */
async function tiktokToken(env) { return env.TIKTOK_ACCESS_TOKEN || (await kvGet(env, 'tiktok_token', null)) || null; }
async function tiktokOAuth(url, env) {
  const code = url.searchParams.get('auth_code') || url.searchParams.get('code');
  if (!code) return html(adminPage('TikTok no envió el código de autorización.'));
  const r = await tt(env, '/oauth2/access_token/', { method: 'POST', body: { app_id: env.TIKTOK_APP_ID, secret: env.TIKTOK_SECRET, auth_code: code } }, null);
  await kvSet(env, 'tiktok_token', r.access_token);
  await kvSet(env, 'tiktok_advertisers', r.advertiser_ids || []);
  return html(adminPage('TikTok conectado. Cuentas publicitarias autorizadas: ' + (r.advertiser_ids || []).join(', ') + '. Ahora pulsa «Suscribir leads de TikTok».'));
}
async function tiktokSubscribe(env, origin) {
  const token = await tiktokToken(env);
  if (!token) return { ok: false, error: 'Primero conecta TikTok (botón «Conectar TikTok»).' };
  const adv = env.TIKTOK_ADVERTISER_ID;
  let pages = env.TIKTOK_PAGE_ID ? [env.TIKTOK_PAGE_ID] : [];
  if (!pages.length) {
    try { const r = await tt(env, '/page/get/', { query: { advertiser_id: adv, page_size: 100, business_type: 'LEAD_GEN' } }, token); pages = (r.list || []).map(p => String(p.page_id)); }
    catch (e) { await logError(env, 'tiktok-pages', e); }
  }
  const results = [];
  const targets = pages.length ? pages : [null];
  for (const pageId of targets) {
    const detail = { access_token: token, advertiser_id: adv };
    if (pageId) detail.page_id = pageId;
    try {
      const r = await tt(env, '/subscription/subscribe/', { method: 'POST', body: { app_id: env.TIKTOK_APP_ID, secret: env.TIKTOK_SECRET, subscribe_entity: 'LEAD', callback_url: origin + '/webhooks/tiktok', subscription_detail: detail } }, token);
      results.push({ formulario: pageId, ok: true, subscription_id: r.subscription_id });
    } catch (e) { results.push({ formulario: pageId, ok: false, error: e.message }); }
  }
  return { ok: results.some(r => r.ok), resultados: results };
}
async function tiktokWebhook(request, env, ctx) {
  const body = await request.text();
  const sig = (request.headers.get('X-Open-Signature') || '').trim();
  const hex = env.TIKTOK_SECRET ? await hmacHex(env.TIKTOK_SECRET, body) : '';
  const b64 = env.TIKTOK_SECRET ? await hmacB64(env.TIKTOK_SECRET, body) : '';
  if (!env.TIKTOK_SECRET || !sig || !((await safeEqual(sig.toLowerCase(), hex)) || (await safeEqual(sig, b64)))) return new Response('Firma inválida', { status: 401 });
  const data = parse(body, {});
  ctx.waitUntil((async () => {
    for (const e of (data.entry || [])) {
      try {
        const id = 'tt_' + String(e.id || e.lead_id || crypto.randomUUID());
        const fields = normalizeFields((e.changes || []).map(c => ({ name: c.field, values: [c.value] })));
        const raw = {
          id, created_time: e.create_time ? new Date(Number(e.create_time) * 1000).toISOString() : new Date().toISOString(),
          campaign_id: e.campaign_id ? 'tt_' + e.campaign_id : '', campaign_name: str(e.campaign_name), adset_id: e.adgroup_id ? 'tt_' + e.adgroup_id : '', adset_name: str(e.adgroup_name),
          ad_id: e.ad_id ? 'tt_' + e.ad_id : '', ad_name: str(e.ad_name), form_id: e.page_id ? 'tt_' + e.page_id : '', platform: 'tiktok', field_data: fields,
          crm: crmForNew(e.lead_source === 'DIRECT_MESSAGE' ? 'TikTok · Mensaje' : 'TikTok · Formulario', await nextAdvisor(env))
        };
        await insertLead(env, raw, 'tiktok');
      } catch (err) { await logError(env, 'tiktok-lead', err); }
    }
  })());
  return json({ code: 0, message: 'OK' });
}
async function tiktokSyncEntities(env) {
  const token = await tiktokToken(env); if (!token || !env.TIKTOK_ADVERTISER_ID) return { omitido: true };
  const adv = env.TIKTOK_ADVERTISER_ID;
  const status = s => s === 'ENABLE' ? 'ACTIVE' : 'PAUSED';
  const camps = await ttAll(env, '/campaign/get/', { advertiser_id: adv }, token);
  const sets = await ttAll(env, '/adgroup/get/', { advertiser_id: adv }, token);
  const ads = await ttAll(env, '/ad/get/', { advertiser_id: adv }, token);
  await saveEntities(env, 'tiktok', 'campaign', camps.map(c => ({ id: 'tt_' + c.campaign_id, name: c.campaign_name, effective_status: status(c.operation_status), objective: c.objective_type || '', daily_budget: c.budget ? String(Math.round(Number(c.budget) * 100)) : '0' })));
  await saveEntities(env, 'tiktok', 'adset', sets.map(s => ({ id: 'tt_' + s.adgroup_id, name: s.adgroup_name, campaign_id: 'tt_' + s.campaign_id, effective_status: status(s.operation_status) })));
  await saveEntities(env, 'tiktok', 'ad', ads.map(a => ({ id: 'tt_' + a.ad_id, name: a.ad_name, adset_id: 'tt_' + a.adgroup_id, campaign_id: 'tt_' + a.campaign_id, effective_status: status(a.operation_status) })));
  return { campanas: camps.length, conjuntos: sets.length, anuncios: ads.length };
}
async function tiktokSyncInsights(env, since, until) {
  const token = await tiktokToken(env); if (!token || !env.TIKTOK_ADVERTISER_ID) return { omitido: true };
  const leadsMetric = env.TIKTOK_LEADS_METRIC || 'result';
  const list = await ttAll(env, '/report/integrated/get/', {
    advertiser_id: env.TIKTOK_ADVERTISER_ID, report_type: 'BASIC', data_level: 'AUCTION_AD',
    dimensions: JSON.stringify(['ad_id', 'stat_time_day']),
    metrics: JSON.stringify(['campaign_id', 'campaign_name', 'adgroup_id', 'adgroup_name', 'ad_name', 'spend', 'impressions', 'reach', 'clicks', leadsMetric]),
    start_date: since, end_date: until
  }, token);
  await saveInsights(env, 'tiktok', list.map(r => {
    const d = r.dimensions || {}, m = r.metrics || {};
    return { date_start: String(d.stat_time_day || '').slice(0, 10), campaign_id: 'tt_' + m.campaign_id, campaign_name: str(m.campaign_name), adset_id: 'tt_' + m.adgroup_id, adset_name: str(m.adgroup_name),
      ad_id: 'tt_' + d.ad_id, ad_name: str(m.ad_name), spend: String(m.spend || 0), impressions: String(m.impressions || 0), reach: String(m.reach || 0), inline_link_clicks: String(m.clicks || 0),
      actions: Number(m[leadsMetric]) > 0 ? [{ action_type: 'lead', value: String(Math.round(Number(m[leadsMetric]))) }] : [] };
  }).filter(r => r.date_start));
  return { filas: list.length, desde: since, hasta: until };
}

/* ============================== Sincronización ============================== */
// Sincroniza un tramo de fechas (máx. 15 días por llamada para no pasar los 10 ms de procesamiento del plan gratuito)
async function syncRange(env, since, until, withEntities) {
  const out = { desde: since, hasta: until };
  const step = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = { error: e.message }; await logError(env, name, e); } };
  const meta = env.META_SYSTEM_TOKEN && env.META_AD_ACCOUNT_ID, tiktok = env.TIKTOK_APP_ID;
  if (withEntities && meta) await step('meta_entidades', () => metaSyncEntities(env));
  if (withEntities && tiktok) await step('tiktok_entidades', () => tiktokSyncEntities(env));
  if (meta) await step('meta_metricas', () => metaSyncInsights(env, since, until)); else out.meta = 'Sin configurar';
  if (tiktok) await step('tiktok_metricas', () => tiktokSyncInsights(env, since, until)); else out.tiktok = 'Sin configurar';
  // Lo que falló se guarda con su motivo. La hora de las métricas avanza si al menos una cuenta se copió; "completa", solo si salieron todas
  const { problemas, avisos, copiadas } = syncResult(out);
  if (until >= limaDate(-1) && (meta || tiktok)) {
    const now = new Date().toISOString();
    const antes = await kvGet(env, 'insights_sync_state', null);
    if (copiadas || !problemas.length) await kvSet(env, 'last_insights_sync', now);
    await kvSet(env, 'insights_sync_state', { intento: now, ok: !problemas.length, completa: problemas.length ? (antes && antes.completa) || null : now, problemas: problemas.slice(0, 5), avisos: avisos.slice(0, 5) });
  }
  out.ok = !problemas.length;
  return out;
}
function syncResult(out) {
  const problemas = [], avisos = []; let copiadas = 0;
  const limpio = t => String(t || '').replace(/^(Meta|TikTok): /, '');
  ['meta_metricas', 'tiktok_metricas'].forEach(k => {
    const v = out[k]; if (!v || typeof v !== 'object') return;
    const quien = k.indexOf('tiktok') === 0 ? 'TikTok' : 'Meta';
    if (v.error) { problemas.push(quien + ': ' + limpio(v.error)); return; }
    if ('filas' in v) { copiadas++; return; }   // TikTok: una sola cuenta
    Object.keys(v).forEach(id => {
      const x = v[id]; if (!x || typeof x !== 'object') return;
      if (x.error) problemas.push('Cuenta ' + id + ': ' + limpio(x.error));
      else if (x.omitida) avisos.push('Cuenta ' + id + ': ' + limpio(x.aviso || 'omitida'));   // decisión de configuración, no una falla
      else copiadas++;
    });
  });
  return { problemas, avisos, copiadas };
}
// Botón de la página Conexiones: ?desde=AAAA-MM-DD&hasta=AAAA-MM-DD&entidades=1  (o ?dias=N para los últimos N días, máx. 15)
async function syncAdmin(env, q) {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  let until = iso.test(q.get('hasta') || '') ? q.get('hasta') : limaDate(-1);
  let since = iso.test(q.get('desde') || '') ? q.get('desde') : limaDate(-clampInt(q.get('dias'), 1, 15, 3));
  if (since > until) { const t = since; since = until; until = t; }
  if (addDays(since, 15) <= until) since = addDays(until, -14);
  return syncRange(env, since, until, q.get('entidades') === '1');
}
async function runScheduled(env, when) {
  const minute = when.getUTCMinutes(), hour = when.getUTCHours(), slot = Math.floor(minute / 15);
  try { if (env.META_SYSTEM_TOKEN) await metaPollCron(env); } catch (e) { await logError(env, 'cron-meta-leads', e); }
  if (hour === 11) {
    // 06:00 de Lima: recalcula los últimos 28 días en 4 tramos de 7 días (uno por cada ejecución de esa hora)
    await syncRange(env, limaDate(-7 * (slot + 1)), limaDate(-(7 * slot + 1)), slot === 0);
  } else if (slot === 0) {
    // cada hora: últimos 3 días (Meta sigue ajustando cifras recientes) y nombres/estados de campañas
    await syncRange(env, limaDate(-3), limaDate(-1), true);
  }
}
async function status(env, user, detail) {
  const out = {
    user, asesores: String(env.ASESORES || '').split(',').map(x => x.trim()).filter(Boolean), sync: await kvGet(env, 'insights_sync_state', null),
    lastInsightsSync: await kvGet(env, 'last_insights_sync', null), lastLeadsPoll: await kvGet(env, 'meta_last_poll_at', null),
    meta: { configurado: !!(env.META_SYSTEM_TOKEN && env.META_AD_ACCOUNT_ID), pagina: !!env.META_PAGE_ID, webhook: !!(env.META_APP_SECRET && env.META_VERIFY_TOKEN) },
    tiktok: { configurado: !!env.TIKTOK_APP_ID, conectado: !!(await tiktokToken(env)), cuenta: env.TIKTOK_ADVERTISER_ID || null },
    whatsapp: { configurado: waReady(env), bienvenida: !!(waReady(env) && env.WA_TEMPLATE) },
    mensajes: { configurado: !!(msToken(env) && env.META_APP_SECRET), token_propio: !!env.MSG_TOKEN }
  };
  if (detail) { // solo desde la página Conexiones: contar todos los leads cuesta lecturas
    out.leads = (await env.DB.prepare('SELECT source, COUNT(*) AS n FROM leads GROUP BY source').all()).results;
    out.errores = await kvGet(env, 'errors', []);
    out.mensajes.ultimo = await kvGet(env, 'ms_last_in', null);
  }
  return out;
}

/* ============================== Messenger e Instagram ==============================
   - Mensajes que llegan a la página de Facebook o a su cuenta de Instagram → lead nuevo (Facebook u Instagram, orgánico
     o de anuncio) o se agregan al historial del lead que ya escribió por ese canal.
   - Lo que se responde desde Meta Business Suite u otra herramienta también queda en el historial ("fuera de la plataforma").
   - Respuestas desde la ficha del lead: hasta 24 h después del último mensaje del cliente; hasta 7 días como atención personal. */
function msToken(env) { return env.MSG_TOKEN || env.META_SYSTEM_TOKEN; }
async function msPageToken(env, pid) {
  const key = 'msg_page_token_' + pid;
  const cached = await kvGet(env, key, null);
  if (cached && cached.exp > Date.now()) return cached.token;
  const r = await graph(env, '/' + pid, { fields: 'access_token' }, msToken(env));
  if (!r.access_token) throw new Error('El token de mensajes no tiene acceso a la página ' + pid);
  await kvSet(env, key, { token: r.access_token, exp: Date.now() + 12 * 3600e3 });
  return r.access_token;
}
// Página de Facebook vinculada a una cuenta de Instagram: con su token se responde por Instagram
async function msIgPage(env, igId) {
  if (!igId) return '';
  const key = 'ig_page_' + igId;
  const cached = await kvGet(env, key, null);
  if (cached && typeof cached === 'object' && cached.exp > Date.now()) return String(cached.pid || '');
  for (const pid of await pageIds(env)) {
    try {
      const r = await graph(env, '/' + pid, { fields: 'instagram_business_account' }, msToken(env));
      if (r.instagram_business_account && String(r.instagram_business_account.id) === String(igId)) { await kvSet(env, key, { pid, exp: Date.now() + 7 * 864e5 }); return pid; }
    } catch (e) { /* página sin acceso: se prueba la siguiente */ }
  }
  await kvSet(env, key, { pid: '', exp: Date.now() + 3600e3 });
  return '';
}
function msText(m) {
  if (!m) return '[mensaje]';
  if (m.text) return m.text;
  const tipos = { image: '📷 Imagen', audio: '🎤 Audio', video: '🎬 Video', file: '📄 Archivo', location: '📍 Ubicación', fallback: '🔗 Enlace', template: 'Mensaje con botones', share: 'Publicación compartida', story_mention: 'Te mencionó en una historia', ig_reel: 'Reel compartido', reel: 'Reel compartido' };
  const out = (m.attachments || []).map(a => '[' + (tipos[a.type] || a.type || 'Adjunto') + ']');
  if (m.sticker_id && !out.length) out.push('[Sticker]');
  if (m.is_unsupported) out.push('[Mensaje que la plataforma no puede mostrar]');
  return out.join(' ') || '[mensaje]';
}
async function msWebhook(env, data) {
  const canal = data.object === 'instagram' ? 'instagram' : 'messenger', nombreCanal = canal === 'instagram' ? 'Instagram' : 'Messenger';
  for (const e of data.entry || []) for (const ev of (e.messaging || []).concat(e.standby || [])) {
    try {
      const m = ev.message || null, pb = ev.postback || null;
      if (m && m.is_echo && m.metadata === 'evm') continue;   // lo envió esta plataforma: ya quedó registrado con su asesor
      if ((!m && !pb) || (m && m.is_deleted)) continue;
      const echo = !!(m && m.is_echo), owner = String(e.id || '');
      const psid = String(echo ? ((ev.recipient && ev.recipient.id) || '') : ((ev.sender && ev.sender.id) || ''));
      if (!psid || psid === owner) continue;
      const mid = String((m && m.mid) || (pb && pb.mid) || '');
      const when = ev.timestamp ? new Date(Number(ev.timestamp)).toISOString() : new Date().toISOString();
      const row = await env.DB.prepare("SELECT id FROM leads WHERE source <> 'eliminado' AND json_extract(raw, '$.ms_id') = ?1 ORDER BY created_time DESC LIMIT 1").bind(psid).first();
      let leadId = row && row.id;
      if (!leadId) {
        if (echo) continue;   // una respuesta nuestra a alguien que no es lead no crea un lead
        const pageId = canal === 'instagram' ? await msIgPage(env, owner) : owner;
        const ref = ev.referral || (m && m.referral) || (pb && pb.referral) || null, adId = ref && ref.ad_id ? str(ref.ad_id) : '';
        let adset = '', camp = '', adName = '', adsetName = '', campName = '';
        if (adId) {
          const ad = await entityRow(env, 'meta', 'ad', adId);
          if (ad) { adset = str(ad.adset_id); camp = str(ad.campaign_id); adName = str(ad.name); const cm = camp ? await entityRow(env, 'meta', 'campaign', camp) : null; campName = cm ? str(cm.name) : ''; const as = adset ? await entityRow(env, 'meta', 'adset', adset) : null; adsetName = as ? str(as.name) : ''; }
        }
        let name = '', usuario = '';
        try {
          if (pageId) {
            const p = await graph(env, '/' + psid, { fields: canal === 'instagram' ? 'name,username' : 'first_name,last_name' }, await msPageToken(env, pageId));
            if (canal === 'instagram') { name = str(p.name); usuario = p.username ? '@' + p.username : ''; } else name = [p.first_name, p.last_name].filter(Boolean).join(' ');
          }
        } catch (x) { /* sin nombre: se usa uno genérico */ }
        const fieldData = [{ name: 'full_name', values: [name || usuario || (nombreCanal + ' ' + psid.slice(-4))] }];
        if (usuario) fieldData.push({ name: 'instagram', label: 'Usuario de Instagram', values: [usuario] });
        const red = canal === 'instagram' ? 'Instagram' : 'Facebook';
        const raw = {
          id: (canal === 'instagram' ? 'ig_' : 'ms_') + psid, created_time: when, platform: canal, is_organic: !adId,
          ms_id: psid, ms_canal: canal, ms_page: pageId, ms_owner: owner,
          ad_id: adId, ad_name: adName, adset_id: adset, adset_name: adsetName, campaign_id: camp, campaign_name: campName,
          field_data: fieldData,
          crm: crmForNew(red + (adId ? ' · Anuncio (mensaje)' : ' · Orgánico'), await nextAdvisor(env))
        };
        leadId = await insertOrReuse(env, raw, canal);
      }
      const texto = (pb ? '[Botón] ' + (pb.title || pb.payload || '') : msText(m)).slice(0, 2000);
      await addSysActivity(env, leadId, echo
        ? { id: mid ? 'ms_' + mid : undefined, fecha: when, tipo: 'ms_ext', canal, resultado: 'Respondido fuera de la plataforma (' + nombreCanal + ')', nota: texto }
        : { id: mid ? 'ms_' + mid : undefined, fecha: when, tipo: 'ms_in', canal, resultado: 'Mensaje recibido por ' + nombreCanal, nota: texto });
      if (!echo) await kvSet(env, 'ms_last_in', when);
    } catch (x) { await logError(env, 'mensajes ' + canal, x); }
  }
}
// Respuesta desde la ficha del lead
async function msReply(env, id, body, user) {
  const r0 = await env.DB.prepare("SELECT raw FROM leads WHERE id = ?1 AND source <> 'eliminado'").bind(id).first();
  if (!r0) throw httpError(404, 'Lead no encontrado');
  const raw = parse(r0.raw, {});
  if (!raw.ms_id) throw httpError(400, 'Este lead no escribió por Messenger ni por Instagram.');
  const canal = raw.ms_canal === 'instagram' ? 'instagram' : 'messenger', nombreCanal = canal === 'instagram' ? 'Instagram' : 'Messenger';
  const texto = String((body && body.texto) || '').trim().slice(0, 2000);
  if (!texto) throw httpError(400, 'Escribe el mensaje.');
  if (canal === 'instagram' && new TextEncoder().encode(texto).length > 1000) throw httpError(400, 'El mensaje es muy largo para Instagram. Acórtalo un poco (máximo unos 1000 caracteres).');
  const pageId = raw.ms_page || (canal === 'instagram' ? await msIgPage(env, raw.ms_owner) : '');
  if (!pageId) throw httpError(400, 'No se encontró la página de Facebook de este chat. Revisa Conexiones → Probar Messenger e Instagram.');
  const lastIn = await env.DB.prepare("SELECT MAX(at) AS t FROM activities WHERE lead_id = ?1 AND json_extract(data, '$.tipo') = 'ms_in'").bind(id).first();
  const edad = lastIn && lastIn.t ? Date.now() - Date.parse(lastIn.t) : Infinity;
  if (!(edad <= 7 * 864e5)) throw httpError(409, nombreCanal + ' solo permite responder hasta 7 días después del último mensaje del cliente. Hay que esperar a que vuelva a escribir.');
  const params = { recipient: JSON.stringify({ id: raw.ms_id }), message: JSON.stringify({ text: texto }), messaging_type: 'RESPONSE' };
  if (canal === 'messenger') params.message = JSON.stringify({ text: texto, metadata: 'evm' });   // marca para reconocer el eco de este envío
  if (edad > 24 * 3600e3) {
    // La etiqueta de agente humano es solo para personas: un envío automático (integración de IA) no puede usarla
    if (user === (env.INTEGRACION_USUARIO || 'IA')) throw httpError(409, 'Pasaron más de 24 h desde el último mensaje del cliente: solo una persona del equipo puede responder ahora.');
    params.messaging_type = 'MESSAGE_TAG'; params.tag = 'HUMAN_AGENT';
  }
  let token;
  try { token = await msPageToken(env, pageId); } catch (e) { throw httpError(502, 'No se pudo usar la página para responder: ' + e.message); }
  let r;
  try { r = await graphPost(env, '/' + pageId + '/messages', params, token); }
  catch (e) {
    if (params.tag) throw httpError(409, 'Pasaron más de 24 h desde el último mensaje del cliente y Meta no aceptó la respuesta fuera de ese plazo. ' + e.message);
    throw httpError(502, 'No se pudo enviar por ' + nombreCanal + '. ' + e.message);
  }
  const now = new Date().toISOString(), mid = r && r.message_id;
  const act = { id: mid ? 'ms_' + mid : 'A' + crypto.randomUUID().replace(/-/g, '').slice(0, 14), fecha: now, tipo: 'ms_out', canal, asesor: String(user || ''),
    resultado: 'Mensaje enviado por ' + nombreCanal + (params.tag ? ' (después de las 24 h)' : ''), nota: texto };
  // Si el aviso de Meta (eco) llegó antes, se reemplaza por este registro, que sabe quién respondió
  const res = await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO activities (id, lead_id, at, data) SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM activities x WHERE x.id = ?1 AND x.lead_id <> ?2)').bind(act.id, id, act.fecha, JSON.stringify(act)),
    env.DB.prepare('UPDATE leads SET updated_at = ?1 WHERE id = ?2').bind(now, id)
  ]);
  if (!(res[0] && res[0].meta && res[0].meta.changes)) {   // ese id ya estaba en otro lead: se guarda con uno propio para no perder la respuesta
    act.id = 'A' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
    await env.DB.prepare('INSERT INTO activities (id, lead_id, at, data) VALUES (?1, ?2, ?3, ?4)').bind(act.id, id, act.fecha, JSON.stringify(act)).run();
  }
  return { ok: true, actividad: act };
}
async function msTest(env) {
  const out = { token_usado: env.MSG_TOKEN ? 'MSG_TOKEN' : 'META_SYSTEM_TOKEN (falta MSG_TOKEN)' };
  const aviso = tokenWarning(msToken(env)); if (aviso) out.aviso_token = aviso;
  let appId = '';
  try { appId = str((await graph(env, '/app', { fields: 'id' }, msToken(env))).id); } catch (e) { /* no se pudo leer la app */ }
  try {
    const perms = ((await graph(env, '/me/permissions', {}, msToken(env))).data || []).filter(p => p.status === 'granted').map(p => p.permission);
    const falta = ['pages_messaging', 'pages_manage_metadata', 'instagram_basic', 'instagram_manage_messages'].filter(p => perms.indexOf(p) < 0);
    out.permisos = falta.length ? 'Faltan: ' + falta.join(', ') : 'Completos (Messenger e Instagram)';
  } catch (e) { out.error_token = e.message; }
  out.paginas = [];
  for (const pid of (await pageIds(env)).slice(0, 5)) {
    const row = { id: pid };
    try {
      const tok = await msPageToken(env, pid);
      const pg = await graph(env, '/' + pid, { fields: 'name,instagram_business_account{id,username}' }, tok);
      row.nombre = pg.name;
      if (pg.instagram_business_account) { row.instagram = '@' + pg.instagram_business_account.username; await kvSet(env, 'ig_page_' + pg.instagram_business_account.id, { pid, exp: Date.now() + 7 * 864e5 }); }
      const subs = (await graph(env, '/' + pid + '/subscribed_apps', {}, tok)).data || [];
      const mine = subs.find(a => appId && String(a.id) === appId) || (appId ? null : subs[0]);
      const campos = (mine && mine.subscribed_fields) || [];
      row.recibe_formularios = campos.indexOf('leadgen') >= 0;
      row.recibe_mensajes = campos.indexOf('messages') >= 0;
      if (!row.recibe_mensajes) row.que_hacer = 'Pulsa "Conectar páginas" en la sección 2.';
    } catch (e) { row.error = e.message; }
    out.paginas.push(row);
  }
  out.ultimo_mensaje_recibido = await kvGet(env, 'ms_last_in', null);
  return out;
}

/* ============================== Métricas y entidades (lectura) ============================== */
// Guardado en bloque con json_each: una sola consulta por cada 400 filas
async function saveEntities(env, platform, kind, list) {
  for (let i = 0; i < list.length; i += 400) {
    const chunk = JSON.stringify(list.slice(i, i + 400).map(e => Object.assign({}, e, { id: String(e.id) })));
    await env.DB.prepare("INSERT OR REPLACE INTO entities (platform, kind, id, row) SELECT ?1, ?2, json_extract(value, '$.id'), value FROM json_each(?3)").bind(platform, kind, chunk).run();
  }
}
async function entityRow(env, platform, kind, id) {
  const r = await env.DB.prepare('SELECT row FROM entities WHERE platform = ?1 AND kind = ?2 AND id = ?3').bind(platform, kind, id).first();
  return r ? parse(r.row, null) : null;
}
async function listEntities(env) {
  const rows = (await env.DB.prepare('SELECT kind, json_group_array(json(row)) AS j FROM entities GROUP BY kind').all()).results;
  const get = k => { const x = rows.find(r => r.kind === k); return x ? x.j : '[]'; };
  return '{"campaigns":' + get('campaign') + ',"adsets":' + get('adset') + ',"ads":' + get('ad') + '}';
}
async function saveInsights(env, platform, rows) {
  const ok = rows.filter(r => r.date_start && r.ad_id).map(r => Object.assign({}, r, { ad_id: String(r.ad_id) }));
  for (let i = 0; i < ok.length; i += 400) {
    await env.DB.prepare("INSERT OR REPLACE INTO insights (platform, date, ad_id, row) SELECT ?1, json_extract(value, '$.date_start'), json_extract(value, '$.ad_id'), value FROM json_each(?2)").bind(platform, JSON.stringify(ok.slice(i, i + 400))).run();
  }
}
async function listInsights(env, since, until) {
  const s = /^\d{4}-\d{2}-\d{2}$/.test(since || '') ? since : limaDate(-30), u = /^\d{4}-\d{2}-\d{2}$/.test(until || '') ? until : limaDate(-1);
  const rows = (await env.DB.prepare('SELECT row FROM insights WHERE date >= ?1 AND date <= ?2').bind(s, u).all()).results;
  return '[' + rows.map(r => r.row).join(',') + ']';
}

/* ============================== Clientes de API ============================== */
async function graph(env, path, params, token) {
  const u = new URL(GRAPH + '/' + (env.GRAPH_VERSION || 'v26.0') + path);
  Object.entries(params || {}).forEach(([k, v]) => u.searchParams.set(k, v));
  u.searchParams.set('access_token', token || '');
  if (env.META_APP_SECRET && token) u.searchParams.set('appsecret_proof', await hmacHex(env.META_APP_SECRET, token));
  return graphFetch(u.toString());
}
// Nunca mostrar tokens: Meta a veces repite el token recibido dentro del mensaje de error.
function redact(msg) { return String(msg || '').replace(/EAA[A-Za-z0-9_-]{10,}/g, 'EAA…(oculto)').replace(/[A-Za-z0-9_-]{60,}/g, '…(oculto)'); }
function tokenWarning(t) {
  t = String(t || ''); if (!t) return 'Falta META_SYSTEM_TOKEN';
  if ((t.match(/EAA/g) || []).length > 1) return 'El token parece pegado dos veces. Vuelve a pegarlo una sola vez en META_SYSTEM_TOKEN.';
  if (/\s/.test(t)) return 'El token tiene espacios o saltos de línea. Vuelve a pegarlo sin espacios.';
  if (!t.startsWith('EAA')) return 'El token debería empezar con EAA. Revisa que pegaste el token y no la clave secreta.';
  return null;
}
async function graphFetch(href, init) {
  const res = await fetch(href, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) { const er = data.error || {}; throw new Error(redact('Meta: ' + ((er.error_user_msg || er.message) || ('HTTP ' + res.status)) + (er.code ? ' (código ' + er.code + (er.error_subcode ? '/' + er.error_subcode : '') + (er.error_data && er.error_data.details ? ': ' + er.error_data.details : '') + ')' : ''))); }
  return data;
}
async function graphAll(env, path, params, token, maxPages) {
  let page = await graph(env, path, params, token), out = (page.data || []).slice(), n = 1;
  while (page.paging && page.paging.next && n < (maxPages || 20)) { page = await graphFetch(page.paging.next); out = out.concat(page.data || []); n++; }
  return out;
}
async function graphPost(env, path, params, token) {
  const body = new URLSearchParams(Object.assign({}, params, { access_token: token }));
  if (env.META_APP_SECRET && token) body.set('appsecret_proof', await hmacHex(env.META_APP_SECRET, token));
  return graphFetch(GRAPH + '/' + (env.GRAPH_VERSION || 'v26.0') + path, { method: 'POST', body });
}
async function tt(env, path, opts, token) {
  const u = new URL(TIKTOK + path);
  Object.entries((opts && opts.query) || {}).forEach(([k, v]) => u.searchParams.set(k, v));
  const init = { method: (opts && opts.method) || 'GET', headers: { 'Content-Type': 'application/json' } };
  if (token) init.headers['Access-Token'] = token;
  if (opts && opts.body) init.body = JSON.stringify(opts.body);
  const res = await fetch(u.toString(), init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (data.code !== undefined && data.code !== 0)) throw new Error(redact('TikTok: ' + (data.message || ('HTTP ' + res.status)) + (data.code ? ' (código ' + data.code + ')' : '')));
  return data.data || {};
}
async function ttAll(env, path, query, token) {
  let page = 1, out = [], total = 1;
  do {
    const d = await tt(env, path, { query: Object.assign({}, query, { page, page_size: 1000 }) }, token);
    out = out.concat(d.list || []);
    total = (d.page_info && d.page_info.total_page) || 1;
    page++;
  } while (page <= total && page <= 50);
  return out;
}

/* ============================== Utilidades ============================== */
async function kvGet(env, k, def) { const r = await env.DB.prepare('SELECT v FROM kv WHERE k = ?1').bind(k).first(); return r ? parse(r.v, def) : def; }
async function kvSet(env, k, v) { await env.DB.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?1, ?2)').bind(k, JSON.stringify(v)).run(); }
async function logError(env, where, e) {
  try { const list = await kvGet(env, 'errors', []); list.unshift({ at: new Date().toISOString(), donde: where, error: redact(String(e && e.message || e)).slice(0, 400) }); await kvSet(env, 'errors', list.slice(0, 25)); } catch (x) { /* sin base de datos */ }
}
async function hmacKey(secret) { return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); }
async function hmacHex(secret, msg) { const s = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(msg)); return [...new Uint8Array(s)].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function hmacB64(secret, msg) { const s = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(msg)); return btoa(String.fromCharCode(...new Uint8Array(s))); }
async function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  if (x.length !== y.length) return false;
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0;
}
function b64url(s) { return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64url(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return decodeURIComponent(escape(atob(s))); }
function parse(s, def) { try { return s == null ? def : JSON.parse(s); } catch (e) { return def; } }
function str(v) { return v == null ? '' : String(v); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function toIso(v) { if (!v) return ''; const t = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(String(v).replace(/([+-]\d{2})(\d{2})$/, '$1:$2')); return isFinite(t) ? new Date(t).toISOString() : ''; }
function limaDate(offsetDays) { const d = new Date(Date.now() - 5 * 3600e3 + offsetDays * 864e5); return d.toISOString().slice(0, 10); }
function addDays(iso, n) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function minDate(a, b) { return a < b ? a : b; }
function adAccounts(env) { return String(env.META_AD_ACCOUNT_ID || '').split(/[,;\s]+/).map(x => x.trim().replace(/^act_/, '')).filter(Boolean); }
// Soles por unidad de la moneda de la cuenta. PEN = 1. Otras monedas: variable TIPO_CAMBIO ("USD:3.75,COP:0.00092").
function fxRate(env, cur) {
  cur = String(cur || 'PEN').toUpperCase(); if (cur === 'PEN') return 1;
  const hit = String(env.TIPO_CAMBIO || '').split(',').map(x => x.split(':')).find(([c]) => String(c || '').trim().toUpperCase() === cur);
  const n = hit ? parseFloat(String(hit[1]).replace(',', '.')) : NaN; return isFinite(n) && n > 0 ? n : null;
}
function clampInt(v, lo, hi, def) { const n = parseInt(v, 10); return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function httpError(status, msg) { const e = new Error(msg); e.status = status; return e; }
function rawJson(text) { return new Response(text, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } }); }
function json(data, status) { return new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } }); }
function html(body, status) { return new Response(body, { status: status || 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' } }); }

/* ============================== Páginas ============================== */
const BASE_CSS = `body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#F3F5FA;color:#0F1B3D}
.top{background:#132A74;color:#fff;padding:16px 24px;font-weight:700}.top small{display:block;font-weight:400;opacity:.8}
.box{max-width:760px;margin:24px auto;background:#fff;border:1px solid #DDE3EE;border-radius:12px;padding:20px 24px}
input{font:inherit;width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #DDE3EE;border-radius:8px;margin:4px 0 14px}
button,.btn{font:inherit;font-weight:600;background:#132A74;color:#fff;border:0;border-radius:8px;padding:10px 16px;cursor:pointer;text-decoration:none;display:inline-block;margin:4px 6px 4px 0}
.btn2{background:#fff;color:#132A74;border:1px solid #132A74}.err{background:#FBE5E3;color:#C8372D;padding:10px 12px;border-radius:8px;margin-bottom:12px}
.ok{background:#E1F3EA;color:#14804A;padding:10px 12px;border-radius:8px;margin-bottom:12px}pre{background:#0F1B2B;color:#DCE6F2;padding:12px;border-radius:8px;overflow:auto;font-size:12px;max-height:420px}
h2{font-size:17px;margin:18px 0 6px}p{margin:6px 0}
.fila{display:flex;gap:10px;align-items:baseline;padding:8px 0;border-bottom:1px solid #DDE3EE}.fila b{min-width:170px}.pill{font-size:12px;font-weight:700;border-radius:999px;padding:2px 9px;white-space:nowrap}.p-ok{background:#E1F3EA;color:#14804A}.p-mal{background:#FBE5E3;color:#C8372D}.p-no{background:#F5F7FC;color:#5D6785}@media(max-width:560px){.fila{flex-wrap:wrap}.fila b{min-width:0;width:100%}}`;
// Páginas públicas que Meta exige para publicar la app (política de privacidad y eliminación de datos).
const LEGAL = { empresa: 'INVERSIONES PROYECTOS VERDES S.A.C.', marca: 'Préstamos Evolution', ruc: '20605946161', domicilio: 'Calle Las Golondrinas 393, Oficina 902, San Isidro, Lima, Perú', correo: 'prestamos.evolution@gmail.com' };
function legalShell(title, body) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · ${LEGAL.marca}</title><style>${BASE_CSS} .box{line-height:1.6} li{margin:4px 0}</style></head><body>
<div class="top">${LEGAL.marca}<small>${title}</small></div><div class="box">${body}<p style="margin-top:20px;color:#5B6B8C;font-size:13px">Última actualización: diciembre de 2026.</p></div></body></html>`;
}
function privacyPage() {
  return legalShell('Política de privacidad', `<h2>Política de privacidad</h2>
<p><b>${LEGAL.empresa}</b> (RUC ${LEGAL.ruc}), que opera la marca <b>${LEGAL.marca}</b>, con domicilio en ${LEGAL.domicilio}, es responsable del tratamiento de los datos personales que nos envías a través de nuestros formularios de anuncios en Facebook, Instagram y TikTok.</p>
<h2>Qué datos recibimos</h2><ul><li>Nombre, teléfono, correo electrónico, DNI y ciudad, según lo que completes en el formulario.</li><li>Datos del servicio que solicitas (por ejemplo, tipo de préstamo, monto o datos del vehículo o inmueble).</li><li>El anuncio y la campaña desde los que llegó tu solicitud.</li></ul>
<h2>Para qué los usamos</h2><ul><li>Contactarte y atender tu solicitud de préstamo.</li><li>Evaluar tu solicitud y hacer el seguimiento comercial.</li><li>Medir el rendimiento de nuestras campañas publicitarias.</li></ul>
<p>No vendemos ni compartimos tus datos con terceros para fines publicitarios. Solo acceden a ellos nuestro personal autorizado y los proveedores tecnológicos necesarios para operar nuestro sistema interno.</p>
<h2>Base legal y conservación</h2><p>Tratamos tus datos con tu consentimiento, conforme a la Ley N.° 29733, Ley de Protección de Datos Personales, y su reglamento. Los conservamos mientras sean necesarios para atender tu solicitud y cumplir nuestras obligaciones legales.</p>
<h2>Tus derechos</h2><p>Puedes ejercer tus derechos de acceso, rectificación, cancelación y oposición escribiendo a <b>${LEGAL.correo}</b>. Para pedir que eliminemos tus datos, sigue las <a href="/eliminar-datos">instrucciones de eliminación de datos</a>.</p>`);
}
function deletionPage() {
  return legalShell('Eliminación de datos', `<h2>Cómo solicitar la eliminación de tus datos</h2>
<p>Si nos enviaste tus datos a través de un formulario de anuncios de ${LEGAL.marca} y quieres que los eliminemos:</p>
<ol><li>Escribe a <b>${LEGAL.correo}</b> con el asunto <b>"Eliminar mis datos"</b>.</li><li>Indica tu nombre completo y el teléfono o correo que usaste en el formulario.</li><li>Eliminaremos tus datos de nuestro sistema en un plazo máximo de 10 días hábiles y te confirmaremos por el mismo medio.</li></ol>
<p>Si tienes un préstamo vigente con nosotros, conservaremos solo los datos que la ley nos obliga a mantener.</p>`);
}
function loginPage(msg) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ingresar · Préstamos Evolution</title><style>${BASE_CSS}</style></head><body>
<div class="top">Préstamos Evolution<small>Marketing y seguimiento de leads</small></div>
<form class="box" method="post" action="/entrar" style="max-width:380px">${msg ? `<div class="err">${esc(msg)}</div>` : ''}
<label>Usuario<input name="usuario" autocomplete="username" required autofocus></label><label>Clave<input name="clave" type="password" autocomplete="current-password" required></label>
<button type="submit">Ingresar</button></form></body></html>`;
}
function adminPage(msg) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Conexiones · Préstamos Evolution</title><style>${BASE_CSS}</style></head><body>
<div class="top">Conexiones con Meta, WhatsApp y TikTok<small><a href="/" style="color:#fff">← Volver al sistema</a></small></div>
<div class="box">${msg ? `<div class="ok">${esc(msg)}</div>` : ''}
<h2>1. Estado</h2><div id="estado"><p>Revisando…</p></div><button class="btn2" onclick="estado()">Actualizar estado</button>
<h2>2. Meta</h2><p>Primero prueba el token. "Conectar páginas" busca las páginas que usan tus cuentas publicitarias y las conecta para recibir leads al instante.</p>
<button class="btn2" onclick="go('GET','/api/admin/meta/probar')">Probar conexión con Meta</button>
<button onclick="go('POST','/api/admin/meta/suscribir')">Conectar páginas (leads y mensajes)</button>
<button class="btn2" onclick="pullLeads(30)">Traer leads de los últimos 30 días</button>
<h2>3. TikTok</h2><p>Autoriza la cuenta publicitaria y luego suscribe los formularios.</p>
<button class="btn2" onclick="ttAuth()">Conectar TikTok</button><button onclick="go('POST','/api/admin/tiktok/suscribir')">Suscribir leads de TikTok</button>
<h2>4. Métricas</h2><p>Se copian solas cada hora. Usa esto la primera vez para traer el historial.</p>
<button onclick="backfill(90)">Copiar métricas de los últimos 90 días</button>
<h2>5. WhatsApp</h2><p>Mensajes que llegan al número de WhatsApp → leads del embudo; bienvenida automática a los leads de campaña.</p>
<p><b>Activar el número</b> (una sola vez): 1) pedir código, 2) verificar el código que llega al chip, 3) activar con un PIN de 6 dígitos que tú eliges.</p>
<p><button class="btn2" onclick="go('POST','/api/admin/whatsapp/pedir-codigo?metodo=SMS')">1. Pedir código por SMS</button><button class="btn2" onclick="go('POST','/api/admin/whatsapp/pedir-codigo?metodo=VOICE')">o por llamada</button></p>
<p><input id="wacode" placeholder="Código de 6 dígitos" style="padding:8px;border:1px solid #ccd;border-radius:8px;width:200px"> <button class="btn2" onclick="go('POST','/api/admin/whatsapp/verificar-codigo?codigo='+encodeURIComponent(document.getElementById('wacode').value))">2. Verificar código</button></p>
<p><input id="wapin" type="password" placeholder="PIN nuevo de 6 dígitos" style="padding:8px;border:1px solid #ccd;border-radius:8px;width:200px"> <button class="btn2" onclick="go('POST','/api/admin/whatsapp/registrar?pin='+encodeURIComponent(document.getElementById('wapin').value))">3. Activar número</button></p>
<p style="font-size:13px">Si los mensajes llegan pero no salen (error 10/2593181): <button class="btn2" onclick="if(confirm('¿Desvincular el número para volver a registrarlo en esta app?'))go('POST','/api/admin/whatsapp/desvincular')">Desvincular número</button> y luego vuelve a pulsar «3. Activar número» con tu PIN.</p>
<button class="btn2" onclick="go('GET','/api/admin/whatsapp/probar')">Probar WhatsApp</button><button onclick="go('POST','/api/admin/whatsapp/conectar')">Conectar WhatsApp (recibir mensajes)</button>
<p style="margin-top:10px"><input id="watest" placeholder="Tu celular (9 dígitos)" style="padding:8px;border:1px solid #ccd;border-radius:8px;width:200px"> <button class="btn2" onclick="go('POST','/api/admin/whatsapp/prueba?celular='+encodeURIComponent(document.getElementById('watest').value))">Enviar bienvenida de prueba</button></p>
<h2>6. Messenger e Instagram</h2><p>Mensajes a la página de Facebook y a su Instagram → leads del embudo, con respuesta desde la ficha. Para conectarlos usa "Conectar páginas" de la sección 2.</p>
<button class="btn2" onclick="go('GET','/api/admin/mensajes/probar')">Probar Messenger e Instagram</button>
<h2>Resultado</h2><pre id="out">Pulsa un botón…</pre></div>
<script>
function txt(s){const d=document.createElement('div');d.textContent=s==null?'':String(s);return d.innerHTML;}
function hora(i){if(!i)return 'nunca';const t=new Date(Date.parse(i)-5*36e5).toISOString();return t.slice(8,10)+'/'+t.slice(5,7)+' '+t.slice(11,16);}
async function estado(){const c=document.getElementById('estado');c.innerHTML='<p>Revisando…</p>';
try{const r=await fetch('/api/estado?detalle=1',{credentials:'same-origin'});if(r.status===401){location.href='/entrar';return;}const e=await r.json();if(!r.ok)throw new Error(e.error||('código '+r.status));
const f=(n,cls,p,d)=>'<div class="fila"><b>'+n+'</b><span class="pill '+cls+'">'+p+'</span><span>'+txt(d||'')+'</span></div>';const s=e.sync,m=e.meta||{},t=e.tiktok||{},w=e.whatsapp||{};
let h=f('Leads de Meta',m.configurado&&m.webhook&&m.pagina?'p-ok':'p-mal',m.configurado&&m.webhook&&m.pagina?'Conectado':'Falta configurar','Última revisión de formularios: '+hora(e.lastLeadsPoll));
h+=f('Métricas',s&&!s.ok?'p-mal':e.lastInsightsSync?'p-ok':'p-no',s&&!s.ok?'Con problemas':e.lastInsightsSync?'Al día':'Sin copiar','Última copia: '+hora(e.lastInsightsSync)+(s&&!s.ok&&s.completa?' (completa: '+hora(s.completa)+')':''));
if(s&&!s.ok)h+='<div class="err" style="margin-top:8px">'+(s.problemas||[]).map(txt).join('<br>')+'</div>';
if(s&&s.avisos&&s.avisos.length)h+='<p style="font-size:13px;color:#5D6785">'+s.avisos.map(txt).join('<br>')+'</p>';
h+=f('WhatsApp',w.configurado?'p-ok':'p-no',w.configurado?'Conectado':'Sin configurar',w.configurado?(w.bienvenida?'Con bienvenida automática':'Sin plantilla de bienvenida'):'');
const ms=e.mensajes||{};h+=f('Messenger e Instagram',ms.configurado?'p-ok':'p-no',ms.configurado?'Conectado':'Sin configurar',ms.configurado?'Último mensaje recibido: '+hora(ms.ultimo):'');
h+=f('TikTok',t.conectado?'p-ok':'p-no',t.conectado?'Conectado':'Sin conectar','');
h+=f('Leads guardados','p-no',(e.leads||[]).filter(x=>x.source!=='eliminado').reduce((a,x)=>a+x.n,0),(e.leads||[]).filter(x=>x.source!=='eliminado').map(x=>(x.source||'manual')+': '+x.n).join(', '));
const er=(e.errores||[]);h+='<details style="margin:10px 0"><summary style="cursor:pointer;font-weight:600">Últimos errores ('+er.length+')</summary>'+(er.length?er.map(x=>'<p style="font-size:13px"><b>'+hora(x.at)+'</b> '+txt(x.donde)+'<br>'+txt(x.error)+'</p>').join(''):'<p>Ninguno.</p>')+'</details>';c.innerHTML=h;}
catch(e){c.innerHTML='<div class="err">No se pudo leer el estado: '+txt(e.message)+'</div>';}}
estado();
async function go(m,u){const o=document.getElementById('out');o.textContent='Procesando… (puede tardar hasta un minuto)';try{const r=await fetch(u,{method:m,credentials:'same-origin'});o.textContent=JSON.stringify(await r.json(),null,2);}catch(e){o.textContent='Error: '+e.message;}}
async function pullLeads(days){const o=document.getElementById('out');let i=0,n=0,found=0,total=0,errs=[];o.textContent='Revisando formularios…';
try{for(let k=0;k<40;k++){const r=await (await fetch('/api/admin/meta/leads?dias='+days+'&inicio='+i,{method:'POST',credentials:'same-origin'})).json();
if(!r.ok){o.textContent=JSON.stringify(r,null,2);return;}total=r.formularios;n+=r.nuevos;found+=r.encontrados;if(r.errores)errs=errs.concat(r.errores);
o.textContent='Revisando formularios '+r.revisados+' de '+total+'… nuevos hasta ahora: '+n;if(r.siguiente==null)break;i=r.siguiente;}
o.textContent=JSON.stringify({ok:true,formularios_revisados:total,leads_encontrados:found,nuevos:n,errores:errs.slice(0,5)},null,2);}catch(e){o.textContent='Error: '+e.message;}}
async function backfill(days){const o=document.getElementById('out');const d=n=>{const x=new Date(Date.now()-5*36e5+n*864e5);return x.toISOString().slice(0,10)};const res=[];for(let k=0;k*15<days;k++){const hasta=d(-(15*k+1)),desde=d(-Math.min(15*(k+1),days));o.textContent='Copiando '+desde+' a '+hasta+'… ('+(k+1)+' de '+Math.ceil(days/15)+')';try{const r=await fetch('/api/admin/sync?desde='+desde+'&hasta='+hasta+(k===0?'&entidades=1':''),{method:'POST',credentials:'same-origin'});res.push(await r.json());}catch(e){res.push({desde,hasta,error:e.message});}}o.textContent=JSON.stringify(res,null,2);}
async function ttAuth(){const r=await (await fetch('/api/admin/tiktok/url',{credentials:'same-origin'})).json();if(r.url)location.href=r.url;else document.getElementById('out').textContent='Falta la variable TIKTOK_APP_ID en Cloudflare.';}
</script></body></html>`;
}
