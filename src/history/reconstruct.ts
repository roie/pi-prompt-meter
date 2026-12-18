import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { METER_ENTRY_TYPE, parseMeterHistoryRecord } from './record.ts';
import type {
  MeterHistoryOutcome,
  MeterHistoryRecordV1,
  PromptHistoryRow,
  SessionHistorySummary,
  SessionMeta,
  SessionUsageTotals,
  UsageKnown,
} from './types.ts';
import type { UsageLike } from '../state.ts';

type SessionEntryLike = SessionEntry | (Pick<SessionEntry, 'id' | 'parentId' | 'timestamp'> & { type: 'inherited' });

export function isStandaloneUsage(entry: SessionEntryLike): entry is Extract<SessionEntry, { type: 'usage' }> {
  return entry.type === 'usage' && !!entry.kind && entry.kind !== 'cache_warm' && !!entry.usage;
}

interface LegacyAccumulator {
  prompt: string;
  startedAt?: number;
  endedAt?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  costFromProvider?: boolean;
  outcome?: MeterHistoryOutcome;
  latestAssistantOrder: number;
  known: UsageKnown;
}

function timestampMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function addUsage(target: SessionUsageTotals & { known?: UsageKnown }, usage?: UsageLike): void {
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
  for (const field of fields) {
    const value = usage?.[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      target[field] += value;
      if (target.known) target.known[field] = true;
    }
  }
  const cost = usage?.cost?.total;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
    target.costFromProvider = (target.known?.cost === false || target.costFromProvider === true)
      && usage?.cost?.totalFromProvider === true;
    target.cost += cost;
    if (target.known) target.known.cost = true;
  }
}

function promptText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
      const text = (part as { text?: unknown }).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join('\n');
}

function outcomeFromStopReason(reason: unknown): MeterHistoryOutcome | undefined {
  if (reason === 'error') return 'error';
  if (reason === 'aborted') return 'canceled';
  if (reason === 'stop') return 'completed';
  return undefined;
}

function exactRow(record: MeterHistoryRecordV1, meta: SessionMeta): PromptHistoryRow {
  return {
    sessionId: meta.id,
    sessionPath: meta.path,
    userEntryId: record.userEntryId,
    prompt: record.prompt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    durationMs: record.durationMs,
    durationApproximate: false,
    input: record.input,
    output: record.output,
    cacheRead: record.cacheRead,
    cacheWrite: record.cacheWrite,
    cost: record.cost,
    ...(record.costFromProvider ? { costFromProvider: true } : {}),
    ...(record.turns !== undefined ? { turns: record.turns } : {}),
    ...(record.toolCalls !== undefined ? { toolCalls: record.toolCalls } : {}),
    ...(record.compactions !== undefined ? { compactions: record.compactions } : {}),
    billing: record.billing,
    outcome: record.outcome,
    exact: true,
    known: { input: true, output: true, cacheRead: true, cacheWrite: true, cost: true },
  };
}

export function excludeInheritedEntries(
  entries: SessionEntryLike[],
  inheritedEntries: SessionEntryLike[],
): SessionEntryLike[] {
  // Pi forks preserve entry identity but can re-chain parentId when omitting labels.
  const identity = (entry: SessionEntryLike): string => JSON.stringify([entry.id, entry.timestamp, entry.type]);
  const inherited = new Set(inheritedEntries.map(identity));
  const copied = new Set(entries.filter((entry) => inherited.has(identity(entry))).map((entry) => entry.id));
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const continuedUsers = new Map<string, string>();

  for (const entry of entries) {
    if (copied.has(entry.id)) continue;
    const role = entry.type === 'message' ? entry.message?.role : undefined;
    if (role !== 'assistant' && role !== 'toolResult' && entry.type !== 'compaction' && !isStandaloneUsage(entry)) continue;
    let ancestor: SessionEntryLike | undefined = entry;
    let boundary: string | undefined;
    const seen = new Set<string>();
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      if (boundary === undefined && copied.has(ancestor.id)) boundary = ancestor.timestamp;
      if (ancestor.type === 'message' && ancestor.message?.role === 'user') {
        if (copied.has(ancestor.id) && !continuedUsers.has(ancestor.id)) {
          continuedUsers.set(ancestor.id, boundary ?? '');
        }
        break;
      }
      ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
    }
  }

  return entries.map((entry) => {
    if (!copied.has(entry.id)) return entry;
    const continuedAt = continuedUsers.get(entry.id);
    if (continuedAt !== undefined) return { ...entry, timestamp: continuedAt };
    // Keep ancestry for new work without retaining copied usage or meter records.
    return { type: 'inherited', id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp };
  });
}

