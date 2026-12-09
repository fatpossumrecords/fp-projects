import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import { generateKeyPairSync } from 'crypto';
const dir = new URL('.', import.meta.url).pathname.replace(/\/$/, '');
const worker = (await import(dir + '/worker.js')).default;

// ── D1 shim over node:sqlite ──
const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(dir + '/schema.sql', 'utf8'));
db.exec(fs.readFileSync(dir + '/seed.sql', 'utf8'));
const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  first: async () => db.prepare(sql).get(...args) ?? null,
  all: async () => ({ results: db.prepare(sql).all(...args) }),
  run: async () => db.prepare(sql).run(...args),
  _exec() { return /^\s*select/i.test(sql) ? { results: db.prepare(sql).all(...args) } : db.prepare(sql).run(...args); },
});
const DB = { prepare: sql => stmt(sql), batch: async list => list.map(s => s._exec()) };

// ── mock Google ──
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const cals = { REL: new Map(), INT: new Map() };
let seq = 0, clock = Date.now();
const stamp = () => new Date(clock += 1000).toISOString();
const changed = { REL: [], INT: [] };
const touch = (c, ev) => { ev.updated = stamp(); changed[c].push(ev.id); };
const realFetch = globalThis.fetch;
const drive = { files: new Map(), seq: 0, perms: [], sheetCalls: [] };
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  if (u.host === 'oauth2.googleapis.com') return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
  // Google Drive / Sheets (shared drive): files the service account can reach live in drive.files.
  if (u.host === 'sheets.googleapis.com' || /\/drive\/v3\/files/.test(u.pathname)) {
    const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s });
    const sid = (u.pathname.match(/spreadsheets\/([^/:]+)/) || [])[1];
    const fid = (u.pathname.match(/files\/([^/]+?)(?:\/permissions)?$/) || [])[1];
    if (u.host === 'sheets.googleapis.com') {
      if (!drive.files.has(sid)) return J({ error: { message: 'not found' } }, 404);
      if (opts.method === 'POST') { drive.sheetCalls.push(JSON.parse(opts.body)); return J({}); }
      return J({ sheets: [{ properties: { sheetId: 0 } }] });
    }
    if (/\/permissions$/.test(u.pathname)) { drive.perms.push(JSON.parse(opts.body)); return J({ id: 'perm' }); }
    if (!opts.method || opts.method === 'GET') return fid === 'SHARED' ? J({ id: 'SHARED', name: 'Project Planner', capabilities: { canAddChildren: true, canEdit: true } }) : J({ error: { message: 'File not found' } }, 404);
    if (opts.method === 'PATCH') {
      if (!drive.files.has(fid)) return J({ error: { message: 'File not found' } }, 404);
      drive.files.get(fid).body = opts.body; return J({ id: fid, webViewLink: 'https://docs.google.com/document/d/' + fid + '/edit' });
    }
    const meta = opts.body.startsWith('--') ? JSON.parse(opts.body.split('\r\n\r\n')[1].split('\r\n')[0]) : JSON.parse(opts.body);
    const id = 'f' + (++drive.seq);
    drive.files.set(id, { ...meta, body: opts.body });
    return J({ id, webViewLink: `https://docs.google.com/${/sheet/.test(meta.mimeType) ? 'spreadsheets' : 'document'}/d/${id}/edit` });
  }
  if (u.host === 'api.chartmetric.com') {
    // Shapes copied from the Chartmetric API reference examples.
    const J = d => new Response(JSON.stringify(d));
    if (u.pathname === '/api/token') return J({ token: 'cm', expires_in: 3600 });
    if (u.pathname === '/api/search') return J({ obj: { artists: [{ id: 2000, name: 'Nina Sky', sp_followers: 1200, sp_monthly_listeners: 34000 }] } });
    if (u.pathname === '/api/artist/2000') return J({ obj: { id: 2000, name: 'Nina Sky', code2: 'US', hometown_city: 'Queens',
      genres: { primary: { name: 'pop' }, secondary: [{ name: 'r&b/soul' }, { name: 'dance' }] },
      cm_statistics: { sp_followers: 147460505, sp_monthly_listeners: 106103812, ins_followers: '52000', tiktok_followers: 9100, ycs_subscribers: 31000, fs_likes: null, twitter_followers: 8800, deezer_fans: 410 } } });
    if (u.pathname === '/api/artist/2000/urls') return J({ obj: [
      { domain: 'spotify', url: ['https://open.spotify.com/artist/3TVXtAsR1Inumwj472S9r4'] }, { domain: 'instagram', url: ['https://www.instagram.com/ninasky/?hl=en'] },
      { domain: 'twitter', url: ['https://twitter.com/ninasky'] }, { domain: 'youtube', url: ['https://www.youtube.com/channel/UCByOQJjav0CUDwxCk-jVNRQ'] },
      { domain: 'website', url: ['http://www.ninasky.com/'] }, { domain: 'itunes', url: 'https://music.apple.com/us/artist/123' }, { domain: 'genius', url: ['https://genius.com/artists/nina'] } ] });
    if (u.pathname === '/api/artist/2000/current/events') return J({ obj: u.searchParams.get('type') === 'festival'
      ? [{ id: 9, event_name: 'Pitchfork Music Festival', type: 'Festival', start_date: '2027-07-17T00:00:00.000Z', venue_name: 'Union Park', city: { name: 'Chicago', province: 'Illinois' }, code2: 'US' }]
      : [{ id: 7, event_name: 'Nina Sky at The Basement East', type: 'Concert', start_date: '2027-03-14T00:00:00.000Z', venue_name: 'The Basement East', city: { name: 'Nashville', province: 'Tennessee' }, code2: 'US', ticketmaster_event_url: 'https://ticketmaster.com/e/7' },
         { id: 8, event_name: 'Nina Sky at Terminal West (cancelled)', type: 'Concert', start_date: '2027-03-15T00:00:00.000Z', venue_name: 'Terminal West', city: { name: 'Atlanta', province: 'Georgia' }, code2: 'US' }] });
    if (u.pathname.startsWith('/api/artist/2000/stat/')) {
      const field = u.searchParams.get('field');
      if (u.pathname.endsWith('/instagram')) return J({ obj: { [field]: [{ value: 52400, timestp: '2026-10-20T08:00:00.000Z', weekly_diff: 300, monthly_diff: 1200, monthly_diff_percent: 2.34 }] } });
      if (u.pathname.endsWith('/spotify') && field === 'listeners' && !u.searchParams.get('latest')) return J({ obj: { listeners: [
        { value: 100000, timestp: '2026-08-01T08:00:00.000Z' }, { value: 104000, timestp: '2026-09-01T08:00:00.000Z' },
        { value: 106000000 > 0 ? 106000 : 0, timestp: '2026-10-20T08:00:00.000Z', weekly_diff: -500, monthly_diff: 2000, monthly_diff_percent: 1.9 }] } });
      if (u.pathname.endsWith('/spotify') && field === 'listeners') return J({ obj: { listeners: [{ value: 106000000, timestp: '2026-10-20T08:00:00.000Z', weekly_diff: -50000, monthly_diff: -239091, monthly_diff_percent: -0.67 }] } });
      return new Response('{}', { status: 500 });
    }
    if (u.pathname === '/api/artist/2000/relatedartists') return J({ obj: [{ id: 1, name: 'Ciara' }, { id: 2, name: 'Cassie' }] });
    return J({});
  }
  const m = u.pathname.match(/calendars\/([^/]+)\/events(?:\/(.+))?$/);
  const c = decodeURIComponent(m[1]), id = m[2] && decodeURIComponent(m[2]), cal = cals[c];
  const body = opts.body ? JSON.parse(opts.body) : null;
  const j = (d, s = 200) => new Response(JSON.stringify(d), { status: s });
  if (opts.method === 'POST') { const ev = { ...body, id: 'e' + (++seq), status: 'confirmed' }; cal.set(ev.id, ev); touch(c, ev); return j(ev); }
  if (opts.method === 'PUT') { if (!cal.has(id)) return j({}, 404); const ev = { ...body, id, status: 'confirmed' }; cal.set(id, ev); touch(c, ev); return j(ev); }
  if (opts.method === 'PATCH') { const ev = cal.get(id); ev.extendedProperties = body.extendedProperties; touch(c, ev); return j(ev); }
  if (opts.method === 'DELETE') { const ev = cal.get(id); if (ev) { ev.status = 'cancelled'; touch(c, ev); } return new Response(null, { status: 204 }); }
  // list: syncToken = index into change log
  const tok = u.searchParams.get('syncToken');
  const ids = tok ? [...new Set(changed[c].slice(Number(tok.slice(1))))] : [...cal.keys()];
  return j({ items: ids.map(i => cal.get(i)), nextSyncToken: 't' + changed[c].length });
};

