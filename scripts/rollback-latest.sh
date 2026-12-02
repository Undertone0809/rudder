#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

dry_run=false
version=""

usage() {
  cat <<'EOF'
Usage:
  ./scripts/rollback-latest.sh <stable-version> [--dry-run]

Examples:
  ./scripts/rollback-latest.sh 0.1.0
  ./scripts/rollback-latest.sh 0.1.0 --dry-run

Notes:
  - This repoints the npm dist-tag "latest" for every public package.
  - It does not unpublish anything.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=true ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [ -n "$version" ]; then
        echo "Error: only one version may be provided." >&2
        exit 1
      fi
      version="$1"
      ;;
  esac
  shift
done

if [ -z "$version" ]; then
  usage
  exit 1
fi

if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: version must be a stable semver like 0.1.0." >&2
  exit 1
fi

if [ "$dry_run" = false ] && ! npm whoami >/dev/null 2>&1; then
  echo "Error: npm publish rights are required. Run 'npm login' first." >&2
  exit 1
fi

release_tag="refs/tags/v${version}"
release_commit="$(git -C "$REPO_ROOT" rev-parse --verify "${release_tag}^{commit}")"
snapshot="$(mktemp -d)"
trap 'rm -rf "$snapshot"' EXIT
git -C "$REPO_ROOT" archive "$release_commit" -- scripts/release-package-map.mjs ':(glob)**/package.json' | tar -xf - -C "$snapshot"
package_map="$(node "$snapshot/scripts/release-package-map.mjs" list)"
if [ -z "$package_map" ]; then
  echo "Error: no public packages in $release_tag." >&2
  exit 1
fi
while IFS=$'\t' read -r _ package_name declared_version; do
  if [ "$declared_version" != "$version" ] || [ "$(npm view "${package_name}@${version}" version)" != "$version" ]; then
    echo "Error: $release_tag and the registry must both contain ${package_name}@${version}." >&2
    exit 1
  fi
done <<< "$package_map"

while IFS=$'\t' read -r _ package_name _; do
  [ -z "$package_name" ] && continue
  if [ "$dry_run" = true ]; then
    echo "[dry-run] npm dist-tag add ${package_name}@${version} latest"
  else
    npm dist-tag add "${package_name}@${version}" latest
    echo "Updated latest -> ${package_name}@${version}"
  fi
done <<< "$package_map"
