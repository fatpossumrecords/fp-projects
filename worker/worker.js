/* ============================================================
   FAT POSSUM — Project Management API (Cloudflare Worker + D1)

   Routes
     POST /auth/google              exchange a Google ID token for an app session
     POST /auth/dev                 local-only login (needs DEV_BYPASS_EMAIL in .dev.vars)
     GET  /api/bootstrap            me + settings + artists + users
     GET/POST        /api/:table    list / create   (releases, projects, milestones, social, artists)
     GET/PUT/DELETE  /api/:table/:id
     POST /api/projects/:id/milestones/generate   create internal dates from templates
     PUT  /api/settings/:key
     GET  /api/users · PUT /api/users/:email      (role changes: admin only)
     POST /api/artists/:id/share · DELETE ...     read-only social share link
     POST /api/import               bulk insert rows from the CSV importer (admin)
     POST /api/sync                 run the Google Calendar sync now (admin)
     GET  /api/sync/log
     GET  /share/:token             public, read-only artist social calendar

   Google Calendar is synced both ways:
     app → Google  every release / milestone write upserts its event
     Google → app  the cron trigger (every 5 min) reads incremental changes
                   with a syncToken. Date/title edits flow back, new events
                   become records, deleted events delete milestones and unlink
                   releases (a release is never deleted from Google's side).
   ============================================================ */

const SESSION_DAYS = 7;
const SEP = ' — ';   // separator in release event titles

// ── TABLE CONFIG ─────────────────────────────────────────────
const TABLES = {
  releases: {
    table: 'releases', dateCol: 'release_date', order: 'release_date, artist', cal: 'release',
    cols: ['project_id', 'format_key', 'kind', 'artist', 'title', 'format', 'release_date', 'pm', 'status', 'territory', 'label', 'catalog', 'notes'],
    required: ['artist', 'title'],
  },
  projects: {
    table: 'projects', dateCol: 'release_date', order: 'release_date DESC',
    cols: ['name', 'artist', 'title', 'release_date', 'label', 'catalog', 'territory', 'pm', 'status', 'data', 'doc_id', 'doc_url'],
    json: ['data'], required: ['artist', 'title'],
  },
  milestones: {
    table: 'milestones', dateCol: 'date', order: 'date', cal: 'milestone',
    cols: ['project_id', 'type', 'title', 'date', 'done', 'owner', 'notes', 'gcal'],
    required: ['title', 'date'],
  },
  social: {
    table: 'social_posts', dateCol: 'date', order: 'date, time',
    cols: ['date', 'time', 'artist', 'project_id', 'platform', 'platforms', 'posted', 'post_type', 'caption', 'asset_url', 'link_url', 'status', 'owner', 'notes', 'shared'],
    json: ['platforms', 'posted'], jsonArrays: ['platforms'], required: ['date'],
  },
  artists: {
    table: 'artists', order: 'name COLLATE NOCASE',
    cols: ['name', 'color', 'hometown', 'genre', 'socials', 'notes', 'profile'],
    json: ['socials', 'profile'], required: ['name'],
  },
  contacts: {
    table: 'contacts', order: 'name COLLATE NOCASE', key: c => norm(c.name),
    cols: ['name', 'role', 'company', 'email', 'phone', 'notes'], required: ['name'],
  },
  playlists: {
    table: 'playlists', order: 'dsp, name COLLATE NOCASE', key: p => playlistKey(p.dsp, p.name),
    cols: ['dsp', 'name', 'url', 'curator', 'notes'], required: ['name'],
  },
};

const norm = s => String(s || '').trim().toLowerCase();
const playlistKey = (dsp, name) => norm(dsp) + '|' + norm(name);

// ── ENTRY ────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    try {
      const res = await route(request, url, env, ctx);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status, cors);
      console.error(e);
      return json({ error: 'Server error: ' + e.message }, 500, cors);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCalendarSync(env));
    // Scheduled Chartmetric pulls are paused (they used up the API credits); manual lookups still work.
    if (env.CHARTMETRIC_SCHEDULED === 'true') ctx.waitUntil(scheduledChartmetric(env));
    ctx.waitUntil(checkSharedDrive(env));
  },
};

class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : (allowed[0] || ''),
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin',
  };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const now = () => new Date().toISOString();

async function body(request) {
  try { return await request.json(); } catch { throw new HttpError(400, 'Invalid JSON body'); }
}

