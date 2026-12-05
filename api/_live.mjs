// Gemeinsamer Teil der Vercel-Funktionen: haelt Modell, Zuordnung und die letzten Live-Daten im Speicher.
// Fahrplandaten kommen von der veroeffentlichten Seite (GitHub Pages), damit hier nur Code liegt.
// Die Puenktlichkeits-Statistik liegt in Vercel Blob (eine JSON-Datei), weil Funktionen keinen festen Speicher haben.

import { Model } from '../server/model.mjs';
import { Realtime, RT_ATTRIBUTION } from '../server/realtime.mjs';
import { unitsSeen } from './_kvv.mjs';

const DATA_URL = (process.env.STRAB_DATA_URL || 'https://strabfahrt.de/').replace(/\/?$/, '/');
const DATA_TTL = 6 * 3600 * 1000; // Fahrplan alle 6 Stunden neu pruefen
const LIVE_TTL = 30 * 1000; // Live-Daten hoechstens alle 30 Sekunden (so oft aktualisiert gtfs.de) neu holen (jeder Abruf kostet CPU-Kontingent)
const STATS_PATH = 'stats/strabfahrt.json';
const STATS_SAVE_EVERY = 10 * 60 * 1000; // Blob-Schreibzugriffe sparsam halten (Hobby-Kontingent)

let data = null; // { model, realtime, loaded }
let dataPromise = null;
let livePromise = null;
let statsLoaded = null; // Promise
let lastSave = 0;

async function getJson(name) {
  const res = await fetch(DATA_URL + name, { headers: { 'User-Agent': 'STRABFAHRT-live' } });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.json();
}

// Oeffentliche Adresse der Statistik-Datei aus dem Token ableiten (vercel_blob_rw_<storeId>_<geheim>)
function statsUrl() {
  const token = process.env.BLOB_READ_WRITE_TOKEN || '';
  const id = token.split('_')[3];
  return id ? `https://${id.toLowerCase()}.public.blob.vercel-storage.com/${STATS_PATH}` : '';
}

export async function readStats() {
  const url = statsUrl();
  if (!url) return null;
  const res = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });
  if (res.status === 404) return { stats: {}, seen: [], savedAt: 0 };
  if (!res.ok) throw new Error(`Statistik: HTTP ${res.status}`);
  return res.json();
}

// Anonymer Zähler für App-Starts: je Tag { web, app }. Wird mit der Statistik gespeichert (keine eigenen Schreibzugriffe).
// Gelernte Doppeltraktionen: Fahrt -> Zahl der Fahrzeuge (nur > 1), mit der Statistik gespeichert
let learnedUnits = {};
const UNITS_LIVE_MS = 3 * 3600 * 1000;
/** Fahrzeugzahl für die Karte: u = live vom KVV (letzte 3 Std.), ul = gelernt aus früheren Tagen. */
// Fahrgäste melden die Fahrzeugzahl ("Doppeltraktion" oder "nur ein Fahrzeug"), weil weder KVV noch gtfs.de sie liefern.
// Heute: Fahrt -> { n, at, by: Set } (gilt 6 Std.). Gelernt für Folgetage: Fahrt -> [n, Zeitpunkt], mit der Statistik gespeichert.
const crowdUnitsToday = new Map();
let crowdUnits = {};
const unitBudget = new Map(); // Absender -> [Zeitpunkte]

export function reportUnits(trip, n, who) {
  const now = Date.now();
  for (const [w, ts] of unitBudget) if (now - ts[ts.length - 1] > 3600 * 1000) unitBudget.delete(w);
  const b = (unitBudget.get(who) || []).filter((t) => now - t < 3600 * 1000);
  if (b.length >= 20) return { ok: false, error: 'Zu viele Meldungen, bitte später wieder' };
  b.push(now); unitBudget.set(who, b);
  const e = crowdUnitsToday.get(trip);
  if (e && now - e.at < 6 * 3600 * 1000 && e.n === n) e.by.add(who);
  crowdUnitsToday.set(trip, { n, at: now, by: e && e.n === n ? e.by : new Set([who]) });
  if (n > 1) crowdUnits[trip] = [n, now]; else delete crowdUnits[trip];
  if (crowdUnitsToday.size > 5000) crowdUnitsToday.delete(crowdUnitsToday.keys().next().value);
  return { ok: true, n };
}

