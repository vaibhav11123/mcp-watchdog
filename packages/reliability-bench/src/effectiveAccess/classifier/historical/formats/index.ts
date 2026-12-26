/**
 * Host transcript parsers. This directory is the only place in the classifier
 * that knows a host by name; everything else looks a parser up by the host
 * label a packet records and reads the neutral `ToolExchange` it returns.
 */

import type { TranscriptParser } from '../transcript';
import { parseClaudeStreamJson } from './claudeStreamJson';
import { parseCodexResponseItems } from './codexResponseItems';
import { parseGeminiContents } from './geminiContents';

const PARSERS: Readonly<Record<string, TranscriptParser>> = {
  claude: parseClaudeStreamJson,
  codex: parseCodexResponseItems,
  'gemini-cli': parseGeminiContents,
};

/** The parser for a packet's recorded host label, if one exists. */
export function transcriptParserFor(hostLabel: string): TranscriptParser | undefined {
  return Object.prototype.hasOwnProperty.call(PARSERS, hostLabel) ? PARSERS[hostLabel] : undefined;
}

export { parseClaudeStreamJson, parseCodexResponseItems, parseGeminiContents };