// ── ROUTER ───────────────────────────────────────────────────
async function route(request, url, env, ctx) {
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const m = request.method;

  if (parts[0] === 'auth' && parts[1] === 'google' && m === 'POST') return loginGoogle(request, env);
  if (parts[0] === 'auth' && parts[1] === 'dev' && m === 'POST') return loginDev(env);
  if (parts[0] === 'share' && parts[1] && m === 'GET') return shareView(parts[1], env);
  if (parts[0] !== 'api') throw new HttpError(404, 'Not found');
  if (parts[1] === 'muse') return museRoute(request, url, env, parts.slice(2));

  const user = await requireUser(request, env);
  const canWrite = user.role === 'admin' || user.role === 'editor';
  const isAdmin = user.role === 'admin';
  const write = () => { if (!canWrite) throw new HttpError(403, 'Read-only account'); };
  const admin = () => { if (!isAdmin) throw new HttpError(403, 'Admin only'); };
  const [, res, id, sub, sub2] = parts;

  if (res === 'bootstrap') return json(await bootstrap(user, env));

  if (res === 'settings' && id && m === 'PUT') {
    write();
    const b = await body(request);
    await env.DB.prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = ?3, updated_by = ?4')
      .bind(id, JSON.stringify(b.value), now(), user.email).run();
    return json({ ok: true });
  }

  if (res === 'users') {
    if (m === 'GET') return json((await env.DB.prepare('SELECT email, name, picture, role, last_login FROM users ORDER BY name').all()).results);
    if (m === 'PUT' && id) {
      admin();
      const b = await body(request);
      if (!['admin', 'editor', 'viewer', 'disabled'].includes(b.role)) throw new HttpError(400, 'Bad role');
      await env.DB.prepare('INSERT INTO users (email, name, role) VALUES (?1, ?2, ?3) ON CONFLICT(email) DO UPDATE SET role = ?3')
        .bind(id.toLowerCase(), b.name || null, b.role).run();
      return json({ ok: true });
    }
  }

  // Presence: heartbeat from an open editor; returns who else has the same record open.
  if (res === 'presence' && m === 'POST') {
    const b = await body(request);
    const resource = String(b.resource || '').slice(0, 120);
    if (!/^[a-z_]+\/[\w-]+$/.test(resource)) throw new HttpError(400, 'Bad resource');
    const t = Date.now();
    if (b.leave) {
      await env.DB.prepare('DELETE FROM presence WHERE resource = ? AND email = ?').bind(resource, user.email).run();
      return json({ ok: true });
    }
    await env.DB.batch([
      env.DB.prepare('INSERT INTO presence (resource, email, name, editing, at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(resource, email) DO UPDATE SET name = ?3, editing = ?4, at = ?5')
        .bind(resource, user.email, user.name || null, b.editing ? 1 : 0, t),
      env.DB.prepare('DELETE FROM presence WHERE at < ?').bind(t - 3600e3),
    ]);
    const others = (await env.DB.prepare('SELECT email, name, editing FROM presence WHERE resource = ? AND email != ? AND at > ? ORDER BY name')
      .bind(resource, user.email, t - 50e3).all()).results.map(r => ({ ...r, editing: !!r.editing }));
    const [table, rid] = resource.split('/');
    const latest = TABLES[table] ? await env.DB.prepare(`SELECT updated_at, updated_by FROM ${TABLES[table].table} WHERE id = ?`).bind(rid).first() : null;
    return json({ others, latest });
  }

  if (res === 'sync') {
    if (id === 'log') return json((await env.DB.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 100').all()).results);
    admin();
    if (id === 'reset') await env.DB.prepare("DELETE FROM sync_state WHERE key LIKE 'synctoken:%'").run();
    const summary = await runCalendarSync(env);
    return json(summary);
  }

  if (res === 'dashboard' && id === 'listeners' && m === 'GET') return json(await dashboardListeners(env));
  if (res === 'linkinfo' && m === 'GET') return json(await linkInfo(url.searchParams.get('url') || ''));
  if (res === 'followers' && m === 'POST') return json(await fetchFollowers(await body(request), env));
  if (res === 'chartmetric') {
    if (!env.CHARTMETRIC_REFRESH_TOKEN) throw new HttpError(400, 'Chartmetric isn’t connected (needs CHARTMETRIC_REFRESH_TOKEN)');
    if (id === 'search' && m === 'GET') return json(await cmSearch(url.searchParams.get('q') || '', env));
    if (id === 'artist' && sub && m === 'GET') return json(await cmArtist(sub, env, { growth: false }));
  }

  if (res === 'lookup' && id === 'artist' && m === 'GET') {
    return json(sub ? await lookupArtist(sub, url.searchParams.get('name') || '', env) : await searchArtists(url.searchParams.get('q') || ''));
  }

  if (res === 'import' && m === 'POST') {
    admin();
    return json(await bulkImport(await body(request), user, env, ctx));
  }

  if (res === 'artists' && id && sub === 'share') {
    write();
    if (m === 'POST') {
      const token = randomToken();
      await env.DB.prepare('UPDATE artists SET share_token = ? WHERE id = ?').bind(token, id).run();
      return json({ share_token: token });
    }
    if (m === 'DELETE') {
      await env.DB.prepare('UPDATE artists SET share_token = NULL WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }
  }

  if (res === 'projects' && id && sub === 'tour' && sub2 === 'pull' && m === 'POST') {
    write();
    if (!env.CHARTMETRIC_REFRESH_TOKEN) throw new HttpError(400, 'Chartmetric isn’t connected (needs CHARTMETRIC_REFRESH_TOKEN)');
    const r = await pullProjectTour(id, { email: user.email }, env, true);
    return json({ ...r, project: await getRow(TABLES.projects, id, env) });
  }

  // All tour dates (Tour Dates page): project tours + shows for artists without a project.
  if (res === 'tour') {
    if (!id && m === 'GET') return json(await tourList(env));
    if (!id && m === 'POST') { write(); return json(await tourAdd(await body(request), user, env)); }
    if (id === 'edit' && m === 'POST') { write(); const b = await body(request); return json(await tourEdit(b.refs, b.fields, user, env)); }
    if (id === 'delete' && m === 'POST') { write(); return json(await tourDelete((await body(request)).refs, user, env)); }
  }

  // Project Doc / Budget & Ads Sheets, written by the app's own Google account (shared drive).
  if (res === 'projects' && id && (sub === 'gdoc' || sub === 'gsheet') && m === 'POST') {
    write();
    const create = url.searchParams.get('new') === '1';
    return json(sub === 'gdoc' ? await saveProjectDoc(id, await body(request), env, { create }) : await saveProjectSheet(id, await body(request), env, { create }));
  }

  if (res === 'projects' && id && sub === 'milestones' && sub2 === 'generate' && m === 'POST') {
    write();
    return json(await generateMilestones(id, user, env, ctx));
  }

  const cfg = TABLES[res];
  if (!cfg) throw new HttpError(404, 'Unknown resource');

  if (!id && m === 'GET') return json(await listRows(cfg, url.searchParams, env));
  if (!id && m === 'POST') { write(); return json(await createRow(res, cfg, await body(request), user, env, ctx), 201); }
  if (id && m === 'GET') {
    const row = await getRow(cfg, id, env);
    if (!row) throw new HttpError(404, 'Not found');
    return json(row);
  }
  if (id && m === 'PUT') { write(); return json(await updateRow(res, cfg, id, await body(request), user, env, ctx)); }
  if (id && m === 'DELETE') { write(); await deleteRow(res, cfg, id, user, env, ctx); return json({ ok: true }); }

  throw new HttpError(405, 'Method not allowed');
}

// ── AUTH ─────────────────────────────────────────────────────
async function loginGoogle(request, env) {
  const { credential } = await body(request);
  if (!credential) throw new HttpError(400, 'Missing credential');
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
  if (!r.ok) throw new HttpError(401, 'Google rejected the sign-in token');
  const info = await r.json();
  if (info.aud !== env.GOOGLE_CLIENT_ID) throw new HttpError(401, 'Token audience mismatch');
  if (String(info.email_verified) !== 'true') throw new HttpError(401, 'Email not verified');
  const email = String(info.email || '').toLowerCase();
  const domain = (env.ALLOWED_DOMAIN || '').toLowerCase();
  return issueSession({ email, name: info.name, picture: info.picture }, env, domain && !email.endsWith('@' + domain));
}

async function loginDev(env) {
  if (!env.DEV_BYPASS_EMAIL) throw new HttpError(404, 'Not found');
  return issueSession({ email: env.DEV_BYPASS_EMAIL.toLowerCase(), name: 'Dev User', picture: '' }, env, false);
}

// Anyone on the company domain gets in as an editor; outside addresses only
// if an admin has added them on the Users screen.
async function issueSession(profile, env, outsideDomain) {
  const existing = await env.DB.prepare('SELECT role FROM users WHERE email = ?').bind(profile.email).first();
  let role = existing?.role;
  if (profile.email === String(env.ADMIN_EMAIL || '').toLowerCase()) role = 'admin';
  if (!role) {
    if (outsideDomain) throw new HttpError(403, 'Only Fat Possum accounts can sign in. Ask an admin to add you.');
    role = 'editor';
  }
  if (role === 'disabled') throw new HttpError(403, 'Your access has been disabled. Contact an admin.');
  await env.DB.prepare(`INSERT INTO users (email, name, picture, role, last_login) VALUES (?1, ?2, ?3, ?4, ?5)
    ON CONFLICT(email) DO UPDATE SET name = ?2, picture = ?3, role = ?4, last_login = ?5`)
    .bind(profile.email, profile.name || null, profile.picture || null, role, now()).run();
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const token = await signSession({ email: profile.email, exp }, env);
  return json({ token, user: { ...profile, role } });
}

async function requireUser(request, env) {
  const h = request.headers.get('Authorization') || '';
  const payload = await verifySession(h.startsWith('Bearer ') ? h.slice(7) : '', env);
  if (!payload) throw new HttpError(401, 'Not signed in');
  const u = await env.DB.prepare('SELECT email, name, picture, role FROM users WHERE email = ?').bind(payload.email).first();
  if (!u || u.role === 'disabled') throw new HttpError(401, 'Access revoked');
  return u;
}

async function hmacKey(env) {
  if (!env.SESSION_SECRET) throw new Error('SESSION_SECRET is not set');
  return crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function signSession(payload, env) {
  const p = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(p));
  return p + '.' + b64url(new Uint8Array(sig));
}

async function verifySession(token, env) {
  const [p, s] = String(token).split('.');
  if (!p || !s) return null;
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), b64urlDecode(s), new TextEncoder().encode(p));
  if (!ok) return null;
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
  return payload.exp > Date.now() ? payload : null;
}

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  return Uint8Array.from(s, c => c.charCodeAt(0));
}
function randomToken() { return b64url(crypto.getRandomValues(new Uint8Array(18))); }

// ── BOOTSTRAP ────────────────────────────────────────────────
async function bootstrap(user, env) {
  const [settings, artists, users, contacts, playlists] = await env.DB.batch([
    env.DB.prepare('SELECT key, value FROM settings'),
    env.DB.prepare('SELECT * FROM artists ORDER BY name COLLATE NOCASE'),
    env.DB.prepare("SELECT email, name, picture, role FROM users WHERE role != 'disabled' ORDER BY name"),
    env.DB.prepare('SELECT id, name, role, company, email, phone FROM contacts ORDER BY name COLLATE NOCASE'),
    env.DB.prepare('SELECT id, dsp, name, url FROM playlists ORDER BY dsp, name COLLATE NOCASE'),
  ]);
  const s = {};
  for (const r of settings.results) { try { s[r.key] = JSON.parse(r.value); } catch { /* skip bad row */ } }
  // The app writes Docs / Sheets through the shared drive only once checkSharedDrive has passed.
  const driveOk = !!(env.DRIVE_FOLDER_ID && env.GOOGLE_SA_EMAIL && env.GOOGLE_SA_KEY
    && await env.DB.prepare('SELECT 1 FROM sync_state WHERE key = ?').bind('drive_check:' + env.DRIVE_FOLDER_ID).first());
  return {
    me: user,
    settings: s,
    artists: artists.results.map(a => decode(TABLES.artists, a)),
    users: users.results,
    contacts: contacts.results,
    playlists: playlists.results,
    calendar: { releases: env.CAL_RELEASES_ID || null, internal: env.CAL_INTERNAL_ID || null },
    sources: { chartmetric: !!env.CHARTMETRIC_REFRESH_TOKEN, youtube: !!env.YOUTUBE_API_KEY, spotify: !!(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET),
      shared_drive: driveOk },
  };
}

// ── GENERIC CRUD ─────────────────────────────────────────────
function decode(cfg, row) {
  if (!row) return row;
  for (const c of cfg.json || []) {
    const empty = (cfg.jsonArrays || []).includes(c) ? [] : {};
    try { row[c] = row[c] ? JSON.parse(row[c]) : empty; } catch { row[c] = empty; }
  }
  return row;
}

function pick(cfg, b) {
  const out = {};
  for (const c of cfg.cols) {
    if (!(c in b)) continue;
    let v = b[c];
    if ((cfg.json || []).includes(c)) v = JSON.stringify(v || ((cfg.jsonArrays || []).includes(c) ? [] : {}));
    else if (typeof v === 'boolean') v = v ? 1 : 0;
    else if (v === '') v = null;
    out[c] = v;
  }
  return out;
}

async function listRows(cfg, q, env) {
  const where = [], args = [];
  if (cfg.dateCol && q.get('from')) { where.push(`${cfg.dateCol} >= ?`); args.push(q.get('from')); }
  if (cfg.dateCol && q.get('to')) { where.push(`${cfg.dateCol} <= ?`); args.push(q.get('to')); }
  if (q.get('project_id') && cfg.cols.includes('project_id')) { where.push('project_id = ?'); args.push(q.get('project_id')); }
  if (q.get('artist') && cfg.cols.includes('artist')) { where.push('artist = ? COLLATE NOCASE'); args.push(q.get('artist')); }
  const sql = `SELECT * FROM ${cfg.table}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY ${cfg.order} LIMIT 5000`;
  const r = await env.DB.prepare(sql).bind(...args).all();
  // Lists skip the big JSON blob on projects; the editor loads it per id.
  return r.results.map(row => (cfg.table === 'projects' ? (delete row.data, row) : decode(cfg, row)));
}

async function getRow(cfg, id, env) {
  return decode(cfg, await env.DB.prepare(`SELECT * FROM ${cfg.table} WHERE id = ?`).bind(id).first());
}

async function insertRow(cfg, fields, user, env) {
  const id = fields.id || crypto.randomUUID();
  const row = { ...fields, id, updated_at: fields.updated_at || now(), updated_by: user.email };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO ${cfg.table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...keys.map(k => row[k] ?? null)).run();
  return id;
}

async function patchRow(cfg, id, fields, user, env, updatedAt = now()) {
  const keys = Object.keys(fields);
  await env.DB.prepare(`UPDATE ${cfg.table} SET ${keys.map(k => k + ' = ?').join(', ')}${keys.length ? ', ' : ''}updated_at = ?, updated_by = ? WHERE id = ?`)
    .bind(...keys.map(k => fields[k] ?? null), updatedAt, user.email, id).run();
}

async function ensureArtist(name, user, env) {
  if (!name) return;
  await env.DB.prepare('INSERT OR IGNORE INTO artists (id, name, updated_at, updated_by) VALUES (?, ?, ?, ?)')
    .bind(crypto.randomUUID(), String(name).trim(), now(), user.email).run();
}

async function createRow(res, cfg, b, user, env, ctx) {
  const fields = pick(cfg, b);
  for (const r of cfg.required || []) if (!fields[r]) throw new HttpError(400, `${r} is required`);
  if (cfg.key) fields[cfg.table === 'contacts' ? 'name_key' : 'pl_key'] = cfg.key(fields);
  const id = await insertRow(cfg, fields, user, env);
  if (fields.artist && res !== 'artists') await ensureArtist(fields.artist, user, env);
  await afterWrite(res, id, user, env, ctx);
  return getRow(cfg, id, env);
}

async function updateRow(res, cfg, id, b, user, env, ctx) {
  const current = await getRow(cfg, id, env);
  if (!current) throw new HttpError(404, 'Not found');
  // Optimistic locking: the client sends the updated_at it loaded. If someone
  // else saved in between, refuse instead of silently overwriting their edit.
  if (b._expected_updated_at && b._expected_updated_at !== current.updated_at) {
    throw new HttpError(409, `${current.updated_by || 'Someone'} saved this at ${current.updated_at}. Reload to see their changes.`, { current });
  }
  const fields = pick(cfg, b);
  for (const r of cfg.required || []) if (r in fields && !fields[r]) throw new HttpError(400, `${r} is required`);
  if (cfg.key) fields[cfg.table === 'contacts' ? 'name_key' : 'pl_key'] = cfg.key({ ...current, ...fields });
  await patchRow(cfg, id, fields, user, env);
  if (fields.artist && res !== 'artists') await ensureArtist(fields.artist, user, env);

  if (res === 'projects' && b._shift_milestones && current.release_date && fields.release_date && fields.release_date !== current.release_date) {
    const delta = daysBetween(current.release_date, fields.release_date);
    const ms = await env.DB.prepare('SELECT id, date FROM milestones WHERE project_id = ? AND done = 0').bind(id).all();
    for (const m of ms.results) await patchRow(TABLES.milestones, m.id, { date: addDays(m.date, delta) }, user, env);
    ctx.waitUntil(pushMany(env, 'milestone', ms.results.map(m => m.id)));
  }
  await afterWrite(res, id, user, env, ctx);
  return getRow(cfg, id, env);
}

async function deleteRow(res, cfg, id, user, env, ctx) {
  const row = await getRow(cfg, id, env);
  if (!row) return;
  await env.DB.prepare(`DELETE FROM ${cfg.table} WHERE id = ?`).bind(id).run();
  // Deleting a project-linked row on the schedule removes its Formats / Timeline
  // entry too, so it doesn't come back the next time the project is saved.
  if (res === 'releases' && row.project_id && row.format_key) {
    const p = await getRow(TABLES.projects, row.project_id, env);
    const list = p?.data?.[row.kind === 'timeline' ? 'timeline' : 'formats'];
    if (Array.isArray(list) && list.some(x => x.key === row.format_key)) {
      p.data[row.kind === 'timeline' ? 'timeline' : 'formats'] = list.filter(x => x.key !== row.format_key);
      await patchRow(TABLES.projects, p.id, { data: JSON.stringify(p.data) }, user, env);
    }
  }
  if (cfg.cal === 'release' && row.gcal_event_id) ctx.waitUntil(releaseEventLeft(env, row.id, row.gcal_event_id).catch(e => logSync(env, 'error', 'release delete: ' + e.message)));
  else if (cfg.cal && row.gcal_event_id) ctx.waitUntil(deleteEvent(env, cfg.cal, row.gcal_event_id));
  if (res === 'projects') {
    const ms = await env.DB.prepare('SELECT gcal_event_id FROM milestones WHERE project_id = ? AND gcal_event_id IS NOT NULL').bind(id).all();
    // Timeline items mean nothing without their project; format rows stay on the schedule.
    const tl = await env.DB.prepare("SELECT gcal_event_id FROM releases WHERE project_id = ? AND kind = 'timeline' AND gcal_event_id IS NOT NULL").bind(id).all();
    ctx.waitUntil(Promise.all(tl.results.map(r => deleteEvent(env, 'release', r.gcal_event_id))));
    await env.DB.batch([
      env.DB.prepare("DELETE FROM releases WHERE project_id = ? AND kind = 'timeline'").bind(id),
      env.DB.prepare('DELETE FROM milestones WHERE project_id = ?').bind(id),
      // Release-schedule rows stay; they just stop being tied to the project.
      env.DB.prepare('UPDATE releases SET project_id = NULL, format_key = NULL WHERE project_id = ?').bind(id),
    ]);
    ctx.waitUntil(Promise.all(ms.results.map(m => deleteEvent(env, 'milestone', m.gcal_event_id))));
  }
}

async function afterWrite(res, id, user, env, ctx) {
  if (res === 'releases') { await writeThroughFormat(id, user, env); ctx.waitUntil(pushRecord(env, 'release', id)); }
  if (res === 'milestones') ctx.waitUntil(pushRecord(env, 'milestone', id));
  if (res === 'projects') {
    await syncProjectReleases(id, user, env, ctx);
    await learnFromProject(id, user, env);
    await adoptShows(id, user, env);
  }
}

// Every project save teaches the shared libraries, so the next project for the
// same artist (or with the same people / playlists) fills itself in:
//   artist profile  website, genre, hometown, RIYL, socials, DSP links, team, logo
//   contacts        everyone on the team list
//   playlists       every playlist name + link
async function learnFromProject(projectId, user, env) {
  const p = await getRow(TABLES.projects, projectId, env);
  if (!p) return;
  const d = p.data || {};
  const a = await env.DB.prepare('SELECT id, profile FROM artists WHERE name = ? COLLATE NOCASE').bind(p.artist).first();
  if (a) {
    let prof = {};
    try { prof = JSON.parse(a.profile || '{}') || {}; } catch { prof = {}; }
    for (const k of ['website', 'genre', 'hometown', 'riyl', 'chartmetric_id']) if (String(d[k] || '').trim()) prof[k] = d[k];
    for (const group of ['social', 'dsp_links']) {
      prof[group] ||= {};
      for (const [k, v] of Object.entries(d[group] || {})) if (String(v || '').trim()) prof[group][k] = v;
    }
    // Follower counts: keep whichever reading is newest per platform.
    prof.followers ||= {};
    for (const [k, v] of Object.entries(d.followers || {})) {
      if (v && v.count !== '' && v.count != null && (!prof.followers[k] || String(v.asof || '') >= String(prof.followers[k].asof || ''))) prof.followers[k] = v;
    }
    for (const extra of ['social_extra', 'dsp_extra']) {
      const rows = (d[extra] || []).filter(x => String(x.url || '').trim());
      if (rows.length) prof[extra] = rows;
    }
    const team = (d.team || []).filter(t => String(t.name || '').trim());
    if (team.length) prof.team = team;
    if (String(d.assets?.logo || '').trim()) prof.logo = d.assets.logo;
    await env.DB.prepare('UPDATE artists SET profile = ?, hometown = COALESCE(?, hometown), genre = COALESCE(?, genre), updated_at = ?, updated_by = ? WHERE id = ?')
      .bind(JSON.stringify(prof), d.hometown || null, d.genre || null, now(), user.email, a.id).run();
  }
  const stmts = [];
  for (const t of d.team || []) {
    if (!String(t.name || '').trim()) continue;
    stmts.push(env.DB.prepare(`INSERT INTO contacts (id, name_key, name, role, company, email, phone, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
      ON CONFLICT(name_key) DO UPDATE SET name = ?3, role = COALESCE(NULLIF(?4, ''), role), company = COALESCE(NULLIF(?5, ''), company),
        email = COALESCE(NULLIF(?6, ''), email), phone = COALESCE(NULLIF(?7, ''), phone), updated_at = ?8, updated_by = ?9`)
      .bind(crypto.randomUUID(), norm(t.name), t.name.trim(), t.role || '', t.company || '', t.email || '', t.phone || '', now(), user.email));
  }
  for (const pl of d.playlists || []) {
    if (!String(pl.name || '').trim()) continue;
    stmts.push(env.DB.prepare(`INSERT INTO playlists (id, pl_key, dsp, name, url, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      ON CONFLICT(pl_key) DO UPDATE SET url = COALESCE(NULLIF(?5, ''), url), updated_at = ?6, updated_by = ?7`)
      .bind(crypto.randomUUID(), playlistKey(pl.dsp, pl.name), pl.dsp || null, pl.name.trim(), pl.url || '', now(), user.email));
  }
  if (stmts.length) await env.DB.batch(stmts);
}

// A project's FORMATS list drives its rows on the release schedule: one row per
// format, kept in step with the project's headline fields on every save.
async function syncProjectReleases(projectId, user, env, ctx) {
  const p = await getRow(TABLES.projects, projectId, env);
  const formats = (p.data?.formats || []).filter(f => f && f.key && (f.format || f.title));
  // Timeline items saved before they carried keys get one now, so their schedule rows stay linked.
  if (Array.isArray(p.data?.timeline) && p.data.timeline.some(t => t && !t.key)) {
    for (const t of p.data.timeline) if (t && !t.key) t.key = crypto.randomUUID().slice(0, 8);
    await env.DB.prepare('UPDATE projects SET data = ? WHERE id = ?').bind(JSON.stringify(p.data), projectId).run();
  }
  const timeline = (p.data?.timeline || []).filter(t => t && t.key && String(t.item || '').trim());
  const existing = (await env.DB.prepare('SELECT * FROM releases WHERE project_id = ? AND format_key IS NOT NULL').bind(projectId).all()).results;
  const byKey = Object.fromEntries(existing.map(r => [r.format_key, r]));
  const touched = [];
  const wanted = [
    ...formats.map(f => ({
      project_id: projectId, format_key: f.key, kind: 'format',
      artist: p.artist, title: f.title || p.title, format: f.format || null,
      release_date: f.release_date || p.release_date || null,
      pm: p.pm, status: f.status || p.status, territory: f.territory || p.territory, label: p.label,
      catalog: f.catalog || p.catalog || null,
    })),
    // Timeline items (announce, singles, video…) sit on the schedule beside the formats.
    ...timeline.map(t => ({
      project_id: projectId, format_key: t.key, kind: 'timeline',
      artist: p.artist, title: t.item.trim(), format: null, release_date: t.date || null,
      pm: p.pm, status: p.status, territory: p.territory, label: p.label, catalog: null,
    })),
  ];
  for (const fields of wanted) {
    const f = { key: fields.format_key };
    const cur = byKey[f.key];
    if (!cur) touched.push(await insertRow(TABLES.releases, fields, user, env));
    else {
      const changed = Object.keys(fields).some(k => (cur[k] ?? null) !== (fields[k] ?? null));
      if (changed) { await patchRow(TABLES.releases, cur.id, fields, user, env); touched.push(cur.id); }
      delete byKey[f.key];
    }
  }
  for (const gone of Object.values(byKey)) {
    await env.DB.prepare('DELETE FROM releases WHERE id = ?').bind(gone.id).run();
    if (gone.gcal_event_id) await releaseEventLeft(env, gone.id, gone.gcal_event_id).catch(e => logSync(env, 'error', 'release delete: ' + e.message));
  }
  ctx.waitUntil(pushMany(env, 'release', touched));
  // Milestone event titles include the artist name.
  const ms = await env.DB.prepare('SELECT id FROM milestones WHERE project_id = ?').bind(projectId).all();
  ctx.waitUntil(pushMany(env, 'milestone', ms.results.map(m => m.id)));
}

// A release row generated from a project format is edited in two places (the
// schedule and the project). Copy schedule-side edits back into the project's
// format entry so the next project save doesn't revert them.
const FORMAT_FIELDS = { title: 'title', format: 'format', release_date: 'release_date', status: 'status', territory: 'territory', catalog: 'catalog' };
async function writeThroughFormat(releaseId, user, env) {
  const r = await env.DB.prepare('SELECT * FROM releases WHERE id = ?').bind(releaseId).first();
  if (!r?.project_id || !r.format_key) return;
  const p = await getRow(TABLES.projects, r.project_id, env);
  if (r.kind === 'timeline') {
    const t = (p?.data?.timeline || []).find(x => x.key === r.format_key);
    if (!t) return;
    if (t.item === r.title && (t.date || null) === (r.release_date || null)) return;
    t.item = r.title; t.date = r.release_date || '';
    return patchRow(TABLES.projects, p.id, { data: JSON.stringify(p.data) }, user, env);
  }
  const f = (p?.data?.formats || []).find(x => x.key === r.format_key);
  if (!f) return;
  let changed = false;
  for (const [col, fk] of Object.entries(FORMAT_FIELDS)) {
    // Store only true overrides; a value equal to the project's own stays blank
    // so the format keeps inheriting later project-level changes.
    const v = col !== 'format' && (r[col] ?? null) === (p[col] ?? null) ? '' : (r[col] ?? '');
    if ((f[fk] ?? '') !== v) { f[fk] = v; changed = true; }
  }
  if (changed) await patchRow(TABLES.projects, p.id, { data: JSON.stringify(p.data) }, user, env);
}

async function generateMilestones(projectId, user, env, ctx) {
  const p = await getRow(TABLES.projects, projectId, env);
  if (!p) throw new HttpError(404, 'Project not found');
  if (!p.release_date) throw new HttpError(400, 'Set a release date first — internal dates are counted back from it');
  const tRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'milestone_templates'").first();
  const templates = tRow ? JSON.parse(tRow.value) : [];
  const have = new Set((await env.DB.prepare('SELECT type FROM milestones WHERE project_id = ?').bind(projectId).all()).results.map(r => r.type));
  const created = [];
  for (const t of templates) {
    if (!t.key || have.has(t.key)) continue;
    created.push(await insertRow(TABLES.milestones, {
      project_id: projectId, type: t.key, title: t.title, date: addDays(p.release_date, Number(t.offset) || 0), done: 0, owner: t.owner || null,
    }, user, env));
  }
  ctx.waitUntil(pushMany(env, 'milestone', created));
  return { created: created.length };
}

// ── IMPORT ───────────────────────────────────────────────────
async function bulkImport(b, user, env, ctx) {
  const cfg = TABLES[b.table];
  if (!cfg || !Array.isArray(b.rows)) throw new HttpError(400, 'Bad import');
  const rows = Array.isArray(b.rows) ? b.rows.slice(0, 5000) : [];
  let inserted = 0, skipped = 0;
  const artists = new Set();
  const stmts = [];
  for (const raw of rows) {
    const fields = pick(cfg, raw);
    if ((cfg.required || []).some(r => !fields[r])) { skipped++; continue; }
    const row = { ...fields, id: crypto.randomUUID(), updated_at: now(), updated_by: user.email };
    const keys = Object.keys(row);
    stmts.push(env.DB.prepare(`INSERT INTO ${cfg.table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).bind(...keys.map(k => row[k] ?? null)));
    if (fields.artist) artists.add(String(fields.artist).trim());
    inserted++;
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  for (const a of artists) await ensureArtist(a, user, env);
  // Imported releases get their calendar events on the next cron run (see backfill in runCalendarSync).
  return { inserted, skipped };
}

// ── PUBLIC SHARE ─────────────────────────────────────────────
async function shareView(token, env) {
  const artist = await env.DB.prepare('SELECT id, name, color FROM artists WHERE share_token = ?').bind(token).first();
  if (!artist) throw new HttpError(404, 'This link is no longer active');
  const from = addDays(new Date().toISOString().slice(0, 10), -30);
  const [posts, releases] = await env.DB.batch([
    env.DB.prepare(`SELECT date, time, platform, platforms, posted, post_type, caption, asset_url, link_url, status FROM social_posts
      WHERE artist = ? COLLATE NOCASE AND shared = 1 AND date >= ? ORDER BY date, time LIMIT 1000`).bind(artist.name, from),
    env.DB.prepare(`SELECT title, format, kind, release_date FROM releases WHERE artist = ? COLLATE NOCASE AND release_date >= ?
      AND (status IS NULL OR status NOT IN ('Cancelled', 'On Hold')) ORDER BY release_date`).bind(artist.name, from),
  ]);
  const parse = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
  const ps = posts.results.map(p => ({ ...p, platforms: parse(p.platforms, p.platform ? [p.platform] : []), posted: parse(p.posted, {}) }));
  return json({ artist: { name: artist.name, color: artist.color }, posts: ps, releases: releases.results });
}

// ── DATES ────────────────────────────────────────────────────
function addDays(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 864e5);
}

// ── GOOGLE CALENDAR ──────────────────────────────────────────
// Auth is a service account (GOOGLE_SA_EMAIL / GOOGLE_SA_KEY secrets) that has
// "Make changes to events" on both shared calendars. No domain-wide delegation needed.
const _gTokens = {};

async function googleToken(env, scope = 'https://www.googleapis.com/auth/calendar') {
  const _gToken = _gTokens[scope];
  if (_gToken && _gToken.exp > Date.now() + 60e3) return _gToken.token;
  const iat = Math.floor(Date.now() / 1000);
  const enc = o => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
    iss: env.GOOGLE_SA_EMAIL, scope,
    aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600,
  });
  const pem = String(env.GOOGLE_SA_KEY).replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + b64url(new Uint8Array(sig)) }),
  });
  if (!r.ok) throw new Error('Google token exchange failed: ' + (await r.text()));
  const t = await r.json();
  _gTokens[scope] = { token: t.access_token, exp: Date.now() + t.expires_in * 1000 };
  return t.access_token;
}

// ── GOOGLE DOCS & SHEETS (shared drive) ──────────────────────
// Project Docs and Budget / Ads Sheets are made and updated by the same service account,
// in a shared drive it belongs to (DRIVE_FOLDER_ID: the shared drive, or a folder in it).
// So anyone on the team can update any of them, and a file's link never changes.
// Files made earlier in someone's own Drive work too once moved into that shared drive
// (moving keeps the link).
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const NOT_IN_DRIVE = what => new HttpError(409, `The app can't open this ${what} yet. In Google Drive, move it into the shared drive the app uses (its link stays the same), then try again.`, { code: 'not_shared' });

async function gapi(env, method, url, { json: payload, body, headers } = {}) {
  const r = await fetch(url, { method, body: payload ? JSON.stringify(payload) : body,
    headers: { Authorization: 'Bearer ' + await googleToken(env, DRIVE_SCOPE), ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers } });
  const data = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (r.ok) return data;
  const msg = data.error?.message || `HTTP ${r.status}`;
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(msg)) throw new HttpError(503, 'A Google API the app needs isn’t turned on yet: ' + msg.slice(0, 160));
  throw Object.assign(new HttpError(r.status === 404 || r.status === 403 ? 404 : 502, 'Google said: ' + msg.slice(0, 200)), { gStatus: r.status });
}

// Once per shared-drive setting: can the app's account see the drive, and are the Drive and
// Sheets APIs on? Read-only; the result goes to the sync log (Settings → Google Calendar).
async function checkSharedDrive(env) {
  if (!(env.DRIVE_FOLDER_ID && env.GOOGLE_SA_EMAIL && env.GOOGLE_SA_KEY)) return;
  const key = 'drive_check:' + env.DRIVE_FOLDER_ID;
  if (await env.DB.prepare('SELECT 1 FROM sync_state WHERE key = ?').bind(key).first()) return;
  const out = [];
  try {
    const f = await gapi(env, 'GET', `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(env.DRIVE_FOLDER_ID)}?supportsAllDrives=true&fields=id,name,capabilities(canAddChildren,canEdit)`);
    out.push(`drive ok: "${f.name}", can add files: ${!!f.capabilities?.canAddChildren}`);
  } catch (e) { out.push('drive: ' + e.message); }
  try {
    await gapi(env, 'GET', 'https://sheets.googleapis.com/v4/spreadsheets/fp-projects-api-check');
    out.push('sheets api ok');
  } catch (e) { out.push(e.gStatus === 404 ? 'sheets api ok' : 'sheets: ' + e.message); }
  const good = out.every(x => /ok/.test(x) && !/false/.test(x));
  await logSync(env, good ? 'info' : 'warn', 'shared drive check: ' + out.join(' · '));
  if (good) await env.DB.prepare('INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)').bind(key, now()).run();
}

function driveReady(env) {
  if (!(env.DRIVE_FOLDER_ID && env.GOOGLE_SA_EMAIL && env.GOOGLE_SA_KEY)) throw new HttpError(400, 'The shared drive for project files isn’t set up yet.');
}

// The project Doc: the browser builds the HTML (same as before); Google converts it on upload.
async function saveProjectDoc(projectId, b, env, { create = false } = {}) {
  driveReady(env);
  const p = await getRow(TABLES.projects, projectId, env);
  if (!p) throw new HttpError(404, 'Project not found');
  const html = String(b.html || ''), name = String(b.name || `${p.artist} — ${p.title} (Project Doc)`).slice(0, 200);
  if (!html) throw new HttpError(400, 'Nothing to write');
  const multipart = meta => `--fpdoc\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--fpdoc\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${html}\r\n--fpdoc--`;
  const headers = { 'Content-Type': 'multipart/related; boundary=fpdoc' };
  if (p.doc_id && !create) {
    try {
      const f = await gapi(env, 'PATCH', `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(p.doc_id)}?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink`, { body: multipart({ name }), headers });
      return { doc_id: f.id, doc_url: f.webViewLink, created: false };
    } catch (e) { if (e.gStatus === 404 || e.gStatus === 403) throw NOT_IN_DRIVE('Google Doc'); throw e; }
  }
  const f = await gapi(env, 'POST', 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink',
    { body: multipart({ name, mimeType: 'application/vnd.google-apps.document', parents: [env.DRIVE_FOLDER_ID] }), headers });
  // Anyone at the company can open it from the link (the app is where it's edited).
  if (env.ALLOWED_DOMAIN) await gapi(env, 'POST', `https://www.googleapis.com/drive/v3/files/${f.id}/permissions?supportsAllDrives=true&sendNotificationEmail=false`,
    { json: { type: 'domain', domain: env.ALLOWED_DOMAIN, role: 'reader' } }).catch(() => {});
  await env.DB.prepare('UPDATE projects SET doc_id = ?, doc_url = ? WHERE id = ?').bind(f.id, f.webViewLink, p.id).run();
  return { doc_id: f.id, doc_url: f.webViewLink, created: true };
}

// A Budget or Ads Sheet, from the spec the browser builds (one tab: title, frozen rows,
// column widths, rows with live formulas). Updating rewrites that tab in place.
async function saveProjectSheet(projectId, b, env, { create = false } = {}) {
  driveReady(env);
  const p = await getRow(TABLES.projects, projectId, env);
  if (!p) throw new HttpError(404, 'Project not found');
  const key = { budget: 'budget_sheet', ads: 'ads_sheet' }[b.kind];
  if (!key) throw new HttpError(400, 'Unknown sheet');
  const spec = b.spec || {}, tab0 = spec.sheets?.[0] || {}, grid = tab0.data?.[0] || {};
  const title = String(spec.properties?.title || `${p.artist} — ${p.title}`).slice(0, 200);
  const rows = grid.rowData || [];
  const S = id => `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}`;
  const existing = (p.data || {})[key];
  if (existing?.id && existing.tab != null && !create) {
    try {
      await gapi(env, 'POST', S(existing.id) + ':batchUpdate', { json: { requests: [
        { updateCells: { range: { sheetId: existing.tab }, fields: 'userEnteredValue,userEnteredFormat' } },
        { updateCells: { start: { sheetId: existing.tab, rowIndex: 0, columnIndex: 0 }, rows, fields: 'userEnteredValue,userEnteredFormat' } },
        { updateSpreadsheetProperties: { properties: { title }, fields: 'title' } },
      ] } });
      return { id: existing.id, tab: existing.tab, url: existing.url, created: false };
    } catch (e) { if (e.gStatus === 404 || e.gStatus === 403) throw NOT_IN_DRIVE('Google Sheet'); throw e; }
  }
  // Made through Drive so it lands in the shared drive (a service account has no Drive of its own).
  const f = await gapi(env, 'POST', 'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,webViewLink',
    { json: { name: title, mimeType: 'application/vnd.google-apps.spreadsheet', parents: [env.DRIVE_FOLDER_ID] } });
  const sheetId = (await gapi(env, 'GET', S(f.id) + '?fields=sheets.properties.sheetId')).sheets?.[0]?.properties?.sheetId ?? 0;
  const gp = tab0.properties?.gridProperties || {};
  await gapi(env, 'POST', S(f.id) + ':batchUpdate', { json: { requests: [
    { updateSheetProperties: { properties: { sheetId, title: tab0.properties?.title || 'Sheet1', gridProperties: { frozenRowCount: gp.frozenRowCount || 0, frozenColumnCount: gp.frozenColumnCount || 0 } },
      fields: 'title,gridProperties.frozenRowCount,gridProperties.frozenColumnCount' } },
    { updateCells: { start: { sheetId, rowIndex: 0, columnIndex: 0 }, rows, fields: 'userEnteredValue,userEnteredFormat' } },
    ...(grid.columnMetadata || []).map((c, i) => ({ updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: c.pixelSize }, fields: 'pixelSize' } })),
  ] } });
  return { id: f.id, tab: sheetId, url: f.webViewLink, created: true };
}

function calId(env, kind) { return kind === 'release' ? env.CAL_RELEASES_ID : env.CAL_INTERNAL_ID; }
// A shared calendar (e.g. the company's main one) also holds birthdays, OOO and so on.
// On those, the app only ever reads back events it created; everything else is ignored.
function calShared(env, kind) { return String(kind === 'release' ? env.CAL_RELEASES_SHARED : env.CAL_INTERNAL_SHARED).toLowerCase() === 'true'; }
function calEnabled(env, kind) { return !!(env.GOOGLE_SA_EMAIL && env.GOOGLE_SA_KEY && calId(env, kind)); }

async function gcal(env, kind, method, path = '', { query, payload } = {}) {
  const u = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId(env, kind))}/events${path}`);
  for (const [k, v] of Object.entries(query || {})) if (v != null) u.searchParams.set(k, v);
  const r = await fetch(u, {
    method,
    headers: { Authorization: 'Bearer ' + await googleToken(env), 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  if (r.status === 204) return { status: 204 };
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

async function logSync(env, level, msg) {
  try { await env.DB.prepare('INSERT INTO sync_log (level, msg) VALUES (?, ?)').bind(level, String(msg).slice(0, 1000)).run(); } catch { /* logging must not throw */ }
}

// One calendar event per release date: formats of the same title on the same day
// share an event, e.g. "Honeyglaze — LP2 [LP / CD / Digital Album]".
function releaseEvent(members, env) {
  members = [].concat(members);
  const r = members[0];
  const formats = [...new Set(members.map(m => m.format).filter(Boolean))];
  const multi = members.length > 1;
  const lines = [
    ...(multi ? members.map(m => `${m.format || 'Release'}${m.catalog ? ' — ' + m.catalog : ''}`) : []),
    multi && '',
    r.status && `Status: ${r.status}`, r.pm && `PM: ${r.pm}`, r.territory && `Territory: ${r.territory}`,
    r.label && `Label: ${r.label}`, !multi && r.catalog && `Cat #: ${r.catalog}`,
    ...[...new Set(members.map(m => m.notes).filter(Boolean))],
    env.APP_URL && `\n${env.APP_URL}#/releases?id=${r.id}`,
  ].filter(x => x !== false && x !== null && x !== undefined);
  return {
    summary: `${r.artist}${SEP}${r.title}${formats.length ? ` [${formats.join(' / ')}]` : ''}`,
    description: lines.join('\n').replace(/^\n+/, ''),
    start: { date: r.release_date }, end: { date: addDays(r.release_date, 1) },
    transparency: 'transparent',
    extendedProperties: { private: { fpType: 'release', fpId: r.id, fpIds: members.map(m => m.id).join(',').slice(0, 1000) } },
  };
}