export function unitsForMap() {
  const now = Date.now();
  const u = {};
  for (const [trip, v] of unitsSeen) {
    if (now - v.at > UNITS_LIVE_MS) continue;
    // Der KVV meldet sonst immer 1, das sagt über Kopplung nichts: nur echte Mehrfachmeldungen zählen
    if (v.n > 1) { u[trip] = v.n; learnedUnits[trip] = v.n; }
  }
  // Fahrgast-Meldung von heute geht vor
  const todaySingle = new Set();
  for (const [trip, v] of crowdUnitsToday) {
    if (now - v.at > 6 * 3600 * 1000) { crowdUnitsToday.delete(trip); continue; }
    if (v.n > 1) u[trip] = v.n; else { delete u[trip]; todaySingle.add(trip); }
  }
  const ul = {};
  for (const [trip, n] of Object.entries(learnedUnits)) if (!(trip in u) && !todaySingle.has(trip)) ul[trip] = n;
  for (const [trip, v] of Object.entries(crowdUnits)) if (!(trip in u) && !todaySingle.has(trip) && now - v[1] < 60 * 86400 * 1000) ul[trip] = v[0];
  return { u, ul };
}

const pendingHits = {};
let savedHits = {};
const berlinDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date()).replace(/-/g, '');
export function addHit(kind) {
  const d = berlinDay();
  pendingHits[d] = pendingHits[d] || { web: 0, app: 0 };
  pendingHits[d][kind === 'app' ? 'app' : 'web'] += 1;
}
// Gespeicherte Stände zusammenführen: je Tag der höhere Wert. So geht nichts verloren,
// wenn die Datei einmal nicht oder veraltet gelesen wird.
function maxHits(...bases) {
  const out = {};
  for (const base of bases) {
    for (const [d, v] of Object.entries(base || {})) {
      const o = out[d] || { web: 0, app: 0 };
      out[d] = { web: Math.max(o.web, v.web || 0), app: Math.max(o.app, v.app || 0) };
    }
  }
  return out;
}
// Gespeicherter Stand plus eigene, noch nicht gespeicherte Zählungen (letzte 60 Tage)
function mergedHits(base) {
  const out = maxHits(base);
  for (const [d, v] of Object.entries(pendingHits)) { out[d] = out[d] || { web: 0, app: 0 }; out[d].web += v.web; out[d].app += v.app; }
  return Object.fromEntries(Object.keys(out).sort().slice(-60).map((d) => [d, out[d]]));
}
export async function hitsByDay() {
  let err = null;
  const remote = await readStats().catch((e) => { err = e.message; return null; });
  if (remote && remote.hits) savedHits = maxHits(remote.hits, savedHits);
  const all = mergedHits(savedHits);
  const days = Object.keys(all).sort().reverse().map((date) => ({ date, ...all[date] }));
  // Zustand der Speicherdatei (ohne Inhalt), damit ein leerer Zähler erklärbar ist
  const info = { read: err ? `Fehler: ${err}` : remote ? 'ok' : 'kein Speicher', savedAt: remote ? remote.savedAt || 0 : 0, hasHits: Boolean(remote && remote.hits) };
  return { days, info };
}

// Nur Abschnitte mit mindestens 2 Messungen speichern, höchstens 60 000
function runsToSave(rl) {
  const e = Object.entries(rl || {}).filter(([, v]) => v[1] >= 2).sort((a, b) => b[1][1] - a[1][1]).slice(0, 60000);
  return Object.fromEntries(e);
}

async function saveStats(rt) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return;
  if (Date.now() - lastSave < STATS_SAVE_EVERY) return;
  // Andere Instanz hat gerade gespeichert? Dann deren Stand uebernehmen und warten.
  const remote = await readStats().catch((e) => { console.warn('Statistik lesen:', e.message); return undefined; });
  // Lesen fehlgeschlagen: nicht speichern, sonst würde der gespeicherte Stand (Zähler, Statistik) überschrieben
  if (remote === undefined) return;
  if (remote && remote.hits) savedHits = maxHits(remote.hits, savedHits);
  if (remote && Date.now() - (remote.savedAt || 0) < STATS_SAVE_EVERY) {
    mergeRemote(rt, remote);
    lastSave = remote.savedAt;
    return;
  }
  if (remote) mergeRemote(rt, remote);
  rt.lastFlush = 0;
  rt.flushStats();
  const { put } = await import('@vercel/blob');
  const hits = mergedHits(maxHits(remote ? remote.hits : null, savedHits));
  const body = JSON.stringify({ savedAt: Date.now(), stats: rt.stats, seen: [...rt.seen], hits, st: rt.stationStats, un: learnedUnits, cu: crowdUnits, rl2: runsToSave(rt.runLearn) });
  await put(STATS_PATH, body, { access: 'public', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 60 });
  lastSave = Date.now();
  savedHits = hits;
  for (const k of Object.keys(pendingHits)) delete pendingHits[k];
}

