/*
 * POST /api/extract: what is INSIDE a save, so it can be acted on later (the way Albo does it).
 * A reel's recipe with its ingredients and steps, every café a "coffee in Paris" TikTok names,
 * the products in a haul, the books or films someone recommends, a workout's moves.
 *
 * Google Gemini reads what there is to read: a YouTube video itself; for Instagram, TikTok and
 * other pages, the caption or page words and the cover picture (its text often names the place);
 * for a note the person typed, just the words. It is told never to invent what is not there.
 * It also says which of Logtra's nine apps and which collection the save belongs in.
 *
 * Only signed-in Logtra users may call it; pages are read with api/_page.js's guards.
 * Body: { url?, text?, title?, apps: { places: ['Places to visit', …], … } }
 * A Pinterest pin is read from Pinterest's pin feed: its words, its ingredients, the page it links to
 * (a recipe blog's full method) and its video itself when it is short enough to send (got.media).
 * Reply: { got: { title, summary, app, collection, recipe?, places?, products?, works?, steps?, tips?, media? } } or { error }
 */
const { placePic, pagePictures, geminiKey, safeError, cors, signedIn, meta, decode, pageText, readPage, readUrl, isYouTube, isPinterest, readPin } = require('./_page');

const S = (description) => ({ type: 'STRING', description });
const LIST = (items, description) => ({ type: 'ARRAY', items, description });
const OBJ = (properties, required, description) => ({ type: 'OBJECT', properties, ...(required ? { required } : {}), ...(description ? { description } : {}) });
const SCHEMA = OBJ({
  title: S('a short name for the save, at most 60 characters: the dish, the place, the product, the book, or what the video is about'),
  summary: S('one short sentence: what this is and why someone saved it'),
  app: S('one of the app keys given'),
  collection: S('one of that app’s collections, exactly as written'),
  recipe: OBJ({
    name: S('the dish'), time: S('total time, e.g. "30 min", or empty'), serves: S('how many it serves, or empty'),
    ingredients: LIST(S('one ingredient with its amount, e.g. "200 g paneer"'), 'every ingredient'),
    steps: LIST(S('one short step'), 'the method, in order'),
    cuisine: S('the cuisine, e.g. Indian, Italian, Chinese, Korean, Mexican, or empty'),
    meal: S('breakfast, lunch, dinner, snack, dessert or drink'),
    diet: LIST(S('vegetarian, vegan, high-protein, low-calorie, gluten-free, keto or dairy-free')),
    calories: { type: 'NUMBER', description: 'rough calories per serving' },
    protein: { type: 'NUMBER', description: 'rough grams of protein per serving' },
    carbs: { type: 'NUMBER', description: 'rough grams of carbs per serving' },
    fat: { type: 'NUMBER', description: 'rough grams of fat per serving' },
    cost: { type: 'NUMBER', description: 'rough cost in Indian rupees of all the ingredients' },
  }, ['name', 'ingredients', 'steps'], 'only when there is a recipe'),
  places: LIST(OBJ({
    name: S('the place’s own name'), area: S('neighbourhood or street, or empty'), city: S('city, or empty'), state: S('state, province or region, e.g. Tamil Nadu, Quang Nam, or empty'), country: S('country, in English, e.g. Vietnam, India, or empty'),
    kind: S('café, restaurant, beach, viewpoint, hotel, shop…'), why: S('what is good there, a few words, or empty'),
    price: S('the price as said or shown, e.g. "$40 a night", "₹1,200 for two", or empty'), facilities: LIST(S('one facility or feature, 1 to 3 words: pool, breakfast, rooftop, private balcony, bathtub, river view, wifi, parking…'), 'what it has, as said or shown; at most 10'),
  }, ['name']), 'every place named (cafés, restaurants, spots, hotels); only real names that are said or shown'),
  products: LIST(OBJ({
    name: S('the product'), brand: S('brand, or empty'), price: S('price as said, e.g. "₹1,299", or empty'), why: S('a few words, or empty'),
  }, ['name']), 'every product recommended or shown by name'),
  works: LIST(OBJ({
    title: S('title'), by: S('author, director, artist or host, or empty'), year: S('year, or empty'),
    kind: S('book, film, show, podcast, music, game or course'), where: S('where to read, watch or listen if said (Netflix, Prime Video…), or empty'),
    genre: S('genre, e.g. thriller, comedy, self-help, romance, sci-fi, or empty'),
    format: S('for a film or a show, exactly one of: Hollywood film, Bollywood film, Tamil film, Telugu film, Malayalam film, Kannada film, Korean film, Japanese film, Chinese film, World cinema, Anime film, Animated film, Documentary, Short film, Stand-up special, TV series, Mini-series, K-drama, J-drama, C-drama, Thai drama, Turkish drama, Anime series, Cartoon, Docuseries, Reality show, Web series, Talk show; else empty'),
    plot: S('the story in one line (a logline), or empty'),
    synopsis: S('what it is about in 3 to 5 sentences, no big spoilers, or empty'),
    cast: LIST(S('one lead actor or voice'), 'the main cast, at most 6'),
    crew: LIST(S('one person with their job, e.g. "Music: A. R. Rahman", "Cinematography: …", "Writer: …", "Editor: …", "Producer: …"'), 'the key crew, at most 8'),
    runtime: S('e.g. "2h 10m", "16 episodes", "320 pages", or empty'),
    language: S('the original language, or empty'),
    country: S('the country it is from, or empty'),
    moods: LIST(S('one of: romance, action, comedy, drama, thriller, horror, mystery, sci-fi, fantasy, slice of life, feel-good, motivation, art film, family, coming of age, documentary, animation, musical, crime, war, sports'), 'what it feels like, 1 to 4'),
    with: LIST(S('one of: couple, friends, family, solo'), 'who it is good to watch, read or play with'),
  }, ['title', 'kind']), 'books, films, shows, podcasts, music, games or courses recommended; each one on its own, even when one video names many'),
  steps: OBJ({ name: S('what it is, e.g. "20-minute abs workout"'), list: LIST(S('one step, move or exercise with reps or time')) }, ['name', 'list'], 'a workout, routine, tutorial or how-to, step by step'),
  tips: LIST(S('one short useful tip'), 'other useful points, at most 6'),
  event: OBJ({
    name: S('the event'), date: S('its date as YYYY-MM-DD if said, else empty'), time: S('time if said, or empty'),
    venue: S('venue, or empty'), city: S('city, or empty'), state: S('state or region, or empty'), country: S('country, in English, or empty'), kind: S('festival, concert, exhibition, market, workshop, comedy, sports, party…'),
  }, ['name'], 'only when it is about one event someone could go to'),
  article: S('when it is a talk, an explainer, advice, news or an article: what it says, written out to read in 2 to 5 short paragraphs separated by blank lines; else empty'),
  blog: OBJ({
    title: S('the linked post’s own title'),
    summary: S('what the post covers, 1 to 3 short sentences'),
    places: LIST(OBJ({
      name: S('the place’s own name'), area: S('neighbourhood or street, or empty'), city: S('city, or empty'), state: S('state, province or region, e.g. Tamil Nadu, Quang Nam, or empty'), country: S('country, in English, e.g. Vietnam, India, or empty'),
      kind: S('hotel, café, restaurant, beach, viewpoint, shop…'), why: S('what the post says is good there, a few words, or empty'),
      price: S('its price as the post says, or empty'), facilities: LIST(S('one facility or feature, 1 to 3 words'), 'what the post says it has; at most 10'),
    }, ['name']), 'every place the post lists, in its order'),
    tips: LIST(S('one short useful tip from the post'), 'at most 6'),
  }, ['title'], 'ONLY when a separate linked page (a blog post or article the save links to) is given: what that whole page covers. Leave it out otherwise'),
}, ['title', 'summary', 'app', 'collection']);

