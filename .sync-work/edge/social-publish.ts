// Supabase Edge Function: social-publish
//
// Connects the newsroom's social accounts and publishes queued posts to
// Facebook Pages, Instagram and X — plus, since v4, to every platform linked
// in a ShortSync workspace (one workspace API key fans a post out to all of
// them). Called every minute by pg_cron through pg_net with a shared bearer
// secret, right after a post is created for an immediate send, and with
// {"verify_account": id} from the CMS connect flow (verify_jwt is off; we
// check the header ourselves). Access tokens live only in the locked
// newsroom_social_accounts table and are never returned to any client —
// the RPCs that serve the CMS mask them out.
//
// v2: auto-published articles (newsroom_social_autopost) carry youtube and
// video_url fields — YouTube links ride in the caption, native video files go
// up through Facebook's /videos endpoint, and X keeps the story link intact
// under the 280-character limit.
//
// v4: ShortSync transport (platform "shortsync"). Verify checks GET /me and
// GET /connections; publishing uploads the story image or video by URL
// (POST /uploads {source_url}) and fans out with POST /posts under an
// Idempotency-Key built from the queue row, so a retry can never double-post.
import { createClient } from "npm:@supabase/supabase-js@2";

const GRAPH = "https://graph.facebook.com/v21.0";
const X_API = "https://api.x.com/2";
const SHORTSYNC_API = "https://api.shortsync.app/v1";

interface SocialAccount {
  id: number;
  data: Record<string, unknown>;
  revision: number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

async function api(url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: { error: String(err) } };
  }
}

/** ShortSync calls can outlive the default timeout when it downloads a video,
 * so give them a wider window. */
async function ssApi(url: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: { error: String(err) } };
  }
}

function errorMessage(body: Record<string, unknown>, status: number): string {
  const nested = body.error;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const msg = (nested as Record<string, unknown>).message;
    if (typeof msg === "string" && msg) return msg.slice(0, 200);
  }
  if (typeof body.message === "string" && body.message) return body.message.slice(0, 200);
  if (typeof body.detail === "string" && body.detail) return body.detail.slice(0, 200);
  return status ? `HTTP ${status}` : "Network error";
}

/** The ShortSync workspace key rides in the same field as the platform
 * tokens; connections are the accounts linked in the ShortSync dashboard. */
function ssConnections(d: Record<string, unknown>): Array<Record<string, unknown>> {
  const list = d.connections;
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>).filter((c) => c && typeof c === "object") : [];
}

/** Confirm a pasted token really controls the account it claims to. */
async function verifyAccount(account: SocialAccount): Promise<Record<string, unknown>> {
  const d = account.data;
  const token = str(d.token);
  const platform = str(d.platform);
  if (platform === "shortsync") {
    const me = await ssApi(`${SHORTSYNC_API}/me`, { headers: { Authorization: `Bearer ${token}` } });
    if (me.status !== 200 || !str((me.body as Record<string, unknown>).kind)) {
      const msg = errorMessage(me.body, me.status);
      return { status: "error", last_error: msg === "HTTP 401" ? "This ShortSync key was rejected — paste a live ss_live_ workspace key." : msg };
    }
    const conns = await ssApi(`${SHORTSYNC_API}/connections?limit=100`, { headers: { Authorization: `Bearer ${token}` } });
    if (conns.status !== 200 || !Array.isArray((conns.body as Record<string, unknown>).data)) {
      return { status: "error", last_error: errorMessage(conns.body, conns.status) };
    }
    const list = ((conns.body as Record<string, unknown>).data as Array<Record<string, unknown>>).map((c) => ({
      id: str(c.id),
      platform: str(c.platform),
      display_name: str(c.display_name),
      status: str(c.status),
    }));
    return {
      status: "connected",
      name: "ShortSync",
      last_error: null,
      verified_at: new Date().toISOString(),
      plan: str((me.body as Record<string, unknown>).plan),
      connections: list,
    };
  }
  if (platform === "facebook") {
    const r = await api(`${GRAPH}/me?fields=id,name&access_token=${encodeURIComponent(token)}`);
    const got = str(r.body.id);
    const pageId = str(d.page_id);
    if (r.status !== 200 || !got) return { status: "error", last_error: errorMessage(r.body, r.status) };
    if (pageId && got !== pageId) return { status: "error", last_error: "This token does not belong to that Page ID." };
    return { status: "connected", name: str(r.body.name), last_error: null, verified_at: new Date().toISOString(), page_id: got };
  }
  if (platform === "instagram") {
    const ig = str(d.ig_user_id);
    const r = await api(`${GRAPH}/${encodeURIComponent(ig)}?fields=id,username&access_token=${encodeURIComponent(token)}`);
    if (r.status !== 200 || !str(r.body.id)) return { status: "error", last_error: errorMessage(r.body, r.status) };
    const username = str(r.body.username);
    return {
      status: "connected",
      name: username || "Instagram",
      handle: username ? `@${username}` : "",
      last_error: null,
      verified_at: new Date().toISOString(),
    };
  }
  if (platform === "x") {
    const r = await api(`${X_API}/users/me`, { headers: { Authorization: `Bearer ${token}` } });
    const data = r.body.data;
    if (r.status !== 200 || !data || typeof data !== "object") return { status: "error", last_error: errorMessage(r.body, r.status) };
    const u = data as Record<string, unknown>;
    const username = str(u.username);
    return {
      status: "connected",
      name: str(u.name) || username,
      handle: username ? `@${username}` : "",
      user_id: str(u.id),
      last_error: null,
      verified_at: new Date().toISOString(),
    };
  }
  return { status: "error", last_error: "Unknown platform." };
}

