#!/usr/bin/env bash
set -euo pipefail

if [[ "${GITHUB_REF:?}" != refs/heads/main ]]; then
  echo '::notice::Only main publishes releases.'
  exit 0
fi

version=$(python3 scripts/ci/artifacts.py app-version)
tag="v$version"
repo="repos/$GITHUB_REPOSITORY"
head=$(gh api "$repo/git/ref/heads/main" --jq '.object.sha')
latest=true
if [[ "$GITHUB_SHA" != "$head" ]]; then
  main_version=$(gh api -H 'Accept: application/vnd.github.raw+json' "$repo/contents/package.json?ref=$head" | python3 -c 'import json, sys; print(json.load(sys.stdin)["version"])')
  if [[ "$version" == "$main_version" || "$(gh api "$repo/compare/$GITHUB_SHA...$head" --jq '.status')" != ahead ]]; then
    echo '::notice::A newer build supersedes this commit; keeping the existing release.'
    exit 0
  fi
  # A newer version may finish first. Keep this version available in the archive.
  latest=false
fi

release_tag_commit() {
  # The last line is the peeled commit if the existing tag is annotated.
  git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" | awk 'END {print $1}'
}
tag_sha=$(release_tag_commit)
if [[ -n "$tag_sha" && "$tag_sha" != "$GITHUB_SHA" ]]; then
  echo "::error file=package.json::$tag already points to a different commit. Bump the app version before publishing."
  exit 1
fi
case "${1:-}" in
  --check-version) exit 0 ;;
  '') ;;
  *) echo 'Usage: publish-release.sh [--check-version]' >&2; exit 2 ;;
esac

python3 scripts/ci/artifacts.py verify-release
notes="macOS and unsigned iOS packages. See build-info.json for the source commit and SHA-256 checksums."
if [[ "$version" == 0.2.0 ]]; then
  notes=$(cat docs/release-notes-folder-mode.md)
elif [[ -f "docs/release-notes-$version.md" ]]; then
  notes=$(cat "docs/release-notes-$version.md")
fi
assets=(release/pure-macos.zip release/pure-ios-unsigned.ipa release/build-info.json)
draft=$(gh release view "$tag" --json isDraft --jq '.isDraft' 2>/dev/null) || draft=''
if [[ "$draft" == false ]]; then
  echo "::notice::$tag is already published. Checking the existing release."
elif [[ "$draft" == true ]]; then
  # Resume an interrupted upload before making the verified pair public.
  gh release upload "$tag" "${assets[@]}" --clobber
  gh release edit "$tag" --notes "$notes" --target "$GITHUB_SHA" --draft=false --latest="$latest"
else
  gh release create "$tag" "${assets[@]}" --target "$GITHUB_SHA" --title "pure $tag" --latest="$latest" \
    --generate-notes --notes "$notes"
fi

if [[ "$(release_tag_commit)" != "$GITHUB_SHA" ]]; then
  echo "::error::$tag does not point to the verified commit."
  exit 1
fi
if ! url=$(gh api "$repo/releases/tags/$tag" | jq -er --arg tag "$tag" --args '
  select(.tag_name == $tag and .draft == false and .prerelease == false)
  | [.assets[] | select(.state == "uploaded" and .size > 0) | .name] as $uploaded
  | select(($ARGS.positional - $uploaded) == [])
  | .html_url' "${assets[@]##*/}"); then
  echo "::error::Could not verify the published $tag release and all three assets."
  exit 1
fi
echo "::notice::Verified $url"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  echo "Verified [pure $tag]($url) with macOS, iOS and build-info.json." >> "$GITHUB_STEP_SUMMARY"
fi