const env = { DB, SESSION_SECRET: 's', DEV_BYPASS_EMAIL: 'patrick@fatpossum.com', ADMIN_EMAIL: 'patrick@fatpossum.com', ALLOWED_ORIGINS: 'http://x',
  GOOGLE_SA_EMAIL: 'sa@x', GOOGLE_SA_KEY: privateKey, CHARTMETRIC_REFRESH_TOKEN: 'rt', CHARTMETRIC_SCHEDULED: 'true', CAL_RELEASES_ID: 'REL', CAL_INTERNAL_ID: 'INT', APP_URL: 'https://app/' };
const waits = [];
const ctx = { waitUntil: p => waits.push(p) };
const call = async (method, path, body, token) => {
  const r = await worker.fetch(new Request('http://w' + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined }), env, ctx);
  while (waits.length) await waits.shift();
  return r.json();
};
const { token } = await call('POST', '/auth/dev');
const A = (m, p, b) => call(m, p, b, token);
const ok = (cond, msg) => console.log((cond ? 'PASS ' : 'FAIL ') + msg);

// 1. app → Google
const rel = await A('POST', '/api/releases', { artist: 'A - B', title: 'Album', format: 'LP', release_date: '2027-02-05', status: 'Confirmed' });
let r1 = await A('GET', '/api/releases/' + rel.id);
ok(r1.gcal_event_id && cals.REL.get(r1.gcal_event_id).summary === 'A - B — Album [LP]', 'release pushed to Google with correct title');
await A('POST', '/api/sync');
r1 = await A('GET', '/api/releases/' + rel.id);
ok(r1.artist === 'A - B' && r1.title === 'Album', 'round-trip of app-written event does not alter artist/title');

// 2. Google → app: move date
const ev = cals.REL.get(r1.gcal_event_id);
ev.start = { date: '2027-02-12' }; touch('REL', ev);
await A('POST', '/api/sync');
r1 = await A('GET', '/api/releases/' + rel.id);
ok(r1.release_date === '2027-02-12', 'date moved in Google flows back to app');

