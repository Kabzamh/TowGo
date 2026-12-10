#!/usr/bin/env bash
# ===========================================================================
#  Deploy the TowGo news app to Vercel production
#  Project : cms-180-news  (org: kabelo-zwelibuyile-hlongwanes-projects)
#  Branch  : arena/501d34d6-towgo   (tip: cb0d2b2)
#
#  Uses `npx vercel` (no global install / no sudo needed).
#
#  IMPORTANT: Log in with the Vercel account that can ALREADY see
#  "cms-180-news" in the Vercel dashboard (the same account you use in your
#  browser). That account is an org member; the Arena connector token is
#  bound to a different, non-member account, so it cannot deploy.
#
#  Usage:
#    ./deploy-towgo-vercel.sh
#    REPO_DIR=/path/to/TowGo ./deploy-towgo-vercel.sh
# ===========================================================================
set -euo pipefail

REPO_DIR="${REPO_DIR:-$(pwd)}"
BRANCH="arena/501d34d6-towgo"

# Optional Vercel org scope. Leave empty by default. If you get an
# "org scope" error during deploy, set it:
#   SCOPE=kabelo-zwelibuyile-hlongwanes-projects ./deploy-towgo-vercel.sh
SCOPE="${SCOPE:-}"

# Use npx so we never write to /usr/local (no sudo needed).
VC="npx --yes vercel"

echo "==> Vercel deploy: $BRANCH -> production  (repo: $REPO_DIR)"

# 1. Make sure npx/node are available.
if ! command -v npx >/dev/null 2>&1; then
  echo "==> npx not found. Install Node.js from https://nodejs.org (LTS), then re-run."
  exit 1
fi
echo "==> Vercel CLI: $($VC --version)"

# 2. Log in. This opens a browser — use the account that can see cms-180-news.
echo "==> Logging in to Vercel..."
$VC login

# 3. Enter the repo checkout.
cd "$REPO_DIR"

# 4. Link this directory to the EXISTING project (skip if already linked).
#    If prompted, choose "Link to existing project" and pick cms-180-news.
#    (If a deploy lands on the wrong project, delete .vercel/ and re-run.)
if [ ! -f .vercel/project.json ]; then
  echo "==> Linking to Vercel project (choose 'cms-180-news' when prompted)..."
  $VC link
else
  echo "==> Already linked to a Vercel project."
fi

# 5. Check out the target branch, saving your current branch to restore later.
#    Force-fast-forward to the remote tip so Vercel always deploys the latest code.
CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
echo "==> Current branch: $CURRENT_BRANCH"
git fetch origin "$BRANCH"
echo "==> Checking out $BRANCH"
git checkout "$BRANCH"
git reset --hard "origin/$BRANCH"
echo "==> Local branch fast-forwarded to: $(git rev-parse --short HEAD)"

# 6. Deploy to production.
if [ -n "$SCOPE" ]; then
  echo "==> Deploying to production (scope: $SCOPE)..."
  $VC deploy --prod --yes --scope "$SCOPE"
else
  echo "==> Deploying to production..."
  $VC deploy --prod --yes
fi

# 7. Ensure the custom domains are attached to THIS project so 180news.co.za
#    serves the latest build. (It currently points at an old, separate project,
#    which is why the app looks stale on the custom domain.) Best-effort and
#    idempotent: if the domain is still claimed by another project, the add
#    fails and we print the exact commands to move it.
set +e
for DOMAIN in "180news.co.za" "www.180news.co.za"; do
  if [ -n "$SCOPE" ]; then
    $VC domains add "$DOMAIN" --scope "$SCOPE" --yes >/dev/null 2>&1
  else
    $VC domains add "$DOMAIN" --yes >/dev/null 2>&1
  fi
  rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "==> Domain $DOMAIN attached to the project (serves the latest build)."
  else
    echo "==> NOTE: $DOMAIN could not be attached to this project (exit $rc)."
    echo "      It is likely still claimed by the OLD project. Move it with:"
    if [ -n "$SCOPE" ]; then
      echo "        vercel domains remove $DOMAIN --scope <old-project-scope> --yes"
      echo "        vercel domains add $DOMAIN --scope $SCOPE --yes"
    else
      echo "        vercel domains remove $DOMAIN --yes   # run in/scoped to the OLD project"
      echo "        vercel domains add $DOMAIN --yes      # in this linked project"
    fi
    echo "      (Re-run this script after removing it from the old project — the"
    echo "       domain step here will attach it to cms-180-news automatically.)"
  fi
done
set -e

# 8. Restore the branch you were on.
git checkout "$CURRENT_BRANCH"

echo
echo "==> Done. The deploy URL was printed above."
echo "    Project: https://vercel.com/${SCOPE:-<your-team>}/cms-180-news"
echo
echo "    ONE-TIME SETUP: set the Production Branch to $BRANCH in"
echo "    Vercel -> cms-180-news -> Project Settings -> Deployments"
echo "    so future pushes to $BRANCH auto-deploy."