// Gespeicherten Stand einmischen, ohne eigene neuere Werte zu verlieren
function mergeRemote(rt, remote) {
  for (const [k, v] of remote.seen || []) if (!rt.seen.has(k)) rt.seen.set(k, v);
  for (const [d, lines] of Object.entries(remote.stats || {})) {
    rt.stats[d] = { ...lines, ...(rt.stats[d] || {}) };
  }
  // Gelernte Fahrzeiten (rl2: Abschnitte richtig gezählt; das alte rl war um einen Halt verschoben und wird verworfen)
  for (const [k, e] of Object.entries(remote.rl2 || {})) if (!rt.runLearn[k] || rt.runLearn[k][1] < e[1]) rt.runLearn[k] = e;
  // Gelernte Doppeltraktionen: eigene neuere Werte behalten
  if (remote.un) learnedUnits = { ...remote.un, ...learnedUnits };
  // Fahrgast-Meldungen: je Fahrt die neuere
  for (const [k, v] of Object.entries(remote.cu || {})) if (!crowdUnits[k] || crowdUnits[k][1] < v[1]) crowdUnits[k] = v;
  // Haltestellen: je Tag und Haltestelle den Stand mit mehr gezählten Abfahrten nehmen (zwei Instanzen zählen dasselbe)
  for (const [d, sts] of Object.entries(remote.st || {})) {
    const own = (rt.stationStats[d] = rt.stationStats[d] || {});
    for (const [sid, e] of Object.entries(sts)) if (!own[sid] || own[sid][0] < e[0]) own[sid] = e;
  }
}

async function loadData() {
  const m = await getJson(`model.json?t=${Math.floor(Date.now() / 600000)}`); // höchstens 10 Min. alter CDN-Stand
  // Zuordnung passend zum Fahrplan laden: nach einem neuen Fahrplan kann das CDN noch eine alte rt-map.json liefern,
  // dann passen die Fahrt-IDs nicht und viele Fahrten bekommen keine Live-Daten.
  const built = m.meta && m.meta.built;
  let map = await getJson(`rt-map.json?v=${encodeURIComponent(built || Date.now())}`).catch(() => null);
  if (map && built && map.modelBuilt && map.modelBuilt !== built) {
    console.warn('rt-map passt nicht zum Fahrplan:', map.modelBuilt, built);
    map = await getJson(`rt-map.json?t=${Date.now()}`).catch(() => map);
  }
  const model = new Model(m);
  const realtime = new Realtime(model, null, { map: map || undefined, persist: false, collect: Boolean(process.env.BLOB_READ_WRITE_TOKEN) });
  realtime.enabled = true;
  return { model, realtime, loaded: Date.now() };
}

// Neuer Fahrplan veröffentlicht? Alle 10 Minuten an einer kleinen Datei prüfen statt erst nach 6 Stunden
let versionCheck = 0;
async function newerModel() {
  if (!data || Date.now() - versionCheck < 10 * 60 * 1000) return false;
  versionCheck = Date.now();
  try {
    const v = await getJson(`model-version.json?t=${Math.floor(Date.now() / 60000)}`);
    return Boolean(v && v.built && v.built !== data.model.meta.built);
  } catch { return false; }
}

async function ensureData() {
  if (data && Date.now() - data.loaded < DATA_TTL && !(await newerModel())) return data;
  if (!dataPromise) {
    dataPromise = loadData().then((d) => {
      // Statistik eines frueheren Modells mitnehmen
      if (data) { d.realtime.stats = data.realtime.stats; d.realtime.seen = data.realtime.seen; }
      data = d;
      return d;
    }).finally(() => { dataPromise = null; });
  }
  // Bei Neuladen alte Daten weiter nutzen, falls vorhanden
  return data && dataPromise ? data : dataPromise;
}

export async function getModel() {
  return (await ensureData()).model;
}

export async function getLive() {
  const d = await ensureData();
  const rt = d.realtime;
  if (rt.collect && !statsLoaded) statsLoaded = readStats().then((s) => { if (s) { mergeRemote(rt, s); if (s.hits) savedHits = { ...s.hits }; } }).catch((e) => console.warn(e.message));
  if (Date.now() - rt.updated > LIVE_TTL) {
    if (!livePromise) {
      livePromise = rt.fetchOnce()
        .then(async () => { if (rt.collect) { await statsLoaded; await saveStats(rt).catch((e) => console.warn('Statistik:', e.message)); } })
        .finally(() => { livePromise = null; });
    }
    await livePromise;
  }
  return rt;
}

/** Live-Daten mit Zeitgrenze: nach einer Pause dauert der erste Abruf mehrere Sekunden, so lange soll niemand warten. */
export function getLiveSoon(ms = 1200) {
  const p = getLive().catch(() => null);
  return Promise.race([p, new Promise((r) => setTimeout(() => r(data && data.realtime.updated ? data.realtime : null), ms))]);
}

export function send(res, status, body, maxAge = 30, swr = 60) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  // CDN-Cache: alle Nutzer teilen sich einen Abruf pro Minute
  res.setHeader('Cache-Control', `public, max-age=10, s-maxage=${maxAge}, stale-while-revalidate=${swr}`);
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

export { RT_ATTRIBUTION };
