import type { BillingMethod, MeterHistoryOutcome, MeterHistoryRecordV1 } from './types.ts';

export const METER_ENTRY_TYPE = 'pi-prompt-meter/v1';

const BILLING = new Set<BillingMethod>(['subscription', 'metered', 'unknown']);
const OUTCOMES = new Set<MeterHistoryOutcome>(['completed', 'canceled', 'error']);

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isOptionalNonNegativeInteger(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

export function parseMeterHistoryRecord(data: unknown): MeterHistoryRecordV1 | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const value = data as Record<string, unknown>;
  if (typeof value.userEntryId !== 'string' || value.userEntryId.length === 0) return undefined;
  if (typeof value.prompt !== 'string') return undefined;
  if (!isNonNegativeFinite(value.startedAt) || !isNonNegativeFinite(value.endedAt)) return undefined;
  if (value.endedAt < value.startedAt) return undefined;
  if (!isNonNegativeFinite(value.durationMs)) return undefined;
  if (!isNonNegativeFinite(value.input)) return undefined;
  if (!isNonNegativeFinite(value.output)) return undefined;
  if (!isNonNegativeFinite(value.cacheRead)) return undefined;
  if (!isNonNegativeFinite(value.cacheWrite)) return undefined;
  if (!isNonNegativeFinite(value.cost)) return undefined;
  if (!isOptionalNonNegativeInteger(value.turns)) return undefined;
  if (!isOptionalNonNegativeInteger(value.toolCalls)) return undefined;
  if (!isOptionalNonNegativeInteger(value.compactions)) return undefined;
  if (value.transcript !== undefined && typeof value.transcript !== 'boolean') return undefined;
  if (typeof value.billing !== 'string' || !BILLING.has(value.billing as BillingMethod)) return undefined;
  if (typeof value.outcome !== 'string' || !OUTCOMES.has(value.outcome as MeterHistoryOutcome)) return undefined;

  return {
    userEntryId: value.userEntryId,
    prompt: value.prompt,
    startedAt: value.startedAt,
    endedAt: value.endedAt,
    durationMs: value.durationMs,
    input: value.input,
    output: value.output,
    cacheRead: value.cacheRead,
    cacheWrite: value.cacheWrite,
    cost: value.cost,
    ...(value.costFromProvider === true ? { costFromProvider: true } : {}),
    ...(value.includesUsageEntries === true ? { includesUsageEntries: true } : {}),
    ...(value.turns !== undefined ? { turns: value.turns } : {}),
    ...(value.toolCalls !== undefined ? { toolCalls: value.toolCalls } : {}),
    ...(value.compactions !== undefined ? { compactions: value.compactions } : {}),
    ...(value.transcript !== undefined ? { transcript: value.transcript } : {}),
    billing: value.billing as BillingMethod,
    outcome: value.outcome as MeterHistoryOutcome,
  };
}