// The rows that share this row's calendar event: same project (or artist when not
// linked to one), same title, same date. Timeline items always get their own event.
async function releaseGroup(env, r) {
  if (!r.release_date || r.kind === 'timeline') return [r];
  const q = r.project_id
    ? env.DB.prepare("SELECT * FROM releases WHERE release_date = ?1 AND (kind IS NULL OR kind = 'format') AND project_id = ?2 AND title = ?3 COLLATE NOCASE ORDER BY rowid").bind(r.release_date, r.project_id, r.title)
    : env.DB.prepare("SELECT * FROM releases WHERE release_date = ?1 AND (kind IS NULL OR kind = 'format') AND project_id IS NULL AND artist = ?2 COLLATE NOCASE AND title = ?3 COLLATE NOCASE ORDER BY rowid").bind(r.release_date, r.artist, r.title);
  const rows = (await q.all()).results;
  return rows.length ? rows : [r];
}

const eventUsers = async (env, eventId) => (await env.DB.prepare('SELECT id FROM releases WHERE gcal_event_id = ?').bind(eventId).all()).results.map(x => x.id);

// Pushes the event for this row's group, merging or splitting events as dates change.
// Returns the ids it covered so callers can skip the rest of the group.
async function pushRelease(env, id, depth = 0) {
  const r = await env.DB.prepare('SELECT * FROM releases WHERE id = ?').bind(id).first();
  if (!r) return [];
  if (!r.release_date) {
    if (r.gcal_event_id) await releaseEventLeft(env, r.id, r.gcal_event_id, depth);
    return [r.id];
  }
  const members = await releaseGroup(env, r);
  const ids = members.map(m => m.id);
  // Reuse a member's event only if nothing outside this group still points at it.
  let eventId = null;
  for (const m of members) {
    if (!m.gcal_event_id || eventId) continue;
    if ((await eventUsers(env, m.gcal_event_id)).every(u => ids.includes(u))) eventId = m.gcal_event_id;
  }
  const event = releaseEvent(members, env);
  if (eventId) {
    const res = await gcal(env, 'release', 'PUT', '/' + encodeURIComponent(eventId), { payload: event });
    if (res.status === 404 || res.status === 410) eventId = null;
    else if (res.status >= 300) throw new Error(`update ${res.status}: ${JSON.stringify(res.data).slice(0, 300)}`);
  }
  if (!eventId) {
    const res = await gcal(env, 'release', 'POST', '', { payload: event });
    if (res.status >= 300) throw new Error(`insert ${res.status}: ${JSON.stringify(res.data).slice(0, 300)}`);
    eventId = res.data.id;
  }
  const previous = [...new Set(members.map(m => m.gcal_event_id).filter(x => x && x !== eventId))];
  await env.DB.batch(ids.map(i => env.DB.prepare('UPDATE releases SET gcal_event_id = ? WHERE id = ?').bind(eventId, i)));
  // Events the group's rows used before: delete if now unused, else re-render for whoever is left.
  for (const old of previous) {
    const left = await eventUsers(env, old);
    if (!left.length) await deleteEvent(env, 'release', old);
    else if (depth < 3) await pushRelease(env, left[0], depth + 1);
  }
  return ids;
}

