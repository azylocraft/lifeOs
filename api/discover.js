/*
 * POST /api/discover: "Find something new" for Logtra's Saved shelf. Ideas to try that are not saved yet:
 * recipes for tonight (from the ingredients you have, a meal, a cuisine, a diet), events on in a city,
 * restaurants and cafés in a city, films and shows out now, books and games people are talking about.
 * Google Gemini answers, searching Google for what is current (events, films, places). Films, books and
 * games get a picture from Wikipedia when it has one.
 *
 * Body: { kind: 'recipes'|'events'|'eats'|'cafes'|'watch'|'reads'|'play', city?, query?, meal?, cuisine?, diet?,
 *         ingredients?: [], only?: bool (only these ingredients), eventKinds?: [], saved?: [titles already saved] }
 * Reply: { list: [ { title, line, why, kind, city, area, date, venue, year, by, genre, where, url, image, recipe? } ] }
 * Signed-in Logtra users only; the same GEMINI_API_KEY as the voice and the save reader.
 */
const { geminiModels, placePic, geminiKey, safeError, cors, signedIn } = require('./_page');

const KINDS = ['recipes', 'events', 'activities', 'eats', 'cafes', 'watch', 'reads', 'play'];
/* the JSON list in an answer: in a ```json block, or the first "[{" … "]" that reads (a searched answer also carries
   citation marks like [1] and [2, 3], which are not the list); objects one by one when the list as a whole won't read */
function listIn(text) {
  const tries = [];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) tries.push(fence[1]);
  const start = text.search(/\[\s*\{/), end = text.lastIndexOf(']');
  if (start >= 0 && end > start) tries.push(text.slice(start, end + 1));
  for (const t of tries) {
    /* citation marks outside strings ([1], [2, 3]) and trailing commas */
    const clean = t.replace(/\[\d+(?:,\s*\d+)*\](?![^"]*"(?:[^"]*"[^"]*")*[^"]*$)/g, '').replace(/,\s*([\]}])/g, '$1');
    for (const c of [t, clean]) { try { const v = JSON.parse(c); if (Array.isArray(v)) return v; } catch { /* next */ } }
  }
  /* last: every {...} that reads on its own */
  const out = [];
  for (const m of text.matchAll(/\{[^{}]*\}/g)) { try { const o = JSON.parse(m[0]); if (o && o.title) out.push(o); } catch { /* skip */ } }
  return out;
}
/* a searched answer written in prose, put into the list's shape by Gemini (no search this time, a fixed answer shape) */
const ITEM = { type: 'OBJECT', properties: Object.fromEntries(['title', 'line', 'why', 'kind', 'date', 'time', 'venue', 'area', 'city', 'country', 'price', 'url', 'year', 'by', 'genre', 'where'].map((k) => [k, { type: 'STRING' }]).concat([['tags', { type: 'ARRAY', items: { type: 'STRING' } }]])), required: ['title'] };
let shapeErr = '';
async function shapeList(key, model, notes, asked, ms) {
  shapeErr = '';
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts: [{ text: `This was asked:\n${asked}\n\nThis was found:\n${notes.slice(0, 12000)}\n\nPut every real item found into the list, with its fields; "" for anything not said. Never add items that were not found.` }] }],
      generationConfig: { temperature: 0.1, responseMimeType: 'application/json', responseSchema: { type: 'ARRAY', items: ITEM } },
    }),
    signal: AbortSignal.timeout(Math.max(5000, ms)),
  });
  if (!r.ok) { const e = await r.json().catch(() => ({})); shapeErr = r.status + ' ' + String((e.error && e.error.message) || '').slice(0, 80); return []; }
  const out = await r.json().catch(() => ({}));
  const t = ((out.candidates && out.candidates[0] && out.candidates[0].content && out.candidates[0].content.parts) || []).map((p) => p.text || '').join('');
  try { const v = JSON.parse(t); if (!Array.isArray(v)) shapeErr = 'not a list'; return Array.isArray(v) ? v : []; } catch { shapeErr = 'unreadable: ' + t.slice(0, 60); return []; }
}
/* the days a "when" means, from today (YYYY-MM-DD) */
function range(when, today) {
  const d = new Date(today + 'T00:00:00Z'), day = (n) => new Date(d.getTime() + n * 86400000).toISOString().slice(0, 10);
  const dow = d.getUTCDay(), toSat = (6 - dow + 7) % 7;
  switch (when) {
    case 'today': return [today, today, 'today'];
    case 'tomorrow': return [day(1), day(1), 'tomorrow'];
    case 'weekend': return dow === 0 ? [today, today, 'this weekend (today, Sunday)'] : [day(toSat), day(toSat + 1), 'this weekend'];
    case 'week': return [today, day(6), 'in the next 7 days'];
    case 'big': return [today, day(180), 'in the next 6 months'];
    default: return [today, day(30), 'in the next 30 days'];
  }
}
const str = (v, n = 160) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);

