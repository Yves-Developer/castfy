#!/usr/bin/env bash
# Copies the desktop releases from Yves-Developer/castfy to the public
# Yves-Developer/castfy-releases, before castfy is made private.
#
# Installed apps download updates through castfy.app/updates, which reads the
# releases repository (apps/web/config/site.ts). The updater also fetches the
# .blockmap of the version a user has installed, to download only what
# changed, so every release anyone may still run is copied, not only the
# latest. Same tags, file names, notes and pre-release flags; copied oldest
# first, and the newest stable release is marked latest.
#
# Run once, on your own machine, signed in with `gh auth login` as an account
# that can read castfy and write castfy-releases. castfy-releases needs at
# least one commit (create it with a README) so its tags have a branch to sit
# on. Safe to run again: releases already copied are skipped.
#
#   bash scripts/copy-releases.sh
set -euo pipefail

FROM=Yves-Developer/castfy
TO=Yves-Developer/castfy-releases
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# Published releases only (drafts never reached anyone), oldest first.
mapfile -t TAGS < <(gh api "repos/$FROM/releases?per_page=100" --paginate \
  --jq '[.[] | select(.draft | not)] | sort_by(.created_at) | .[] | .tag_name')
LATEST=$(gh api "repos/$FROM/releases/latest" --jq .tag_name)
echo "Copying ${#TAGS[@]} releases from $FROM to $TO (latest: $LATEST)"

for TAG in "${TAGS[@]}"; do
  if gh release view "$TAG" --repo "$TO" >/dev/null 2>&1; then
    echo "• $TAG already there, skipped"
    continue
  fi
  echo "• $TAG"
  DIR="$WORK/$TAG"
  mkdir -p "$DIR"
  gh release download "$TAG" --repo "$FROM" --dir "$DIR"
  INFO=$(gh api "repos/$FROM/releases/tags/$TAG")
  TITLE=$(jq -r '.name // .tag_name' <<<"$INFO")
  jq -r '.body // ""' <<<"$INFO" > "$DIR.notes.md"
  FLAGS=()
  [ "$(jq -r .prerelease <<<"$INFO")" = "true" ] && FLAGS+=(--prerelease)
  if [ "$TAG" = "$LATEST" ]; then FLAGS+=(--latest); else FLAGS+=(--latest=false); fi
  gh release create "$TAG" "$DIR"/* --repo "$TO" --title "$TITLE" \
    --notes-file "$DIR.notes.md" "${FLAGS[@]}"
  rm -rf "$DIR"
done

echo "Done. Check: https://github.com/$TO/releases"
