/*
 * POST /api/place: what people say about one restaurant, café or hotel, from a Google search of its reviews.
 * Body: { name, area?, city?, kind? }   Reply: { profile } or { error }
 *
 * Two steps, because Google Search and a fixed answer shape can't be asked together: first Gemini searches and
 * writes what reviews say, then it puts that into the profile below. Anything not found stays empty (never guessed).
 * Signed-in Logtra users only.
 */
const { geminiKey, safeError, cors, signedIn } = require('./_page');

const S = (description) => ({ type: 'STRING', description });
const LIST = (description) => ({ type: 'ARRAY', items: { type: 'STRING' }, description });
const SCHEMA = {
  type: 'OBJECT',
  properties: {
    rating: S('the rating and where, e.g. "4.3 on Google (12k reviews)", or empty'),
    price: S('price for two for food places, or per night for a stay, e.g. "₹600 for two", or empty'),
    hours: S('opening hours, short, or empty'),
    signature: LIST('the signature dish or dishes it is famous for (for a stay: what it is famous for)'),
    popular: LIST('other popular dishes people order, at most 8'),
    morning: LIST('what is best to have there in the morning (breakfast), if it is open then'),
    afternoon: LIST('what is best at lunch time'),
    evening: LIST('what is best in the evening or at dinner'),
    quantity: S('portion size, a few words, or empty'),
    quality: S('food quality and taste, a few words, or empty'),
    fresh: S('how fresh the food is, a few words, or empty'),
    ambience: S('the ambience and seating, a few words, or empty'),
    service: S('customer service, a few words, or empty'),
    wait: S('waiting time, a few words, e.g. "15–30 min on weekends", or empty'),
    busy: S('the busiest times, or empty'),
    parking: S('parking, a few words, or empty'),
    restroom: S('restrooms, a few words, or empty'),
    goodFor: LIST('who it suits: family, friends, couple, solo, kids, work'),
    diet: S('veg, non-veg or both, or empty'),
    rooms: S('for a stay: the rooms, or empty'),
    clean: S('for a stay: cleanliness, or empty'),
    location: S('for a stay: the location and what is near, or empty'),
    amenities: LIST('for a stay: amenities (pool, breakfast, wifi…)'),
    tips: LIST('short tips from reviewers, at most 4'),
  },
};

const MODELS = () => [...new Set([process.env.GEMINI_MODEL || 'gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest'])];
async function gemini(key, model, body, ms) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
  }).catch((e) => ({ ok: false, status: 504, json: async () => ({ error: { message: String((e && e.message) || e) } }) }));
  const out = await r.json().catch(() => ({}));
  if (!r.ok) return { status: r.status, error: safeError(out.error && out.error.message) || 'Gemini could not answer.' };
  return { text: ((out.candidates && out.candidates[0] && out.candidates[0].content && out.candidates[0].content.parts) || []).map((p) => p.text || '').join('').trim() };
}
const str = (v, n = 160) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n).map((x) => str(x, 60)).filter(Boolean) : []);

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  const key = geminiKey();
  if (!key) return res.status(503).json({ error: 'Not set up yet.' });
  if (!(await signedIn(req))) return res.status(401).json({ error: 'Sign in first.' });
  const b = req.body || {};
  const name = str(b.name, 100), where = [str(b.area, 60), str(b.city, 50)].filter(Boolean).join(', '), kind = str(b.kind, 40);
  if (!name) return res.status(400).json({ error: 'Which place?' });
  const stay = /hotel|resort|villa|stay|hostel|homestay|lodge|inn|guest/i.test(kind);
  const started = Date.now();
  /* 1. search what reviews say */
  let notes = '', last = { status: 502, error: 'Could not find reviews.' };
  const ask = `Search Google reviews, Zomato, Tripadvisor and food blogs for "${name}"${where ? ' in ' + where : ''}${kind ? ' (' + kind + ')' : ''}. ` +
    (stay ? 'Write what guests say: rating, price per night, rooms, cleanliness, location, service, amenities, food, parking, and tips.'
      : 'Write what diners say: rating, price for two, opening hours, signature dish, popular dishes, what is best in the morning, at lunch and in the evening, portion size, taste and quality, freshness, ambience and seating, customer service, waiting time, busiest times, parking, restrooms, who it suits, veg or non-veg, and tips.') +
    ' Short lines. Only what you find; say "not mentioned" for the rest.';
  /* with Google Search on two models; then, if search is busy or used up, from what Gemini knows of the place */
  let searched = true;
  const tries = [...MODELS().slice(0, 2).map((m) => [m, true]), ...MODELS().map((m) => [m, false])];
  for (const [model, withSearch] of tries) {
    const left = 36000 - (Date.now() - started);
    if (left < 6000) break;
    const r = await gemini(key, model, {
      contents: [{ parts: [{ text: ask + (withSearch ? '' : ' Search is not available: answer from what you know about this exact place, and say "not known" when unsure.') }] }],
      ...(withSearch ? { tools: [{ google_search: {} }] } : {}), generationConfig: { temperature: 0.2 },
    }, Math.min(left, withSearch ? 18000 : 12000));
    if (r.text) { notes = r.text; searched = withSearch; break; }
    last = r;
    console.log('place:', model, withSearch, r.status, r.error);
  }
  if (!notes) return res.status(last.status === 429 ? 429 : 502).json({ error: last.status === 429 ? 'Today’s free Gemini use is up. Try again tomorrow.' : 'Gemini said: ' + last.error });
  /* 2. into the profile */
  for (const model of MODELS()) {
    if (Date.now() - started > 50000) break;
    const r = await gemini(key, model, {
      contents: [{ parts: [{ text: `Put these review notes about "${name}" into the fields. Leave a field empty when the notes don't say it ("not mentioned" = empty). Never add anything.\n\n${notes}` }] }],
      generationConfig: { temperature: 0.1, responseMimeType: 'application/json', responseSchema: SCHEMA },
    }, Math.min(14000, 56000 - (Date.now() - started)));
    if (!r.text) { last = r; continue; }
    let g; try { g = JSON.parse(r.text); } catch { continue; }
    const profile = {};
    for (const [k, v] of Object.entries(SCHEMA.properties)) {
      const val = v.type === 'ARRAY' ? arr(g[k], 8) : str(g[k], 160);
      if (Array.isArray(val) ? val.length : val && !/^not (mentioned|known|found)/i.test(val)) profile[k] = val;
    }
    profile.at = new Date().toISOString().slice(0, 10);
    if (!searched) profile.known = 'From what Gemini knows (search was busy)';
    return res.status(200).json({ profile });
  }
  return res.status(502).json({ error: 'Could not put the reviews together. ' + (last.error ? 'Gemini said: ' + last.error : 'Try again.') });
};
module.exports.config = { maxDuration: 60 };
