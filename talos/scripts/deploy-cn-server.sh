#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

SSH_HOST="${ATLOS_CN_SSH_HOST:-atlos-cn}"
REMOTE_DIR="${ATLOS_CN_REMOTE_DIR:-workspace/atlos-assets/_WORK_DIR/Atlos/talos}"
SKIP_BUILD="${ATLOS_CN_SKIP_BUILD:-0}"
DIST_DIR="${DIST_DIR:-dist/oss}"
SERVER_ONLY=0
RSYNC=0
CHANNEL="${DEPLOY_CHANNEL:-prod}"

usage() {
    cat <<'EOF'
Usage: deploy-cn-server.sh [options]

Build the CN frontend, publish it to OSS, and replace the server dist/.

Options:
  --skip-build          Publish the existing local dist without rebuilding
  --server-only         Replace server dist only; skip OSS publishing
  --rsync               Stage the complete site over rsync instead of sending a ZIP
  --channel prod        Server accepts production artifacts only
  --dist-dir PATH       Local build directory (default: dist/oss)
  --host HOST           SSH host or ~/.ssh/config alias (default: atlos-cn)
  --remote-dir PATH     Remote talos directory
  -h, --help            Show this help

Environment overrides:
  ATLOS_CN_SSH_HOST
  ATLOS_CN_REMOTE_DIR
  ATLOS_CN_SKIP_BUILD=1
  DIST_DIR
EOF
}

