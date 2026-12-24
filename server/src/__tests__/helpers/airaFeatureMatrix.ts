/**
 * "Off means off" for the risky AIRA features (plan step 13 §2.9, rows M1-M12). M1, M6-M9 and M11 hold
 * for the switch itself (airaFeatureOff.integration.test.ts, services/__tests__/airaSwitches.test.ts).
 * The rows below belong to one feature: the PR that builds a path to it writes its probes here first,
 * and airaSwitches.test.ts fails while an installed feature still owes one.
 */
import type { AiraFeatureKey } from '../../services/airaFeatures';
import type { McpHarness, McpToken, Person } from './mcpHarness';
import type { Tx } from './routeHarness';

export interface FeatureWorld { tx: Tx; mcp: McpHarness; admin: Person; token: McpToken }

export interface OffProbe {
  row: 'M2' | 'M3' | 'M4' | 'M5' | 'M10' | 'M12';
  name: string;
  /** Calls the path while the feature is off and expects a refusal without a trace. */
  check: (w: FeatureWorld) => Promise<void>;
}

export const FEATURE_MATRIX: Record<AiraFeatureKey, { due: readonly OffProbe['row'][]; probes: readonly OffProbe[] }> = {
  direct_limits: { due: ['M2', 'M3', 'M10', 'M12'], probes: [] },
  cloud_oauth: { due: ['M4', 'M10', 'M12'], probes: [] },
  opening_tools: { due: ['M5', 'M12'], probes: [] },
};