// 3. Google → app: rename
ev.summary = 'A - B — Album (Deluxe) [2xLP]'; touch('REL', ev);
await A('POST', '/api/sync');
r1 = await A('GET', '/api/releases/' + rel.id);
ok(r1.title === 'Album (Deluxe)' && r1.format === '2xLP' && r1.artist === 'A - B', 'rename in Google updates title/format');

// 4. new event created in Google
const nid = 'g1'; cals.INT.set(nid, { id: nid, status: 'confirmed', summary: 'Label meeting', start: { date: '2027-01-20' } }); touch('INT', cals.INT.get(nid));
await A('POST', '/api/sync');
const ms = await A('GET', '/api/milestones');
const created = ms.find(m => m.gcal_event_id === nid);
ok(created && created.title === 'Label meeting' && cals.INT.get(nid).extendedProperties?.private?.fpId === created.id, 'event created in Google becomes an internal date and gets tagged');

// 5. app wins when edited after Google
const before = cals.REL.get(r1.gcal_event_id);
await A('PUT', '/api/releases/' + rel.id, { status: 'Released' });
ok(cals.REL.get(r1.gcal_event_id).description.includes('Status: Released'), 'app edit updates Google event description');
await A('POST', '/api/sync');
r1 = await A('GET', '/api/releases/' + rel.id);
ok(r1.status === 'Released' && r1.release_date === '2027-02-12', 'sync after app edit is a no-op');

// 6. deletions
cals.INT.get(nid).status = 'cancelled'; touch('INT', cals.INT.get(nid));
await A('POST', '/api/sync');
const unt = (await A('GET', '/api/milestones')).find(m => m.id === created.id);
ok(unt && !unt.gcal && !unt.gcal_event_id, 'deleting an internal date\'s event in Google keeps the date in the app, unticked');

// 6b. internal dates are opt-in for Google Calendar
const om = await A('POST', '/api/milestones', { title: 'Opt-in test', date: '2027-03-03' });
ok(!om.gcal_event_id && ![...cals.INT.values()].some(e => e.extendedProperties?.private?.fpId === om.id), 'a new internal date stays off Google Calendar by default');
await A('POST', '/api/sync');
ok(!(await A('GET', '/api/milestones/' + om.id)).gcal_event_id, 'the background sync does not push unticked dates');
await A('PUT', '/api/milestones/' + om.id, { gcal: true });
const omOn = await A('GET', '/api/milestones/' + om.id);
ok(omOn.gcal && omOn.gcal_event_id && cals.INT.get(omOn.gcal_event_id)?.summary === 'Opt-in test', 'ticking Google Cal puts the date on the calendar');
await A('PUT', '/api/milestones/' + om.id, { gcal: false });
const omOff = await A('GET', '/api/milestones/' + om.id);
ok(!omOff.gcal_event_id && cals.INT.get(omOn.gcal_event_id).status === 'cancelled', 'unticking takes it off the calendar');
const evId = r1.gcal_event_id; cals.REL.get(evId).status = 'cancelled'; touch('REL', cals.REL.get(evId));
await A('POST', '/api/sync');
r1 = await A('GET', '/api/releases/' + rel.id);
ok(r1.id && !r1.gcal_event_id, 'deleting release in Google keeps release, unlinks event');
await A('POST', '/api/sync');
r1 = await A('GET', '/api/releases/' + rel.id);
ok(r1.gcal_event_id && cals.REL.get(r1.gcal_event_id).status === 'confirmed', 'next sync backfill re-creates the release event');

// 7. app delete removes event
await A('DELETE', '/api/releases/' + rel.id);
ok(cals.REL.get(r1.gcal_event_id).status === 'cancelled', 'deleting in app cancels Google event');
await A('POST', '/api/sync');
ok(!(await A('GET', '/api/releases')).length, 'cancelled event for deleted record does not resurrect it');

// 8. project-linked release moved in Google writes back to the project format
const p = await A('POST', '/api/projects', { artist: 'C', title: 'D', release_date: '2027-06-01', data: { formats: [{ key: 'f1', format: 'LP' }] } });
const lr = (await A('GET', '/api/releases?project_id=' + p.id))[0];
const lev = cals.REL.get(lr.gcal_event_id); lev.start = { date: '2027-06-15' }; touch('REL', lev);
await A('POST', '/api/sync');
const p2 = await A('GET', '/api/projects/' + p.id);
ok(p2.data.formats[0].release_date === '2027-06-15', 'Google date change on a project format writes back into the project');
// 9. timeline items become release-calendar events; moving one in Google moves it in the project
const tp = await A('POST', '/api/projects', { artist: 'E', title: 'F', release_date: '2027-08-01', data: { timeline: [{ date: '2027-05-01', item: 'Album announce' }] } });
const tr = (await A('GET', '/api/releases?project_id=' + tp.id)).find(r => r.kind === 'timeline');
const tev = cals.REL.get(tr.gcal_event_id);
ok(tev && tev.summary === 'E — Album announce', 'timeline item pushed to Google as "Artist — Item"');
tev.start = { date: '2027-05-08' }; tev.summary = 'E — Album announce + pre-order'; touch('REL', tev);
await A('POST', '/api/sync');
const tp2 = await A('GET', '/api/projects/' + tp.id);
ok(tp2.data.timeline[0].date === '2027-05-08' && tp2.data.timeline[0].item === 'Album announce + pre-order', 'Google edit to a timeline event writes back into the project timeline');
await A('DELETE', '/api/projects/' + tp.id);
ok(!(await A('GET', '/api/releases')).some(r => r.id === tr.id) && cals.REL.get(tr.gcal_event_id).status === 'cancelled', 'deleting the project removes its timeline rows and events');

