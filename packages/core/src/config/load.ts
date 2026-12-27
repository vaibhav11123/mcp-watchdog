import * as fs from 'fs';
import * as os from 'os';
import { scrubCredentials } from '../redact/credentials';
import { redactArgs } from '../wiretap/redact';
import { expandWorkspaceVars, normalizeServerEntry, watchdogLayers } from './entry';
import type { McpServerConfig } from './entry';
import { expandPosixVars, unresolvedPlaceholders } from './expand';
import { HOST_SPECS, type AdaptedEntry, type HostSpec, type LayerSpec } from './hosts';
import { parseJsonc } from './jsonc';
import { samePath } from './paths';
import { parseToml } from './toml';
import {
  LAYER_PRECEDENCE,
  MCP_HOSTS,
  type ConfigFileSummary,
  type ConfigSourceRef,
  type DiscoveryResult,
  type HostConfigResult,
  type LoadedServer,
  type LoaderContext,
  type McpHostId,
  type ServerDisplay,
  type SkippedConfig,
  type UnreadableConfig,
} from './types';

type ReadOutcome =
  | { kind: 'missing' }
  | { kind: 'parsed'; doc: unknown }
  | {
      kind: 'unreadable';
      reason: UnreadableConfig['reason'];
      code?: string;
      line?: number;
      column?: number;
    };

export function loaderContextFromProcess(cwd: string = process.cwd()): LoaderContext {
  return { cwd, home: os.homedir(), platform: process.platform, env: process.env };
}

function readConfig(
  filePath: string,
  format: LayerSpec['format'],
  ctx: LoaderContext,
): ReadOutcome {
  let text: string;
  try {
    text = ctx.readFile ? ctx.readFile(filePath) : fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    return { kind: 'unreadable', reason: 'read_error', code: code ?? 'UNKNOWN' };
  }
  if (format === 'toml') {
    const parsed = parseToml(text);
    return parsed.ok
      ? { kind: 'parsed', doc: parsed.value }
      : { kind: 'unreadable', reason: 'syntax', line: parsed.line };
  }
  const parsed = parseJsonc(text);
  if (parsed.ok) return { kind: 'parsed', doc: parsed.value };
  return { kind: 'unreadable', reason: parsed.reason, line: parsed.line, column: parsed.column };
}

function refOf(host: McpHostId, spec: LayerSpec, ctx: LoaderContext): ConfigSourceRef {
  return { host, layer: spec.layer, scope: spec.scope, path: spec.path(ctx), label: spec.label };
}