function ask(b, today) {
  const city = str(b.city, 60), q = str(b.query, 120), avoid = arr(b.saved, 40).map((x) => str(x, 60)).filter(Boolean);
  const not = avoid.length ? `\nLeave out these, already saved: ${avoid.join('; ')}.` : '';
  const shape = (fields) => `\nAnswer with only a JSON array (no other words) of objects with these keys: ${fields}. Use "" for anything unknown.`;
  switch (b.kind) {
    case 'recipes': {
      const ing = arr(b.ingredients, 20).map((x) => str(x, 30)).filter(Boolean);
      return `Suggest 6 home recipes${b.meal ? ' for ' + str(b.meal, 20) : ''}${b.cuisine ? ', ' + str(b.cuisine, 30) + ' cuisine' : ''}${b.diet ? ', ' + str(b.diet, 30) : ''}${q ? ', matching "' + q + '"' : ''}.`
        + (ing.length ? ` They should use ${ing.join(', ')}${b.only ? ' and only basic pantry items besides (salt, oil, spices, water)' : ''}.` : '')
        + ' Prefer ones popular with Indian home cooks when no cuisine is given. Quantities in metric or cups and spoons.'
        + not + shape('title, line (one short line on why it is nice), recipe: {name, time, serves, cuisine, meal (breakfast|lunch|dinner|snack|dessert|drink), diet: [..], ingredients: ["200 g paneer", …], steps: ["…", …], calories (per serving, a number), protein (grams per serving, a number), cost (rough cost in rupees for all of it, a number)}');
    }
    case 'events': {
      const [from, to, said] = range(str(b.when, 10), today);
      const kinds = arr(b.eventKinds, 8).map((x) => str(x, 24)).filter(Boolean);
      const where = city || 'Chennai, India';
      return (b.when === 'big'
        ? `Search for the biggest events coming up ${said} (${from} to ${to}) that people from ${where} would travel for: major concerts and tours, big festivals, sports finals and tournaments, expos and fan events, in ${where}, elsewhere in that country and abroad`
        : `Search for events happening in ${where} ${said} (${from} to ${to})`)
        + `${kinds.length ? ' of these kinds: ' + kinds.join(', ') : ''}${q ? ', about "' + q + '"' : ''}. Look at event and ticket sites for that city. List up to 12 real ones with their dates, most popular first.`
        + not + shape('title, kind (concert, comedy, festival, theatre, sports, exhibition, market, workshop, nightlife, kids, party…), date (YYYY-MM-DD, the first day), time (e.g. "7 pm"), venue, area, city, country, price (e.g. "From ₹499", "Free"), tags (up to 3 short labels such as "Kids friendly", "Outdoor", "Sold fast"), why (a few words), url (its page or ticket page, if found)');
    }
    case 'activities': {
      const kinds = arr(b.eventKinds, 8).map((x) => str(x, 24)).filter(Boolean);
      const where = city || 'Chennai, India';
      const [from, to, said] = range(str(b.when, 10), today);
      return `Search for things to do and activities in ${where} that are open or running ${said} (${from} to ${to})${kinds.length ? ', of these kinds: ' + kinds.join(', ') : ' (workshops and classes, adventure, outdoors, tours and walks, games and arcades, wellness, water sports, art and craft, food experiences, kids, volunteering)'}${q ? ', about "' + q + '"' : ''}. Bookable experiences and always-on places both count. List up to 12 real ones, most loved first.`
        + not + shape('title, kind (workshop, class, adventure, outdoors, tour, games, wellness, water sports, art, food experience, kids, volunteering…), time (when it runs, e.g. "Sat–Sun 6 am", "daily 10 am–8 pm"), date (YYYY-MM-DD if it is on one day, else ""), venue, area, city, country, price (e.g. "From ₹999", "Free"), tags (up to 3 short labels such as "Kids friendly", "All 7 days", "Beginner friendly", "Indoor"), why (a few words), url (its page or booking page, if found)');
    }
    case 'eats': case 'cafes':
      return `Search for the ${b.kind === 'cafes' ? 'cafés and coffee shops' : 'restaurants'} people love most in ${city || 'Chennai, India'}${b.cuisine ? ', ' + str(b.cuisine, 30) + ' food' : ''}${q ? ', matching "' + q + '"' : ''}. List up to 10 real places that are open now.`
        + not + shape('title (the place name), kind (e.g. South Indian restaurant, café, bakery), area, city, why (what to order or why it is loved, a few words)');
    case 'watch':
      return `Search for what to watch now (${today}): films in cinemas in ${city || 'India'}, and films and series trending on streaming this week${b.genre ? ', ' + str(b.genre, 30) : ''}${q ? ', matching "' + q + '"' : ''}. List up to 12, mixed.`
        + not + shape('title, kind (film or show), year, genre, where (In cinemas, Netflix, Prime Video, JioHotstar…), by (director or creator), why (a few words)');
    case 'reads':
      return `Search for books people are loving and talking about now (${today})${b.genre ? ', ' + str(b.genre, 30) : ''}${q ? ', matching "' + q + '"' : ''}. List up to 12.`
        + not + shape('title, by (author), year, genre, why (a few words)');
    case 'play':
      return `Search for games people are playing and loving now (${today}), on phone, PC and consoles${q ? ', matching "' + q + '"' : ''}. List up to 12.`
        + not + shape('title, by (studio), year, genre, where (platforms), why (a few words)');
    default: return '';
  }
}