// 10. Chartmetric mapping
const cm = await A('GET', '/api/chartmetric/artist/2000');
ok(cm.website === 'http://www.ninasky.com/' && cm.social.instagram === 'https://www.instagram.com/ninasky/' && cm.dsp_links.apple === 'https://music.apple.com/us/artist/123', 'Chartmetric links map to website / socials / DSPs (genius ignored)');
ok(cm.hometown === 'Queens, US' && cm.genre === 'Pop, R&B/Soul, Dance' && cm.riyl === 'Ciara, Cassie', 'Chartmetric hometown, genre and RIYL');
ok(cm.followers.instagram.count === 52000 && cm.followers.instagram.month == null && cm.followers.spotify_listeners.count === 106103812, 'lookup takes counts from the artist record, with no per-platform growth calls');
ok(cm.followers.tiktok.count === 9100 && !cm.followers.facebook, 'lookup skips empty counts');
const fr = await A('POST', '/api/followers', { spotify: 'https://open.spotify.com/artist/3TVXtAsR1Inumwj472S9r4' });
ok(fr.source === 'Chartmetric' && fr.chartmetric_id === '2000' && fr.counts.tiktok.count === 9100, 'follower refresh finds the artist by Spotify link via Chartmetric');

// 11. tour dates: pulled shows merge with manual ones
const tp3 = await A('POST', '/api/projects', { artist: 'G', title: 'H', data: { chartmetric_id: '2000', tour: [
  { key: 'm1', date: '2027-03-14', city: 'Nashville, TN', venue: '', announced: false, source: 'manual' },
  { key: 'm2', date: '2027-04-01', city: 'Denver, CO', venue: 'Bluebird', announced: false, source: 'manual' } ] } });
const pull1 = await A('POST', `/api/projects/${tp3.id}/tour/pull`);
const t1 = pull1.project.data.tour;
const nash = t1.find(t => t.key === 'm1'), den = t1.find(t => t.key === 'm2');
ok(nash.announced === true && nash.venue === 'The Basement East' && nash.ticket_url === 'https://ticketmaster.com/e/7', 'manual unannounced show flips to announced when a matching listing appears');
ok(den.announced === false, 'manual show with no listing stays not announced');
ok(t1.length === 4 && t1.find(t => t.city.startsWith('Atlanta')).cancelled === true && t1.find(t => t.notes === 'Pitchfork Music Festival'), 'new concerts and festivals added, cancelled flagged');
const pull2 = await A('POST', `/api/projects/${tp3.id}/tour/pull`);
ok(pull2.project.data.tour.length === 4 && pull2.added === 0, 'pulling again adds no duplicates');
// city written differently but same venue / only show that day → still linked, not duplicated
const tp5 = await A('POST', '/api/projects', { artist: 'G2', title: 'H2', data: { chartmetric_id: '2000', tour: [
  { key: 'a', date: '2027-03-14', city: 'Music City', venue: 'Basement East', announced: false, source: 'manual' },
  { key: 'b', date: '2027-03-15', city: 'ATL', venue: '', announced: false, source: 'manual' } ] } });
const t5 = (await A('POST', `/api/projects/${tp5.id}/tour/pull`)).project.data.tour;
ok(t5.length === 3 && t5.find(t => t.key === 'a').announced && t5.find(t => t.key === 'b').ext_id === 'cm:8', 'matches by venue, or the only show that day, when the city is written differently');
// a pulled show the team deleted stays deleted
const p5 = await A('GET', '/api/projects/' + tp5.id);
p5.data.tour = p5.data.tour.filter(t => t.ext_id !== 'cm:9'); p5.data.tour_dismissed = ['cm:9'];
await A('PUT', '/api/projects/' + tp5.id, { data: p5.data, _expected_updated_at: p5.updated_at });
const t5b = (await A('POST', `/api/projects/${tp5.id}/tour/pull`)).project.data.tour;
ok(t5b.length === 2 && !t5b.some(t => t.ext_id === 'cm:9'), 'a deleted pulled show is not added back');

