/**
 * Reliability-bench re-export of Watchdog's production Catalog Guard core
 * (`packages/probe-core/src/guard/catalogGuard.ts`).
 *
 * Keeping one shared implementation ensures that all 4-way on/off ablations
 * and mutation tests in `packages/reliability-bench` exercise the exact same
 * guard shipped in the VS Code / Cursor / CLI product path.
 */

export {
  GuardedCatalogClient,
  createCatalogGuardBridge,
  UnsupportedUpstreamCapabilitiesError,
  type GuardMode,
  type GuardMutant,
  type GuardCapabilityPolicy,
  type GuardEvent,
  type CatalogGuardBridgeHandle,
} from '../../../probe-core/src/guard/catalogGuard';
