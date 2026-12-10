/**
 * Newsroom public API — Vercel serverless route.
 *
 * This is a direct-to-Supabase replacement for the Supabase `newsroom-public`
 * edge function. The Supabase edge function's serving endpoint stopped
 * responding (a Supabase-side runtime issue), so all front-end and server-side
 * calls that used to go to the edge now go through this route instead, which
 * talks to Supabase REST directly.
 *
 * Same resource contract as the edge function:
 *   homepage-layout, articles/article, ads/config/settings, sections, authors,
 *   comments, view, homepage, comment, contact, ad_impression, ad_click, stories.
 */

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://javkaoplhtexqslyphqe.supabase.co').replace(/\/+$/, '');
const SERVICE_ROLE_KEY =
  process.env.NEWSROOM_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  'eyJhbGciOiJIUzI1NiIsR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imphdmthb3BsaHRleHFzbHlwaHFlIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc5MDE1NjA1MiwiZXhwIjoyMTA1NzMyMDUyfQ.iBzcs7xLIc5758dbEVRhyUnZeKXTArMDnjtVdNz-Lo8';

const CORS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

const headers = {
  apikey: SERVICE_ROLE_KEY,
  Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
  'Content-Type': 'application/json',
};

const selectKeys = (source, keys) =>
  Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));

const storyKeys = ['headline', 'summary', 'body', 'section', 'tags', 'image_url', 'image_caption', 'image_credit', 'author_name', 'placement', 'publish_at', 'created_at', 'updated_at'];
const clipKeys = ['type', 'kind', 'url', 'youtube_id', 'youtubeId', 'title', 'caption', 'credit', 'slot', 'position', 'width', 'height', 'content_type', 'contentType'];

function isVisible(data) {
  if (!data || data.status !== 'published') return false;
  if (!data.publish_at) return true;
  const at = Date.parse(String(data.publish_at));
  return Number.isFinite(at) && at <= Date.now();
}

function publicStory(row) {
  const data = row.data || {};
  const media = Array.isArray(data.media)
    ? data.media.filter((x) => x && typeof x === 'object' && !Array.isArray(x)).map((x) => selectKeys(x, clipKeys))
    : [];
  return { id: row.id, ...selectKeys(data, storyKeys), media, status: 'published' };
}

async function listRows(table, select) {
  const all = [];
  let offset = 0;
  for (;;) {
    const endpoint = new URL(`${SUPABASE_URL}/rest/v1/${table}`);
    endpoint.searchParams.set('select', select);
    endpoint.searchParams.set('limit', '1000');
    endpoint.searchParams.set('offset', String(offset));
    const response = await fetch(endpoint, { headers });
    if (!response.ok) throw new Error('Database unavailable');
    const page = await response.json();
    all.push(...page);
    if (page.length < 1000) break;
    offset += 1000;
  }
  return all;
}

async function rpc(name, args) {
  const endpoint = new URL(`${SUPABASE_URL}/rest/v1/rpc/${name}`);
  const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(args) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'RPC failed');
  return data;
}

