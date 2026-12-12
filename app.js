// STRABFAHRT Client: Karte, Fahrzeuganimation nach Fahrplan, Suche und Abfahrtsanzeige.
// Alle Zeiten sind Berliner Wanduhrzeit, als "Pseudo-UTC"-Sekunden gefuehrt (siehe wallNow).

const L = window.L;
// Statische Variante (Artifact/GitHub Pages): Fahrplanlogik laeuft im Browser, keine Kartenkacheln
const STATIC = window.STRAB_STATIC === true;
// Kacheln: immer in der Server-Variante, in der statischen nur mit --tiles (Webspace, nicht Artifact)
const TILES = !STATIC || window.STRAB_TILES === true;

// ---------- Hilfen ----------

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

const berlinFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Berlin', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function wallNow() {
  return wallOf(Date.now() / 1000);
}

// Berliner Wanduhrzeit eines Zeitpunkts (Unix-Sekunden) als Pseudo-UTC-Sekunden
function wallOf(epochSec) {
  const p = Object.fromEntries(berlinFmt.formatToParts(new Date(epochSec * 1000)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) / 1000;
}

const ymdOf = (sec) => new Date(sec * 1000).toISOString().slice(0, 10).replaceAll('-', '');
const dayStart = (ymd) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) / 1000;
const pad = (n) => String(n).padStart(2, '0');

// Haltestellenname für die Kartenbeschriftung: Stadtname Karlsruhe weglassen
function mapName(n) {
  const m = /^(?:Karlsruhe|KA)\s+(.{3,})$/.exec(n);
  return m ? m[1] : n;
}

function hhmm(sec) {
  const s = ((Math.floor(sec) % 86400) + 86400) % 86400;
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}`;
}
function hhmmss(sec) {
  const s = ((Math.floor(sec) % 86400) + 86400) % 86400;
  return `${hhmm(s)}:${pad(s % 60)}`;
}

async function api(path, params = {}) {
  if (STATIC) return (await import('./local-api.js')).handle(path, params);
  const url = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

const groupOf = (type) => (type === 0 || type === 1 ? 'tram' : type === 2 ? 'rail' : type === 100 ? 'fern' : type === 3 || type === 11 ? 'bus' : 'other');
const DEFAULT_COLOR = { tram: 'd1202e', rail: '2a2a2a', fern: 'b71c1c', bus: '7a3e98', other: '555555' };

function readable(hex) {
  const n = parseInt(hex, 16);
  const lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.6 ? '#000' : '#fff';
}

const styleCache = new Map();
// Züge ohne eigene Linienfarbe: Regionalzüge blau, fremde S-Bahnen petrol
const railKind = (name) => (/^(RE|RB|IRE|MEX|RS|FEX)\d*/i.test(name || '') ? 'regio' : /^S\d/i.test(name || '') ? 'sbahn' : '');
const RAIL_COLOR = { regio: '1565c0', sbahn: '00796b' };

function routeStyle(route) {
  const key = `${route[1]}|${route[2]}|${route[3]}|${route[1] === 2 ? railKind(route[0]) : ''}`;
  const hit = styleCache.get(key);
  if (hit) return hit;
  const st = computeStyle(route);
  styleCache.set(key, st);
  return st;
}

function computeStyle(route) {
  const group = groupOf(route[1]);
  const own = /^[0-9a-f]{6}$/i.test(route[2]);
  const bg = own ? route[2] : (group === 'rail' && RAIL_COLOR[railKind(route[0])]) || DEFAULT_COLOR[group];
  const fg = /^[0-9a-f]{6}$/i.test(route[3]) ? `#${route[3]}` : readable(bg);
  return { bg: `#${bg}`, fg, group };
}

function cleanHeadsign(line, hs) {
  return hs.startsWith(line + ' ') ? hs.slice(line.length + 1) : hs;
}

function pill(line, style, onClick) {
  const p = el('span', { class: onClick ? 'pill pillbtn' : 'pill' }, line);
  p.style.background = style.bg;
  p.style.color = style.fg;
  if (onClick) {
    p.setAttribute('role', 'button');
    p.setAttribute('tabindex', '0');
    p.setAttribute('aria-label', `Linie ${line} ansehen`);
    p.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    p.addEventListener('keydown', (e) => { if (e.key === 'Enter') onClick(); });
  }
  return p;
}

const accessible = (flags) => ((flags || 0) & 3) === 1;
// Der KVV-Feed nennt bei Fahrraedern nur "unbekannt" (0) oder "nicht erlaubt" (2), nie "erlaubt": Filter blendet nur Verbote aus
const flagsOk = (flags) => !state.onlyAccessible || accessible(flags);
const isDetour = (headsign) => /umleitung|\bsev\b|ersatzverkehr|schienenersatz/i.test(headsign || '');
const fmtDate = (ymd) => `${ymd.slice(6, 8)}.${ymd.slice(4, 6)}.${ymd.slice(0, 4)}`;

// ---------- Lokaler Speicher (nur dieser Browser) ----------

function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
}
function save(key, value) {
  return save_(key, value);
}
function save_(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Speicher gesperrt: Funktion laeuft ohne Merken weiter */ }
}

// ---------- Zustand ----------

const state = {
  sim: wallNow(),
  speed: 1,
  playing: true,
  types: new Set(['tram', 'rail', 'fern', 'bus', 'other']),
  meta: null,
  stops: [],
  stations: [], // { index, lat, lon, name }
  labelBoxes: [], // anklickbare Namensboxen der Haltestellen { x, y, w, h, index }
  patterns: new Map(),
  profiles: new Map(),
  trips: [],
  window: null, // { from, to, bbox, types }
  loading: false,
  selected: null, // Fahrt
  station: null, // Stationsindex
  vehicles: [],
  list: null, // 'favs' | 'nearby' | 'lines'
  hiddenLines: new Set(load('strab.hiddenLines', [])),
  favorites: load('strab.favorites', []), // stop_id-Strings der Stationen
  here: null, // { lat, lon } Standort
  holds: new Map(), // Fahrt-ID -> [Index letzter gemeldeter Halt, Sekunden ohne neue Meldung] (Bahn steht vermutlich)
  kvvShared: new Map(), // Fahrt-ID -> Verspätung laut KVV (vom Server gesammelt, genauer als gtfs.de)
  standing: new Map(), // Fahrt-ID -> [tau0, seit] (Zeiten wie state.sim): Fahrzeug steht, Position eingefroren
  skips: new Map(), // Fahrt-ID -> Set(Haltestellen-Index): heute ausgelassen (Umleitung, vorzeitiges Wenden)
  reports: new Map(), // Fahrt-ID -> [Anzahl, seit]: Fahrgäste melden, die Bahn steht
  kvvLive: new Map(), // Fahrt-ID -> { delay, at, stop }: direkt beim KVV nachgefragt (verfolgtes Fahrzeug)
  crowd: new Map(), // Fahrt-ID -> [Verspätung, Zeitpunkt (wie state.sim), Anzahl]: aus dem Standort von Mitfahrenden
  units: new Map(), // Fahrt-ID -> { n, live } gekoppelte Fahrzeuge (Doppeltraktion), nur n > 1
  course: new Map(), // Fahrt-ID -> [Planzeit, Verspätung, ...] (Zeiten wie state.sim), wenn sich die Verspätung unterwegs ändert
  delays: new Map(), // Fahrt-ID -> Verspaetung in Sekunden (+ zu spaet, - zu frueh), aus Echtzeitquelle
  canceled: new Set(), // ausgefallene Fahrten (Echtzeit)
  reasons: new Map(), // Fahrt-ID -> Grund (Echtzeit)
  rt: { active: false, updated: 0, feedTime: 0, error: null },
  demo: false, // erfundene Werte, nur zum Ansehen der Darstellung
  onlyAccessible: false,
  trails: false,
  myReverse: null, // null = nach Tageszeit, sonst 'there' oder 'back'
  routeAcc: false, // barrierefrei reisen in der Verbindungssuche
  saver: false,
  groupDraft: null,
  children: new Map(), // Station -> Kinder-Halte
  follow: null, // Fahrt-ID, der die Karte folgt
  lineView: null, // { name, dirs, active }
  route: { from: null, to: null },
  journeys: [],
  journey: null, // gewaehlte Verbindung
  takt: { on: false, key: null, loading: false, data: new Map() }, // Abfahrten pro Stunde je Station
  reach: null, // { center, max, items: [[station, minuten]] }
  board: null, // Stationsindex der Vollbild-Tafel
};

// ---------- Karte ----------

const map = L.map('map', { zoomControl: false, preferCanvas: true, attributionControl: TILES, minZoom: STATIC ? 9 : undefined, maxZoom: STATIC ? 18 : undefined });
L.control.zoom({ position: 'bottomright' }).addTo(map);
// Eigener Hinweis neben den Pflichtangaben (OpenStreetMap, Daten), deutlich als App-Urheber getrennt
if (map.attributionControl) map.attributionControl.addAttribution('<span class="owner">App © 2026 Sebastian Of</span> · <a href="info.html">Info & Datenschutz</a>');

// Live-Standort: Knopf über dem Zoom. 1. Tipp: Standort zeigen und mitfahren, Karte verschieben: Mitfahren aus,
// erneuter Tipp: wieder mitfahren, Tipp während des Mitfahrens: Standort aus.
const loc = { watch: null, follow: false, marker: null, circle: null, last: null, first: true };
loc.btn = $('btn-locate');
loc.btn.addEventListener('click', () => toggleLocate());

function locState(mode) {
  loc.btn.setAttribute('aria-pressed', String(mode === 'follow'));
  loc.btn.classList.toggle('on', mode !== 'off');
  loc.btn.classList.toggle('follow', mode === 'follow');
  loc.btn.classList.toggle('wait', mode === 'wait');
}

function toast(msg) {
  let t = document.getElementById('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 4000);
}

function stopLocate() {
  if (loc.watch !== null) navigator.geolocation.clearWatch(loc.watch);
  loc.watch = null;
  loc.follow = false;
  if (loc.marker) { map.removeLayer(loc.marker); map.removeLayer(loc.circle); loc.marker = null; loc.circle = null; }
  locState('off');
}

function toggleLocate() {
  if (loc.watch !== null && loc.follow) return stopLocate();
  if (loc.watch !== null) { loc.follow = true; locState('follow'); if (loc.last) map.panTo(loc.last); return; }
  if (!navigator.geolocation) { toast('Standort wird hier nicht unterstützt.'); return; }
  loc.first = true;
  loc.follow = true;
  locState('wait');
  loc.watch = navigator.geolocation.watchPosition((pos) => {
    const ll = [pos.coords.latitude, pos.coords.longitude];
    loc.last = ll;
    const acc = Math.min(pos.coords.accuracy || 0, 2000);
    if (!loc.marker) {
      loc.circle = L.circle(ll, { radius: acc, color: '#1a73e8', weight: 1, fillColor: '#1a73e8', fillOpacity: 0.12, interactive: false }).addTo(map);
      loc.marker = L.circleMarker(ll, { radius: 7, color: '#fff', weight: 2, fillColor: '#1a73e8', fillOpacity: 1, interactive: false }).addTo(map);
    } else {
      loc.marker.setLatLng(ll);
      loc.circle.setLatLng(ll).setRadius(acc);
    }
    if (loc.first) { loc.first = false; map.setView(ll, Math.max(map.getZoom(), 16)); }
    else if (loc.follow) map.panTo(ll, { animate: true });
    locState(loc.follow ? 'follow' : 'on');
  }, (err) => {
    stopLocate();
    toast(err.code === 1 ? 'Standort nicht erlaubt. Bitte in den Einstellungen freigeben.' : 'Standort gerade nicht verfügbar.');
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
}
map.on('dragstart', () => { if (loc.follow) { loc.follow = false; locState('on'); } });
// Hintergrundkarten: basemap.de (grau oder farbig) oder Standard-OpenStreetMap
const OSM_ATTR = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>-Mitwirkende';
const BKG_ATTR = '© <a href="https://basemap.de">basemap.de</a> / BKG, Daten: © GeoBasis-DE';
const bkg = (style) => () => L.tileLayer(`https://sgx.geodatenzentrum.de/wmts_basemapde/tile/1.0.0/de_basemapde_web_raster_${style}/default/GLOBAL_WEBMERCATOR/{z}/{y}/{x}.png`, {
  maxZoom: 19, maxNativeZoom: 18, className: 'base-tiles', attribution: BKG_ATTR,
});
const BASEMAPS = {
  light: bkg('grau'), // amtliche Grundkarte des BKG, schlicht in Grau, frei ohne Schlüssel
  color: bkg('farbe'),
  osm: () => L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, subdomains: 'abc', className: 'base-tiles', attribution: OSM_ATTR }),
};
let baseLayer = null;
function setBasemap(name) {
  if (!TILES) return;
  if (!BASEMAPS[name]) name = 'light';
  if (baseLayer) map.removeLayer(baseLayer);
  baseLayer = BASEMAPS[name]().addTo(map);
  baseLayer.bringToBack();
}
setBasemap(load('strab.basemap', 'osm'));

const overlays = {
  infra: L.tileLayer('https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png', { maxZoom: 19, subdomains: 'abc', attribution: '© <a href="https://www.openrailwaymap.org/">OpenRailwayMap</a>' }),
  signals: L.tileLayer('https://{s}.tiles.openrailwaymap.org/signals/{z}/{x}/{y}.png', { maxZoom: 19, subdomains: 'abc' }),
  maxspeed: L.tileLayer('https://{s}.tiles.openrailwaymap.org/maxspeed/{z}/{x}/{y}.png', { maxZoom: 19, subdomains: 'abc' }),
};
for (const [key, layer] of Object.entries(overlays)) {
  $(`ovl-${key}`).addEventListener('change', (e) => {
    if (e.target.checked) layer.addTo(map); else map.removeLayer(layer);
    writeHash();
  });
}

// Canvas-Ebene fuer Fahrzeuge und Haltestellen
const canvas = el('canvas');
canvas.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:500';
$('map').appendChild(canvas);
const ctx = canvas.getContext('2d');

function resizeCanvas() {
  const size = map.getSize();
  const dpr = Math.min(window.devicePixelRatio || 1, state.saver ? 1.5 : 3);
  canvas.width = size.x * dpr;
  canvas.height = size.y * dpr;
  canvas.style.width = `${size.x}px`;
  canvas.style.height = `${size.y}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
map.on('resize', resizeCanvas);
let needsDraw = true;
let lastDraw = 0;
map.on('move zoom resize', () => { needsDraw = true; });

// ---------- Hash (Ansicht teilen) ----------

function readHash() {
  try { return parseHash(); } catch { return null; }
}
function parseHash() {
  // Ansicht steht im Hash; Haltestelle und Tafel zusätzlich als ?st= / ?tafel=, weil iPhones beim
  // „Zum Home-Bildschirm“ den Hash nicht zuverlässig mitspeichern
  const p = new URLSearchParams(location.hash.length > 1 ? location.hash.slice(1) : location.search.slice(1));
  const z = Number(p.get('z'));
  const lat = Number(p.get('lat'));
  const lon = Number(p.get('lon'));
  const view = p.has('z') && Number.isFinite(z) && Number.isFinite(lat) && Number.isFinite(lon);
  const out = { z: view ? z : null, lat, lon, st: p.get('st'), tafel: p.get('tafel'), rt: p.get('rt'), ol: (p.get('ol') || '').split(',').filter(Boolean) };
  return view || out.st || out.tafel || out.rt ? out : null;
}
let hashTimer = null;
function scheduleHash() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(writeHash, 400);
}
function writeHash() {
  if (state.board && state.board.length) {
    const tq = new URLSearchParams({ tafel: state.board.map((i) => state.stops[i][0]).join('~') });
    try { history.replaceState(null, '', `${location.pathname}?${tq}#${tq}`); } catch { /* eingebetteter Rahmen */ }
    return;
  }
  const c = map.getCenter();
  const ol = Object.keys(overlays).filter((k) => map.hasLayer(overlays[k]));
  const p = new URLSearchParams({ z: map.getZoom(), lat: c.lat.toFixed(5), lon: c.lng.toFixed(5) });
  if (ol.length) p.set('ol', ol.join(','));
  if (state.station !== null && state.stops[state.station]) p.set('st', state.stops[state.station][0]);
  if (state.list === 'route' && state.route.from && state.route.to) p.set('rt', `${specToLink(state.route.from)}~${specToLink(state.route.to)}`);
  // Offene Haltestelle auch als ?st=, damit sie sich auf dem iPhone als Lesezeichen/Home-Bildschirm speichern lässt
  const q = p.get('st') ? `?${new URLSearchParams({ st: p.get('st') })}` : '';
  // Name für „Zum Home-Bildschirm“: bei offener Haltestelle deren Name statt STRABFAHRT
  const stName = state.station !== null && state.stops[state.station] ? mapName(state.stops[state.station][1]) : null;
  const am = document.querySelector('meta[name="apple-mobile-web-app-title"]');
  if (am) am.setAttribute('content', stName || 'STRABFAHRT');
  document.title = stName ? `${stName} · STRABFAHRT` : 'STRABFAHRT – Live-Karte für Bahnen und Busse im KVV';
  try { history.replaceState(null, '', `${location.pathname}${q}#${p}`); } catch { /* im eingebetteten Rahmen nicht erlaubt */ }
}

// ---------- Daten laden ----------

function paddedBounds() {
  return map.getBounds().pad(0.4);
}

function contains(outer, inner) {
  return outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3];
}

function viewBox() {
  const b = map.getBounds();
  return [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()];
}

async function loadWindow(force = false) {
  if (state.loading) return;
  const view = viewBox();
  const w = state.window;
  const typesKey = [...state.types].sort().join(',');
  const needs = force || !w || state.sim < w.from + 30 || state.sim > w.to - Math.max(120, state.speed * 20)
    || !contains(w.bbox, view) || w.types !== typesKey;
  if (!needs) return;
  if (!state.types.size) { state.trips = []; state.window = { from: state.sim, to: state.sim + 3600, bbox: view, types: typesKey }; return; }

  state.loading = true;
  try {
    const pb = paddedBounds();
    const bbox = [pb.getSouth(), pb.getWest(), pb.getNorth(), pb.getEast()];
    const ymd = ymdOf(state.sim);
    const base = dayStart(ymd);
    const t0 = Math.floor(state.sim - base - 600);
    const length = Math.min(6 * 3600, Math.max(2400, state.speed * 150));
    const t1 = t0 + length;
    const data = await api('/api/vehicles', { date: ymd, t0, t1, bbox: bbox.map((x) => x.toFixed(5)).join(','), types: typesKey });
    for (const [k, v] of Object.entries(data.patterns)) state.patterns.set(Number(k), v);
    for (const [k, v] of Object.entries(data.profiles)) state.profiles.set(Number(k), v);
    state.trips = data.trips.map(([pid, id, start, prof, flags, num]) => {
      const profile = state.profiles.get(prof);
      const t = base + start;
      return { pid, id, flags: flags || 0, num: num || '', t0: t, end: t + profile[profile.length - 2], prof: profile, k: 0 };
    });
    state.window = { from: base + t0, to: base + t1, bbox, types: typesKey };
    if (state.list === 'lines') renderLines();
    if (state.selected) {
      const again = state.trips.find((t) => t.id === state.selected.id);
      if (again) { state.selected = again; renderVehiclePanel(); }
    }
  } catch (e) {
    console.error(e);
    $('count').textContent = 'Fehler beim Laden';
  } finally {
    state.loading = false;
  }
}

// ---------- Streckenverlauf ----------

const shapeData = new Map(); // "i,j" -> flache Liste lat,lon,lat,lon...
const geomCache = new Map();

function segGeom(si, sj) {
  const key = `${si},${sj}`;
  let g = geomCache.get(key);
  if (g) return g;
  const flat = shapeData.get(key);
  let pts;
  if (flat) {
    pts = [];
    for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
  } else {
    const a = state.stops[si];
    const b = state.stops[sj];
    pts = [[a[2], a[3]], [b[2], b[3]]];
  }
  const kx = Math.cos((pts[0][0] * Math.PI) / 180) * 111320;
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot((pts[i][1] - pts[i - 1][1]) * kx, (pts[i][0] - pts[i - 1][0]) * 110540));
  }
  g = { pts, cum, total: cum[cum.length - 1] };
  geomCache.set(key, g);
  return g;
}

// Gebiet der Daten (Rechteck um Karlsruhe). Außerhalb gibt es keine Gleisdaten, dort wäre nur Luftlinie möglich.
let areaSet = null;
function inArea(lat, lon) {
  const m = state.meta;
  const b = m && m.bbox;
  if (!b) return true;
  if (!(lat >= b[0] && lat <= b[2] && lon >= b[1] && lon <= b[3])) return false;
  if (!m.area || !m.areaCell) return true;
  if (!areaSet) areaSet = new Set(m.area);
  return areaSet.has(`${Math.floor(lat / m.areaCell)},${Math.floor(lon / m.areaCell)}`);
}
// Umriss des Gebiets: Kanten der Kacheln, an die keine Nachbarkachel grenzt
function areaOutline(m) {
  const set = new Set(m.area);
  const c = m.areaCell;
  const lines = [];
  for (const key of m.area) {
    const [y, x] = key.split(',').map(Number);
    const s = y * c; const n = (y + 1) * c; const w = x * c; const e = (x + 1) * c;
    if (!set.has(`${y - 1},${x}`)) lines.push([[s, w], [s, e]]);
    if (!set.has(`${y + 1},${x}`)) lines.push([[n, w], [n, e]]);
    if (!set.has(`${y},${x - 1}`)) lines.push([[s, w], [n, w]]);
    if (!set.has(`${y},${x + 1}`)) lines.push([[s, e], [n, e]]);
  }
  return lines;
}
// Abschnitt ohne echten Streckenverlauf, der aus dem Gebiet hinausführt (z. B. ICE nach Mannheim): nicht zeichnen
function offAreaSeg(si, sj) {
  if (shapeData.has(`${si},${sj}`)) return false;
  const a = state.stops[si];
  const b = state.stops[sj];
  return !inArea(a[2], a[3]) || !inArea(b[2], b[3]);
}

function along(g, f) {
  const last = g.pts[g.pts.length - 1];
  if (f <= 0 || g.total === 0) return g.pts[0];
  if (f >= 1) return last;
  const d = f * g.total;
  let i = 1;
  while (i < g.cum.length - 1 && g.cum[i] < d) i++;
  const span = g.cum[i] - g.cum[i - 1] || 1;
  const t = (d - g.cum[i - 1]) / span;
  const a = g.pts[i - 1];
  const b = g.pts[i];
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

// ---------- Verspaetung ----------

function demoDelay(id) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 600) - 150; // -150 bis +449 Sekunden
}

// KVV-Echtzeit (TRIAS) je Station: genauer, hat Vorrang, solange sie frisch ist (90 s)
state.kvv = new Map(); // trip -> { delay, canceled, at }
// Gleis/Steig laut KVV je Fahrt und Station ("Fahrt|Station" -> "3"). Der Fahrplan kennt bei Zügen am Hauptbahnhof oft kein Gleis.
state.bays = new Map();
const bayKey = (trip, stopIdx) => `${trip}|${state.stops[stopIdx] && state.stops[stopIdx][4] >= 0 ? state.stops[stopIdx][4] : stopIdx}`;
// Steig- bzw. Gleisangabe für eine Abfahrt: KVV-Angabe vor Fahrplan, Gleiswechsel hervorgehoben
function platformLabel(trip, stopIdx, planned, type, withDot = false) {
  const kvv = state.bays.get(bayKey(trip, stopIdx));
  const p = kvv || planned;
  if (!p) return '';
  const word = type === 2 || /^\d+$/.test(p) && type !== 3 && type !== 0 ? 'Gleis' : 'Steig';
  const changed = kvv && planned && kvv !== planned;
  return el('span', { class: changed ? 'bay changed' : 'bay', ...(changed ? { title: `Geändert, laut Fahrplan ${word} ${planned}` } : {}) }, `${word} ${p}${withDot ? ' · ' : ''}`);
}
function kvvOf(tripId) {
  const k = state.kvv.get(tripId);
  return k && Date.now() - k.at < 90000 ? k : null;
}

// Zahl der gekoppelten Fahrzeuge: frische KVV-Abfrage, sonst Live-Sammlung des Servers, sonst gelernt (live: false)
function unitsOf(tripId) {
  const k = kvvOf(tripId);
  if (k && k.units >= 1) return { n: k.units, live: true };
  return state.units.get(tripId) || { n: 1, live: false };
}

// Gekoppelte Einheiten laut KVV (Doppel- oder Dreifachtraktion)
function unitsBadge(tripId) {
  const k = kvvOf(tripId);
  if (!k || !(k.units > 1)) return '';
  return el('span', { class: 'units', title: `${k.units} gekoppelte Fahrzeuge` }, ` ${k.units}×`);
}

// Position von Mitfahrenden (höchstens 2 Min. alt), sonst undefined
function crowdOf(tripId) {
  const c = state.crowd.get(tripId);
  return c && Math.abs(wallNow() - c[1]) < 120 ? c : undefined;
}

function delayOf(trip) {
  if (state.demo) return demoDelay(trip.id);
  // Mitfahrende teilen ihren Standort: genauer geht es nicht
  const cw = crowdOf(trip.id);
  if (cw) return cw[0];
  // Steht das Fahrzeug (Vorhersage rutscht mit der Zeit nach hinten), bleibt es auf der Karte, wo es steht
  const sd = state.standing.get(trip.id);
  if (sd) return Math.round(state.sim - sd[0]);
  const kl = state.kvvLive.get(trip.id);
  if (kl && kl.delay !== null && Date.now() - kl.at < 150000) return kl.delay;
  const k = kvvOf(trip.id);
  if (k && k.delay !== undefined) return k.delay;
  if (state.kvvShared.has(trip.id)) return state.kvvShared.get(trip.id);
  const c = state.course.get(trip.id);
  return c ? courseDelay(c, state.sim) : state.delays.get(trip.id);
}

// Verspätung laut Prognose je Halt an der Stelle, an der das Fahrzeug jetzt ist.
// Gesucht ist die Planzeit p mit p + D(p) = jetzt; D wird zwischen den Prognosepunkten linear verbunden.
function courseDelay(c, now) {
  const at = (p) => {
    if (p <= c[0]) return c[1];
    for (let i = 2; i < c.length; i += 2) {
      if (p <= c[i]) return c[i - 1] + ((c[i + 1] - c[i - 1]) * (p - c[i - 2])) / (c[i] - c[i - 2]);
    }
    return c[c.length - 1];
  };
  let d = at(now - c[1]);
  for (let n = 0; n < 8; n++) d = at(now - d);
  return Math.round(d);
}

function fmtDelay(d) {
  const a = Math.abs(d);
  if (a < 30) return '0';
  const sign = d > 0 ? '+' : '-';
  return a < 60 ? `${sign}${Math.round(a)} s` : `${sign}${Math.round(a / 60)} min`;
}

