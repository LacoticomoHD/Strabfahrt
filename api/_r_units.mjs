import crypto from 'node:crypto';
import { getLive, send, reportUnits } from './_live.mjs';

// Fahrgast meldet die Fahrzeugzahl: POST /api/units?id=<Fahrt-ID>&n=1|2|3  ->  { ok, n }
// Gegen Mehrfachmeldungen merkt sich der Server eine gekürzte Prüfsumme der Adresse, höchstens eine Stunde.
export default async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'nur POST' }, 0, 0);
  const q = new URL(req.url, 'http://x').searchParams;
  const id = q.get('id') || '';
  const n = Number(q.get('n'));
  if (!id || id.length > 200 || ![1, 2, 3].includes(n)) return send(res, 400, { error: 'id oder n fehlt' }, 0, 0);
  try {
    const rt = await getLive();
    if (!rt.tripIndex.has(id)) return send(res, 404, { ok: false, error: 'Fahrt unbekannt' }, 0, 0);
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
    const who = crypto.createHash('sha256').update(`strab-units|${ip}`).digest('hex').slice(0, 12);
    const r = reportUnits(id, n, who);
    send(res, r.ok ? 200 : 429, r, 0, 0);
  } catch (e) {
    send(res, 502, { error: String(e.message || e) }, 0, 0);
  }
}