// 14. one event per release date for all formats
const gp = await A('POST', '/api/projects', { artist: 'Honey', title: 'LP2', release_date: '2027-04-09', data: { formats: [{ key: 'g1', format: 'LP', catalog: 'FP1' }, { key: 'g2', format: 'CD', catalog: 'FP2' }, { key: 'g3', format: 'Digital Album' }] } });
let grows = await A('GET', '/api/releases?project_id=' + gp.id);
const gid = grows[0].gcal_event_id;
ok(grows.length === 3 && grows.every(r => r.gcal_event_id === gid) && cals.REL.get(gid).summary === 'Honey — LP2 [LP / CD / Digital Album]', 'three formats on one date share one event');
ok(cals.REL.get(gid).description.startsWith('LP — FP1\nCD — FP2\nDigital Album'), 'event description lists each format with its cat #');
const gev = cals.REL.get(gid); gev.start = { date: '2027-04-16' }; touch('REL', gev);
await A('POST', '/api/sync');
grows = await A('GET', '/api/releases?project_id=' + gp.id);
ok(grows.every(r => r.release_date === '2027-04-16'), 'moving the shared event in Google moves every format');
const gpd = await A('GET', '/api/projects/' + gp.id);
ok(gpd.data.formats.every(f => !f.release_date || f.release_date === '2027-04-16'), 'and writes the new date back to the project');
const cd = grows.find(r => r.format === 'CD');
await A('PUT', '/api/releases/' + cd.id, { release_date: '2027-05-01' });
grows = await A('GET', '/api/releases?project_id=' + gp.id);
const cdRow = grows.find(r => r.format === 'CD'), lpRow = grows.find(r => r.format === 'LP');
ok(cdRow.gcal_event_id !== lpRow.gcal_event_id && cals.REL.get(lpRow.gcal_event_id).summary === 'Honey — LP2 [LP / Digital Album]' && cals.REL.get(cdRow.gcal_event_id).summary === 'Honey — LP2 [CD]', 'giving one format its own date splits it into its own event');
await A('PUT', '/api/releases/' + cdRow.id, { release_date: '2027-04-16' });
grows = await A('GET', '/api/releases?project_id=' + gp.id);
ok(new Set(grows.map(r => r.gcal_event_id)).size === 1 && cals.REL.get(cdRow.gcal_event_id).status === 'cancelled', 'moving it back re-joins the shared event and removes the extra one');
await A('DELETE', '/api/releases/' + grows.find(r => r.format === 'Digital Album').id);
ok(cals.REL.get(grows[0].gcal_event_id).summary === 'Honey — LP2 [LP / CD]' && cals.REL.get(grows[0].gcal_event_id).status === 'confirmed', 'deleting one format updates the shared event instead of removing it');
// one-time regroup of events created one-per-format before this change
const lr1 = await A('POST', '/api/releases', { artist: 'Old', title: 'Way', format: 'LP', release_date: '2027-06-06' });
const lr2 = await A('POST', '/api/releases', { artist: 'Old', title: 'Way', format: 'CD', release_date: '2027-06-06' });
const e1 = 'old-e1', e2 = 'old-e2';
for (const [e, f] of [[e1, 'LP'], [e2, 'CD']]) { cals.REL.set(e, { id: e, status: 'confirmed', summary: 'Old — Way [' + f + ']', start: { date: '2027-06-06' } }); }
await env.DB.batch([env.DB.prepare('UPDATE releases SET gcal_event_id = ? WHERE id = ?').bind(e1, lr1.id), env.DB.prepare('UPDATE releases SET gcal_event_id = ? WHERE id = ?').bind(e2, lr2.id),
  env.DB.prepare("DELETE FROM sync_state WHERE key = 'release_regroup_v1'")]);
for (let i = 0; i < 8; i++) await A('POST', '/api/sync');
const o1 = await A('GET', '/api/releases/' + lr1.id), o2 = await A('GET', '/api/releases/' + lr2.id);
ok(o1.gcal_event_id === o2.gcal_event_id && cals.REL.get(o1.gcal_event_id).summary === 'Old — Way [LP / CD]' && [e1, e2].filter(e => cals.REL.get(e).status === 'cancelled').length === 1, 'existing one-per-format events are merged and the spare removed');

// 13. shared calendar: other people's events are never imported or touched
env.CAL_RELEASES_SHARED = 'true';
const before13 = (await A('GET', '/api/releases')).length;
for (const [i, summary] of ['Peter Green Birthday', 'India ooo', 'Thanksgiving - US'].entries()) {
  const id = 'foreign' + i; cals.REL.set(id, { id, status: 'confirmed', summary, start: { date: '2026-11-0' + (i + 1) } }); touch('REL', cals.REL.get(id));
}
const mine = await A('POST', '/api/releases', { artist: 'Shared Test', title: 'On Primary', release_date: '2027-01-08' });
const mineEv = cals.REL.get((await A('GET', '/api/releases/' + mine.id)).gcal_event_id);
mineEv.start = { date: '2027-01-15' }; touch('REL', mineEv);
cals.REL.get('foreign1').status = 'cancelled'; touch('REL', cals.REL.get('foreign1'));
await A('POST', '/api/sync');
const rels13 = await A('GET', '/api/releases');
ok(rels13.length === before13 + 1 && !rels13.some(r => /Birthday|ooo|Thanksgiving/.test(r.artist + r.title)), 'shared calendar: birthdays / OOO / holidays are not imported');
ok((await A('GET', '/api/releases/' + mine.id)).release_date === '2027-01-15', 'shared calendar: moving an app event in Google still syncs back');
ok(!cals.REL.get('foreign0').extendedProperties && cals.REL.get('foreign0').summary === 'Peter Green Birthday', 'shared calendar: other events are left untouched');
env.CAL_RELEASES_SHARED = '';

// 15. dashboard: built from stored numbers only, never a Chartmetric call
let cmCalls = 0;
const fetch0 = globalThis.fetch;
globalThis.fetch = async (url, opts) => { if (new URL(url).host === 'api.chartmetric.com') cmCalls++; return fetch0(url, opts); };
const dp = await A('POST', '/api/projects', { artist: 'Dash Artist', title: 'Dash', release_date: '2027-05-01', data: { chartmetric_id: '777',
  followers: { spotify_listeners: { count: 5200, asof: '2026-11-01', prev: { count: 5000, asof: '2026-10-25' } } } } });