// Sekundengenau für Tafeln und Panels: +0:54, +2:05, −0:40
function fmtDelayExact(d) {
  const a = Math.round(Math.abs(d));
  const sign = d > 0 ? '+' : d < 0 ? '−' : '±';
  return `${sign}${Math.floor(a / 60)}:${String(a % 60).padStart(2, '0')}`;
}

function delayColors(d) {
  if (d >= 30) return { bg: '#d32f2f', fg: '#ffffff' }; // zu spaet: rot
  if (d <= -30) return { bg: '#8fd3ff', fg: '#06324d' }; // zu frueh: hellblau
  return { bg: '#2e7d32', fg: '#ffffff' }; // puenktlich: gruen
}

// Kurzer Hinweis, ob Zeiten live sind
const liveNote = () => (state.rt.active ? 'mit Live-Verspätungen, wo verfügbar' : 'nach Fahrplan (Soll), keine Echtzeit');

// Echtzeit fuer eine Fahrt-ID (Abfahrten, Verbindungen)
function rtOf(tripId) {
  if (state.demo) return { delay: demoDelay(tripId), canceled: false, reason: null };
  const k = kvvOf(tripId);
  const kl = state.kvvLive.get(tripId);
  const cw = crowdOf(tripId);
  const live = cw ? cw[0] : kl && kl.delay !== null && Date.now() - kl.at < 150000 ? kl.delay : undefined;
  return { delay: live !== undefined ? live : k && k.delay !== undefined ? k.delay : state.delays.get(tripId), canceled: (k && k.canceled) || state.canceled.has(tripId), reason: state.reasons.get(tripId) || null, kvv: Boolean(k) || live !== undefined };
}

// Hält die Fahrt heute an diesem Halt nicht (Umleitung, vorzeitiges Wenden)?
const stationOf = (i) => (state.stops[i] && state.stops[i][4] >= 0 ? state.stops[i][4] : i);
const skipsStop = (tripId, stopIdx) => { const x = state.skips.get(tripId); return Boolean(x && (x.has(stopIdx) || x.has(stationOf(stopIdx)))); };

// Ausgelassene Halte als kurzer Text: "fährt nur bis X", "beginnt erst in X", "hält nicht in X, Y"
function skipText(trip, pat) {
  const x = state.skips.get(trip.id);
  if (!x || !x.size) return '';
  const n = pat.s.length;
  const sk = pat.s.map((si) => skipsStop(trip.id, si));
  const served = sk.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0);
  if (!served.length) return '⚠ Fährt heute auf diesem Weg nicht';
  const name = (i) => mapName(state.stops[pat.s[i]][1]);
  const first = served[0]; const last = served[served.length - 1];
  const parts = [];
  if (last < n - 1) parts.push(`fährt heute nur bis ${name(last)}`);
  if (first > 0) parts.push(`beginnt heute erst in ${name(first)}`);
  const mid = [];
  for (let i = first + 1; i < last; i++) if (sk[i]) mid.push(name(i));
  if (mid.length) parts.push(`hält heute nicht in ${[...new Set(mid)].slice(0, 4).join(', ')}${mid.length > 4 ? ' …' : ''}`);
  if (!parts.length) return '';
  const t = parts.join(', ');
  return `⚠ ${t[0].toUpperCase()}${t.slice(1)}`;
}

// Zeit-Zelle: Plan-Zeit, dazu farbige Abweichung oder "fällt aus"
function depTime(d, override) {
  const r = override || rtOf(d.trip);
  if (!override && skipsStop(d.trip, d.stop)) return el('span', { class: 'canc', title: 'Die Fahrt hält heute hier nicht (Umleitung oder vorzeitiges Wenden)' }, hhmm(d.t), ' hält hier nicht');
  const span = el('span', { class: r.canceled ? 'canc' : '' }, hhmm(d.t));
  if (r.canceled) {
    span.title = 'Fahrt fällt aus';
    return span;
  }
  if (r.delay === undefined || r.delay === null) {
    span.title = 'Keine Live-Daten, Zeit nach Fahrplan';
    return span;
  }
  // Live-Daten vorhanden: Abweichung sekundengenau, ab einer Minute zusätzlich die erwartete Zeit
  const c = delayColors(r.delay);
  const b = el('span', { class: 'dly' }, Math.abs(r.delay) < 30 ? `● ${fmtDelayExact(r.delay)}` : fmtDelayExact(r.delay));
  b.style.background = c.bg;
  b.style.color = c.fg;
  b.title = (r.delay >= 30 ? 'Verspätung' : r.delay <= -30 ? 'Zu früh' : 'Pünktlich') + ` (Live): ${fmtDelayExact(r.delay)} min:s` + (r.reason ? `. ${r.reason}` : '');
  const parts = [span, ' ', b];
  if (Math.abs(r.delay) >= 60) {
    span.classList.add('planned');
    parts.splice(1, 0, ' ', el('b', { class: 'real' }, hhmm(d.t + r.delay)));
  }
  return el('span', { class: 'deptime' }, ...parts);
}

// Zeit für die Tafel: oben groß die erwartete Zeit, darunter klein Abweichung und Planzeit (passt in die schmale Spalte)
function boardTime(d) {
  const r = rtOf(d.trip);
  if (r.canceled || skipsStop(d.trip, d.stop)) return el('span', { class: 'btime' }, el('span', { class: 'big canc' }, hhmm(d.t)), el('span', { class: 'small' }, r.canceled ? 'fällt aus' : 'hält hier nicht'));
  if (r.delay === undefined || r.delay === null) return el('span', { class: 'btime' }, el('span', { class: 'big' }, hhmm(d.t)));
  const c = delayColors(r.delay);
  const b = el('span', { class: 'dly' }, Math.abs(r.delay) < 30 ? `● ${fmtDelayExact(r.delay)}` : fmtDelayExact(r.delay));
  b.style.background = c.bg;
  b.style.color = c.fg;
  const small = el('span', { class: 'small' }, b);
  if (Math.abs(r.delay) >= 60) small.append(' ', el('s', {}, hhmm(d.t)));
  return el('span', { class: 'btime' }, el('span', { class: 'big' }, hhmm(d.t + (Math.abs(r.delay) >= 60 ? r.delay : 0))), small);
}

// Restzeit-Text mit Echtzeit
function depWhen(d, base, now, prefix = 'in ') {
  const r = rtOf(d.trip);
  if (r.canceled) return 'fällt aus';
  if (skipsStop(d.trip, d.stop)) return 'hält hier nicht';
  const mins = Math.round((base + d.t + (r.delay || 0) - now) / 60);
  return mins <= 0 ? 'jetzt' : `${prefix}${mins} min`;
}

// ---------- Position nach Fahrplan ----------

function angleBetween(p, q) {
  const dy = q[0] - p[0];
  const dx = (q[1] - p[1]) * Math.cos((p[0] * Math.PI) / 180);
  if (dx === 0 && dy === 0) return undefined;
  return Math.atan2(-dy, dx); // Bildschirm: y nach unten, Norden oben
}

// Fahrprofil statt gleichmäßigem Tempo: anfahren, fahren, bremsen (Anteil a der Zeit je zum Beschleunigen und Bremsen)
function easeTravel(t, a = 0.2) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const v = 1 / (1 - a); // Reisegeschwindigkeit, damit nach der ganzen Zeit die ganze Strecke geschafft ist
  if (t < a) return (v * t * t) / (2 * a);
  if (t > 1 - a) return 1 - (v * (1 - t) * (1 - t)) / (2 * a);
  return v * (t - a / 2);
}

function locate(trip, now, noCursor = false) {
  if (now < trip.t0 || now > trip.end) return null;
  const pat = state.patterns.get(trip.pid);
  const prof = trip.prof;
  const n = pat.s.length;
  const rel = now - trip.t0;
  let k = trip.k;
  while (k < n - 1 && rel >= prof[2 * (k + 1)]) k++;
  while (k > 0 && rel < prof[2 * k]) k--;
  if (!noCursor) trip.k = k;
  const a = state.stops[pat.s[k]];
  if (k >= n - 1 || rel <= prof[2 * k + 1]) {
    const atEnd = k >= n - 1;
    const g = atEnd ? segGeom(pat.s[k - 1], pat.s[k]) : segGeom(pat.s[k], pat.s[k + 1]);
    const heading = atEnd ? angleBetween(along(g, 0.9), along(g, 1)) : angleBetween(along(g, 0), along(g, 0.1));
    return { lat: a[2], lon: a[3], k, f: 0, atStop: true, heading };
  }
  const t0 = prof[2 * k + 1];
  let t1 = prof[2 * (k + 1)];
  // Fahrplan ohne Haltezeit (Ankunft = Abfahrt): Fahrzeug kommt etwas früher an und steht kurz an der Haltestelle
  const nextDwell = k + 1 < n - 1 ? prof[2 * (k + 1) + 1] - prof[2 * (k + 1)] : 99;
  if (nextDwell < 15 && t1 - t0 > 60) t1 -= Math.min(15 - nextDwell, (t1 - t0) * 0.15);
  const g = segGeom(pat.s[k], pat.s[k + 1]);
  const raw = (rel - t0) / (t1 - t0);
  if (raw >= 1) {
    const b = state.stops[pat.s[k + 1]];
    return { lat: b[2], lon: b[3], k: k + 1, f: 0, atStop: true, heading: angleBetween(along(g, 0.9), along(g, 1)) };
  }
  const f = easeTravel(raw);
  const [lat, lon] = along(g, f);
  return { lat, lon, k, f, atStop: false, heading: angleBetween(along(g, Math.max(0, f - 0.03)), along(g, Math.min(1, f + 0.03))) };
}

// Wohin das verfolgte Fahrzeug kommt: Mitte des freien Kartenbereichs, nicht unter Fenster, Kopfzeile oder Leiste
const followCam = { id: null, t: null }; // geglätteter Zielpunkt der Kamera beim Folgen

function followTarget(size) {
  const m = map.getContainer().getBoundingClientRect();
  let x0 = 0; let x1 = size.x; let y0 = 0; let y1 = size.y;
  const box = (id) => { const e = $(id); if (!e || e.hidden) return null; const r = e.getBoundingClientRect(); return r.height > 0 && r.width > 0 ? r : null; };
  const top = box('top');
  if (top) y0 = Math.max(y0, top.bottom - m.top);
  const ride = box('ride'); // Begleitkarte „Meine Fahrt“ oben
  if (ride) y0 = Math.max(y0, ride.bottom - m.top);
  const bar = box('bar');
  if (bar) y1 = Math.min(y1, bar.top - m.top);
  const tools = box('tools');
  if (tools && tools.left - m.left > size.x / 2) x1 = Math.min(x1, tools.left - m.left - 6); // Werkzeugleiste rechts
  const r = box('panel') || box('settings');
  if (r) {
    if (r.width > size.x * 0.6) y1 = Math.min(y1, r.top - m.top); // Handy: Fenster unten über die ganze Breite
    else if (r.left - m.left > size.x / 2) x1 = Math.min(x1, r.left - m.left); // Fenster rechts
    else x0 = Math.max(x0, r.right - m.left); // Fenster links
  }
  if (x1 - x0 < 80) { x0 = 0; x1 = size.x; }
  if (y1 - y0 < 80) { y0 = 0; y1 = size.y; }
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
}

// ---------- Zeichnen ----------

