/**
 * Wire-tap stdio proxy entrypoint (passive recorder). Hosts and lab harnesses
 * spawn this path; the proxy itself lives in packages/core. Usage and
 * environment: `packages/core/src/wiretap/proxyMain.ts`.
 */

import { runWireTapProxyMain } from '../../../core/src/wiretap/proxyMain';

runWireTapProxyMain();
