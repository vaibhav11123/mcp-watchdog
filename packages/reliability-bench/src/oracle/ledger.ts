/**
 * Independent evidence ledger — observe, do not correct.
 * Protocol events are immutable. Host catalog commits are recorded as-is.
 * Assessment compares observed host state to independently computed expectation.
 */

export type EvidenceLayer = 'protocol' | 'execution' | 'external' | 'host' | 'resources';

export interface LedgerEvent {
  atMs: number;
  layer: EvidenceLayer;
  type: string;
  detail: Record<string, unknown>;
}

export interface CatalogSnapshot {
  toolNames: string[];
  completeness: 'complete' | 'partial' | 'unknown';
  source: 'server_truth' | 'client_cache' | 'watchdog_probe' | 'host_unknown';
}

export interface RaceObservation {
  serverRegisteredNewTool: boolean | 'inconclusive';
  notificationReachedClient: boolean | 'inconclusive';
  hostRequestedUpdatedCatalog: boolean | 'inconclusive';
  independentCatalogHasNewTool: boolean | 'inconclusive';
  clientFacingCatalogRefreshed: boolean | 'inconclusive';
  /** True when host committed a newer catalog then overwrote it with an older response. */
  staleOverwriteDetected: boolean | 'inconclusive';
  expectedHasNewTool: boolean | 'inconclusive';
  observedHasNewTool: boolean | 'inconclusive';
  suspectedFailure?: string;
  classification?:
    | 'protocol_violation'
    | 'implementation_defect'
    | 'interoperability_problem'
    | 'product_limitation'
    | 'inconclusive';
}

export interface HostCatalogCommit {
  atMs: number;
  tools: string[];
  reason: string;
  generation: number;
}

export class IndependentLedger {
  private readonly t0 = Date.now();
  readonly events: LedgerEvent[] = [];
  /** Append-only host catalog commits — never filtered. */
  readonly hostCatalogCommits: HostCatalogCommit[] = [];
  private serverTools = new Set<string>();
  private listChangedDelivered = 0;
  private clientListRequests = 0;
  private clientListInitiatedAfterNotify = 0;
  private notifySeen = false;
  private hostGeneration = 0;

  private push(layer: EvidenceLayer, type: string, detail: Record<string, unknown> = {}): void {
    this.events.push({ atMs: Date.now() - this.t0, layer, type, detail });
  }

  nowMs(): number {
    return Date.now() - this.t0;
  }

  hasSeenNotify(): boolean {
    return this.notifySeen;
  }

  setServerTools(names: string[]): void {
    this.serverTools = new Set(names);
    this.push('execution', 'server.catalog', { tools: [...this.serverTools].sort() });
  }

  registerServerTool(name: string): void {
    this.serverTools.add(name);
    this.push('execution', 'server.tool_registered', {
      name,
      tools: [...this.serverTools].sort(),
    });
  }

  recordListChangedDelivered(): void {
    this.listChangedDelivered += 1;
    this.notifySeen = true;
    this.push('protocol', 'notification.tools_list_changed', { count: this.listChangedDelivered });
  }

  /**
   * Record a tools/list response as protocol evidence only.
   * Does not update host catalog — hosts must call recordHostCatalogCommit.
   */
  recordClientListTools(toolNames: string[], initiatedAfterNotify: boolean): void {
    this.clientListRequests += 1;
    if (initiatedAfterNotify) this.clientListInitiatedAfterNotify += 1;
    this.push('protocol', 'client.tools_list.response', {
      requestN: this.clientListRequests,
      initiatedAfterNotify,
      tools: [...toolNames].sort(),
    });
  }

  /**
   * Record the catalog the host actually committed (observed state).
   * Oracle never suppresses stale overwrites — that is the defect under test.
   */
  recordHostCatalogCommit(toolNames: string[], reason: string): void {
    this.hostGeneration += 1;
    const tools = [...toolNames].sort();
    const commit: HostCatalogCommit = {
      atMs: this.nowMs(),
      tools,
      reason,
      generation: this.hostGeneration,
    };
    this.hostCatalogCommits.push(commit);
    this.push('host', 'host.catalog.commit', {
      generation: commit.generation,
      reason,
      tools,
    });
  }

  recordProtocol(type: string, detail: Record<string, unknown> = {}): void {
    this.push('protocol', type, detail);
  }