while (($# > 0)); do
    case "$1" in
        --rsync)
            RSYNC=1
            shift
            ;;
        --server-only)
            SERVER_ONLY=1
            shift
            ;;
        --channel)
            [[ $# -ge 2 ]] || { echo "Missing value for --channel" >&2; exit 2; }
            CHANNEL="$2"
            shift 2
            ;;
        --channel=*)
            CHANNEL="${1#*=}"
            shift
            ;;
        --skip-build)
            SKIP_BUILD=1
            shift
            ;;
        --host)
            [[ $# -ge 2 ]] || { echo "Missing value for --host" >&2; exit 2; }
            SSH_HOST="$2"
            shift 2
            ;;
        --dist-dir)
            [[ $# -ge 2 ]] || { echo "Missing value for --dist-dir" >&2; exit 2; }
            DIST_DIR="$2"
            shift 2
            ;;
        --dist-dir=*)
            DIST_DIR="${1#*=}"
            shift
            ;;
        --host=*)
            SSH_HOST="${1#*=}"
            shift
            ;;
        --remote-dir)
            [[ $# -ge 2 ]] || { echo "Missing value for --remote-dir" >&2; exit 2; }
            REMOTE_DIR="$2"
            shift 2
            ;;
        --remote-dir=*)
            REMOTE_DIR="${1#*=}"
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

if [[ "$CHANNEL" != "prod" ]]; then
    echo "The CN server serves prod only; refusing channel: $CHANNEL" >&2
    exit 2
fi
export DEPLOY_CHANNEL="$CHANNEL"

commands=(ssh node)
if [[ "$RSYNC" == 1 ]] && ! command -v rsync >/dev/null; then
    echo "==> Local rsync unavailable, using ZIP"
    RSYNC=0
fi
if [[ "$RSYNC" == 0 ]]; then
    commands+=(zip unzip scp)
fi
if [[ "$SKIP_BUILD" != "1" ]]; then
    commands+=(pnpm)
fi
for command in "${commands[@]}"; do
    command -v "$command" >/dev/null 2>&1 || {
        echo "Required command not found: $command" >&2
        exit 1
    }
done

if [[ ! "$REMOTE_DIR" =~ ^[a-zA-Z0-9_./-]+$ ]]; then
    echo "Invalid remote directory: $REMOTE_DIR" >&2
    exit 2
fi

cd "$ROOT"

if [[ "$SKIP_BUILD" != "1" ]]; then
    echo "==> Building CN frontend"
    node scripts/tasks.mjs build --target cn --channel "$CHANNEL" --dist-dir "$DIST_DIR"
else
    echo "==> Skipping build; using existing dist/"
fi

if [[ "$DIST_DIR" != /* ]]; then
    DIST_DIR="${ROOT}/${DIST_DIR}"
fi

if [[ ! -f "${DIST_DIR}/index.html" ]]; then
    echo "${DIST_DIR}/index.html not found; CN build is missing or incomplete." >&2
    exit 1
fi

if [[ -d "$DIST_DIR/oss" || -d "$DIST_DIR/dist/oss" ]]; then
    echo "Unexpected oss directory layer in $DIST_DIR" >&2
    exit 1
fi

# Both source trees have the same public layout. The tile tree contains only
# imagery, leaving satellite/index.html and the generated indexes in the site.
SOURCES=("$DIST_DIR/")
if [[ -n "${ATLOS_TILE_DIR:-}" ]]; then
    [[ -d "$ATLOS_TILE_DIR/clips" && -d "$ATLOS_TILE_DIR/satellite" ]] || { echo 'Missing tile layer' >&2; exit 1; }
    node --input-type=module -e '
        import { readFileSync } from "node:fs";
        import { basename } from "node:path";
        const receipt = JSON.parse(readFileSync(process.argv[1]));
        if (receipt.tileDigest !== basename(process.env.ATLOS_TILE_DIR)) throw Error("Tile layer differs from build");
    ' "$DIST_DIR/.atlos-build.json"
    SOURCES+=("$ATLOS_TILE_DIR/")
elif [[ -f "$DIST_DIR/.atlos-build.json" ]] && grep -q '"tileDigest"' "$DIST_DIR/.atlos-build.json"; then
    echo 'Split tile build requires pnpm run publish' >&2
    exit 1
fi

# Neither transport should dereference links or read devices.
UNSAFE_ENTRY="$(find "${SOURCES[@]}" ! -type d ! -type f -print -quit)"
if [[ -n "$UNSAFE_ENTRY" ]]; then
    echo "CN build contains a link or special file; refusing to publish: $UNSAFE_ENTRY" >&2
    exit 1
fi

TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/atlos-cn-deploy.XXXXXX")"
ARCHIVE_PATH="${TEMP_DIR}/dist.zip"
ARCHIVE_ENTRIES_PATH="${TEMP_DIR}/dist-entries.txt"
trap 'rm -rf "$TEMP_DIR"' EXIT

OVERLAY="${TEMP_DIR}/overlay"
node --input-type=module -e '
    import { stageCleanTileManifests } from "./scripts/lib/tile-manifest-archive.mjs";
    await stageCleanTileManifests(...process.argv.slice(1));
' "$DIST_DIR" "$OVERLAY"

# A legacy rollback may need the ZIP overlay to clean its manifests in transit.
if [[ -d "$OVERLAY" ]]; then RSYNC=0; fi
if [[ "$RSYNC" == 0 ]]; then
    echo "==> Packaging ${DIST_DIR} as dist.zip"
    EXCLUDES=('.DS_Store' '*/.DS_Store' '.DS_Store/*' '*/.DS_Store/*')
    REPLACEMENTS=()
    for source in clips satellite; do
        entry="$source/_index/manifest.v1.json"
        if [[ -f "$OVERLAY/$entry" ]]; then
            EXCLUDES+=("$entry")
            REPLACEMENTS+=("$entry")
        fi
    done
    (
        cd "$DIST_DIR"
        zip -qr "$ARCHIVE_PATH" . -x "${EXCLUDES[@]}"
    )
    if [[ -n "${ATLOS_TILE_DIR:-}" ]]; then
        (cd "$ATLOS_TILE_DIR" && zip -qr "$ARCHIVE_PATH" clips satellite -x "${EXCLUDES[@]}")
    fi
    if [[ -d "$OVERLAY" ]]; then
        (cd "$OVERLAY" && zip -q "$ARCHIVE_PATH" "${REPLACEMENTS[@]}")
    fi

    unzip -Z1 "$ARCHIVE_PATH" > "$ARCHIVE_ENTRIES_PATH"

    if ! grep -Fxq 'index.html' "$ARCHIVE_ENTRIES_PATH"; then
        echo "dist.zip does not contain index.html at its root." >&2
        exit 1
    fi
    if grep -Eq '(^|/)\.DS_Store(/|$)' "$ARCHIVE_ENTRIES_PATH"; then
        echo "dist.zip contains Finder metadata; refusing to publish." >&2
        exit 1
    fi
    if grep -Eq '^(oss|dist/oss)/' "$ARCHIVE_ENTRIES_PATH"; then
        echo "dist.zip unexpectedly contains an oss directory layer." >&2
        exit 1
    fi
fi

deploy_server_dist() {
    local stage=".dist-next.${TEMP_DIR##*.}"
    local started=$SECONDS
    if [[ "$RSYNC" == 1 ]]; then
        echo "==> Syncing CN server changes to ${SSH_HOST}:${REMOTE_DIR}/$stage/dist/"
        ssh "$SSH_HOST" bash -s -- "$REMOTE_DIR" "$stage" <<'PREPARE'
set -euo pipefail
cd "$1"
umask 077
mkdir "$2"
if [[ ! -e dist && -d dist.previous ]]; then
    mv dist.previous dist
fi
if [[ -f dist/.atlos-build.json ]]; then
    cp dist/.atlos-build.json "$2/base"
fi
# Reuse only the inactive tree. The previous site may be the sole recovery
# copy if an earlier swap stopped between renames.
if [[ -d dist && -d dist.previous && ! -L dist.previous ]]; then
    mv dist.previous "$2/dist"
    echo "==> Reusing previous CN server tree"
fi
PREPARE
        # Compare bytes even when a rebuild restores timestamps. Delete only
        # in this private tree. Never write in-place across shared hard links.
        rsync -rcz --stats --delete-excluded --exclude=.DS_Store --link-dest=../../dist \
            --rsync-path="umask 077 && rsync" \
            "${SOURCES[@]}" "$SSH_HOST:$REMOTE_DIR/$stage/dist/" || {
                local status=$?
                ssh "$SSH_HOST" "rm -rf -- '$REMOTE_DIR/$stage'" || echo "Incomplete stage: $stage" >&2
                return "$status"
            }
    else
        echo "==> Uploading to ${SSH_HOST}:${REMOTE_DIR}/$stage.zip"
        scp "$ARCHIVE_PATH" "${SSH_HOST}:${REMOTE_DIR}/$stage.zip"
    fi

    echo "==> CN transfer finished in $((SECONDS - started))s, replacing remote dist/"
    started=$SECONDS
    ssh "$SSH_HOST" bash -s -- "$REMOTE_DIR" "$stage" "$RSYNC" <<'REMOTE_SCRIPT'
set -euo pipefail

cd "$1"
umask 077
stage="$2"
next="$stage/dist"
finish_stage() {
    if [[ ! -e dist && -d dist.previous ]]; then
        mv dist.previous dist
    fi
    rm -rf "$stage" "$stage.zip"
}
trap finish_stage EXIT
if [[ "$3" == 0 ]]; then
    if [[ ! -e dist && -d dist.previous ]]; then
        mv dist.previous dist
    fi
    mkdir -p "$next"
    unzip -q -o "$stage.zip" -d "$next"
fi

if [[ ! -f "$next/index.html" ]]; then
    echo "Staged release does not contain dist/index.html" >&2
    exit 1
fi

# Old JS still reads same-origin JSON. Never overwrite a hard-linked file.
if [[ -f dist/layer/regions/index.json && ! -f "$next/layer/regions/index.json" ]]; then
    mkdir -p "$next/layer/regions"
    cp -Pn dist/layer/regions/*.json "$next/layer/regions/"
fi

unsafe_entry="$(find "$next" ! -type d ! -type f -print -quit)"
if [[ -n "$unsafe_entry" ]]; then
    echo "Staged CN release contains a link or special file; refusing to swap: $unsafe_entry" >&2
    exit 1
fi

# File modes depend on the builder and the server umask.
# Keep the staging parent private; prepare only the public payload for nginx
# before the rename. Dot entries and anything outside the known static formats
# stay private, including release receipts, keys and archive files.
find "$next" \
    \( -name '.*' -o -iname 'credentials.*' -o -iname 'secrets.*' \) -prune -exec chmod go-rwx {} + -o \
    -type d ! -perm 0755 -exec chmod 0755 {} + -o \
    -type f \( -iname '*.html' -o -iname '*.css' -o -iname '*.js' -o -iname '*.json' \
        -o -iname '*.webp' -o -iname '*.svg' -o -iname '*.png' -o -iname '*.jpg' \
        -o -iname '*.jpeg' -o -iname '*.ico' -o -iname '*.gif' -o -iname '*.avif' \
        -o -iname '*.woff2' -o -iname '*.woff' -o -iname '*.ttf' -o -iname '*.otf' \
        -o -iname '*.xml' -o -iname '*.txt' -o -iname '*.wasm' -o -iname '*.mp4' -o -iname '*.webm' \
        -o -path "$next/layer/regions/*.bin" -o -path "$next/layer/dial/*.bin" \
        -o -path "$next/files/images/reading_*_pic[0-9][0-9]" \) \
    \( -perm 0644 -o -exec chmod 0644 {} + \) -o \
    -type f ! -perm 0600 -exec chmod go-rwx {} +

if [[ -f "$stage/base" ]] && ! cmp -s "$stage/base" dist/.atlos-build.json; then
    echo "CN site changed during transfer. Recheck the release before publishing." >&2
    exit 1
fi

# A ZIP rebuild does not reuse the old tree. For rsync a new backup
# here means another swap took place while the transfer was running.
if [[ "$3" == 0 ]]; then
    rm -rf dist.previous
elif [[ -e dist.previous || -L dist.previous ]]; then
    echo "CN backup changed during transfer. Recheck the release before publishing." >&2
    exit 1
fi
if [[ -d dist ]]; then
    mv dist dist.previous
fi
mv "$next" dist
# A ZIP has no shared inodes. Keeping that independent tree would force
# rsync to relink a full site on the next incremental release.
if [[ "$3" == 0 ]]; then
    rm -rf dist.previous
fi
REMOTE_SCRIPT

    echo "==> Server dist deployed to ${SSH_HOST}:${REMOTE_DIR}/dist (switch and cleanup $((SECONDS - started))s)"
}

if [[ "$SERVER_ONLY" == "1" ]]; then
    deploy_server_dist
    echo "==> CN server dist deployment succeeded"
    exit 0
fi

echo "==> Publishing CN resources before replacing server entrypoints"
DIST_DIR="$DIST_DIR" node scripts/publish-oss.js
deploy_server_dist

echo "==> CN release complete: OSS publish and server dist deployment succeeded"
