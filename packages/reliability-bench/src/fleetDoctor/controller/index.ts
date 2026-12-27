/**
 * Fleet Doctor scenario controller (FD-05): isolated episodes from sealed
 * manifests, the `fd-synthetic` injected-incident server, and the labelled
 * reference client host.
 *
 * Lab-only. No `vscode`.
 */
export {
  DEFAULT_LAUNCHERS,
  EpisodeController,
  type ControllerTraceEvent,
  type FleetConnectionHandle,
  type ProcessView,
  type Revisions,
  type ServerLaunchContext,
  type ServerLauncher,
} from './episode';
export {
  CLIENT_PROTOCOL_VERSION,
  DEFAULT_CONNECT_TIMEOUT_MS,
  FLEET_PROBE_ID_PREFIX,
  FLEET_PROBE_META_KEY,
  REFERENCE_HOST_ID,
  ReferenceHost,
  toolNames,
  type CallOutcome,
  type ProbeOutcome,
  type ConnectOutcome,
  type ServerLaunch,
} from './referenceHost';
export {
  SUPPORTED_PROTOCOL_VERSIONS,
  SYNTHETIC_SERVER_NAME,
  SyntheticServerCore,
  toolDefinition,
  type Action,
  type ControlState,
  type FixtureEvent,
  type SyntheticServerConfig,
} from './syntheticCore';
