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
import type { ModelUsage } from '../state.ts';

type HistoryEntry = SessionEntry | (Pick<SessionEntry, 'id' | 'parentId' | 'timestamp'> & { type: 'inherited' });

export function isStandaloneUsage(entry: HistoryEntry): entry is Extract<SessionEntry, { type: 'usage' }> {
  return entry.type === 'usage' && !!entry.kind && entry.kind !== 'cache_warm' && !!entry.usage;
}

interface LegacyPrompt {
  text: string;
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

function addUsage(target: SessionUsageTotals & { known?: UsageKnown }, usage?: ModelUsage): void {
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

function rowFromRecord(record: MeterHistoryRecordV1, meta: SessionMeta): PromptHistoryRow {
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
  entries: HistoryEntry[],
  inheritedEntries: HistoryEntry[],
): HistoryEntry[] {
  const identity = (entry: HistoryEntry): string => JSON.stringify([entry.id, entry.timestamp, entry.type]);
  const inherited = new Set(inheritedEntries.map(identity));
  const copied = new Set(entries.filter((entry) => inherited.has(identity(entry))).map((entry) => entry.id));
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const continuations = new Map<string, string>();

  for (const entry of entries) {
    if (copied.has(entry.id)) continue;
    const role = entry.type === 'message' ? entry.message?.role : undefined;
    if (role !== 'assistant' && role !== 'toolResult' && entry.type !== 'compaction' && !isStandaloneUsage(entry)) continue;
    let ancestor: HistoryEntry | undefined = entry;
    let boundary: string | undefined;
    const seen = new Set<string>();
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      if (boundary === undefined && copied.has(ancestor.id)) boundary = ancestor.timestamp;
      if (ancestor.type === 'message' && ancestor.message?.role === 'user') {
        if (copied.has(ancestor.id) && !continuations.has(ancestor.id)) {
          continuations.set(ancestor.id, boundary ?? '');
        }
        break;
      }
      ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
    }
  }

  return entries.map((entry) => {
    if (!copied.has(entry.id)) return entry;
    const continuedAt = continuations.get(entry.id);
    if (continuedAt !== undefined) return { ...entry, timestamp: continuedAt };
    return { type: 'inherited', id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp };
  });
}

export function reconstructSessionHistory(
  entries: HistoryEntry[],
  meta: SessionMeta,
): SessionHistorySummary {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const nearestUserMemo = new Map<string, string | undefined>();

  const nearestUser = (entry: HistoryEntry): string | undefined => {
    if (nearestUserMemo.has(entry.id)) return nearestUserMemo.get(entry.id);
    let current: HistoryEntry | undefined = entry;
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

  const records = new Map<string, MeterHistoryRecordV1>();
  const coveredUsers = new Set<string>();
  const coveredEntries = new Set<string>();
  const afterSettlement = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== METER_ENTRY_TYPE) continue;
    const record = parseMeterHistoryRecord(entry.data);
    if (!record) continue;
    records.set(record.userEntryId, record);
    afterSettlement.add(entry.id);

    const path: HistoryEntry[] = [];
    const seen = new Set<string>();
    let ancestor = entry.parentId ? byId.get(entry.parentId) : undefined;
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      path.push(ancestor);
      if (ancestor.id === record.userEntryId) {
        coveredEntries.add(entry.id);
        for (const covered of path) {
          coveredEntries.add(covered.id);
          if (!record.includesUsageEntries && isStandaloneUsage(covered)) addUsage(record, covered.usage);
          if (covered.type === 'message' && covered.message?.role === 'user') {
            coveredUsers.add(covered.id);
          }
        }
        break;
      }
      ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
    }
  }

  const prompts = new Map<string, LegacyPrompt>();
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message?.role !== 'user') continue;
    prompts.set(entry.id, {
      text: promptText(entry.message.content),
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
    const userEntryId = nearestUser(entry);
    if (!userEntryId) return;
    const prompt = prompts.get(userEntryId);
    if (!prompt) return;

    let usage: ModelUsage | undefined;
    if (message?.role === 'assistant' || message?.role === 'toolResult') usage = message.usage;
    else if (entry.type === 'compaction' || isStandaloneUsage(entry)) usage = entry.usage;
    else return;

    if (!uncoveredUsers.has(userEntryId) && coveredUsers.has(userEntryId)) {
      const seen = new Set<string>();
      let boundary = entry.parentId ? byId.get(entry.parentId) : undefined;
      while (boundary && !seen.has(boundary.id)) {
        seen.add(boundary.id);
        if (coveredEntries.has(boundary.id)) {
          prompt.startedAt = timestampMs(boundary.timestamp);
          break;
        }
        boundary = boundary.parentId ? byId.get(boundary.parentId) : undefined;
      }
    }
    uncoveredUsers.add(userEntryId);
    const timestamp = timestampMs(entry.timestamp);
    if (timestamp !== undefined && (prompt.endedAt === undefined || timestamp > prompt.endedAt)) {
      prompt.endedAt = timestamp;
    }

    addUsage(prompt, usage);

    if (message?.role === 'assistant' && order >= prompt.latestAssistantOrder) {
      prompt.latestAssistantOrder = order;
      prompt.outcome = outcomeFromStopReason(message.stopReason);
    }
  });

  const rows: PromptHistoryRow[] = [];
  for (const [userEntryId, prompt] of prompts) {
    const record = records.get(userEntryId);
    if (record) rows.push(rowFromRecord(record, meta));
    if ((record || coveredUsers.has(userEntryId)) && !uncoveredUsers.has(userEntryId)) continue;
    const durationMs =
      prompt.startedAt !== undefined && prompt.endedAt !== undefined && prompt.endedAt >= prompt.startedAt
        ? prompt.endedAt - prompt.startedAt
        : undefined;
    rows.push({
      sessionId: meta.id,
      sessionPath: meta.path,
      userEntryId,
      prompt: prompt.text,
      startedAt: prompt.startedAt,
      endedAt: prompt.endedAt,
      durationMs,
      durationApproximate: durationMs !== undefined,
      input: prompt.input,
      output: prompt.output,
      cacheRead: prompt.cacheRead,
      cacheWrite: prompt.cacheWrite,
      cost: prompt.cost,
      ...(prompt.costFromProvider ? { costFromProvider: true } : {}),
      billing: 'unknown',
      outcome: prompt.outcome,
      exact: false,
      known: { ...prompt.known },
    });
  }

  for (const [userEntryId, record] of records) {
    if (!prompts.has(userEntryId)) rows.push(rowFromRecord(record, meta));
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