/** One post to one account. Returns { ok } or { ok: false, detail }. */
async function publishOne(account: SocialAccount, post: Record<string, unknown>, rowId: number): Promise<{ ok: boolean; detail: string }> {
  const d = account.data;
  const token = str(d.token);
  const platform = str(d.platform);
  const content = str(post.content);
  const link = str(post.link);
  const image = str(post.image_url);
  const youtube = str(post.youtube);
  const videoUrl = str(post.video_url);

  if (platform === "shortsync") {
    const active = ssConnections(d).filter((c) => str(c.status) === "active" && str(c.id));
    if (!active.length) return { ok: false, detail: "No active ShortSync connections — connect platforms in ShortSync first." };
    const base = content + (youtube ? `\n${youtube}` : "");
    const caption = (link ? `${base}\n${link}` : base).slice(0, 4000);
    // Media first: ShortSync downloads the file itself from the story URL.
    let uploadId = "";
    const media = videoUrl || image;
    if (media) {
      const up = await ssApi(`${SHORTSYNC_API}/uploads`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ source_url: media, filename: videoUrl ? "180news-story.mp4" : "180news-story.jpg" }),
      });
      uploadId = str((up.body as Record<string, unknown>).upload_id);
      if (up.status !== 201 || !uploadId) return { ok: false, detail: `Media upload failed: ${errorMessage(up.body, up.status)}` };
    }
    const payload: Record<string, unknown> = {
      publish_mode: "immediate",
      caption,
      // YouTube ignores the caption field — give it a real title + the
      // caption as description; other platforms take the caption alone.
      targets: active.map((c) => {
        const target: Record<string, unknown> = { connection_id: str(c.id) };
        if (str(c.platform) === "youtube") {
          target.title = (content || "180news").slice(0, 100);
          target.description = caption;
        }
        return target;
      }),
    };
    if (uploadId) payload.upload_id = uploadId;
    const res = await ssApi(`${SHORTSYNC_API}/posts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        // Same queue row retried within 24h replays the first answer — no
        // double posts on a timeout between us and ShortSync.
        "Idempotency-Key": `social-queue-${rowId}-account-${account.id}`,
      },
      body: JSON.stringify(payload),
    });
    if (res.status !== 201) return { ok: false, detail: errorMessage(res.body, res.status) };
    const created = Array.isArray((res.body as Record<string, unknown>).data)
      ? ((res.body as Record<string, unknown>).data as Array<Record<string, unknown>>)
      : [];
    if (!created.length) return { ok: false, detail: "ShortSync accepted the call but returned no targets." };
    const good = created.filter((p) => ["published", "processing", "ready", "scheduled"].includes(str(p.status)));
    const bad = created.filter((p) => str(p.status) === "failed");
    const firstBad = bad[0]?.error;
    const badText = firstBad && typeof firstBad === "object"
      ? `${str((firstBad as Record<string, unknown>).code) || "failed"}: ${str((firstBad as Record<string, unknown>).message) || "platform error"}`
      : bad.length
        ? "target failed"
        : "";
    if (good.length === created.length) return { ok: true, detail: `${good.length}/${created.length} platforms accepted` };
    if (good.length > 0) return { ok: true, detail: `${good.length}/${created.length} accepted; ${bad.length} failed (${badText.slice(0, 150)})` };
    return { ok: false, detail: badText.slice(0, 200) || "All ShortSync targets failed." };
  }

  if (platform === "facebook") {
    const pageId = str(d.page_id);
    // Native video file → the Page video endpoint (source_url upload).
    if (videoUrl) {
      const r = await api(`${GRAPH}/${encodeURIComponent(pageId)}/videos`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_url: videoUrl,
          title: content.slice(0, 200),
          description: (content + (youtube ? `\n${youtube}` : "") + (link ? `\n${link}` : "")).slice(0, 1000),
          access_token: token,
        }),
      });
      if (r.status === 200 && str(r.body.id)) return { ok: true, detail: str(r.body.id) };
      // Fall through to photo/text if the video endpoint refuses the file.
      if (image) {
        const fallback = await api(`${GRAPH}/${encodeURIComponent(pageId)}/photos`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: image, caption: `${content}${youtube ? `\n${youtube}` : ""}${link ? `\n${link}` : ""}`, access_token: token }),
        });
        if (fallback.status === 200 && str(fallback.body.id)) return { ok: true, detail: str(fallback.body.id) };
      }
      return { ok: false, detail: errorMessage(r.body, r.status) };
    }
    const caption = content + (youtube ? `\n${youtube}` : "") + (link ? `\n${link}` : "");
    const target = image
      ? `${GRAPH}/${encodeURIComponent(pageId)}/photos`
      : `${GRAPH}/${encodeURIComponent(pageId)}/feed`;
    const body: Record<string, unknown> = image
      ? { url: image, caption, access_token: token }
      : { message: content + (youtube ? `\n${youtube}` : ""), access_token: token, ...(link ? { link } : {}) };
    const r = await api(target, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return r.status === 200 && str(r.body.id) ? { ok: true, detail: str(r.body.id) } : { ok: false, detail: errorMessage(r.body, r.status) };
  }

  if (platform === "instagram") {
    if (!image) return { ok: false, detail: "Instagram needs an image URL on the post." };
    const ig = str(d.ig_user_id);
    const caption = (content + (youtube ? `\n${youtube}` : "") + (link ? `\n${link}` : "")).slice(0, 2200);
    const created = await api(`${GRAPH}/${encodeURIComponent(ig)}/media`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_url: image, caption, access_token: token }),
    });
    const creationId = str(created.body.id);
    if (created.status !== 200 || !creationId) return { ok: false, detail: errorMessage(created.body, created.status) };
    const published = await api(`${GRAPH}/${encodeURIComponent(ig)}/media_publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ creation_id: creationId, access_token: token }),
    });
    return published.status === 200 && str(published.body.id)
      ? { ok: true, detail: str(published.body.id) }
      : { ok: false, detail: errorMessage(published.body, published.status) };
  }

  if (platform === "x") {
    // Keep the story link intact: trim the headline/YouTube tail first.
    let base = content + (youtube ? `\n${youtube}` : "");
    if (link) {
      if (base.length + link.length + 1 > 280) base = base.slice(0, Math.max(0, 280 - link.length - 1));
      base = `${base}\n${link}`;
    }
    const text = base.slice(0, 280);
    const r = await api(`${X_API}/tweets`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text }),
    });
    const data = r.body.data;
    if (r.status === 201 || (r.status === 200 && data && typeof data === "object" && str((data as Record<string, unknown>).id))) {
      return { ok: true, detail: str((data as Record<string, unknown>).id) };
    }
    return { ok: false, detail: errorMessage(r.body, r.status) };
  }

  return { ok: false, detail: "Unknown platform." };
}

