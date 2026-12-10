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
// Newsroom data now comes from our own Vercel route, which talks to Supabase
// REST directly (the Supabase edge function endpoint stopped responding).
const CMS_API = "/api/newsroom";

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

async function fetchArticles(origin) {
  if (cachedArticles && Date.now() - cachedArticles.at < TTL) {
    return cachedArticles.data;
  }
  try {
    // Try the resource/action endpoint first, then fallback to plain list
    let resp = await fetch(origin + CMS_API + "?resource=stories&action=list&limit=500", {
      headers: { Accept: "application/json" },
    });

    if (!resp.ok) {
      resp = await fetch(origin + CMS_API, {
        headers: { Accept: "application/json" },
      });
    }

    if (!resp.ok) {
      console.error("CMS API returned " + resp.status);
      return cachedArticles ? cachedArticles.data : [];
    }

    const json = await resp.json();
    const articles = extractArticles(json);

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
  const origin = `${req.headers["x-forwarded-proto"] || "https"}://${req.headers["x-forwarded-host"] || req.headers.host}`;

  if (type === "news") {
    const articles = await fetchArticles(origin);
    return new Response(buildNewsSitemap(articles), {
      status: 200,
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        "Cache-Control": "public, max-age=300, s-maxage=300",
      },
    });
  }

  if (type === "sitemap" || url.pathname === "/sitemap.xml" || url.pathname === "/news-sitemap.xml" || url.pathname === "/api/sitemap") {
    const articles = await fetchArticles(origin);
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
