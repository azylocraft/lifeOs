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

const isYouTube = (url) => /^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(url);

module.exports = { signedIn, cors, safeUrl, decode, meta, pageText, readUrl, readPage, isYouTube };
