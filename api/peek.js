/*
 * POST /api/peek: reads a saved link's page for Logtra's Saves shelf, and sends back its title,
 * picture, site name, a short description and what kind of thing it is (from the page's own
 * schema.org data: a Recipe, a Restaurant, a Movie, a Book, a Product).
 *
 * A phone app or a web page cannot read another site's page itself, so this does it. Only
 * signed-in Logtra users may call it (the Supabase session token is checked first), only public
 * http(s) addresses are read (no local or private network addresses, checked again on every
 * redirect), and at most 1.2 MB of a page is read. YouTube links are asked of YouTube's own oEmbed instead
 * (its pages put their tags past the first 800 KB).
 *
 * Body: { url }   Reply: { title, image, site, description, hint } or { error }
 */
const dns = require('dns').promises;
const net = require('net');

const SUPABASE_URL = 'https://iglvfnjrpicmzycajany.supabase.co';
const SUPABASE_KEY = 'sb_publishable_9mGWJCKJQNxcC8RWdzCFRg_5xD8nYqy'; // the public key, same as the app's
const MAX = 1200 * 1024;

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

/* the page's own schema.org type says what it is */
function hintOf(html, site) {
  const types = [...html.matchAll(/"@type"\s*:\s*\[?\s*"([A-Za-z]+)"/g)].map((m) => m[1]);
  const og = meta(html, ['og:type']).toLowerCase();
  const has = (...t) => types.some((x) => t.includes(x));
  if (has('Recipe')) return 'recipe';
  if (has('CafeOrCoffeeShop', 'Bakery')) return 'cafe';
  if (has('Restaurant', 'FoodEstablishment', 'FastFoodRestaurant', 'BarOrPub')) return 'restaurant';
  if (has('ExercisePlan', 'ExerciseAction')) return 'workout';
  if (has('Event', 'MusicEvent', 'ComedyEvent', 'Festival', 'TheaterEvent')) return 'event';
  if (has('Hotel', 'LodgingBusiness', 'TouristAttraction', 'Place', 'LocalBusiness', 'Landmark', 'Museum', 'Park', 'Beach')) return 'place';
  if (has('Movie', 'TVSeries', 'TVSeason', 'TVEpisode') || /^video\.(movie|tv_show|episode)/.test(og)) return 'watch';
  if (has('Book') || og === 'book' || og === 'books.book') return 'read';
  if (has('Product') || og === 'product' || og === 'og:product') return 'buy';
  if (/^(maps\.google|google\.[a-z.]+$)/.test(site) && /\/maps/.test(html.slice(0, 2000))) return 'place';
  return '';
}

async function readPage(start) {
  let url = start;
  for (let hop = 0; hop < 4; hop++) {
    const safe = await safeUrl(url);
    if (!safe) return null;
    const r = await fetch(safe, {
      redirect: 'manual',
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; LogtraPreview/1.0; +https://logtra.vercel.app)', accept: 'text/html,application/xhtml+xml', 'accept-language': 'en-IN,en;q=0.8' },
      signal: AbortSignal.timeout(8000),
    });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { url = new URL(r.headers.get('location'), safe).href; continue; }
    if (!r.ok || !/html/i.test(r.headers.get('content-type') || '')) return null;
    /* only the top of the page: the tags are in its head */
    const reader = r.body.getReader();
    let got = 0; const parts = [];
    while (got < MAX) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length;
    }
    reader.cancel().catch(() => {});
    return { html: Buffer.concat(parts.map((p) => Buffer.from(p))).toString('utf8'), url: safe };
  }
  return null;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });

  /* signed-in Logtra users only */
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Sign in first.' });
  const who = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + token } });
  if (!who.ok) return res.status(401).json({ error: 'Sign in first.' });

  const url = String((req.body || {}).url || '').trim().slice(0, 2000);
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Send a link.' });

  try {
    /* YouTube says what a video is through oEmbed, quicker and surer than its huge page */
    if (/^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(url)) {
      const o = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(url), { signal: AbortSignal.timeout(6000) });
      if (o.ok) {
        const v = await o.json();
        return res.status(200).json({ title: String(v.title || '').slice(0, 160), image: String(v.thumbnail_url || '').replace(/^http:/, 'https:').slice(0, 1000), site: 'YouTube', description: v.author_name ? 'by ' + String(v.author_name).slice(0, 80) : '', hint: '' });
      }
    }
    const page = await readPage(url);
    if (!page) return res.status(422).json({ error: 'That page could not be read.' });
    const { html } = page;
    const site = page.url.hostname.replace(/^(www|m|mobile)\./, '');
    let title = meta(html, ['og:title', 'twitter:title']) || decode((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1]);
    /* a reel's title is "Name on Instagram: "the caption"": keep the caption; a bare site name says nothing */
    title = title.replace(/^.{0,80}? on (Instagram|Facebook|TikTok)\s*[:|]\s*/i, '').replace(/^["“'](.*)["”']$/s, '$1').trim();
    if (/^(instagram|facebook|tiktok|youtube|login)$/i.test(title)) title = '';
    let image = meta(html, ['og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src']);
    if (image) { try { image = new URL(image, page.url).href.replace(/^http:/, 'https:'); } catch { image = ''; } }
    return res.status(200).json({
      title: title.slice(0, 160),
      image: image.slice(0, 1000),
      site: (meta(html, ['og:site_name']) || site).slice(0, 60),
      description: meta(html, ['og:description', 'description', 'twitter:description']).slice(0, 300),
      hint: hintOf(html, site),
    });
  } catch {
    return res.status(422).json({ error: 'That page could not be read.' });
  }
};