/* a picture for a film, a book or a game, from Wikipedia */
async function wikiPic(title, kind) {
  const tries = kind === 'watch' ? [title + ' (film)', title + ' (TV series)', title] : kind === 'reads' ? [title + ' (novel)', title + ' (book)', title] : [title + ' (video game)', title];
  for (const t of tries) {
    try {
      const r = await fetch('https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(t.replace(/ /g, '_')), { headers: { 'user-agent': 'Logtra/1.0 (+https://logtra.vercel.app)' }, signal: AbortSignal.timeout(3500) });
      if (!r.ok) continue;
      const j = await r.json();
      if (j.type === 'disambiguation') continue;
      const src = (j.thumbnail && j.thumbnail.source) || '';
      if (src) return src.replace(/\/\d+px-/, '/400px-');
    } catch { /* none */ }
  }
  return '';
}

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  const key = geminiKey();
  if (!key) return res.status(503).json({ error: 'Finding new things is not set up yet.' });
  if (!(await signedIn(req))) return res.status(401).json({ error: 'Sign in first.' });
  const b = req.body || {};
  if (!KINDS.includes(b.kind)) return res.status(400).json({ error: 'Which kind?' });
  const today = new Date().toISOString().slice(0, 10);
  const search = b.kind !== 'recipes';
  try {
    /* one model after another, with Google Search first and then without it (search can be busy, used up or
       not allowed on a model): the first answer that holds a list wins */
    const prompt = ask(b, today) + '\nOnly real things; never invent places, events or titles.';
    /* a searched question reads best as a plain question: the same ask, without the answer's shape, written one per line
       (the list step below puts it into shape) */
    const searchPrompt = ask(b, today).split('\nAnswer with only a JSON array')[0] +
      (['events', 'activities'].includes(b.kind) ? '\nSearch event, ticket and listing sites (BookMyShow, District, Insider, AllEvents, Eventbrite, Ticketmaster, Meetup, Paytm Insider) and local news.' : '') +
      '\nWrite each one on its own line: its name, kind, date, time, venue, area, city, price and link. Only real ones you find.';
    /* from what Gemini knows: for events it may not know this month's, so the ones that happen there every year at this
       time count too, marked as usual (no made-up dates) */
    const knowPrompt = prompt + (['events'].includes(b.kind)
      ? '\nSearch is not available now: answer from what you know. List events announced for those dates, and also the well-known annual or regular events that usually happen in that place at that time of year (leave their date "" and say "Usually in <month>" in why). Never invent an event.'
      : b.kind === 'activities'
        ? '\nSearch is not available now: answer from what you know. List well-known places and experiences in that city that run all year (studios and classes, adventure and trampoline parks, trails and treks, tours and heritage walks, game zones, spas, water sports, cooking classes, volunteering); "time" is when they are usually open. Never invent a place.'
        : '\nSearch is not available now: answer from what you know.');
    const started = Date.now();
    const models = await geminiModels(key);
    /* one searched try (slow, and often refused when asked for a fixed shape), then from what Gemini knows, model after model */
    const tries = [...(search ? [[models[0], true]] : []), ...models.map((m) => [m, false])];
    let raw = [], last = { status: 502, error: 'Could not find any right now.' };
    const tried = [];
    for (const [model, withSearch] of tries) {
      const left = 50000 - (Date.now() - started);
      if (left < 7000) break;
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ parts: [{ text: withSearch ? searchPrompt : knowPrompt }] }],
          ...(withSearch ? { tools: [{ google_search: {} }] } : {}),
          generationConfig: { temperature: 0.5 },
        }),
        signal: AbortSignal.timeout(Math.min(left - 2000, withSearch ? 25000 : 15000)),
      }).catch((e) => ({ ok: false, status: 504, json: async () => ({ error: { message: String((e && e.message) || e) } }) }));
      const out = await r.json().catch(() => ({}));
      const tag = model.replace('gemini-', '').replace('-latest', '') + (withSearch ? '+search' : '');
      if (!r.ok) { last = { status: r.status, error: safeError(out.error && out.error.message) || 'Could not find any right now.' }; tried.push(`${tag}: ${r.status} ${last.error.slice(0, 50)}`); console.log('discover:', model, withSearch, r.status, last.error); continue; }
      const text = ((out.candidates && out.candidates[0] && out.candidates[0].content && out.candidates[0].content.parts) || []).map((p) => p.text || '').join('');
      raw = listIn(text);
      if (Array.isArray(raw) && raw.length) break;
      /* a searched answer written as prose, with no list in it: a second, plain step puts it into the list's shape */
      if (text.trim().length > 60 && Date.now() - started < 40000) {
        raw = await shapeList(key, model, text, prompt, Math.min(10000, 50000 - (Date.now() - started))).catch((e) => { shapeErr = String((e && e.message) || e).slice(0, 80); return []; });
        if (raw.length) break;
      }
      /* what each try said, short, so the reason can be seen on the page */
      const said = text.replace(/\s+/g, ' ').trim().slice(0, 60);
      const why = out.candidates && out.candidates[0] && out.candidates[0].finishReason;
      tried.push(`${tag}: ${said ? '“' + said + '”' : 'empty' + (why ? ' ' + why : '')}${shapeErr ? ' [list: ' + shapeErr.slice(0, 40) + ']' : ''}`);
      last = { status: 502, error: 'Gemini found nothing that fits.' };
      console.log('discover: no list from', model, withSearch, JSON.stringify(text.slice(0, 300)));
    }
    if (!Array.isArray(raw) || !raw.length) return res.status(last.status === 429 ? 429 : 502).json({ error: last.status === 429 ? 'Today’s free limit is used up. Try again tomorrow.' : `${last.error} Tried: ${tried.join(' · ')}`.slice(0, 380) });
    const list = arr(raw, 12).map((x) => {
      const o = {
        title: str(x && x.title, 90), line: str(x && x.line, 140), why: str(x && x.why, 140), kind: str(x && x.kind, 40), city: str(x && x.city, 40), area: str(x && x.area, 60),
        date: /^\d{4}-\d{2}-\d{2}$/.test(String(x && x.date)) ? x.date : '', venue: str(x && x.venue, 80), year: str(x && x.year, 8), by: str(x && x.by, 60),
        genre: str(x && x.genre, 40), where: str(x && x.where, 60), time: str(x && x.time, 40), price: str(x && x.price, 40), country: str(x && x.country, 40), tags: arr(x && x.tags, 3).map((t) => str(t, 24)).filter(Boolean), url: /^https:\/\//.test(String(x && x.url)) ? str(x.url, 400) : '', image: '',
      };
      const rc = x && x.recipe;
      if (b.kind === 'recipes' && rc && Array.isArray(rc.ingredients) && rc.ingredients.length) {
        o.recipe = {
          name: str(rc.name || o.title, 80), time: str(rc.time, 30), serves: str(rc.serves, 20), cuisine: str(rc.cuisine, 30), meal: str(rc.meal, 20).toLowerCase(),
          diet: arr(rc.diet, 6).map((d) => str(d, 20).toLowerCase()), ingredients: arr(rc.ingredients, 40).map((i) => str(i, 90)).filter(Boolean), steps: arr(rc.steps, 25).map((s) => str(s, 300)).filter(Boolean),
          calories: Number(rc.calories) || 0, protein: Number(rc.protein) || 0, cost: Number(rc.cost) || 0,
        };
      }
      return o;
    }).filter((o) => o.title);
    /* restaurants, cafés and events: a photo of the place (Wikimedia Commons), else of what it is known for */
    if (['eats', 'cafes', 'events', 'activities'].includes(b.kind)) {
      const pics = await Promise.all(list.map((o) => placePic({ name: b.kind === 'events' ? o.venue || o.title : o.title, city: o.city, kind: o.kind, why: o.why || o.line }).catch(() => '')));
      pics.forEach((p, i) => { if (p && !list[i].image) list[i].image = p; });
    }
    if (['watch', 'reads', 'play'].includes(b.kind)) {
      const pics = await Promise.all(list.map((o) => wikiPic(o.title, b.kind)));
      pics.forEach((p, i) => { list[i].image = p; });
    }
    return res.status(200).json({ list });
  } catch {
    return res.status(502).json({ error: 'Could not find any right now.' });
  }
};
module.exports.config = { maxDuration: 60 };