/** Command and URL as written in the file, before any env value was expanded into them. */
function displayOf(normalized: McpServerConfig, adapted: AdaptedEntry): ServerDisplay {
  const layers = watchdogLayers(adapted.entry).layers.map((l) => l.kind);
  const display: ServerDisplay = { envNames: [], headerNames: [] };
  if (normalized.type === 'stdio') {
    display.command = scrubCredentials(normalized.command);
    if (normalized.args?.length) {
      display.args = redactArgs(normalized.args.map(String), []).map(scrubCredentials);
    }
    display.envNames = Object.keys(normalized.env ?? {}).sort();
  } else {
    display.url = scrubCredentials(
      normalized.url.replace(/[?#].*$/s, '').replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1'),
    );
    display.headerNames = Object.keys(normalized.headers ?? {}).sort();
  }
  if (layers.length) display.watchdogLayers = layers;
  return display;
}

function expandConfig(
  normalized: McpServerConfig,
  spec: LayerSpec,
  ctx: LoaderContext,
  warnings: string[],
): McpServerConfig {
  let cfg = normalized;
  if (spec.format === 'json') {
    cfg = expandWorkspaceVars(cfg, { workspaceRoot: ctx.cwd, userHome: ctx.home, env: ctx.env });
  }
  if (spec.posix) {
    const missing = new Set<string>();
    cfg = expandPosixVars(cfg, ctx.env, spec.posix(ctx), missing);
    for (const name of missing) warnings.push(`missing_env:${name}`);
  }
  const left = unresolvedPlaceholders(cfg);
  for (const name of left.env) warnings.push(`missing_env:${name}`);
  for (const id of left.inputs) warnings.push(`needs_input:${id}`);
  return cfg;
}

function makeServer(
  name: string,
  ref: ConfigSourceRef,
  config: McpServerConfig,
  display: ServerDisplay,
  disabled: boolean,
  warnings: string[],
): LoadedServer {
  const server: Omit<LoadedServer, 'config'> = {
    name,
    ...ref,
    transport: config.type,
    display,
    disabled,
    warnings: [...new Set(warnings)],
    shadowed: [],
  };
  return Object.defineProperty(server, 'config', {
    value: config,
    enumerable: false,
    writable: false,
  }) as LoadedServer;
}

function loadWithSpec(spec: HostSpec, ctx: LoaderContext): HostConfigResult {
  const { host } = spec;
  const cache = new Map<string, ReadOutcome>();
  const read = (layer: LayerSpec): ReadOutcome => {
    const p = layer.path(ctx);
    let outcome = cache.get(p);
    if (!outcome) {
      outcome = readConfig(p, layer.format, ctx);
      cache.set(p, outcome);
    }
    return outcome;
  };
  const docOf = (layer: LayerSpec): unknown => {
    const outcome = read(layer);
    return outcome.kind === 'parsed' ? outcome.doc : undefined;
  };

  const userPaths = spec.layers.filter((l) => l.layer === 'user').map((l) => l.path(ctx));
  const files: ConfigFileSummary[] = [];
  const unreadable: UnreadableConfig[] = [];
  const skipped: SkippedConfig[] = [];
  const reported = new Set<string>();
  const candidates = new Map<string, LoadedServer[]>();

  for (const layer of spec.layers) {
    const ref = refOf(host, layer, ctx);
    const outcome = read(layer);
    if (outcome.kind === 'missing') continue;
    if (layer.layer === 'project' && userPaths.some((u) => samePath(u, ref.path, ctx.platform))) {
      skipped.push({ ...ref, reason: 'same_file_as_user' });
      continue;
    }
    if (outcome.kind === 'unreadable') {
      if (!reported.has(ref.path)) {
        reported.add(ref.path);
        unreadable.push({
          ...ref,
          reason: outcome.reason,
          code: outcome.code,
          line: outcome.line,
          column: outcome.column,
        });
      }
      continue;
    }
    const gated = layer.gate?.(ctx, docOf);
    if (gated) {
      skipped.push({ ...ref, reason: gated });
      continue;
    }
    const entries = layer.entries(outcome.doc, ctx);
    if (entries === 'absent') continue;
    if (entries === 'invalid_shape') {
      unreadable.push({ ...ref, reason: 'invalid_shape' });
      continue;
    }
    files.push({ ...ref, serverCount: Object.keys(entries).length });
    const isDisabled = spec.disabledBy?.(ctx, docOf, layer) ?? (() => false);

    for (const [name, raw] of Object.entries(entries)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        skipped.push({ ...ref, name, reason: 'invalid_entry' });
        continue;
      }
      const adapted = spec.adapt(raw as Record<string, unknown>, ctx);
      if ('skip' in adapted) {
        skipped.push({ ...ref, name, reason: adapted.skip, detail: adapted.detail });
        continue;
      }
      const normalized = normalizeServerEntry(adapted.entry);
      if (!normalized) {
        skipped.push({ ...ref, name, reason: 'invalid_entry' });
        continue;
      }
      const warnings = [...adapted.warnings];
      const config = expandConfig(normalized, layer, ctx, warnings);
      const server = makeServer(
        name,
        ref,
        config,
        displayOf(normalized, adapted),
        adapted.disabled || isDisabled(name),
        warnings,
      );
      const list = candidates.get(name) ?? [];
      list.push(server);
      candidates.set(name, list);
    }
  }

  const servers: LoadedServer[] = [];
  for (const list of candidates.values()) {
    const winner = list[list.length - 1]!;
    winner.shadowed = list
      .slice(0, -1)
      .reverse()
      .map(({ host: h, layer, scope, path, label }) => ({ host: h, layer, scope, path, label }));
    servers.push(winner);
  }
  servers.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const kinds = new Set(spec.layers.map((l) => l.layer));
  return {
    host,
    precedence: LAYER_PRECEDENCE.filter((k) => kinds.has(k)),
    searched: spec.layers.map((l) => refOf(host, l, ctx)),
    files,
    servers,
    unreadable,
    skipped,
  };
}

/** Every MCP server one host would load for `ctx.cwd`, with the layer that won each name. */
export function loadHostConfig(host: McpHostId, ctx: LoaderContext): HostConfigResult {
  return loadWithSpec(HOST_SPECS[host], ctx);
}

/** Loads every host; `detected` lists the ones with a config file on disk. */
export function discoverMcpConfigs(
  ctx: LoaderContext,
  hosts: readonly McpHostId[] = MCP_HOSTS,
): DiscoveryResult {
  const results = hosts.map((h) => loadHostConfig(h, ctx));
  return {
    detected: results
      .filter((r) => r.files.length || r.unreadable.length || r.skipped.some((s) => !s.name))
      .map((r) => r.host),
    hosts: results,
  };
}

export function isMcpHostId(value: string): value is McpHostId {
  return (MCP_HOSTS as readonly string[]).includes(value);
}