function drawFrame() {
  const size = map.getSize();
  ctx.clearRect(0, 0, size.x, size.y);
  const zoom = map.getZoom();
  const dark = document.documentElement.dataset.theme === 'dark';
  const stopFill = dark ? '#1b2230' : '#fff';

  // Schematisches Liniennetz als Hintergrund (nur ohne Kartenkacheln)
  if (!TILES && state.networkGroups) {
    const b = map.getBounds().pad(0.1);
    const colors = dark ? ['#8aa0c4', '#a7b3c9', '#56627a'] : ['#7d8aa3', '#4a5568', '#b8c0cd'];
    const widths = [2, 2.4, 1];
    ctx.lineJoin = 'round';
    for (const g of [2, 1, 0]) {
      ctx.beginPath();
      for (const [a, c] of state.networkGroups[g]) {
        const sa = state.stops[a];
        const sc = state.stops[c];
        if (!inArea(sa[2], sa[3]) || !inArea(sc[2], sc[3])) continue;
        if ((sa[2] < b.getSouth() && sc[2] < b.getSouth()) || (sa[2] > b.getNorth() && sc[2] > b.getNorth())
          || (sa[3] < b.getWest() && sc[3] < b.getWest()) || (sa[3] > b.getEast() && sc[3] > b.getEast())) continue;
        const p1 = map.latLngToContainerPoint([sa[2], sa[3]]);
        const p2 = map.latLngToContainerPoint([sc[2], sc[3]]);
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
      }
      ctx.strokeStyle = colors[g];
      ctx.lineWidth = widths[g];
      ctx.stroke();
    }
  }

  if (state.takt.on) drawTakt(zoom);
  else if (state.reach) drawReach(zoom);

  state.labelBoxes = [];
  // Haltestellen: kräftiger Ring mit hellem Rand, damit sie sich von der Karte abheben
  if (zoom >= 13 && !state.takt.on) {
    const r = zoom >= 17 ? 7 : zoom >= 16 ? 6 : zoom >= 15 ? 5 : zoom >= 14 ? 4.2 : 3.2;
    const ring = dark ? '#f2c14e' : '#012f57';
    const halo = dark ? 'rgba(10,14,22,.85)' : 'rgba(255,255,255,.95)';
    const labels = zoom >= 15 && state.stopLabels;
    ctx.font = `700 ${zoom >= 17 ? 13 : 12}px system-ui, sans-serif`;
    ctx.lineJoin = 'round';
    const b = map.getBounds();
    for (const s of state.stations) {
      if (s.lat < b.getSouth() || s.lat > b.getNorth() || s.lon < b.getWest() || s.lon > b.getEast()) continue;
      const p = map.latLngToContainerPoint([s.lat, s.lon]);
      ctx.beginPath();
      ctx.arc(p.x, p.y, r + 2, 0, Math.PI * 2);
      ctx.fillStyle = halo;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = stopFill;
      ctx.fill();
      ctx.lineWidth = zoom >= 15 ? 2.5 : 2;
      ctx.strokeStyle = ring;
      ctx.stroke();
      if (labels) {
        // Name in weißer, fetter Schrift auf halbtransparenter Box; die Box ist anklickbar (öffnet die Abfahrten)
        // Auf der Karte ohne "Karlsruhe"/"KA" davor, spart Platz (Suche und Abfahrten zeigen weiter den vollen Namen)
        const name = mapName(s.name);
        const tw = ctx.measureText(name).width;
        const bx = p.x + r + 4;
        const by = p.y - 10;
        const bw = tw + 12;
        const bh = 20;
        ctx.fillStyle = dark ? 'rgba(8,12,18,.82)' : 'rgba(1,47,87,.82)';
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 5); else ctx.rect(bx, by, bw, bh);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.fillText(name, bx + 6, p.y + 4);
        state.labelBoxes.push({ x: bx, y: by, w: bw, h: bh, index: s.index });
      }
    }
  }

  // Fahrzeuge
  const out = [];
  let followPos = null;
  for (const trip of state.trips) {
    const pat = state.patterns.get(trip.pid);
    const route = state.meta.routes[pat.r];
    const style = routeStyle(route);
    if (!state.types.has(style.group) || state.hiddenLines.has(route[0])) continue;
    if (!flagsOk(trip.flags)) continue;
    if (!state.demo && state.canceled.has(trip.id)) continue;
    const delay = delayOf(trip);
    let pos = locate(trip, state.sim - (delay || 0));
    if (!pos) continue;
    // Meldungen stehen seit Minuten still (Bahn steht vermutlich auf der Strecke): nicht weiterfahren lassen,
    // sondern am nächsten Halt nach der letzten Meldung festhalten, bis wieder etwas kommt
    const hold = !state.demo && Math.abs(state.sim - wallNow()) < 120 ? state.holds.get(trip.id) : null;
    if (hold) {
      const capK = Math.min(hold[0] + 1, pat.s.length - 1);
      if (pos.k > capK || (pos.k === capK && !pos.atStop)) {
        const st = state.stops[pat.s[capK]];
        pos = { lat: st[2], lon: st[3], k: capK, f: 0, atStop: true, heading: pos.heading, held: true };
      }
    }
    // Fährt heute nur bis X (wendet vorzeitig): nach dem letzten bedienten Halt nicht weiterfahren lassen
    if (!state.demo && state.skips.has(trip.id)) {
      let last = -1; let first = -1;
      pat.s.forEach((si, i) => { if (!skipsStop(trip.id, si)) { last = i; if (first < 0) first = i; } });
      if (last < 0 || pos.k > last || (pos.k === last && !pos.atStop && last < pat.s.length - 1)) continue;
      if (pos.k < first) continue;
    }
    if (!inArea(pos.lat, pos.lon)) continue; // außerhalb des Gebiets nur Luftlinie: ausblenden
    // Unterwegs auf einem Abschnitt ohne Streckenverlauf, der aus dem Gebiet führt (z. B. ICE Karlsruhe–Mannheim):
    // die Luftlinie liefe quer durch die Stadt, also ausblenden
    if (!pos.atStop && pos.k < pat.s.length - 1 && offAreaSeg(pat.s[pos.k], pat.s[pos.k + 1])) continue;
    if (state.follow === trip.id) followPos = pos;
    const p = map.latLngToContainerPoint([pos.lat, pos.lon]);
    if (p.x < -40 || p.y < -40 || p.x > size.x + 40 || p.y > size.y + 40) continue;
    out.push({ trip, pat, route, style, pos, delay, x: p.x, y: p.y });
  }
  state.vehicles = out;
  document.body.classList.toggle('following', Boolean(state.follow));
  if (followPos) {
    const c = map.latLngToContainerPoint([followPos.lat, followPos.lon]);
    // Zielpunkt weich nachführen: ändert sich der freie Bereich kurz (Fenster wird neu aufgebaut, Leisten blenden ein),
    // springt die Karte sonst für einen Augenblick mit
    const raw = followTarget(size);
    const prev = followCam.id === state.follow ? followCam.t : null;
    const t = prev ? { x: prev.x + (raw.x - prev.x) * 0.12, y: prev.y + (raw.y - prev.y) * 0.12 } : raw;
    followCam.id = state.follow; followCam.t = t;
    const dx = c.x - t.x;
    const dy = c.y - t.y;
    if (Math.hypot(dx, dy) > 1.5) {
      map.panBy([dx, dy], { animate: false });
      // Die Fahrzeuge dieses Bildes wurden vor dem Verschieben berechnet: mitverschieben, sonst springen sie kurz weg
      for (const v of out) { v.x -= dx; v.y -= dy; }
    }
  } else followCam.id = null;

  drawOverlays();
  if (state.selected) drawRoute(state.selected);
  if (state.here) drawHere();

  // Spuren: kurzer Schweif hinter jedem Fahrzeug (Schrittweite waechst mit der Geschwindigkeit)
  if (state.trails && zoom >= 13) {
    const step = 12 * Math.max(1, state.speed);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const v of out) {
      const pts = [[v.x, v.y]];
      for (let i = 1; i <= 5; i++) {
        const past = locate(v.trip, state.sim - (v.delay || 0) - i * step, true);
        if (!past) break;
        const q = map.latLngToContainerPoint([past.lat, past.lon]);
        pts.push([q.x, q.y]);
      }
      for (let i = pts.length - 1; i >= 1; i--) {
        ctx.beginPath();
        ctx.moveTo(pts[i][0], pts[i][1]);
        ctx.lineTo(pts[i - 1][0], pts[i - 1][1]);
        ctx.lineWidth = 4;
        ctx.strokeStyle = v.style.bg;
        ctx.globalAlpha = 0.65 * (1 - (i - 1) / 5);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  for (const v of out) {
    const sel = state.selected && state.selected.id === v.trip.id;
    // Fahrten ohne Live-Daten werden nicht mehr blass gezeichnet (Rückmeldung: zu schlecht zu sehen)
    ctx.globalAlpha = 1;
    if (zoom >= 14) {
      ctx.font = 'bold 11px system-ui, sans-serif';
      const label = route0(v.route);
      let w = labelWidth.get(label);
      if (w === undefined) { w = Math.max(18, ctx.measureText(label).width + 8); labelWidth.set(label, w); }
      // Doppeltraktion: zweites Schild dicht dahinter (entgegen der Fahrtrichtung), darüber „2×“
      const un = state.demo ? { n: 1 } : unitsOf(v.trip.id);
      let rearDx = 0;
      if (un.n > 1) {
        const ang0 = v.pos.heading === undefined ? 0 : v.pos.heading;
        const c0 = Math.cos(ang0); const s0 = Math.sin(ang0);
        const gap = 2;
        const t = Math.min(Math.abs(c0) > 0.01 ? (w + gap) / Math.abs(c0) : Infinity, Math.abs(s0) > 0.01 ? (16 + gap) / Math.abs(s0) : Infinity);
        for (let u = un.n - 1; u >= 1; u--) {
          const rx = v.x - c0 * t * u; const ry = v.y - s0 * t * u;
          ctx.fillStyle = v.style.bg;
          roundRect(rx - w / 2, ry - 8, w, 16, 5);
          ctx.fill();
          ctx.lineWidth = sel ? 3 : 1.2;
          ctx.strokeStyle = sel ? '#ffcc00' : '#ffffff';
          ctx.stroke();
          ctx.fillStyle = v.style.fg;
          ctx.fillText(label, rx, ry + 0.5);
          rearDx = Math.max(rearDx, rx - v.x);
        }
      }
      ctx.fillStyle = v.style.bg;
      roundRect(v.x - w / 2, v.y - 8, w, 16, 5);
      ctx.fill();
      ctx.lineWidth = sel ? 3 : 1.2;
      ctx.strokeStyle = sel ? '#ffcc00' : '#ffffff';
      ctx.stroke();
      ctx.fillStyle = v.style.fg;
      ctx.fillText(label, v.x, v.y + 0.5);
      if (un.n > 1) {
        // „2×“ über dem Paar (gelernt: mit „~“, weil nur meistens so)
        const tx = `${un.live ? '' : '~'}${un.n}×`;
        ctx.font = 'bold 10px system-ui, sans-serif';
        const tw = ctx.measureText(tx).width + 6;
        const cx = v.x + Math.min(0, -rearDx) / 2 + Math.max(0, rearDx) / 2;
        ctx.fillStyle = dark ? 'rgba(240,244,250,.95)' : 'rgba(20,26,36,.9)';
        roundRect(cx - tw / 2, v.y - 24, tw, 13, 4);
        ctx.fill();
        ctx.fillStyle = dark ? '#10161d' : '#ffffff';
        ctx.fillText(tx, cx, v.y - 17.5);
        ctx.font = 'bold 11px system-ui, sans-serif';
      }
      v.rearDx = rearDx;
      const ang = v.pos.heading;
      if (ang !== undefined) {
        // Pfeil am Rand des Schilds in Fahrtrichtung
        const c = Math.cos(ang);
        const sn = Math.sin(ang);
        const dist = Math.abs(c) * (w / 2) + Math.abs(sn) * 8 + 5;
        const ax = v.x + c * dist;
        const ay = v.y + sn * dist;
        ctx.beginPath();
        ctx.moveTo(ax + c * 5, ay + sn * 5);
        ctx.lineTo(ax - c * 3 - sn * 4.5, ay - sn * 3 + c * 4.5);
        ctx.lineTo(ax - c * 3 + sn * 4.5, ay - sn * 3 - c * 4.5);
        ctx.closePath();
        ctx.fillStyle = v.style.bg;
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
      }
      if (v.delay !== undefined) {
        const text = fmtDelay(v.delay);
        const c = delayColors(v.delay);
        ctx.font = 'bold 10px system-ui, sans-serif';
        const bw = ctx.measureText(text).width + 8;
        const bx = v.x + w / 2 + 3 + bw / 2 + Math.max(0, v.rearDx || 0); // rechts neben dem hinteren Schild, falls es rechts liegt
        ctx.fillStyle = c.bg;
        roundRect(bx - bw / 2, v.y - 7, bw, 14, 4);
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = dark ? '#1b2230' : '#ffffff';
        ctx.stroke();
        ctx.fillStyle = c.fg;
        ctx.fillText(text, bx, v.y + 0.5);
      }
      if (state.nums && v.trip.num) {
        // Zug- oder Kursnummer unter dem Linienschild
        const text = v.trip.num.slice(1);
        ctx.font = 'bold 9.5px system-ui, sans-serif';
        const nw = ctx.measureText(text).width + 7;
        ctx.fillStyle = dark ? 'rgba(240,244,250,.92)' : 'rgba(20,26,36,.88)';
        roundRect(v.x - nw / 2, v.y + 10, nw, 13, 4);
        ctx.fill();
        ctx.fillStyle = dark ? '#10161d' : '#ffffff';
        ctx.fillText(text, v.x, v.y + 17);
      }
    } else {
      ctx.beginPath();
      ctx.arc(v.x, v.y, zoom >= 12 ? 5 : 3.5, 0, Math.PI * 2);
      ctx.fillStyle = v.style.bg;
      ctx.fill();
      ctx.lineWidth = sel ? 3 : 1.2;
      ctx.strokeStyle = sel ? '#ffcc00' : '#ffffff';
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  ctx.textAlign = 'start';
  ctx.textBaseline = 'alphabetic';
  $('count').textContent = `${out.length} Fahrzeuge`;
}

const route0 = (route) => route[0];
const labelWidth = new Map(); // Breite der Liniennummer im Schild (Schrift bleibt gleich)

function drawHere() {
  const p = map.latLngToContainerPoint([state.here.lat, state.here.lon]);
  ctx.beginPath();
  ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
  ctx.fillStyle = '#1a73e8';
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#fff';
  ctx.stroke();
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawPath(stopIdxs, color, width = 4, alpha = 0.65) {
  ctx.beginPath();
  let first = true;
  for (let i = 1; i < stopIdxs.length; i++) {
    if (offAreaSeg(stopIdxs[i - 1], stopIdxs[i])) { first = true; continue; }
    for (const pt of segGeom(stopIdxs[i - 1], stopIdxs[i]).pts) {
      const p = map.latLngToContainerPoint(pt);
      if (first) { ctx.moveTo(p.x, p.y); first = false; } else ctx.lineTo(p.x, p.y);
    }
  }
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.setLineDash([]);
  ctx.stroke();
  ctx.globalAlpha = 1;
}

function drawRoute(trip) {
  const pat = state.patterns.get(trip.pid);
  if (!pat) return;
  drawPath(pat.s, routeStyle(state.meta.routes[pat.r]).bg);
}

function legPoint(leg, side) {
  if (side === 'from') return leg.fromPoint ? [state.route.from.lat, state.route.from.lon] : [state.stops[leg.from][2], state.stops[leg.from][3]];
  return leg.toPoint ? [state.route.to.lat, state.route.to.lon] : [state.stops[leg.to][2], state.stops[leg.to][3]];
}

function drawOverlays() {
  if (state.lineView) {
    const d = state.lineView.dirs[state.lineView.active];
    if (d) drawPath(d.stops, routeStyle(state.meta.routes[d.route]).bg, 5, 0.8);
  }
  const j = state.journey;
  if (!j) return;
  for (const leg of j.legs) {
    if (leg.type === 'ride') {
      drawPath(leg.stops, `#${/^[0-9a-f]{6}$/i.test(leg.color) ? leg.color : '444444'}`, 6, 0.85);
    } else {
      const p1 = map.latLngToContainerPoint(legPoint(leg, 'from'));
      const p2 = map.latLngToContainerPoint(legPoint(leg, 'to'));
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.setLineDash([2, 7]);
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.strokeStyle = document.documentElement.dataset.theme === 'dark' ? '#e6ebf5' : '#1d2330';
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  const first = j.legs[0];
  const last = j.legs[j.legs.length - 1];
  const ends = [[legPoint(first, 'from'), '#2e7d32'], [legPoint(last, 'to'), '#d32f2f']];
  for (const [pt, color] of ends) {
    const p = map.latLngToContainerPoint(pt);
    ctx.beginPath();
    ctx.arc(p.x, p.y, 8, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  }
}

// ---------- Hinweise zur Gueltigkeit ----------

let lastNotice = null;
function updateNotice() {
  const m = state.meta;
  if (!m) return;
  const ymd = ymdOf(state.sim);
  let text = '';
  const days = (a, b) => Math.round((dayStart(a) - dayStart(b)) / 86400);
  const outside = (f) => (f.end && ymd > f.end) || (f.start && ymd < f.start);
  const secondary = (m.feeds || []).filter((f) => f.id !== 'kvv' && outside(f));
  if (m.feedEnd && ymd > m.feedEnd) text = `Für den ${fmtDate(ymd)} liegt kein Fahrplan vor, er gilt nur bis ${fmtDate(m.feedEnd)}. Fahrzeuge und Verbindungen fehlen.`;
  else if (m.feedStart && ymd < m.feedStart) text = `Für den ${fmtDate(ymd)} liegt kein Fahrplan vor, er gilt erst ab ${fmtDate(m.feedStart)}.`;
  else if (secondary.length) text = `Für den ${fmtDate(ymd)} fehlen Daten zu ${secondary.map((f) => f.label).join(' und ')} (verfügbar ${[...new Set(secondary.map((f) => `${fmtDate(f.start)} bis ${fmtDate(f.end)}`))].join(', ')}). Es fahren nur KVV-Linien.`;
  else if (m.feedEnd && days(m.feedEnd, ymd) <= 7) text = `Der Fahrplan gilt nur noch bis ${fmtDate(m.feedEnd)}. Danach fehlen Daten bis zum nächsten Feed.`;
  else if (m.built) {
    const age = Math.floor((Date.now() - Date.parse(m.built)) / 86400000);
    if (age > 3) text = `Fahrplandaten vom ${fmtDate(m.built.slice(0, 10).replaceAll('-', ''))}, ${age} Tage alt. Neu bauen für aktuelle Daten.`;
  }
  if (text === lastNotice) return;
  lastNotice = text;
  const box = $('notice');
  box.textContent = text ? `⚠ ${text}` : '';
  box.hidden = !text;
}

// ---------- Uhr ----------

let last = performance.now();
let lastWall = Date.now();
let lastClockText = '';
function tick(now) {
  const dt = (now - last) / 1000;
  last = now;
  // Nach einer Pause (Bildschirm aus, App im Hintergrund) steht die Uhr: lief sie vorher in Echtzeit, auf "jetzt" springen
  const gap = (Date.now() - lastWall) / 1000;
  const wasLive = state.playing && state.speed === 1 && Math.abs(state.sim - wallOf(lastWall / 1000)) < 5;
  lastWall = Date.now();
  if (gap > 3 && wasLive) state.sim = wallNow();
  else if (state.playing) state.sim += dt * state.speed;
  const text = hhmmss(state.sim);
  if (text !== lastClockText) {
    $('clock').textContent = text;
    lastClockText = text;
    // "Jetzt" nur zeigen, wenn die Uhr von der echten Zeit abweicht (Zeitreise, Zeitraffer, Pause)
    $('now').hidden = Math.abs(state.sim - wallNow()) < 90 && state.speed === 1 && state.playing;
    if (!document.activeElement || document.activeElement.id !== 'when') {
      $('when').value = new Date(state.sim * 1000).toISOString().slice(0, 16);
    }
    if (state.selected) updateVehiclePanel();
    if (state.ride) updateRide();
    if (!tlDragging) tl.value = String(Math.min(1439, Math.floor((state.sim - dayStart(ymdOf(state.sim))) / 60)));
    if (state.takt.on) loadTakt();
    updateNotice();
  }
  if (state.meta) {
    loadWindow();
    // Bildrate: normal voll, bei Pause 4/s, im Sparmodus 8/s (bei Pause 2,5/s); Kartenbewegung zeichnet sofort
    const interval = state.saver ? (state.playing ? 125 : 400) : (state.playing ? 0 : 250);
    if (needsDraw || now - lastDraw >= interval) {
      drawFrame();
      lastDraw = now;
      needsDraw = false;
    }
  }
  requestAnimationFrame(tick);
}

// ---------- Bedienung ----------

$('play').addEventListener('click', () => {
  state.playing = !state.playing;
  $('play').textContent = state.playing ? '❚❚' : '▶';
  $('play').setAttribute('aria-label', state.playing ? 'Pause' : 'Abspielen');
});
$('demo').addEventListener('change', (e) => { state.demo = e.target.checked; if (state.selected) renderVehiclePanel(); });
$('acc').addEventListener('change', (e) => { state.onlyAccessible = e.target.checked; if (state.station !== null) renderStation(); });
$('trails').addEventListener('change', (e) => { state.trails = e.target.checked; needsDraw = true; });
$('basemap').value = load('strab.basemap', 'osm');
$('basemap').closest('label').hidden = !TILES;
$('basemap').addEventListener('change', (e) => { save('strab.basemap', e.target.value); setBasemap(e.target.value); });

// Info-Fenster: beim ersten Besuch automatisch, sonst über ⓘ
const about = $('about');
const closeAbout = () => { if (about.open) about.close(); save('strab.seenIntro', true); };
$('btn-info').addEventListener('click', () => { if (!about.open) about.showModal(); });
$('about-close').addEventListener('click', closeAbout);
$('about-ok').addEventListener('click', closeAbout);
about.addEventListener('close', () => save('strab.seenIntro', true));
about.addEventListener('click', (e) => { if (e.target === about) closeAbout(); }); // Klick neben das Fenster
const firstVisit = !load('strab.seenIntro', false);
if (firstVisit && !location.hash.includes('tafel')) setTimeout(() => { if (!about.open) about.showModal(); }, 600);

// Was ist neu: nach einem Update beim ersten Öffnen die Änderungen seit dem letzten Besuch zeigen
const news = $('news');
const NEWS_SECTIONS = [['neu', '✨ Neu'], ['geaendert', '🔧 Geändert'], ['behoben', '✅ Behoben'], ['entfernt', '🗑 Entfernt']];
function showNews(entries) {
  const body = $('news-body');
  body.replaceChildren();
  // Überschrift mit der neuesten Version
  $('news-h').textContent = changelog.length && changelog[0].version ? `Was ist neu? (Version ${changelog[0].version})` : 'Was ist neu?';
  for (const e of entries) {
    body.append(el('h3', {}, e.version ? `Version ${e.version}: ` : '', e.title || 'Update', el('span', { class: 'ndate' }, e.date || '')));
    for (const [key, label] of NEWS_SECTIONS) {
      if (!e[key] || !e[key].length) continue;
      body.append(el('h4', {}, label), el('ul', {}, ...e[key].map((t) => el('li', {}, t))));
    }
  }
  if (!news.open) news.showModal();
}
let changelog = [];
const closeNews = () => { if (news.open) news.close(); if (changelog.length) save('strab.seenChangelog', changelog[0].id); };
$('news-ok').addEventListener('click', closeNews);
$('news-close').addEventListener('click', closeNews);
news.addEventListener('close', () => { if (changelog.length) save('strab.seenChangelog', changelog[0].id); });
news.addEventListener('click', (e) => { if (e.target === news) closeNews(); });
$('btn-usage').addEventListener('click', async () => {
  if (about.open) about.close();
  state.selected = null; state.station = null; state.follow = null; state.lineView = null; state.journey = null;
  state.list = 'stats';
  const body = $('panel-body');
  body.replaceChildren(el('h2', {}, 'Nutzung'), el('div', { class: 'sub' }, 'Lade …'));
  showPanel();
  let data = { days: [] };
  try { data = await rtGet('/api/hits'); } catch (e) { console.error(e); }
  body.replaceChildren(el('h2', {}, 'Nutzung'), el('div', { class: 'sub' }, 'So oft wurde die App pro Tag geöffnet. Anonym gezählt, ohne Kennung. Die Zahlen sind eine Untergrenze, einzelne Aufrufe können fehlen.'));
  if (!data.days || !data.days.length) { body.append(el('div', { class: 'empty' }, 'Noch keine Zahlen.')); return; }
  const table = el('table');
  table.append(el('tr', { class: 'th' }, el('td', {}, 'Tag'), el('td', { class: 'r' }, 'Web'), el('td', { class: 'r' }, 'Android'), el('td', { class: 'r' }, 'Summe')));
  for (const d of data.days) table.append(el('tr', {}, el('td', {}, `${d.date.slice(6, 8)}.${d.date.slice(4, 6)}.`), el('td', { class: 'r' }, String(d.web || 0)), el('td', { class: 'r' }, String(d.app || 0)), el('td', { class: 'r' }, el('b', {}, String((d.web || 0) + (d.app || 0))))));
  body.append(table);
});
$('btn-news').addEventListener('click', () => { if (about.open) about.close(); if (changelog.length) showNews(changelog); });
fetch('changelog.json', { cache: 'no-cache' }).then((r) => r.json()).then((list) => {
  changelog = Array.isArray(list) ? list : [];
  if (!changelog.length) return;
  const seen = load('strab.seenChangelog', null);
  if (firstVisit || location.hash.includes('tafel')) { save('strab.seenChangelog', changelog[0].id); return; } // Neue Nutzer: erst die Anleitung
  if (seen === changelog[0].id) return;
  const idx = changelog.findIndex((e) => e.id === seen);
  const fresh = idx > 0 ? changelog.slice(0, idx) : changelog.slice(0, 1);
  setTimeout(() => { if (!about.open) showNews(fresh); }, 900);
}).catch(() => { /* offline: kein Hinweis */ });

state.stopLabels = load('strab.stopLabels', true);
$('stoplabels').checked = state.stopLabels;
$('stoplabels').addEventListener('change', (e) => { state.stopLabels = e.target.checked; save('strab.stopLabels', state.stopLabels); needsDraw = true; });
state.nums = load('strab.nums', false);
$('nums').checked = state.nums;
$('nums').addEventListener('change', (e) => { state.nums = e.target.checked; save('strab.nums', state.nums); needsDraw = true; });
state.saver = load('strab.saver', typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
$('saver').checked = state.saver;
$('saver').addEventListener('change', (e) => { state.saver = e.target.checked; save('strab.saver', state.saver); resizeCanvas(); needsDraw = true; });
$('lead').value = String(load('strab.lead', 5));
$('lead').addEventListener('change', (e) => { state.lead = Number(e.target.value) || 5; save('strab.lead', state.lead); });
if (window.StrabNative) {
  $('notify-wrap').hidden = false;
  try { $('notify').checked = window.StrabNative.notifyEnabled(); } catch { /* alte App */ }
  $('notify').addEventListener('change', (e) => { try { window.StrabNative.setNotify(e.target.checked); } catch (err) { console.warn(err); } });
  window.strabNotifyChanged = (granted) => { $('notify').checked = granted; };
}
$('speed').addEventListener('change', (e) => { state.speed = Number(e.target.value); state.window = null; });
$('now').addEventListener('click', () => { state.sim = wallNow(); state.speed = 1; $('speed').value = '1'; state.window = null; });
$('when').addEventListener('change', (e) => {
  const t = Date.parse(`${e.target.value}:00Z`) / 1000;
  if (Number.isFinite(t)) { state.sim = t; state.window = null; }
});
document.querySelectorAll('input[data-type]').forEach((box) => {
  box.addEventListener('change', () => {
    if (box.checked) state.types.add(box.dataset.type); else state.types.delete(box.dataset.type);
    state.window = null;
  });
});

map.on('moveend', scheduleHash);
map.on('dragstart', () => { if (state.follow) { state.follow = null; if (state.selected) renderVehiclePanel(); } });

map.on('click', (e) => {
  const pt = map.latLngToContainerPoint(e.latlng);
  let best = null;
  let bestD = 18;
  for (const v of state.vehicles) {
    const d = Math.hypot(v.x - pt.x, v.y - pt.y);
    if (d < bestD) { best = v; bestD = d; }
  }
  if (best) { selectVehicle(best.trip); return; }
  // Tipp auf einen Haltestellennamen (oberste Box zuerst)
  for (let i = state.labelBoxes.length - 1; i >= 0; i--) {
    const b = state.labelBoxes[i];
    if (pt.x >= b.x - 4 && pt.x <= b.x + b.w + 4 && pt.y >= b.y - 4 && pt.y <= b.y + b.h + 4) { openStation(b.index); return; }
  }
  if (map.getZoom() >= 13) {
    let bs = null;
    let bd = 14;
    for (const s of state.stations) {
      const p = map.latLngToContainerPoint([s.lat, s.lon]);
      const d = Math.hypot(p.x - pt.x, p.y - pt.y);
      if (d < bd) { bs = s; bd = d; }
    }
    if (bs) { openStation(bs.index); return; }
  }
  closeSettings();
  if (['route', 'line', 'detours', 'groupedit', 'alerts', 'stats'].includes(state.list)) return; // Panel bleibt offen
  closePanel();
});

// ---------- Panels ----------

let panelKey = '';
// Handy: Griff oben am Fenster klappt es auf eine Kopfzeile zusammen, damit die Karte frei ist
const panelGrip = el('button', { id: 'panel-grip', type: 'button', 'aria-label': 'Fenster ein- oder ausklappen' });
// Drei Stufen: eingeklappt (nur Kopfzeile), normal, groß. Antippen klappt ein und aus, Wischen nach oben/unten wechselt die Stufe.
function setSheet(level) {
  const body = document.body;
  body.classList.toggle('sheet-min', level === 'min');
  body.classList.toggle('sheet-full', level === 'full');
  panelGrip.setAttribute('aria-expanded', String(level !== 'min'));
  if (level === 'min') $('panel').scrollTop = 0;
  needsDraw = true;
}
const sheetLevel = () => (document.body.classList.contains('sheet-min') ? 'min' : document.body.classList.contains('sheet-full') ? 'full' : 'normal');
let gripDragged = false;
panelGrip.addEventListener('click', () => {
  if (gripDragged) { gripDragged = false; return; }
  setSheet(sheetLevel() === 'min' ? 'normal' : 'min');
});
$('panel').prepend(panelGrip);
// Wischen am Griff oder an der Überschrift; das Fenster folgt dabei dem Finger
(() => {
  const panel = $('panel');
  let drag = null;
  panel.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || window.innerWidth > 700) return;
    const t = e.target;
    const onHead = t === panelGrip || (t.closest && t.closest('#panel-body > h2') && panel.scrollTop === 0);
    if (!onHead || (t.closest && t.closest('button:not(#panel-grip), a'))) return;
    drag = { y0: e.touches[0].clientY, h0: panel.getBoundingClientRect().height, moved: false };
  }, { passive: true });
  panel.addEventListener('touchmove', (e) => {
    if (!drag) return;
    const dy = e.touches[0].clientY - drag.y0;
    if (!drag.moved && Math.abs(dy) < 8) return;
    drag.moved = true;
    e.preventDefault();
    panel.style.maxHeight = `${Math.max(60, Math.min(window.innerHeight * 0.9, drag.h0 - dy))}px`;
    panel.style.transition = 'none';
  }, { passive: false });
  const end = (e) => {
    if (!drag) return;
    const d = drag; drag = null;
    panel.style.maxHeight = ''; panel.style.transition = '';
    if (!d.moved) return;
    gripDragged = e.target === panelGrip; // der Klick nach dem Wischen soll nicht noch einmal umschalten
    setTimeout(() => { gripDragged = false; }, 400);
    const dy = (e.changedTouches[0] || {}).clientY - d.y0;
    const lv = sheetLevel();
    if (dy < -40) setSheet(lv === 'min' ? 'normal' : 'full');
    else if (dy > 40) setSheet(lv === 'full' ? 'normal' : 'min');
  };
  panel.addEventListener('touchend', end);
  panel.addEventListener('touchcancel', () => { drag = null; panel.style.maxHeight = ''; panel.style.transition = ''; });
})();

function showPanel() {
  closeSettings();
  // Neuer Inhalt (anderes Fahrzeug, andere Haltestelle, andere Liste): oben anfangen statt an alter Scrollposition
  const key = `${state.list}|${state.selected ? state.selected.id : ''}|${state.station}`;
  if (key !== panelKey) { $('panel').scrollTop = 0; panelKey = key; }
  $('panel').hidden = false;
  document.body.classList.add('panel-open');
}

function closePanel() {
  state.selected = null;
  state.station = null;
  state.list = null;
  state.follow = null;
  state.lineView = null;
  state.journey = null;
  clearInterval(stationTimer);
  scheduleHash();
  $('panel').hidden = true;
  document.body.classList.remove('panel-open', 'sheet-full');
}
$('panel-close').addEventListener('click', closePanel);
// Android-Zurücktaste: erst Tafel, dann Fenster schließen. true = erledigt, false = App darf in den Hintergrund
window.strabBack = () => {
  if (document.body.classList.contains('board-open')) { closeBoard(); return true; }
  if (!$('settings').hidden) { closeSettings(); return true; }
  if (!$('panel').hidden) { closePanel(); return true; }
  return false;
};
// Tastatur: Höhe als CSS-Variable (App meldet sie selbst, im Browser über visualViewport), Eingabefeld sichtbar halten
if (window.visualViewport && !window.StrabInsets) {
  const kb = () => {
    const h = Math.max(0, Math.round(window.innerHeight - visualViewport.height - visualViewport.offsetTop));
    document.documentElement.style.setProperty('--kb', `${h}px`);
    document.body.classList.toggle('kb-open', h > 80);
  };
  visualViewport.addEventListener('resize', kb);
  visualViewport.addEventListener('scroll', kb);
}
$('panel').addEventListener('focusin', (e) => {
  if (e.target.matches && e.target.matches('input, select, textarea')) setTimeout(() => e.target.scrollIntoView({ block: 'center', behavior: 'smooth' }), 350);
});

function selectVehicle(trip) {
  clearInterval(stationTimer);
  state.station = null;
  state.list = null;
  state.lineView = null;
  state.journey = null;
  if (state.follow !== trip.id) state.follow = null;
  state.selected = trip;
  renderVehiclePanel();
  scheduleHash();
}

let vehicleView = null;

// ---------- Erinnerungen (Abfahrts- und Ankunfts-Wecker) ----------
// Zeiten im Modell sind Berliner Wanduhr als Pseudo-UTC; für Wecker echte Unix-Sekunden
const toUnix = (simSec) => simSec - (wallNow() - Date.now() / 1000);
state.alarms = load('strab.alarms', {});
state.lead = Number(load('strab.lead', 5)) || 5;
const webTimers = new Map();

function alarmKey(kind, trip, stopIdx) { return `${kind}|${trip}|${stopIdx}`; }

function saveAlarms() {
  const now = Date.now() / 1000;
  for (const [k, a] of Object.entries(state.alarms)) if (a.planned + 3600 < now) delete state.alarms[k];
  save('strab.alarms', state.alarms);
}

function toggleAlarm(a) {
  if (state.alarms[a.key]) {
    delete state.alarms[a.key];
    try { window.StrabNative && window.StrabNative.cancelAlarm(a.key); } catch { /* alte App */ }
    clearTimeout(webTimers.get(a.key));
    webTimers.delete(a.key);
    toast('Erinnerung gelöscht');
  } else {
    a.lead = a.lead || state.lead;
    state.alarms[a.key] = a;
    let native = false;
    try { if (window.StrabNative && window.StrabNative.setAlarm) { window.StrabNative.setAlarm(JSON.stringify({ ...a, base: state.rtBase || '' })); native = true; } } catch { native = false; }
    if (!native && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    toast(`Erinnerung ${a.lead} Min. vor ${a.kind === 'arr' ? 'Ankunft' : 'Abfahrt'}${native ? '' : ' (nur solange die Seite offen ist)'}`);
  }
  saveAlarms();
  scheduleWebAlarms();
}

// Ohne App: Erinnerung per Browser, solange die Seite offen ist; nutzt die jeweils aktuelle Live-Verspätung
function scheduleWebAlarms() {
  if (window.StrabNative && window.StrabNative.setAlarm) return;
  for (const t of webTimers.values()) clearTimeout(t);
  webTimers.clear();
  for (const a of Object.values(state.alarms)) {
    const r = rtOf(a.trip);
    const fire = (a.planned + (r.delay || 0) - a.lead * 60) * 1000 - Date.now();
    if (fire < -120000) continue;
    webTimers.set(a.key, setTimeout(() => {
      const r2 = rtOf(a.trip);
      const when = hhmm(wallOf(a.planned + (r2.delay || 0)));
      const msg = r2.canceled ? `${a.line} ${a.dest}: Fahrt fällt aus!` : `${a.line} ${a.dest}: ${a.kind === 'arr' ? 'Ankunft' : 'Abfahrt'} ${a.stopName} um ${when}${r2.delay ? ` (${fmtDelayExact(r2.delay)})` : ''}`;
      if ('Notification' in window && Notification.permission === 'granted') new Notification('STRABFAHRT', { body: msg, icon: 'icon-192.png' });
      else toast(msg);
      delete state.alarms[a.key];
      saveAlarms();
    }, Math.max(0, fire)));
  }
}

function bellButton(a) {
  const on = Boolean(state.alarms[a.key]);
  const b = el('button', { class: `bell${on ? ' on' : ''}`, type: 'button', 'aria-pressed': String(on), 'aria-label': on ? 'Erinnerung löschen' : 'Erinnerung setzen', title: on ? 'Erinnerung löschen' : `${state.lead} Min. vorher erinnern` }, on ? '🔔' : '🔕');
  b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleAlarm(a);
    const now = Boolean(state.alarms[a.key]);
    b.className = `bell${now ? ' on' : ''}`;
    b.textContent = now ? '🔔' : '🔕';
    b.setAttribute('aria-pressed', String(now));
  });
  return b;
}

// Pünktlichkeit je Linie aus der Statistik, zwischengespeichert
let statsCache = null;
async function lineStats() {
  if (statsCache && Date.now() - statsCache.at < 10 * 60 * 1000) return statsCache.data;
  try {
    const data = await rtGet('/api/stats');
    statsCache = { at: Date.now(), data: data && !data.unsupported ? data : null };
  } catch { statsCache = { at: Date.now(), data: null }; }
  return statsCache.data;
}

const reportSent = new Map(); // Fahrt-ID -> Zeitpunkt der eigenen Meldung
const unitsSent = new Map(); // Fahrt-ID -> Zeitpunkt der eigenen Meldung zur Fahrzeugzahl

function renderVehiclePanel() {
  const trip = state.selected;
  if (!trip) return;
  const pat = state.patterns.get(trip.pid);
  const route = state.meta.routes[pat.r];
  const style = routeStyle(route);
  const body = $('panel-body');
  body.replaceChildren();
  body.append(el('h2', {}, pill(route[0], style, () => openLine(route[0])), ' ', cleanHeadsign(route[0], pat.h) || 'Ziel unbekannt'));
  const sub = el('div', { class: 'sub' });
  body.append(sub);

  const facts = [];
  if (trip.num) facts.push(numLabel(trip.num));
  if (isDetour(pat.h)) facts.push('⚠ Umleitung oder Ersatzverkehr');
  if (!state.demo && state.canceled.has(trip.id)) facts.push(`❌ Fahrt fällt aus${state.kvvCanceled && state.kvvCanceled.has(trip.id) ? ' (laut KVV)' : ''}`);
  else if (!state.demo) facts.push(skipText(trip, pat));
  const rpv = state.reports.get(trip.id);
  if (rpv && !state.demo) facts.push(`👤 ${rpv[0] === 1 ? 'Ein Fahrgast meldet' : `${rpv[0]} Fahrgäste melden`}: die Bahn steht (seit ${hhmm(rpv[1])})`);
  const cwv = !state.demo && crowdOf(trip.id);
  if (cwv) facts.push(`📍 Position von ${cwv[2] > 1 ? `${cwv[2]} Mitfahrenden` : 'einem Mitfahrenden'} (vor ${Math.max(1, Math.round((wallNow() - cwv[1]) / 10) * 10)} s)`);
  const klv = state.kvvLive.get(trip.id);
  if (klv && klv.delay !== null && klv.stop && Date.now() - klv.at < 150000) facts.push(`📡 direkt vom KVV, Stand Halt ${mapName(klv.stop)}`);
  const hv = state.holds.get(trip.id);
  if (hv && !state.demo && !state.standing.has(trip.id)) facts.push(`⏸ Seit etwa ${Math.max(3, Math.round(hv[1] / 60))} Min. keine neue Meldung, die Bahn steht vermutlich`);
  const stv = state.standing.get(trip.id);
  if (stv) facts.push(`⏸ steht seit etwa ${Math.max(1, Math.round((state.sim - stv[1]) / 60))} Min.`);
  const unv = state.demo ? { n: 1 } : unitsOf(trip.id);
  if (unv.n > 1) facts.push(`${unv.n === 2 ? 'Doppeltraktion' : 'Dreifachtraktion'} (${unv.n} Fahrzeuge${unv.live ? '' : ', meistens so, heute nicht bestätigt'})`);
  const wc = (trip.flags || 0) & 3;
  facts.push(wc === 1 ? '♿ barrierefrei' : wc === 2 ? 'nicht barrierefrei' : '');
  // Fahrradmitnahme: Der Fahrplan des KVV markiert fast alle Bahnen und Busse pauschal mit "nicht erlaubt",
  // obwohl Mitnahme in Bahnen möglich ist (teils kostenpflichtig). Die Angabe ist unzuverlässig, deshalb keine Anzeige.
  const info = facts.filter(Boolean).join(' · ');
  if (info) body.append(el('div', { class: 'sub' }, info));

  const follow = el('button', { class: state.follow === trip.id ? 'chip' : 'chip go', type: 'button', 'aria-pressed': String(state.follow === trip.id) }, state.follow === trip.id ? 'Folgen beenden' : '➤ Fahrzeug folgen');
  follow.addEventListener('click', () => {
    state.follow = state.follow === trip.id ? null : trip.id;
    if (state.follow && map.getZoom() < 15) map.setZoom(15, { animate: false });
    renderVehiclePanel();
  });
  const chips = el('div', { class: 'chips' }, follow);
  // Fahrgast-Meldung: nur jetzt (nicht beim Zurückspulen) und nur, solange die Fahrt unterwegs ist
  const live = !state.demo && state.rt.active && Math.abs(state.sim - wallNow()) < 120;
  const running = live && state.sim >= trip.t0 + (delayOf(trip) || 0) && state.sim <= trip.t0 + trip.prof[trip.prof.length - 1] + (delayOf(trip) || 0) + 300;
  if (running) {
    const sent = reportSent.get(trip.id);
    const done = sent && Date.now() - sent < 300000;
    const rb = el('button', { class: 'chip', type: 'button', ...(done ? { disabled: '' } : {}), title: 'Für die anderen Nutzer: die Bahn bleibt dann auch bei ihnen auf der Karte stehen' }, done ? '✓ Gemeldet, danke' : '🙋 Ich sitze in dieser Bahn, sie steht');
    let armed = false;
    rb.addEventListener('click', async () => {
      if (!armed) { armed = true; rb.textContent = 'Wirklich melden? Nochmal tippen'; setTimeout(() => { if (rb.isConnected && armed) { armed = false; rb.textContent = '🙋 Ich sitze in dieser Bahn, sie steht'; } }, 5000); return; }
      armed = false; rb.disabled = true; rb.textContent = 'Wird gemeldet …';
      try {
        const url = `${state.rtBase ? state.rtBase.replace(/\/$/, '') : ''}/api/report?id=${encodeURIComponent(trip.id)}`;
        const j = await (await fetch(url, { method: 'POST' })).json();
        if (!j.ok) throw new Error(j.error || 'Fehler');
        reportSent.set(trip.id, Date.now());
        const d = delayOf(trip) || 0;
        if (!state.standing.has(trip.id)) state.standing.set(trip.id, [state.sim - d, state.sim]);
        state.reports.set(trip.id, [j.n || 1, state.sim]);
        renderVehiclePanel();
      } catch (e) { rb.disabled = false; rb.textContent = `Nicht gesendet (${e.message}), nochmal versuchen`; }
    });
    chips.append(rb);
    // Doppeltraktion melden: weder KVV noch gtfs.de kennen die Zahl der gekoppelten Fahrzeuge
    const un = unitsOf(trip.id);
    const isMulti = un.n > 1;
    const uSent = unitsSent.get(trip.id);
    const uDone = uSent && Date.now() - uSent < 300000;
    const label = isMulti ? '🚃 Nur ein Fahrzeug? Melden' : '🚃🚃 Fährt in Doppeltraktion';
    const ub = el('button', { class: 'chip', type: 'button', ...(uDone ? { disabled: '' } : {}), title: 'Für alle: die Bahn wird dann mit der richtigen Zahl an Fahrzeugen gezeigt. Die App merkt sich das auch für die nächsten Tage.' }, uDone ? '✓ Danke für die Meldung' : label);
    let uArmed = false;
    ub.addEventListener('click', async () => {
      if (!uArmed) { uArmed = true; ub.textContent = 'Wirklich melden? Nochmal tippen'; setTimeout(() => { if (ub.isConnected && uArmed) { uArmed = false; ub.textContent = label; } }, 5000); return; }
      uArmed = false; ub.disabled = true; ub.textContent = 'Wird gemeldet …';
      const n = isMulti ? 1 : 2;
      try {
        const url = `${state.rtBase ? state.rtBase.replace(/\/$/, '') : ''}/api/units?id=${encodeURIComponent(trip.id)}&n=${n}`;
        const j = await (await fetch(url, { method: 'POST' })).json();
        if (!j.ok) throw new Error(j.error || 'Fehler');
        unitsSent.set(trip.id, Date.now());
        state.units.set(trip.id, { n, live: true });
        needsDraw = true;
        renderVehiclePanel();
      } catch (e) { ub.disabled = false; ub.textContent = `Nicht gesendet (${e.message}), nochmal versuchen`; }
    });
    chips.append(ub);
  }
  body.append(chips);

  // Ziel verfolgen: erwartete Ankunft am gewählten Halt, live
  const targetBox = el('div', { class: 'target', hidden: '' });
  body.append(targetBox);
  if (state.target && state.target.trip !== trip.id) state.target = null;

  const table = el('table');
  const rows = [];
  pat.s.forEach((si, i) => {
    const s2 = state.stops[si];
    const dep = trip.t0 + trip.prof[2 * i + 1];
    const arr = trip.t0 + trip.prof[2 * i];
    const link = el('a', { class: 'stop', role: 'button', tabindex: '0' }, s2[1]);
    const open = () => openStation(s2[4] >= 0 ? s2[4] : si);
    link.addEventListener('click', open);
    link.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });
    const goal = i > 0 ? el('button', { class: 'goal', type: 'button', title: 'Als Ziel verfolgen', 'aria-label': `Ankunft in ${s2[1]} verfolgen` }, '🎯') : '';
    if (goal) goal.addEventListener('click', () => { state.target = state.target && state.target.idx === i ? null : { trip: trip.id, idx: i }; renderVehiclePanel(); });
    const ist = el('td', { class: 'ist' }, '');
    const tr = el('tr', { class: skipsStop(trip.id, si) ? 'skipped' : '', ...(skipsStop(trip.id, si) ? { title: 'Heute ausgelassen' } : {}) }, el('td', { class: 't' }, hhmm(i === 0 ? dep : arr)), ist, el('td', {}, link), el('td', { class: 'r' }, platformLabel(trip.id, si, s2[5], route[1]), ' ', goal));
    rows.push({ tr, dep, arr, ist });
    table.append(tr);
  });
  body.append(table);
  const legend = el('div', { class: 'sub istnote', hidden: '' }, 'Links Fahrplan, daneben die tatsächliche Zeit. Kräftig = gemessen, blass = geschätzt (≈ zwischen Messpunkten, ~ Prognose). Manche Fahrten haben nur einen Messpunkt, dann steht überall derselbe Wert.');
  body.append(legend);
  vehicleView = { trip, sub, rows, targetBox, pat, legend };
  loadTripStops(trip);
  updateVehiclePanel();
  showPanel();
}

const numLabel = (num) => `${num[0] === 'Z' ? 'Zug' : 'Kurs'} ${num.slice(1)}`;

// Ist-Zeiten je Halt (gtfs.de) für die gewählte Fahrt, alle 45 Sekunden frisch
let tripStops = { id: null, at: 0, s: [], busy: false };
async function loadTripStops(trip) {
  if (!state.rtBase && !(state.meta && state.meta.realtime)) return;
  if (tripStops.busy || (tripStops.id === trip.id && Date.now() - tripStops.at < 45000)) return;
  if (tripStops.id !== trip.id) tripStops = { id: trip.id, at: 0, s: [], busy: false };
  tripStops.busy = true;
  try {
    const j = await rtGet(`/api/tripstops?id=${encodeURIComponent(trip.id)}`);
    if (tripStops.id === trip.id) tripStops = { id: trip.id, at: Date.now(), s: (j && j.s) || [], busy: false };
  } catch { tripStops.busy = false; tripStops.at = Date.now() - 30000; }
}

// Gemessene Abweichung je Halt: jeder Messpunkt aus gtfs.de geht an den Halt mit der nächstgelegenen Planzeit.
// Der Stream nennt nicht jeden Halt und nur volle Minuten, daher bleiben Lücken.
function measuredDelays(rows) {
  const out = new Map();
  const s = tripStops.s;
  const best = new Map(); // Zeile -> kleinster Abstand
  for (let k = 0; k + 3 < s.length; k += 4) {
    let hit = -1; let dist = 60;
    rows.forEach((r, i) => {
      const da = s[k] ? Math.abs(s[k] - toUnix(r.arr)) : 99;
      const dd = s[k + 2] ? Math.abs(s[k + 2] - toUnix(r.dep)) : 99;
      const d = Math.min(da, dd);
      if (d < dist) { dist = d; hit = i; }
    });
    if (hit < 0 || (best.has(hit) && best.get(hit) <= dist)) continue;
    const a = s[k + 1]; const d = s[k + 3];
    const v = hit === 0 ? (d ?? a) : (a ?? d);
    if (v === null || v === undefined) continue;
    best.set(hit, dist);
    out.set(hit, v);
  }
  return out;
}

// Sekuendlich: nur Klassen und Text anpassen, damit Tippen auf Knoepfe nicht ins Leere geht
function updateVehiclePanel() {
  if (!vehicleView || vehicleView.trip !== state.selected) return;
  const { trip, sub, rows } = vehicleView;
  const delay = delayOf(trip);
  if (!state.demo) loadTripStops(trip);
  const measured = !state.demo && tripStops.id === trip.id && tripStops.s.length ? measuredDelays(rows) : new Map();
  const known = [...measured.keys()].sort((x, y) => x - y);
  let any = false;
  rows.forEach((r, i) => {
    const plan = i === 0 ? r.dep : r.arr;
    const passed = state.sim > r.dep + (delay || 0);
    let d = measured.has(i) ? measured.get(i) : null;
    let mark = '';
    if (d === null && passed) {
      // Zwischen zwei Messpunkten: gleichmäßig geschätzt
      const before = known.filter((k) => k < i).pop();
      const after = known.find((k) => k > i);
      if (before !== undefined && after !== undefined) {
        const f = (plan - rows[before].arr) / Math.max(1, rows[after].arr - rows[before].arr);
        d = Math.round(measured.get(before) + (measured.get(after) - measured.get(before)) * f);
        mark = '≈';
      } else if (before !== undefined) {
        d = measured.get(before); // nach dem letzten Messpunkt: dessen Wert weiterführen
        mark = '≈';
      }
    } else if (d === null && !passed && delay !== undefined && !state.demo) {
      d = delay; // kommende Halte: aktuelle Verspätung als Prognose
      mark = '~';
    } else if (d !== null && !passed) mark = '~';
    let txt = ''; let cls = 'ist';
    if (d !== null && d !== undefined) {
      any = true;
      txt = `${mark}${hhmm(plan + d)}${Math.abs(d) >= 30 ? ` ${fmtDelayExact(d)}` : ''}`;
      cls += (d >= 60 ? ' late' : d <= -60 ? ' early' : ' ok') + (mark ? ' est' : ' meas');
    }
    if (r.ist.textContent !== txt) r.ist.textContent = txt;
    if (r.ist.className !== cls) r.ist.className = cls;
  });
  if (vehicleView.legend.hidden === any) vehicleView.legend.hidden = !any;
  const pos = locate(trip, state.sim - (delay || 0));
  const why = !state.demo && state.reasons.get(trip.id);
  let text = delay === undefined ? (state.rt.active ? 'Fahrplanposition (keine Echtzeit für diese Fahrt)' : 'Fahrplanposition (Soll)') : `${fmtDelay(delay) === '0' ? 'Pünktlich' : `${fmtDelay(delay)} gegenüber Fahrplan`}${state.demo ? ' (Demo, erfundene Werte)' : ' (Echtzeit)'}${why ? ` · ${why}` : ''}`;
  if (!pos) text = state.sim < trip.t0 ? `Fährt ab ${hhmm(trip.t0)}` : 'Fahrt beendet';
  if (sub.textContent !== text) sub.textContent = text;
  const tg = state.target && state.target.trip === trip.id ? state.target.idx : null;
  rows.forEach((r, i) => {
    const cls = (state.sim > r.dep ? 'passed' : pos && pos.k === i && pos.atStop ? 'current' : '') + (i === tg ? ' goalrow' : '');
    if (r.tr.className !== cls.trim()) r.tr.className = cls.trim();
  });
  const box = vehicleView.targetBox;
  if (tg === null) { box.hidden = true; return; }
  const r = rows[tg];
  const stopIdx = vehicleView.pat.s[tg];
  const name = state.stops[stopIdx][1];
  const real = r.arr + (delay || 0);
  const mins = Math.round((real - state.sim) / 60);
  const txt = `🎯 Ankunft ${name}: ${hhmm(real)}${delay !== undefined && Math.abs(delay) >= 30 ? ` (${fmtDelayExact(delay)})` : ''} · ${mins > 0 ? `in ${mins} Min.` : 'erreicht'}`;
  box.hidden = false;
  if (!box.firstChild) {
    box.append(el('span', {}, ''));
    const route = state.meta.routes[vehicleView.pat.r];
    box.append(bellButton({ key: alarmKey('arr', trip.id, stopIdx), kind: 'arr', trip: trip.id, stopId: state.stops[stopIdx][0], stopName: name, line: route[0], dest: cleanHeadsign(route[0], vehicleView.pat.h), planned: toUnix(r.arr) }));
  }
  if (box.firstChild.textContent !== txt) box.firstChild.textContent = txt;
}

let stationTimer = null;
let platformFilter = null;
// Tagesverlauf: frühere Fahrten an der offenen Haltestelle (Variante A: Ist-Zeiten, solange die Quellen sie noch liefern)
let past = { index: null, ymd: '', from: null, rows: [], rt: new Map(), loading: false };

function refreshPanel() {
  if (state.station !== null) renderStation();
  else if (state.list === 'favs') renderFavs();
  else if (state.list === 'nearby') renderNearby();
}

// Andere Stationen in Gehweite (z. B. "Durlach Bahnhof" und "Karlsruhe-Durlach"), Luftlinie mal 1,3, 80 m pro Minute
let topStations = null;
function nearbyStations(index, maxM = 400, limit = 4) {
  if (!topStations) topStations = state.stops.map((st, i) => i).filter((i) => state.stops[i][4] < 0 && (state.stops[i][6] !== 1 || state.children.has(i)));
  const s = state.stops[index];
  const cosLat = Math.cos((s[2] * Math.PI) / 180);
  const out = [];
  for (const i of topStations) {
    if (i === index) continue;
    const t = state.stops[i];
    if (t[1] === s[1]) continue;
    const m = Math.hypot((t[3] - s[3]) * cosLat * 111320, (t[2] - s[2]) * 110540);
    if (m <= maxM) out.push({ i, m: Math.round(m / 10) * 10, min: Math.max(1, Math.ceil((m * 1.3) / 80)) });
  }
  return out.sort((a, b) => a.m - b.m).slice(0, limit);
}

async function openStation(index) {
  state.selected = null;
  state.list = null;
  state.station = index;
  state.lineView = null;
  state.journey = null;
  state.follow = null;
  platformFilter = null;
  past = { index: null, ymd: '', from: null, rows: [], rt: new Map(), loading: false };
  clearInterval(stationTimer);
  scheduleHash();
  await renderStation();
  stationTimer = setInterval(refreshPanel, 15000);
  const s = state.stops[index];
  map.panTo([s[2], s[3]]);
}

// Verbindung ab oder zu der offenen Haltestelle: großes Eingabefeld wie in der Verbindungssuche.
// Das Feld bleibt beim sekündlichen Neuzeichnen erhalten (sonst wäre Getipptes weg).
let stationRoute = { index: null, dir: 'from', box: null };
function stationRouteBox(index) {
  if (stationRoute.index === index && stationRoute.box) return stationRoute.box;
  const st = mkStation(index);
  const box = el('div', { class: 'stroute' });
  stationRoute = { index, dir: 'from', box };
  const go = (r) => {
    if (!r) return;
    state.route = stationRoute.dir === 'from' ? { from: st, to: r } : { from: r, to: st };
    stationRoute = { index: null, dir: 'from', box: null };
    openRoute(true);
  };
  const field = suggestField('Wohin? Ziel eingeben', null, go);
  const input = field.querySelector('input');
  const mk = (dir, label) => {
    const b = el('button', { class: 'seg', type: 'button', 'aria-pressed': String(dir === 'from') }, label);
    b.addEventListener('click', () => {
      stationRoute.dir = dir;
      for (const x of box.querySelectorAll('.seg')) x.setAttribute('aria-pressed', String(x === b));
      input.placeholder = dir === 'from' ? 'Wohin? Ziel eingeben' : 'Woher? Start eingeben';
      input.setAttribute('aria-label', input.placeholder);
      input.focus();
    });
    return b;
  };
  box.append(el('div', { class: 'segs' }, mk('from', '⇄ Von hier'), mk('to', '⇄ Hierhin')), field);
  return box;
}

// Eine Stunde früher laden: Fahrplan aus dem Modell, Ist-Zeiten von KVV/MobiData (gibt es nur für die letzten etwa 2 Stunden)
async function loadEarlier(index, startSec) {
  const ymd = ymdOf(state.sim);
  if (past.index !== index || past.ymd !== ymd) past = { index, ymd, from: startSec, rows: [], rt: new Map(), loading: false };
  if (past.loading || past.from <= 0) return;
  past.loading = true;
  const to = past.from;
  const from = Math.max(0, to - 3600);
  try {
    const list = await api('/api/departures', { station: index, date: ymd, from, limit: 200 }).catch(() => []);
    const rows = list.filter((d) => d.t >= from && d.t < to);
    if (state.rtBase) {
      const k = await rtGet(`/api/stopevents?stop=${encodeURIComponent(state.stops[index][0])}&at=${from}`).catch(() => null);
      if (k && k.d) {
        for (const [t, v] of Object.entries(k.d)) past.rt.set(t, { delay: v, canceled: false });
        for (const t of k.c || []) past.rt.set(t, { ...(past.rt.get(t) || {}), canceled: true });
      }
    }
    if (past.index !== index) return;
    past.rows = [...rows, ...past.rows];
    past.from = from;
  } finally {
    past.loading = false;
  }
  renderStation();
}

// Ist-Daten einer früheren Fahrt: KVV/MobiData-Abfrage, sonst was der Live-Feed noch weiß
function pastRtOf(trip) {
  const p = past.rt.get(trip);
  if (p) return { delay: p.delay, canceled: !!p.canceled, reason: null };
  const r = rtOf(trip);
  return r;
}

async function renderStation() {
  const index = state.station;
  if (index === null) return;
  const s = state.stops[index];
  let list = [];
  try {
    list = await api('/api/departures', { station: index, date: ymdOf(state.sim), from: Math.floor(state.sim - dayStart(ymdOf(state.sim))), limit: 80 });
  } catch (e) {
    console.error(e);
  }
  if (state.station !== index) return;
  // Genauere KVV-Echtzeit für diese Station holen (höchstens 2,5 s warten)
  let kvvUsed = false;
  if (state.rtBase && Math.abs(state.sim - wallNow()) < 120) {
    try {
      const k = await Promise.race([rtGet(`/api/stopevents?stop=${encodeURIComponent(state.stops[index][0])}`), new Promise((r) => setTimeout(() => r(null), 2500))]);
      if (k && k.d) {
        const at = Date.now();
        for (const [t, v] of Object.entries(k.d)) state.kvv.set(t, { delay: v, canceled: false, at });
        for (const t of k.c || []) state.kvv.set(t, { ...(state.kvv.get(t) || {}), canceled: true, at });
        for (const [t, n] of Object.entries(k.u || {})) state.kvv.set(t, { ...(state.kvv.get(t) || {}), units: n, at });
        for (const [t, b] of Object.entries(k.bay || {})) state.bays.set(bayKey(t, index), String(b));
        if (state.bays.size > 5000) state.bays.delete(state.bays.keys().next().value);
        kvvUsed = k.matched > 0 ? ({ mobidata: 'MobiData BW', 'kvv+mobidata': 'KVV + MobiData BW' }[k.source] || 'KVV') : false;
      }
    } catch { /* nur gtfs.de */ }
    if (state.station !== index) return;
  }
  const base = dayStart(ymdOf(state.sim));
  const body = $('panel-body');
  body.replaceChildren();
  const stationId = s[0];
  const isFav = state.favorites.includes(stationId);
  const star = el('button', { class: 'star', type: 'button', 'aria-pressed': String(isFav), 'aria-label': isFav ? 'Favorit entfernen' : 'Als Favorit speichern' }, isFav ? '★' : '☆');
  star.addEventListener('click', () => toggleFavorite(stationId, index));
  body.append(el('h2', {}, star, ' ', s[1]));
  const share = el('button', { class: 'chip', type: 'button' }, 'Link kopieren');
  share.addEventListener('click', () => copyCurrentLink(share));
  const board = el('button', { class: 'chip', type: 'button' }, 'Als Tafel öffnen');
  board.addEventListener('click', () => openBoard(index));
  // Fußweg zur Haltestelle in Google Maps (Startpunkt wählt Google Maps selbst, die App schickt keinen Standort mit)
  const walk = el('a', { class: 'chip', href: `https://www.google.com/maps/dir/?api=1&destination=${s[2]},${s[3]}&travelmode=walking`, target: '_blank', rel: 'noopener' }, '🚶 Hinlaufen');
  walk.title = 'Fußweg in Google Maps öffnen';
  // Nebenaktionen klein und unauffällig, die Abfahrten sind die Hauptsache
  for (const b of [share, board]) b.className = 'ghost';
  walk.className = 'ghost';
  board.textContent = '▦ Tafel';
  share.textContent = '🔗 Link';
  body.append(el('div', { class: 'actions' }, board, walk, share));
  body.append(stationRouteBox(index));
  // Zusatzinfos eingeklappt unter den Abfahrten
  const more = el('details', { class: 'more' }, el('summary', {}, 'Mehr zur Haltestelle'));
  const near = nearbyStations(index);
  if (near.length) {
    const row = el('div', { class: 'chips' }, el('span', { class: 'sub' }, 'Umsteigen in der Nähe:'));
    for (const n of near) {
      const b = el('button', { class: 'chip', type: 'button', title: `etwa ${n.m} m Fußweg` }, `🚶 ${state.stops[n.i][1]} · ${n.min} Min.`);
      b.addEventListener('click', () => openStation(n.i));
      row.append(b);
    }
    more.append(row);
  }
  const members = [index, ...(state.children.get(index) || [])];
  const yes = members.filter((m) => state.stops[m][7] === 1).length;
  const no = members.filter((m) => state.stops[m][7] === 2).length;
  body.append(el('div', { class: 'sub' }, `Abfahrten ab ${hhmm(state.sim)}, ${liveNote()}${kvvUsed ? ` · Live-Quelle: ${kvvUsed}` : ''}`));
  more.append(el('div', { class: 'sub' }, yes + no > 0 ? `♿ Stufenfreiheit laut Feed: ${yes} Steig${yes === 1 ? '' : 'e'} ja, ${no} nein, übrige ohne Angabe` : '♿ Stufenfreiheit: keine Angabe im Feed'));

  const platforms = [...new Set(list.map((d) => d.platform).filter(Boolean))].sort();
  if (platforms.length > 1) {
    const chips = el('div', { class: 'chips' });
    const mk = (label, value) => {
      const b = el('button', { class: 'chip', type: 'button', 'aria-pressed': String(platformFilter === value) }, label);
      b.addEventListener('click', () => { platformFilter = value; renderStation(); });
      return b;
    };
    chips.append(mk('Alle', null));
    for (const p of platforms) chips.append(mk(`Steig ${p}`, p));
    body.append(chips);
  }

  // Nach erwarteter Abfahrt sortieren (wie die Anzeiger am Bahnsteig): eine stark verspätete Bahn rutscht nach hinten
  const expected = (d) => { const r = rtOf(d.trip); return d.t + (r.canceled ? 0 : r.delay || 0); };
  const shown = list.filter((d) => (!platformFilter || d.platform === platformFilter) && flagsOk(d.flags))
    .map((d) => [expected(d), d]).sort((x, y) => x[0] - y[0]).map((x) => x[1]).slice(0, 40);
  // Frühere Fahrten (nur heute und nur, wenn die Abfahrten ab jetzt gezeigt werden)
  const startSec = Math.floor(state.sim - base);
  const live = Math.abs(state.sim - wallNow()) < 120;
  if (past.index !== index || past.ymd !== ymdOf(state.sim)) past = { index, ymd: ymdOf(state.sim), from: startSec, rows: [], rt: new Map(), loading: false };
  if (live && past.from > 0) {
    const earlier = el('button', { class: 'ghost earlier', type: 'button' }, past.loading ? 'Lade …' : past.rows.length ? '↑ Noch eine Stunde früher' : '↑ Frühere Fahrten');
    earlier.addEventListener('click', () => { earlier.textContent = 'Lade …'; loadEarlier(index, startSec); });
    body.append(earlier);
  }
  const pastShown = live ? past.rows.filter((d) => (!platformFilter || d.platform === platformFilter) && flagsOk(d.flags)) : [];
  if (pastShown.length) {
    const ptable = el('table', { class: 'past' });
    for (const d of pastShown) {
      const r = pastRtOf(d.trip);
      const style = routeStyle([d.line, d.type, d.color, d.textColor]);
      const status = r.canceled ? 'fiel aus' : r.delay === undefined || r.delay === null ? 'keine Ist-Zeit' : d.t + r.delay > startSec ? 'kommt noch' : 'abgefahren';
      ptable.append(el('tr', {},
        el('td', { class: 't' }, depTime(d, r)),
        el('td', {}, pill(d.line, style, () => openLine(d.line)), ' ', cleanHeadsign(d.line, d.headsign), accessible(d.flags) ? ' ♿' : ''),
        el('td', { class: 'r' }, platformLabel(d.trip, d.stop, d.platform, d.type, true), status)));
    }
    body.append(ptable);
    body.append(el('div', { class: 'sub pastnote' }, 'Ist-Zeiten liefern KVV und MobiData BW nur für etwa die letzten 2 Stunden. „keine Ist-Zeit“ heißt: nicht mehr bekannt oder ohne Live-Daten gefahren.'));
    body.append(el('div', { class: 'nowline' }, `Jetzt, ${hhmm(state.sim)}`));
  }
  if (!shown.length) {
    body.append(el('div', { class: 'empty' }, 'Keine Abfahrten in den nächsten Stunden.'));
  } else {
    const table = el('table');
    for (const d of shown) {
      const style = routeStyle([d.line, d.type, d.color, d.textColor]);
      table.append(el('tr', {},
        el('td', { class: 't' }, depTime(d)),
        el('td', {}, pill(d.line, style, () => openLine(d.line)), ' ', cleanHeadsign(d.line, d.headsign), unitsBadge(d.trip), isDetour(d.headsign) ? ' ⚠' : '', accessible(d.flags) ? ' ♿' : ''),
        el('td', { class: 'r' }, platformLabel(d.trip, d.stop, d.platform, d.type, true), depWhen(d, base, state.sim), ' ',
          bellButton({ key: alarmKey('dep', d.trip, index), kind: 'dep', trip: d.trip, stopId: s[0], stopName: s[1], line: d.line, dest: cleanHeadsign(d.line, d.headsign), planned: toUnix(base + d.t) }))));
    }
    body.append(table);
    // Pünktlichkeit der Linien an dieser Haltestelle (aus der laufenden Statistik)
    const lines = [...new Set(shown.map((d) => d.line))];
    const punct = el('div', { class: 'block punct' });
    more.append(punct);
    // Pünktlichkeit an genau dieser Haltestelle (gemessene Abfahrten der letzten Tage)
    if (state.rtBase) {
      rtGet(`/api/stats?station=${encodeURIComponent(stationId)}`).then((h) => {
        if (!h || !(h.deps >= 20) || state.station !== index) return; // erst ab 20 gemessenen Abfahrten aussagekräftig
        punct.prepend(el('div', { class: 'bh' }, 'Pünktlichkeit an dieser Haltestelle'),
          el('div', { class: 'prow' }, `Ø ${fmtDelayExact(h.avg)} · ${h.latePct} % ab 3 Min. zu spät · ${h.deps} gemessene Abfahrten an ${h.days} Tag${h.days === 1 ? '' : 'en'}`));
      }).catch(() => {});
    }
    lineStats().then((st) => {
      if (!st || state.station !== index) return;
      const by = new Map(st.lines.map((l) => [l.line, l]));
      const rowsP = lines.map((l) => by.get(l)).filter(Boolean).slice(0, 8);
      if (!rowsP.length) return;
      punct.append(el('div', { class: 'bh' }, 'Pünktlichkeit der Linien hier', el('span', { class: 'sub' }, ` · ${st.days} Tag${st.days === 1 ? '' : 'e'} Live-Daten`)));
      for (const l of rowsP) {
        const style = routeStyle([l.line, l.type, '', '']);
        const ownColor = shown.find((d) => d.line === l.line);
        punct.append(el('div', { class: 'prow' }, pill(l.line, ownColor ? routeStyle([ownColor.line, ownColor.type, ownColor.color, ownColor.textColor]) : style),
          ` Ø ${fmtDelayExact(l.avg)} · ${l.latePct} % ab 3 Min. zu spät${l.canceled ? ` · ${l.canceled} Ausfälle` : ''}`));
      }
    });
  }
  body.append(more);
  showPanel();
}

// ---------- Start und Ziel: Station oder Punkt (Adresse, Standort) ----------

const mkStation = (i) => ({ index: i, name: state.stops[i][1], lat: state.stops[i][2], lon: state.stops[i][3] });
const specParams = (prefix, r) => (r.point
  ? { [`${prefix}Lat`]: r.lat.toFixed(5), [`${prefix}Lon`]: r.lon.toFixed(5) }
  : { [prefix]: r.index });
const specToLink = (r) => (r.point ? `p:${r.lat.toFixed(5)},${r.lon.toFixed(5)}` : state.stops[r.index][0]);
function specFromLink(txt) {
  if (!txt) return null;
  if (txt.startsWith('p:')) {
    const [la, lo] = txt.slice(2).split(',').map(Number);
    return Number.isFinite(la) && Number.isFinite(lo) ? { point: true, name: 'Gewählter Punkt', lat: la, lon: lo } : null;
  }
  const i = state.stops.findIndex((x) => x[0] === txt);
  return i >= 0 ? mkStation(i) : null;
}
const accParam = () => (state.routeAcc ? { acc: 1 } : {});
const specToSaved = (r) => (r.point ? { lat: r.lat, lon: r.lon, name: r.name } : state.stops[r.index][0]);
function specFromSaved(v) {
  if (typeof v === 'string') return specFromLink(v);
  return v && Number.isFinite(v.lat) && Number.isFinite(v.lon) ? { point: true, name: v.name || 'Adresse', lat: v.lat, lon: v.lon } : null;
}

// Adresssuche ueber Nominatim (OpenStreetMap). Nur auf Klick, hoechstens eine Anfrage pro Aktion.
async function geocode(q) {
  const [s0, w, n, e] = state.meta.bbox;
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', q);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '5');
  url.searchParams.set('countrycodes', 'de');
  url.searchParams.set('accept-language', 'de');
  url.searchParams.set('viewbox', `${w - 0.1},${n + 0.1},${e + 0.1},${s0 - 0.1}`);
  url.searchParams.set('bounded', '1');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Nominatim: HTTP ${res.status}`);
  const rows = await res.json();
  return rows.map((r) => ({ name: r.display_name.split(', ').slice(0, 4).join(', '), lat: Number(r.lat), lon: Number(r.lon) }));
}

// ---------- Favoriten, Naehe, Linien ----------

async function copyCurrentLink(btn) {
  writeHash();
  const url = location.href;
  try {
    await navigator.clipboard.writeText(url);
    btn.textContent = 'Kopiert';
  } catch {
    btn.replaceWith(el('input', { class: 'urlbox', value: url, readonly: 'readonly', 'aria-label': 'Link' }));
  }
}

// Mein Weg: eine gespeicherte Strecke (Haltestellen-IDs, stabil ueber Fahrplanwechsel)
function getMyRoute() {
  const saved = load('strab.myroute', null);
  if (!saved) return null;
  const f = specFromSaved(saved.from);
  const t = specFromSaved(saved.to);
  return f && t ? { from: f, to: t } : null;
}

function toggleFavorite(stationId, index) {
  const i = state.favorites.indexOf(stationId);
  if (i >= 0) state.favorites.splice(i, 1); else state.favorites.push(stationId);
  save('strab.favorites', state.favorites);
  if (state.station === index) renderStation();
  syncNative();
}

// Android-App: Favoriten und ihre Linien ans Widget und an die Störungsmeldungen geben
async function syncNative() {
  const nat = window.StrabNative;
  if (!nat || !state.stops) return;
  const byId = new Map(state.stops.map((st, i) => [st[0], i]));
  const favs = state.favorites.filter((id) => byId.has(id)).map((id) => ({ id, name: state.stops[byId.get(id)][1] }));
  // Favoriten sofort ans Widget geben, die Linien (für Störungsmeldungen) folgen, sobald berechnet
  // '' = Linien unverändert lassen
  try { nat.setFavorites(JSON.stringify(favs), '', state.rtBase || ''); } catch (e) { console.warn(e); }
  const lines = new Set();
  for (const f of favs.slice(0, 8)) for (const d of await departuresFor(byId.get(f.id), 120)) lines.add(d.line);
  try { nat.setFavorites(JSON.stringify(favs), JSON.stringify([...lines]), state.rtBase || ''); } catch (e) { console.warn(e); }
}

function departuresFor(index, limit) {
  const ymd = ymdOf(state.sim);
  return api('/api/departures', { station: index, date: ymd, from: Math.floor(state.sim - dayStart(ymd)), limit }).catch(() => []);
}

function stationBlock(index, allDeps, extra) {
  const deps = allDeps.filter((d) => flagsOk(d.flags));
  const s = state.stops[index];
  const link = el('a', { class: 'stop', role: 'button', tabindex: '0' }, s[1]);
  const open = () => openStation(index);
  link.addEventListener('click', open);
  link.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });
  const block = el('div', { class: 'block' }, el('div', { class: 'bh' }, link, extra ? el('span', { class: 'sub' }, ` ${extra}`) : ''));
  if (!deps.length) block.append(el('div', { class: 'empty' }, 'Keine Abfahrten in den nächsten Stunden.'));
  else {
    const table = el('table');
    const base = dayStart(ymdOf(state.sim));
    for (const d of deps) {
      table.append(el('tr', {}, el('td', { class: 't' }, depTime(d)),
        el('td', {}, pill(d.line, routeStyle([d.line, d.type, d.color, d.textColor]), () => openLine(d.line)), ' ', cleanHeadsign(d.line, d.headsign), unitsBadge(d.trip), isDetour(d.headsign) ? ' ⚠' : '', accessible(d.flags) ? ' ♿' : ''),
        el('td', { class: 'r' }, depWhen(d, base, state.sim))));
    }
    block.append(table);
  }
  return block;
}

function startList(mode) {
  state.selected = null;
  state.station = null;
  state.list = mode;
  clearInterval(stationTimer);
  refreshPanel();
  if (mode !== 'lines') stationTimer = setInterval(refreshPanel, 15000);
  showPanel();
}

async function renderFavs() {
  const idxById = new Map(state.stops.map((s2, i) => [s2[0], i]));
  const items = state.favorites.map((id) => idxById.get(id)).filter((i) => i !== undefined);
  const mine = getMyRoute();
  const groups = getGroups();
  const ymd = ymdOf(state.sim);
  const hour = Math.floor((state.sim - dayStart(ymd)) / 3600);
  const dir = state.myReverse || (hour >= 12 ? 'back' : 'there');
  const [A, B] = mine ? (dir === 'back' ? [mine.to, mine.from] : [mine.from, mine.to]) : [null, null];
  const groupIdx = groups.map((g) => g.stops.map((id) => idxById.get(id)).filter((i) => i !== undefined));
  const [results, myJourneys, groupResults] = await Promise.all([
    Promise.all(items.map((i) => departuresFor(i, 3))),
    mine ? api('/api/plan', { ...specParams('from', A), ...specParams('to', B), date: ymd, t: Math.floor(state.sim - dayStart(ymd)) }).catch(() => []) : Promise.resolve([]),
    Promise.all(groupIdx.map((list) => Promise.all(list.map((i) => departuresFor(i, 6))))),
  ]);
  if (state.list !== 'favs') return;
  const body = $('panel-body');
  body.replaceChildren(el('h2', {}, '★ Favoriten'), el('div', { class: 'sub' }, 'Nächste Abfahrten nach Fahrplan (Soll)'));
  if (mine) {
    const open = el('a', { class: 'stop', role: 'button', tabindex: '0' }, `${dir === 'back' ? 'Rückweg' : 'Hinweg'}: ${A.name} → ${B.name}`);
    const go = () => { state.route = { from: A, to: B }; openRoute(true); };
    open.addEventListener('click', go);
    open.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
    const flip = el('button', { class: 'chip', type: 'button' }, '⇄ umkehren');
    flip.addEventListener('click', () => { state.myReverse = dir === 'back' ? 'there' : 'back'; renderFavs(); });
    const blk = el('div', { class: 'block' }, el('div', { class: 'bh' }, open, ' ', flip));
    if (!state.myReverse) blk.append(el('div', { class: 'sub' }, 'Richtung automatisch nach Tageszeit (vor 12 Uhr Hinweg, danach Rückweg)'));
    if (!myJourneys.length) blk.append(el('div', { class: 'empty' }, 'Keine Verbindung in den nächsten Stunden.'));
    for (const j of myJourneys.slice().sort((a, b) => a.dep - b.dep).slice(0, 3)) {
      const row = el('div', { class: 'leg' }, el('b', {}, `${hhmm(j.start)} → ${hhmm(j.arr)}`), ' ');
      for (const leg of j.legs) if (leg.type === 'ride') row.append(pill(leg.line, routeStyle([leg.line, leg.routeType, leg.color, leg.textColor])), ' ');
      row.append(el('span', { class: 'sub' }, `${j.transfers === 0 ? 'direkt' : `${j.transfers} Umstieg${j.transfers > 1 ? 'e' : ''}`}`));
      blk.append(row);
    }
    body.append(blk);
  }

  // Gruppen: mehrere Haltestellen als ein Favorit, Abfahrten nach Zeit gemischt
  const base = dayStart(ymd);
  groups.forEach((g, gi) => {
    const merged = [];
    groupIdx[gi].forEach((stationIdx, k) => {
      for (const d of groupResults[gi][k]) if (flagsOk(d.flags)) merged.push({ ...d, station: state.stops[stationIdx][1] });
    });
    merged.sort((a, b) => a.t - b.t);
    const edit = el('button', { class: 'chip', type: 'button' }, 'bearbeiten');
    edit.addEventListener('click', () => openGroupEditor(gi));
    const blk = el('div', { class: 'block' }, el('div', { class: 'bh' }, `📍 ${g.name} `, edit), el('div', { class: 'sub' }, groupIdx[gi].map((i) => state.stops[i][1]).join(' · ')));
    if (!merged.length) blk.append(el('div', { class: 'empty' }, 'Keine Abfahrten in den nächsten Stunden.'));
    else {
      const table = el('table');
      for (const d of merged.slice(0, 6)) {
          table.append(el('tr', {}, el('td', { class: 't' }, depTime(d)),
          el('td', {}, pill(d.line, routeStyle([d.line, d.type, d.color, d.textColor]), () => openLine(d.line)), ' ', cleanHeadsign(d.line, d.headsign), unitsBadge(d.trip), isDetour(d.headsign) ? ' ⚠' : '', accessible(d.flags) ? ' ♿' : '', el('div', { class: 'sub' }, d.station)),
          el('td', { class: 'r' }, depWhen(d, base, state.sim))));
      }
      blk.append(table);
    }
    body.append(blk);
  });
  const add = el('button', { class: 'chip', type: 'button' }, '＋ Gruppe anlegen');
  add.addEventListener('click', () => openGroupEditor(null));
  body.append(el('div', { class: 'chips' }, add));

  if (!items.length && !mine && !groups.length) body.append(el('div', { class: 'empty' }, 'Noch keine Favoriten. Haltestelle öffnen und den Stern antippen.'));
  items.forEach((i, n) => body.append(stationBlock(i, results[n])));
  showPanel();
}

function distanceM(lat1, lon1, lat2, lon2) {
  const kx = Math.cos(((lat1 + lat2) / 2) * Math.PI / 180) * 111320;
  return Math.hypot((lon2 - lon1) * kx, (lat2 - lat1) * 110540);
}

function locateMe() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Standort wird vom Browser nicht unterstützt'));
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      () => reject(new Error('Standort nicht verfügbar oder nicht erlaubt')),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 },
    );
  });
}

async function renderNearby() {
  const body = $('panel-body');
  if (!state.here) {
    body.replaceChildren(el('h2', {}, '◎ In der Nähe'), el('div', { class: 'sub' }, 'Standort wird ermittelt …'));
    showPanel();
    try {
      state.here = await locateMe();
      map.setView([state.here.lat, state.here.lon], Math.max(map.getZoom(), 15));
    } catch (e) {
      if (state.list === 'nearby') body.replaceChildren(el('h2', {}, '◎ In der Nähe'), el('div', { class: 'empty' }, e.message));
      return;
    }
  }
  const near = state.stations
    .map((s) => ({ s, d: distanceM(state.here.lat, state.here.lon, s.lat, s.lon) }))
    .filter((x) => x.d <= 1500)
    .sort((a, b) => a.d - b.d)
    .slice(0, 6);
  const results = await Promise.all(near.map((x) => departuresFor(x.s.index, 2)));
  if (state.list !== 'nearby') return;
  body.replaceChildren(el('h2', {}, '◎ In der Nähe'), el('div', { class: 'sub' }, 'Haltestellen bis 1,5 km, Abfahrten nach Fahrplan (Soll)'));
  if (!near.length) body.append(el('div', { class: 'empty' }, 'Keine Haltestelle im Umkreis von 1,5 km.'));
  near.forEach((x, n) => body.append(stationBlock(x.s.index, results[n], `${Math.round(x.d / 10) * 10} m`)));
  showPanel();
}

function renderLines() {
  if (state.list !== 'lines') return;
  const found = new Map();
  for (const trip of state.trips) {
    const route = state.meta.routes[state.patterns.get(trip.pid).r];
    if (!found.has(route[0])) found.set(route[0], route);
  }
  const order = { tram: 0, rail: 1, fern: 2, bus: 3, other: 4 };
  const lines = [...found.values()].sort((a, b) => order[groupOf(a[1])] - order[groupOf(b[1])] || a[0].localeCompare(b[0], 'de', { numeric: true }));
  const body = $('panel-body');
  body.replaceChildren(el('h2', {}, 'Linien'), el('div', { class: 'sub' }, 'Antippen blendet eine Linie ein oder aus (gespeichert in diesem Browser)'));
  const actions = el('div', { class: 'chips' });
  const all = el('button', { class: 'chip', type: 'button' }, 'Alle an');
  all.addEventListener('click', () => { state.hiddenLines.clear(); save('strab.hiddenLines', []); renderLines(); });
  const none = el('button', { class: 'chip', type: 'button' }, 'Alle aus');
  none.addEventListener('click', () => { lines.forEach((r) => state.hiddenLines.add(r[0])); save('strab.hiddenLines', [...state.hiddenLines]); renderLines(); });
  actions.append(all, none);
  body.append(actions);
  const grid = el('div', { class: 'linegrid' });
  for (const route of lines) {
    const on = !state.hiddenLines.has(route[0]);
    const b = el('button', { class: 'linebtn', type: 'button', 'aria-pressed': String(on), 'aria-label': `Linie ${route[0]} ${on ? 'ausblenden' : 'einblenden'}` });
    b.append(pill(route[0], routeStyle(route)));
    b.addEventListener('click', () => {
      if (on) state.hiddenLines.add(route[0]); else state.hiddenLines.delete(route[0]);
      save('strab.hiddenLines', [...state.hiddenLines]);
      renderLines();
    });
    grid.append(b);
  }
  if (!lines.length) grid.append(el('div', { class: 'empty' }, 'Gerade keine Linien im Kartenausschnitt.'));
  body.append(grid);
  showPanel();
}

$('btn-favs').addEventListener('click', () => (state.list === 'favs' ? closePanel() : startList('favs')));
$('btn-nearby').addEventListener('click', () => { state.here = null; startList('nearby'); });
function openLinesPanel() {
  state.selected = null;
  state.station = null;
  state.follow = null;
  clearInterval(stationTimer);
  state.list = 'lines';
  renderLines();
}
$('btn-lines').addEventListener('click', () => (state.list === 'lines' ? closePanel() : openLinesPanel()));

// Nachtverkehr: springt auf 01:30 der kommenden Nacht und zeigt, welche Linien dann fahren
$('night').addEventListener('click', () => {
  const ymd = ymdOf(state.sim);
  const sod = state.sim - dayStart(ymd);
  const day = sod < 5 * 3600 ? ymd : ymdOf(state.sim + 86400);
  state.sim = dayStart(day) + 90 * 60;
  state.window = null;
  openLinesPanel();
});

// Zeitleiste: Schieber fuer die Uhrzeit des angezeigten Tages
let tlDragging = false;
const tl = $('tl');
tl.addEventListener('pointerdown', () => { tlDragging = true; });
for (const ev of ['pointerup', 'pointercancel', 'blur', 'change']) tl.addEventListener(ev, () => { tlDragging = false; });
tl.addEventListener('input', (e) => {
  state.sim = dayStart(ymdOf(state.sim)) + Number(e.target.value) * 60;
  state.window = null;
});

// ---------- Takt-Karte und Erreichbarkeit ----------

async function loadTakt() {
  const ymd = ymdOf(state.sim);
  const hour = Math.floor((state.sim - dayStart(ymd)) / 3600);
  const key = `${ymd}|${hour}`;
  if (state.takt.key === key || state.takt.loading) return;
  state.takt.loading = true;
  try {
    state.takt.data = new Map(await api('/api/frequency', { date: ymd, t0: hour * 3600, t1: hour * 3600 + 3600 }));
    state.takt.key = key;
  } catch (e) {
    console.error(e);
  } finally {
    state.takt.loading = false;
  }
  updateLegend();
}

$('takt').addEventListener('change', (e) => {
  state.takt.on = e.target.checked;
  if (state.takt.on) { state.reach = null; state.takt.key = null; loadTakt(); }
  updateLegend();
});

async function showReach(index, max) {
  const ymd = ymdOf(state.sim);
  let items = [];
  try {
    items = await api('/api/reach', { station: index, date: ymd, t: Math.floor(state.sim - dayStart(ymd)), max });
  } catch (e) {
    console.error(e);
    return;
  }
  state.takt.on = false;
  $('takt').checked = false;
  state.reach = { center: index, max, items };
  updateLegend();
  const pts = [[state.stops[index][2], state.stops[index][3]], ...items.map(([g]) => [state.stops[g][2], state.stops[g][3]])];
  map.fitBounds(L.latLngBounds(pts), { padding: [50, 50], maxZoom: 14 });
  if (state.station === index) renderStation();
}

function updateLegend() {
  const box = $('legend');
  box.replaceChildren();
  const dot = (color) => { const d = el('i', { class: 'dot' }); d.style.background = color; return d; };
  if (state.takt.on) {
    const hour = state.takt.key ? Number(state.takt.key.split('|')[1]) : Math.floor((state.sim - dayStart(ymdOf(state.sim))) / 3600);
    box.append(el('b', {}, `Abfahrten pro Stunde, ${pad(hour)}–${pad((hour + 1) % 24)} Uhr`), ' ',
      dot(TAKT_COLORS[0]), '12+ ', dot(TAKT_COLORS[1]), '6–11 ', dot(TAKT_COLORS[2]), '3–5 ', dot(TAKT_COLORS[3]), '1–2 ', dot(TAKT_COLORS[4]), 'keine');
    box.hidden = false;
  } else if (state.reach) {
    const r = state.reach;
    const off = el('button', { type: 'button', class: 'chip' }, 'Aus');
    off.addEventListener('click', () => { state.reach = null; updateLegend(); if (state.station !== null) renderStation(); });
    box.append(el('b', {}, `Erreichbar in ${r.max} min ab ${state.stops[r.center][1]}`), ' ', dot(reachColor(0.1)), 'nah ', dot(reachColor(0.55)), 'mittel ', dot(reachColor(1)), 'am Limit ', off);
    box.hidden = false;
  } else {
    box.hidden = true;
  }
}

const TAKT_COLORS = ['#0b7a3b', '#4caf50', '#fbc02d', '#fb8c00', '#9e9e9e'];
const TAKT_RADIUS = [8, 6.5, 5.5, 4.5, 3];
const taktTier = (c) => (c >= 12 ? 0 : c >= 6 ? 1 : c >= 3 ? 2 : c >= 1 ? 3 : 4);
const reachColor = (f) => `hsl(${Math.round(130 - 120 * Math.min(1, Math.max(0, f)))} 75% 45%)`;

function inView(lat, lon, b) {
  return lat >= b.getSouth() && lat <= b.getNorth() && lon >= b.getWest() && lon <= b.getEast();
}

function drawTakt(zoom) {
  const b = map.getBounds();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.font = 'bold 10px system-ui, sans-serif';
  for (const s of state.stations) {
    if (!inView(s.lat, s.lon, b)) continue;
    const c = state.takt.data.get(s.index) || 0;
    const tier = taktTier(c);
    if (tier === 4 && zoom < 13) continue;
    const p = map.latLngToContainerPoint([s.lat, s.lon]);
    ctx.beginPath();
    ctx.arc(p.x, p.y, TAKT_RADIUS[tier] + (zoom >= 14 ? 2 : 0), 0, Math.PI * 2);
    ctx.fillStyle = TAKT_COLORS[tier];
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    if (zoom >= 15 && c > 0) {
      ctx.fillStyle = '#fff';
      ctx.fillText(String(c), p.x, p.y + 0.5);
    }
  }
  ctx.textAlign = 'start';
  ctx.textBaseline = 'alphabetic';
}

function drawReach(zoom) {
  const r = state.reach;
  const b = map.getBounds();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.font = 'bold 10px system-ui, sans-serif';
  for (const [g, min] of r.items) {
    const st = state.stops[g];
    if (!inView(st[2], st[3], b)) continue;
    const p = map.latLngToContainerPoint([st[2], st[3]]);
    ctx.beginPath();
    ctx.arc(p.x, p.y, zoom >= 14 ? 9 : 5.5, 0, Math.PI * 2);
    ctx.fillStyle = reachColor(min / r.max);
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    if (zoom >= 14) {
      ctx.fillStyle = '#fff';
      ctx.fillText(String(min), p.x, p.y + 0.5);
    }
  }
  const c = state.stops[r.center];
  const p = map.latLngToContainerPoint([c[2], c[3]]);
  ctx.beginPath();
  ctx.arc(p.x, p.y, 11, 0, Math.PI * 2);
  ctx.fillStyle = '#1a73e8';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#fff';
  ctx.stroke();
  ctx.textAlign = 'start';
  ctx.textBaseline = 'alphabetic';
}

// ---------- Vollbild-Tafel ----------

let boardTimer = null;
let wakeLock = null;
let boardCountdown = 0;
let boardSeq = 0;
let boardUi = { adding: false, qr: false, more: false };

async function openBoard(stations) {
  closePanel();
  state.board = (Array.isArray(stations) ? stations : [stations]).slice(0, 6);
  boardUi = { adding: false, qr: false, more: false };
  $('board').hidden = false;
  document.body.classList.add('board-open');
  writeHash();
  clearInterval(boardTimer);
  await renderBoard();
  boardTimer = setInterval(boardTick, 1000);
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* nicht verfuegbar oder verweigert */ }
}

// Escape schließt die Tafel (Tastatur, Fernbedienung am Fernseher)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.board) closeBoard(); });

function closeBoard() {
  clearInterval(boardTimer);
  state.board = null;
  boardSeq++;
  $('board').hidden = true;
  document.body.classList.remove('board-open');
  try { if (wakeLock) wakeLock.release(); } catch { /* egal */ }
  wakeLock = null;
  writeHash();
}

function boardTick() {
  const clock = document.getElementById('bclock');
  if (clock) clock.textContent = hhmmss(wallNow());
  if (++boardCountdown >= 10) { boardCountdown = 0; renderBoard(); }
}

function qrElement(url) {
  if (typeof qrcode !== 'function') return null;
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const doc = new DOMParser().parseFromString(qr.createSvgTag(4, 2), 'image/svg+xml');
  const svg = document.importNode(doc.documentElement, true);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  return svg;
}

async function renderBoard() {
  const stations = state.board;
  if (!stations || !stations.length) return;
  const mySeq = ++boardSeq;
  const now = wallNow();
  const ymd = ymdOf(now);
  const per = stations.length === 1 ? 14 : stations.length === 2 ? 10 : 7;
  const data = await Promise.all(stations.map((i) => api('/api/departures', { station: i, date: ymd, from: Math.floor(now - dayStart(ymd)), limit: per }).catch(() => [])));
  if (mySeq !== boardSeq || state.board !== stations) return;
  const base = dayStart(ymd);
  const view = $('board');
  view.replaceChildren();

  const mk = (label, fn) => { const b = el('button', { type: 'button', class: 'chip' }, label); b.addEventListener('click', fn); return b; };
  const back = mk('← Zur Karte', closeBoard);
  back.className = 'chip go';
  const buttons = el('div', { class: 'bbtns' }, back,
    mk('＋ Haltestelle', () => { boardUi.adding = !boardUi.adding; renderBoard(); }),
    mk(boardUi.more ? 'Weniger' : 'Mehr …', () => { boardUi.more = !boardUi.more; renderBoard(); }));
  if (boardUi.more || boardUi.qr) buttons.append(
    mk('QR-Code', () => { writeHash(); boardUi.qr = !boardUi.qr; renderBoard(); }),
    mk('Vollbild', () => { try { document.documentElement.requestFullscreen(); } catch { /* nicht erlaubt */ } }));
  view.append(el('div', { class: 'bhead' }, el('div', { class: 'bname' }, stations.map((i) => state.stops[i][1]).join(' · ')), el('div', { class: 'bclock', id: 'bclock' }, hhmmss(now)), buttons));

  if (boardUi.adding) {
    view.append(el('div', { class: 'badd' }, suggestField('Haltestelle hinzufügen', null, (r) => {
      if (!r) return;
      if (!stations.includes(r.index) && stations.length < 6) stations.push(r.index);
      boardUi.adding = false;
      writeHash();
      renderBoard();
    }, { stationsOnly: true })));
  }
  if (boardUi.qr) {
    const qr = qrElement(location.href);
    view.append(el('div', { class: 'bqr' }, qr ? el('div', { class: 'qrbox' }, qr) : el('div', { class: 'empty' }, 'QR-Code nicht verfügbar'),
      el('div', { class: 'sub' }, 'Mit dem Handy scannen, um diese Tafel zu öffnen.'), el('div', { class: 'sub urltext' }, location.href)));
  }

  const cols = el('div', { class: stations.length > 1 ? 'bcols multi' : 'bcols' });
  stations.forEach((idx, n) => {
    const col = el('div', { class: 'bcol' });
    if (stations.length > 1) {
      const rm = el('button', { type: 'button', class: 'chip', 'aria-label': 'Haltestelle entfernen' }, '✕');
      rm.addEventListener('click', () => { stations.splice(n, 1); writeHash(); renderBoard(); });
      col.append(el('div', { class: 'bsub' }, state.stops[idx][1], ' ', rm));
    }
    const rows = el('div', { class: 'brows' });
    const exp = (d) => { const r = rtOf(d.trip); return d.t + (r.canceled ? 0 : r.delay || 0); };
    const list = data[n].filter((d) => flagsOk(d.flags)).map((d) => [exp(d), d]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
    if (!list.length) rows.append(el('div', { class: 'empty' }, 'Keine Abfahrten in den nächsten Stunden.'));
    for (const d of list) {
      rows.append(el('div', { class: 'brow' },
        el('span', { class: 'bt' }, boardTime(d)),
        pill(d.line, routeStyle([d.line, d.type, d.color, d.textColor])),
        el('span', { class: 'bh2' }, cleanHeadsign(d.line, d.headsign), unitsBadge(d.trip), isDetour(d.headsign) ? ' ⚠' : '', accessible(d.flags) ? ' ♿' : ''),
        el('span', { class: 'bp' }, platformLabel(d.trip, d.stop, d.platform, d.type)),
        el('span', { class: 'bm' }, depWhen(d, base, now, ''))));
    }
    col.append(rows);
    cols.append(col);
  });
  view.append(cols, el('div', { class: 'bnote sub' }, `Zeiten ${liveNote()}. Daten: ${state.attribution || 'KVV (CC0)'}.`));
}

// ---------- Linienansicht ----------

function boundsOfStops(idxs) {
  const pts = idxs.map((i) => [state.stops[i][2], state.stops[i][3]]);
  return L.latLngBounds(pts);
}

async function openLine(name) {
  let dirs = [];
  try { dirs = await api('/api/line', { name }); } catch (e) { console.error(e); }
  state.selected = null;
  state.station = null;
  state.follow = null;
  state.journey = null;
  clearInterval(stationTimer);
  state.list = 'line';
  state.lineView = { name, dirs, active: 0 };
  renderLine();
  if (dirs[0]) map.fitBounds(boundsOfStops(dirs[0].stops), { padding: [40, 40], maxZoom: 15 });
}

function renderLine() {
  const lv = state.lineView;
  if (!lv) return;
  const body = $('panel-body');
  body.replaceChildren();
  if (!lv.dirs.length) {
    body.append(el('h2', {}, `Linie ${lv.name}`), el('div', { class: 'empty' }, 'Kein Verlauf im Kartengebiet gefunden.'));
    showPanel();
    return;
  }
  const route = state.meta.routes[lv.dirs[0].route];
  body.append(el('h2', {}, pill(route[0], routeStyle(route)), ' ', `Linie ${lv.name}`));
  body.append(el('div', { class: 'sub' }, 'Verlauf im Kartengebiet, Richtung wählen'));
  const chips = el('div', { class: 'chips' });
  lv.dirs.forEach((d, i) => {
    const b = el('button', { class: 'chip', type: 'button', 'aria-pressed': String(i === lv.active) }, `Richtung ${cleanHeadsign(lv.name, d.headsign) || '?'}`);
    b.addEventListener('click', () => { lv.active = i; renderLine(); map.fitBounds(boundsOfStops(d.stops), { padding: [40, 40], maxZoom: 15 }); });
    chips.append(b);
  });
  body.append(chips);
  const table = el('table');
  for (const si of lv.dirs[lv.active].stops) {
    const s2 = state.stops[si];
    const link = el('a', { class: 'stop', role: 'button', tabindex: '0' }, s2[1]);
    const open = () => openStation(s2[4] >= 0 ? s2[4] : si);
    link.addEventListener('click', open);
    link.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });
    table.append(el('tr', {}, el('td', {}, link), el('td', { class: 'r' }, s2[5] ? `Steig ${s2[5]}` : '')));
  }
  body.append(table);
  showPanel();
}

// ---------- Verbindungssuche ----------

function suggestField(label, initial, onPick, opts = {}) {
  const wrap = el('div', { class: 'sf' });
  const input = el('input', { type: 'search', placeholder: label, autocomplete: 'off', 'aria-label': label });
  if (initial) input.value = initial.name;
  const ul = el('ul', { class: 'sfl' });
  ul.hidden = true;
  let seq = 0;
  let timer = null;
  let picked = !!initial;
  const pick = (r) => { input.value = r.name; ul.hidden = true; picked = true; onPick(r); };

  const addressRow = (q) => {
    const li = el('li', { class: 'addr' }, `🔎 Adresse suchen: „${q}“`);
    li.addEventListener('click', async () => {
      ul.replaceChildren(el('li', { class: 'note' }, 'Suche Adresse …'));
      try {
        const res = await geocode(q);
        ul.replaceChildren();
        for (const r of res) {
          const li2 = el('li', {}, `📍 ${r.name}`);
          li2.addEventListener('click', () => pick({ point: true, ...r }));
          ul.append(li2);
        }
        if (!res.length) ul.append(el('li', { class: 'note' }, 'Keine Adresse im Kartengebiet gefunden'));
      } catch (e) {
        console.error(e);
        ul.replaceChildren(el('li', { class: 'note' }, 'Adresssuche hier nicht verfügbar'));
      }
    });
    return li;
  };

  input.addEventListener('input', () => {
    clearTimeout(timer);
    picked = false;
    onPick(null);
    timer = setTimeout(async () => {
      const q = input.value.trim();
      const mine = ++seq;
      if (q.length < 2) { ul.hidden = true; return; }
      let res = [];
      try { res = await api('/api/search', { q }); } catch (e) { console.error(e); }
      if (mine !== seq) return;
      ul.replaceChildren();
      for (const r of res) {
        const li = el('li', {}, r.name);
        li.addEventListener('click', () => pick(mkStation(r.index)));
        ul.append(li);
      }
      if (!opts.stationsOnly) ul.append(addressRow(q));
      ul.hidden = ul.children.length === 0;
    }, 160);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      // Enter nimmt den ersten Vorschlag (oder startet die Adresssuche, wenn es nur die gibt)
      const first = ul.hidden ? null : ul.querySelector('li:not(.note)');
      if (first) { e.preventDefault(); first.click(); }
    }
  });
  // Feld verlassen: Liste schließen, damit sie nichts verdeckt (kurz warten, sonst geht der Klick auf einen Vorschlag verloren)
  input.addEventListener('blur', () => setTimeout(() => { if (!ul.querySelector('li.note')) ul.hidden = true; }, 250));
  input.addEventListener('focus', () => { if (ul.children.length && input.value.trim().length >= 2 && !picked) ul.hidden = false; });
  wrap.append(input, ul);
  wrap.setValue = (r) => { input.value = r ? r.name : ''; ul.hidden = true; picked = !!r; };
  // Text getippt, aber nichts ausgewählt: besten Treffer nehmen (für "Suchen" ohne Auswahl)
  wrap.resolve = async () => {
    const q = input.value.trim();
    if (picked || q.length < 2) return picked;
    try {
      const res = await api('/api/search', { q });
      if (res.length) { pick(mkStation(res[0].index)); return true; }
    } catch (e) { console.error(e); }
    return false;
  };
  return wrap;
}

function openRoute(autorun = false) {
  state.selected = null;
  state.station = null;
  state.follow = null;
  state.lineView = null;
  clearInterval(stationTimer);
  state.list = 'route';
  renderRoutePanel(autorun);
}

function renderRoutePanel(autorun = false) {
  const body = $('panel-body');
  body.replaceChildren(el('h2', {}, '⇄ Verbindung'));
  const fromField = suggestField('Start (Haltestelle oder Adresse)', state.route.from, (r) => { state.route.from = r; });
  const toField = suggestField('Ziel (Haltestelle oder Adresse)', state.route.to, (r) => { state.route.to = r; });
  // Abfahrtszeit: normalerweise jetzt, bei „Alternative suchen“ aus der Begleitung die erwartete Ankunft am Umstieg
  const timeInput = el('input', { type: 'time', class: 'timebox', 'aria-label': 'Abfahrt ab', value: hhmm(state.routeAt || state.sim) });
  state.routeAt = null;
  const status = el('div', { class: 'sub' }, state.rt.active ? 'Nach Fahrplan, Live-Verspätungen werden angezeigt, ausgefallene Fahrten gemieden.' : 'Nach Fahrplan (Soll), ohne Echtzeit.');
  const results = el('div', { class: 'results' });
  const chart = el('div', { class: 'chart' });

  const here = el('button', { class: 'chip', type: 'button' }, 'Mein Standort als Start');
  here.addEventListener('click', async () => {
    try {
      state.here = await locateMe();
      state.route.from = { point: true, name: 'Mein Standort', lat: state.here.lat, lon: state.here.lon };
      fromField.setValue(state.route.from);
    } catch (e) { status.textContent = e.message; }
  });
  const swap = el('button', { class: 'chip', type: 'button' }, 'Tauschen');
  swap.addEventListener('click', () => {
    [state.route.from, state.route.to] = [state.route.to, state.route.from];
    renderRoutePanel();
  });

  const search = async () => {
    await fromField.resolve();
    await toField.resolve();
    const { from, to } = state.route;
    if (!from || !to) { status.textContent = 'Bitte Start und Ziel eingeben.'; return; }
    const [hh, mm] = timeInput.value.split(':').map(Number);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) { status.textContent = 'Bitte eine Uhrzeit angeben.'; return; }
    status.textContent = 'Suche läuft …';
    results.replaceChildren();
    state.journey = null;
    const ymd = ymdOf(state.sim);
    try {
      state.journeys = await api('/api/plan', { ...specParams('from', from), ...specParams('to', to), date: ymd, t: hh * 3600 + mm * 60, ...accParam() });
    } catch (e) {
      console.error(e);
      status.textContent = 'Suche fehlgeschlagen.';
      return;
    }
    status.textContent = state.journeys.length ? `${state.journeys.length} Verbindung${state.journeys.length > 1 ? 'en' : ''}${state.rt.active ? ', mit Live-Prognose für Ankunft und Umstiege' : ' nach Fahrplan (Soll)'}${state.routeAcc ? ', nur barrierefreie Fahrten' : ''}` : `Keine Verbindung in den nächsten 5 Stunden gefunden${state.routeAcc ? ' (nur barrierefreie Fahrten)' : ''}.`;
    renderJourneys(results);
    scheduleHash();
    // Neue Liste: zum Anfang der Ergebnisse, damit man nicht mitten in anderen Verbindungen landet
    if (status.isConnected) status.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  const go = el('button', { class: 'chip go', type: 'button' }, 'Suchen');
  go.addEventListener('click', search);

  const setTime = (minutes) => {
    const t = Math.min(23 * 60 + 59, Math.max(0, minutes));
    timeInput.value = `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
  };
  const earlier = el('button', { class: 'chip', type: 'button' }, '← Früher');
  earlier.addEventListener('click', () => {
    const [hh, mm] = timeInput.value.split(':').map(Number);
    setTime((hh || 0) * 60 + (mm || 0) - 30);
    search();
  });
  const later = el('button', { class: 'chip', type: 'button' }, 'Später →');
  later.addEventListener('click', () => {
    if (state.journeys.length) setTime(Math.floor(Math.max(...state.journeys.map((j) => j.start)) / 60) + 1); // nach der letzten gezeigten
    else { const [hh, mm] = timeInput.value.split(':').map(Number); setTime((hh || 0) * 60 + (mm || 0) + 30); }
    search();
  });

  const lastBtn = el('button', { class: 'chip', type: 'button' }, 'Letzte Verbindung');
  lastBtn.addEventListener('click', async () => {
    const { from, to } = state.route;
    if (!from || !to) { status.textContent = 'Bitte Start und Ziel aus der Liste wählen.'; return; }
    const [hh, mm] = timeInput.value.split(':').map(Number);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) { status.textContent = 'Bitte eine Uhrzeit angeben.'; return; }
    status.textContent = 'Suche läuft …';
    results.replaceChildren();
    state.journey = null;
    try {
      state.journeys = await api('/api/last', { ...specParams('from', from), ...specParams('to', to), date: ymdOf(state.sim), t: hh * 3600 + mm * 60, ...accParam() });
    } catch (e) {
      console.error(e);
      status.textContent = 'Suche fehlgeschlagen.';
      return;
    }
    status.textContent = state.journeys.length
      ? `Letzte Verbindung ab ${timeInput.value} Uhr, bevor die Nachtpause beginnt (nach Fahrplan, Soll)`
      : `Ab ${timeInput.value} Uhr fährt nichts mehr.`;
    renderJourneys(results);
  });
  const accBtn = el('button', { class: 'chip', type: 'button', 'aria-pressed': String(state.routeAcc), title: 'Nutzt nur Fahrten mit ♿ und meidet Halte, die laut Feed nicht stufenfrei sind. Bei den meisten Halten fehlt die Angabe, sie gelten dann als nutzbar.' }, '♿ barrierefrei reisen');
  accBtn.addEventListener('click', () => {
    state.routeAcc = !state.routeAcc;
    accBtn.setAttribute('aria-pressed', String(state.routeAcc));
    if (state.journeys.length) search();
  });
  const profile = el('button', { class: 'chip', type: 'button' }, 'Reisezeit über den Tag');
  profile.addEventListener('click', async () => {
    const { from, to } = state.route;
    if (!from || !to) { status.textContent = 'Bitte Start und Ziel aus der Liste wählen.'; return; }
    chart.replaceChildren(el('div', { class: 'sub' }, 'Berechne …'));
    let rows = [];
    try {
      rows = await api('/api/profile', { ...specParams('from', from), ...specParams('to', to), date: ymdOf(state.sim), ...accParam() });
    } catch (e) {
      console.error(e);
      chart.replaceChildren(el('div', { class: 'sub' }, 'Berechnung fehlgeschlagen.'));
      return;
    }
    const vals = rows.map((r) => r[1]).filter((v) => v !== null);
    if (!vals.length) { chart.replaceChildren(el('div', { class: 'sub' }, 'An diesem Tag keine Verbindungen.')); return; }
    const max = Math.max(...vals);
    const min = Math.min(...vals);
    chart.replaceChildren(el('div', { class: 'sub' }, `Gesamtzeit bis zur Ankunft, wenn du zur Uhrzeit losgehst (mit Warten). Kürzeste: ${min} min (grün). Antippen sucht ab dieser Zeit.`));
    for (const [t, m] of rows) {
      const bar = el('span', { class: 'cb' });
      bar.style.width = m === null ? '0' : `${Math.max(4, (m / max) * 100)}%`;
      bar.style.background = m === min ? '#2e7d32' : 'var(--accent)';
      const row = el('button', { class: 'crow', type: 'button' }, el('span', { class: 'ct' }, hhmm(t)), el('span', { class: 'cw' }, bar), el('span', { class: 'cm' }, m === null ? '–' : `${m} min`));
      row.addEventListener('click', () => { setTime(Math.floor(t / 60)); search(); });
      chart.append(row);
    }
  });

  const mine = getMyRoute();
  const extras = el('div', { class: 'chips' });
  const save = el('button', { class: 'chip', type: 'button' }, 'Als Mein Weg speichern');
  save.addEventListener('click', () => {
    if (!state.route.from || !state.route.to) { status.textContent = 'Erst Start und Ziel wählen.'; return; }
    save_('strab.myroute', { from: specToSaved(state.route.from), to: specToSaved(state.route.to) });
    save.textContent = 'Gespeichert';
  });
  extras.append(save);
  if (mine) {
    const load_ = el('button', { class: 'chip', type: 'button' }, 'Mein Weg laden');
    load_.addEventListener('click', () => { state.route = { from: mine.from, to: mine.to }; renderRoutePanel(true); });
    extras.append(load_);
  }
  const link = el('button', { class: 'chip', type: 'button' }, 'Link kopieren');
  link.addEventListener('click', () => copyCurrentLink(link));
  extras.append(link);

  // Aufbau: Start/Ziel, Zeit, ein großer Suchknopf. Blättern unter den Ergebnissen, Selteneres eingeklappt.
  here.textContent = '📍 Mein Standort';
  here.className = 'ghost';
  swap.textContent = '⇅ Tauschen';
  swap.className = 'ghost';
  accBtn.textContent = '♿ barrierefrei';
  go.className = 'bigbtn';
  go.textContent = 'Verbindungen suchen';
  for (const b of [lastBtn, profile, ...extras.children]) b.className = 'chip';
  const paging = el('div', { class: 'chips paging' }, earlier, later);
  const moreR = el('details', { class: 'more' }, el('summary', {}, 'Mehr'), el('div', { class: 'chips' }, lastBtn, profile, ...extras.children), chart);
  body.append(fromField, el('div', { class: 'actions' }, here, swap), toField,
    el('div', { class: 'rowbtns' }, 'Abfahrt ab ', timeInput, ' ', accBtn), go, status, results, paging, moreR);
  // Blättern erst zeigen, wenn es Ergebnisse gibt
  const syncPaging = () => { paging.hidden = !state.journeys.length; };
  syncPaging();
  new MutationObserver(syncPaging).observe(results, { childList: true });
  if (state.journeys.length) renderJourneys(results);
  showPanel();
  if (autorun) search();
}