const PROMPT = (apps) => [
  'Someone saved this from the internet (a reel, a TikTok, a YouTube video, a web page) or typed it as a note, to come back to later.',
  'Pull out everything useful so they can act on it without opening it again: a recipe’s ingredients and steps, every place named, every product, every book or film recommended, a workout’s moves, useful tips.',
  'Use only what is in the content: the video, the caption, the page words, the text on the picture. Never invent places, ingredients, products or prices.',
  'Pull out what THE SAVE ITSELF is about. When it is about one place, one dish or one product (one hotel, one café), give just that one; a page it links to only fills in that one’s details (its name, area, what is good). List several only when the save itself is a list ("10 cafés in Goa", a haul). Never copy a linked page’s other places, products or recipes into the answer’s own sections: the linked page as a whole goes in "blog" (its title, what it covers, every place it lists, its tips).',
  'A cooking video counts as a recipe even with only hashtags under it: what is seen going into the pan is in the content.',
  'For a note the person typed, you may add well-known facts (a book’s author, a film’s year, the city a famous place is in).',
  'For every film, show, book or game named (on a poster, in a video, in the words), fill in what is well known about it: director or author, year, main cast, key crew, a one-line plot, a short synopsis, runtime, language, country, its moods, and who it suits (couple, friends, family, solo). Only facts you are sure of for that exact title; leave a field empty rather than guess.',
  'Leave out sections that do not apply. Write in plain English (translate Tamil or Hindi).',
  'Then choose the app and the collection it belongs in from this list (app key: collections):',
  ...Object.entries(apps).map(([k, subs]) => `${k}: ${subs.join(' | ')}`),
].join('\n');