// A row stopped using an event (lost its date, or was deleted): the event goes if
// nobody else uses it, otherwise it's re-rendered for the remaining formats.
async function releaseEventLeft(env, rowId, eventId, depth = 0) {
  await env.DB.prepare('UPDATE releases SET gcal_event_id = NULL WHERE id = ?').bind(rowId).run();
  const left = await eventUsers(env, eventId);
  if (!left.length) await deleteEvent(env, 'release', eventId);
  else if (depth < 3) await pushRelease(env, left[0], depth + 1);
}

function milestoneEvent(m, artist, env) {
  return {
    summary: `${m.done ? '✓ ' : ''}${artist ? artist + ': ' : ''}${m.title}`,
    description: [m.owner && `Owner: ${m.owner}`, m.notes, env.APP_URL && m.project_id && `\n${env.APP_URL}#/projects/${m.project_id}?tab=dates`].filter(Boolean).join('\n'),
    start: { date: m.date }, end: { date: addDays(m.date, 1) },
    transparency: 'transparent',
    extendedProperties: { private: { fpType: 'milestone', fpId: m.id } },
  };
}

async function pushMany(env, kind, ids) {
  const done = new Set();
  for (const id of ids) {
    if (done.has(id)) continue;
    for (const c of await pushRecord(env, kind, id) || []) done.add(c);
  }
}

