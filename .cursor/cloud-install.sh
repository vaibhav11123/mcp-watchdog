#!/usr/bin/env bash
# Cloud Agent Build install — idempotent.
# Multi-repo env must include vaibhav11123/mcp-watchdog-ops so STATUS/GTM docs are readable.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

link_ops() {
  local cand
  # Cursor Cloud multi-repo layout uses /agent/repos/<name> (not always a sibling of ROOT).
  for cand in \
    "${ROOT}/../mcp-watchdog-ops" \
    "${ROOT}/../../mcp-watchdog-ops" \
    "/agent/repos/mcp-watchdog-ops" \
    "/workspace/mcp-watchdog-ops" \
    "${HOME}/mcp-watchdog-ops"
  do
    if [[ -d "${cand}/.git" || -f "${cand}/STATUS.md" || -f "${cand}/DUAL-REPO.md" ]]; then
      mkdir -p "${ROOT}/docs"
      # Replace empty/missing submodule dir with symlink to sibling clone
      if [[ -L "${ROOT}/docs/ops" ]]; then
        rm -f "${ROOT}/docs/ops"
      elif [[ -d "${ROOT}/docs/ops" ]] && [[ ! -f "${ROOT}/docs/ops/STATUS.md" ]]; then
        rmdir "${ROOT}/docs/ops" 2>/dev/null || rm -rf "${ROOT}/docs/ops"
      fi
      if [[ ! -e "${ROOT}/docs/ops" ]]; then
        ln -sfn "${cand}" "${ROOT}/docs/ops"
        echo "Linked docs/ops → ${cand}"
      elif [[ ! -f "${ROOT}/docs/ops/STATUS.md" ]]; then
        # Empty dir or broken submodule — force link
        rm -rf "${ROOT}/docs/ops"
        ln -sfn "${cand}" "${ROOT}/docs/ops"
        echo "Replaced empty docs/ops → ${cand}"
      else
        echo "docs/ops already present ($(ls "${ROOT}/docs/ops/STATUS.md" 2>/dev/null || echo no-STATUS))"
      fi
      return 0
    fi
  done
  echo "WARN: mcp-watchdog-ops not found beside this repo."
  echo "      Create a multi-repo Cloud Environment with both:"
  echo "      vaibhav11123/mcp-watchdog + vaibhav11123/mcp-watchdog-ops"
  echo "      Fallback path if present: /agent/repos/mcp-watchdog-ops/STATUS.md"
  return 0
}

# Pinned claude/codex/gemini from reports/effective-access/x3/pins/hosts, so
# M016's binary_present predicates pass on a fresh VM. /usr/local/bin is on PATH
# for every shell; only missing entries or our own links there are replaced.
provision_host_clis() {
  local root="${XDG_DATA_HOME:-${HOME}/.local/share}/mcp-watchdog/host-clis"
  if ! npx tsx scripts/provision-host-clis.ts --root "${root}"; then
    echo "WARN: pinned host CLIs not provisioned; M016 binary checks will fail on this VM."
    return 0
  fi
  [[ -d "${root}/bin" ]] || return 0
  local sudo_cmd=""
  [[ -w /usr/local/bin ]] || sudo_cmd="sudo -n"
  local name src dest
  for name in claude codex gemini; do
    src="${root}/bin/${name}"
    dest="/usr/local/bin/${name}"
    if [[ -e "${dest}" || -L "${dest}" ]] && [[ "$(readlink "${dest}" || true)" != "${src}" ]]; then
      echo "WARN: ${dest} is not a pinned host CLI link; leaving it"
    elif ! ${sudo_cmd} ln -sfn "${src}" "${dest}"; then
      echo "WARN: could not link ${dest}; add ${root}/bin to PATH"
    fi
    if [[ "$(realpath "$(command -v "${name}" || echo none)" 2>/dev/null)" != "$(realpath "${src}")" ]]; then
      echo "WARN: ${name} on PATH is not the pinned binary"
    fi
  done
}

link_ops
npm ci
npm run compile
npm run build
provision_host_clis
echo "Cloud install done. Ops STATUS: $(test -f docs/ops/STATUS.md && echo OK || echo MISSING — try /agent/repos/mcp-watchdog-ops/STATUS.md)"