/* the cover picture, as Gemini takes pictures (at most 1.5 MB) */
async function picture(url) {
  if (!url) return null;
  const r = await readUrl(url, { accept: 'image/*', max: 1500 * 1024, want: /^image\/(jpeg|png|webp)/i, timeout: 6000 }).catch(() => null);
  if (!r || r.cut) return null;
  return { inline_data: { mime_type: r.type.split(';')[0], data: r.body.toString('base64') } };
}
/* a YouTube link as Gemini reads videos: watch?v=… */
function watchUrl(url) {
  const id = (url.match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([\w-]{11})/) || [])[1];
  return id ? 'https://www.youtube.com/watch?v=' + id : '';
}

const MODELS = [process.env.GEMINI_MODEL || 'gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-2.5-flash'];
/* Gemini, and when it is busy or today's free reading is used up on one model, the next model */
async function ask(key, parts, video, until) {
  let r = { status: 502, error: 'Gemini could not read it.' };
  for (const model of [...new Set(MODELS)]) {
    if (Date.now() > until - (video ? 30000 : 15000)) break;
    r = await gemini(key, parts, video, model, Math.min(video ? 90000 : 45000, until - Date.now())).catch((e) => ({ status: 504, error: String((e && e.message) || e) }));
    if (!r.error || ![429, 500, 503, 504, 404].includes(r.status)) return r;
  }
  return r;
}
async function gemini(key, parts, video, model, ms) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: SCHEMA, ...(video ? { mediaResolution: 'MEDIA_RESOLUTION_LOW' } : {}) },
    }),
    signal: AbortSignal.timeout(Math.max(5000, ms)),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) return { status: r.status, error: (out.error && out.error.message) || 'Gemini could not read it.' };
  const text = ((out.candidates && out.candidates[0] && out.candidates[0].content && out.candidates[0].content.parts) || []).map((p) => p.text || '').join('');
  try { return { got: JSON.parse(text) }; } catch { return { status: 502, error: 'Gemini’s answer could not be read.' }; }
}

/* a typed name, looked up with Google Search (search and a fixed answer shape can't be asked together, so this is a
   first, plain-text step): what it is, where, prices, what it is known for, or a film's makers and cast */