async function pushRecord(env, kind, id) {
  if (!calEnabled(env, kind)) return;
  if (kind === 'release') {
    try { return await pushRelease(env, id); }
    catch (e) { await logSync(env, 'error', `push release ${id}: ${e.message}`); return [id]; }
  }
  try {
    const table = kind === 'release' ? 'releases' : 'milestones';
    const row = await env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
    if (!row) return;
    const date = kind === 'release' ? row.release_date : row.date;
    // Internal dates go on the calendar only when ticked ("Google Cal"); unticking takes the event off.
    if (!date || (kind === 'milestone' && !row.gcal)) {
      if (row.gcal_event_id) {
        await deleteEvent(env, kind, row.gcal_event_id);
        await env.DB.prepare(`UPDATE ${table} SET gcal_event_id = NULL WHERE id = ?`).bind(id).run();
      }
      return;
    }
    const p = row.project_id ? await env.DB.prepare('SELECT artist FROM projects WHERE id = ?').bind(row.project_id).first() : null;
    const event = milestoneEvent(row, p?.artist, env);
    if (row.gcal_event_id) {
      const r = await gcal(env, kind, 'PUT', '/' + encodeURIComponent(row.gcal_event_id), { payload: event });
      if (r.status < 300) return;
      if (r.status !== 404 && r.status !== 410) throw new Error(`update ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
    }
    const r = await gcal(env, kind, 'POST', '', { payload: event });
    if (r.status >= 300) throw new Error(`insert ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
    await env.DB.prepare(`UPDATE ${table} SET gcal_event_id = ? WHERE id = ?`).bind(r.data.id, id).run();
  } catch (e) {
    await logSync(env, 'error', `push ${kind} ${id}: ${e.message}`);
  }
}

async function deleteEvent(env, kind, eventId) {
  if (!calEnabled(env, kind) || !eventId) return;
  try {
    const r = await gcal(env, kind, 'DELETE', '/' + encodeURIComponent(eventId));
    if (r.status >= 300 && r.status !== 404 && r.status !== 410) throw new Error('HTTP ' + r.status);
  } catch (e) {
    await logSync(env, 'error', `delete ${kind} event ${eventId}: ${e.message}`);
  }
}

function eventDate(ev) {
  return ev.start?.date || (ev.start?.dateTime || '').slice(0, 10) || null;
}

function parseReleaseSummary(s) {
  // The app writes "Artist — Title [Format]" with an em dash; prefer that
  // separator so hyphens inside artist names don't split in the wrong place.
  const str = String(s || '');
  const em = str.indexOf(SEP);
  const m = em > 0 ? [null, str.slice(0, em), ...(str.slice(em + SEP.length).match(/^(.+?)(?:\s+\[(.+)\])?$/) || []).slice(1)]
    : str.match(/^(.+?)\s+[–-]\s+(.+?)(?:\s+\[(.+)\])?$/);
  if (m) return { artist: m[1].trim(), title: m[2].trim(), format: m[3]?.trim() || null };
  return { artist: String(s || 'Untitled').trim(), title: '(from Google Calendar)', format: null };
}

function parseMilestoneSummary(s, artist) {
  let t = String(s || '').trim();
  const done = t.startsWith('✓');
  if (done) t = t.replace(/^✓\s*/, '');
  if (artist && t.toLowerCase().startsWith(artist.toLowerCase() + ':')) t = t.slice(artist.length + 1).trim();
  return { title: t || 'Untitled', done: done ? 1 : 0 };
}

const SYSTEM = { email: 'google-calendar' };

async function pullCalendar(env, kind) {
  const table = kind === 'release' ? 'releases' : 'milestones';
  const dateCol = kind === 'release' ? 'release_date' : 'date';
  const stateKey = 'synctoken:' + kind + ':' + calId(env, kind);
  const st = await env.DB.prepare('SELECT value FROM sync_state WHERE key = ?').bind(stateKey).first();
  let syncToken = st?.value || null, pageToken = null, nextSyncToken = null, changed = 0, pages = 0;
  const shared = calShared(env, kind);
  // Events the app knows about, loaded once, so unrelated events cost no database lookups.
  const known = new Set((await env.DB.prepare(`SELECT gcal_event_id FROM ${table} WHERE gcal_event_id IS NOT NULL`).all()).results.map(r => r.gcal_event_id));

  do {
    if (++pages > 200) throw new Error('calendar list did not finish after 200 pages');
    const r = await gcal(env, kind, 'GET', '', {
      query: { syncToken, pageToken, showDeleted: 'true', singleEvents: 'true', maxResults: '2500' },
    });
    if (r.status === 410) {           // token expired — full resync
      await env.DB.prepare('DELETE FROM sync_state WHERE key = ?').bind(stateKey).run();
      syncToken = null; pageToken = null;
      continue;
    }
    if (r.status >= 300) throw new Error(`list ${kind} ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);

    for (const ev of r.data.items || []) {
      const fpId = ev.extendedProperties?.private?.fpId, fpType = ev.extendedProperties?.private?.fpType;
      if (fpType && fpType !== kind) continue;                                            // the other kind's event (shared calendar)
      if (!fpId && !known.has(ev.id) && (shared || ev.status === 'cancelled')) continue;   // not ours
      const row = await env.DB.prepare(`SELECT * FROM ${table} WHERE ${fpId ? 'id = ?' : 'gcal_event_id = ?'}`).bind(fpId || ev.id).first();

      if (ev.status === 'cancelled') {
        if (!row || row.gcal_event_id !== ev.id) continue;
        if (kind === 'milestone') {
          // Opt-in dates: removing the event from Google just takes the date off the calendar.
          await env.DB.prepare('UPDATE milestones SET gcal = 0, gcal_event_id = NULL WHERE id = ?').bind(row.id).run();
          await logSync(env, 'info', `internal date "${row.title}" removed from Google Calendar — kept in the app, unticked`);
        } else {
          await env.DB.prepare('UPDATE releases SET gcal_event_id = NULL WHERE gcal_event_id = ?').bind(ev.id).run();
          await logSync(env, 'warn', `release "${row.artist} — ${row.title}" was deleted in Google Calendar. Kept in app; it's re-created on the next sync.`);
        }
        changed++;
        continue;
      }

      const date = eventDate(ev);
      if (!date) continue;

      if (!row) {
        if (fpId) continue;            // event for a record that was deleted in the app
        // Created directly in Google Calendar → becomes a record, tagged back.
        let id;
        if (kind === 'release') {
          const p = parseReleaseSummary(ev.summary);
          id = await insertRow(TABLES.releases, { ...p, release_date: date, status: 'Planning', notes: ev.description || null, gcal_event_id: ev.id }, SYSTEM, env);
          await ensureArtist(p.artist, SYSTEM, env);
        } else {
          const p = parseMilestoneSummary(ev.summary);
          id = await insertRow(TABLES.milestones, { ...p, date, project_id: null, type: 'custom', notes: ev.description || null, gcal_event_id: ev.id, gcal: 1 }, SYSTEM, env);
        }
        await gcal(env, kind, 'PATCH', '/' + encodeURIComponent(ev.id), {
          payload: { extendedProperties: { private: { fpType: kind, fpId: id } } },
        });
        await logSync(env, 'info', `new ${kind} from Google Calendar: ${ev.summary}`);
        changed++;
        continue;
      }

      if (kind === 'release') {
        // Everything sharing this event (a release's formats) moves together.
        const members = row.gcal_event_id === ev.id
          ? (await env.DB.prepare('SELECT * FROM releases WHERE gcal_event_id = ? ORDER BY rowid').bind(ev.id).all()).results : [row];
        const latest = members.map(m => m.updated_at || '').sort().at(-1);
        if (ev.updated && latest && ev.updated <= latest) continue;
        const shared = {};
        // Titles are only re-parsed when someone actually renamed the event;
        // otherwise the app's own summary would round-trip through the parser.
        const p = parseReleaseSummary(ev.summary);
        if (ev.summary !== releaseEvent(members, env).summary && p.title !== '(from Google Calendar)') {
          for (const k of ['artist', 'title']) if ((p[k] ?? null) !== (members[0][k] ?? null)) shared[k] = p[k];
          if (members.length === 1 && (p.format ?? null) !== (row.format ?? null)) shared.format = p.format;
        }
        let touched = false;
        for (const mrow of members) {
          const fields = { ...shared };
          if (date !== mrow.release_date) fields.release_date = date;
          if (ev.id !== mrow.gcal_event_id) fields.gcal_event_id = ev.id;
          if (!Object.keys(fields).length) continue;
          await patchRow({ table }, mrow.id, fields, SYSTEM, env, ev.updated || now());
          await writeThroughFormat(mrow.id, SYSTEM, env);
          touched = true;
        }
        if (touched) { await logSync(env, 'info', `release updated from Google Calendar: ${ev.summary}`); changed++; }
        continue;
      }
      // Only accept Google's version if it was edited after the app's last save.
      if (ev.updated && row.updated_at && ev.updated <= row.updated_at) continue;
      const fields = {};
      if (date !== row[dateCol]) fields[dateCol] = date;
      {
        const proj = row.project_id ? await env.DB.prepare('SELECT artist FROM projects WHERE id = ?').bind(row.project_id).first() : null;
        if (ev.summary !== milestoneEvent(row, proj?.artist, env).summary) {
          const p = parseMilestoneSummary(ev.summary, proj?.artist);
          if (p.title !== row.title) fields.title = p.title;
          if (p.done !== row.done) fields.done = p.done;
        }
      }
      if (ev.id !== row.gcal_event_id) fields.gcal_event_id = ev.id;
      if (Object.keys(fields).length) {
        await patchRow({ table }, row.id, fields, SYSTEM, env, ev.updated || now());
        await logSync(env, 'info', `${kind} updated from Google Calendar: ${ev.summary} (${Object.keys(fields).join(', ')})`);
        changed++;
      }
    }
    pageToken = r.data.nextPageToken || null;
    nextSyncToken = r.data.nextSyncToken || nextSyncToken;
  } while (pageToken || (!syncToken && !nextSyncToken));

  if (nextSyncToken) {
    await env.DB.prepare('INSERT INTO sync_state (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2').bind(stateKey, nextSyncToken).run();
  }
  return changed;
}

// One-time: events made before formats were grouped get merged, a few rows per run.
async function regroupReleaseEvents(env) {
  const st = await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'release_regroup_v1'").first();
  if (st?.value === 'done') return;
  let todo = st ? JSON.parse(st.value) : (await env.DB.prepare("SELECT id FROM releases WHERE gcal_event_id IS NOT NULL AND (kind IS NULL OR kind = 'format') ORDER BY release_date").all()).results.map(r => r.id);
  const done = new Set();
  let n = 0;
  while (todo.length && n < 3) {
    const id = todo.shift();
    if (done.has(id)) continue;
    for (const c of await pushRelease(env, id).catch(() => [id])) done.add(c);
    n++;
  }
  todo = todo.filter(id => !done.has(id));
  await env.DB.prepare("INSERT INTO sync_state (key, value) VALUES ('release_regroup_v1', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1").bind(todo.length ? JSON.stringify(todo) : 'done').run();
}

async function runCalendarSync(env) {
  const summary = {};
  for (const kind of ['release', 'milestone']) {
    if (!calEnabled(env, kind)) { summary[kind] = 'not configured'; continue; }
    try {
      // Backfill: records that have a date but no event yet (imports, failed pushes).
      const table = kind === 'release' ? 'releases' : 'milestones';
      const dateCol = kind === 'release' ? 'release_date' : 'date';
      const missing = await env.DB.prepare(`SELECT id FROM ${table} WHERE gcal_event_id IS NULL AND ${dateCol} IS NOT NULL${kind === 'milestone' ? ' AND gcal = 1' : ''} LIMIT 40`).all();
      await pushMany(env, kind, missing.results.map(r => r.id));
      if (kind === 'release') await regroupReleaseEvents(env);
      summary[kind] = { pushed: missing.results.length, pulled: await pullCalendar(env, kind) };
    } catch (e) {
      summary[kind] = 'error: ' + e.message;
      await logSync(env, 'error', `sync ${kind}: ${e.message}`);
    }
  }
  await env.DB.prepare("DELETE FROM sync_log WHERE id < (SELECT MAX(id) - 1000 FROM sync_log)").run();
  return summary;
}

// ── ARTIST LOOKUP (MusicBrainz + optional Last.fm) ───────────
// MusicBrainz is free and keyless but asks for an identifying User-Agent and
// at most ~1 request/second, so search and details are separate calls.
const MB = 'https://musicbrainz.org/ws/2';
const MB_UA = 'FatPossumProjects/1.0 ( https://fatpossumrecords.github.io/fp-projects )';

async function mbGet(path) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(MB + path, { headers: { 'User-Agent': MB_UA, Accept: 'application/json' } });
    if (r.status === 503) { await new Promise(res => setTimeout(res, 1100)); continue; }   // rate limited
    if (!r.ok) throw new HttpError(502, 'MusicBrainz lookup failed (HTTP ' + r.status + ')');
    return r.json();
  }
  throw new HttpError(503, 'MusicBrainz is busy — try again in a moment');
}

async function searchArtists(q) {
  if (!q.trim()) throw new HttpError(400, 'Enter an artist name');
  const d = await mbGet(`/artist?fmt=json&limit=6&query=${encodeURIComponent(`artist:"${q.replace(/"/g, '')}"`)}`);
  return (d.artists || []).map(a => ({
    id: a.id, name: a.name, score: a.score, country: a.country || '', disambiguation: a.disambiguation || '',
    area: a['begin-area']?.name || a.area?.name || '', type: a.type || '',
  }));
}

// host → [group, key]. group: website | social | dsp. Unlisted hosts are ignored
// unless MusicBrainz tags them as a social network (those become extra socials).
const LINK_HOSTS = [
  [/(^|\.)facebook\.com$/, 'social', 'facebook'], [/(^|\.)instagram\.com$/, 'social', 'instagram'],
  [/(^|\.)(twitter|x)\.com$/, 'social', 'twitter'], [/^music\.youtube\.com$/, 'dsp', 'youtube_music'],
  [/(^|\.)youtube\.com$|^youtu\.be$/, 'social', 'youtube'], [/(^|\.)soundcloud\.com$/, 'social', 'soundcloud'],
  [/(^|\.)tiktok\.com$/, 'social', 'tiktok'], [/(^|\.)bandcamp\.com$/, 'social', 'bandcamp'],
  [/^open\.spotify\.com$/, 'dsp', 'spotify'], [/^(music|itunes)\.apple\.com$/, 'dsp', 'apple'],
  [/^music\.amazon\./, 'dsp', 'amazon'], [/(^|\.)deezer\.com$/, 'dsp', 'deezer'], [/(^|\.)tidal\.com$/, 'dsp', 'tidal'],
  [/(^|\.)qobuz\.com$/, 'dsp', 'qobuz'], [/(^|\.)pandora\.com$/, 'dsp', 'pandora'],
];
const SKIP_HOSTS = /(discogs|allmusic|rateyourmusic|musik-sammler|wikidata|wikipedia|linkedin|songkick|setlist\.fm|last\.fm|genius|imdb|viaf|isni|bbc\.co\.uk|secondhandsongs|whosampled|beatport|junodownload|musixmatch|lyrics)/i;

async function lookupArtist(mbid, name, env) {
  if (!/^[0-9a-f-]{36}$/i.test(mbid)) throw new HttpError(400, 'Bad artist id');
  const a = await mbGet(`/artist/${mbid}?fmt=json&inc=url-rels+genres+tags`);
  const out = { source: 'MusicBrainz', name: a.name, website: '', hometown: '', genre: '', riyl: '', social: {}, dsp_links: {}, social_extra: [] };
  out.hometown = [...new Set([a['begin-area']?.name, a.area?.name].filter(Boolean))].join(', ');
  const genres = (a.genres?.length ? a.genres : a.tags || []).sort((x, y) => (y.count || 0) - (x.count || 0)).slice(0, 3).map(g => g.name.replace(/\b\w/g, c => c.toUpperCase()));
  out.genre = genres.join(', ');
  for (const rel of a.relations || []) {
    const href = rel.url?.resource;
    if (!href || rel.ended) continue;
    let host;
    try { host = new URL(href).hostname.replace(/^www\./, ''); } catch { continue; }
    if (rel.type === 'official homepage' && !out.website) { out.website = href; continue; }
    const hit = LINK_HOSTS.find(([re]) => re.test(host));
    if (hit) {
      const [, group, key] = hit;
      const target = group === 'social' ? out.social : out.dsp_links;
      if (!target[key]) target[key] = href;
    } else if (rel.type === 'social network' && !SKIP_HOSTS.test(host)) {
      out.social_extra.push({ label: host.split('.').slice(-2, -1)[0].replace(/^\w/, c => c.toUpperCase()), url: href });
    }
  }
  if (env.LASTFM_API_KEY) {
    try {
      const q = `api_key=${env.LASTFM_API_KEY}&format=json&mbid=${mbid}&artist=${encodeURIComponent(name || a.name)}`;
      const sim = await (await fetch(`https://ws.audioscrobbler.com/2.0/?method=artist.getsimilar&limit=8&${q}`)).json();
      const names = (sim.similarartists?.artist || []).map(x => x.name).slice(0, 6);
      if (names.length) { out.riyl = names.join(', '); out.source += ' + Last.fm'; }
      if (!out.genre) {
        const info = await (await fetch(`https://ws.audioscrobbler.com/2.0/?method=artist.getinfo&${q}`)).json();
        out.genre = (info.artist?.tags?.tag || []).slice(0, 3).map(t => t.name.replace(/\b\w/g, c => c.toUpperCase())).join(', ');
      }
    } catch { /* Last.fm is optional */ }
  }
  return out;
}

