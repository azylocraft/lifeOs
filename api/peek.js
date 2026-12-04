/*
 * POST /api/peek: reads a saved link's page for Logtra's Saves shelf, and sends back its title,
 * picture, site name, a short description and what kind of thing it is (from the page's own
 * schema.org data: a Recipe, a Restaurant, a Movie, a Book, a Product).
 *
 * A phone app or a web page cannot read another site's page itself, so this does it. Only
 * signed-in Logtra users may call it, and only public addresses are read (api/_page.js).
 * YouTube links are asked of YouTube's own oEmbed instead (its pages put their tags past the
 * first 800 KB). What is inside a save (a recipe's steps, a video's places) is /api/extract's job.
 *
 * Pinterest pins are asked of Pinterest's public pin feed (its pages are built by scripts): they also
 * bring the pin's video and the page the pin links to (video, source),
 * and an idea pin's pages (slides: [{ image, video, text }]).
 *
 * Body: { url }   Reply: { title, image, site, description, hint, video?, source? } or { error }
 */
const { cors, signedIn, meta, decode, readPage, isYouTube, isPinterest, readPin } = require('./_page');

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

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (!(await signedIn(req))) return res.status(401).json({ error: 'Sign in first.' });

  const url = String((req.body || {}).url || '').trim().slice(0, 2000);
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Send a link.' });

  try {
    /* YouTube says what a video is through oEmbed, quicker and surer than its huge page */
    if (isYouTube(url)) {
      const o = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(url), { signal: AbortSignal.timeout(6000) });
      if (o.ok) {
        const v = await o.json();
        return res.status(200).json({ title: String(v.title || '').slice(0, 160), image: String(v.thumbnail_url || '').replace(/^http:/, 'https:').slice(0, 1000), site: 'YouTube', description: v.author_name ? 'by ' + String(v.author_name).slice(0, 80) : '', hint: '' });
      }
    }
    /* a pin: Pinterest's own feed has its picture, its video and the recipe page it links to */
    if (isPinterest(url)) {
      const pin = await readPin(url).catch(() => null);
      if (pin) {
        return res.status(200).json({
          title: (pin.title || pin.description.split(/[.!\n]/)[0]).slice(0, 160), image: pin.poster || pin.image, site: 'Pinterest',
          description: pin.description.slice(0, 300), hint: pin.recipe ? 'recipe' : '', video: pin.video, source: pin.source, slides: pin.slides,
        });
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
