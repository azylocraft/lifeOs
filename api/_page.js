/*
 * Reading another site's page safely, shared by /api/peek and /api/extract (a file starting with _
 * is not an API of its own on Vercel).
 *
 * Only public http(s) addresses are read: no local or private network addresses, checked again on
 * every redirect; at most 1.2 MB of a page is read.
 */
const dns = require('dns').promises;
const net = require('net');

const SUPABASE_URL = 'https://iglvfnjrpicmzycajany.supabase.co';
const SUPABASE_KEY = 'sb_publishable_9mGWJCKJQNxcC8RWdzCFRg_5xD8nYqy'; // the public key, same as the app's
const MAX = 1200 * 1024;
const UA = 'Mozilla/5.0 (compatible; LogtraPreview/1.0; +https://logtra.vercel.app)';

/* signed-in Logtra users only: true when the request carries a good Supabase session */
async function signedIn(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return false;
  const who = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + token } });
  return who.ok;
}
function cors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.status(204).end(); return true; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Use POST.' }); return true; }
  return false;
}

/* addresses a page must not point us at: this machine, the private networks, cloud metadata */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}
async function safeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host || /^(localhost|.*\.local|.*\.internal)$/i.test(host)) return null;
  const ips = net.isIP(host) ? [host] : await dns.lookup(host, { all: true }).then((l) => l.map((x) => x.address)).catch(() => []);
  if (!ips.length || ips.some(privateIp)) return null;
  return u;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'", '#038': '&' };
const decode = (s) => String(s || '')
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (ENT[k] !== undefined) return ENT[k];
    if (k.startsWith('#x')) return String.fromCodePoint(parseInt(k.slice(2), 16) || 32);
    if (k.startsWith('#')) return String.fromCodePoint(parseInt(k.slice(1), 10) || 32);
    return m;
  })
  .replace(/\s+/g, ' ').trim();

/* <meta property="og:title" content="…"> in either attribute order */
function meta(html, names) {
  for (const name of names) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const a = html.match(new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${esc}["'][^>]*content=["']([^"']*)["']`, 'i'));
    if (a) return decode(a[1]);
    const b = html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name|itemprop)=["']${esc}["']`, 'i'));
    if (b) return decode(b[1]);
  }
  return '';
}

