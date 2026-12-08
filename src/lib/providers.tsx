import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { FEEDS, SECTIONS, feedsForSection, isNewsItem, toNewsItem, dedupeCap, byPublished, titleKey, CMS, NEWSROOM_PUBLIC_API, CMS_FEED_ID, ORIGIN, SITE_NAME, SECTION_MAP, cmsNumericId, cmsStoryId, type FeedDef, type NewsItem } from "./data";

/* ================= Preserved browser-local display settings =================
   Adverts are intentionally absent here: the CMS at cms.180news.co.za is the
   only master controller for the ads master switch and every ad creative. */
export type Settings = { hiddenSections: string[]; hiddenSources: string[]; crawlEnabled: boolean; crawlSpeed: "slow" | "normal" | "fast"; crawlMessage: string; refreshMinutes: number; showScheduled: boolean; email: string; phone: string; adPhone: string };
export const DEFAULT_SETTINGS: Settings = { hiddenSections: [], hiddenSources: [], crawlEnabled: true, crawlSpeed: "normal", crawlMessage: "", refreshMinutes: 3, showScheduled: true, email: "newsroom@180news.co.za", phone: "+2781 659 6218", adPhone: "+2781 659 6218" };
export const REFRESH_OPTIONS = [3, 5, 10, 15, 0];
export const LIMITS = { titleMin: 8, titleMax: 140, summaryMax: 300, bodyMin: 80, bodyMax: 20000, authorMin: 2, authorMax: 60, messageMax: 140, imageBytes: 700000 };
const K_CONTROL = "180news:control:v1";
const isSection = (id: string) => SECTIONS.some((s) => s.id === id);
const trimTo = (v: unknown, max: number) => typeof v === "string" ? v.trim().slice(0, max) : "";
const validEmail = (i: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(i);
const validPhone = (i: string) => /^[+\d][\d\s()-]*$/.test(i) && i.replace(/\D/g, "").length >= 7;
function sanitiseSettings(raw: unknown): Settings {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const uniq = (g: unknown) => Array.isArray(g) ? [...new Set(g.filter((b) => typeof b === "string"))] as string[] : [];
  let hidden = uniq(o.hiddenSections).filter(isSection);
  if (hidden.length >= SECTIONS.length) hidden = [];
  const email = trimTo(o.email, 120), phone = trimTo(o.phone, 30), adPhone = trimTo(o.adPhone, 30);
  const refresh = Number(o.refreshMinutes);
  return {
    hiddenSections: hidden, hiddenSources: uniq(o.hiddenSources),
    crawlEnabled: typeof o.crawlEnabled === "boolean" ? o.crawlEnabled : DEFAULT_SETTINGS.crawlEnabled,
    crawlSpeed: o.crawlSpeed === "slow" || o.crawlSpeed === "fast" ? o.crawlSpeed : "normal",
    crawlMessage: typeof o.crawlMessage === "string" ? o.crawlMessage.replace(/\s+/g, " ").slice(0, LIMITS.messageMax) : "",
    refreshMinutes: REFRESH_OPTIONS.includes(refresh) ? refresh : DEFAULT_SETTINGS.refreshMinutes,
    showScheduled: o.showScheduled !== false,
    email: validEmail(email) ? email : DEFAULT_SETTINGS.email,
    phone: validPhone(phone) ? phone : DEFAULT_SETTINGS.phone,
    adPhone: validPhone(adPhone) ? adPhone : DEFAULT_SETTINGS.adPhone,
  };
}
/* Adverts are read-only in this app and are synchronised from the CMS.
   The type lives here so the public renderer and the read-only status page
   share the same normalised shape. */
export type CmsAd = {
  id: number;
  slot: string;
  slotName: string;
  advertiser: string;
  linkUrl: string;
  image?: string;
  position: string;
  enabled: boolean;
  width?: number;
  height?: number;
};
function readJson(key: string): unknown {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : null; } catch { return null; }
}
type ControlCtx = { settings: Settings; sections: { id: string; label: string }[] };
const ControlContext = createContext<ControlCtx | null>(null);
export function ControlProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettings] = useState<Settings>(() => sanitiseSettings(readJson(K_CONTROL)));
  useEffect(() => {
    const onStorage = (e: StorageEvent) => { if (e.key === K_CONTROL || e.key === null) setSettings(sanitiseSettings(readJson(K_CONTROL))); };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const sections = useMemo(() => SECTIONS.filter((s) => !settings.hiddenSections.includes(s.id)), [settings.hiddenSections]);
  const value = useMemo(() => ({ settings, sections }), [settings, sections]);
  return <ControlContext.Provider value={value}>{children}</ControlContext.Provider>;
}
export function useControl(): ControlCtx { const c = useContext(ControlContext); if (!c) throw new Error("useControl must be used inside <ControlProvider>"); return c; }

/* ================= News ================= */
export type FeedState = { items: NewsItem[]; origin: "live" | "relay" | "cache" | "snapshot" | "cms" | "none"; fetchedAt: number; error?: string };
export type CmsStatus = { state: "live" | "bundle" | "stale" | "unavailable" | "loading"; at: number; count: number };
export type CmsApprovedComment = { name: string; body: string; at: number | null };
export type CmsCommentSettings = { enabled: boolean; hold: boolean };
export type NewsStatus = { kind: "live" | "loading" | "saved" | "offline"; at: number | null; live: number; total: number };
type NewsCtx = {
  ready: boolean; refreshing: boolean; now: number;
  feeds: Record<string, FeedState>;
  bySection: Record<string, NewsItem[]>; byId: Map<string, NewsItem>; all: NewsItem[];
  featured?: NewsItem; headlines: NewsItem[];
  status: NewsStatus; cmsStatus: CmsStatus;
  adsEnabled: boolean; cmsAds: CmsAd[]; cmsAdsStatus: CmsStatus;
  cmsCommentsByArticleId: Record<number, CmsApprovedComment[]>; cmsCommentSettings: CmsCommentSettings;
  pendingCount: number; applyPending: () => void; refresh: () => void;
};
const NewsContext = createContext<NewsCtx | null>(null);
const K_FEEDS = "180news:feeds:v1";
const CACHE_FRESH_MS = 30 * 60000;
const STALE_MS = 20 * 60000;
const PER_FEED_CAP = 24;
const CACHE_CAP = 16;
const TOP_SECTIONS = ["south-africa", "politics", "business"];
function loadCache(): { feeds: Record<string, FeedState>; savedAt: number } | null {
  try {
    const raw = localStorage.getItem(K_FEEDS); if (!raw) return null;
    const o = JSON.parse(raw) as { savedAt?: unknown; feeds?: unknown };
    if (typeof o.savedAt !== "number" || !o.feeds || typeof o.feeds !== "object") return null;
    const feeds: Record<string, FeedState> = {};
    for (const f of FEEDS) {
      const d = (o.feeds as Record<string, unknown>)[f.id];
      if (!d || typeof d !== "object") continue;
      const items = (d as { items?: unknown }).items; const fetchedAt = (d as { fetchedAt?: unknown }).fetchedAt;
      if (!Array.isArray(items) || typeof fetchedAt !== "number") continue;
      const valid = items.filter(isNewsItem);
      if (valid.length) feeds[f.id] = { items: valid, origin: "cache", fetchedAt };
    }
    return Object.keys(feeds).length ? { feeds, savedAt: o.savedAt } : null;
  } catch { return null; }
}
function saveCache(feeds: Record<string, FeedState>) {
  try {
    const out: Record<string, { items: NewsItem[]; fetchedAt: number }> = {};
    for (const [k, v] of Object.entries(feeds)) if ((v.origin === "live" || v.origin === "relay" || v.origin === "cache") && v.items.length) out[k] = { items: v.items.slice(0, CACHE_CAP), fetchedAt: v.fetchedAt };
    if (Object.keys(out).length) localStorage.setItem(K_FEEDS, JSON.stringify({ savedAt: Date.now(), feeds: out }));
  } catch { /* ignore */ }
}
let snapshotPromise: Promise<{ generatedAt: number; feeds: Record<string, unknown> } | null> | null = null;
function loadSnapshot() {
  if (snapshotPromise) return snapshotPromise;
  snapshotPromise = (async () => {
    for (const url of [`${ORIGIN}/snapshot.json`, "/snapshot.json"]) {
      try {
        const r = await fetch(url, { headers: { Accept: "application/json" } });
        if (!r.ok) continue;
        const j = await r.json();
        if (j && typeof j.generatedAt === "number" && j.feeds && typeof j.feeds === "object") return j;
      } catch { /* try next */ }
    }
    snapshotPromise = null; return null;
  })();
  return snapshotPromise;
}
class HttpError extends Error { status: number; constructor(s: number) { super(`HTTP ${s}`); this.status = s; } }
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal;
}
async function fetchJson(url: string, ms: number): Promise<unknown> {
  const r = await fetch(url, { signal: timeoutSignal(ms), headers: { Accept: "application/json" } });
  if (!r.ok) throw new HttpError(r.status);
  if (!(r.headers.get("content-type") ?? "").includes("json")) throw new Error("Unexpected response");
  return r.json();
}
function errText(e: unknown): string {
  return e instanceof Error ? (e.name === "TimeoutError" || e.name === "AbortError" ? "Timed out" : e.name === "TypeError" ? "Network error" : e.message.slice(0, 100)) : "Request failed";
}
let relayBlockedUntil = 0; let relayActive = 0; const relayQueue: (() => void)[] = [];
async function relayGate<T>(fn: () => Promise<T>): Promise<T> {
  if (relayActive >= 4) await new Promise<void>((res) => relayQueue.push(res));
  relayActive += 1;
  try { return await fn(); } finally { relayActive -= 1; relayQueue.shift()?.(); }
}
async function fetchViaRelay(feed: FeedDef): Promise<NewsItem[]> {
  if (Date.now() < relayBlockedUntil) throw new Error("Relay is rate-limited");
  let payload: unknown;
  try { payload = await fetchJson(`https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(feed.url)}`, 12000); }
  catch (e) { if (e instanceof HttpError && e.status === 429) relayBlockedUntil = Date.now() + 10 * 60000; throw e; }
  const o = payload as { status?: string; items?: unknown };
  if (!o || o.status !== "ok" || !Array.isArray(o.items)) throw new Error("Relay could not read feed");
  const out: NewsItem[] = [];
  for (const raw of o.items as Record<string, unknown>[]) {
    const enc = raw.enclosure as { link?: string; type?: string } | undefined;
    const thumb = enc?.link && (!enc.type || enc.type.startsWith("image/")) ? enc.link : undefined;
    const pubRaw = typeof raw.pubDate === "string" ? raw.pubDate : "";
    const pub = pubRaw ? Date.parse(`${pubRaw.trim().replace(" ", "T")}Z`) : NaN;
    const item = toNewsItem({ title: String(raw.title ?? ""), link: String(raw.link ?? ""), descriptionHtml: String(raw.description ?? ""), contentHtml: String(raw.content ?? ""), image: (typeof raw.thumbnail === "string" && raw.thumbnail ? raw.thumbnail : thumb), author: typeof raw.author === "string" ? raw.author : undefined, categories: Array.isArray(raw.categories) ? raw.categories.filter((g) => typeof g === "string") as string[] : [], published: Number.isNaN(pub) ? null : pub }, feed);
    if (item) out.push(item);
  }
  const cleaned = dedupeCap(out, PER_FEED_CAP);
  if (!cleaned.length) throw new Error("Feed returned no stories");
  return cleaned;
}
async function fetchViaApi(feeds: FeedDef[]): Promise<Record<string, { items: NewsItem[]; fetchedAt: number }>> {
  const ids = feeds.map((f) => f.id).join(",");
  const payload = await fetchJson(`/api/feed?ids=${encodeURIComponent(ids)}`, 14000) as { feeds?: unknown };
  if (!payload || typeof payload.feeds !== "object" || payload.feeds === null) throw new Error("Unexpected response");
  const now = Date.now(); const out: Record<string, { items: NewsItem[]; fetchedAt: number }> = {};
  for (const f of feeds) {
    const entry = (payload.feeds as Record<string, unknown>)[f.id] as { ok?: boolean; items?: unknown; fetchedAt?: unknown } | undefined;
    if (entry?.ok && Array.isArray(entry.items)) {
      const valid = entry.items.filter(isNewsItem);
      const at = typeof entry.fetchedAt === "number" && entry.fetchedAt > 0 ? Math.min(entry.fetchedAt, now) : now;
      if (valid.length) out[f.id] = { items: valid, fetchedAt: at };
    }
  }
  return out;
}
type FetchOutcome = { ok: true; items: NewsItem[]; origin: "live" | "relay"; fetchedAt: number } | { ok: false; error: string };
let apiBlockedUntil = 0;
async function fetchSectionFeeds(feeds: FeedDef[]): Promise<Record<string, FetchOutcome>> {
  const out: Record<string, FetchOutcome> = {};
  // The original gates both its /api/feed call and the rss2json relay behind one
  // cooldown timer, so an /api failure also blocks the relay. On this clone (no
  // same-origin /api unless proxied) keep the two cooldowns separate so the
  // relay fallback can actually run, as the UI promises ("Live via relay").
  if (Date.now() > apiBlockedUntil) {
    try {
      const live = await fetchViaApi(feeds);
      for (const [k, v] of Object.entries(live)) out[k] = { ok: true, items: v.items, origin: "live", fetchedAt: v.fetchedAt };
    } catch { apiBlockedUntil = Date.now() + 10 * 60000; }
  }
  await Promise.all(feeds.filter((f) => !out[f.id]).map((f) => relayGate(async () => {
    try { out[f.id] = { ok: true, items: await fetchViaRelay(f), origin: "relay", fetchedAt: Date.now() }; }
    catch (e) { out[f.id] = { ok: false, error: errText(e) }; }
  })));
  return out;
}
// CMS sync — 180news' own stories are loaded from cms.180news.co.za.
// The CMS public contract (GET /api/public?resource=articles|article|comments) returns
// snake_case records: {id, headline, summary, body, section, tags, image_url,
// image_caption, image_credit, author_name, placement (main|headline|none), status,
// publish_at, media[], …} and story paths /story/my-cmsNNNNNNN. We map both that
// contract and the older camelCase shape the original front page expected.
// The read-only Supabase feed is the authoritative source. Do not fall back to
// the CMS bundle: its old seed could resurrect a story an editor has unpublished.
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? v as Record<string, unknown> : {});
function parseCmsDate(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim(); if (!s) return null;
  const t = Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(s) ? s : `${s.replace(" ", "T")}Z`);
  return Number.isFinite(t) ? t : null;
}
/** CMS image/media URLs may be site-relative (e.g. /images/news/…) — resolve on the CMS origin. */
function resolveCmsUrl(v: unknown): string | undefined {
  if (!nonEmpty(v)) return undefined;
  const s = v.trim();
  if (/^https:\/\//i.test(s)) return s;
  if (/^http:\/\//i.test(s)) return `https://${s.slice(7)}`;
  if (s.startsWith("//")) return `https:${s}`;
  if (s.startsWith("data:image/")) return s;
  if (s.startsWith("/")) return `${CMS}${s}`;
  return undefined;
}
function cmsMediaAndLinks(list: unknown[], ownerId: string): { media?: NewsItem["media"]; links?: string[] } {
  const media: NonNullable<NewsItem["media"]> = [];
  const links: string[] = [];
  list.forEach((d, idx) => {
    if (!d || typeof d !== "object") return;
    const h = d as Record<string, unknown>;
    const youtubeId = nonEmpty(h.youtube_id) ? h.youtube_id : nonEmpty(h.youtubeId) ? h.youtubeId : undefined;
    if (youtubeId) links.push(`https://www.youtube.com/watch?v=${youtubeId}`);
    const url = resolveCmsUrl(h.url ?? h.file_url ?? h.src ?? h.fileUrl); if (!url) return;
    const ct = nonEmpty(h.contentType) ? h.contentType : nonEmpty(h.content_type) ? h.content_type : "";
    const type = h.type ?? h.kind;
    const kind = (type === "photo" || type === "video" || type === "audio" ? type : undefined) ?? (ct.startsWith("image/") ? "photo" : ct.startsWith("video/") ? "video" : ct.startsWith("audio/") ? "audio" : /\.(jpe?g|png|webp|gif)(\?|$)/i.test(url) ? "photo" : /\.(mp4|webm|mov)(\?|$)/i.test(url) ? "video" : /\.(mp3|m4a|wav|ogg)(\?|$)/i.test(url) ? "audio" : undefined);
    if (kind) media.push({ id: `cms-${ownerId}-m${idx}`, kind, url, ...(nonEmpty(h.caption) ? { caption: h.caption } : {}), ...(nonEmpty(h.credit) ? { credit: h.credit } : {}), ...(typeof h.width === "number" ? { width: h.width } : {}), ...(typeof h.height === "number" ? { height: h.height } : {}), ...(ct ? { contentType: ct } : {}), position: h.position === "before" || h.position === "after" ? h.position : h.slot === "bottom" ? "after" : "before" });
  });
  return { ...(media.length ? { media } : {}), ...(links.length ? { links: [...new Set(links)] } : {}) };
}
function cmsMedia(list: unknown[], ownerId: string): NewsItem["media"] { return cmsMediaAndLinks(list, ownerId).media; }
function cmsBoolean(v: unknown, fallback = true): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return !["false", "0", "off", "no"].includes(v.trim().toLowerCase());
  if (v && typeof v === "object") return cmsBoolean((v as Record<string, unknown>).enabled, fallback);
  return fallback;
}
function cmsDimension(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 20000 ? Math.round(n) : undefined;
}
function cmsToAd(rawInput: Record<string, unknown>, index = 0): CmsAd | null {
  const raw = asRecord(rawInput);
  const slot = (nonEmpty(raw.slot) ? raw.slot : nonEmpty(raw.position) ? raw.position : "").trim().toLowerCase();
  if (!slot) return null;
  const numericId = typeof raw.id === "number" ? raw.id : typeof raw.id === "string" && /^\d+$/.test(raw.id) ? Number(raw.id) : index + 1;
  const linkRaw = raw.link_url ?? raw.linkUrl ?? raw.url ?? raw.link;
  const linkUrl = nonEmpty(linkRaw) ? (resolveCmsUrl(linkRaw) ?? (/^[\w.-]+\//.test(linkRaw.trim()) ? `https://${linkRaw.trim()}` : "")) : "";
  const imageObject = raw.image && typeof raw.image === "object" ? asRecord(raw.image) : null;
  return {
    id: numericId,
    slot,
    slotName: nonEmpty(raw.slot_name) ? raw.slot_name : nonEmpty(raw.slotName) ? raw.slotName : nonEmpty(raw.name) ? raw.name : slot,
    advertiser: nonEmpty(raw.advertiser) ? raw.advertiser : nonEmpty(raw.advertiser_name) ? raw.advertiser_name : "",
    linkUrl,
    image: resolveCmsUrl(raw.image_url ?? raw.imageUrl ?? imageObject?.url ?? (typeof raw.image === "string" ? raw.image : undefined)),
    position: (nonEmpty(raw.position) ? raw.position : slot).trim().toLowerCase(),
    enabled: cmsBoolean(raw.enabled, true),
    width: cmsDimension(raw.width ?? raw.w),
    height: cmsDimension(raw.height ?? raw.h),
  };
}
function cmsAdsFromPayload(payload: unknown): CmsAd[] {
  const list = Array.isArray(payload) ? payload : Array.isArray(asRecord(payload).ads) ? asRecord(payload).ads as unknown[] : Array.isArray(asRecord(payload).adverts) ? asRecord(payload).adverts as unknown[] : [];
  return list.map((raw, i) => cmsToAd(asRecord(raw), i)).filter((ad): ad is CmsAd => ad !== null).sort((a, b) => a.id - b.id);
}
function cmsToItem(rawInput: Record<string, unknown>): NewsItem | null {
  const raw = asRecord(rawInput);
  const numericId = typeof raw.id === "number" ? raw.id : typeof raw.id === "string" && /^\d+$/.test(raw.id) ? Number(raw.id) : null;
  const headline = nonEmpty(raw.headline) ? raw.headline : nonEmpty(raw.title) ? raw.title : "";
  const sectionRaw = (nonEmpty(raw.section) ? raw.section : "").trim().toLowerCase();
  if (numericId === null || !headline || !sectionRaw) return null;
  if (nonEmpty(raw.status) && raw.status !== "published") return null;
  const section = SECTION_MAP[sectionRaw] ? sectionRaw : "south-africa";
  const id = cmsStoryId(numericId);
  const slug = nonEmpty(raw.slug) && !/^cms-\d+$/.test(raw.slug) ? raw.slug : id;
  const imgObj = raw.image && typeof raw.image === "object" ? asRecord(raw.image) : null;
  const image = resolveCmsUrl(raw.image_url ?? raw.imageUrl ?? imgObj?.url ?? (typeof raw.image === "string" ? raw.image : undefined));
  const { media, links } = cmsMediaAndLinks(Array.isArray(raw.media) ? raw.media : [], String(numericId));
  const extraLinks = [...(links ?? []), ...(Array.isArray(raw.links) ? raw.links.filter(nonEmpty).filter((l) => /^https:\/\//.test(l)) : [])];
  const author = nonEmpty(raw.author_name) ? raw.author_name : nonEmpty(raw.authorName) ? raw.authorName : nonEmpty(raw.author) ? raw.author : undefined;
  const placement = nonEmpty(raw.placement) ? raw.placement : undefined;
  const link = resolveCmsUrl(raw.url) && /^https:\/\/180news\.co\.za\//.test(String(raw.url)) ? String(raw.url) : `https://180news.co.za/story/${id}`;
  return {
    id, title: headline, link,
    summary: nonEmpty(raw.summary) ? raw.summary : "",
    ...(image ? { image } : {}),
    ...(nonEmpty(raw.image_caption ?? raw.imageCaption) ? { imageCaption: String(raw.image_caption ?? raw.imageCaption) } : {}),
    ...(nonEmpty(raw.image_credit ?? raw.imageCredit) ? { imageCredit: String(raw.image_credit ?? raw.imageCredit) } : {}),
    ...(author ? { author } : {}),
    published: parseCmsDate(raw.publish_at ?? raw.publishedAt ?? raw.published_at ?? raw.created_at ?? raw.createdAt),
    feedId: "cms", sourceId: SITE_NAME, section, slug,
    headline: placement === "headline",
    ...(placement ? { placement } : {}),
    ...(nonEmpty(raw.body) ? { body: raw.body } : {}),
    tags: Array.isArray(raw.tags) ? raw.tags.filter(nonEmpty) : undefined,
    ...(media ? { media } : {}),
    ...(extraLinks.length ? { links: [...new Set(extraLinks)] } : {}),
  };
}
export type CmsSyncResult = { articles: NewsItem[]; adsEnabled: boolean; cmsAds: CmsAd[]; cmsCommentsByArticleId: Record<number, CmsApprovedComment[]>; cmsCommentSettings: CmsCommentSettings; origin: "live" | "bundle" | "stale"; adsOrigin: "live" | "bundle" | "stale"; at: number };
let cmsCache: (CmsSyncResult & { cachedAt: number }) | null = null; let cmsPromise: Promise<CmsSyncResult> | null = null;
async function fetchCmsJson(url: string): Promise<unknown> {
  const requested = new URL(url);
  const isCmsUrl = requested.origin === CMS && requested.pathname === "/api/public";
  const isEdgeUrl = requested.origin === "https://javkaoplhtexqslyphqe.supabase.co" && requested.pathname === "/functions/v1/newsroom-public";
  if (!isCmsUrl && !isEdgeUrl) throw new Error("Invalid newsroom URL");
  const endpoint = isCmsUrl ? new URL(NEWSROOM_PUBLIC_API) : requested;
  if (isCmsUrl) endpoint.search = requested.search;
  const r = await fetch(endpoint, { headers: { Accept: "application/json" }, cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
/** Resolve older CMS stories individually and never trust a saved local copy. */
export async function fetchPublishedCmsStory(id: number): Promise<NewsItem | null> {
  if (!Number.isSafeInteger(id) || id < 1) return null;
  try {
    const raw = await fetchCmsJson(`${NEWSROOM_PUBLIC_API}?resource=article&id=${id}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const item = cmsToItem(raw as Record<string, unknown>);
    return item && cmsNumericId(item.id) === id ? item : null;
  } catch {
    // If publication cannot be verified, fail closed rather than use stale data.
    return null;
  }
}


/** Fire-and-forget view tracker for CMS stories read on the news app.
 * Calls the same newsroom-public edge function the CMS uses
 * (resource=view&id=<numericId>) so reads from both apps sync to the
 * CMS dashboard and analytics. */
export function trackCmsView(numericId: number | null): void {
  if (numericId == null || !Number.isSafeInteger(numericId) || numericId < 1) return;
  try {
    const url = NEWSROOM_PUBLIC_API + "?resource=view&id=" + numericId;
    fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' }).catch(() => {});
  } catch { /* tracking must never break story rendering */ }
}

function dedupeCms(list: NewsItem[]): NewsItem[] {
  const byKey = new Map<string, NewsItem>();
  for (const a of list) { const prev = byKey.get(a.id); if (!prev || (a.body && !prev.body) || (a.published ?? 0) > (prev.published ?? 0)) byKey.set(a.id, prev && a.body ? { ...prev, ...a } : a); }
  return [...byKey.values()].sort(byPublished);
}
async function fetchCmsLive(): Promise<NewsItem[]> {
  const payload = await fetchCmsJson(`${NEWSROOM_PUBLIC_API}?resource=articles`);
  let raws: Record<string, unknown>[] = [];
  if (Array.isArray(payload)) raws = payload as Record<string, unknown>[];
  else {
    const o = asRecord(payload);
    if (Array.isArray(o.articles)) raws = o.articles as Record<string, unknown>[];
    else if (Array.isArray(o.latest) || o.lead) {
      const fromSections = Array.isArray(o.sections) ? (o.sections as Record<string, unknown>[]).flatMap((s) => Array.isArray(s.stories) ? s.stories as Record<string, unknown>[] : []) : [];
      raws = [...(o.lead ? [asRecord(o.lead)] : []), ...((o.headlines as Record<string, unknown>[] | undefined) ?? []), ...((o.latest as Record<string, unknown>[] | undefined) ?? []), ...fromSections];
    } else throw new Error("Unexpected CMS response");
  }
  let list = dedupeCms(raws.map(cmsToItem).filter((x): x is NewsItem => x !== null));
  const needBody = list.filter((c) => !c.body && cmsNumericId(c.id) !== null).slice(0, 12);
  if (needBody.length) {
    const settled = await Promise.allSettled(needBody.map(async (c) => ({ id: c.id, data: await fetchCmsJson(`${NEWSROOM_PUBLIC_API}?resource=article&id=${cmsNumericId(c.id)}`) })));
    list = list.map((c) => {
      const hit = settled.find((s) => s.status === "fulfilled" && s.value.id === c.id);
      if (!hit || hit.status !== "fulfilled") return c;
      const full = cmsToItem(asRecord(hit.value.data));
      return full ? { ...c, ...full } : c;
    });
  }
  return list;
}
async function fetchCmsAdsLive(): Promise<{ adsEnabled: boolean; cmsAds: CmsAd[] }> {
  const [configResult, adsResult] = await Promise.allSettled([
    fetchCmsJson(`${NEWSROOM_PUBLIC_API}?resource=config`),
    fetchCmsJson(`${NEWSROOM_PUBLIC_API}?resource=ads`),
  ]);
  const settingsResult = configResult.status === "rejected" ? await Promise.allSettled([fetchCmsJson(`${NEWSROOM_PUBLIC_API}?resource=settings`)]) : null;
  const configPayload = configResult.status === "fulfilled" ? configResult.value : settingsResult?.[0].status === "fulfilled" ? settingsResult[0].value : null;
  if (adsResult.status === "rejected" && configPayload === null) throw new Error("CMS adverts unavailable");
  const adsPayload = adsResult.status === "fulfilled" ? adsResult.value : configPayload;
  const adsRecord = asRecord(adsPayload);
  const configRecord = asRecord(configPayload);
  const adsEnabled = cmsBoolean(configRecord.ads_enabled ?? configRecord.adsEnabled ?? adsRecord.ads_enabled ?? adsRecord.adsEnabled, true);
  return { adsEnabled, cmsAds: cmsAdsFromPayload(adsPayload) };
}
function parseCmsCommentSettings(payload: unknown): CmsCommentSettings | null {
  const source = asRecord(asRecord(payload).comments ?? (asRecord(payload).comments_enabled !== undefined || asRecord(payload).comments_hold !== undefined ? payload : null));
  if (!Object.keys(source).length) return null;
  return {
    enabled: cmsBoolean(source.enabled ?? source.allow ?? source.open, true),
    hold: cmsBoolean(source.hold ?? source.holdForApproval ?? source.requiresApproval, true),
  };
}
async function fetchCmsCommentSettingsLive(): Promise<CmsCommentSettings> {
  for (const resource of ["config", "settings"]) {
    try {
      const settings = parseCmsCommentSettings(await fetchCmsJson(`${NEWSROOM_PUBLIC_API}?resource=${resource}`));
      if (settings) return settings;
    } catch { /* try the next public settings resource */ }
  }
  throw new Error("CMS comment settings unavailable");
}
function fetchCmsArticles(force = false): Promise<CmsSyncResult> {
  if (!force && cmsCache && Date.now() - cmsCache.cachedAt < 30000) return Promise.resolve(cmsCache);
  if (cmsPromise) return cmsPromise;
  cmsPromise = (async (): Promise<CmsSyncResult> => {
    const articles = await fetchCmsLive();
    const cmsCommentSettings = await fetchCmsCommentSettingsLive().catch((): CmsCommentSettings => ({ enabled: false, hold: true }));
    const ads = await fetchCmsAdsLive().catch(() => ({ adsEnabled: false, cmsAds: [] as CmsAd[] }));
    return { articles, ...ads, cmsCommentsByArticleId: {}, cmsCommentSettings, origin: "live", adsOrigin: "live", at: Date.now() };
  })().then((result) => { cmsCache = { ...result, cachedAt: Date.now() }; cmsPromise = null; return result; }).catch(() => {
    // Never resurrect stories from an old CMS bundle after an outage or unpublish.
    cmsCache = null; cmsPromise = null;
    return { articles: [] as NewsItem[], adsEnabled: false, cmsAds: [] as CmsAd[], cmsCommentsByArticleId: {} as Record<number, CmsApprovedComment[]>, cmsCommentSettings: { enabled: false, hold: true }, origin: "stale" as const, adsOrigin: "stale" as const, at: 0 };
  });
  return cmsPromise;
}

export function NewsProvider({ children }: { children: React.ReactNode }) {
  const { settings } = useControl();
  const hiddenSections = settings.hiddenSections; const hiddenSources = settings.hiddenSources;
  const refreshMs = settings.refreshMinutes * 60000;
  const [initialCache] = useState(loadCache);
  const [feeds, setFeeds] = useState<Record<string, FeedState>>(() => initialCache?.feeds ?? {});
  const [ready, setReady] = useState(() => !!initialCache && Date.now() - initialCache.savedAt < CACHE_FRESH_MS);
  const [refreshing, setRefreshing] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [cmsArticles, setCmsArticles] = useState<NewsItem[]>([]);
  const [cmsStatus, setCmsStatus] = useState<CmsStatus>({ state: "loading", at: 0, count: 0 });
  const [cmsAds, setCmsAds] = useState<CmsAd[]>([]);
  const [adsEnabled, setAdsEnabled] = useState(false);
  const [cmsAdsStatus, setCmsAdsStatus] = useState<CmsStatus>({ state: "loading", at: 0, count: 0 });
  const [cmsCommentsByArticleId, setCmsCommentsByArticleId] = useState<Record<number, CmsApprovedComment[]>>({});
  const [cmsCommentSettings, setCmsCommentSettings] = useState<CmsCommentSettings>({ enabled: true, hold: true });
  const feedsRef = useRef<Record<string, FeedState>>(initialCache?.feeds ?? {});
  const pendingRef = useRef<Record<string, FeedState> | null>(null);
  const inflightRef = useRef<Promise<void> | null>(null);
  const interactedRef = useRef(false);
  const lastFetchRef = useRef(0);
  const staleRetriedRef = useRef(false);
  const runRef = useRef<((mode: "initial" | "auto" | "manual") => Promise<void>) | null>(null);
  const cmsSignatureRef = useRef("");
  const cmsLastLoadRef = useRef(0);
  const loadCms = useCallback((force = false) => {
    cmsLastLoadRef.current = Date.now();
    fetchCmsArticles(force).then((result) => {
      // Only a live CMS public-API response may put adverts on the public app.
      // Bundle/stale ad records remain available for read-only status, but are never displayed.
      const displayAdsEnabled = result.adsOrigin === "live" && result.adsEnabled;
      // Compare complete records: same-length edits, placement, media and tags must refresh too.
      const signature = JSON.stringify({ articles: result.articles, adsEnabled: displayAdsEnabled, adsOrigin: result.adsOrigin, cmsAds: result.cmsAds, cmsCommentsByArticleId: result.cmsCommentsByArticleId, cmsCommentSettings: result.cmsCommentSettings });
      if (signature !== cmsSignatureRef.current) { cmsSignatureRef.current = signature; setCmsArticles(result.articles); setCmsAds(result.cmsAds); setCmsCommentsByArticleId(result.cmsCommentsByArticleId); setCmsCommentSettings(result.cmsCommentSettings); }
      setAdsEnabled(displayAdsEnabled);
      setCmsStatus(result.articles.length || result.origin === "live" ? { state: result.origin, at: result.at || Date.now(), count: result.articles.length } : { state: "unavailable", at: result.at, count: 0 });
      setCmsAdsStatus(result.adsOrigin === "stale" && result.at === 0 ? { state: "unavailable", at: 0, count: 0 } : { state: result.adsOrigin, at: result.at || Date.now(), count: displayAdsEnabled ? result.cmsAds.filter((ad) => ad.enabled && ad.image).length : 0 });
    });
  }, []);
  useEffect(() => {
    loadCms();
    // Automatic CMS sync: re-check cms.180news.co.za every minute (and on wake),
    // alongside the RSS auto-refresh, so new 180news stories appear on their own.
    const t = window.setInterval(() => { if (!document.hidden) loadCms(); }, 60000);
    const onWake = () => { if (!document.hidden && Date.now() - cmsLastLoadRef.current > 60000) loadCms(); };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("online", onWake);
    window.addEventListener("focus", onWake);
    return () => { window.clearInterval(t); document.removeEventListener("visibilitychange", onWake); window.removeEventListener("online", onWake); window.removeEventListener("focus", onWake); };
  }, [loadCms]);
  const applyFeeds = useCallback((patch: Record<string, FeedState>) => {
    if (!Object.keys(patch).length) return;
    feedsRef.current = { ...feedsRef.current, ...patch };
    setFeeds(feedsRef.current);
  }, []);
  const fillFromSnapshot = useCallback(async () => {
    const missing = FEEDS.filter((f) => !feedsRef.current[f.id]?.items.length);
    if (!missing.length) return;
    const snap = await loadSnapshot(); if (!snap) return;
    const patch: Record<string, FeedState> = {};
    for (const f of missing) {
      if (feedsRef.current[f.id]?.items.length) continue;
      const items = (Array.isArray(snap.feeds[f.id]) ? snap.feeds[f.id] as unknown[] : []).filter(isNewsItem);
      if (items.length) patch[f.id] = { items, origin: "snapshot", fetchedAt: snap.generatedAt, error: feedsRef.current[f.id]?.error };
    }
    applyFeeds(patch);
  }, [applyFeeds]);
  const runFetch = useCallback(async (mode: "initial" | "auto" | "manual") => {
    if (mode !== "auto") interactedRef.current = true;
    if (inflightRef.current) return inflightRef.current;
    const job = (async () => {
      setRefreshing(true); lastFetchRef.current = Date.now();
      const staged: Record<string, FeedState> = {}; const doneSections = new Set<string>(); let latest = 0;
      await Promise.all(SECTIONS.map(async (sec) => {
        const list = feedsForSection(sec.id);
        const outcomes = await fetchSectionFeeds(list);
        const patch: Record<string, FeedState> = {};
        for (const f of list) {
          const o = outcomes[f.id]; const prev = feedsRef.current[f.id];
          if (o?.ok) { patch[f.id] = { items: o.items, origin: o.origin, fetchedAt: o.fetchedAt }; latest = Math.max(latest, o.fetchedAt); }
          else { const err = o && !o.ok ? o.error : "Request failed"; patch[f.id] = prev ? { ...prev, error: err } : { items: [], origin: "none", fetchedAt: 0, error: err }; }
        }
        if (interactedRef.current) applyFeeds(patch); else Object.assign(staged, patch);
        doneSections.add(sec.id);
        if (mode === "initial" && TOP_SECTIONS.every((s) => doneSections.has(s))) setReady(true);
      }));
      if (Object.keys(staged).length) {
        if (interactedRef.current) applyFeeds(staged);
        else {
          const known = new Set<string>();
          for (const v of Object.values(feedsRef.current)) for (const it of v.items) known.add(it.id);
          const fresh = new Set<string>();
          for (const v of Object.values(staged)) for (const it of v.items) if (!known.has(it.id)) fresh.add(it.id);
          if (fresh.size > 0) { pendingRef.current = staged; setPendingCount(fresh.size); } else applyFeeds(staged);
        }
      }
      await fillFromSnapshot();
      saveCache(pendingRef.current ? { ...feedsRef.current, ...pendingRef.current } : feedsRef.current);
      const stale = latest > 0 && Date.now() - latest > 360000;
      if (stale && !staleRetriedRef.current) { staleRetriedRef.current = true; window.setTimeout(() => runRef.current?.("auto"), 8000); }
      else if (!stale) staleRetriedRef.current = false;
    })();
    inflightRef.current = job;
    try { await job; } finally { inflightRef.current = null; interactedRef.current = false; setReady(true); setRefreshing(false); setNow(Date.now()); }
  }, [applyFeeds, fillFromSnapshot]);
  useEffect(() => { runRef.current = runFetch; }, [runFetch]);
  useEffect(() => {
    runFetch("initial");
    const t = window.setTimeout(() => { fillFromSnapshot().then(() => setReady(true)); }, 3500);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const auto = window.setInterval(() => { if (refreshMs > 0 && !document.hidden) runFetch("auto"); }, refreshMs || 60000);
    const tick = window.setInterval(() => {
      setNow(Date.now());
      if (pendingRef.current && !document.hidden && window.scrollY < 120) { applyFeeds(pendingRef.current); pendingRef.current = null; setPendingCount(0); }
    }, 30000);
    const onWake = () => { if (refreshMs > 0 && !document.hidden && Date.now() - lastFetchRef.current > refreshMs) runFetch("auto"); };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("online", onWake);
    return () => { window.clearInterval(auto); window.clearInterval(tick); document.removeEventListener("visibilitychange", onWake); window.removeEventListener("online", onWake); };
  }, [runFetch, refreshMs, applyFeeds]);
  const applyPending = useCallback(() => {
    if (pendingRef.current) applyFeeds(pendingRef.current);
    pendingRef.current = null; setPendingCount(0);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
  }, [applyFeeds]);
  const refresh = useCallback(() => {
    if (pendingRef.current) { applyFeeds(pendingRef.current); pendingRef.current = null; setPendingCount(0); }
    loadCms(true);
    runFetch("manual");
  }, [applyFeeds, runFetch, loadCms]);
  const derived = useMemo(() => {
    const bySection: Record<string, NewsItem[]> = {};
    const byId = new Map<string, NewsItem>(); const seenTitles = new Set<string>(); const all: NewsItem[] = [];
    let featured: NewsItem | undefined; const headlines: NewsItem[] = [];
    for (const sec of SECTIONS) {
      const items: NewsItem[] = []; const ids = new Set<string>(); const titles = new Set<string>();
      if (hiddenSections.includes(sec.id)) { bySection[sec.id] = items; continue; }
      for (const cms of cmsArticles) {
        if (cms.section !== sec.id) continue;
        const key = titleKey(cms);
        if (ids.has(cms.id) || titles.has(key)) continue;
        items.push(cms); ids.add(cms.id); titles.add(key); byId.set(cms.id, cms); all.push(cms);
        const numeric = cmsNumericId(cms.id);
        if (numeric !== null) { if (!byId.has(`cms-${numeric}`)) byId.set(`cms-${numeric}`, cms); if (cms.slug && !byId.has(cms.slug)) byId.set(cms.slug, cms); }
        if (cms.placement === "main" && !featured) featured = cms;
        if (cms.headline) headlines.push(cms);
      }
      for (const feed of feedsForSection(sec.id)) {
        if (hiddenSources.includes(feed.sourceId)) continue;
        for (const item of feeds[feed.id]?.items ?? []) {
          const key = titleKey(item);
          if (ids.has(item.id) || titles.has(key)) continue;
          items.push(item); titles.add(key);
          if (!byId.has(item.id) && !seenTitles.has(key)) { byId.set(item.id, item); seenTitles.add(key); all.push(item); }
        }
      }
      bySection[sec.id] = items.sort((a, b) => (a.feedId === 'cms' ? 0 : 1) - (b.feedId === 'cms' ? 0 : 1) || byPublished(a, b));
    }
    all.sort((a, b) => (a.feedId === 'cms' ? 0 : 1) - (b.feedId === 'cms' ? 0 : 1) || byPublished(a, b)); headlines.sort(byPublished);
    return { bySection, byId, all, featured, headlines };
  }, [feeds, cmsArticles, hiddenSections, hiddenSources]);
  const feedsWithCms = useMemo<Record<string, FeedState>>(() => ({
    ...feeds,
    [CMS_FEED_ID]: { items: cmsArticles, origin: "cms", fetchedAt: cmsStatus.at, ...(cmsStatus.state === "unavailable" ? { error: "CMS unreachable" } : {}) },
  }), [feeds, cmsArticles, cmsStatus]);
  const status = useMemo<NewsStatus>(() => {
    let liveCount = 0, liveAtMax = 0, anyAt = 0;
    for (const f of FEEDS) {
      const s = feeds[f.id];
      if (s?.items.length) { if (s.origin === "live" || s.origin === "relay") { liveCount += 1; liveAtMax = Math.max(liveAtMax, s.fetchedAt); } anyAt = Math.max(anyAt, s.fetchedAt); }
    }
    if (cmsStatus.count > 0 && (cmsStatus.state === "live" || cmsStatus.state === "bundle")) { liveCount += 1; liveAtMax = Math.max(liveAtMax, cmsStatus.at); }
    if (cmsStatus.at > 0) anyAt = Math.max(anyAt, cmsStatus.at);
    const total = FEEDS.length + 1;
    if (liveCount > 0 && now - liveAtMax < STALE_MS) return { kind: "live", at: liveAtMax, live: liveCount, total };
    if (!ready || refreshing) return { kind: "loading", at: null, live: liveCount, total };
    if (anyAt > 0) return { kind: "saved", at: anyAt, live: 0, total };
    return { kind: "offline", at: null, live: 0, total };
  }, [feeds, ready, refreshing, now, cmsStatus]);
  const value = useMemo<NewsCtx>(() => ({ ready, refreshing, now, feeds: feedsWithCms, ...derived, status, cmsStatus, adsEnabled, cmsAds, cmsAdsStatus, cmsCommentsByArticleId, cmsCommentSettings, pendingCount, applyPending, refresh }), [ready, refreshing, now, feedsWithCms, derived, status, cmsStatus, adsEnabled, cmsAds, cmsAdsStatus, cmsCommentsByArticleId, cmsCommentSettings, pendingCount, applyPending, refresh]);
  return <NewsContext.Provider value={value}>{children}</NewsContext.Provider>;
}
export function useNews(): NewsCtx { const c = useContext(NewsContext); if (!c) throw new Error("useNews must be used inside <NewsProvider>"); return c; }

/* ================= Saved ================= */
const K_SAVED = "180news:saved:v1";
const MAX_SAVED = 200;
function loadSaved(): NewsItem[] { try { const raw = localStorage.getItem(K_SAVED); const arr = raw ? JSON.parse(raw) : []; return Array.isArray(arr) ? arr.filter(isNewsItem) : []; } catch { return []; } }
type SavedCtx = { saved: NewsItem[]; isSaved: (id: string) => boolean; toggle: (item: NewsItem) => void; remove: (id: string) => void };
const SavedContext = createContext<SavedCtx | null>(null);
export function SavedProvider({ children }: { children: React.ReactNode }) {
  const [saved, setSaved] = useState<NewsItem[]>(loadSaved);
  useEffect(() => { try { localStorage.setItem(K_SAVED, JSON.stringify(saved)); } catch { /* ignore */ } }, [saved]);
  useEffect(() => { const on = (e: StorageEvent) => { if (e.key === K_SAVED) setSaved(loadSaved()); }; window.addEventListener("storage", on); return () => window.removeEventListener("storage", on); }, []);
  const ids = useMemo(() => new Set(saved.map((s) => s.id)), [saved]);
  const isSaved = useCallback((id: string) => ids.has(id), [ids]);
  const toggle = useCallback((item: NewsItem) => {
    const stored: NewsItem = item.image?.startsWith("data:") ? { ...item, image: undefined } : item;
    setSaved((prev) => prev.some((m) => m.id === item.id) ? prev.filter((m) => m.id !== item.id) : [stored, ...prev].slice(0, MAX_SAVED));
  }, []);
  const remove = useCallback((id: string) => setSaved((prev) => prev.filter((m) => m.id !== id)), []);
  const value = useMemo<SavedCtx>(() => ({ saved, isSaved, toggle, remove }), [saved, isSaved, toggle, remove]);
  return <SavedContext.Provider value={value}>{children}</SavedContext.Provider>;
}
export function useSaved(): SavedCtx { const c = useContext(SavedContext); if (!c) throw new Error("useSaved must be used inside <SavedProvider>"); return c; }

export function usePageTitle(title?: string) {
  useEffect(() => { document.title = title ? `${title} | 180news` : "180news — Live South African news headlines"; }, [title]);
}