export function reconstructSessionHistory(
  entries: SessionEntryLike[],
  meta: SessionMeta,
): SessionHistorySummary {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const nearestUserMemo = new Map<string, string | undefined>();

  const nearestUser = (entry: SessionEntryLike): string | undefined => {
    if (nearestUserMemo.has(entry.id)) return nearestUserMemo.get(entry.id);
    let current: SessionEntryLike | undefined = entry;
    const visited: string[] = [];
    const seen = new Set<string>();
    let resolved: string | undefined;
    while (current && !seen.has(current.id)) {
      if (nearestUserMemo.has(current.id)) {
        resolved = nearestUserMemo.get(current.id);
        break;
      }
      seen.add(current.id);
      visited.push(current.id);
      if (current.type === 'message' && current.message?.role === 'user') {
        resolved = current.id;
        break;
      }
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    for (const id of visited) nearestUserMemo.set(id, resolved);
    return resolved;
  };

  const exactByUser = new Map<string, MeterHistoryRecordV1>();
  const coveredUsers = new Set<string>();
  const coveredEntries = new Set<string>();
  const afterSettlement = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== METER_ENTRY_TYPE) continue;
    const parsed = parseMeterHistoryRecord(entry.data);
    if (!parsed) continue;
    exactByUser.set(parsed.userEntryId, parsed);
    afterSettlement.add(entry.id);

    // A settled meter covers its ancestor path, including steering and follow-ups.
    const path: SessionEntryLike[] = [];
    const seen = new Set<string>();
    let ancestor = entry.parentId ? byId.get(entry.parentId) : undefined;
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      path.push(ancestor);
      if (ancestor.id === parsed.userEntryId) {
        coveredEntries.add(entry.id);
        for (const covered of path) {
          coveredEntries.add(covered.id);
          if (!parsed.includesUsageEntries && isStandaloneUsage(covered)) addUsage(parsed, covered.usage);
          if (covered.type === 'message' && covered.message?.role === 'user') {
            coveredUsers.add(covered.id);
          }
        }
        break;
      }
      ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
    }
  }

  const legacy = new Map<string, LegacyAccumulator>();
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message?.role !== 'user') continue;
    legacy.set(entry.id, {
      prompt: promptText(entry.message.content),
      startedAt: timestampMs(entry.timestamp),
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      latestAssistantOrder: -1,
      known: { input: false, output: false, cacheRead: false, cacheWrite: false, cost: false },
    });
  }

  const uncoveredUsers = new Set<string>();
  entries.forEach((entry, order) => {
    if (coveredEntries.has(entry.id)) return;
    const message = entry.type === 'message' ? entry.message : undefined;
    if (entry.parentId && afterSettlement.has(entry.parentId) && message?.role !== 'user') {
      afterSettlement.add(entry.id);
      if (isStandaloneUsage(entry)) return;
    }
    const userId = nearestUser(entry);
    if (!userId) return;
    const target = legacy.get(userId);
    if (!target) return;

    let usage: UsageLike | undefined;
    if (message?.role === 'assistant' || message?.role === 'toolResult') usage = message.usage;
    else if (entry.type === 'compaction' || isStandaloneUsage(entry)) usage = entry.usage;
    else return;

    if (!uncoveredUsers.has(userId) && coveredUsers.has(userId)) {
      // Additional time starts at the covered boundary, not the already-metered start.
      const seen = new Set<string>();
      let boundary = entry.parentId ? byId.get(entry.parentId) : undefined;
      while (boundary && !seen.has(boundary.id)) {
        seen.add(boundary.id);
        if (coveredEntries.has(boundary.id)) {
          target.startedAt = timestampMs(boundary.timestamp);
          break;
        }
        boundary = boundary.parentId ? byId.get(boundary.parentId) : undefined;
      }
    }
    uncoveredUsers.add(userId);
    const at = timestampMs(entry.timestamp);
    if (at !== undefined && (target.endedAt === undefined || at > target.endedAt)) target.endedAt = at;

    addUsage(target, usage);

    if (message?.role === 'assistant' && order >= target.latestAssistantOrder) {
      target.latestAssistantOrder = order;
      target.outcome = outcomeFromStopReason(message.stopReason);
    }
  });

  const rows: PromptHistoryRow[] = [];
  for (const [userId, acc] of legacy) {
    const exact = exactByUser.get(userId);
    if (exact) rows.push(exactRow(exact, meta));
    if ((exact || coveredUsers.has(userId)) && !uncoveredUsers.has(userId)) continue;
    const validDuration =
      acc.startedAt !== undefined && acc.endedAt !== undefined && acc.endedAt >= acc.startedAt
        ? acc.endedAt - acc.startedAt
        : undefined;
    rows.push({
      sessionId: meta.id,
      sessionPath: meta.path,
      userEntryId: userId,
      prompt: acc.prompt,
      startedAt: acc.startedAt,
      endedAt: acc.endedAt,
      durationMs: validDuration,
      durationApproximate: validDuration !== undefined,
      input: acc.input,
      output: acc.output,
      cacheRead: acc.cacheRead,
      cacheWrite: acc.cacheWrite,
      cost: acc.cost,
      ...(acc.costFromProvider ? { costFromProvider: true } : {}),
      billing: 'unknown',
      outcome: acc.outcome,
      exact: false,
      known: { ...acc.known },
    });
  }

  for (const [userId, exact] of exactByUser) {
    if (!legacy.has(userId)) rows.push(exactRow(exact, meta));
  }

  rows.sort((a, b) => (a.startedAt ?? Number.POSITIVE_INFINITY) - (b.startedAt ?? Number.POSITIVE_INFINITY));

  const totals: SessionUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const totalsKnown: UsageKnown = { input: true, output: true, cacheRead: true, cacheWrite: true, cost: true };
  if (rows.length && rows.every(row => row.costFromProvider)) totals.costFromProvider = true;
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  let knownDuration = 0;
  let hasDuration = false;
  let durationApproximate = false;
  for (const row of rows) {
    totals.input += row.input;
    totals.output += row.output;
    totals.cacheRead += row.cacheRead;
    totals.cacheWrite += row.cacheWrite;
    totals.cost += row.cost;
    const known = row.known;
    if (known) {
      totalsKnown.input &&= known.input;
      totalsKnown.output &&= known.output;
      totalsKnown.cacheRead &&= known.cacheRead;
      totalsKnown.cacheWrite &&= known.cacheWrite;
      totalsKnown.cost &&= known.cost;
    }
    if (row.startedAt !== undefined && (startedAt === undefined || row.startedAt < startedAt)) startedAt = row.startedAt;
    if (row.endedAt !== undefined && (endedAt === undefined || row.endedAt > endedAt)) endedAt = row.endedAt;
    if (row.durationMs !== undefined) {
      knownDuration += row.durationMs;
      hasDuration = true;
      if (row.durationApproximate) durationApproximate = true;
    }
  }

  return {
    sessionId: meta.id,
    sessionPath: meta.path,
    createdMs: meta.createdMs,
    modifiedMs: meta.modifiedMs,
    rows,
    startedAt,
    endedAt,
    durationMs: hasDuration ? knownDuration : undefined,
    durationApproximate: hasDuration ? durationApproximate : false,
    totals,
    totalsKnown,
  };
}
