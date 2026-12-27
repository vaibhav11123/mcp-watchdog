/**
 * Design tokens for the generated report pages: palette, status roles, type
 * and the base stylesheet. Every report page (the effective-access console
 * today) starts from TOKENS_CSS and colours status only through the four
 * roles, so a new view reads the same as the existing ones.
 */

import { esc } from './html';

export const PALETTE = {
  graphite: '#111827',
  paper: '#F5F5F0',
  crimson: '#B42336',
  verdigris: '#237A57',
  amber: '#B58020',
  violet: '#6B4FA8',
  cobalt: '#3659B8',
} as const;

export type StatusRole = 'verified' | 'changed' | 'failed' | 'unknown';

/**
 * `fg`/`bg` are for paper, `dark` for graphite surfaces. Cobalt stays reserved
 * for evidence links, so no role uses it.
 */
export const STATUS_ROLES: Readonly<
  Record<
    StatusRole,
    { label: string; palette: keyof typeof PALETTE; fg: string; bg: string; dark: string }
  >
> = {
  verified: {
    label: 'Verified',
    palette: 'verdigris',
    fg: '#237A57',
    bg: '#dfeee6',
    dark: '#6cc79f',
  },
  changed: { label: 'Changed', palette: 'violet', fg: '#6B4FA8', bg: '#ebe5f5', dark: '#b9a4ec' },
  failed: { label: 'Failed', palette: 'crimson', fg: '#B42336', bg: '#f5e1e3', dark: '#f08a97' },
  unknown: { label: 'Unknown', palette: 'amber', fg: '#B58020', bg: '#f4ead2', dark: '#e3b562' },
};

export const ROLE_ORDER: readonly StatusRole[] = ['verified', 'changed', 'failed', 'unknown'];

const roleVars = ROLE_ORDER.map((r) => {
  const s = STATUS_ROLES[r];
  return `--${r}:${s.fg};--${r}-bg:${s.bg};--${r}-dk:${s.dark}`;
}).join(';');

const roleRules = ROLE_ORDER.map(
  (r) =>
    `.tag.${r}{color:var(--${r});background:var(--${r}-bg)}.t-${r}{color:var(--${r})}.sw-${r}{background:var(--${r})}`,
).join('\n');

export const TOKENS_CSS = `
:root{--graphite:${PALETTE.graphite};--graphite2:#1b2333;--graphite3:#273145;--paper:${PALETTE.paper};--panel:#FBFBF8;--ink:#111827;--ink2:#374151;--muted:#5b6270;--line:#dad9d0;--line2:#e7e6de;--cobalt:${PALETTE.cobalt};--cobalt-dk:#93abef;--c-text:#e5e7eb;--c-muted:#9aa3b2;${roleVars};--sans:Inter,"Inter Variable",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*{box-sizing:border-box}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 var(--sans);font-feature-settings:"cv11","ss01"}
a{color:var(--cobalt);text-underline-offset:2px}
code,pre,.mono{font-family:var(--mono);font-size:13px}
p code{font-size:.85em}
h1,h2,h3{font-weight:650;letter-spacing:-.012em}
p{margin:0 0 14px}
.prose{max-width:36em}
:focus-visible{outline:3px solid var(--cobalt);outline-offset:2px}
.tag{display:inline-block;font-size:12px;font-weight:600;padding:0 6px;border-radius:3px;line-height:20px;white-space:nowrap}
.tag.plain{color:var(--ink2);background:var(--line2)}
${roleRules}
.roles{display:flex;gap:14px;flex-wrap:wrap;font-size:13px;color:var(--ink2);margin:8px 0 0}
.roles span{display:inline-flex;align-items:center;gap:6px}
.roles i{display:inline-block;width:12px;height:12px;border-radius:2px}
kbd{font:600 11.5px var(--mono);border:1px solid var(--line);border-radius:3px;padding:0 5px}
`;

export function roleTag(role: StatusRole | null, text: string): string {
  return `<span class="tag ${role ?? 'plain'}">${esc(text)}</span>`;
}

/** A legend naming what each role means on this view. */
export function roleLegend(meanings: Partial<Record<StatusRole, string>>, attrs = ''): string {
  const items = ROLE_ORDER.filter((r) => meanings[r])
    .map(
      (r) =>
        `<span><i class="sw-${r}"></i><b>${esc(STATUS_ROLES[r].label)}</b> ${esc(meanings[r]!)}</span>`,
    )
    .join('');
  return `<div class="roles"${attrs}>${items}</div>`;
}