  serverSnapshot(): CatalogSnapshot {
    return {
      toolNames: [...this.serverTools].sort(),
      completeness: 'complete',
      source: 'server_truth',
    };
  }

  /** Last committed host catalog (observed), not a corrected view. */
  observedHostCatalog(): CatalogSnapshot {
    const last = this.hostCatalogCommits[this.hostCatalogCommits.length - 1];
    return {
      toolNames: last ? [...last.tools] : [],
      completeness: last ? 'complete' : 'unknown',
      source: 'client_cache',
    };
  }

  /**
   * Expected client-facing catalog after Scenario B when the host correctly
   * invalidates discovery on list_changed (refresh path).
   */
  expectedCatalogAfterRace(args: { newTool: string; hostRefreshesOnNotify: boolean }): {
    tools: string[];
    hasNewTool: boolean;
  } {
    const server = [...this.serverTools].sort();
    if (args.hostRefreshesOnNotify && this.listChangedDelivered > 0) {
      return { tools: server, hasNewTool: server.includes(args.newTool) };
    }
    // Stale / no-refresh host: expected to still miss the new tool after in-flight A.
    const without = server.filter((t) => t !== args.newTool);
    return { tools: without, hasNewTool: false };
  }

  assessCatalogRace(newTool: string, opts?: { hostRefreshesOnNotify?: boolean }): RaceObservation {
    const refreshes = opts?.hostRefreshesOnNotify === true;
    const hasServer = this.serverTools.has(newTool);
    const observed = this.observedHostCatalog().toolNames;
    const hasClient = observed.includes(newTool);
    const expected = this.expectedCatalogAfterRace({
      newTool,
      hostRefreshesOnNotify: refreshes,
    });

    const staleOverwrite =
      this.hostCatalogCommits.length === 0
        ? ('inconclusive' as const)
        : this.detectStaleOverwrite(newTool);

    const obs: RaceObservation = {
      serverRegisteredNewTool: hasServer,
      notificationReachedClient: this.listChangedDelivered > 0 ? true : 'inconclusive',
      hostRequestedUpdatedCatalog:
        this.listChangedDelivered > 0
          ? this.clientListInitiatedAfterNotify > 0
            ? true
            : false
          : 'inconclusive',
      independentCatalogHasNewTool: hasServer,
      clientFacingCatalogRefreshed:
        this.hostCatalogCommits.length === 0 ? 'inconclusive' : hasClient,
      staleOverwriteDetected: staleOverwrite,
      expectedHasNewTool: expected.hasNewTool,
      observedHasNewTool: this.hostCatalogCommits.length === 0 ? 'inconclusive' : hasClient,
    };

    if (staleOverwrite === true) {
      obs.suspectedFailure = 'stale_discovery_overwrite';
      obs.classification = 'implementation_defect';
    } else if (
      hasServer &&
      this.listChangedDelivered > 0 &&
      this.clientListInitiatedAfterNotify === 0 &&
      !hasClient
    ) {
      obs.suspectedFailure = 'host_discovery_invalidation';
      obs.classification = 'implementation_defect';
    } else if (hasServer && hasClient && expected.hasNewTool === hasClient) {
      obs.suspectedFailure = undefined;
      obs.classification = undefined;
    } else if (!hasServer) {
      obs.classification = 'inconclusive';
    } else if (expected.hasNewTool !== hasClient) {
      obs.suspectedFailure = 'observed_expected_mismatch';
      obs.classification = 'implementation_defect';
    }

    return obs;
  }

  /**
   * Detect: host once committed a catalog containing newTool, then later committed
   * a catalog missing it (classic stale in-flight completion clobber).
   */
  detectStaleOverwrite(newTool: string): boolean {
    let sawNew = false;
    for (const c of this.hostCatalogCommits) {
      if (c.tools.includes(newTool)) {
        sawNew = true;
      } else if (sawNew) {
        return true;
      }
    }
    return false;
  }

  toJSON(): unknown {
    return {
      events: this.events,
      hostCatalogCommits: this.hostCatalogCommits,
      serverTools: [...this.serverTools].sort(),
      observedHostTools: this.observedHostCatalog().toolNames,
      listChangedDelivered: this.listChangedDelivered,
      clientListRequests: this.clientListRequests,
      clientListInitiatedAfterNotify: this.clientListInitiatedAfterNotify,
    };
  }
}
