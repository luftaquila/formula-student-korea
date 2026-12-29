#!/usr/bin/env bash
#
# FSK 전체 데이터 복구
#
# 사용법:
#   ./scripts/restore.sh backups/fsk-backup-20260323-120000.zip
#
# 복구 절차:
#   1. 모든 서비스 중지
#   2. 백업 데이터를 라이브 위치 옆에 .new 로 전량 스테이징 (라이브 미변경)
#   3. 스테이징이 전부 성공하면 원자적으로 스왑 (라이브 → .bak, .new → 라이브)
#   4. 서비스 재시작
#
# 정합성: 복사(디스크 풀·권한 오류가 나는 지점)는 전부 2단계에서 .new 로만 이뤄지므로,
# 도중에 실패해도 라이브 원본은 손대지 않은 상태로 남는다. 3단계 스왑(빠른 rename) 중
# 실패하면 이미 끝난 스왑을 .bak 에서 자동 롤백하고 원본으로 서비스를 다시 올린다.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/lib/competition-uploads.sh"
PROFILE="${PROFILE:-production}"
# caddy 서비스는 프로파일별로 다르다 (production: caddy, local: caddy-local)
CADDY_SVC="caddy"; [ "$PROFILE" = "local" ] && CADDY_SVC="caddy-local"

