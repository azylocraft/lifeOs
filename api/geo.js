/*
 * POST /api/geo: where saved places are, so Logtra's map can pin them.
 * Body: { q: ["Sky Deck Café, Besant Nagar, Chennai", …] } (at most 20)
 * Reply: { at: [[lat, lng] | null, …] } in the same order.
 * Asked of Photon (photon.komoot.io, OpenStreetMap's data); only the place names are sent.
 * Signed-in Logtra users only.
 */
const { cors, signedIn } = require('./_page');

async function one(q) {
  try {
    const r = await fetch('https://photon.komoot.io/api/?limit=1&q=' + encodeURIComponent(q), {
      headers: { 'user-agent': 'Logtra/1.0 (+https://logtra.vercel.app)' },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const c = j && j.features && j.features[0] && j.features[0].geometry && j.features[0].geometry.coordinates;
    return Array.isArray(c) && c.length === 2 ? [Number(c[1].toFixed(5)), Number(c[0].toFixed(5))] : null;
  } catch {
    return null;
  }
}

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (!(await signedIn(req))) return res.status(401).json({ error: 'Sign in first.' });
  const q = Array.isArray((req.body || {}).q) ? req.body.q.slice(0, 20).map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 160)) : [];
  if (!q.length) return res.status(400).json({ error: 'Send the places.' });
  const at = [];
  /* a few at a time, to be kind to the free service */
  for (let i = 0; i < q.length; i += 4) at.push(...(await Promise.all(q.slice(i, i + 4).map((x) => (x ? one(x) : null)))));
  return res.status(200).json({ at });
};