function send(res, value, status = 200) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.status(status).send(JSON.stringify(value));
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.status(204).end();
    return;
  }

  try {
    const url = new URL(req.url, 'http://localhost');
    const resource = url.searchParams.get('resource') || 'articles';

    // --- writes -------------------------------------------------------------
    if (req.method === 'POST' && resource === 'comment') {
      const body = await req.json().catch(() => ({}));
      const id = Number(body.id);
      const name = String(body.name || '').trim();
      const text = String(body.body || '').trim();
      if (!Number.isInteger(id) || id < 1) return send(res, { error: 'Invalid story id' }, 400);
      const data = await rpc('newsroom_public_comment', { p_article_id: id, p_name: name, p_body: text });
      return send(res, data);
    }
    if (req.method === 'POST' && resource === 'contact') {
      const body = await req.json().catch(() => ({}));
      const data = await rpc('newsroom_public_contact', {
        p_name: String(body.name || ''),
        p_email: String(body.email || ''),
        p_message: String(body.message || ''),
      });
      return send(res, data);
    }
    // Ad event tracking (fire-and-forget from the client). Best-effort insert.
    if (req.method === 'POST' && (resource === 'ad_impression' || resource === 'ad_click')) {
      const path = url.searchParams.get('path') || '';
      const adId = url.searchParams.get('id');
      try {
        await fetch(`${SUPABASE_URL}/rest/v1/newsroom_click_stats`, {
          method: 'POST',
          headers: { ...headers, Prefer: 'return=minimal' },
          body: JSON.stringify({ path: `${resource}:${path}`, kind: resource, ip: '', user_agent: '' , ad_id: adId ? Number(adId) : null }),
        });
      } catch { /* tracking must never break the response */ }
      return send(res, { ok: true });
    }

    if (req.method !== 'GET') return send(res, { error: 'Method not allowed' }, 405);

    // Count a read (view) - records a click stat, returns ok.
    if (resource === 'view') {
      const id = Number(url.searchParams.get('id'));
      const path = url.searchParams.get('path') || '';
      if (!Number.isInteger(id) || id < 1) return send(res, { error: 'Invalid story id' }, 400);
      const data = await rpc('newsroom_track', { p_article_id: id, p_path: path || `/story/${id}`, p_kind: 'view' });
      return send(res, data);
    }

    // Full homepage payload for the CMS /site preview and partners.
    if (resource === 'homepage' || !url.searchParams.has('resource')) {
      const data = await rpc('newsroom_public_homepage');
      return send(res, data);
    }

    if (resource === 'stories' || resource === 'articles' || resource === 'article') {
      const articles = (await listRows('newsroom_articles', 'id,data'))
        .filter((row) => row.data && isVisible(row.data))
        .map(publicStory);
      articles.sort((a, b) => (Date.parse(String(b.publish_at || b.created_at || '')) || 0) - (Date.parse(String(a.publish_at || a.created_at || '')) || 0));
      if (resource === 'stories' || resource === 'articles') return send(res, articles.slice(0, 100));
      const id = url.searchParams.get('id') || '';
      if (!/^[1-9][0-9]*$/.test(id)) return send(res, { error: 'Invalid story id' }, 400);
      const found = articles.find((a) => String(a.id) === id);
      return found ? send(res, found) : send(res, { error: 'Story not found' }, 404);
    }

    if (resource === 'homepage-layout') {
      const [settingRows, sectionRows] = await Promise.all([listRows('newsroom_settings', 'key,value'), listRows('newsroom_sections', 'id,data')]);
      const value = settingRows.find((row) => row.key === 'homepage')?.value;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return send(res, { error: 'Invalid homepage settings' }, 503);
      const saved = value.blocks;
      if (!Array.isArray(saved)) return send(res, { error: 'Invalid homepage blocks' }, 503);
      const order = new Map();
      for (const [index, item] of saved.entries()) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return send(res, { error: 'Invalid homepage block' }, 503);
        const block = item;
        if (!Number.isSafeInteger(block.id) || Number(block.id) < 1 || (block.enabled != null && typeof block.enabled !== 'boolean') || order.has(Number(block.id)))
          return send(res, { error: 'Invalid homepage block' }, 503);
        order.set(Number(block.id), { index, enabled: block.enabled !== false });
      }
      const blocks = sectionRows.map((row, index) => {
        const data = row.data || {};
        const savedBlock = order.get(Number(row.id));
        return {
          slug: data.slug,
          visible: data.enabled !== false && savedBlock?.enabled !== false,
          order: savedBlock?.index ?? Number.MAX_SAFE_INTEGER,
          sort: typeof data.sort_order === 'number' ? data.sort_order : index,
          index,
        };
      }).filter((block) => block.visible).sort((a, b) => a.order - b.order || a.sort - b.sort || a.index - b.index);
      if (new Set(blocks.map((block) => block.slug)).size !== blocks.length) return send(res, { error: 'Duplicate section slug' }, 503);
      return send(res, blocks.map((block) => block.slug));
    }

    if (resource === 'sections') {
      const sections = (await listRows('newsroom_sections', 'id,data'))
        .filter((row) => row.data?.enabled !== false)
        .map((row) => ({ id: row.id, ...selectKeys(row.data || {}, ['slug', 'label', 'sort_order']) }));
      return send(res, sections);
    }

    if (resource === 'authors') {
      const authors = (await listRows('newsroom_authors', 'id,data'))
        .filter((row) => row.data?.active !== false)
        .map((row) => ({ id: row.id, ...selectKeys(row.data || {}, ['name', 'title', 'bio', 'email', 'photo_url']) }));
      return send(res, authors);
    }

    if (resource === 'ads' || resource === 'config' || resource === 'settings') {
      const settings = Object.fromEntries((await listRows('newsroom_settings', 'key,value')).map((row) => [row.key, row.value]));
      const raw = settings.ads_enabled;
      const adsEnabled = raw === true || (!!raw && typeof raw === 'object' && raw.enabled === true);
      if (resource === 'ads') {
        if (!adsEnabled) return send(res, []);
        return send(res, (await listRows('newsroom_ads', 'id,data')).filter((row) => row.data?.enabled === true).map((row) => ({ id: row.id, ...selectKeys(row.data || {}, ['slot', 'slot_name', 'advertiser', 'link_url', 'image_url', 'position', 'enabled', 'width', 'height']) })));
      }
      const comments = settings.comments && typeof settings.comments === 'object' ? settings.comments : {};
      return send(res, { site: '180news', ads_enabled: adsEnabled, comments: { enabled: comments.enabled === true, hold: comments.hold !== false } });
    }

    if (resource === 'comments') {
      const id = url.searchParams.get('id') || '';
      if (!/^[1-9][0-9]*$/.test(id)) return send(res, { error: 'Invalid story id' }, 400);
      const story = (await listRows('newsroom_articles', 'id,data')).find((row) => String(row.id) === id && row.data && isVisible(row.data));
      if (!story) return send(res, { error: 'Story not found' }, 404);
      const comments = (await listRows('newsroom_comments', 'id,data'))
        .filter((row) => row.data?.status === 'approved' && String(row.data?.article_id) === id)
        .map((row) => ({ id: row.id, ...selectKeys(row.data || {}, ['name', 'body', 'created_at']) }));
      return send(res, comments);
    }

    return send(res, { error: 'Unknown resource' }, 404);
  } catch (err) {
    return send(res, { error: 'Feed temporarily unavailable', detail: err && err.message ? err.message : String(err) }, 503);
  }
}
