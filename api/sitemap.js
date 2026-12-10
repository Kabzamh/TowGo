/**
 * Dynamic sitemap generator.
 *
 * Serves two sitemaps:
 *   /sitemap.xml       - regular sitemap: static pages + all CMS article URLs
 *   /news-sitemap.xml  - Google News sitemap: articles from the last 48 hours
 *
 * CMS articles are fetched from the Supabase newsroom-public edge function.
 */

const SITE = "https://180news.co.za";
// Newsroom data: call Supabase REST directly (the Supabase edge function
// endpoint stopped responding, and a serverless function fetching its own
// deployment URL can hang, so we go straight to Supabase here too).
const SUPABASE_URL = (process.env.SUPABASE_URL || "https://javkaoplhtexqslyphqe.supabase.co").replace(/\/+$/, "");
const SERVICE_ROLE_KEY =
  process.env.NEWSROOM_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  "eyJhbGciOiJIUzI1NiIsR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imphdmthb3BsaHRleHFzbHlwaHFlIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc5MDE1NjA1MiwiZXhwIjoyMTA1NzMyMDUyfQ.iBzcs7xLIc5758dbEVRhyUnZeKXTArMDnjtVdNz-Lo8";
const SUPABASE_HEADERS = {
  apikey: SERVICE_ROLE_KEY,
  Authorization: "Bearer " + SERVICE_ROLE_KEY,
  "Content-Type": "application/json",
};

const STATIC_PAGES = [
  { loc: SITE + "/", changefreq: "hourly", priority: "1.0" },
  { loc: SITE + "/latest", changefreq: "always", priority: "0.9" },
  { loc: SITE + "/section/elections", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/section/south-africa", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/section/politics", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/section/business", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/section/sport", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/section/world", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/section/africa", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/section/tech", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/section/life", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/section/opinion", changefreq: "hourly", priority: "0.8" },
  { loc: SITE + "/results", changefreq: "hourly", priority: "0.7" },
  { loc: SITE + "/results/party", changefreq: "hourly", priority: "0.6" },
  { loc: SITE + "/results/seats", changefreq: "hourly", priority: "0.6" },
  { loc: SITE + "/about", changefreq: "monthly", priority: "0.5" },
  { loc: SITE + "/policy", changefreq: "yearly", priority: "0.3" },
  { loc: SITE + "/terms", changefreq: "yearly", priority: "0.3" },
];

const TTL = 5 * 60 * 1000;
let cachedArticles = null;

function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Extract articles from the CMS API response — handles multiple shapes
function extractArticles(json) {
  // Direct array
  if (Array.isArray(json)) return json;
  // { data: [...] }
  if (Array.isArray(json.data)) return json.data;
  // { stories: [...] }
  if (Array.isArray(json.stories)) return json.stories;
  // { sections: [{ stories: [...] }] }
  if (Array.isArray(json.sections)) {
    return json.sections.flatMap((s) =>
      Array.isArray(s.stories) ? s.stories : []
    );
  }
  // { articles: [...] }
  if (Array.isArray(json.articles)) return json.articles;
  return [];
}

async function fetchArticles() {
  if (cachedArticles && Date.now() - cachedArticles.at < TTL) {
    return cachedArticles.data;
  }
  try {
    // Fetch published articles straight from Supabase REST.
    // AbortController guards against a hanging request: if Supabase is slow
    // or unreachable, we degrade to the cache/static pages instead of timing
    // out the whole function (which would surface as a 504 / "Failed to fetch").
    const endpoint = new URL(SUPABASE_URL + "/rest/v1/newsroom_articles");
    endpoint.searchParams.set("select", "id,data");
    endpoint.searchParams.set("limit", "1000");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let resp;
    resp = await fetch(endpoint, { headers: SUPABASE_HEADERS, signal: controller.signal });
    if (!resp.ok) {
      clearTimeout(timer);
      console.error("Supabase returned " + resp.status);
      return cachedArticles ? cachedArticles.data : [];
    }
    // Timeout covers the body read too, so a stalled response can't hang.
    const rows = await resp.json();
    clearTimeout(timer);
    const now = Date.now();
    const articles = rows
      .filter((row) => {
        const d = row.data;
        if (!d || d.status !== "published") return false;
        if (!d.publish_at) return true;
        const at = Date.parse(String(d.publish_at));
        return Number.isFinite(at) && at <= now;
      })
      .map((row) => ({
        id: row.id,
        title: row.data.headline || "Story",
        published_at: row.data.publish_at || row.data.created_at || null,
      }))
      .sort((a, b) => (Date.parse(String(b.published_at || "")) || 0) - (Date.parse(String(a.published_at || "")) || 0));

    cachedArticles = { at: Date.now(), data: articles };
    return articles;
  } catch (e) {
    console.error("Failed to fetch articles for sitemap:", e);
    return cachedArticles ? cachedArticles.data : [];
  }
}

function buildSitemap(pages) {
  const urls = pages.map(function (p) {
    return "  <url>\n    <loc>" + escapeXml(p.loc) + "</loc>\n    <changefreq>" + p.changefreq + "</changefreq>\n    <priority>" + p.priority + "</priority>\n  </url>";
  }).join("\n");
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls + "\n</urlset>";
}

function buildNewsSitemap(articles) {
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  const recent = articles.filter(function (a) {
    const ts = Date.parse(a.published_at);
    return !isNaN(ts) && ts >= cutoff;
  });
  const urls = recent.map(function (a) {
    const loc = SITE + "/story/" + a.id;
    const pubDate = new Date(a.published_at).toISOString();
    return "  <url>\n    <loc>" + escapeXml(loc) + "</loc>\n    <news:news>\n      <news:publication>\n        <news:name>180news</news:name>\n        <news:language>en</news:language>\n      </news:publication>\n      <news:publication_date>" + escapeXml(pubDate) + "</news:publication_date>\n      <news:title>" + escapeXml(a.title) + "</news:title>\n    </news:news>\n  </url>";
  }).join("\n");
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n' + urls + "\n</urlset>";
}

export default async function handler(req) {
  const url = new URL(req.url, "http://localhost");

  // Both /sitemap.xml and /news-sitemap.xml are rewritten to /api/sitemap.
  // Use the ?type= query param to distinguish which one was requested.
  const type = url.searchParams.get("type");

  if (type === "news") {
    const articles = await fetchArticles();
    return new Response(buildNewsSitemap(articles), {
      status: 200,
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=300",
      },
    });
  }

  if (type === "sitemap" || url.pathname === "/sitemap.xml" || url.pathname === "/news-sitemap.xml" || url.pathname === "/api/sitemap") {
    const articles = await fetchArticles();
    const pages = STATIC_PAGES.slice();
    for (const a of articles) {
      pages.push({ loc: SITE + "/story/" + a.id, changefreq: "daily", priority: "0.7" });
    }
    return new Response(buildSitemap(pages), {
      status: 200,
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=300",
      },
    });
  }

  return new Response("Not found", { status: 404 });
}
