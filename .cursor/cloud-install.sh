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

# Acyclic ships on npm as @acyclic-labs/plugin; the unscoped `acyclic` package and
# @acyclic-labs/cli are different tools. The tarball sha256 equals the
# acyclic-v0.1.5 GitHub release asset acyclic-plugin-npm.tgz; the binary sha256
# is the one `acyclic doctor` recorded on the measurement VM. The version must
# match M016's acyclic_binary_present in reports/swarm-study/factory/gates.json.
ACYCLIC_VERSION="0.1.5"
ACYCLIC_TGZ_URL="https://registry.npmjs.org/@acyclic-labs/plugin/-/plugin-${ACYCLIC_VERSION}.tgz"
ACYCLIC_TGZ_SHA256="b6d0008a85070fcdf06463b493b132ca04d8af63017e108886c62fc2273d0c2f"
ACYCLIC_BIN_SHA256_LINUX_X64_GNU="f6798c20bd7c7f1c003f17836a61fe610a22379c72c3c26deb08fc94e6b37429"

# Same ~/.local layout as the measurement VM, so `acyclic doctor` and
# qualify.ts see the same paths. Only a missing entry or our own link at
# /usr/local/bin/acyclic is replaced.
provision_acyclic() {
  local prefix="${HOME}/.local"
  local native="${prefix}/lib/node_modules/@acyclic-labs/plugin/bin/acyclic"
  local launcher="${prefix}/bin/acyclic"
  local dest="/usr/local/bin/acyclic"
  if [[ "$(uname -sm)" != "Linux x86_64" ]]; then
    echo "WARN: Acyclic ${ACYCLIC_VERSION} is pinned for linux-x64-gnu only; not provisioned."
    return 0
  fi
  if [[ "$(sha256sum "${native}" 2>/dev/null | cut -d' ' -f1)" != "${ACYCLIC_BIN_SHA256_LINUX_X64_GNU}" ]]; then
    local tmp
    tmp="$(mktemp -d)"
    if ! curl -fsSL --retry 3 -o "${tmp}/plugin.tgz" "${ACYCLIC_TGZ_URL}" \
      || ! echo "${ACYCLIC_TGZ_SHA256}  ${tmp}/plugin.tgz" | sha256sum -c --quiet \
      || ! npm install -g --prefix "${prefix}" --no-audit --no-fund --loglevel=error "${tmp}/plugin.tgz"; then
      rm -rf "${tmp}"
      echo "WARN: Acyclic ${ACYCLIC_VERSION} not provisioned; M016 acyclic_binary_present will fail on this VM."
      return 0
    fi
    rm -rf "${tmp}"
  fi
  if [[ "$(sha256sum "${native}" 2>/dev/null | cut -d' ' -f1)" != "${ACYCLIC_BIN_SHA256_LINUX_X64_GNU}" ]] \
    || [[ "$("${launcher}" --version 2>/dev/null)" != "acyclic ${ACYCLIC_VERSION}" ]]; then
    echo "WARN: ${launcher} does not match the Acyclic ${ACYCLIC_VERSION} pin; not linked."
    return 0
  fi
  local sudo_cmd=""
  [[ -w /usr/local/bin ]] || sudo_cmd="sudo -n"
  if [[ -e "${dest}" || -L "${dest}" ]] && [[ "$(readlink "${dest}" || true)" != "${launcher}" ]]; then
    echo "WARN: ${dest} is not the pinned Acyclic link; leaving it"
  elif ! ${sudo_cmd} ln -sfn "${launcher}" "${dest}"; then
    echo "WARN: could not link ${dest}; add ${prefix}/bin to PATH"
  fi
  if [[ "$(realpath "$(command -v acyclic || echo none)" 2>/dev/null)" != "$(realpath "${launcher}")" ]]; then
    echo "WARN: acyclic on PATH is not the pinned binary"
  fi
  echo "acyclic: ${ACYCLIC_VERSION} ${ACYCLIC_BIN_SHA256_LINUX_X64_GNU}"
}

link_ops
npm ci
npm run compile
npm run build
provision_host_clis
provision_acyclic
echo "Cloud install done. Ops STATUS: $(test -f docs/ops/STATUS.md && echo OK || echo MISSING — try /agent/repos/mcp-watchdog-ops/STATUS.md)"
