/**
 * Full multi-client live differential matrix (ToolExposureSurface=direct).
 * Runs ONLY real installed client binaries + official TS SDK + MCP Conformance
 * (never substitutes fixture controls for real client findings).
 */

import path from 'node:path';
import {
  resolveClaudeBinary,
  runClaudeCodeScenario,
  type ClaudeScenarioResult,
} from '../adapters/claudeCode';
import {
  resolveCodexBinary,
  runCodexModelScenario,
  type CodexModelScenarioResult,
} from '../adapters/codex';
import {
  resolveGeminiBinary,
  runGeminiCliScenario,
  type GeminiScenarioResult,
} from '../adapters/geminiCli';
import {
  runLiveAllClassesStdioMatrix,
  runTsSdkScenarioB,
  type ConformanceBaselineReport,
  type LiveAllClassesStdioReport,
  type TsSdkRaceResult,
} from '../adapters/tsSdkClient';
import { runEqualBudgetBakeoff, type EqualBudgetBakeoffReport } from './bakeoff';
import { runFourWayMitigationCheck, type FourWayMitigationReport } from './fourWayMitigation';

export interface LiveDifferentialEntry {
  target: string;
  client: string;
  version: string;
  scenario: string;
  configNote: string;
  guardMode: 'none' | 'off' | 'on';
  observationMethod: string;
  observedModelFacing: boolean;
  turn1Tools: string[];
  turn2Tools: string[];
  toolsListRpcCount: number;
  gammaInvokedLive?: boolean;
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  classification: string;
  note?: string;
}

export interface LiveFourWayClientResult {
  clientTarget: string;
  scenario: 'B';
  baselineGuardOff: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  mitigatedGuardOn: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  ablationGuardRemoved: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  fourWayPassed: boolean;
  gammaInvokedLive?: boolean;
  turn2ToolsOff: string[];
  turn2ToolsOn: string[];
  turn2ToolsRemoved: string[];
}

export interface LiveGammaInvocationCheck {
  clientTarget: string;
  scenario: string;
  guardMode: 'on' | 'none';
  gammaExposedTurn2: boolean;
  gammaInvokedLive: boolean;
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
}

export interface LiveDifferentialReport {
  generatedAtIso: string;
  watchdog_cwd: string;
  os: string;
  binariesDetected: {
    codexCurrent: string | null;
    codexHistorical: string | null;
    claudeCode: string | null;
    geminiCli: string | null;
  };
  matrix: LiveDifferentialEntry[];
  liveFourWayMitigation: LiveFourWayClientResult[];
  liveGammaInvocations: LiveGammaInvocationCheck[];
  liveAllClassesStdio: LiveAllClassesStdioReport;
  sdkFourWay: FourWayMitigationReport;
  conformance: ConformanceBaselineReport;
  bakeoff: EqualBudgetBakeoffReport;
  rawResults: {
    codex: CodexModelScenarioResult[];
    claude: ClaudeScenarioResult[];
    gemini: GeminiScenarioResult[];
    sdk: TsSdkRaceResult[];
  };
}

