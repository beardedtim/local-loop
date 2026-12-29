#!/usr/bin/env bash
set -euo pipefail

AUTHED_TAG="${LOCAL_LOOP_AUTHED_TAG:-local-loop-agy:authed}"
TOOLCHAIN_TAG="${LOCAL_LOOP_TOOLCHAIN_TAG:-local-loop-agy:toolchain}"
BASE_WORKLOAD="${LOCAL_LOOP_BASE_WORKLOAD:-sbx/antigravity:latest}"
NODE_VERSION="${LOCAL_LOOP_NODE_VERSION:-24.13.1}"
PNPM_VERSION="${LOCAL_LOOP_PNPM_VERSION:-12.31.0}"
TASK_VERSION="${LOCAL_LOOP_TASK_VERSION:-3.55.0}"
FROM_TEMPLATE=""

has_template() {
  local ls_out="$1"
  local tag="$2"
  local repo="${tag%%:*}"
  local ver="${tag#*:}"
  [[ "$repo" == "$tag" ]] && ver="latest"
  awk -v repo="$repo" -v ver="$ver" '
    NR > 1 {
      split($1, parts, "/")
      leaf = parts[length(parts)]
      if (($1 == repo || leaf == repo) && $2 == ver) {
        found = 1
      }
    }
    END { exit !found }
  ' <<<"$ls_out"
}

detect_existing_authed_base() {
  local ls_out="$1"
  if [[ -n "$FROM_TEMPLATE" ]]; then
    echo "$FROM_TEMPLATE"
    return
  fi
  if has_template "$ls_out" "$AUTHED_TAG"; then
    echo "$AUTHED_TAG"
    return
  fi
  # Reuse an already-authenticated antigravity template on this host if present.
  awk '
    NR > 1 && $4 == "antigravity" && $2 == "authed" {
      print $1 ":" $2
      exit
    }
  ' <<<"$ls_out"
}

save_template_noninteractive() {
  local builder="$1"
  local tag="$2"
  python3 - "sbx" "$builder" "$tag" <<'PY'
import os, pty, select, subprocess, sys

sbx_bin, builder, tag = sys.argv[1], sys.argv[2], sys.argv[3]
master, slave = pty.openpty()
proc = subprocess.Popen(
    [sbx_bin, "template", "save", builder, tag],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    close_fds=True,
)
os.close(slave)
answered = False
buf = b""
while True:
    ready, _, _ = select.select([master], [], [], 0.2)
    if ready:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
        buf += chunk
        if not answered and any(tok in buf for tok in (b"[y/N]", b"[Y/n]", b"(y/N)", b"Continue?", b"?")):
            os.write(master, b"y\n")
            answered = True
    elif proc.poll() is not None:
        break
os.close(master)
sys.exit(proc.wait())
PY
}

cmd_status() {
  if ! command -v sbx >/dev/null 2>&1; then
    echo "sbx: NOT FOUND on PATH" >&2
    exit 1
  fi
  sbx version
  local templates
  templates="$(sbx template ls --no-input 2>/dev/null || true)"
  echo "Template ${AUTHED_TAG}: $(has_template "$templates" "$AUTHED_TAG" && echo present || echo missing)"
  echo "Template ${TOOLCHAIN_TAG}: $(has_template "$templates" "$TOOLCHAIN_TAG" && echo present || echo missing)"
  local fallback
  fallback="$(detect_existing_authed_base "$templates")"
  if [[ -n "$fallback" && "$fallback" != "$AUTHED_TAG" ]]; then
    echo "Reusable existing authed template detected: ${fallback}"
  fi
}

cmd_auth() {
  local builder="local-loop-auth-builder"
  local scratch
  scratch="$(mktemp -d)"
  cleanup() {
    sbx rm --force --no-input "$builder" >/dev/null 2>&1 || true
    rm -rf "$scratch"
  }
  trap cleanup EXIT

  sbx rm --force --no-input "$builder" >/dev/null 2>&1 || true
  sbx create --no-input --name "$builder" "$BASE_WORKLOAD" "$scratch"
  sbx exec -it --no-progress "$builder" agy login --no-browser
  sbx exec --no-progress "$builder" agy login --status
  save_template_noninteractive "$builder" "$AUTHED_TAG"
  echo "Saved template ${AUTHED_TAG}."
}

cmd_toolchain() {
  local builder="local-loop-toolchain-builder"
  local scratch
  scratch="$(mktemp -d)"
  cleanup() {
    sbx rm --force --no-input "$builder" >/dev/null 2>&1 || true
    rm -rf "$scratch"
  }
  trap cleanup EXIT

  local templates
  templates="$(sbx template ls --no-input 2>/dev/null || true)"
  local base_template
  base_template="$(detect_existing_authed_base "$templates")"

  sbx rm --force --no-input "$builder" >/dev/null 2>&1 || true
  local create_args=(create --no-input --name "$builder")
  if [[ -n "$base_template" ]]; then
    echo "Layering toolchain on base template: ${base_template}"
    create_args+=(--pull never -t "$base_template")
  fi
  create_args+=("$BASE_WORKLOAD" "$scratch")

  sbx "${create_args[@]}"
  sbx policy allow network --no-input --sandbox "$builder" --protocol tcp,udp "**"

  sbx exec --no-progress -u root "$builder" bash -c "
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq </dev/null >/tmp/apt.log 2>&1
apt-get install -y --no-install-recommends ca-certificates chromium curl fonts-liberation git jq procps psmisc python3 xz-utils </dev/null >>/tmp/apt.log 2>&1
rm -f /tmp/apt.log

arch=\$(uname -m)
if [ \"\$arch\" = \"x86_64\" ]; then narch=\"x64\"; tarch=\"amd64\"; else narch=\"arm64\"; tarch=\"arm64\"; fi

if ! command -v node >/dev/null 2>&1; then
  curl -fsSL \"https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-\${narch}.tar.gz\" | tar -xz -C /usr/local --strip-components=1
fi
npm install -g \"pnpm@${PNPM_VERSION}\" \"@playwright/mcp@latest\" </dev/null >/dev/null 2>&1
if ! command -v task >/dev/null 2>&1; then
  curl -fsSL \"https://github.com/go-task/task/releases/download/v${TASK_VERSION}/task_linux_\${tarch}.tar.gz\" | tar -xz -C /usr/local/bin task
  chmod +x /usr/local/bin/task
fi
apt-get clean && rm -rf /var/lib/apt/lists/*
"
  save_template_noninteractive "$builder" "$TOOLCHAIN_TAG"
  echo "Saved template ${TOOLCHAIN_TAG}."
}

SUBCMD="${1:-status}"
shift || true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --from)
      FROM_TEMPLATE="$2"
      shift 2
      ;;
    *)
      echo "Unknown flag: $1" >&2
      exit 2
      ;;
  esac
done

case "$SUBCMD" in
  status) cmd_status ;;
  auth) cmd_auth ;;
  toolchain) cmd_toolchain ;;
  *)
    echo "Usage: $0 <status|auth|toolchain> [--from <base-template>]" >&2
    exit 2
    ;;
esac
