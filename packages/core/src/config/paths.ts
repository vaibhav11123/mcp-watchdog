import * as path from 'path';
import type { LoaderContext } from './types';

/** Path helpers for the platform being described, not the one running the code. */
export function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Roaming AppData on Windows: `%APPDATA%` when set, else `<home>\AppData\Roaming`. */
export function windowsAppData(ctx: LoaderContext): string {
  return ctx.env.APPDATA || path.win32.join(ctx.home, 'AppData', 'Roaming');
}

/** Electron's per-user config root: what VS Code and Claude Desktop use for `User` data. */
export function appConfigDir(ctx: LoaderContext): string {
  const p = pathFor(ctx.platform);
  if (ctx.platform === 'darwin') return p.join(ctx.home, 'Library', 'Application Support');
  if (ctx.platform === 'win32') return windowsAppData(ctx);
  return ctx.env.XDG_CONFIG_HOME || p.join(ctx.home, '.config');
}

export function cursorUserPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(ctx.home, '.cursor', 'mcp.json');
}

export function cursorProjectPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(ctx.cwd, '.cursor', 'mcp.json');
}

export function vscodeUserPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(appConfigDir(ctx), 'Code', 'User', 'mcp.json');
}

export function vscodeProjectPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(ctx.cwd, '.vscode', 'mcp.json');
}

/** GitHub Copilot CLI user config; `COPILOT_HOME` replaces `~/.copilot`. */
export function copilotUserPath(ctx: LoaderContext): string {
  const p = pathFor(ctx.platform);
  return p.join(ctx.env.COPILOT_HOME || p.join(ctx.home, '.copilot'), 'mcp-config.json');
}

export function windsurfUserPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(ctx.home, '.codeium', 'windsurf', 'mcp_config.json');
}

/** `~/.claude.json`; `CLAUDE_CONFIG_DIR` moves it into that directory. */
export function claudeCodeUserPath(ctx: LoaderContext): string {
  const p = pathFor(ctx.platform);
  return p.join(ctx.env.CLAUDE_CONFIG_DIR || ctx.home, '.claude.json');
}

export function claudeCodeProjectPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(ctx.cwd, '.mcp.json');
}

export function claudeDesktopPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(appConfigDir(ctx), 'Claude', 'claude_desktop_config.json');
}

/** `~/.codex/config.toml`; `CODEX_HOME` replaces `~/.codex`. */
export function codexUserPath(ctx: LoaderContext): string {
  const p = pathFor(ctx.platform);
  return p.join(ctx.env.CODEX_HOME || p.join(ctx.home, '.codex'), 'config.toml');
}

export function codexProjectPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(ctx.cwd, '.codex', 'config.toml');
}

export function geminiUserPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(ctx.home, '.gemini', 'settings.json');
}

export function geminiProjectPath(ctx: LoaderContext): string {
  return pathFor(ctx.platform).join(ctx.cwd, '.gemini', 'settings.json');
}

/** Same file on disk, compared the way the platform compares paths. */
export function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const p = pathFor(platform);
  const na = p.normalize(a).replace(/[\\/]+$/, '');
  const nb = p.normalize(b).replace(/[\\/]+$/, '');
  return platform === 'win32' || platform === 'darwin'
    ? na.toLowerCase() === nb.toLowerCase()
    : na === nb;
}
