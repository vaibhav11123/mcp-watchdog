import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  emptyViewMessage,
  mergeConfigLayers,
  parseConfigFile,
  type McpConfig,
  type McpConfigResult,
  type McpConfigStatus,
  type McpServerConfig,
} from './config-core';

export type { McpConfig, McpConfigResult, McpConfigStatus, McpServerConfig };
export { emptyViewMessage };

/** Windows Roaming AppData: prefer %APPDATA% only for the real home directory. */
function winRoamingAppData(home: string): string {
  if (process.env.APPDATA && home === os.homedir()) {
    return process.env.APPDATA;
  }
  return path.join(home, 'AppData', 'Roaming');
}

/** VS Code user-profile MCP config (platform-specific). */
export function vscodeUserMcpPath(home = os.homedir(), platform = process.platform): string {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
  }
  if (platform === 'win32') {
    return path.join(winRoamingAppData(home), 'Code', 'User', 'mcp.json');
  }
  return path.join(home, '.config', 'Code', 'User', 'mcp.json');
}

/** Windsurf (Codeium) global MCP config. */
export function windsurfMcpPath(home = os.homedir()): string {
  return path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
}

/** Claude Code global config (`mcpServers` in ~/.claude.json). */
export function claudeCodeMcpPath(home = os.homedir()): string {
  return path.join(home, '.claude.json');
}

/** Claude Desktop user MCP config (`mcpServers`). */
export function claudeDesktopMcpPath(home = os.homedir(), platform = process.platform): string {
  if (platform === 'darwin') {
    return path.join(
      home,
      'Library',
      'Application Support',
      'Claude',
      'claude_desktop_config.json',
    );
  }
  if (platform === 'win32') {
    return path.join(winRoamingAppData(home), 'Claude', 'claude_desktop_config.json');
  }
  return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

function readConfigFile(
  filePath: string,
  label: string,
  workspaceRoot: string | undefined,
): { servers: Record<string, McpServerConfig>; label: string; path: string } | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = parseConfigFile(raw, workspaceRoot, {
      userHome: os.homedir(),
      env: process.env,
    });
    if (!parsed.ok) {
      if (parsed.error === 'syntax') {
        void vscode.window.showErrorMessage(`MCP Watchdog: invalid JSON in ${label}`);
      }
      return null;
    }
    return { servers: parsed.servers, label, path: filePath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Load MCP servers from editor config paths (later layers override earlier).
 *
 * Merge order (lowest → highest priority):
 * 1. VS Code user `mcp.json`
 * 2. Windsurf `~/.codeium/windsurf/mcp_config.json`
 * 3. Claude Code `~/.claude.json` (`mcpServers`)
 * 4. Claude Desktop `claude_desktop_config.json` (`mcpServers`)
 * 5. Cursor global `~/.cursor/mcp.json`
 * 6–N. For each workspace folder (in order): `.vscode/mcp.json` then `.cursor/mcp.json`
 *     (labels include the folder name, e.g. `app/.cursor/mcp.json`)
 *
 * Global layers expand `${workspaceFolder}` using the **first** folder only.
 * Each workspace layer expands using that folder’s path.
 * Same server name across folders: later folder wins.
 */
export interface ConfigSearchLocation {
  label: string;
  path: string;
  /** Folder `${workspaceFolder}` expands to for this layer. */
  root: string;
}

/** Every file loadMcpConfig reads, in merge order (lowest priority first). */
export function configSearchLocations(): ConfigSearchLocation[] {
  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  if (workspaceFolders.length === 0) return [];
  const home = os.homedir();
  const primaryRoot = workspaceFolders[0].uri.fsPath;
  const skipGlobal = process.env.MCP_WATCHDOG_WORKSPACE_ONLY === '1';
  const locations: ConfigSearchLocation[] = skipGlobal
    ? []
    : [
        { label: 'VS Code user mcp.json', path: vscodeUserMcpPath(home), root: primaryRoot },
        { label: 'Windsurf mcp_config.json', path: windsurfMcpPath(home), root: primaryRoot },
        {
          label: 'Claude Code (~/.claude.json)',
          path: claudeCodeMcpPath(home),
          root: primaryRoot,
        },
        {
          label: 'Claude Desktop (claude_desktop_config.json)',
          path: claudeDesktopMcpPath(home),
          root: primaryRoot,
        },
        {
          label: '~/.cursor/mcp.json',
          path: path.join(home, '.cursor', 'mcp.json'),
          root: primaryRoot,
        },
      ];
  for (const folder of workspaceFolders) {
    const root = folder.uri.fsPath;
    locations.push(
      {
        label: `${folder.name}/.vscode/mcp.json`,
        path: path.join(root, '.vscode', 'mcp.json'),
        root,
      },
      {
        label: `${folder.name}/.cursor/mcp.json`,
        path: path.join(root, '.cursor', 'mcp.json'),
        root,
      },
    );
  }
  return locations;
}

export function loadMcpConfig(): McpConfigResult {
  if (!vscode.workspace.workspaceFolders?.length) {
    return { status: { kind: 'no_workspace' }, config: null, origins: {} };
  }

  const layers = configSearchLocations().map((l) => readConfigFile(l.path, l.label, l.root));

  const anyFileFound = layers.some((l) => l !== null);
  if (!anyFileFound) {
    return { status: { kind: 'no_config' }, config: null, origins: {} };
  }

  const { merged, sources, origins } = mergeConfigLayers(layers);
  if (Object.keys(merged).length === 0) {
    return { status: { kind: 'empty_servers', sources }, config: { servers: {} }, origins };
  }

  return {
    status: { kind: 'ok', sources },
    config: { servers: merged },
    origins,
  };
}

/** @deprecated Use loadMcpConfig() */
export function readMcpConfig(): McpConfig | null {
  return loadMcpConfig().config;
}

function watchGlobalFile(filePath: string): vscode.FileSystemWatcher {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  if (fs.existsSync(dir)) {
    return vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(dir), base),
    );
  }
  return vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(
      vscode.Uri.file(os.homedir()),
      path.relative(os.homedir(), filePath),
    ),
  );
}

export function watchMcpConfig(onChange: () => void): vscode.Disposable {
  const watchers: vscode.FileSystemWatcher[] = [];
  const home = os.homedir();
  const skipGlobal = process.env.MCP_WATCHDOG_WORKSPACE_ONLY === '1';

  if (!skipGlobal) {
    watchers.push(
      watchGlobalFile(vscodeUserMcpPath(home)),
      watchGlobalFile(windsurfMcpPath(home)),
      watchGlobalFile(claudeCodeMcpPath(home)),
      watchGlobalFile(claudeDesktopMcpPath(home)),
    );

    const globalDir = path.join(home, '.cursor');
    if (fs.existsSync(globalDir)) {
      watchers.push(
        vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(vscode.Uri.file(globalDir), 'mcp.json'),
        ),
      );
    } else {
      watchers.push(
        vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(vscode.Uri.file(home), '.cursor/mcp.json'),
        ),
      );
    }
  }

  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (workspaceFolders?.length) {
    for (const folder of workspaceFolders) {
      watchers.push(
        vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(folder, '.vscode/mcp.json'),
        ),
        vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(folder, '.cursor/mcp.json'),
        ),
      );
    }
  }

  for (const watcher of watchers) {
    watcher.onDidChange(onChange);
    watcher.onDidCreate(onChange);
    watcher.onDidDelete(onChange);
  }

  return {
    dispose: () => {
      for (const w of watchers) w.dispose();
    },
  };
}