Deno.serve(async (req) => {
  try {
    const secret = Deno.env.get("SOCIAL_PUBLISH_SECRET") || "";
    const auth = req.headers.get("authorization") || "";
    if (!secret || auth !== `Bearer ${secret}`) return json({ ok: false, error: "unauthorized" }, 401);

    let body: Record<string, unknown> = {};
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      /* the cron posts {} */
    }

    const admin = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    // ---------------------------------------------------------- verify a login
    const verifyId = typeof body.verify_account === "number" ? body.verify_account : Number(body.verify_account || 0);
    if (verifyId > 0) {
      const { data: rows, error } = await admin.from("newsroom_social_accounts").select("id, data, revision").eq("id", verifyId).maybeSingle();
      if (error) return json({ ok: false, error: error.message }, 500);
      if (!rows) return json({ ok: false, error: "Account not found" }, 404);
      const account = rows as unknown as SocialAccount;
      const outcome = await verifyAccount(account);
      const nextData = { ...account.data, ...outcome };
      const { error: updErr } = await admin
        .from("newsroom_social_accounts")
        .update({ data: nextData, revision: account.revision + 1 })
        .eq("id", account.id)
        .eq("revision", account.revision);
      if (updErr) return json({ ok: false, error: updErr.message }, 500);
      return json({ ok: true, status: outcome.status, name: outcome.name || "", handle: outcome.handle || "", last_error: outcome.last_error || null });
    }

    // ------------------------------------------------------------ publish queue
    const { data: queued, error: qErr } = await admin
      .from("newsroom_social_posts")
      .select("id, data, revision")
      .filter("data->>status", "eq", "queued")
      .order("id")
      .limit(25);
    if (qErr) return json({ ok: false, error: qErr.message }, 500);

    const now = Date.now();
    const due = (queued ?? []).filter((row) => {
      const sched = str((row.data as Record<string, unknown>).schedule_at);
      return !sched || Date.parse(sched) <= now;
    });

    let processed = 0;
    let sent = 0;
    let failed = 0;
    const claimed: number[] = [];

    for (const row of due) {
      const post = row.data as Record<string, unknown>;
      // Claim with an optimistic lock so an overlapping run cannot double-post.
      const { data: claim } = await admin
        .from("newsroom_social_posts")
        .update({ data: { ...post, status: "sending" }, revision: row.revision + 1 })
        .eq("id", row.id)
        .eq("revision", row.revision)
        .select("id");
      if (!claim || !claim.length) continue;
      claimed.push(Number(row.id));
      processed++;

      const ids = Array.isArray(post.accounts) ? (post.accounts as unknown[]).map(Number).filter((n) => Number.isFinite(n)) : [];
      const { data: accRows } = await admin.from("newsroom_social_accounts").select("id, data, revision").in("id", ids);
      const byId = new Map<number, SocialAccount>();
      for (const a of (accRows ?? []) as unknown as SocialAccount[]) byId.set(Number(a.id), a);

      const results: Array<{ account: number; platform: string; ok: boolean; detail: string }> = [];
      for (const id of ids) {
        const account = byId.get(id);
        if (!account) {
          results.push({ account: id, platform: "?", ok: false, detail: "Account no longer exists." });
          continue;
        }
        const platform = str(account.data.platform);
        const outcome = await publishOne(account, post, Number(row.id));
        results.push({ account: id, platform, ok: outcome.ok, detail: outcome.detail.slice(0, 200) });
        if (!outcome.ok && /token|permission|expired|unauthorized|invalid/i.test(outcome.detail)) {
          const accData = { ...account.data, status: "error", last_error: outcome.detail.slice(0, 200) };
          await admin
            .from("newsroom_social_accounts")
            .update({ data: accData, revision: account.revision + 1 })
            .eq("id", account.id)
            .eq("revision", account.revision);
        }
      }

      const okCount = results.filter((r) => r.ok).length;
      const finalStatus = okCount === results.length && results.length > 0 ? "sent" : okCount > 0 ? "partial" : "failed";
      if (okCount === results.length && results.length > 0) sent++;
      else failed++;
      const finalData = { ...post, status: finalStatus, results, sent_at: new Date().toISOString() };
      await admin
        .from("newsroom_social_posts")
        .update({ data: finalData, revision: row.revision + 2 })
        .eq("id", row.id);
    }

    return json({ ok: true, processed, claimed, sent, failed });
  } catch (err) {
    return json({ ok: false, error: String(err) }, 500);
  }
});