if [ $# -lt 1 ] || [ ! -f "$1" ]; then
  echo "사용법: $0 <백업 zip 파일>" >&2
  exit 1
fi

ZIPFILE="$(realpath "$1")"
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

# Read the central-directory listing to completion before searching it. With
# `set -o pipefail`, `unzip -Z1 | grep -q` can make unzip exit on SIGPIPE as
# soon as grep finds an early match, turning a valid large archive into a
# false negative.
ARCHIVE_ENTRIES="$TMPDIR/archive-entries.txt"
unzip -Z1 "$ZIPFILE" > "$ARCHIVE_ENTRIES"

# A legacy-only backup cannot be restored into the modular runtime by copying
# six unrelated DBs into place. It must first go through the reviewed,
# read-only-source Competition migration so stable team IDs and upload paths are
# created together. Reject it before stopping any running service.
if grep -Fxq "backup.json" "$ARCHIVE_ENTRIES"; then
  echo "error: k3s 백업을 Compose 복구에 사용할 수 없습니다." >&2
  exit 1
fi
if ! grep -Fxq "db/competition.db" "$ARCHIVE_ENTRIES"; then
  echo "error: Competition DB가 없는 레거시 백업입니다. 먼저 competition/scripts/migrate.mjs로 변환하세요." >&2
  rm -rf "$TMPDIR"
  exit 1
fi
if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "error: sqlite3 CLI가 필요합니다. (apt install sqlite3)" >&2
  rm -rf "$TMPDIR"
  exit 1
fi

# Validate the archive before stopping any service. A missing uploads tree is
# only safe when the restored DB has no file metadata; normalize that case to
# an explicit empty directory so stale live files are not retained.
echo "  백업 파일 사전 검증 중..."
unzip -qo "$ZIPFILE" -d "$TMPDIR"
validate_required_database_manifest "$TMPDIR/db"
validate_competition_database "$TMPDIR/db/competition.db"
if [ -f "$TMPDIR/db/competition.db.migration.json" ]; then
  validate_competition_migration_report "$TMPDIR/db/competition.db.migration.json"
fi
COMPETITION_FILE_ROWS=0
if [ "$(sqlite3 -readonly "$TMPDIR/db/competition.db" \
  "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='submission_file';")" -gt 0 ]; then
  COMPETITION_FILE_ROWS="$(sqlite3 -readonly "$TMPDIR/db/competition.db" "SELECT COUNT(*) FROM submission_file;")"
fi
if [ ! -d "$TMPDIR/competition/uploads" ]; then
  if [ "$COMPETITION_FILE_ROWS" -ne 0 ]; then
    echo "error: 제출 파일 메타데이터는 있지만 competition/uploads가 없는 백업입니다." >&2
    exit 1
  fi
  mkdir -p "$TMPDIR/competition/uploads"
fi
validate_competition_uploads "$TMPDIR/db/competition.db" "$TMPDIR/competition/uploads"

# Every database that can be swapped below must pass its own read-only
# preflight before compose down or any live path access.
for name in auth calendar course email; do
  support_db="$TMPDIR/db/$name.db"
  validate_support_sqlite_database "$name" "$support_db"
done

# Record each successful rename, including SQLite sidecars. Roll back in reverse
# order while writers are stopped. A missing original is distinct from a .bak.
STAGED=()
SWAP_STARTED=()
SWAP_BACKUP=()
ARMED=0

rollback() {
  local i dst backup failed=0
  echo "  복구 중 오류가 발생해 원본으로 되돌립니다." >&2
  for (( i=${#SWAP_STARTED[@]}-1; i>=0; i-- )); do
    dst="${SWAP_STARTED[$i]}"
    backup="${SWAP_BACKUP[$i]}"
    if [ -e "$dst" ] || [ -L "$dst" ]; then
      if ! mv "$dst" "$dst.new"; then
        echo "error: 교체 파일을 분리하지 못했습니다: $dst" >&2
        failed=1
        continue
      fi
    fi
    if [ -n "$backup" ] && ! mv "$backup" "$dst"; then
      echo "error: 원본 복원 실패: $backup -> $dst" >&2
      failed=1
    fi
  done
  if [ "$failed" != 0 ]; then
    echo "error: 원복이 완료되지 않아 서비스를 중지 상태로 유지합니다. .bak 및 .new 파일을 확인하세요." >&2
    return 1
  fi
  for dst in "${STAGED[@]}"; do
    rm -rf "$dst.new" || echo "error: 임시 파일 정리 실패: $dst.new" >&2
  done
  if ! (cd "$ROOT" && podman compose --profile "$PROFILE" up -d); then
    echo "error: 데이터 원복 후 서비스 재시작에 실패했습니다." >&2
    return 1
  fi
  echo "  원본 데이터로 서비스를 재시작했습니다." >&2
}

on_exit() {
  local rc=$?
  trap - EXIT
  if [ "$rc" -ne 0 ] && [ "$ARMED" = "1" ]; then rollback || rc=1; fi
  rm -rf "$TMPDIR"
  exit "$rc"
}
trap on_exit EXIT

echo "=== FSK 복구 시작: $(basename "$ZIPFILE") ==="

# --- 1) 서비스 중지 ---
echo "  서비스 중지 중..."
if ! (cd "$ROOT" && podman compose --profile "$PROFILE" down); then
  echo "error: 서비스 중지에 실패했습니다. 라이브 데이터는 변경하지 않았습니다." >&2
  exit 1
fi
RUNNING_SERVICES="$(cd "$ROOT" && podman compose --profile "$PROFILE" ps --services --filter status=running)"
if [ -n "$RUNNING_SERVICES" ]; then
  echo "error: 중지되지 않은 서비스가 있습니다. 라이브 데이터는 변경하지 않았습니다:" >&2
  printf '  %s\n' "$RUNNING_SERVICES" >&2
  exit 1
fi

# 라이브 옆에 .new 로 복사(스테이징). 실패하면 set -e + on_exit 롤백.
stage() {  # $1 = 원본 경로, $2 = 라이브 대상 경로
  local src="$1" dst="$2"
  mkdir -p "$(dirname "$dst")"
  if [ -e "$dst.new" ] || [ -L "$dst.new" ]; then
    echo "error: 이전 임시 데이터가 남아 있습니다: $dst.new" >&2
    return 1
  fi
  STAGED+=("$dst")
  cp -a "$src" "$dst.new"
}

park_original() {
  local dst="$1" backup="$2"
  if [ -e "$dst" ] || [ -L "$dst" ]; then
    mv "$dst" "$backup"
  else
    backup=""
  fi
  SWAP_STARTED+=("$dst")
  SWAP_BACKUP+=("$backup")
}

swap() {
  local dst="$1" backup="$1.bak"
  # Preserve earlier recovery sets. SQLite can replay the matching WAL by
  # opening the .bak main file. SHM is preserved only with its matching pair.
  if [ -e "$backup" ] || [ -L "$backup" ] || [ -e "$backup-wal" ] || [ -e "$backup-shm" ]; then
    backup="$dst.$$.bak"
  fi
  local suffix
  for suffix in "" "-wal" "-shm"; do
    if [ -e "$backup$suffix" ] || [ -L "$backup$suffix" ]; then
      echo "error: 원본 보존 경로가 이미 존재합니다: $backup$suffix" >&2
      return 1
    fi
  done
  park_original "$dst" "$backup"
  if [[ "$dst" == *.db ]]; then
    park_original "$dst-wal" "$backup-wal"
    park_original "$dst-shm" "$backup-shm"
  fi
  mv "$dst.new" "$dst"
}

SERVICES=(
  "auth:auth/data/auth.db"
  "competition:competition/data/competition.db"
  "calendar:calendar/data/calendar.db"
  "course:course/data/course.db"
  "email:email/data/email.db"
)

ARMED=1

# --- 2) 전량 스테이징 (라이브 미변경) ---
echo "  백업 데이터 스테이징 중..."
STAGE_LIST=()   # "라이브경로" 목록 (DB + 파일 디렉터리)

for entry in "${SERVICES[@]}"; do
  name="${entry%%:*}"
  dbpath="$ROOT/${entry#*:}"
  backup_db="$TMPDIR/db/$name.db"
  echo "  stage: $name"
  stage "$backup_db" "$dbpath"
  STAGE_LIST+=("$dbpath")
done

if [ -f "$TMPDIR/db/competition.db.migration.json" ]; then
  echo "  stage: competition migration report (audit only)"
  stage "$TMPDIR/db/competition.db.migration.json" "$ROOT/competition/data/competition.db.migration.json"
  STAGE_LIST+=("$ROOT/competition/data/competition.db.migration.json")
fi

# 파일 데이터: 제출 서류 / FileBrowser 파일 / 규정집
echo "  stage: competition/uploads"
stage "$TMPDIR/competition/uploads" "$ROOT/competition/data/uploads"
STAGE_LIST+=("$ROOT/competition/data/uploads")
if [ -d "$TMPDIR/filebrowser/files" ]; then
  echo "  stage: filebrowser/files"
  stage "$TMPDIR/filebrowser/files" "$ROOT/filebrowser/data/files"
  STAGE_LIST+=("$ROOT/filebrowser/data/files")
fi
if [ -d "$TMPDIR/rules" ]; then
  echo "  stage: rules/data"
  stage "$TMPDIR/rules" "$ROOT/rules/data"
  STAGE_LIST+=("$ROOT/rules/data")
fi

# --- 3) 원자적 스왑 (전부 스테이징 성공 후에만) ---
echo "  라이브 데이터로 스왑 중..."
for dst in "${STAGE_LIST[@]}"; do
  swap "$dst"
done

# 데이터 복구 완료 — 이후(재시작) 실패는 데이터 롤백을 유발하지 않는다.
ARMED=0

# --- 4) 서비스 재시작 ---
echo "  서비스 재시작 중..."
(cd "$ROOT" && podman compose --profile "$PROFILE" up -d --force-recreate)
(cd "$ROOT" && podman compose --profile "$PROFILE" restart "$CADDY_SVC")

echo ""
echo "=== 복구 완료 ==="
echo "  기존 데이터는 .bak 및 해당 -wal, -shm 파일에 함께 보존되었습니다."
echo "  복원 확인 전에는 이 파일들을 삭제하지 마세요."