/* a page's words, without its scripts, styles, menus and footers */
function pageText(html, max = 9000) {
  return decode(html
    .replace(/<(script|style|noscript|svg|nav|footer|header|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|li|h[1-6]|div|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')).slice(0, max);
}

/* reads at most `max` bytes of a public address, following up to 4 redirects; null if it can't */
async function readUrl(start, { accept = 'text/html,application/xhtml+xml', max = MAX, want = /html/i, timeout = 8000 } = {}) {
  let url = start;
  for (let hop = 0; hop < 4; hop++) {
    const safe = await safeUrl(url);
    if (!safe) return null;
    const r = await fetch(safe, { redirect: 'manual', headers: { 'user-agent': UA, accept, 'accept-language': 'en-IN,en;q=0.8' }, signal: AbortSignal.timeout(timeout) });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { url = new URL(r.headers.get('location'), safe).href; continue; }
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !want.test(type)) return null;
    const reader = r.body.getReader();
    let got = 0; const parts = [];
    while (got < max) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length;
    }
    reader.cancel().catch(() => {});
    return { body: Buffer.concat(parts.map((p) => Buffer.from(p))), url: safe, type, cut: got >= max };
  }
  return null;
}
async function readPage(start) {
  const r = await readUrl(start);
  return r ? { html: r.body.toString('utf8'), url: r.url } : null;
}

/* the Gemini key from Vercel's settings, as one clean word: a pasted note, a name or a second copy
 * around it would make an invalid header (and the error would show the key to the person) */
function geminiKey() {
  const raw = String(process.env.GEMINI_API_KEY || '');
  return raw.split(/\s+/).find((t) => /^[A-Za-z0-9._-]{20,}$/.test(t)) || '';
}
/* the Gemini Flash models this key can use now, best first (Google retires names, e.g. gemini-2.5-flash; each model
   has its own free daily allowance, so trying several stretches a day further). Asked once an hour */
let modelCache = { at: 0, list: [] };
const FALLBACK_MODELS = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
async function geminiModels(key) {
  if (Date.now() - modelCache.at < 3600000 && modelCache.list.length) return modelCache.list;
  let list = [];
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(4000) });
    const j = r.ok ? await r.json() : {};
    const ver = (n) => Number((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
    list = (j.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name).replace(/^models\//, ''))
      .filter((n) => /^gemini-.*flash/.test(n) && !/image|tts|audio|live|embed|thinking|robotics|computer|exp/.test(n))
      .sort((a, b) => (/-latest$/.test(b) - /-latest$/.test(a)) || (/lite/.test(a) - /lite/.test(b)) || (/preview/.test(a) - /preview/.test(b)) || ver(b) - ver(a));
  } catch { /* the usual two */ }
  const named = process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : [];
  modelCache = { at: Date.now(), list: [...new Set([...named, ...(list.length ? list : FALLBACK_MODELS)])].slice(0, 6) };
  return modelCache.list;
}

/* an error message safe to show: no key, no long token-like words */
function safeError(msg) {
  return String(msg || '').replace(/[A-Za-z0-9._@-]{20,}|\S*@\S*/g, '…').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/* a blog's pictures: the cover, and for each name (a hotel, a café) the first photo after it in the post */
function imgUrl(tag, base) {
  const a = (n) => (tag.match(new RegExp(`\\s${n}=["']([^"']+)["']`, 'i')) || [])[1] || '';
  /* the biggest size up to 1200 wide from a srcset, else the picture itself */
  const set = (a('data-lazy-srcset') || a('data-srcset') || a('srcset')).split(',').map((x) => x.trim().split(/\s+/)).filter((x) => x[0]).map(([s, w]) => ({ s, w: parseInt(w, 10) || 0 }));
  const big = set.filter((x) => x.w <= 1200).sort((p, q) => q.w - p.w)[0];
  let u = (big && big.s) || a('data-lazy-src') || a('data-src') || a('data-orig-file') || a('src');
  u = decode(u);
  if (!u || /^data:|\.svg(\?|$)|gravatar|emoji|pixel|logo|icon|avatar|badge|button|spinner|blank\.gif/i.test(u)) return '';
  const w = Number(a('width')) || 0;
  if (w && w < 200) return '';
  try { const x = new URL(u, base); return x.protocol === 'https:' ? x.href : ''; } catch { return ''; }
}
function pagePictures(html, base, names) {
  const body = html.replace(/<(script|style|noscript|nav|header|footer|aside)[^>]*>[\s\S]*?<\/\1>/gi, (m) => ' '.repeat(m.length));
  const cover = (() => { const c = meta(html, ['og:image:secure_url', 'og:image', 'twitter:image']); try { return c ? new URL(c, base).href : ''; } catch { return ''; } })();
  const used = new Set(cover ? [cover] : []);
  /* every photo in the post, with the words of its alt text and file name */
  const imgs = [...body.matchAll(/<img\b[^>]*>/gi)].map((m) => {
    const u = imgUrl(m[0], base), alt = decode((m[0].match(/\salt=["']([^"']*)["']/i) || [])[1] || '');
    return { u, at: m.index, words: (alt + ' ' + u.split('/').pop().replace(/\.\w+$/, '').replace(/-\d+x\d+$/, '')).toLowerCase().replace(/[-_]+/g, ' ') };
  }).filter((x) => x.u);
  const COMMON = /^(the|and|hotel|hotels|resort|spa|villa|villas|boutique|homestay|hostel|inn|lodge|house|cafe|café|restaurant|bar|beach|by|of|at|in|de|la|le|el)$/;
  const pics = names.map((name, i) => {
    const words = String(name || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1);
    const own = words.filter((w) => !COMMON.test(w) && !(names.length > 1 && names.every((x) => String(x).toLowerCase().includes(w))));
    const key = own.length ? own : words;
    if (!key.length) return '';
    /* 1. a photo whose alt text or file name says this place's own words */
    let best = null, top = 0;
    for (const im of imgs) {
      if (used.has(im.u)) continue;
      const hit = key.filter((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(im.words)).length / key.length;
      if (hit > top) { top = hit; best = im; }
    }
    if (best && top >= 0.5) { used.add(best.u); return best.u; }
    /* 2. the photo nearest the place's own heading */
    const h = [...body.matchAll(/<h[2-4][^>]*>([\s\S]*?)<\/h[2-4]>/gi)].find((m) => key.every((w) => decode(m[1].replace(/<[^>]+>/g, ' ')).toLowerCase().includes(w)));
    if (!h) return '';
    const near = imgs.filter((im) => !used.has(im.u) && Math.abs(im.at - h.index) < 5000).sort((a, b) => (a.at > h.index ? 0 : 2500) + Math.abs(a.at - h.index) - ((b.at > h.index ? 0 : 2500) + Math.abs(b.at - h.index)))[0];
    if (near) { used.add(near.u); return near.u; }
    void i;
    return '';
  });
  return { cover, pics };
}

/* ---------- a photo for a restaurant, café, hotel or spot, free: Wikimedia Commons, then Wikipedia, then its dish ---------- */
const WM = { 'user-agent': 'Logtra/1.0 (+https://logtra.vercel.app)' };
const GENERIC = /^(the|and|of|a|an|hotel|hotels|restaurant|restaurants|cafe|café|cafes|biryani|briyani|shop|mess|kitchen|bar|grill|house|family|veg|non|new|old|best|famous|original|branch|chennai|madras|bangalore|bengaluru|mumbai|delhi|hyderabadi|india|indian|south|north|food|foods|corner|point|center|centre|spot|stall|express|dhaba|inn|resort|spa|villa)$/;
const ownWords = (name) => String(name || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2 && !GENERIC.test(w));
async function commonsPic(name, city) {
  const words = ownWords(name);
  if (!words.length) return '';
  const r = await fetch('https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=6&prop=imageinfo&iiprop=url&iiurlwidth=500&gsrsearch=' + encodeURIComponent(`${name} ${city || ''}`.trim()), { headers: WM, signal: AbortSignal.timeout(5000) });
  if (!r.ok) return '';
  const pages = Object.values(((await r.json()) || {}).query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0));
  const hit = pages.find((p) => /\.(jpe?g|png|webp)$/i.test(p.title) && words.some((w) => p.title.toLowerCase().includes(w)));
  return (hit && hit.imageinfo && hit.imageinfo[0] && (hit.imageinfo[0].thumburl || hit.imageinfo[0].url)) || '';
}
async function wikiThumb(q, mustHave) {
  const r = await fetch('https://en.wikipedia.org/w/rest.php/v1/search/title?limit=3&q=' + encodeURIComponent(q), { headers: WM, signal: AbortSignal.timeout(4000) });
  if (!r.ok) return '';
  const p = (((await r.json()) || {}).pages || []).find((x) => x.thumbnail && (!mustHave.length || mustHave.some((w) => x.title.toLowerCase().includes(w))));
  return p ? 'https:' + String(p.thumbnail.url).replace(/^https?:/, '').replace(/\/\d+px-/, '/400px-') : '';
}
/* what a place is known for, as a dish or a thing with a good picture */
const DISHES = [[/biry?ani/i, 'Biryani'], [/idli/i, 'Idli'], [/dosa/i, 'Dosa'], [/parotta|porotta/i, 'Parotta'], [/chicken 65/i, 'Chicken 65'], [/meals|thali|kongu|chettinad|south indian/i, 'Thali'],
  [/momo/i, 'Momo (food)'], [/pizza/i, 'Pizza'], [/burger/i, 'Hamburger'], [/sushi/i, 'Sushi'], [/ramen/i, 'Ramen'], [/shawarma/i, 'Shawarma'], [/kebab/i, 'Kebab'],
  [/dessert|ice ?cream|gelato/i, 'Ice cream'], [/cake|bakery|pastr/i, 'Cake'], [/tea\b|chai/i, 'Masala chai'], [/coffee|caf[eé]|brunch/i, 'Coffee'], [/seafood|fish/i, 'Fish curry'], [/chinese/i, 'Chinese cuisine'], [/pub|bar\b|brewery/i, 'Beer']];
async function placePic(p) {
  const name = String(p.name || ''), city = String(p.city || '');
  const own = await commonsPic(name, city).catch(() => '');
  if (own) return own;
  const words = ownWords(name);
  const wiki = words.length ? await wikiThumb(`${name} ${city}`.trim(), words).catch(() => '') : '';
  if (wiki) return wiki;
  const what = `${name} ${p.kind || ''} ${p.why || ''}`;
  const dish = (DISHES.find(([re]) => re.test(what)) || [])[1];
  return dish ? wikiThumb(dish, [dish.split(' ')[0].toLowerCase()]).catch(() => '') : '';
}

const isYouTube = (url) => /^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(url);

/* ---------- Pinterest: a pin's own data from Pinterest's public pin widget feed ---------- */
const isPinterest = (url) => /^https?:\/\/([a-z]{2,3}\.)?(www\.)?(pinterest\.[a-z.]+|pin\.it)\//i.test(url);
/* the pin's number, following pin.it's short-link redirects */
async function pinId(start) {
  let url = start;
  for (let hop = 0; hop < 5; hop++) {
    const m = url.match(/pinterest\.[a-z.]+\/pin\/(?:[^/?#]*--)?(\d{6,})/i);
    if (m) return m[1];
    const safe = await safeUrl(url);
    if (!safe) return null;
    const r = await fetch(safe, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(6000) });
    const loc = r.headers.get('location');
    if (!loc) return null;
    url = new URL(loc, safe).href;
  }
  return null;
}
/* the first mp4 anywhere in a pin (a video pin, or an idea pin's pages); 720p first */
function mp4Of(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 8) return null;
  if (o.video_list && typeof o.video_list === 'object') {
    const l = o.video_list, v = l.V_720P || l.V_EXP7 || l.V_EXP6 || Object.values(l).find((x) => x && /\.mp4(\?|$)/.test(String(x.url)));
    if (v && /\.mp4(\?|$)/.test(String(v.url))) return { url: String(v.url), poster: String(v.thumbnail || ''), seconds: Math.round((Number(v.duration) || 0) / 1000) };
  }
  for (const k of Object.keys(o)) { const f = mp4Of(o[k], depth + 1); if (f) return f; }
  return null;
}
/* an idea pin's (or a carousel's) pages: each one's picture, its video if it moves, and its words */
function slidesOf(p) {
  const pick = (imgs) => imgs && (imgs['736x'] || imgs['750x'] || imgs.originals || Object.values(imgs)[0]);
  const out = [];
  for (const pg of ((p.story_pin_data || {}).pages || []).slice(0, 20)) {
    const blocks = pg.blocks || [];
    const img = pick((pg.image_adjusted || {}).images) || pick((pg.image || {}).images) || pick(((blocks.find((b) => b.image) || {}).image || {}).images);
    const v = mp4Of(pg);
    const text = blocks.map((b) => decode(b.text || '')).filter(Boolean).join(' · ').slice(0, 400);
    if (img || v) out.push({ image: String((img && img.url) || (v && v.poster) || '').replace(/^http:/, 'https:'), video: v ? v.url : '', text });
  }
  for (const slot of (((p.carousel_data || {}).carousel_slots) || []).slice(0, 20)) {
    const img = pick(slot.images);
    if (img) out.push({ image: String(img.url).replace(/^http:/, 'https:'), video: '', text: decode(slot.title || slot.description || '').slice(0, 300) });
  }
  return out;
}
/* { id, title, description, image, video, poster, seconds, source, site, ingredients, slides, words } or null */
async function readPin(url) {
  const id = await pinId(url);
  if (!id) return null;
  const r = await fetch('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=' + id, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(7000) });
  if (!r.ok) return null;
  const p = (((await r.json().catch(() => ({}))).data) || [])[0];
  if (!p || p.error) return null;
  const rich = p.rich_metadata || {}, imgs = p.images || {};
  const img = imgs['564x'] || imgs.orig || Object.values(imgs)[0] || {};
  const v = mp4Of({ videos: p.videos }) || mp4Of(p);
  const ingredients = [];
  for (const c of ((rich.recipe || {}).categorized_ingredients || [])) for (const i of (c.ingredients || [])) if (i && i.name) ingredients.push([i.amt, i.name].filter(Boolean).join(' '));
  const slides = slidesOf(p), meta2 = (p.story_pin_data || {}).metadata || {};
  /* an idea pin's own recipe (ingredients, steps) and every page's words, for /api/extract */
  const words = [meta2.recipe_data ? 'Recipe on the pin: ' + JSON.stringify(meta2.recipe_data).slice(0, 4000) : '', slides.map((x, i) => x.text && 'Page ' + (i + 1) + ': ' + x.text).filter(Boolean).join('\n')].filter(Boolean).join('\n');
  const source = decode(rich.url || p.link || '');
  /* the smallest mp4 of the pin's video, for Gemini to watch (it reads a small one as well, and sooner) */
  const sizes = Object.values(((p.videos || {}).video_list) || {}).filter((x) => x && /\.mp4(\?|$)/.test(String(x.url)));
  const small = sizes.sort((a, b) => (Number(a.width) || 9999) - (Number(b.width) || 9999)).find((x) => (Number(x.width) || 0) >= 360) || sizes[0];
  return {
    id,
    title: decode(rich.title || p.grid_title || p.title || meta2.pin_title || '').slice(0, 160),
    description: decode(p.description || rich.description || '').slice(0, 1500),
    image: String(img.url || '').replace(/^http:/, 'https:'),
    video: v ? v.url : '', poster: v ? v.poster : '', seconds: v ? v.seconds : 0, clip: small ? String(small.url) : (v ? v.url : ''),
    source: /^https?:\/\//.test(source) && !isPinterest(source) ? source : '',
    site: decode(rich.site_name || '').slice(0, 60),
    recipe: !!rich.recipe,
    ingredients: ingredients.slice(0, 40),
    slides: slides.length > 1 ? slides : [],
    words,
  };
}

module.exports = { geminiModels, placePic, pagePictures, geminiKey, safeError, signedIn, cors, safeUrl, decode, meta, pageText, readUrl, readPage, isYouTube, isPinterest, readPin };