// ── FOLLOWER COUNTS ──────────────────────────────────────────
// Only services with a public API: YouTube (YOUTUBE_API_KEY) and Spotify
// (SPOTIFY_CLIENT_ID + SPOTIFY_CLIENT_SECRET). Instagram, TikTok, Facebook and X
// don't expose other accounts' counts, so those are entered by hand.
async function fetchFollowers(b, env) {
  // Chartmetric covers every platform in one call; fall back to YouTube/Spotify APIs without it.
  if (env.CHARTMETRIC_REFRESH_TOKEN && (b.chartmetric_id || b.spotify)) {
    try {
      let cmId = b.chartmetric_id;
      if (!cmId) cmId = (await cmSearch(b.spotify, env))[0]?.id;
      if (!cmId) throw new Error('Couldn’t find this artist on Chartmetric. Use “Look up online” to match them.');
      const a = await cmArtist(cmId, env);
      return { counts: a.followers, errors: {}, chartmetric_id: a.chartmetric_id, source: 'Chartmetric' };
    } catch (e) {
      if (!env.YOUTUBE_API_KEY && !env.SPOTIFY_CLIENT_ID) return { counts: {}, errors: { chartmetric: e.message } };
    }
  }
  const out = {}, errors = {}, today = new Date().toISOString().slice(0, 10);
  const yt = b.youtube, sp = b.spotify;
  if (yt) {
    if (!env.YOUTUBE_API_KEY) errors.youtube = 'YouTube isn’t set up (needs YOUTUBE_API_KEY)';
    else try {
      const u = new URL(yt);
      const seg = u.pathname.split('/').filter(Boolean);
      const q = seg[0] === 'channel' ? `id=${seg[1]}` : seg[0]?.startsWith('@') ? `forHandle=${encodeURIComponent(seg[0])}`
        : seg[0] === 'user' ? `forUsername=${encodeURIComponent(seg[1])}` : null;
      if (!q) throw new Error('Use a youtube.com/@handle or /channel/… link');
      const r = await (await fetch(`https://www.googleapis.com/youtube/v3/channels?part=statistics&${q}&key=${env.YOUTUBE_API_KEY}`)).json();
      const st = r.items?.[0]?.statistics;
      if (!st) throw new Error(r.error?.message || 'Channel not found');
      if (st.hiddenSubscriberCount) throw new Error('This channel hides its subscriber count');
      out.youtube = { count: Number(st.subscriberCount), asof: today, source: 'YouTube' };
    } catch (e) { errors.youtube = e.message; }
  }
  if (sp) {
    if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) errors.spotify = 'Spotify isn’t set up (needs SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET)';
    else try {
      const id = (String(sp).match(/artist\/([A-Za-z0-9]{22})/) || [])[1];
      if (!id) throw new Error('Use an open.spotify.com/artist/… link');
      const tok = await (await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + btoa(env.SPOTIFY_CLIENT_ID + ':' + env.SPOTIFY_CLIENT_SECRET) },
        body: 'grant_type=client_credentials',
      })).json();
      if (!tok.access_token) throw new Error('Spotify rejected the app credentials');
      const a = await (await fetch(`https://api.spotify.com/v1/artists/${id}`, { headers: { Authorization: 'Bearer ' + tok.access_token } })).json();
      if (a.followers?.total == null) throw new Error(a.error?.message || 'Spotify didn’t return a follower count');
      out.spotify = { count: a.followers.total, asof: today, source: 'Spotify' };
    } catch (e) { errors.spotify = e.message; }
  }
  return { counts: out, errors };
}

// ── TOUR DATES (all artists) ─────────────────────────────────
// One list of every show. Artists with a project keep their shows in the project
// (data.tour), so a show added here for such an artist goes into its current
// project(s) and appears there too. Artists without a project use the shows table;
// those shows move into the first project created for the artist.
// Refs say where each copy of a show lives: { p: projectId, k: rowKey } or { s: showId }.
const SHOW_FIELDS = ['date', 'city', 'venue', 'notes', 'ticket_url', 'announced', 'cancelled'];
const sameShowRow = (x, y) => x.date && x.date === y.date && ((x.city && cityKey(x.city) === cityKey(y.city)) || (x.venue && y.venue && venueKey(x.venue) === venueKey(y.venue)));

function cleanShow(f, { partial = false } = {}) {
  const out = {};
  for (const k of SHOW_FIELDS) {
    if (!(k in (f || {}))) continue;
    if (k === 'announced' || k === 'cancelled') out[k] = !!f[k];
    else out[k] = String(f[k] ?? '').trim().slice(0, 500);
  }
  if ('date' in out && !isYmd(out.date)) throw new HttpError(400, 'Date must be a date like 2027-03-14');
  if (!partial && !out.date) throw new HttpError(400, 'Date is required');
  if (!partial && !out.city && !out.venue) throw new HttpError(400, 'Add a city or venue');
  if (out.ticket_url && !/^https?:\/\//i.test(out.ticket_url)) throw new HttpError(400, 'Ticket link must start with http');
  return out;
}

// Current projects (unreleased, or released in the last 12 months) for an artist; else their latest project.
async function artistProjects(env, artist) {
  const rows = (await env.DB.prepare('SELECT id, release_date FROM projects WHERE artist = ? COLLATE NOCASE ORDER BY release_date IS NULL DESC, release_date DESC').bind(artist).all()).results;
  const cut = addDays(new Date().toISOString().slice(0, 10), -365);
  const current = rows.filter(r => !r.release_date || r.release_date >= cut);
  return current.length ? current.map(r => r.id) : rows.slice(0, 1).map(r => r.id);
}

// Read → change → write a project's data, only if nobody saved in between. updated_at moves
// forward so anyone with the project open gets this merged into their next save.
async function mutateProjectData(env, id, user, fn) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const p = await getRow(TABLES.projects, id, env);
    if (!p) return null;
    const d = p.data || {};
    if (fn(d, p) === false) return p;
    const r = await env.DB.prepare('UPDATE projects SET data = ?, updated_at = ?, updated_by = ? WHERE id = ? AND updated_at = ?')
      .bind(JSON.stringify(d), now(), user.email, id, p.updated_at).run();
    if (r.meta?.changes ?? r.changes) return p;
  }
  throw new HttpError(409, 'The project kept changing while saving. Try again in a minute.');
}

async function tourList(env) {
  const projects = (await env.DB.prepare('SELECT id, artist, title, release_date, status, data FROM projects').all()).results;
  const groups = [];                                        // one entry per show per artist
  const add = (artist, row, ref, proj) => {
    const g = groups.find(x => x.artist.toLowerCase() === artist.toLowerCase() && sameShowRow(x, row));
    if (g) { g.refs.push(ref); if (proj && !g.projects.some(p => p.id === proj.id)) g.projects.push(proj); return; }
    groups.push({ artist, date: row.date, city: row.city || '', venue: row.venue || '', notes: row.notes || '', ticket_url: row.ticket_url || '',
      announced: !!row.announced, cancelled: !!row.cancelled, source: row.source || '', refs: [ref], projects: proj ? [proj] : [] });
  };
  for (const p of projects) {
    let d = {}; try { d = JSON.parse(p.data || '{}'); } catch { continue; }
    const proj = { id: p.id, title: p.title, status: p.status };
    for (const t of d.tour || []) if (t && t.date && t.key) add(p.artist, t, { p: p.id, k: t.key }, proj);
  }
  for (const s of (await env.DB.prepare('SELECT * FROM shows').all()).results) add(s.artist, s, { s: s.id }, null);
  groups.sort((a, b) => a.date.localeCompare(b.date) || a.artist.localeCompare(b.artist));
  return { shows: groups };
}

