import { modelRows } from '../../src/web/server.cjs';
// Explicit test doubles for personal preset behaviors. The public host must
// never fall back to these rows for actual users with custom local models.
export const modelPresets = modelRows().map(row => ({ ...row, model: row.model || row.id,
  tier: ({fast:'fast','inkling-unbound-v3-polystrata':'smart','qwen4-35b-a3b':'superSmart'})[row.id],
}));