DB.prepare("INSERT INTO sync_state (key, value) VALUES ('cm_listeners:777', ?)").bind(JSON.stringify({ at: 0, data: { points: [['2026-09-01', 4000], ['2026-10-01', 4600]] } })).run();
const dash = await A('GET', '/api/dashboard/listeners');
const da = dash.artists.find(x => x.artist === 'Dash Artist');
ok(da && JSON.stringify(da.points) === JSON.stringify([['2026-09-01', 4000], ['2026-10-01', 4600], ['2026-10-25', 5000], ['2026-11-01', 5200]]) && da.latest.value === 5200,
  'dashboard joins cached Chartmetric history with the stored current / previous readings');
ok(cmCalls === 0, 'dashboard makes no Chartmetric calls');
globalThis.fetch = fetch0;

// 12. scheduled Chartmetric refresh (runs as the cron would)
const tp4 = await A('POST', '/api/projects', { artist: 'Nina Sky', title: 'Weekly', release_date: '2027-02-01', data: { chartmetric_id: '2000', followers: { instagram: { count: 50000, asof: '2026-09-01' } } } });
await worker.scheduled({}, env, ctx); while (waits.length) await waits.shift();
const tp4b = await A('GET', '/api/projects/' + tp4.id);
ok(tp4b.data.followers.instagram.count === 52400 && tp4b.data.followers.instagram.prev?.count === 50000 && tp4b.data.followers_synced_at, 'weekly refresh updates follower counts and keeps the previous reading');
ok(tp4b.data.tour?.length === 3 && tp4b.data.tour_synced_at, 'scheduled run also pulls tour dates');
ok(tp4b.updated_at === tp4.updated_at, 'background refresh does not bump updated_at (no save conflicts for editors)');
await worker.scheduled({}, env, ctx); while (waits.length) await waits.shift();
ok((await A('GET', '/api/projects/' + tp4.id)).data.followers_synced_at === tp4b.data.followers_synced_at, 'a second run the same week skips projects already refreshed');

// 17. Tour Dates page: one list across projects and artists without a project
const tpA = await A('POST', '/api/projects', { artist: 'Tour Band', title: 'LP1', release_date: '2027-04-01', data: { tour: [{ key: 'a1', date: '2027-05-01', city: 'Memphis, TN', venue: 'Hi Tone', announced: true }] } });
const tpB = await A('POST', '/api/projects', { artist: 'Tour Band', title: 'LP1 Deluxe', release_date: '2027-04-01', data: { tour: [{ key: 'b1', date: '2027-05-01', city: 'Memphis', venue: 'Hi Tone' }] } });
let tl = await A('GET', '/api/tour');
let memphis = tl.shows.filter(s => s.artist === 'Tour Band' && s.date === '2027-05-01');
ok(memphis.length === 1 && memphis[0].refs.length === 2 && memphis[0].projects.length === 2, 'tour: the same show on two projects of one artist is listed once');
await A('POST', '/api/tour', { artist: 'tour band', date: '2027-05-03', city: 'Brooklyn, NY', venue: 'Union Pool' });
const pa = await A('GET', '/api/projects/' + tpA.id), pb = await A('GET', '/api/projects/' + tpB.id);
ok(pa.data.tour.some(t => t.city === 'Brooklyn, NY') && pb.data.tour.some(t => t.city === 'Brooklyn, NY'), 'tour: a show added for an artist with projects goes into their current projects');
ok(pa.updated_at !== tpA.updated_at, 'tour: the project is marked changed, so open editors merge it');
const dupAdd = await A('POST', '/api/tour', { artist: 'Tour Band', date: '2027-05-03', city: 'Brooklyn', venue: 'Union Pool' });
ok(dupAdd.added === 0 && dupAdd.skipped === 1, 'tour: adding a show that is already listed is skipped');
await A('POST', '/api/tour', { artist: 'Solo Act', shows: [{ date: '2027-06-01', city: 'Oxford, MS', venue: 'Proud Larry\'s' }, { date: '2027-06-05', city: 'London, UK', venue: 'Lafayette' }] });
tl = await A('GET', '/api/tour');
const solo = tl.shows.filter(s => s.artist === 'Solo Act');
ok(solo.length === 2 && solo.every(s => s.refs[0].s && !s.projects.length), 'tour: shows for an artist without a project are kept on their own');
memphis = tl.shows.find(s => s.artist === 'Tour Band' && s.date === '2027-05-01');
await A('POST', '/api/tour/edit', { refs: memphis.refs, fields: { venue: 'Minglewood Hall', announced: true } });
const pa2 = await A('GET', '/api/projects/' + tpA.id), pb2 = await A('GET', '/api/projects/' + tpB.id);
ok(pa2.data.tour.find(t => t.key === 'a1').venue === 'Minglewood Hall' && pb2.data.tour.find(t => t.key === 'b1').venue === 'Minglewood Hall', 'tour: editing a show updates every project that lists it');
const soloLondon = tl.shows.find(s => s.artist === 'Solo Act' && s.city === 'London, UK');
await A('POST', '/api/tour/edit', { refs: soloLondon.refs, fields: { notes: 'support slot' } });
await A('POST', '/api/tour/delete', { refs: memphis.refs });
tl = await A('GET', '/api/tour');
ok(!tl.shows.some(s => s.artist === 'Tour Band' && s.date === '2027-05-01') && tl.shows.find(s => s.artist === 'Solo Act' && s.city === 'London, UK').notes === 'support slot', 'tour: deleting removes it from every project; stand-alone shows can be edited');
const badShow = await A('POST', '/api/tour', { artist: 'X', date: 'tomorrow', city: 'Y' });
ok(badShow.error, 'tour: bad dates are refused');
const soloProj = await A('POST', '/api/projects', { artist: 'Solo Act', title: 'Debut', release_date: '2027-09-01', data: {} });
const sp3 = await A('GET', '/api/projects/' + soloProj.id);
tl = await A('GET', '/api/tour');
ok(sp3.data.tour?.length === 2 && tl.shows.filter(s => s.artist === 'Solo Act').every(s => s.refs.every(r => r.p)), 'tour: creating a project for the artist moves their shows into it');

