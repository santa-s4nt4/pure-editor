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

python3 scripts/ci/artifacts.py verify-release
assets=(release/pure-macos.zip release/pure-ios-unsigned.ipa release/build-info.json)
draft=$(gh release view "$tag" --json isDraft --jq '.isDraft' 2>/dev/null) || draft=''
if [[ "$draft" == false ]]; then
  echo "::notice::$tag is already published."
  exit 0
fi

# The last line is the peeled commit if the existing tag is annotated.
tag_sha=$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" | awk 'END {print $1}')
if [[ -n "$tag_sha" && "$tag_sha" != "$GITHUB_SHA" ]]; then
  echo "::error::$tag already points to a different commit."
  exit 1
fi
if [[ "$draft" == true ]]; then
  # Resume an interrupted upload before making the verified pair public.
  gh release upload "$tag" "${assets[@]}" --clobber
  gh release edit "$tag" --target "$GITHUB_SHA" --draft=false --latest="$latest"
else
  gh release create "$tag" "${assets[@]}" --target "$GITHUB_SHA" --title "pure $tag" --latest="$latest" \
    --generate-notes --notes 'macOS and unsigned iOS packages. See build-info.json for the source commit and SHA-256 checksums.'
fi