async function tourAdd(b, user, env) {
  const artist = String(b?.artist || '').trim();
  if (!artist) throw new HttpError(400, 'Artist is required');
  const shows = (Array.isArray(b.shows) ? b.shows : [b]).map(x => cleanShow(x));
  const pids = await artistProjects(env, artist);
  let added = 0;
  if (pids.length) {
    for (const [i, pid] of pids.entries()) {
      await mutateProjectData(env, pid, user, d => {
        d.tour ||= [];
        let n = 0;
        for (const s of shows) {
          const dup = d.tour.find(t => sameShowRow(s, t));
          if (dup) { if (s.announced && !dup.announced) { dup.announced = true; n++; } continue; }
          d.tour.push({ key: crypto.randomUUID().slice(0, 8), ...s, source: 'manual' }); n++;
          if (i === 0) added++;
        }
        d.tour.sort((x, y) => String(x.date || '9').localeCompare(String(y.date || '9')));
        return n > 0;
      });
    }
  } else {
    await ensureArtist(artist, user, env);
    const have = (await env.DB.prepare('SELECT * FROM shows WHERE artist = ? COLLATE NOCASE').bind(artist).all()).results;
    for (const s of shows) {
      if (have.some(h => sameShowRow(s, h))) continue;
      const row = { id: crypto.randomUUID(), artist, ...s, announced: s.announced ? 1 : 0, cancelled: s.cancelled ? 1 : 0, updated_at: now(), updated_by: user.email };
      const keys = Object.keys(row);
      await env.DB.prepare(`INSERT INTO shows (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).bind(...keys.map(k => row[k] ?? null)).run();
      have.push(row); added++;
    }
  }
  return { added, skipped: shows.length - added, projects: pids };
}

function parseRefs(refs) {
  if (!Array.isArray(refs) || !refs.length) throw new HttpError(400, 'No show given');
  for (const r of refs) if (!r || !(typeof r.s === 'string' || (typeof r.p === 'string' && typeof r.k === 'string'))) throw new HttpError(400, 'Bad show reference');
  return refs;
}

function groupRefs(refs) {
  const m = new Map();
  for (const r of refs) if (r.p) { if (!m.has(r.p)) m.set(r.p, new Set()); m.get(r.p).add(r.k); }
  return m;
}

async function tourEdit(refs, fields, user, env) {
  refs = parseRefs(refs);
  const f = cleanShow(fields, { partial: true });
  for (const [pid, keys] of groupRefs(refs)) {
    await mutateProjectData(env, pid, user, d => {
      const hit = (d.tour || []).filter(t => keys.has(t.key));
      if (!hit.length) return false;
      for (const t of hit) Object.assign(t, f);
      d.tour.sort((x, y) => String(x.date || '9').localeCompare(String(y.date || '9')));
    });
  }
  const sets = Object.keys(f);
  for (const r of refs.filter(r => r.s && sets.length)) {
    await env.DB.prepare(`UPDATE shows SET ${sets.map(k => k + ' = ?').join(', ')}, updated_at = ?, updated_by = ? WHERE id = ?`)
      .bind(...sets.map(k => typeof f[k] === 'boolean' ? (f[k] ? 1 : 0) : f[k]), now(), user.email, r.s).run();
  }
  return { ok: true };
}

async function tourDelete(refs, user, env) {
  refs = parseRefs(refs);
  for (const [pid, keys] of groupRefs(refs)) {
    await mutateProjectData(env, pid, user, d => {
      const gone = (d.tour || []).filter(t => keys.has(t.key));
      if (!gone.length) return false;
      // Pulled listings removed by hand aren't re-added later (same rule as the project page).
      for (const t of gone) if (t.ext_id) (d.tour_dismissed ||= []).push(t.ext_id);
      d.tour = d.tour.filter(t => !keys.has(t.key));
    });
  }
  for (const r of refs.filter(r => r.s)) await env.DB.prepare('DELETE FROM shows WHERE id = ?').bind(r.s).run();
  return { ok: true };
}

// A project for an artist with stand-alone shows takes them over.
async function adoptShows(projectId, user, env) {
  const p = await env.DB.prepare('SELECT artist FROM projects WHERE id = ?').bind(projectId).first();
  if (!p?.artist) return;
  const shows = (await env.DB.prepare('SELECT * FROM shows WHERE artist = ? COLLATE NOCASE').bind(p.artist).all()).results;
  if (!shows.length) return;
  await mutateProjectData(env, projectId, user, d => {
    d.tour ||= [];
    for (const s of shows) {
      if (d.tour.some(t => sameShowRow(s, t))) continue;
      d.tour.push({ key: crypto.randomUUID().slice(0, 8), date: s.date, city: s.city || '', venue: s.venue || '', notes: s.notes || '',
        ticket_url: s.ticket_url || '', announced: !!s.announced, cancelled: !!s.cancelled, source: 'manual' });
    }
    d.tour.sort((x, y) => String(x.date || '9').localeCompare(String(y.date || '9')));
  });
  await env.DB.prepare('DELETE FROM shows WHERE artist = ? COLLATE NOCASE').bind(p.artist).run();
  await logSync(env, 'info', `tour: ${shows.length} show(s) for ${p.artist} moved into the new project`);
}

// ── MUSE (agent) API ─────────────────────────────────────────
// For Patrick's AI agent: read current projects, and send weekly follower counts and
// tour dates, using a bearer token (MUSE_API_TOKEN secret) instead of Google sign-in.
// It can do nothing else: no other fields, no deletes, no settings or users.
//   GET  /api/muse/projects
//   POST /api/muse/projects/:id/stats[?dry_run=1]
// Every write is logged to sync_log as "muse: …".
const MUSE_KEYS = ['instagram', 'tiktok', 'youtube', 'facebook', 'twitter', 'soundcloud', 'bandcamp', 'spotify', 'spotify_listeners', 'deezer'];
const MUSE = { email: 'muse' };

async function museRoute(request, url, env, parts) {
  const h = request.headers.get('Authorization') || '';
  const given = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!env.MUSE_API_TOKEN || !given || !(await sameSecret(given, env.MUSE_API_TOKEN))) throw new HttpError(401, 'Bad or missing Muse token');
  const [res, id, sub] = parts;
  const m = request.method;
  if (res === 'projects' && !id && m === 'GET') return json(await museProjects(env));
  if (res === 'projects' && id && sub === 'stats' && m === 'POST') {
    let b; try { b = await request.json(); } catch { throw new HttpError(400, 'Body must be JSON'); }
    return json(await museStats(id, b, env, url.searchParams.get('dry_run') === '1'));
  }
  throw new HttpError(404, 'Not found');
}

// Constant-time comparison (via HMAC digests, so lengths don't leak either).
async function sameSecret(a, b) {
  const key = await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const [x, y] = await Promise.all([a, b].map(v => crypto.subtle.sign('HMAC', key, new TextEncoder().encode(v))));
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let diff = 0; for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i];
  return diff === 0;
}

// Current = not released yet, or released within the last 12 months (as on the Projects page).
async function museProjects(env) {
  const today = new Date().toISOString().slice(0, 10);
  const rows = (await env.DB.prepare('SELECT * FROM projects WHERE release_date IS NULL OR release_date >= ? ORDER BY release_date IS NULL, release_date, artist')
    .bind(addDays(today, -365)).all()).results.map(r => decode(TABLES.projects, r));
  return rows.map(p => {
    const d = p.data || {};
    return { id: p.id, artist: p.artist, title: p.title, release_date: p.release_date, status: p.status, catalog: p.catalog,
      social: d.social || {}, dsp_links: d.dsp_links || {}, followers: d.followers || {}, tour: d.tour || [],
      chartmetric_id: d.chartmetric_id || null, updated_at: p.updated_at, updated_by: p.updated_by };
  });
}

const isYmd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v)) && !isNaN(Date.parse(v + 'T00:00:00Z')) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;

async function museStats(projectId, b, env, dryRun) {
  if (!b || typeof b !== 'object') throw new HttpError(400, 'Body must be a JSON object');
  if (!isYmd(b.asof)) throw new HttpError(400, 'asof must be a date like 2026-11-05');
  const followers = b.followers ?? {};
  if (typeof followers !== 'object' || Array.isArray(followers)) throw new HttpError(400, 'followers must be an object');
  const tourIn = b.tour ?? [];
  if (!Array.isArray(tourIn)) throw new HttpError(400, 'tour must be a list');
  for (const [i, t] of tourIn.entries()) {
    if (!t || typeof t !== 'object') throw new HttpError(400, `tour[${i}] must be an object`);
    if (!isYmd(t.date)) throw new HttpError(400, `tour[${i}].date must be a date like 2026-11-20`);
    if (!String(t.city || '').trim() && !String(t.venue || '').trim()) throw new HttpError(400, `tour[${i}] needs a city or venue`);
    for (const k of ['city', 'venue', 'notes', 'ticket_url']) if (t[k] != null && typeof t[k] !== 'string') throw new HttpError(400, `tour[${i}].${k} must be text`);
    if (t.ticket_url && !/^https?:\/\//i.test(t.ticket_url)) throw new HttpError(400, `tour[${i}].ticket_url must be an http(s) link`);
  }

  // Read → change → write only if nobody saved in between (otherwise re-read and redo).
  for (let attempt = 0; attempt < 3; attempt++) {
    const p = await getRow(TABLES.projects, projectId, env);
    if (!p) throw new HttpError(404, 'Project not found');
    const d = p.data || {};
    const allowed = new Set([...MUSE_KEYS, ...Object.keys(d.followers || {})]);
    for (const [k, v] of Object.entries(followers)) {
      if (!allowed.has(k)) throw new HttpError(400, `Unknown platform "${k}". Use one of: ${[...allowed].join(', ')}`);
      if (v !== null && !(Number.isInteger(v) && v >= 0)) throw new HttpError(400, `followers.${k} must be a whole number ≥ 0, or null`);
    }

    // Followers: same prev rule as the Chartmetric refresh.
    const changes = { followers: {}, tour: { added: [], updated: [], skipped: [] } };
    const fol = { ...(d.followers || {}) };
    for (const [k, v] of Object.entries(followers)) {
      if (v === null) continue;                                   // not checked this week
      const old = fol[k];
      const prev = old && old.asof && old.asof !== b.asof && old.count != null && old.count !== '' ? { count: Number(old.count), asof: old.asof } : old?.prev;
      fol[k] = { count: v, asof: b.asof, source: 'Muse', ...(prev ? { prev } : {}) };
      changes.followers[k] = { old: old?.count ?? null, new: v, old_asof: old?.asof ?? null };
    }

    // Tour: match on the same date plus the same city or venue; never delete, never re-add dismissed.
    const rows = (d.tour || []).map(r => ({ ...r }));
    const dismissed = new Set(d.tour_dismissed || []);
    for (const t of tourIn) {
      const inc = { date: t.date, city: String(t.city || '').trim(), venue: String(t.venue || '').trim(), notes: String(t.notes || '').trim(), ticket_url: String(t.ticket_url || '').trim() };
      const extId = `muse:${inc.date}:${cityKey(inc.city) || venueKey(inc.venue)}`;
      const hit = rows.find(r => r.ext_id === extId) || rows.find(r => r.date === inc.date &&
        ((inc.city && cityKey(r.city) === cityKey(inc.city)) || (inc.venue && r.venue && venueKey(r.venue) === venueKey(inc.venue))));
      if (hit) {
        const before = JSON.stringify(hit);
        for (const k of ['venue', 'ticket_url', 'notes']) if (inc[k] && inc[k] !== hit[k]) hit[k] = inc[k];
        if (t.announced === true) hit.announced = true;
        if (JSON.stringify(hit) !== before) changes.tour.updated.push({ date: inc.date, city: hit.city, venue: hit.venue });
        else changes.tour.skipped.push({ date: inc.date, city: hit.city, reason: 'already listed' });
      } else if (dismissed.has(extId)) {
        changes.tour.skipped.push({ date: inc.date, city: inc.city, reason: 'removed by hand earlier' });
      } else {
        rows.push({ key: crypto.randomUUID().slice(0, 8), ...inc, source: 'muse', announced: t.announced === true, ext_id: extId });
        changes.tour.added.push({ date: inc.date, city: inc.city, venue: inc.venue });
      }
    }
    rows.sort((x, y) => String(x.date || '9').localeCompare(String(y.date || '9')));

    if (dryRun) return { dry_run: true, id: p.id, changes };

    const nd = { ...d, followers: fol, tour: rows };
    const stamp = now();
    if (Object.keys(followers).length) nd.followers_synced_at = stamp;
    if (tourIn.length) nd.tour_synced_at = stamp;
    // updated_at moves forward, so anyone with the project open gets Muse's numbers merged
    // into their next save (the app combines non-overlapping changes) instead of overwriting them.
    const r = await env.DB.prepare('UPDATE projects SET data = ?, updated_at = ?, updated_by = ? WHERE id = ? AND updated_at = ?')
      .bind(JSON.stringify(nd), stamp, MUSE.email, p.id, p.updated_at).run();
    if (!(r.meta?.changes ?? r.changes)) continue;                // someone saved in between: try again

    // Weekly history per artist for the Dashboard (kept server-side, ~2 years).
    const ak = p.artist.trim().toLowerCase();
    for (const [k, v] of Object.entries(followers)) {
      if (v === null) continue;
      const key = `stat_history:${ak}:${k}`;
      const cur = await env.DB.prepare('SELECT value FROM sync_state WHERE key = ?').bind(key).first();
      let hist = []; try { hist = cur ? JSON.parse(cur.value) : []; } catch { hist = []; }
      hist = hist.filter(([dd]) => dd !== b.asof).concat([[b.asof, v]]).sort((x, y) => x[0].localeCompare(y[0])).slice(-110);
      await env.DB.prepare('INSERT INTO sync_state (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2').bind(key, JSON.stringify(hist)).run();
    }
    await learnFromProject(p.id, MUSE, env);
    const fl = Object.entries(changes.followers).map(([k, c]) => `${k} ${c.old ?? '—'}→${c.new}`).join(', ');
    await logSync(env, 'info', `muse: ${p.artist} — ${p.title} (${p.id}) asof ${b.asof}: ${fl || 'no counts'}; tour +${changes.tour.added.length} ~${changes.tour.updated.length}`);
    return { dry_run: false, project: { id: p.id, followers: fol, tour: rows, updated_at: stamp, updated_by: MUSE.email }, changes };
  }
  throw new HttpError(409, 'The project kept changing while saving. Try again in a minute.');
}

// ── CHARTMETRIC ──────────────────────────────────────────────
// Auth: the account's refresh token (CHARTMETRIC_REFRESH_TOKEN secret) is
// exchanged at /api/token for a 1-hour access token, cached per isolate.
const CM = 'https://api.chartmetric.com/api';
let _cmToken = null;

async function cmToken(env) {
  if (_cmToken && _cmToken.exp > Date.now() + 60e3) return _cmToken.token;
  const r = await fetch(CM + '/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshtoken: env.CHARTMETRIC_REFRESH_TOKEN }) });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || !t.token) throw new HttpError(502, 'Chartmetric rejected the refresh token' + (t.error ? ': ' + t.error : ''));
  _cmToken = { token: t.token, exp: Date.now() + (t.expires_in || 3600) * 1000 };
  return _cmToken.token;
}

async function cmGet(path, env) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(CM + path, { headers: { Authorization: 'Bearer ' + await cmToken(env) } });
    if (r.status === 429) {                       // rate limited: wait for the reset the API reports
      const reset = Number(r.headers.get('X-RateLimit-Reset'));
      const wait = reset > 1e9 ? Math.min(5000, reset * 1000 - Date.now()) : 1200;
      await new Promise(res => setTimeout(res, Math.max(500, wait)));
      continue;
    }
    if (r.status === 401) { _cmToken = null; continue; }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new HttpError(502, `Chartmetric ${path.split('?')[0]} failed (HTTP ${r.status})${d.error ? ': ' + d.error : ''}`);
    return d;
  }
  throw new HttpError(503, 'Chartmetric is rate-limiting requests. Try again in a moment.');
}

// Accepts a name or a Spotify/Apple/Deezer URL.
async function cmSearch(q, env) {
  if (!String(q).trim()) throw new HttpError(400, 'Enter an artist name');
  const d = await cmGet(`/search?type=artists&limit=8&q=${encodeURIComponent(String(q).slice(0, 100))}`, env);
  return (d.obj?.artists || []).map(a => ({ id: a.id, name: a.name, image_url: a.image_url || '', sp_followers: a.sp_followers ?? null, sp_monthly_listeners: a.sp_monthly_listeners ?? null, score: a.cm_artist_score ?? null }));
}

// cm_statistics field → our follower key
const CM_STATS = { instagram: 'ins_followers', tiktok: 'tiktok_followers', youtube: 'ycs_subscribers', facebook: 'fs_likes', twitter: ['twitter_followers', 'ts_followers'],
  soundcloud: 'soundcloud_followers', spotify: 'sp_followers', spotify_listeners: 'sp_monthly_listeners', deezer: 'deezer_fans' };

// our follower key → Chartmetric stat [source, field]
const CM_SERIES = { instagram: ['instagram', 'followers'], tiktok: ['tiktok', 'followers'], youtube: ['youtube_channel', 'subscribers'],
  facebook: ['facebook', 'likes'], twitter: ['twitter', 'followers'], soundcloud: ['soundcloud', 'followers'],
  spotify: ['spotify', 'followers'], spotify_listeners: ['spotify', 'listeners'], deezer: ['deezer', 'fans'] };

async function cmArtist(cmId, env, { followersOnly = false, growth = true } = {}) {
  if (!/^\d+$/.test(String(cmId))) throw new HttpError(400, 'Bad Chartmetric id');
  const meta = (await cmGet(`/artist/${cmId}`, env)).obj || {};
  const urls = followersOnly ? [] : (await cmGet(`/artist/${cmId}/urls`, env)).obj;
  let related = [];
  if (!followersOnly) try { related = (await cmGet(`/artist/${cmId}/relatedartists?limit=8`, env)).obj || []; } catch { /* optional */ }
  const today = new Date().toISOString().slice(0, 10);
  const out = { source: 'Chartmetric', chartmetric_id: String(cmId), name: meta.name || '', image_url: meta.image_url || '',
    website: '', hometown: '', genre: '', riyl: '', social: {}, dsp_links: {}, social_extra: [], followers: {} };
  out.hometown = [meta.hometown_city, meta.code2].filter(Boolean).join(', ');
  const g = meta.genres || {};
  out.genre = [g.primary?.name, ...(g.secondary || []).map(x => x.name)].filter(Boolean).slice(0, 3)
    .map(n => n.replace(/(^|[\s/&-])\w/g, c => c.toUpperCase())).join(', ');
  out.riyl = related.map(r => r.name).filter(Boolean).slice(0, 6).join(', ');
  for (const row of Array.isArray(urls) ? urls : []) {
    for (const href of [].concat(row.url || [])) {
      if (!href) continue;
      if (row.domain === 'website') { if (!out.website) out.website = href; continue; }
      let host; try { host = new URL(href).hostname.replace(/^www\./, ''); } catch { continue; }
      const hit = LINK_HOSTS.find(([re]) => re.test(host));
      if (!hit) continue;
      const target = hit[1] === 'social' ? out.social : out.dsp_links;
      if (!target[hit[2]]) target[hit[2]] = href.replace(/\?hl=[a-z-]+$/i, '');
    }
  }
  const st = meta.cm_statistics || {};
  for (const [key, fields] of Object.entries(CM_STATS)) {
    const v = [].concat(fields).map(f => st[f]).find(x => x !== null && x !== undefined && x !== '');
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) out.followers[key] = { count: Math.round(n), asof: today, source: 'Chartmetric' };
  }
  // Growth: the latest time-series point carries 7- and 30-day diffs. Only asked
  // for platforms the artist actually has, to keep the call count down.
  for (const [key, [src, field]] of Object.entries(CM_SERIES)) {
    if (!growth || !out.followers[key]) continue;
    try {
      const pts = (await cmGet(`/artist/${cmId}/stat/${src}?field=${field}&latest=true`, env)).obj?.[field] || [];
      const pt = pts[pts.length - 1];
      if (!pt) continue;
      const num = x => (x === null || x === undefined || x === '' || !Number.isFinite(Number(x))) ? null : Number(x);
      Object.assign(out.followers[key], {
        count: num(pt.value) ?? out.followers[key].count,
        asof: String(pt.timestp || today).slice(0, 10),
        week: num(pt.weekly_diff), month: num(pt.monthly_diff), month_pct: num(pt.monthly_diff_percent),
      });
    } catch { /* growth is optional; the count from cm_statistics stands */ }
  }
  return out;
}

// ── TOUR DATES (Chartmetric live events) ─────────────────────
// Chartmetric aggregates Songkick, JamBase, SeatGeek and Ticketmaster listings.
// Anything listed there is public, so it counts as announced. Manually entered
// shows stay "not announced" until a matching listing (same date + city) appears.
async function cmEvents(cmId, env) {
  const out = [];
  for (const type of ['concert', 'festival']) {
    const d = await cmGet(`/artist/${cmId}/current/events?fromDaysAgo=30&toDaysAgo=-540&limit=100&type=${type}`, env);
    for (const e of d.obj || []) {
      const date = String(e.start_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      out.push({
        ext_id: 'cm:' + e.id, date,
        city: [e.city?.name, e.city?.province || e.code2].filter(Boolean).join(', '),
        venue: e.venue_name || '',
        notes: e.type === 'Festival' && e.event_name ? String(e.event_name).replace(/\s*\(cancelled\)\s*$/i, '') : '',
        ticket_url: e.ticketmaster_event_url || e.seatgeek_event_url || e.songkick_event_url || e.jambase_event_url || '',
        cancelled: /\(cancelled\)/i.test(e.event_name || ''),
      });
    }
  }
  return out;
}

const cityKey = c => String(c || '').split(',')[0].trim().toLowerCase();

const venueKey = v => String(v || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/\s+(w\/|with)\s.*$/, '').replace(/&/g, ' and ').replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, '');

// Match a listing to an existing row, most certain first:
//   same listing → same date + city → same date + venue → the only unlinked show that day.
// Listings someone deleted from the project (tour_dismissed) are never re-added.
function mergeTour(rows, events, dismissed = []) {
  rows = (rows || []).map(r => ({ ...r }));
  let added = 0, updated = 0;
  const skip = new Set(dismissed);
  for (const ev of events) {
    if (skip.has(ev.ext_id)) continue;
    const open = rows.filter(r => !r.ext_id && r.date === ev.date);
    const hit = rows.find(r => r.ext_id === ev.ext_id)
      || open.find(r => cityKey(r.city) === cityKey(ev.city))
      || open.find(r => r.venue && venueKey(r.venue) === venueKey(ev.venue))
      || (open.length === 1 && !events.some(o => o !== ev && o.date === ev.date) ? open[0] : null);
    if (hit) {
      const before = JSON.stringify(hit);
      hit.ext_id = ev.ext_id; hit.ticket_url = ev.ticket_url || hit.ticket_url || ''; hit.cancelled = ev.cancelled; hit.announced = true;
      if (hit.source === 'chartmetric') Object.assign(hit, { date: ev.date, city: ev.city, venue: ev.venue, notes: hit.notes || ev.notes });
      else { if (!hit.venue) hit.venue = ev.venue; if (!hit.city) hit.city = ev.city; }
      if (JSON.stringify(hit) !== before) updated++;
    } else {
      rows.push({ key: crypto.randomUUID().slice(0, 8), ...ev, source: 'chartmetric', announced: true });
      added++;
    }
  }
  rows.sort((a, b) => String(a.date || '9').localeCompare(String(b.date || '9')));
  return { rows, added, updated };
}

async function projectCmId(p, env) {
  const d = p.data || {};
  if (d.chartmetric_id) return d.chartmetric_id;
  const a = await env.DB.prepare('SELECT profile FROM artists WHERE name = ? COLLATE NOCASE').bind(p.artist).first();
  let prof = {}; try { prof = JSON.parse(a?.profile || '{}'); } catch { /* none */ }
  if (prof.chartmetric_id) return prof.chartmetric_id;
  const spotify = d.dsp_links?.spotify || prof.dsp_links?.spotify;
  return spotify ? (await cmSearch(spotify, env))[0]?.id || null : null;
}

async function pullProjectTour(projectId, user, env, strict, background = false) {
  const p = await getRow(TABLES.projects, projectId, env);
  if (!p) throw new HttpError(404, 'Project not found');
  const cmId = await projectCmId(p, env);
  if (!cmId) {
    if (strict) throw new HttpError(400, 'This artist isn’t linked to Chartmetric yet. Use “Look up online” (or add their Spotify link) first.');
    p.data.tour_synced_at = now();      // checked; try again tomorrow
    await patchRow(TABLES.projects, p.id, { data: JSON.stringify(p.data) }, user, env, p.updated_at);
    return { added: 0, updated: 0, skipped: true };
  }
  const events = await cmEvents(cmId, env);
  const { rows, added, updated } = mergeTour(p.data.tour, events, p.data.tour_dismissed || []);
  p.data.tour = rows;
  p.data.chartmetric_id = String(cmId);
  p.data.tour_synced_at = now();
  await patchRow(TABLES.projects, p.id, { data: JSON.stringify(p.data) }, user, env, (added || updated) && !background ? now() : p.updated_at);
  return { added, updated, found: events.length };
}

// Scheduled Chartmetric refreshes for current projects (release date within the
// last 120 days, or none yet). Each 5-minute cron run handles a small batch, so a
// run never exceeds Cloudflare's per-invocation request limit:
//   tour dates      daily, from 09:00 UTC   (5 projects per run, 2 requests each)
//   follower counts weekly, from Monday 09:00 UTC (2 projects per run, ~10 requests each)
async function scheduledChartmetric(env) {
  if (!env.CHARTMETRIC_REFRESH_TOKEN) return;
  const nowD = new Date();
  const today = nowD.toISOString().slice(0, 10);
  const dayStart = nowD.getUTCHours() >= 9 ? today + 'T09:00:00.000Z' : addDays(today, -1) + 'T09:00:00.000Z';
  const monday = addDays(today, -((nowD.getUTCDay() + 6) % 7)) + 'T09:00:00.000Z';
  const current = `(release_date IS NULL OR release_date >= '${addDays(today, -120)}')`;
  const sys = { email: 'chartmetric-sync' };

  const due = async (field, since, limit) => (await env.DB.prepare(
    `SELECT id FROM projects WHERE ${current} AND (json_extract(data, '$.${field}') IS NULL OR json_extract(data, '$.${field}') < ?) ORDER BY release_date IS NULL, release_date LIMIT ${limit}`)
    .bind(since).all()).results;

  for (const { id } of await due('tour_synced_at', dayStart, 5)) {
    try { await pullProjectTour(id, sys, env, false, true); }
    catch (e) { await logSync(env, 'warn', `tour sync ${id}: ${e.message}`); }
  }
  if (nowD.toISOString() >= monday) {
    for (const { id } of await due('followers_synced_at', monday, 2)) {
      try { await refreshProjectFollowers(id, sys, env); }
      catch (e) { await logSync(env, 'warn', `follower sync ${id}: ${e.message}`); }
    }
  }
}

// Latest follower counts + 30-day growth for one project, saved to the project and
// learned into the artist profile. The previous reading is kept for comparison.
async function refreshProjectFollowers(projectId, user, env) {
  const p = await getRow(TABLES.projects, projectId, env);
  if (!p) return;
  const cmId = await projectCmId(p, env);
  p.data.followers_synced_at = now();
  if (cmId) {
    const fresh = (await cmArtist(cmId, env, { followersOnly: true })).followers;
    p.data.followers ||= {};
    for (const [k, f] of Object.entries(fresh)) {
      const old = p.data.followers[k];
      const prev = old && old.asof && old.asof !== f.asof ? { count: old.count, asof: old.asof } : old?.prev;
      p.data.followers[k] = { ...f, ...(prev ? { prev } : {}) };
    }
    p.data.chartmetric_id = String(cmId);
  }
  // Background data: keep updated_at so anyone editing the project isn't hit with a save conflict.
  await patchRow(TABLES.projects, p.id, { data: JSON.stringify(p.data) }, user, env, p.updated_at);
  if (cmId) await learnFromProject(p.id, user, env);
}

// ── LINK INFO (press paste) ──────────────────────────────────
// Reads a public article's site name and headline from its <meta> tags so pasted
// press links can be labelled and sorted. Best effort: some sites block bots.
async function linkInfo(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new HttpError(400, 'Not a link'); }
  if (!/^https?:$/.test(u.protocol) || /^(localhost|\d+\.\d+\.\d+\.\d+|\[.*\])$/i.test(u.hostname)) throw new HttpError(400, 'Not a public link');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(u.href, { redirect: 'follow', signal: ctrl.signal, headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml' } });
    if (!r.ok || !/html/i.test(r.headers.get('content-type') || '')) return { url: r.url || u.href };
    // Only the <head> matters; stop reading after ~200 KB.
    const reader = r.body.getReader(); let html = '', size = 0;
    while (size < 200000) { const { done, value } = await reader.read(); if (done) break; size += value.length; html += new TextDecoder().decode(value); if (/<\/head>/i.test(html)) break; }
    try { reader.cancel(); } catch { /* ignore */ }
    const meta = name => {
      const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*>`, 'i'));
      const c = m && m[0].match(/content=["']([^"']*)["']/i);
      return c ? decodeEntities(c[1]).trim() : '';
    };
    const title = meta('og:title') || meta('twitter:title') || decodeEntities((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '').trim();
    return { url: r.url || u.href, site: meta('og:site_name'), title: title.slice(0, 300) };
  } catch { return { url: u.href }; }
  finally { clearTimeout(timer); }
}