// 18. Project Docs / Sheets written by the app's own Google account in a shared drive
const dp9 = await A('POST', '/api/projects', { artist: 'Drive Band', title: 'Docs', data: {} });
const off = await A('POST', `/api/projects/${dp9.id}/gdoc`, { html: '<p>hi</p>' });
ok(off.error && /shared drive/i.test(off.error), 'drive: refused until the shared drive is set up');
env.DRIVE_FOLDER_ID = 'SHARED'; env.ALLOWED_DOMAIN = 'fatpossum.com';
ok((await A('GET', '/api/bootstrap')).sources.shared_drive === false, 'drive: the app keeps the old buttons until the shared drive check passes');
await worker.scheduled({}, env, ctx); while (waits.length) await waits.shift();
ok((await A('GET', '/api/sync/log')).some(l => /shared drive check: drive ok: "Project Planner", can add files: true · sheets api ok/.test(l.msg)), 'drive: the check is logged');
ok((await A('GET', '/api/bootstrap')).sources.shared_drive === true, 'drive: the app is told the shared drive is ready');
const d1 = await A('POST', `/api/projects/${dp9.id}/gdoc`, { html: '<p>v1</p>', name: 'Drive Band — Docs (Project Doc)' });
ok(d1.created && drive.files.get(d1.doc_id)?.parents?.[0] === 'SHARED' && (await A('GET', '/api/projects/' + dp9.id)).doc_id === d1.doc_id, 'drive: a new Doc is made in the shared drive and saved on the project');
ok(drive.perms.some(p => p.type === 'domain' && p.domain === 'fatpossum.com' && p.role === 'reader'), 'drive: the new Doc can be opened by anyone at the company');
const d2 = await A('POST', `/api/projects/${dp9.id}/gdoc`, { html: '<p>v2</p>' });
ok(!d2.created && d2.doc_id === d1.doc_id && drive.files.get(d1.doc_id).body.includes('<p>v2</p>'), 'drive: updating rewrites the same Doc (same link)');
await A('PUT', '/api/projects/' + dp9.id, { doc_id: 'someone-elses-doc', doc_url: 'https://docs.google.com/document/d/someone-elses-doc/edit' });
const d3 = await A('POST', `/api/projects/${dp9.id}/gdoc`, { html: '<p>v3</p>' });
ok(d3.code === 'not_shared' && (await A('GET', '/api/projects/' + dp9.id)).doc_id === 'someone-elses-doc', 'drive: a Doc outside the shared drive is not replaced; the link is kept');
const d4 = await A('POST', `/api/projects/${dp9.id}/gdoc?new=1`, { html: '<p>v4</p>' });
ok(d4.created && d4.doc_id !== 'someone-elses-doc', 'drive: a new Doc only when asked for explicitly');
const spec = { properties: { title: 'Drive Band — Docs (Budget)' }, sheets: [{ properties: { title: 'Budget', gridProperties: { frozenRowCount: 4 } },
  data: [{ startRow: 0, startColumn: 0, rowData: [{ values: [{ userEnteredValue: { stringValue: 'x' } }] }], columnMetadata: [{ pixelSize: 280 }, { pixelSize: 70 }] }] }] };
const s1 = await A('POST', `/api/projects/${dp9.id}/gsheet`, { kind: 'budget', spec });
const made = drive.sheetCalls.at(-1)?.requests || [];
ok(s1.created && drive.files.get(s1.id)?.parents?.[0] === 'SHARED' && made.some(r => r.updateSheetProperties?.properties.title === 'Budget') && made.filter(r => r.updateDimensionProperties).length === 2,
  'drive: a new Budget Sheet is made in the shared drive with its tab, rows and column widths');
await A('PUT', '/api/projects/' + dp9.id, { data: { budget_sheet: { id: s1.id, tab: s1.tab, url: s1.url } } });
const s2 = await A('POST', `/api/projects/${dp9.id}/gsheet`, { kind: 'budget', spec });
ok(!s2.created && s2.id === s1.id, 'drive: updating rewrites the same Sheet');
const s3 = await A('POST', `/api/projects/${dp9.id}/gsheet`, { kind: 'nope', spec });
ok(s3.error, 'drive: unknown sheet kinds are refused');

// 16. Muse agent API (bearer token, followers + tour only)
env.MUSE_API_TOKEN = 'muse-secret-token';
const M = (method, path, body, token = 'muse-secret-token') => call(method, '/api/muse' + path, body, token);
const bad = await M('GET', '/projects', null, 'wrong');
ok(bad.error && /token/i.test(bad.error), 'muse: a wrong token is refused');
const noTok = await call('GET', '/api/muse/projects');
ok(noTok.error, 'muse: no token is refused');
const mp = await A('POST', '/api/projects', { artist: 'Muse Artist', title: 'Muse Test', release_date: '2027-06-01', data: {
  social: { instagram: 'https://instagram.com/m' }, dsp_links: { spotify: 'https://open.spotify.com/artist/x' },
  followers: { spotify: { count: 47862, asof: '2026-11-01', source: 'Chartmetric' }, tiktok: { count: 900, asof: '2026-11-01' } },
  tour: [{ key: 'k1', date: '2027-01-10', city: 'London, UK', venue: 'Lafayette', announced: true }], about: 'keep me' } });