async function lookUp(key, text) {
  const q = 'Look this up and say in a few short lines what it is. For a place: its kind, address area, city, state, country, ' +
    'price for two or per night, what it is known for, opening hours and rating if known. For a film, show, book or game: year, ' +
    'director or author, main cast, crew, runtime, language, where to watch, and the story in one line. Only facts you find.\n\n' + text;
  for (const model of [...new Set([process.env.GEMINI_MODEL || 'gemini-flash-latest', 'gemini-2.5-flash'])]) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ parts: [{ text: q }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.2 } }),
      signal: AbortSignal.timeout(25000),
    }).catch(() => null);
    if (!r || !r.ok) continue;
    const out = await r.json().catch(() => ({}));
    const t = ((out.candidates && out.candidates[0] && out.candidates[0].content && out.candidates[0].content.parts) || []).map((p) => p.text || '').join('').trim();
    if (t) return t.slice(0, 3000);
  }
  return '';
}
/* an anime's (or a manga's) cover from AniList, only when one of its names is this title */
const norm = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\b(the|a|an|and)\b/g, ' ').replace(/\s+/g, ' ').trim();
async function aniPic(title, kind) {
  const type = kind === 'book' ? 'MANGA' : 'ANIME';
  const query = 'query($s:String,$t:MediaType){Page(perPage:5){media(search:$s,type:$t){title{romaji english native}synonyms coverImage{extraLarge large}}}}';
  const r = await fetch('https://graphql.anilist.co', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ query, variables: { s: title, t: type } }), signal: AbortSignal.timeout(5000) });
  if (!r.ok) return '';
  const list = ((((await r.json()) || {}).data || {}).Page || {}).media || [];
  const want = norm(title);
  const hit = list.find((m) => [m.title.romaji, m.title.english, m.title.native, ...(m.synonyms || [])].some((n) => { const x = norm(n); return x && (x === want || (want.length > 6 && (x.includes(want) || want.includes(x)))); }));
  return hit ? hit.coverImage.extraLarge || hit.coverImage.large || '' : '';
}
/* a poster: an anime's from AniList, else a film's, a show's or a book's from Wikipedia */
async function poster(title, kind, year) {
  if (['show', 'film', 'book'].includes(kind)) { const a = await aniPic(title, kind).catch(() => ''); if (a) return a; }
  return wikiPic(title, kind, year);
}
/* a poster or cover from Wikipedia: "Title (2006 film)", "Title (film)", "Title (TV series)", … */
async function wikiPic(title, kind, year) {
  const k = String(kind || '');
  const tries = k === 'film' ? [`${title} (${year} film)`, title + ' (film)', title] : k === 'show' ? [title + ' (TV series)', `${title} (${year} TV series)`, title]
    : k === 'book' ? [title + ' (novel)', title + ' (book)', title] : k === 'game' ? [title + ' (video game)', title] : [title];
  for (const t of tries) {
    if (t.includes('( ')) continue; /* "(2006 film)" with no year known */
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

/* keep the answer small and plain, whatever came back */
const str = (v, n = 160) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
function clean(g, apps, linked) {
  const app = apps[g.app] ? g.app : '';
  const out = { title: str(g.title, 80), summary: str(g.summary, 220), app, collection: app && apps[app].includes(g.collection) ? g.collection : '' };
  if (g.recipe && arr(g.recipe.ingredients, 40).length) {
    out.recipe = { name: str(g.recipe.name, 80), time: str(g.recipe.time, 30), serves: str(g.recipe.serves, 30), ingredients: arr(g.recipe.ingredients, 40).map((x) => str(x, 90)).filter(Boolean), steps: arr(g.recipe.steps, 25).map((x) => str(x, 300)).filter(Boolean) };
  }
  const places = arr(g.places, 20).map((p) => ({ name: str(p && p.name, 80), area: str(p && p.area, 60), city: str(p && p.city, 40), state: str(p && p.state, 40), country: str(p && p.country, 40), kind: str(p && p.kind, 30), why: str(p && p.why, 100), price: str(p && p.price, 40), facilities: arr(p && p.facilities, 10).map((x) => str(x, 30)).filter(Boolean) })).filter((p) => p.name);
  if (places.length) out.places = places;
  const products = arr(g.products, 20).map((p) => ({ name: str(p && p.name, 90), brand: str(p && p.brand, 40), price: str(p && p.price, 30), why: str(p && p.why, 100) })).filter((p) => p.name);
  if (products.length) out.products = products;
  const FORMATS = ["Hollywood film","Bollywood film","Tamil film","Telugu film","Malayalam film","Kannada film","Korean film","Japanese film","Chinese film","World cinema","Anime film","Animated film","Documentary","Short film","Stand-up special","TV series","Mini-series","K-drama","J-drama","C-drama","Thai drama","Turkish drama","Anime series","Cartoon","Docuseries","Reality show","Web series","Talk show"];
  const MOODS = /^(romance|action|comedy|drama|thriller|horror|mystery|sci-fi|fantasy|slice of life|feel-good|motivation|art film|family|coming of age|documentary|animation|musical|crime|war|sports)$/;
  const works = arr(g.works, 20).map((w) => ({
    title: str(w && w.title, 90), by: str(w && w.by, 60), year: str(w && w.year, 8), kind: str(w && w.kind, 12).toLowerCase(), where: str(w && w.where, 60), genre: str(w && w.genre, 30),
    format: FORMATS.includes(str(w && w.format, 30)) ? str(w && w.format, 30) : '', plot: str(w && w.plot, 200), synopsis: str(w && w.synopsis, 900), cast: arr(w && w.cast, 6).map((x) => str(x, 50)).filter(Boolean), crew: arr(w && w.crew, 8).map((x) => str(x, 70)).filter(Boolean),
    runtime: str(w && w.runtime, 30), language: str(w && w.language, 30), country: str(w && w.country, 40),
    moods: arr(w && w.moods, 4).map((x) => str(x, 20).toLowerCase()).filter((x) => MOODS.test(x)), with: arr(w && w.with, 4).map((x) => str(x, 10).toLowerCase()).filter((x) => /^(couple|friends|family|solo)$/.test(x)),
  })).filter((w) => w.title);
  if (works.length) out.works = works;
  if (g.steps && arr(g.steps.list, 30).length) out.steps = { name: str(g.steps.name, 80), list: arr(g.steps.list, 30).map((x) => str(x, 200)).filter(Boolean) };
  const tips = arr(g.tips, 6).map((x) => str(x, 200)).filter(Boolean);
  if (tips.length) out.tips = tips;
  if (out.recipe) {
    out.recipe.cuisine = str(g.recipe.cuisine, 30); out.recipe.meal = str(g.recipe.meal, 20).toLowerCase();
    out.recipe.diet = arr(g.recipe.diet, 6).map((x) => str(x, 20).toLowerCase()).filter(Boolean);
    for (const k of ['calories', 'protein', 'carbs', 'fat', 'cost']) { const n = Math.round(Number(g.recipe[k]) || 0); if (n > 0 && n < 100000) out.recipe[k] = n; }
  }
  if (g.event && g.event.name) out.event = { name: str(g.event.name, 90), date: /^\d{4}-\d{2}-\d{2}$/.test(String(g.event.date)) ? g.event.date : '', time: str(g.event.time, 30), venue: str(g.event.venue, 80), city: str(g.event.city, 40), state: str(g.event.state, 40), country: str(g.event.country, 40), kind: str(g.event.kind, 30).toLowerCase() };
  const article = String(g.article || '').trim().slice(0, 4000);
  if (article.length > 80) out.article = article;
  /* the post the save links to, as a whole (its address comes from here, never from Gemini) */
  if (linked && g.blog && g.blog.title) {
    const bp = arr(g.blog.places, 30).map((p) => ({ name: str(p && p.name, 80), area: str(p && p.area, 60), city: str(p && p.city, 40), state: str(p && p.state, 40), country: str(p && p.country, 40), kind: str(p && p.kind, 30), why: str(p && p.why, 120), price: str(p && p.price, 40), facilities: arr(p && p.facilities, 10).map((x) => str(x, 30)).filter(Boolean) })).filter((p) => p.name);
    let site = ''; try { site = new URL(linked).hostname.replace(/^www\./, ''); } catch { /* none */ }
    out.blog = { title: str(g.blog.title, 120), summary: str(g.blog.summary, 400), url: linked, site, places: bp, tips: arr(g.blog.tips, 6).map((x) => str(x, 200)).filter(Boolean) };
  }
  return out;
}

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  const key = geminiKey();
  if (!key) return res.status(503).json({ error: 'Reading saves is not set up yet.' });
  if (!(await signedIn(req))) return res.status(401).json({ error: 'Sign in first.' });

  const body = req.body || {};
  const url = /^https?:\/\//i.test(String(body.url || '')) ? String(body.url).trim().slice(0, 2000) : '';
  const typed = str(body.text, 1500), known = str(body.title, 200);
  const apps = {};
  for (const [k, v] of Object.entries(body.apps || {}).slice(0, 12)) if (/^[a-z]{2,10}$/.test(k) && Array.isArray(v)) apps[k] = v.slice(0, 15).map((x) => str(x, 40));
  if (!Object.keys(apps).length) return res.status(400).json({ error: 'Send the apps.' });
  if (!url && !typed) return res.status(400).json({ error: 'Send a link or a note.' });

  const started = Date.now();
  try {
    const parts = [{ text: PROMPT(apps) }];
    let video = false, pin = null, media = null, linked = null;
    if (url && isYouTube(url) && watchUrl(url)) {
      /* Gemini watches a public YouTube video itself */
      parts.push({ text: `A YouTube video${known ? ' titled "' + known + '"' : ''}.${typed ? ' The person also wrote: ' + typed : ''}` });
      parts.push({ file_data: { file_uri: watchUrl(url) } });
      video = true;
    } else if (url && isPinterest(url) && (pin = await readPin(url).catch(() => null))) {
      let words = [
        'THE SAVE ITSELF, a Pinterest pin' + (pin.site ? ' from ' + pin.site : '') + ': ' + (pin.title || known),
        'Pin description: ' + pin.description,
        pin.ingredients.length ? 'Ingredients listed on the pin: ' + pin.ingredients.join('; ') : '',
        pin.words,
      ].filter(Boolean).join('\n');
      /* the page the pin links to (often a recipe blog) has the whole method */
      const page = pin.source && !isYouTube(pin.source) ? await readPage(pin.source).catch(() => null) : null;
      if (page) linked = page;
      if (page) words += '\n\nThe page the pin links to (' + page.url.href + '), only to fill in the details of what the pin itself is about; it may also list many other things, which are not part of this save:\nPage words: ' + pageText(page.html, 14000);
      parts.push({ text: `Saved link: ${url}\n${typed ? 'The person wrote: ' + typed + '\n' : ''}${words}` });
      /* the pin's video itself: Gemini watches it and reads the words on screen (or the YouTube video it links to) */
      const tube = !pin.video && isYouTube(pin.source) && watchUrl(pin.source);
      if (tube) { parts.push({ text: 'The YouTube video the pin links to:' }); parts.push({ file_data: { file_uri: tube } }); video = true; }
      const clip = !tube && pin.video && pin.seconds <= 900 ? await readUrl(pin.clip || pin.video, { accept: 'video/mp4', max: 13 * 1024 * 1024, want: /^video\/mp4/i, timeout: 20000 }).catch(() => null) : null;
      if (clip && !clip.cut) {
        parts.push({ text: 'The pin’s video (watch it, listen, and read the words on screen). If it is a cooking video, write out its recipe from what you see and hear even when nothing is written: every ingredient shown or said as it goes in (chicken, paneer, onion, spices…; the amount only when shown or said), and the steps in order as they happen.' });
        parts.push({ inline_data: { mime_type: 'video/mp4', data: clip.body.toString('base64') } });
        video = true;
      } else if (!tube) {
        const pic = await picture(pin.poster || pin.image);
        if (pic) { parts.push({ text: 'The pin’s picture (read any text on it):' }); parts.push(pic); }
      }
      media = { image: pin.poster || pin.image, video: pin.video, source: pin.source, ...(pin.slides.length ? { slides: pin.slides } : {}) };
    } else if (url) {
      const page = await readPage(url).catch(() => null);
      const words = page ? [
        'Title: ' + (meta(page.html, ['og:title', 'twitter:title']) || decode((page.html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1]) || known),
        'Caption or description: ' + meta(page.html, ['og:description', 'description', 'twitter:description']),
        'Page words: ' + pageText(page.html),
      ].join('\n') : 'Title: ' + known;
      parts.push({ text: `Saved link: ${url}\n${typed ? 'The person wrote: ' + typed + '\n' : ''}${words}` });
      const pic = page ? await picture(meta(page.html, ['og:image:secure_url', 'og:image', 'twitter:image'])) : null;
      if (pic) { parts.push({ text: 'Its cover picture (read any text on it):' }); parts.push(pic); }
    } else {
      parts.push({ text: 'A note the person typed: ' + typed });
      /* a name alone ("SS Hyderabad Biryani", "Inception, a film"): look it up on Google first, so the place's area,
         city and prices, or the film's cast and crew, come from what is known about it */
      const found = await lookUp(key, typed).catch(() => '');
      if (found) parts.push({ text: 'What a Google search says about it (use it to fill in the details; if it is a place with branches, the person is most likely in India, Chennai first):\n' + found });
    }

    const until = started + 165000;
    let r = await ask(key, parts, video, until);
    /* a video Gemini can't watch (too long, too big, private): try again from its words and picture */
    if (r.error && video) {
      console.log('extract: video not read', r.status, safeError(r.error));
      const still = parts.filter((p) => !p.file_data && !(p.inline_data && /^video\//.test(p.inline_data.mime_type)));
      const pic = pin ? await picture(pin.poster || pin.image) : null;
      if (pic) still.push({ text: 'The pin’s picture (read any text on it):' }, pic);
      r = await ask(key, still.length > 1 ? still : [parts[0], { text: `A YouTube video titled "${known}". ${typed}` }], false, until);
    }
    if (r.error) {
      console.log('extract: failed', r.status, safeError(r.error));
      return res.status(r.status === 429 ? 429 : 502).json({ error: r.status === 429 ? 'Today’s free reading limit is used up. Try again tomorrow.' : 'Gemini said: ' + safeError(r.error) });
    }
    const got = clean(r.got || {}, apps, linked && linked.url.href);
    if (media) got.media = media;
    /* a photo for each place still without one (Wikimedia Commons, Wikipedia, or its dish) */
    const bare = [...(got.places || []), ...((got.blog && got.blog.places) || [])].filter((p) => !p.image).slice(0, 12);
    await Promise.all(bare.map(async (p) => { const pic = await placePic(p).catch(() => ''); if (pic) p.image = pic; }));
    /* a poster for each film, show, book or game, from Wikipedia */
    if (got.works) await Promise.all(got.works.slice(0, 10).map(async (w) => { const pic = await poster(w.title, w.kind, w.year).catch(() => ''); if (pic) w.image = pic; }));
    /* pictures from the linked post: its cover, each place it lists, and the save's own place */
    if (linked) {
      const named = (list) => pagePictures(linked.html, linked.url, list.map((p) => p.name));
      if (got.blog) { const pp = named(got.blog.places); if (pp.cover) got.blog.image = pp.cover; got.blog.places.forEach((p, i) => { if (pp.pics[i]) p.image = pp.pics[i]; }); }
      if (got.places) { const pp = named(got.places); got.places.forEach((p, i) => { if (pp.pics[i]) p.image = pp.pics[i]; }); }
    }
    return res.status(200).json({ got });
  } catch (e) {
    console.log('extract: crashed', e && e.message);
    return res.status(422).json({ error: 'That could not be read.' });
  }
};
/* reading a video takes a while */
module.exports.config = { maxDuration: 180 };