function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|#39|nbsp|rsquo|lsquo|ldquo|rdquo|ndash|mdash|hellip);/gi, (m, e) => {
    const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…' };
    if (map[e.toLowerCase()]) return map[e.toLowerCase()];
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
    return m;
  });
}

// ── DASHBOARD: Spotify monthly listeners for current projects ─
// Current = no release date yet, or released within the last 12 months. One series
// per artist (six months of daily points from Chartmetric), cached 12 hours.
// Built only from numbers already stored, never a Chartmetric call: the Spotify
// monthly-listener history cached from Chartmetric earlier (cm_listeners:<id>), the
// weekly readings Muse sends (stat_history:<artist>:spotify_listeners), and each
// project's current / previous reading.
async function dashboardListeners(env) {
  const today = new Date().toISOString().slice(0, 10);
  const rows = (await env.DB.prepare('SELECT id, artist, title, release_date, status, data FROM projects WHERE release_date IS NULL OR release_date >= ? ORDER BY release_date IS NULL, release_date')
    .bind(addDays(today, -365)).all()).results;
  const byArtist = new Map();
  for (const r of rows) {
    const k = r.artist.trim().toLowerCase();
    if (!byArtist.has(k)) byArtist.set(k, { artist: r.artist, projects: [], datas: [] });
    const a = byArtist.get(k);
    let data = {}; try { data = JSON.parse(r.data || '{}'); } catch { /* bad row */ }
    a.projects.push({ id: r.id, title: r.title, release_date: r.release_date, status: r.status });
    a.datas.push(data);
  }
  const state = async key => { const r = await env.DB.prepare('SELECT value FROM sync_state WHERE key = ?').bind(key).first(); try { return r ? JSON.parse(r.value) : null; } catch { return null; } };
  const out = [];
  for (const [k, a] of byArtist) {
    const pts = new Map();                                   // date → value, newest source wins
    const cmIds = new Set(a.datas.map(d => d.chartmetric_id).filter(Boolean));
    for (const id of cmIds) for (const [d, v] of (await state(`cm_listeners:${id}`))?.data?.points || []) pts.set(d, v);
    for (const d of a.datas) {
      const f = d.followers?.spotify_listeners;
      if (f?.prev?.asof && f.prev.count != null) pts.set(f.prev.asof, Number(f.prev.count));
      if (f?.asof && f.count != null && f.count !== '') pts.set(f.asof, Number(f.count));
    }
    for (const [d, v] of (await state(`stat_history:${k}:spotify_listeners`)) || []) pts.set(d, v);
    const points = [...pts].filter(([d, v]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(v)).sort((x, y) => x[0].localeCompare(y[0]));
    const last = points[points.length - 1];
    out.push({ artist: a.artist, projects: a.projects, points, latest: last ? { value: last[1], date: last[0] } : null,
      error: last ? null : 'No monthly-listener numbers yet' });
  }
  return { configured: true, artists: out };
}