await A('POST', '/api/projects', { artist: 'Old Artist', title: 'Old', release_date: '2024-01-01', data: {} });
const list = await M('GET', '/projects');
ok(Array.isArray(list) && list.some(x => x.id === mp.id) && !list.some(x => x.title === 'Old'), 'muse: lists current projects only');
const one = list.find(x => x.id === mp.id);
ok(one.social.instagram && one.dsp_links.spotify && one.followers.spotify.count === 47862 && one.tour.length === 1 && one.updated_at, 'muse: project rows carry links, counts and tour');
const dry = await M('POST', `/projects/${mp.id}/stats?dry_run=1`, { asof: '2026-11-05', followers: { spotify: 47910 } });
ok(dry.dry_run && dry.changes.followers.spotify.old === 47862 && dry.changes.followers.spotify.new === 47910, 'muse: dry run reports old → new');
ok((await A('GET', '/api/projects/' + mp.id)).data.followers.spotify.count === 47862, 'muse: dry run writes nothing');
const w1 = await M('POST', `/projects/${mp.id}/stats`, { asof: '2026-11-05', followers: { spotify: 47910, tiktok: null, spotify_listeners: 412000 },
  tour: [{ date: '2027-01-10', city: 'London', venue: 'Lafayette' }, { date: '2027-01-12', city: 'Paris', venue: 'La Maroquinerie', ticket_url: 'https://t.example/1', announced: true }] });
const after1 = await A('GET', '/api/projects/' + mp.id);
const sp = after1.data.followers.spotify;
ok(sp.count === 47910 && sp.asof === '2026-11-05' && sp.source === 'Muse' && sp.prev?.count === 47862 && sp.prev.asof === '2026-11-01', 'muse: count updated with source Muse and the previous reading kept');
ok(after1.data.followers.tiktok.count === 900, 'muse: null leaves a count untouched');
ok(after1.data.followers.spotify_listeners.count === 412000 && !after1.data.followers.spotify_listeners.prev, 'muse: a first reading has no previous');
ok(after1.data.tour.length === 2 && after1.data.tour.filter(t => t.date === '2027-01-10').length === 1 && after1.data.tour.find(t => t.date === '2027-01-12').source === 'muse',
  'muse: an existing show is not duplicated; a new show is added as source muse');
ok(after1.data.about === 'keep me' && after1.data.social.instagram === 'https://instagram.com/m' && after1.updated_by === 'muse', 'muse: other fields untouched, saved as muse');
ok(w1.changes.tour.added.length === 1 && w1.changes.tour.skipped.length === 1, 'muse: response summarises the changes');
await M('POST', `/projects/${mp.id}/stats`, { asof: '2026-11-05', followers: { spotify: 47910 } });
const sp2 = (await A('GET', '/api/projects/' + mp.id)).data.followers.spotify;
ok(sp2.count === 47910 && sp2.prev?.count === 47862 && sp2.prev.asof === '2026-11-01', 'muse: sending the same numbers again keeps prev intact');
const me1 = await M('POST', `/projects/${mp.id}/stats`, { asof: '2026-13-01', followers: {} });
const me2 = await M('POST', `/projects/${mp.id}/stats`, { asof: '2026-11-05', followers: { myspace: 5 } });
const me3 = await M('POST', `/projects/${mp.id}/stats`, { asof: '2026-11-05', followers: { spotify: 1.5 } });
const me4 = await M('POST', `/projects/${mp.id}/stats`, { asof: '2026-11-05', tour: [{ date: 'soon', city: 'X' }] });
ok(me1.error && me2.error && me3.error && me4.error, 'muse: bad dates, unknown platforms, non-integers and bad tour dates are refused');
const dismissedId = after1.data.tour.find(t => t.date === '2027-01-12').ext_id;
await A('PUT', '/api/projects/' + mp.id, { data: { ...after1.data, tour: after1.data.tour.filter(t => t.date !== '2027-01-12'), tour_dismissed: [dismissedId] } });
await M('POST', `/projects/${mp.id}/stats`, { asof: '2026-11-12', tour: [{ date: '2027-01-12', city: 'Paris', venue: 'La Maroquinerie' }] });
ok(!(await A('GET', '/api/projects/' + mp.id)).data.tour.some(t => t.date === '2027-01-12'), 'muse: a show removed by hand is not re-added');
ok((await M('DELETE', `/projects/${mp.id}`)).error && (await M('GET', '/../settings')).error !== undefined, 'muse: no other routes');
const dashM = (await A('GET', '/api/dashboard/listeners')).artists.find(x => x.artist === 'Muse Artist');
ok(dashM && dashM.latest.value === 412000, 'muse: weekly listener readings feed the dashboard');
ok((await A('GET', '/api/sync/log')).some(l => /^muse: Muse Artist/.test(l.msg)), 'muse: writes are logged');

const log = await A('GET', '/api/sync/log');
ok(!log.some(l => l.level === 'error'), 'no sync errors logged' + (log.filter(l => l.level === 'error').map(l => ' | ' + l.msg).join('')));
