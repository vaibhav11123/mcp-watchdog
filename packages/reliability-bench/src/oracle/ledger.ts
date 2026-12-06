/**
 * Independent evidence ledger — never use Watchdog diagnosis as ground truth.
 * Missing layers → inconclusive.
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
  suspectedFailure?: string;
  classification?:
    | 'protocol_violation'
    | 'implementation_defect'
    | 'interoperability_problem'
    | 'product_limitation'
    | 'inconclusive';
}

export class IndependentLedger {
  private readonly t0 = Date.now();
  readonly events: LedgerEvent[] = [];
  private serverTools = new Set<string>();
  private clientTools = new Set<string>();
  private listChangedDelivered = 0;
  private clientListRequests = 0;
  /** Lists that were *initiated* after a list_changed was observed. */
  private clientListInitiatedAfterNotify = 0;
  private notifySeen = false;

  private push(layer: EvidenceLayer, type: string, detail: Record<string, unknown> = {}): void {
    this.events.push({ atMs: Date.now() - this.t0, layer, type, detail });
  }

  hasSeenNotify(): boolean {
    return this.notifySeen;
  }

  setServerTools(names: string[]): void {
    this.serverTools = new Set(names);
    this.push('execution', 'server.catalog', { tools: [...this.serverTools] });
  }

  registerServerTool(name: string): void {
    this.serverTools.add(name);
    this.push('execution', 'server.tool_registered', { name, tools: [...this.serverTools] });
  }

  recordListChangedDelivered(): void {
    this.listChangedDelivered += 1;
    this.notifySeen = true;
    this.push('protocol', 'notification.tools_list_changed', { count: this.listChangedDelivered });
  }

  /**
   * @param initiatedAfterNotify — true only if this listTools call started after notify.
   *   In-flight discovery that completes after notify must pass false.
   */
  recordClientListTools(toolNames: string[], initiatedAfterNotify: boolean): void {
    this.clientListRequests += 1;
    if (initiatedAfterNotify) this.clientListInitiatedAfterNotify += 1;
    // Do not let a stale in-flight completion clobber a post-notify refresh catalog.
    const shouldUpdateCatalog = initiatedAfterNotify || this.clientListInitiatedAfterNotify === 0;
    if (shouldUpdateCatalog) {
      this.clientTools = new Set(toolNames);
    }
    this.push('host', 'client.tools_list', {
      requestN: this.clientListRequests,
      initiatedAfterNotify,
      appliedToCatalog: shouldUpdateCatalog,
      tools: toolNames,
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

  clientSnapshot(): CatalogSnapshot {
    return {
      toolNames: [...this.clientTools].sort(),
      completeness: this.clientListRequests > 0 ? 'complete' : 'unknown',
      source: 'client_cache',
    };
  }

  assessCatalogRace(newTool: string): RaceObservation {
    const hasServer = this.serverTools.has(newTool);
    const hasClient = this.clientTools.has(newTool);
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
      clientFacingCatalogRefreshed: this.clientListRequests === 0 ? 'inconclusive' : hasClient,
    };

    if (
      hasServer &&
      this.listChangedDelivered > 0 &&
      this.clientListInitiatedAfterNotify === 0 &&
      !hasClient
    ) {
      obs.suspectedFailure = 'host_discovery_invalidation';
      obs.classification = 'implementation_defect';
    } else if (hasServer && hasClient) {
      obs.suspectedFailure = undefined;
      obs.classification = undefined;
    } else if (!hasServer) {
      obs.classification = 'inconclusive';
    }

    return obs;
  }

  toJSON(): unknown {
    return {
      events: this.events,
      serverTools: [...this.serverTools].sort(),
      clientTools: [...this.clientTools].sort(),
      listChangedDelivered: this.listChangedDelivered,
      clientListRequests: this.clientListRequests,
      clientListInitiatedAfterNotify: this.clientListInitiatedAfterNotify,
    };
  }
}