function downloadIcs(j, note) {
  const base = dayStart(ymdOf(state.sim));
  const stamp = (secs) => {
    const d = new Date((base + secs) * 1000);
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00`;
  };
  const esc = (t) => String(t).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  const lines = j.legs.map((l) => (l.type === 'walk'
    ? `Fußweg ${Math.max(1, Math.round(l.secs / 60))} min`
    : `${l.line} ${hhmm(l.dep)} ${state.stops[l.from][1]} → ${hhmm(l.arr)} ${state.stops[l.to][1]} (Richtung ${cleanHeadsign(l.line, l.headsign)})`));
  const now = new Date();
  const nowStamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//STRABFAHRT//DE', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT',
    `UID:${Date.now()}-${Math.round(j.arr)}@strabfahrt`, `DTSTAMP:${nowStamp}`,
    `DTSTART:${stamp(j.start)}`, `DTEND:${stamp(j.arr)}`,
    `SUMMARY:${esc(`Fahrt: ${state.route.from.name} → ${state.route.to.name}`)}`,
    `DESCRIPTION:${esc(`${lines.join('\n')}\n(Fahrplan Soll, ohne Echtzeit)`)}`,
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
  try {
    const url = URL.createObjectURL(new Blob([ics], { type: 'text/calendar;charset=utf-8' }));
    const a = el('a', { href: url, download: 'verbindung.ics' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    note.textContent = 'Kalenderdatei erstellt (Uhrzeiten in deiner Ortszeit)';
  } catch (e) {
    console.error(e);
    note.textContent = 'Download ist hier nicht möglich';
  }
}

// Live-Prognose einer Verbindung: erwartete Ankunft, Umstiege, Ausfälle
function journeyForecast(j) {
  let prevArr = null;
  let walk = 0;
  let worst = 'ok';
  let live = false;
  let canceled = false;
  let arrDelay = 0;
  const rank = { ok: 0, tight: 1, bad: 2 };
  for (const leg of j.legs) {
    if (leg.type === 'walk') { if (prevArr !== null) walk += leg.secs; continue; }
    const r = rtOf(leg.trip);
    if (r.delay !== undefined) live = true;
    if (r.canceled) canceled = true;
    if (prevArr !== null) {
      const spare = (leg.dep + (r.delay || 0) - prevArr - walk) / 60;
      const lvl = r.canceled || spare < 1 ? 'bad' : spare < 4 ? 'tight' : 'ok';
      if (rank[lvl] > rank[worst]) worst = lvl;
    }
    prevArr = leg.arr + (r.delay || 0);
    arrDelay = r.delay || 0;
    walk = 0;
  }
  return { arrDelay, worst, live, canceled, arr: j.arr + arrDelay };
}

function forecastBox(j) {
  const f = journeyForecast(j);
  let cls = 'ok';
  const parts = [];
  if (f.canceled) { cls = 'bad'; parts.push('⚠ Eine Fahrt fällt aus, nimm eine andere Verbindung'); }
  else {
    if (!f.live) parts.push(`Ankunft ${hhmm(j.arr)} nach Fahrplan (keine Live-Daten)`);
    else if (Math.abs(f.arrDelay) < 60) parts.push(`✓ Pünktlich an: ${hhmm(f.arr)}`);
    else if (f.arrDelay > 0) { cls = 'tight'; parts.push(`Ankunft voraussichtlich ${hhmm(f.arr)}, ${Math.round(f.arrDelay / 60)} Min. später`); }
    else parts.push(`Ankunft voraussichtlich ${hhmm(f.arr)}, etwas früher`);
    if (j.transfers > 0) {
      if (f.worst === 'bad') { cls = 'bad'; parts.push('Umstieg gefährdet, besser „Später →“ prüfen'); }
      else if (f.worst === 'tight') { if (cls === 'ok') cls = 'tight'; parts.push('Umstieg knapp, aber machbar'); }
      else parts.push('Umstieg klappt');
    }
  }
  return el('div', { class: `xfer fc ${cls}` }, parts.join(' · '));
}

let journeyBox = null;
// ---------- Selbst erkannte Störungen ----------
// Hinweis, wenn eine erkannte Störung eine Favoriten-Haltestelle oder die begleitete Fahrt betrifft (einmal je Haltestelle und Tag).
// In der Android-App kommt die Benachrichtigung auch bei geschlossener App (über die Meldungen).
function notifyIncidents(list) {
  if (!list.length || !state.stops) return;
  const seen = load('strab.incSeen', {});
  const day = ymdOf(wallNow());
  const favIds = new Set(state.favorites);
  const rideLines = new Set(state.ride ? state.ride.legs.filter((l) => l.type === 'ride').map((l) => l.line) : []);
  let changed = false;
  for (const x of list) {
    const key = `${day}|${x.station}`;
    if (seen[key]) continue;
    const mine = favIds.has(x.station) || x.lines.some((l) => rideLines.has(l));
    if (!mine) continue;
    seen[key] = 1; changed = true;
    const msg = `⚠ Vermutlich Störung an ${x.name}: ${x.lines.length > 1 ? 'Linien' : 'Linie'} ${x.lines.join(', ')} stark verspätet oder ausgefallen`;
    if (!window.StrabNative && 'Notification' in window && Notification.permission === 'granted') new Notification('STRABFAHRT', { body: msg, icon: 'icon-192.png' });
    toast(msg);
  }
  if (changed) { for (const k of Object.keys(seen)) if (!k.startsWith(day)) delete seen[k]; save('strab.incSeen', seen); }
}

// ---------- Meine Fahrt: Live-Begleitung ----------
// Eine gewählte Verbindung wird begleitet: Countdown bis zur Abfahrt, unterwegs nächster Halt und Aussteigen,
// Warnung bei gefährdetem Umstieg oder Ausfall mit Suche nach einer Alternative. Erinnerungen laufen über das
// vorhandene Wecker-System (in der App als Benachrichtigung, auch bei geschlossener App, mit Live-Verspätung).
state.ride = load('strab.ride', null);
// Element für die Begleitkarte (falls eine ältere index.html es noch nicht enthält, z. B. in der App)
if (!$('ride')) document.body.append(el('section', { id: 'ride', 'aria-live': 'polite', hidden: '' }));

// ---------- Standort teilen beim Mitfahren ----------
// Freiwillig: während „Meine Fahrt“ rechnet das Gerät den eigenen Standort in die Verspätung der Bahn um
// (Position auf der Strecke gegen Fahrplan) und sendet nur diese Zahl und die Fahrt-Kennung, keine Koordinaten.
const gpsShare = { on: load('strab.shareGps', false), watch: null, trip: null, lastSent: 0, status: '' };

function gpsShareSync(tripId) {
  const want = gpsShare.on && tripId && navigator.geolocation ? tripId : null;
  if (want === gpsShare.trip && (want === null || gpsShare.watch !== null)) return;
  if (gpsShare.watch !== null) { navigator.geolocation.clearWatch(gpsShare.watch); gpsShare.watch = null; }
  gpsShare.trip = want; gpsShare.status = '';
  if (!want) return;
  gpsShare.watch = navigator.geolocation.watchPosition((pos) => gpsShareFix(pos), (err) => {
    gpsShare.status = err.code === 1 ? 'nicht erlaubt' : 'kein GPS';
    if (err.code === 1) { gpsShare.on = false; save('strab.shareGps', false); toast('Standort nicht erlaubt. Bitte in den Einstellungen freigeben.'); }
    updateRide(true);
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
}

// Nächster Punkt auf einer Abschnittsgeometrie: { dist (m), f (Anteil der Strecke 0..1) }
function projectOnGeom(g, lat, lon) {
  const kx = Math.cos((lat * Math.PI) / 180) * 111320; const ky = 110540;
  let best = { dist: Infinity, f: 0 };
  for (let i = 1; i < g.pts.length; i++) {
    const a = g.pts[i - 1]; const b = g.pts[i];
    const ax = (a[1] - lon) * kx; const ay = (a[0] - lat) * ky;
    const bx = (b[1] - lon) * kx; const by = (b[0] - lat) * ky;
    const dx = bx - ax; const dy = by - ay; const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const dist = Math.hypot(ax + t * dx, ay + t * dy);
    if (dist < best.dist) best = { dist, f: g.total ? (g.cum[i - 1] + t * (g.cum[i] - g.cum[i - 1])) / g.total : 0 };
  }
  return best;
}

// Umkehrung von easeTravel: welcher Zeitanteil gehört zum Streckenanteil f?
function invEase(f) {
  let lo = 0; let hi = 1;
  for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; if (easeTravel(mid) < f) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

// Standort -> Verspätung der Fahrt (Sekunden) oder null, wenn der Standort nicht auf ihrer Strecke liegt
function delayFromFix(trip, lat, lon, acc) {
  const pat = state.patterns.get(trip.pid);
  if (!pat) return null;
  const prof = trip.prof; const n = pat.s.length;
  const rel = state.sim - trip.t0;
  const cur = delayOf(trip) || 0;
  let k0 = 0;
  for (let i = 0; i < n; i++) if (prof[2 * i + 1] <= rel - cur) k0 = i;
  const tol = Math.max(40, Math.min(acc, 100));
  let best = null;
  for (let k = Math.max(0, k0 - 3); k <= Math.min(n - 2, k0 + 3); k++) {
    const p = projectOnGeom(segGeom(pat.s[k], pat.s[k + 1]), lat, lon);
    if (!best || p.dist < best.dist) best = { ...p, k };
  }
  if (!best || best.dist > tol) return null;
  const g = segGeom(pat.s[best.k], pat.s[best.k + 1]);
  const atStop = (j) => { const st = state.stops[pat.s[j]]; return projectOnGeom({ pts: [[st[2], st[3]], [st[2], st[3]]], cum: [0, 0], total: 0 }, lat, lon).dist < 30; };
  let tau;
  const j = atStop(best.k) ? best.k : atStop(best.k + 1) ? best.k + 1 : -1;
  if (j >= 0 || best.f * g.total < 25 || (1 - best.f) * g.total < 25) {
    // An der Haltestelle: irgendwo zwischen Ankunft und Abfahrt, nahe der bisherigen Schätzung
    const s2 = j >= 0 ? j : best.f < 0.5 ? best.k : best.k + 1;
    tau = Math.max(prof[2 * s2], Math.min(prof[2 * s2 + 1], rel - cur));
  } else {
    const t0 = prof[2 * best.k + 1];
    let t1 = prof[2 * (best.k + 1)];
    const nextDwell = best.k + 1 < n - 1 ? prof[2 * (best.k + 1) + 1] - prof[2 * (best.k + 1)] : 99;
    if (nextDwell < 15 && t1 - t0 > 60) t1 -= Math.min(15 - nextDwell, (t1 - t0) * 0.15);
    tau = t0 + invEase(best.f) * (t1 - t0);
  }
  return Math.round(rel - tau);
}

async function gpsShareFix(pos) {
  const id = gpsShare.trip;
  if (!id || !gpsShare.on) return;
  if (Math.abs(state.sim - wallNow()) > 120) return; // nur live, nicht beim Zurückspulen
  const acc = pos.coords.accuracy || 999;
  if (acc > 80) { gpsShare.status = 'GPS ungenau'; updateRide(true); return; }
  const trip = state.trips.find((t) => t.id === id);
  if (!trip) return;
  const d = delayFromFix(trip, pos.coords.latitude, pos.coords.longitude, acc);
  if (d === null) { if (gpsShare.status !== 'nicht auf der Strecke') { gpsShare.status = 'nicht auf der Strecke'; updateRide(true); } return; }
  const prevN = (state.crowd.get(id) || [0, 0, 1])[2];
  state.crowd.set(id, [d, wallNow(), prevN]);
  if (Date.now() - gpsShare.lastSent < 20000) return;
  gpsShare.lastSent = Date.now();
  try {
    const base = state.rtBase ? state.rtBase.replace(/\/$/, '') : '';
    const r = await fetch(`${base}/api/pos?id=${encodeURIComponent(id)}&d=${d}`, { method: 'POST' });
    const st = r.ok ? 'wird geteilt' : 'Senden fehlgeschlagen';
    if (gpsShare.status !== st) { gpsShare.status = st; updateRide(true); }
  } catch { gpsShare.status = 'offline'; updateRide(true); }
}

function startRide(j) {
  endRide(true);
  const base = dayStart(ymdOf(state.sim));
  const legs = j.legs.map((l) => ({ ...l }));
  const rides = legs.filter((l) => l.type === 'ride');
  if (!rides.length) { toast('Nur Fußweg, da gibt es nichts zu begleiten'); return; }
  const ride = { base, legs, to: state.route.to, from: state.route.from, keys: [], at: Date.now() };
  // Erinnerungen: erste Abfahrt mit der eingestellten Vorlaufzeit, Umstiege und Aussteigen 2 Min. vorher
  rides.forEach((l, i) => {
    const mk = (kind, stop, t, lead) => {
      const key = `ride|${kind}|${l.trip}|${stop}`;
      const a = { key, kind, trip: l.trip, stopId: state.stops[stop][0], stopName: state.stops[stop][1], line: l.line, dest: cleanHeadsign(l.line, l.headsign), planned: Math.round(toUnix(base + t)), lead };
      state.alarms[key] = a;
      ride.keys.push(key);
      try { if (window.StrabNative && window.StrabNative.setAlarm) window.StrabNative.setAlarm(JSON.stringify({ ...a, base: state.rtBase || '' })); } catch { /* alte App */ }
    };
    mk('dep', l.from, l.dep, i === 0 ? state.lead : 2);
    mk('arr', l.to, l.arr, 2);
  });
  saveAlarms();
  if (!window.StrabNative && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  scheduleWebAlarms();
  state.ride = ride;
  save('strab.ride', ride);
  toast(window.StrabNative ? 'Fahrt wird begleitet, Erinnerungen sind gesetzt' : 'Fahrt wird begleitet. Erinnerungen kommen, solange die Seite offen ist');
  closePanel();
  updateRide(true);
}

function endRide(silent = false) {
  const r = state.ride;
  if (!r) return;
  for (const k of r.keys || []) {
    delete state.alarms[k];
    try { window.StrabNative && window.StrabNative.cancelAlarm(k); } catch { /* alte App */ }
    clearTimeout(webTimers.get(k));
    webTimers.delete(k);
  }
  saveAlarms();
  state.ride = null;
  save('strab.ride', null);
  gpsShareSync(null);
  $('ride').hidden = true;
  if (!silent) toast('Begleitung beendet');
}

// Position im Linienverlauf der Fahrt: nächster Halt und verbleibende Halte bis zum Ausstieg
function rideProgress(leg, delay, nowAbs) {
  const trip = state.trips.find((t) => t.id === leg.trip);
  if (!trip) return null;
  const pat = state.patterns.get(trip.pid);
  if (!pat) return null;
  const toPos = pat.s.lastIndexOf(leg.to);
  const ref = nowAbs - (delay || 0);
  let k = -1;
  for (let i = 0; i < pat.s.length; i++) if (trip.t0 + trip.prof[2 * i + 1] <= ref) k = i;
  if (toPos < 0) return null;
  const next = Math.min(k + 1, toPos);
  return { next: pat.s[next], left: Math.max(0, toPos - k) };
}

let rideLastHtml = '';
function updateRide(force = false) {
  const r = state.ride;
  const box = $('ride');
  if (!r) { box.hidden = true; return; }
  const nowAbs = wallNow();
  const now = nowAbs - r.base;
  const legs = r.legs;
  const rides = legs.filter((l) => l.type === 'ride');
  const last = rides[rides.length - 1];
  const dly = (l) => rtOf(l.trip).delay || 0;
  const minsTo = (t) => Math.max(0, Math.round((t - now) / 60));
  const inText = (t) => { const m = minsTo(t); return m <= 0 ? 'jetzt' : m < 60 ? `in ${m} Min.` : `in ${Math.floor(m / 60)} Std. ${m % 60} Min.`; };
  const name = (i) => state.stops[i] ? state.stops[i][1] : '';
  // Abgelaufen: 15 Min. nach der Ankunft automatisch beenden
  if (now > last.arr + dly(last) + 15 * 60 || now < -6 * 3600) { endRide(true); return; }

  let kicker = ''; let main = []; let sub = ''; let alert = null; let level = 'ok'; let follow = null;
  let phase = 'done';
  for (let i = 0; i < rides.length; i++) {
    const l = rides[i];
    const d = dly(l);
    const r1 = rtOf(l.trip);
    const depR = l.dep + d; const arrR = l.arr + d;
    const style = routeStyle([l.line, l.routeType, l.color, l.textColor]);
    const pillEl = pill(l.line, style);
    const prev = rides[i - 1];
    if (now < depR) {
      phase = 'wait';
      follow = l.trip;
      kicker = i === 0 ? 'Meine Fahrt · Abfahrt' : `Meine Fahrt · Umstieg ${i} von ${rides.length - 1}`;
      main = [pillEl, `→ ${cleanHeadsign(l.line, l.headsign)}`];
      sub = `ab ${name(l.from)} um ${hhmm(depR)}${Math.abs(d) >= 60 ? ` (${fmtDelayExact(d)})` : ''} · ${inText(depR)}`;
      if (r1.canceled) { alert = 'Diese Fahrt fällt aus.'; level = 'bad'; }
      else if (prev) {
        // Umstieg: kommt die vorige Fahrt rechtzeitig an?
        let walk = 0;
        const pi = legs.indexOf(prev); const li = legs.indexOf(l);
        for (let k = pi + 1; k < li; k++) if (legs[k].type === 'walk') walk += legs[k].secs;
        const spare = Math.round((depR - (prev.arr + dly(prev)) - walk) / 60);
        if (now < prev.arr + dly(prev)) { /* noch in der vorigen Fahrt, siehe unten */ }
        else if (spare < 1) { alert = `Anschluss gefährdet (${spare} Min.)`; level = 'bad'; }
      }
      break;
    }
    if (now < arrR) {
      phase = 'ride';
      follow = l.trip;
      kicker = `Meine Fahrt · unterwegs${rides.length > 1 ? ` (${i + 1}/${rides.length})` : ''}`;
      const pr = rideProgress(l, d, nowAbs);
      main = [pillEl, !pr ? `→ ${cleanHeadsign(l.line, l.headsign)}` : pr.left > 1 ? `Nächster Halt: ${name(pr.next)}` : `Gleich aussteigen: ${name(l.to)}`];
      sub = `Aussteigen: ${name(l.to)} um ${hhmm(arrR)} · ${inText(arrR)}${pr ? ` · noch ${pr.left} Halt${pr.left === 1 ? '' : 'e'}` : ''}`;
      if (r1.canceled) { alert = 'Diese Fahrt ist als ausgefallen gemeldet.'; level = 'bad'; }
      const nxt = rides[i + 1];
      if (nxt && !alert) {
        let walk = 0;
        for (let k = legs.indexOf(l) + 1; k < legs.indexOf(nxt); k++) if (legs[k].type === 'walk') walk += legs[k].secs;
        const spare = Math.round((nxt.dep + dly(nxt) - arrR - walk) / 60);
        if (rtOf(nxt.trip).canceled) { alert = `Anschluss ${nxt.line} fällt aus`; level = 'bad'; }
        else if (spare < 1) { alert = `Anschluss ${nxt.line} um ${hhmm(nxt.dep + dly(nxt))} gefährdet (${spare} Min.)`; level = 'bad'; }
        else if (spare < 4) { alert = `Umstieg knapp: ${spare} Min. für ${nxt.line}`; level = 'warn'; }
      }
      break;
    }
  }
  if (phase === 'done') {
    kicker = 'Meine Fahrt';
    main = ['✓ Angekommen'];
    const end = r.to && r.to.name ? r.to.name : name(last.to);
    sub = `${end} · Ankunft ${hhmm(last.arr + dly(last))}`;
  }
  gpsShareSync(phase === 'ride' ? follow : null);
  const html = JSON.stringify([kicker, main.map((x) => (typeof x === 'string' ? x : x.textContent)), sub, alert, level, phase, gpsShare.on, gpsShare.status]);
  if (!force && html === rideLastHtml && !box.hidden) return;
  rideLastHtml = html;
  box.className = level === 'ok' ? '' : level;
  const btns = el('div', { class: 'rbtns' });
  if (alert && level === 'bad') {
    const alt = el('button', { class: 'go', type: 'button' }, 'Alternative suchen');
    alt.addEventListener('click', () => {
      // Ab der Haltestelle, an der man gerade ist oder als Nächstes ankommt
      const cur = rides.find((l) => now < l.arr + dly(l)) || last;
      const boarding = now < cur.dep + dly(cur);
      const startStop = boarding ? cur.from : cur.to;
      state.route = { from: mkStation(startStop), to: r.to || mkStation(last.to) };
      state.routeAt = boarding ? null : r.base + cur.arr + dly(cur);
      openRoute(true);
    });
    btns.append(alt);
  }
  if (follow && phase !== 'done') {
    const show = el('button', { type: 'button' }, phase === 'ride' ? 'Mitfahren auf der Karte' : 'Bahn auf der Karte');
    show.addEventListener('click', () => {
      const t = state.trips.find((x) => x.id === follow);
      if (t) { state.follow = t.id; selectVehicle(t); return; }
      // Fahrt noch nicht geladen (außerhalb des Ausschnitts): zur Haltestelle springen, kurz danach erneut versuchen
      const l = rides.find((x) => x.trip === follow);
      const st = state.stops[phase === 'wait' ? l.from : l.to];
      map.setView([st[2], st[3]], 15);
      setTimeout(() => { const t2 = state.trips.find((x) => x.id === follow); if (t2) { state.follow = t2.id; selectVehicle(t2); } }, 2500);
    });
    btns.append(show);
  }
  if (phase === 'ride' && navigator.geolocation && state.rtBase !== undefined) {
    const share = el('button', { type: 'button', title: 'Freiwillig und anonym: dein Gerät rechnet den Standort in die Verspätung der Bahn um und sendet nur diese Zahl. So steht die Bahn auch bei den anderen richtig auf der Karte.' },
      gpsShare.on ? `📍 Standort teilen: an${gpsShare.status ? ` (${gpsShare.status})` : ''}` : '📍 Standort teilen');
    let armed = false;
    share.addEventListener('click', () => {
      if (gpsShare.on) { gpsShare.on = false; save('strab.shareGps', false); gpsShareSync(null); updateRide(true); return; }
      if (!load('strab.shareGpsOk', false) && !armed) {
        armed = true;
        share.textContent = 'Nur Position auf der Strecke, keine Koordinaten. Nochmal tippen';
        setTimeout(() => { if (share.isConnected && armed) { armed = false; share.textContent = '📍 Standort teilen'; } }, 6000);
        return;
      }
      save('strab.shareGpsOk', true);
      gpsShare.on = true; save('strab.shareGps', true);
      gpsShareSync(follow); updateRide(true);
    });
    btns.append(share);
  }
  const stop = el('button', { type: 'button' }, phase === 'done' ? 'Schließen' : 'Beenden');
  stop.addEventListener('click', () => endRide());
  btns.append(stop);
  box.replaceChildren(el('div', { class: 'rk' }, kicker), el('div', { class: 'rmain' }, ...main), el('div', { class: 'rsub' }, sub),
    alert ? el('div', { class: `ralert${level === 'warn' ? ' tight' : ''}` }, `⚠ ${alert}`) : '', btns);
  box.hidden = false;
}

function fitJourney(j) {
  const pts = j.legs.flatMap((l) => (l.type === 'ride' ? l.stops.map((i) => [state.stops[i][2], state.stops[i][3]]) : [legPoint(l, 'from'), legPoint(l, 'to')]));
  if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom: 16 });
}

// Gleise der Einstiegs-Haltestellen beim KVV holen (einmal je Station und Minute), dann neu zeichnen
const bayFetched = new Map();
async function fetchJourneyBays(container) {
  if (!state.rtBase || Math.abs(state.sim - wallNow()) > 120) return;
  const stations = new Set();
  for (const j of state.journeys.slice(0, 6)) for (const l of j.legs) if (l.type === 'ride') stations.add(state.stops[l.from][4] >= 0 ? state.stops[l.from][4] : l.from);
  const todo = [...stations].filter((i) => Date.now() - (bayFetched.get(i) || 0) > 60000).slice(0, 6);
  if (!todo.length) return;
  for (const i of todo) bayFetched.set(i, Date.now());
  let got = false;
  await Promise.all(todo.map(async (i) => {
    const k = await rtGet(`/api/stopevents?stop=${encodeURIComponent(state.stops[i][0])}`).catch(() => null);
    for (const [t, b] of Object.entries((k && k.bay) || {})) { state.bays.set(bayKey(t, i), String(b)); got = true; }
  }));
  if (got && journeyBox === container && container.isConnected) renderJourneys(container);
}

function renderJourneys(container) {
  journeyBox = container;
  fetchJourneyBays(container);
  container.replaceChildren();
  // Nur eine Verbindung ausgeklappt (die gewählte, sonst die erste), die anderen kompakt mit ihren Linien
  const open = state.journeys.includes(state.journey) ? state.journey : state.journeys[0];
  state.journeys.forEach((j) => {
    const card = el('div', { class: `jcard${j === open ? ' open' : ''}`, role: 'button', tabindex: '0', 'aria-pressed': String(state.journey === j), 'aria-expanded': String(j === open) });
    // Dauer passend zu den angezeigten Uhrzeiten (volle Minuten), mindestens 1 min
    const mins = Math.max(j.arr > j.start ? 1 : 0, Math.floor(j.arr / 60) - Math.floor(j.start / 60));
    card.append(el('div', { class: 'jh' }, `${hhmm(j.start)} → ${hhmm(j.arr)}`, el('span', { class: 'sub' }, ` · ${mins} min · ${j.transfers === 0 ? 'direkt' : `${j.transfers} Umstieg${j.transfers > 1 ? 'e' : ''}`}`)));
    // Linienfolge, z. B. 6 › S1, damit man die Verbindungen auch eingeklappt auseinanderhält
    const chain = el('div', { class: 'jchain' });
    j.legs.filter((l) => l.type === 'ride').forEach((l, i) => {
      if (i) chain.append(el('span', { class: 'sep' }, '›'));
      chain.append(pill(l.line, routeStyle([l.line, l.routeType, l.color, l.textColor])));
    });
    if (!j.legs.some((l) => l.type === 'ride')) chain.append(el('span', { class: 'sub' }, '🚶 nur Fußweg'));
    card.append(chain);
    card.append(forecastBox(j));
    if (j !== open) {
      card.append(el('div', { class: 'sub jmore' }, 'Antippen für Details'));
      const expand = () => {
        state.journey = j; renderJourneys(container); fitJourney(j);
        // Die aufgeklappte Verbindung oben ins Bild holen, sonst springt der Inhalt unter dem Finger weg
        const o = container.querySelector('.jcard.open');
        if (o) o.scrollIntoView({ block: 'start', behavior: 'smooth' });
      };
      card.addEventListener('click', expand);
      card.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') expand(); });
      container.append(card);
      return;
    }
    let prevArr = null; // erwartete Ankunft der vorigen Fahrt (mit Live-Verspätung)
    let walkSecs = 0;
    let prevStop = null;
    for (const leg of j.legs) {
      if (leg.type === 'ride' && prevArr !== null) {
        const r = rtOf(leg.trip);
        const spare = Math.round((leg.dep + (r.delay || 0) - prevArr - walkSecs) / 60);
        const live = r.delay !== undefined || rtOf(prevStop.trip).delay !== undefined;
        const cls = r.canceled || spare < 1 ? 'bad' : spare < 4 ? 'tight' : 'ok';
        const label = r.canceled ? 'Anschluss fällt aus' : spare < 1 ? `Anschluss gefährdet (${spare} Min.)` : spare < 4 ? `knapp: ${spare} Min.` : `${spare} Min.`;
        card.append(el('div', { class: `xfer ${cls}` }, `${cls === 'ok' ? '✓' : '⚠'} Umstieg in ${state.stops[leg.from][1]}: ${label}${live ? ' (live)' : ' (nach Fahrplan)'}`));
        walkSecs = 0;
      }
      if (leg.type === 'walk') {
        if (prevArr !== null) walkSecs += leg.secs;
        const m = Math.max(1, Math.round(leg.secs / 60));
        const text = leg.fromPoint ? `Fußweg ${m} min zur Haltestelle ${state.stops[leg.to][1]}` : leg.toPoint ? `Fußweg ${m} min zum Ziel` : `Fußweg ${m} min nach ${state.stops[leg.to][1]}`;
        card.append(el('div', { class: 'leg walk' }, text));
      } else {
        const style = routeStyle([leg.line, leg.routeType, leg.color, leg.textColor]);
        const block = el('div', { class: 'leg ride' });
        block.style.setProperty('--lc', style.bg);
        card.append(block);
        block.append(el('div', {},
          pill(leg.line, style, () => openLine(leg.line)), ' ',
          el('span', {}, depTime({ t: leg.dep, trip: leg.trip }), ` ${state.stops[leg.from][1]}`),
          (() => { const lb = platformLabel(leg.trip, leg.from, state.stops[leg.from][5], leg.routeType); return lb ? el('span', { class: 'sub' }, ' · ', lb) : ''; })(),
          rtOf(leg.trip).canceled ? el('div', { class: 'sub warn' }, '⚠ Diese Fahrt fällt aus') : '',
          el('div', { class: 'sub' }, `Richtung ${cleanHeadsign(leg.line, leg.headsign)}${isDetour(leg.headsign) ? ' · ⚠ Umleitung/Ersatzverkehr' : ''}${accessible(leg.flags) ? ' · ♿' : ''}`),
          el('span', {}, depTime({ t: leg.arr, trip: leg.trip }), ` ${state.stops[leg.to][1]}`)));
        prevArr = leg.arr + (rtOf(leg.trip).delay || 0);
        prevStop = leg;
      }
    }
    const note = el('div', { class: 'sub' });
    const ics = el('button', { class: 'chip', type: 'button' }, 'In Kalender');
    ics.addEventListener('click', (ev) => { ev.stopPropagation(); downloadIcs(j, note); });
    ics.addEventListener('keydown', (ev) => ev.stopPropagation());
    const rideBtn = el('button', { class: 'chip ridebtn', type: 'button' }, '▶ Fahrt begleiten');
    rideBtn.addEventListener('click', (ev) => { ev.stopPropagation(); startRide(j); });
    rideBtn.addEventListener('keydown', (ev) => ev.stopPropagation());
    card.append(el('div', { class: 'chips' }, rideBtn, ics), note);
    const pick = () => {
      state.journey = j;
      fitJourney(j);
      renderJourneys(container);
    };
    card.addEventListener('click', pick);
    card.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') pick(); });
    container.append(card);
  });
}

$('btn-route').addEventListener('click', () => (state.list === 'route' ? closePanel() : openRoute()));

// Schnellwahl unter der Suche (Handy): löst die gleichnamigen Knöpfe aus, damit es nur einen Ablauf gibt
document.querySelectorAll('#quick button[data-for]').forEach((b) => {
  b.addEventListener('click', () => { const t = $(b.dataset.for); if (t) t.click(); });
});

// ---------- Haltestellengruppen ----------

const getGroups = () => {
  const g = load('strab.groups', []);
  return Array.isArray(g) ? g.filter((x) => x && typeof x.name === 'string' && Array.isArray(x.stops)) : [];
};

function openGroupEditor(index) {
  const groups = getGroups();
  state.groupDraft = index === null ? { index: null, name: '', ids: [] } : { index, name: groups[index].name, ids: [...groups[index].stops] };
  state.selected = null;
  state.station = null;
  state.follow = null;
  clearInterval(stationTimer);
  state.list = 'groupedit';
  renderGroupEditor();
}

function renderGroupEditor() {
  const d = state.groupDraft;
  if (!d) return;
  const body = $('panel-body');
  const byId = new Map(state.stops.map((s2, i) => [s2[0], i]));
  body.replaceChildren(el('h2', {}, d.index === null ? 'Neue Gruppe' : 'Gruppe bearbeiten'),
    el('div', { class: 'sub' }, 'Mehrere Haltestellen als ein Favorit, zum Beispiel alle Haltestellen rund ums Zuhause.'));
  const name = el('input', { type: 'text', class: 'urlbox', placeholder: 'Name der Gruppe, z. B. Zuhause', 'aria-label': 'Name der Gruppe', maxlength: '40', value: d.name });
  name.addEventListener('input', () => { d.name = name.value; });
  body.append(name);
  const list = el('div', { class: 'block' });
  if (!d.ids.length) list.append(el('div', { class: 'empty' }, 'Noch keine Haltestelle in der Gruppe.'));
  for (const id of d.ids) {
    const i = byId.get(id);
    const rm = el('button', { class: 'chip', type: 'button', 'aria-label': 'Entfernen' }, '✕');
    rm.addEventListener('click', () => { d.ids = d.ids.filter((x) => x !== id); renderGroupEditor(); });
    list.append(el('div', { class: 'leg' }, i === undefined ? id : state.stops[i][1], ' ', rm));
  }
  body.append(list);
  body.append(suggestField('Haltestelle hinzufügen', null, (r) => {
    if (!r) return;
    const id = state.stops[r.index][0];
    if (!d.ids.includes(id)) d.ids.push(id);
    renderGroupEditor();
  }, { stationsOnly: true }));
  const note = el('div', { class: 'sub' });
  const save1 = el('button', { class: 'chip go', type: 'button' }, 'Speichern');
  save1.addEventListener('click', () => {
    if (!d.name.trim()) { note.textContent = 'Bitte einen Namen eingeben.'; return; }
    if (!d.ids.length) { note.textContent = 'Bitte mindestens eine Haltestelle hinzufügen.'; return; }
    const groups = getGroups();
    const entry = { name: d.name.trim(), stops: d.ids };
    if (d.index === null) groups.push(entry); else groups[d.index] = entry;
    save('strab.groups', groups);
    state.groupDraft = null;
    startList('favs');
  });
  const cancel = el('button', { class: 'chip', type: 'button' }, 'Abbrechen');
  cancel.addEventListener('click', () => { state.groupDraft = null; startList('favs'); });
  const row = el('div', { class: 'chips' }, save1, cancel);
  if (d.index !== null) {
    const del = el('button', { class: 'chip', type: 'button' }, 'Gruppe löschen');
    del.addEventListener('click', () => {
      const groups = getGroups();
      groups.splice(d.index, 1);
      save('strab.groups', groups);
      state.groupDraft = null;
      startList('favs');
    });
    row.append(del);
  }
  body.append(row, note);
  showPanel();
}

// ---------- Umleitungen heute ----------

async function openDetours() {
  state.selected = null;
  state.station = null;
  state.follow = null;
  state.lineView = null;
  state.journey = null;
  clearInterval(stationTimer);
  state.list = 'detours';
  const ymd = ymdOf(state.sim);
  const body = $('panel-body');
  body.replaceChildren(el('h2', {}, '⚠ Umleitungen und Ersatzverkehr'), el('div', { class: 'sub' }, 'Lade …'));
  showPanel();
  let rows = [];
  try { rows = await api('/api/disruptions', { date: ymd }); } catch (e) { console.error(e); }
  if (state.list !== 'detours') return;
  body.replaceChildren(el('h2', {}, '⚠ Umleitungen und Ersatzverkehr'),
    el('div', { class: 'sub' }, `${fmtDate(ymd)}. Aus den Zielangaben im Fahrplan abgeleitet, keine Störungsmeldungen des KVV. Aktuelle Meldungen stehen auf kvv.de.`));
  if (!rows.length) body.append(el('div', { class: 'empty' }, 'Für diesen Tag sind im Fahrplan keine Umleitungen oder Ersatzverkehre vermerkt.'));
  for (const r of rows) {
    const style = routeStyle([r.line, r.type, r.color, r.textColor]);
    body.append(el('div', { class: 'block' },
      el('div', { class: 'bh' }, pill(r.line, style, () => openLine(r.line)), ` ${r.detour} von ${r.total} Fahrten`),
      el('div', { class: 'sub' }, `Abfahrten von ${hhmm(r.first)} bis ${hhmm(r.last)} Uhr`),
      ...r.headsigns.map((h) => el('div', { class: 'sub' }, h))));
  }
  showPanel();
}
$('btn-detours').addEventListener('click', () => (state.list === 'detours' ? closePanel() : openDetours()));

// ---------- Echtzeit: Anzeige, Meldungen, Puenktlichkeit ----------

function rtGet(pathName) {
  return state.rtBase ? fetch(`${state.rtBase.replace(/\/$/, '')}${pathName}`).then((r) => r.json()) : api(pathName);
}

function setNote() {
  if (STATIC && !TILES) return;
  $('note').textContent = `Positionen nach Fahrplan${state.rt.active ? ', verschoben um Live-Verspätungen, wo verfügbar' : ' (Soll), keine Echtzeit'}. Gebiet: KVV-Netz (gestrichelter Rahmen). Daten: ${state.attribution}. Karte: basemap.de / BKG oder © OpenStreetMap-Mitwirkende. Kein offizielles Angebot des KVV, der KVV haftet nicht für die Inhalte. Ohne Gewähr.`;
}

function updateLive() {
  setNote();
  const box = $('live');
  const r = state.rt;
  if (!r.updated && !r.error) { box.hidden = true; return; }
  box.hidden = false;
  const age = r.feedTime ? Math.round(Date.now() / 1000 - r.feedTime) : null;
  const stale = r.error || age === null || age > 300;
  box.className = stale ? 'live stale' : 'live';
  box.textContent = (r.error && !r.updated) || r.down ? '● Live nicht erreichbar, Anzeige nach Fahrplan' : r.outdated ? `● Live-Quelle hängt (Stand ${hhmm(wallOf(r.feedTime))}), Fahrplan` : `● Live ${r.feedTime ? hhmmss(wallOf(r.feedTime)) : ''}`;
  box.title = r.down ? `Der Live-Server antwortet gerade nicht (${r.error || 'unbekannter Fehler'}). Alle Zeiten sind Fahrplanzeiten ohne Verspätung.` : r.outdated ? 'Der Echtzeit-Stream von gtfs.de liefert gerade keine neuen Daten. Bis er wieder läuft, zeigt die App den Fahrplan (KVV-Daten an Haltestellen gehen weiter).' : `Echtzeit von gtfs.de. ${state.delays.size} Fahrten mit Verspätungsangabe, ${state.canceled.size} Ausfälle.${r.error ? ` Letzter Fehler: ${r.error}` : ''}`;
}

window.strabOpenAlerts = () => openAlerts();
// Android-Schnellstart: Haltestelle über ihre ID öffnen (wartet, bis die Daten geladen sind)
window.strabOpenStationId = (id, tries = 0) => {
  if (window.__strabOpened === id) return; // mehrfacher Aufruf durch die App
  if (!state.stops || !state.stops.length) { if (tries < 40) setTimeout(() => window.strabOpenStationId(id, tries + 1), 250); return; }
  window.__strabOpened = id;
  const i = state.stops.findIndex((st) => st[0] === id);
  if (i >= 0) openStation(i);
};
if (window.__strabOpenId) window.strabOpenStationId(window.__strabOpenId);

// Update-Knopf: neue App lädt und installiert direkt, ältere Apps öffnen den Download im Browser
function updateButton(info) {
  const url = info.url.includes('?') ? info.url : `${info.url}?v=${info.versionCode}`;
  const nat = window.StrabNative;
  if (!nat || !nat.installUpdate) return el('a', { class: 'chip', href: url, target: '_blank', rel: 'noopener' }, 'Herunterladen');
  const b = el('button', { class: 'chip', type: 'button' }, 'Jetzt aktualisieren');
  b.addEventListener('click', () => { b.textContent = 'Lädt …'; b.disabled = true; try { nat.installUpdate(url); } catch { location.href = url; } });
  // Rückmeldung aus der App: 'ok' (Installation gestartet), 'erlaubnis' (Einstellung geöffnet), 'fehler'
  window.strabInstallResult = (r) => {
    b.disabled = false;
    if (r === 'ok') { b.textContent = 'Installation läuft'; return; }
    if (r === 'erlaubnis') { b.textContent = 'Jetzt aktualisieren'; toast('Bitte „Installieren unbekannter Apps“ für STRABFAHRT erlauben und nochmal tippen.'); return; }
    b.textContent = 'Jetzt aktualisieren';
    toast('Direktes Update nicht möglich, öffne den Download.');
    window.open(url, '_blank');
  };
  return b;
}

// Android-App: neue Version unter GitHub-Releases gefunden
window.strabShowUpdate = (info) => {
  if (!info || !info.url || document.getElementById('update')) return;
  if (window.__strabUpdateShown === info.versionCode) return;
  window.__strabUpdateShown = info.versionCode;
  const box = el('div', { id: 'update', role: 'status' },
    el('span', {}, `Neue App-Version ${info.versionName || ''} verfügbar.`),
    // ?v= je Version: sonst liefert der Browser beim Herunterladen teils eine ältere, zwischengespeicherte APK
    updateButton(info));
  const later = el('button', { class: 'chip', type: 'button' }, 'Später');
  later.addEventListener('click', () => box.remove());
  box.append(later);
  document.body.append(box);
};
try { const u = window.StrabNative && window.StrabNative.pendingUpdate(); if (u) setTimeout(() => window.strabShowUpdate(JSON.parse(u)), 1500); } catch { /* alte App */ }
window.strabUpdateResult = (r) => toast(r === 'aktuell' ? 'Du hast die neueste Version.' : 'Update-Prüfung gerade nicht möglich.');
if (window.StrabNative && window.StrabNative.checkUpdateNow) {
  let ver = '';
  try { ver = window.StrabNative.appVersion(); } catch { /* alt */ }
  const btn = el('button', { class: 'chip', type: 'button', title: 'Bei GitHub nach einer neueren App-Version sehen' }, `App ${ver} · Nach Updates suchen`);
  btn.addEventListener('click', () => { window.__strabUpdateShown = null; window.StrabNative.checkUpdateNow(); toast('Suche nach Updates …'); });
  const weiteres = $('btn-detours') && $('btn-detours').parentElement;
  if (weiteres) weiteres.append(btn);
}

async function openAlerts() {
  state.selected = null; state.station = null; state.follow = null; state.lineView = null; state.journey = null;
  clearInterval(stationTimer);
  state.list = 'alerts';
  const body = $('panel-body');
  body.replaceChildren(el('h2', {}, '📢 Meldungen'), el('div', { class: 'sub' }, 'Lade …'));
  showPanel();
  let data = { alerts: [] };
  try { data = await rtGet('/api/alerts'); } catch (e) { console.error(e); }
  if (state.list !== 'alerts') return;
  body.replaceChildren(el('h2', {}, '📢 Meldungen'), el('div', { class: 'sub' }, 'Störungen und Bauarbeiten im KVV-Gebiet, aus dem Echtzeitstream von gtfs.de. Mit ⚠ markiert: von STRABFAHRT selbst erkannte Störungen (viele Ausfälle oder große Verspätungen an einer Stelle). Antippen zeigt die Einzelheiten.'));
  if (!data.alerts.length) body.append(el('div', { class: 'empty' }, 'Gerade keine Meldungen für das Gebiet.'));
  for (const a of data.alerts) {
    const det = el('details', a.inferred ? { class: 'block inferred', open: '' } : { class: 'block' }, el('summary', {}, a.inferred ? `⚠ ${a.header}` : a.header));
    if (a.inferred && a.station) {
      const i = state.stops.findIndex((x) => x[0] === a.station);
      if (i >= 0) { const go = el('button', { class: 'chip', type: 'button' }, 'Haltestelle zeigen'); go.addEventListener('click', () => { const st = state.stops[i]; map.setView([st[2], st[3]], 16); openStation(i); }); det.append(go); }
    }
    if (a.text && a.text !== a.header) det.append(el('div', { class: 'atext' }, a.text));
    if (a.url && /^https?:\/\//.test(a.url)) det.append(el('a', { href: a.url, target: '_blank', rel: 'noreferrer' }, 'Mehr dazu'));
    body.append(det);
  }
  showPanel();
}

async function openStats() {
  state.selected = null; state.station = null; state.follow = null; state.lineView = null; state.journey = null;
  clearInterval(stationTimer);
  state.list = 'stats';
  const body = $('panel-body');
  body.replaceChildren(el('h2', {}, '⏱ Pünktlichkeit'), el('div', { class: 'sub' }, 'Lade …'));
  showPanel();
  let data = { days: 0, lines: [] };
  try { data = await rtGet('/api/stats'); } catch (e) { console.error(e); }
  if (state.list !== 'stats') return;
  if (data.unsupported) {
    body.replaceChildren(el('h2', {}, '⏱ Pünktlichkeit'), el('div', { class: 'empty' }, 'Die Statistik braucht einen dauerhaft laufenden Server mit Speicher. Der kostenlose Live-Dienst liefert nur aktuelle Verspätungen.'));
    showPanel();
    return;
  }
  body.replaceChildren(el('h2', {}, '⏱ Pünktlichkeit'),
    el('div', { class: 'sub' }, data.days
      ? `Mitgeschrieben vom Server, solange die App offen war: ${data.days} Tag${data.days > 1 ? 'e' : ''} (${fmtDate(data.from)} bis ${fmtDate(data.to)}). "Spät" heißt ab 3 Minuten. Nur Fahrten mit Echtzeitangabe.`
      : 'Noch keine Daten. Der Server schreibt mit, sobald Echtzeit läuft und die App geöffnet ist.'));
  if (data.lines.length) {
    const table = el('table');
    table.append(el('tr', { class: 'th' }, el('td', {}, 'Linie'), el('td', { class: 'r' }, 'Fahrten'), el('td', { class: 'r' }, 'Ø'), el('td', { class: 'r' }, 'spät'), el('td', { class: 'r' }, 'Ausfall')));
    for (const l of data.lines.slice(0, 60)) {
      const route = state.meta.routes.find((r) => r[0] === l.line && r[1] === l.type) || [l.line, l.type, '', ''];
      const late = el('td', { class: 'r' }, `${l.latePct} %`);
      if (l.latePct >= 20) late.style.color = '#d32f2f';
      table.append(el('tr', {}, el('td', {}, pill(l.line, routeStyle(route), () => openLine(l.line))), el('td', { class: 'r' }, String(l.trips)),
        el('td', { class: 'r' }, fmtDelay(l.avg)), late, el('td', { class: 'r' }, String(l.canceled))));
    }
    body.append(table);
  }
  showPanel();
}

$('btn-alerts').addEventListener('click', () => (state.list === 'alerts' ? closePanel() : openAlerts()));
$('btn-stats').addEventListener('click', () => (state.list === 'stats' ? closePanel() : openStats()));

// ---------- Darstellung ----------

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('btn-theme').setAttribute('aria-pressed', String(theme === 'dark'));
}
applyTheme(load('strab.theme', null) || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
$('btn-theme').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  save('strab.theme', next);
});

// Optionen als eigenes Fenster (schließt ein offenes Fenster und umgekehrt)
function openSettings() {
  if (!$('panel').hidden) closePanel();
  $('settings').hidden = false;
  document.body.classList.add('settings-open');
  $('collapse').setAttribute('aria-expanded', 'true');
}
function closeSettings() {
  if ($('settings').hidden) return;
  $('settings').hidden = true;
  document.body.classList.remove('settings-open');
  $('collapse').setAttribute('aria-expanded', 'false');
}
$('collapse').addEventListener('click', () => ($('settings').hidden ? openSettings() : closeSettings()));
$('settings-close').addEventListener('click', closeSettings);
// Aus den Optionen geöffnete Listen (Meldungen, Pünktlichkeit, Umleitungen) ersetzen das Optionsfenster
for (const id of ['btn-detours', 'btn-alerts', 'btn-stats']) $(id).addEventListener('click', closeSettings, true);

// Höhe der unteren Leiste als CSS-Variable, damit Kartenhinweise (OSM, Info & Datenschutz) nicht verdeckt werden
if (window.ResizeObserver) new ResizeObserver(() => document.documentElement.style.setProperty('--bar-h', `${$('bar').offsetHeight}px`)).observe($('bar'));

// ---------- Suche ----------

const searchInput = $('search');
const resultsEl = $('results');
let searchSeq = 0;
let searchTimer = null;

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 160);
});
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { resultsEl.hidden = true; return; }
  if (e.key === 'Enter') {
    const first = resultsEl.querySelector('li');
    if (first) first.click();
  }
});
document.addEventListener('click', (e) => { if (!$('searchbox').contains(e.target)) resultsEl.hidden = true; });

async function runSearch() {
  const q = searchInput.value.trim();
  const seq = ++searchSeq;
  if (q.length < 2) { resultsEl.hidden = true; return; }
  let res = [];
  try { res = await api('/api/search', { q }); } catch (e) { console.error(e); }
  // Zug- oder Kursnummer (z. B. "85012", "Kurs 1060"): passende Fahrten von heute, laufende zuerst
  let nums = { trips: [] };
  const digits = q.replace(/^(zug|kurs|nr\.?|nummer)\s*/i, '');
  if (/^\d{2,6}$/.test(digits)) {
    const ymd = ymdOf(state.sim);
    try { nums = await api('/api/tripnum', { q: digits, date: ymd, t: Math.floor(state.sim - dayStart(ymd)) }); } catch (e) { console.error(e); }
  }
  if (seq !== searchSeq) return;
  resultsEl.replaceChildren();
  for (const [pid, id, start, prof, flags, num] of nums.trips || []) {
    const ymd = ymdOf(state.sim);
    state.patterns.set(Number(pid), nums.patterns[pid]);
    state.profiles.set(Number(prof), nums.profiles[prof]);
    const profile = nums.profiles[prof];
    const t = dayStart(ymd) + start;
    const trip = { pid, id, flags: flags || 0, num: num || '', t0: t, end: t + profile[profile.length - 2], prof: profile, k: 0 };
    const pat = nums.patterns[pid];
    const route = state.meta.routes[pat.r];
    const running = state.sim >= trip.t0 && state.sim <= trip.end;
    const li = el('li', { role: 'option' }, `🚆 ${numLabel(trip.num)} · ${route[0]} ${cleanHeadsign(route[0], pat.h) || ''} · ${running ? 'fährt gerade' : state.sim < trip.t0 ? `ab ${hhmm(trip.t0)}` : `beendet ${hhmm(trip.end)}`}`);
    li.addEventListener('click', () => {
      resultsEl.hidden = true;
      searchInput.value = numLabel(trip.num);
      const known = state.trips.find((x) => x.id === trip.id) || trip;
      selectVehicle(known);
      const pos = locate(known, state.sim - (delayOf(known) || 0), true);
      const st = state.stops[pat.s[0]];
      if (pos && Number.isFinite(pos.lat)) map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), 15));
      else map.setView([st[2], st[3]], Math.max(map.getZoom(), 14));
    });
    resultsEl.append(li);
  }
  for (const r of res) {
    const li = el('li', { role: 'option' }, r.name);
    li.addEventListener('click', () => {
      resultsEl.hidden = true;
      searchInput.value = r.name;
      map.setView([r.lat, r.lon], Math.max(map.getZoom(), 16));
      openStation(r.index);
    });
    resultsEl.append(li);
  }
  if (!res.length && !(nums.trips || []).length) resultsEl.append(el('li', {}, 'Nichts gefunden'));
  resultsEl.hidden = false;
}

// ---------- Installieren (PWA) ----------

let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  $('btn-install').hidden = false;
});
$('btn-install').addEventListener('click', async () => {
  if (!installEvent) return;
  installEvent.prompt();
  try { await installEvent.userChoice; } catch { /* abgebrochen */ }
  installEvent = null;
  $('btn-install').hidden = true;
});
if (!window.STRAB_NATIVE && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  try { navigator.serviceWorker.register('sw.js').catch(() => {}); } catch { /* im eingebetteten Rahmen nicht erlaubt */ }
}

// ---------- Start ----------

// Nur fuer automatische Tests: mit "dbg" im Hash ist der Zustand im Browser erreichbar
if (new URLSearchParams(location.hash.slice(1)).has('dbg')) window.__strab = { state, map, renderVehiclePanel, delayFromFix, delayOf };

// iPhone/iPad in Safari: einmal zeigen, wie man STRABFAHRT als App auf den Home-Bildschirm legt
(function iosInstallHint() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
  if (!ios || standalone || window.StrabNative || load('strab.iosHint', false)) return;
  const show = () => {
    if (document.querySelector('dialog[open]')) { setTimeout(show, 5000); return; }
    const close = el('button', { type: 'button', class: 'go' }, 'Verstanden');
    const later = el('button', { type: 'button' }, 'Später');
    const box = el('section', { id: 'ioshint', role: 'dialog', 'aria-label': 'Als App installieren' },
      el('b', {}, '📲 STRABFAHRT als App'),
      el('div', {}, 'Unten auf ', el('b', {}, 'Teilen'), ' (□↑) tippen, dann ', el('b', {}, '„Zum Home-Bildschirm“'), '. Danach startet STRABFAHRT wie eine App, im Vollbild und mit Erinnerungen.'),
      el('div', { class: 'rbtns' }, close, later));
    close.addEventListener('click', () => { save('strab.iosHint', true); box.remove(); });
    later.addEventListener('click', () => box.remove());
    document.body.append(box);
  };
  setTimeout(show, 8000);
})();

async function init() {
  const [meta, stops] = await Promise.all([api('/api/meta'), api('/api/stops')]);
  state.meta = meta;
  state.stops = stops;
  stops.forEach((st, i) => { if (st[4] >= 0) { if (!state.children.has(st[4])) state.children.set(st[4], []); state.children.get(st[4]).push(i); } });
  try {
    const shapes = await api('/api/shapes');
    for (const [k, v] of Object.entries(shapes.segs)) shapeData.set(k, v);
  } catch { /* ohne Gleisgeometrie fahren Fahrzeuge in Luftlinie */ }

  // Stationen = Eltern oder Halte ohne Eltern, die auch bedient werden
  const parentsWithKids = new Set();
  stops.forEach((s) => { if (s[4] >= 0) parentsWithKids.add(s[4]); });
  stops.forEach((s, i) => {
    const isStation = s[6] === 1 || s[4] < 0;
    if (!isStation) return;
    if (s[6] === 1 && !parentsWithKids.has(i)) return;
    state.stations.push({ index: i, lat: s[2], lon: s[3], name: s[1] });
  });

  state.attribution = (meta.feeds && meta.feeds.length ? meta.feeds.map((f) => f.attribution) : ['KVV (CC0)']).join('; ');
  if (!(STATIC && !TILES)) $('note').textContent = `Positionen nach Fahrplan (Soll), keine Echtzeit. Daten: ${state.attribution}. Karte: basemap.de / BKG oder © OpenStreetMap-Mitwirkende. Kein offizielles Angebot des KVV, der KVV haftet nicht für die Inhalte. Ohne Gewähr.`;
  if (STATIC && !TILES) {
    document.body.classList.add('static');
    const groups = [[], [], []];
    for (const [a, b, g] of await api('/api/network')) groups[g].push([a, b]);
    state.networkGroups = groups;
    $('note').textContent = 'Vorschau ohne Kartenkacheln, das Liniennetz ist schematisch (Luftlinie zwischen Haltestellen). Positionen nach Fahrplan (Soll), keine Echtzeit. Daten: ' + state.attribution + '. Kein offizielles Angebot des KVV, der KVV haftet nicht für die Inhalte. Ohne Gewähr.';
  }
  // Echtzeit: vom eigenen Server oder, in der statischen Variante, von einem Live-Server (STRAB_RT_URL)
  let rtBase = STATIC ? (window.STRAB_RT_URL || '') : '';
  // App: Live-Adresse aus config.json der Webseite, damit sie ohne neue APK geaendert werden kann
  if (STATIC && !rtBase && window.STRAB_DATA_URL) {
    try { rtBase = (await (await fetch(`${window.STRAB_DATA_URL}config.json`, { cache: 'no-cache' })).json()).rtUrl || ''; } catch { /* offline */ }
  }
  if (meta.realtime || rtBase) {
    const poll = async () => {
      try {
        const q = hitOnce; hitOnce = '';
        const j = rtBase ? await (await fetch(`${rtBase.replace(/\/$/, '')}/api/delays${q}`)).json() : await api('/api/delays');
        if (!j || j.enabled === false) return;
        // Quelle hängt (Stand älter als 20 Min.): alte Verspätungen nicht mehr anzeigen, sonst wären sie falsch
        const old = j.feedTime && Date.now() / 1000 - j.feedTime > 1200;
        state.delays = old ? new Map() : new Map(Object.entries(j.d || {}).map(([k, v]) => [k, Number(v)]));
        state.holds = old ? new Map() : new Map(Object.entries(j.h || {}));
        const off0 = wallNow() - Date.now() / 1000;
        state.kvvShared = old ? new Map() : new Map(Object.entries(j.k || {}).map(([k, v]) => [k, Number(v)]));
        state.standing = old ? new Map() : new Map(Object.entries(j.s || {}).map(([k, v]) => [k, [Number(v[0]) + off0, Number(v[1]) + off0]]));
        state.skips = old ? new Map() : new Map(Object.entries(j.x || {}).map(([k, v]) => [k, new Set(v.map(Number))]));
        state.reports = old ? new Map() : new Map(Object.entries(j.rp || {}).map(([k, v]) => [k, [Number(v[0]), Number(v[1]) + off0]]));
        // Eigene, gerade gesendete Position behalten, falls der Server sie noch nicht kennt
        const ownCrowd = gpsShare.trip && state.crowd.get(gpsShare.trip);
        state.crowd = old ? new Map() : new Map(Object.entries(j.gp || {}).map(([k, v]) => [k, [Number(v[0]), Number(v[1]) + off0, Number(v[2]) || 1]]));
        if (ownCrowd && (!state.crowd.has(gpsShare.trip) || state.crowd.get(gpsShare.trip)[1] < ownCrowd[1])) state.crowd.set(gpsShare.trip, ownCrowd);
        state.units = new Map();
        for (const [k, n] of Object.entries(j.ul || {})) state.units.set(k, { n: Number(n), live: false });
        for (const [k, n] of Object.entries(j.u || {})) state.units.set(k, { n: Number(n), live: true });
        const off = wallNow() - Date.now() / 1000;
        state.course = old ? new Map() : new Map(Object.entries(j.p || {}).map(([k, v]) => [k, v.map((x, i) => (i % 2 ? Number(x) : Number(x) + off))]));
        // Ausfälle: gtfs.de und KVV (ganze Fahrt fällt laut KVV an mehreren Haltestellen aus, nirgends normal gemeldet)
        state.canceled = old ? new Set() : new Set([...(j.c || []), ...(j.kc || [])]);
        state.kvvCanceled = old ? new Set() : new Set(j.kc || []);
        // Einzelne Halte entfallen laut KVV: wie ausgelassene Halte behandeln (Stationen, nicht Steige)
        if (!old) for (const [t, sts] of Object.entries(j.kx || {})) {
          const set = state.skips.get(t) || new Set();
          for (const x of sts) set.add(Number(x));
          state.skips.set(t, set);
        }
        state.reasons = old ? new Map() : new Map(Object.entries(j.r || {}));
        state.rt = { active: !!j.updated && !old, outdated: old, updated: j.updated, feedTime: j.feedTime, error: j.error, okAt: Date.now() };
        if (!old) notifyIncidents(j.inc || []);
      } catch (e) {
        state.rt = { ...state.rt, error: e.message };
        // Live-Server länger als 3 Minuten nicht erreichbar (z. B. Kontingent aufgebraucht): alte Verspätungen nicht weiter zeigen
        if (Date.now() - (state.rt.okAt || 0) > 180000) {
          state.delays = new Map(); state.course = new Map(); state.canceled = new Set(); state.reasons = new Map();
          state.rt = { ...state.rt, active: false, down: true };
        }
      }
      updateLive();
      scheduleWebAlarms();
      if (state.list === 'route' && journeyBox && journeyBox.isConnected && state.journeys && state.journeys.length) renderJourneys(journeyBox);
    };
    state.rtBase = rtBase;
    syncNative();
    // Anonymer Zähler: der erste Live-Abruf nach dem Start trägt ?hit=, ohne Kennung, nichts wird auf dem Gerät gespeichert
    let hitOnce = `?hit=${window.StrabNative ? 'app' : 'web'}&n=${Math.random().toString(36).slice(2, 8)}`;
    // Erster Abruf kann ein älterer Zwischenstand sein (schnelle Antwort nach einer Pause): kurz darauf frisch nachladen
    poll().then(() => { if (state.rt.feedTime && Date.now() / 1000 - state.rt.feedTime > 100) setTimeout(poll, 5000); });
    setInterval(poll, 30000);
    // Verfolgtes oder gewähltes Fahrzeug einmal pro Minute direkt beim KVV nachfragen (an seinem nächsten Halt)
    const pollLive = async () => {
      const id = state.follow || (state.selected && state.selected.id);
      if (!id || state.demo || document.visibilityState !== 'visible' || Math.abs(state.sim - wallNow()) > 120) return;
      const prev = state.kvvLive.get(id);
      if (prev && Date.now() - prev.at < 55000) return;
      try {
        const j = await rtGet(`/api/trip?id=${encodeURIComponent(id)}&live=1`);
        if (j && j.at) state.kvvLive.set(id, { delay: j.delay, at: Date.now(), stop: j.at });
        if (state.kvvLive.size > 20) state.kvvLive.delete(state.kvvLive.keys().next().value);
      } catch { /* nächster Versuch in einer Minute */ }
    };
    setInterval(pollLive, 15000);
    // Zurück aus dem Hintergrund oder nach der Tastensperre: sofort frische Live-Daten holen statt auf den nächsten Takt zu warten
    let lastWake = 0;
    const wake = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastWake < 4000) return;
      lastWake = Date.now();
      poll();
      if (!$('panel').hidden) refreshPanel();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('pageshow', wake);
    window.strabResume = wake;
    if (!state.attribution.includes('Echtzeit')) state.attribution += `; ${meta.rtAttribution || 'Echtzeit: gtfs.de (CC BY-SA 4.0)'}`;
    $('btn-alerts').hidden = false;
    $('btn-stats').hidden = false;
  }
  const h = readHash();
  const [s, w, n, e] = meta.bbox;
  if (h && h.z !== null) map.setView([h.lat, h.lon], h.z);
  else map.setView([49.009, 8.404], 12); // Start in Karlsruhe, das ganze Gebiet wäre zu weit herausgezoomt
  if (h) for (const k of h.ol) if (overlays[k]) { overlays[k].addTo(map); $(`ovl-${k}`).checked = true; }
  map.setMaxBounds([[s - 0.3, w - 0.4], [n + 0.3, e + 0.4]]);
  // Gebietsgrenze: dünner gestrichelter Rahmen
  const frame = { color: '#8a94a6', weight: 1.5, dashArray: '6 6', interactive: false };
  if (meta.area && meta.areaCell) L.polyline(areaOutline(meta), frame).addTo(map);
  else L.rectangle([[s, w], [n, e]], { ...frame, fill: false }).addTo(map);

  resizeCanvas();
  writeHash();
  const idOf = (id) => stops.findIndex((x) => x[0] === id);
  const boardIdx = h && h.tafel ? h.tafel.split('~').map(idOf).filter((i) => i >= 0) : [];
  if (boardIdx.length) {
    openBoard(boardIdx);
  } else if (h && h.rt) {
    const [a, b] = h.rt.split('~');
    const fa = specFromLink(a);
    const tb = specFromLink(b);
    if (fa && tb) {
      state.route = { from: fa, to: tb };
      openRoute(true);
    }
  } else if (h && h.st && idOf(h.st) >= 0) {
    openStation(idOf(h.st));
  }
}

init().then(() => requestAnimationFrame(tick)).catch((e) => {
  console.error(e);
  $('count').textContent = 'Start fehlgeschlagen';
});