export async function runLiveDifferentialSuite(opts?: {
  repoRoot?: string;
  bakeoffBudget?: number;
}): Promise<LiveDifferentialReport> {
  const repoRoot = opts?.repoRoot ?? process.cwd();
  const codexCurBin = await resolveCodexBinary(
    path.join(repoRoot, '.tools/codex-pin/node_modules/@openai/codex/bin/codex.js'),
  );
  const codexHistBin = await resolveCodexBinary(
    path.join(repoRoot, '.tools/codex-pin-hist/node_modules/@openai/codex/bin/codex.js'),
  );
  const claudeBin = await resolveClaudeBinary();
  const geminiBin = await resolveGeminiBinary(undefined, repoRoot);

  const codexResults: CodexModelScenarioResult[] = [];
  const claudeResults: ClaudeScenarioResult[] = [];
  const geminiResults: GeminiScenarioResult[] = [];
  const sdkResults: TsSdkRaceResult[] = [];
  const matrix: LiveDifferentialEntry[] = [];
  const liveFourWayMitigation: LiveFourWayClientResult[] = [];
  const liveGammaInvocations: LiveGammaInvocationCheck[] = [];

  // 1. Codex historical 0.153.4 (Scenario B model-facing + status)
  if (codexHistBin) {
    const r = await runCodexModelScenario({
      codexBin: codexHistBin.path,
      scenario: 'B',
      enableListChangedFlag: false,
      repoRoot,
      seed: 1,
    });
    codexResults.push(r);
    matrix.push({
      target: `codex@${r.versionText} (default)`,
      client: 'codex',
      version: r.versionText,
      scenario: 'B',
      configNote: 'historical pin, default config',
      guardMode: r.guardMode,
      observationMethod: r.observationMethod,
      observedModelFacing: r.observedModelFacing,
      turn1Tools: r.turn1ModelTools,
      turn2Tools: r.turn2ModelTools,
      toolsListRpcCount: r.toolsListRpcCount,
      verdict: r.verdict,
      classification: r.classification,
      note: `status=[${r.statusCatalogTools.join(',')}]`,
    });
  }

  // 2. Codex current 0.174.0 DEFAULT + --enable mcp_tool_list_changed (B, C)
  if (codexCurBin) {
    const rDefB = await runCodexModelScenario({
      codexBin: codexCurBin.path,
      scenario: 'B',
      enableListChangedFlag: false,
      repoRoot,
      seed: 1,
    });
    codexResults.push(rDefB);
    matrix.push({
      target: `codex@${rDefB.versionText} (DEFAULT no flag)`,
      client: 'codex',
      version: rDefB.versionText,
      scenario: 'B',
      configNote: 'default out-of-the-box config (mcp_tool_list_changed off)',
      guardMode: rDefB.guardMode,
      observationMethod: rDefB.observationMethod,
      observedModelFacing: rDefB.observedModelFacing,
      turn1Tools: rDefB.turn1ModelTools,
      turn2Tools: rDefB.turn2ModelTools,
      toolsListRpcCount: rDefB.toolsListRpcCount,
      verdict: rDefB.verdict,
      classification: rDefB.classification,
      note: `status=[${rDefB.statusCatalogTools.join(',')}]`,
    });

    // Live 4-way Watchdog Guard check on Codex 0.174.0 DEFAULT Scenario B (including live tools/call gamma!)
    const rDefGuardOn = await runCodexModelScenario({
      codexBin: codexCurBin.path,
      scenario: 'B',
      enableListChangedFlag: false,
      guardMode: 'on',
      invokeGamma: true,
      repoRoot,
      seed: 1,
    });
    const rDefGuardRemoved = await runCodexModelScenario({
      codexBin: codexCurBin.path,
      scenario: 'B',
      enableListChangedFlag: false,
      guardMode: 'off',
      repoRoot,
      seed: 1,
    });
    codexResults.push(rDefGuardOn, rDefGuardRemoved);
    liveFourWayMitigation.push({
      clientTarget: `codex@${rDefB.versionText} (DEFAULT)`,
      scenario: 'B',
      baselineGuardOff: rDefB.verdict,
      mitigatedGuardOn: rDefGuardOn.verdict,
      ablationGuardRemoved: rDefGuardRemoved.verdict,
      fourWayPassed:
        rDefB.verdict === 'FAIL' &&
        rDefGuardOn.verdict === 'PASS' &&
        rDefGuardRemoved.verdict === 'FAIL',
      gammaInvokedLive: rDefGuardOn.gammaInvokedLive,
      turn2ToolsOff: rDefB.turn2ModelTools,
      turn2ToolsOn: rDefGuardOn.turn2ModelTools,
      turn2ToolsRemoved: rDefGuardRemoved.turn2ModelTools,
    });
    liveGammaInvocations.push({
      clientTarget: `codex@${rDefB.versionText} (DEFAULT + Guard ON)`,
      scenario: 'B',
      guardMode: 'on',
      gammaExposedTurn2: rDefGuardOn.gammaInModelTurn2,
      gammaInvokedLive: rDefGuardOn.gammaInvokedLive,
      verdict: rDefGuardOn.verdict,
    });

    for (const sc of ['B', 'C', 'D'] as const) {
      const rFlag = await runCodexModelScenario({
        codexBin: codexCurBin.path,
        scenario: sc,
        enableListChangedFlag: true,
        repoRoot,
        seed: 1,
      });
      codexResults.push(rFlag);
      matrix.push({
        target: `codex@${rFlag.versionText} (--enable mcp_tool_list_changed)`,
        client: 'codex',
        version: rFlag.versionText,
        scenario: sc,
        configNote: '--enable mcp_tool_list_changed',
        guardMode: rFlag.guardMode,
        observationMethod: rFlag.observationMethod,
        observedModelFacing: rFlag.observedModelFacing,
        turn1Tools: rFlag.turn1ModelTools,
        turn2Tools: rFlag.turn2ModelTools,
        toolsListRpcCount: rFlag.toolsListRpcCount,
        verdict: rFlag.verdict,
        classification: rFlag.classification,
        note: `status=[${rFlag.statusCatalogTools.join(',')}]`,
      });
    }

    // Zero-regression & Scenario D Guard ON checks on Codex --enable mcp_tool_list_changed
    for (const sc of ['B', 'D'] as const) {
      const rFlagGuardOn = await runCodexModelScenario({
        codexBin: codexCurBin.path,
        scenario: sc,
        enableListChangedFlag: true,
        guardMode: 'on',
        repoRoot,
        seed: 1,
      });
      codexResults.push(rFlagGuardOn);
      matrix.push({
        target: `codex@${rFlagGuardOn.versionText} (--enable + Guard ON)`,
        client: 'codex',
        version: rFlagGuardOn.versionText,
        scenario: sc,
        configNote:
          sc === 'D'
            ? 'compliant flag + Watchdog Guard ON (Scenario D)'
            : 'compliant flag + Watchdog Guard ON (zero-regression check)',
        guardMode: rFlagGuardOn.guardMode,
        observationMethod: rFlagGuardOn.observationMethod,
        observedModelFacing: rFlagGuardOn.observedModelFacing,
        turn1Tools: rFlagGuardOn.turn1ModelTools,
        turn2Tools: rFlagGuardOn.turn2ModelTools,
        toolsListRpcCount: rFlagGuardOn.toolsListRpcCount,
        verdict: rFlagGuardOn.verdict,
        classification: rFlagGuardOn.classification,
        note: `status=[${rFlagGuardOn.statusCatalogTools.join(',')}]`,
      });
    }
  }

  // 3. Claude Code 2.1.139 (Scenarios B, C, mid_tool_use + 4-way Scenario B Guard check)
  if (claudeBin) {
    for (const sc of ['B', 'C', 'mid_tool_use'] as const) {
      const rCl = await runClaudeCodeScenario({
        claudeBin: claudeBin.path,
        scenario: sc,
        repoRoot,
        seed: 1,
      });
      claudeResults.push(rCl);
      matrix.push({
        target: `claude-code@${rCl.versionText} (--print stream-json)`,
        client: 'claude-code',
        version: rCl.versionText,
        scenario: sc,
        configNote: 'headless --print --input-format stream-json',
        guardMode: rCl.guardMode,
        observationMethod: rCl.observationMethod,
        observedModelFacing: rCl.observedModelFacing,
        turn1Tools: rCl.turn1ModelTools,
        turn2Tools: rCl.turn2ModelTools,
        toolsListRpcCount: rCl.toolsListRpcCount,
        verdict: rCl.verdict,
        classification: rCl.classification ?? 'inconclusive',
        note: `systemInit=[${(rCl.systemInitTools[0] ?? []).join(',')}]`,
      });
    }

    const rClB = claudeResults.find((x) => x.scenario === 'B')!;
    const rClGuardOn = await runClaudeCodeScenario({
      claudeBin: claudeBin.path,
      scenario: 'B',
      guardMode: 'on',
      invokeGamma: true,
      repoRoot,
      seed: 1,
    });
    const rClGuardRemoved = await runClaudeCodeScenario({
      claudeBin: claudeBin.path,
      scenario: 'B',
      guardMode: 'off',
      repoRoot,
      seed: 1,
    });
    claudeResults.push(rClGuardOn, rClGuardRemoved);
    liveFourWayMitigation.push({
      clientTarget: `claude-code@${rClB.versionText} (--print stream-json)`,
      scenario: 'B',
      baselineGuardOff: rClB.verdict,
      mitigatedGuardOn: rClGuardOn.verdict,
      ablationGuardRemoved: rClGuardRemoved.verdict,
      fourWayPassed:
        rClB.verdict === 'FAIL' &&
        rClGuardOn.verdict === 'PASS' &&
        rClGuardRemoved.verdict === 'FAIL',
      gammaInvokedLive: rClGuardOn.gammaInvokedLive,
      turn2ToolsOff: rClB.turn2ModelTools,
      turn2ToolsOn: rClGuardOn.turn2ModelTools,
      turn2ToolsRemoved: rClGuardRemoved.turn2ModelTools,
    });
    liveGammaInvocations.push({
      clientTarget: `claude-code@${rClB.versionText} (Guard ON)`,
      scenario: 'B',
      guardMode: 'on',
      gammaExposedTurn2: rClGuardOn.gammaInModelTurn2,
      gammaInvokedLive: rClGuardOn.gammaInvokedLive,
      verdict: rClGuardOn.verdict,
    });
  }

  // 4. Google Gemini CLI 0.72.0 (Scenarios B, C, D + Guard ON zero-regression & live gamma invocation)
  if (geminiBin) {
    for (const sc of ['B', 'C', 'D'] as const) {
      const rGem = await runGeminiCliScenario({
        geminiBin: geminiBin.path,
        scenario: sc,
        repoRoot,
        seed: 1,
      });
      geminiResults.push(rGem);
      matrix.push({
        target: `gemini-cli@${rGem.versionText}`,
        client: 'gemini-cli',
        version: rGem.versionText,
        scenario: sc,
        configNote: 'isolated HOME, functionDeclarations capture',
        guardMode: rGem.guardMode,
        observationMethod: rGem.observationMethod,
        observedModelFacing: rGem.observedModelFacing,
        turn1Tools: rGem.turn1ModelTools,
        turn2Tools: rGem.turn2ModelTools,
        toolsListRpcCount: rGem.toolsListRpcCount,
        verdict: rGem.verdict,
        classification: rGem.classification,
      });
    }

    for (const sc of ['B', 'C', 'D'] as const) {
      const rGemGuardOn = await runGeminiCliScenario({
        geminiBin: geminiBin.path,
        scenario: sc,
        guardMode: 'on',
        invokeGamma: sc === 'C',
        repoRoot,
        seed: 1,
      });
      geminiResults.push(rGemGuardOn);
      matrix.push({
        target: `gemini-cli@${rGemGuardOn.versionText} (Guard ON)`,
        client: 'gemini-cli',
        version: rGemGuardOn.versionText,
        scenario: sc,
        configNote:
          sc === 'C'
            ? 'Watchdog Guard ON + live tools/call gamma round-trip'
            : 'Watchdog Guard ON (zero-regression check)',
        guardMode: rGemGuardOn.guardMode,
        observationMethod: rGemGuardOn.observationMethod,
        observedModelFacing: rGemGuardOn.observedModelFacing,
        turn1Tools: rGemGuardOn.turn1ModelTools,
        turn2Tools: rGemGuardOn.turn2ModelTools,
        toolsListRpcCount: rGemGuardOn.toolsListRpcCount,
        gammaInvokedLive: rGemGuardOn.gammaInvokedLive,
        verdict: rGemGuardOn.verdict,
        classification: rGemGuardOn.classification,
      });
      if (sc === 'C') {
        liveGammaInvocations.push({
          clientTarget: `gemini-cli@${rGemGuardOn.versionText} (Guard ON)`,
          scenario: 'C',
          guardMode: 'on',
          gammaExposedTurn2: rGemGuardOn.gammaInModelTurn2,
          gammaInvokedLive: rGemGuardOn.gammaInvokedLive,
          verdict: rGemGuardOn.verdict,
        });
      }
    }
  }

  // 5. Official TS SDK (guard off vs on) + Equal-budget bake-off (incl. live conformance)
  const sdkOff = await runTsSdkScenarioB({ guardMode: 'off', repoRoot });
  const sdkOn = await runTsSdkScenarioB({ guardMode: 'on', repoRoot });
  sdkResults.push(sdkOff, sdkOn);
  matrix.push(
    {
      target: `ts-sdk@${sdkOff.sdkVersion} (naive caller)`,
      client: 'official-ts-sdk',
      version: sdkOff.sdkVersion,
      scenario: 'B',
      configNote: 'guard=off (naive listTools)',
      guardMode: 'off',
      observationMethod: 'sdk_stdio_catalog',
      observedModelFacing: true,
      turn1Tools: sdkOff.initialResponseTools,
      turn2Tools: sdkOff.finalCatalogTools,
      toolsListRpcCount: 2,
      verdict: sdkOff.verdict,
      classification:
        sdkOff.verdict === 'FAIL' ? 'implementation_defect' : 'target_behaved_correctly',
    },
    {
      target: `ts-sdk@${sdkOn.sdkVersion} (Watchdog Guard ON)`,
      client: 'official-ts-sdk',
      version: sdkOn.sdkVersion,
      scenario: 'B',
      configNote: 'Watchdog CatalogGuardProxy + GuardedCatalogClient',
      guardMode: 'on',
      observationMethod: 'sdk_stdio_catalog',
      observedModelFacing: true,
      turn1Tools: sdkOn.initialResponseTools,
      turn2Tools: sdkOn.finalCatalogTools,
      toolsListRpcCount: 2,
      verdict: sdkOn.verdict,
      classification: 'target_behaved_correctly',
    },
  );

  const liveAllClassesStdio = await runLiveAllClassesStdioMatrix(repoRoot);

  const bakeoff = await runEqualBudgetBakeoff({
    budgetExecs: opts?.bakeoffBudget ?? 250,
    seed: 92831,
    includeLiveConformance: true,
    repoRoot,
  });

  const discovered = Object.values(bakeoff.summaries).flatMap((s) => s.findings);
  const sdkFourWay = await runFourWayMitigationCheck({ discoveredFailures: discovered, repoRoot });

  return {
    generatedAtIso: new Date().toISOString(),
    watchdog_cwd: repoRoot,
    os: `${process.platform}/${process.arch}`,
    binariesDetected: {
      codexCurrent: codexCurBin?.versionText ?? null,
      codexHistorical: codexHistBin?.versionText ?? null,
      claudeCode: claudeBin?.versionText ?? null,
      geminiCli: geminiBin?.versionText ?? null,
    },
    matrix,
    liveFourWayMitigation,
    liveGammaInvocations,
    liveAllClassesStdio,
    sdkFourWay,
    conformance: bakeoff.conformanceBaseline,
    bakeoff,
    rawResults: {
      codex: codexResults,
      claude: claudeResults,
      gemini: geminiResults,
      sdk: sdkResults,
    },
  };
}
