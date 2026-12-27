/**
 * Fonts inlined into the investigation console, so the page stays one file
 * with no network requests. Read from pinned devDependencies; never shipped
 * with the extension. Importable without the vscode module.
 */

import fs from 'node:fs';
import { sri } from './evidence';

export interface InlineFont {
  readonly family: string;
  readonly weight: string;
  readonly package: string;
  readonly version: string;
  readonly file: string;
  readonly base64: string;
  readonly sri: string;
}

const FONTS: ReadonlyArray<{ family: string; weight: string; pkg: string; file: string }> = [
  {
    family: 'Inter',
    weight: '100 900',
    pkg: '@fontsource-variable/inter',
    file: 'files/inter-latin-wght-normal.woff2',
  },
  {
    family: 'IBM Plex Mono',
    weight: '400',
    pkg: '@fontsource/ibm-plex-mono',
    file: 'files/ibm-plex-mono-latin-400-normal.woff2',
  },
  {
    family: 'IBM Plex Mono',
    weight: '600',
    pkg: '@fontsource/ibm-plex-mono',
    file: 'files/ibm-plex-mono-latin-600-normal.woff2',
  },
];

export function loadFonts(): InlineFont[] {
  return FONTS.map((f) => {
    const bytes = fs.readFileSync(require.resolve(`${f.pkg}/${f.file}`));
    const meta = JSON.parse(fs.readFileSync(require.resolve(`${f.pkg}/package.json`), 'utf8')) as {
      version: string;
    };
    return {
      family: f.family,
      weight: f.weight,
      package: f.pkg,
      version: meta.version,
      file: f.file,
      base64: bytes.toString('base64'),
      sri: sri(bytes),
    };
  });
}

export function fontFaceCss(fonts: readonly InlineFont[]): string {
  return fonts
    .map(
      (f) =>
        `@font-face{font-family:"${f.family}";font-style:normal;font-weight:${f.weight};font-display:swap;src:url(data:font/woff2;base64,${f.base64}) format("woff2")}`,
    )
    .join('\n');
}
