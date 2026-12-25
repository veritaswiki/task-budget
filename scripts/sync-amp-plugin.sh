#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SOURCE_DIR="$REPO_ROOT/dist/amp-plugin"
TARGET_DIR=""
MODE="dry-run"

usage() {
  cat <<'EOF'
Usage: scripts/sync-amp-plugin.sh --target <dir> [--dry-run | --apply | --rollback] [--source <dir>]

Options:
  --target <dir>   Target Amp plugin directory (e.g. /path/to/user-plugins/task-budget)
  --source <dir>   Built bundle directory (default: <repo>/dist/amp-plugin)
  --dry-run        Preview version/SHA-256 diff without writing files (default)
  --apply          Backup existing files to <target>/.backup/*.prev, atomically replace, and smoke-verify
  --rollback       Restore <target>/.backup/*.prev atomically and verify SHA-256
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET_DIR="${2:-}"
      shift 2
      ;;
    --source)
      SOURCE_DIR="${2:-}"
      shift 2
      ;;
    --dry-run)
      MODE="dry-run"
      shift
      ;;
    --apply)
      MODE="apply"
      shift
      ;;
    --rollback)
      MODE="rollback"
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

if [[ -z "$TARGET_DIR" ]]; then
  echo "Error: --target <dir> is required" >&2
  usage >&2
  exit 2
fi

if [[ -L "$TARGET_DIR" ]]; then
  echo "Error: refusing symlink target directory: $TARGET_DIR" >&2
  exit 1
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

MANAGED_LEGACY_FILES=("index.js" "index.ts" "budget.ts" "budget.test.ts" "manifest.json")
BACKUP_DIR="$TARGET_DIR/.backup"

run_rollback() {
  if [[ -L "$BACKUP_DIR" || ! -d "$BACKUP_DIR" ]]; then
    echo "Error: backup directory not found or unsafe: $BACKUP_DIR" >&2
    exit 1
  fi
  local list_file="$BACKUP_DIR/backed-up.list"
  local sum_file="$BACKUP_DIR/checksums.sha256"
  if [[ ! -f "$list_file" ]]; then
    echo "Error: backup manifest missing: $list_file" >&2
    exit 1
  fi

  # Remove generated files that were not present before apply.
  for f in "${MANAGED_LEGACY_FILES[@]}"; do
    if [[ -e "$TARGET_DIR/$f" && ! -f "$BACKUP_DIR/$f.prev" ]]; then
      rm -f "$TARGET_DIR/$f"
    fi
  done

  while IFS= read -r f; do
    [[ -z "$f" ]] && continue
    local prev="$BACKUP_DIR/$f.prev"
    if [[ -L "$prev" || ! -f "$prev" ]]; then
      echo "Error: missing backup file: $prev" >&2
      exit 1
    fi
    local tmp="$TARGET_DIR/.$f.rollback.$$"
    cp "$prev" "$tmp"
    mv -f "$tmp" "$TARGET_DIR/$f"
  done < "$list_file"

  if [[ -f "$sum_file" ]]; then
    while IFS='  ' read -r expected_hash rel_name; do
      [[ -z "$expected_hash" || -z "$rel_name" ]] && continue
      local actual_hash
      actual_hash="$(sha256_file "$TARGET_DIR/$rel_name")"
      if [[ "$actual_hash" != "$expected_hash" ]]; then
        echo "Error: rollback SHA-256 mismatch for $rel_name (expected $expected_hash, got $actual_hash)" >&2
        exit 1
      fi
    done < "$sum_file"
  fi

  echo "Rollback complete for $TARGET_DIR (SHA-256 verified)."
}

if [[ "$MODE" == "rollback" ]]; then
  run_rollback
  exit 0
fi

SRC_BUNDLE="$SOURCE_DIR/index.js"
SRC_MANIFEST="$SOURCE_DIR/manifest.json"
if [[ ! -f "$SRC_BUNDLE" || ! -f "$SRC_MANIFEST" ]]; then
  echo "Error: built bundle not found in $SOURCE_DIR (run bun run build:amp first)" >&2
  exit 1
fi

INCOMING_SHA="$(sha256_file "$SRC_BUNDLE")"
INCOMING_VER="$(bun -e 'const m = JSON.parse(await Bun.file(process.argv[1]).text()); console.log(m.version + " (" + m.commit + ")");' "$SRC_MANIFEST")"

CURRENT_SHA="(none)"
CURRENT_VER="(unmanaged/legacy)"
if [[ -f "$TARGET_DIR/index.js" ]]; then
  CURRENT_SHA="$(sha256_file "$TARGET_DIR/index.js")"
fi
if [[ -f "$TARGET_DIR/manifest.json" ]]; then
  CURRENT_VER="$(bun -e 'const m = JSON.parse(await Bun.file(process.argv[1]).text()); console.log(m.version + " (" + m.commit + ")");' "$TARGET_DIR/manifest.json" 2>/dev/null || echo "(invalid manifest)")"
fi

if [[ "$MODE" == "dry-run" ]]; then
  echo "[dry-run] Target:   $TARGET_DIR"
  echo "[dry-run] Current:  version=$CURRENT_VER sha256=$CURRENT_SHA"
  echo "[dry-run] Incoming: version=$INCOMING_VER sha256=$INCOMING_SHA"
  for f in "${MANAGED_LEGACY_FILES[@]}"; do
    if [[ -e "$TARGET_DIR/$f" ]]; then
      echo "[dry-run] Existing file to backup: $TARGET_DIR/$f"
    fi
  done
  echo "[dry-run] No files were modified. Pass --apply to perform atomic sync."
  exit 0
fi

# --apply
mkdir -p "$TARGET_DIR"
if [[ -L "$TARGET_DIR" || ! -d "$TARGET_DIR" ]]; then
  echo "Error: target is not a real directory: $TARGET_DIR" >&2
  exit 1
fi
if [[ -L "$BACKUP_DIR" ]]; then
  echo "Error: refusing symlink backup directory: $BACKUP_DIR" >&2
  exit 1
fi

rm -rf "$BACKUP_DIR"
mkdir -p "$BACKUP_DIR"
: > "$BACKUP_DIR/backed-up.list"
: > "$BACKUP_DIR/checksums.sha256"

for f in "${MANAGED_LEGACY_FILES[@]}"; do
  if [[ -L "$TARGET_DIR/$f" ]]; then
    echo "Error: refusing symlink file in target: $TARGET_DIR/$f" >&2
    exit 1
  fi
  if [[ -f "$TARGET_DIR/$f" ]]; then
    cp "$TARGET_DIR/$f" "$BACKUP_DIR/$f.prev"
    echo "$f" >> "$BACKUP_DIR/backed-up.list"
    echo "$(sha256_file "$TARGET_DIR/$f")  $f" >> "$BACKUP_DIR/checksums.sha256"
  fi
done

# Stage new files in target directory and move atomically.
TMP_BUNDLE="$TARGET_DIR/.index.js.tmp.$$"
TMP_MANIFEST="$TARGET_DIR/.manifest.json.tmp.$$"
cp "$SRC_BUNDLE" "$TMP_BUNDLE"
cp "$SRC_MANIFEST" "$TMP_MANIFEST"
mv -f "$TMP_BUNDLE" "$TARGET_DIR/index.js"
mv -f "$TMP_MANIFEST" "$TARGET_DIR/manifest.json"

# Remove backed-up legacy TypeScript source files so Amp loads the single-file bundle cleanly.
for legacy in index.ts budget.ts budget.test.ts; do
  if [[ -f "$TARGET_DIR/$legacy" ]]; then
    rm -f "$TARGET_DIR/$legacy"
  fi
done

# Post-apply smoke verification; auto-rollback on failure.
if ! bun -e '
const mod = await import(process.argv[1]);
if (typeof mod.default !== "function") throw new Error("Missing default plugin export");
if (typeof mod.description !== "string" || mod.description.length === 0 || mod.description.length > 300) {
  throw new Error("Invalid description export");
}
console.log("Bundle import smoke OK: description(" + mod.description.length + " chars)");
' "$TARGET_DIR/index.js"; then
  echo "Error: post-apply smoke check failed; rolling back..." >&2
  run_rollback
  exit 1
fi

echo "Applied veritaswiki/task-budget $INCOMING_VER (sha256=$INCOMING_SHA) to $TARGET_DIR"
echo "Backup saved in $BACKUP_DIR (use --rollback to restore)."
