# Manual sync — push the newsroom wiring to both 180news repos

Everything is packaged as two patch files next to this runbook:

| File | Repo | Contents |
|------|------|----------|
| `180news-app.patch` | `Kabzamh/180news.co.za-app` | 2 commits: the newsroom API probe workflow + the newsroom read path (stories, homepage layout, ads → app) |
| `180news-cms.patch` | `Kabzamh/CMS.180NEWS` | 1 commit: connect the CMS desk to the shared Supabase newsroom |

Both patches are based on each repo's current `main` (app `1efed44`, CMS `eec9a40`)
and have been test-applied to fresh clones of the real repos — they apply cleanly.

## 0. Before you start

- Download/copy the two `.patch` files to your machine (keep the paths handy below).
- You need git and push access to both repos on GitHub.
- If git has never been set up on that machine:
  ```bash
  git config --global user.name  "Your Name"
  git config --global user.email "you@users.noreply.github.com"
  ```

## 1. Push the news app

```bash
git clone https://github.com/Kabzamh/180news.co.za-app.git
cd 180news.co.za-app
git am /path/to/180news-app.patch
git push origin main
```

If `git am` stops on a conflict (someone pushed to `main` meanwhile):

```bash
git am --abort
git apply -3 /path/to/180news-app.patch
git add -A
git commit -m "Wire the newsroom read path: CMS stories, layout and ads drive the app"
git push origin main
```

## 2. Push the CMS

```bash
git clone https://github.com/Kabzamh/CMS.180NEWS.git
cd CMS.180NEWS
git am /path/to/180news-cms.patch
git push origin main
```

(If you already keep local clones of either repo: `git pull` first, then `git am` the patch.)

## 3. Deploy

- **Vercel Git integration connected?** The push triggers a production deploy on its own.
- **Otherwise:** [vercel.com](https://vercel.com) → the 180news project → **Deployments** →
  **Redeploy** (production). Do this for both projects (app and CMS).

## 4. Run the probe workflow (verifies the wiring from the real internet)

After the app repo is pushed:

**GitHub → `Kabzamh/180news.co.za-app` → Actions → `newsroom-probe` → Run workflow → Run workflow**

It checks, from a machine outside this sandbox: the `newsroom-public` edge function
(ping, homepage, homepage-layout, ads), the CORS preflight from
`https://www.180news.co.za`, and the anon PostgREST fallback
(`rpc/newsroom_public_homepage`). All green = the app can read the newsroom.

## 5. Smoke test

1. **https://www.180news.co.za/** — the front page's lead and sections come from the
   CMS: current lead is *"SARS Seizes R514 Million…"*, sections follow the CMS
   homepage layout order, the crawl line and contact details come from CMS settings,
   and sold ad slots show the CMS creatives.
2. **https://cms.180news.co.za/** — sign in with a newsroom account
   (`admin@180news.co.za`) or the local owner account
   (`owner@180news.co.za` / `newsroom180`). Publish/edit a story, reorder the
   homepage, toggle an advert → reload the news app and it follows.
3. Optional: on the news app, open the Control panel → Publishing → it reports
   *"N stories live from the newsroom"*.

## Notes

- **No env vars are required.** The CMS has the Supabase project URL
  (`javkaoplhtexqslyphqe`) and its publishable browser key built in
  (`src/lib/newsroomReal.ts`); `VITE_SUPABASE_*` may still override them.
- **Two kinds of sign-in:** newsroom accounts write to the shared Supabase the app
  reads (roles owner/editor/writer are enforced by the newsroom itself);
  `owner@180news.co.za` is a browser-local account that keeps the desk working
  offline with demo data.
- The news app still reads `published.json` and its feeds as before — the newsroom
  stories merge alongside them, and reader-device articles always keep priority
  for the front-page lead.

## CMS (CMS.180NEWS) — live page preview fix

Bug: the CMS "Show live" preview iframe loads `/site`, whose pages read `/api/public`; that handler hopped to the `newsroom-public` Supabase edge function, and the edge runtime is down — so the preview errored/blank while signed in.

Fix: `cms-preview-public-api.patch` answers `/api/public` straight from the browser session — table reads (sections/authors/settings/ads/articles/comments, published-and-due only) plus the public SECURITY DEFINER RPCs for homepage, view, comment and contact. Same resources, same response shapes, no edge hop. Vercel deploys from `main`, so pushing is enough.

One shot (paste as-is, no comments in the block):

    cd ~/CMS.180NEWS
    curl -fsSL -o /tmp/cms-preview.patch "https://raw.githubusercontent.com/Kabzamh/TowGo/arena/47b36678-towgo/cms-preview-public-api.patch"
    git am --ignore-whitespace /tmp/cms-preview.patch
    git push origin main

If `git am` fails: `git am --abort`, confirm `git status` is clean, then `git am --ignore-whitespace /tmp/cms-preview.patch`.

After it deploys (~1 min on Vercel): hard-refresh the CMS tab, toggle **Show live** — the preview loads beside the editor and refreshes when you save (the `site-changed` sync stays as it was).
