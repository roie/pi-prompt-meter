import type { AgentActivityOutcome, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AgentActivityCounts, UsageTotals } from './format.ts';

export type ModelUsage = Extract<SessionEntry, { type: 'usage' }>['usage'];

export interface PromptMeterState {
  startedAtMs: number;
  pausedAtMs?: number;
  pausedTotalMs: number;
  finalizedUsage: UsageTotals;
  streamingMessageKey?: string;
  streamingUsage: UsageTotals;
  finalizedMessageKeys: Set<string>;
  turnIndexes: Set<number>;
  toolCallIds: Set<string>;
  compactionKeys: Set<string>;
  outcome?: AgentActivityOutcome;
  active: boolean;
}

function nonNegativeOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function zeroUsage(): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };
}

function normalizeUsage(usage?: ModelUsage): UsageTotals {
  const cost = usage?.cost;
  const reported = cost?.totalFromProvider === true && typeof cost.total === 'number'
    && Number.isFinite(cost.total) && cost.total >= 0;
  return {
    input: nonNegativeOrZero(usage?.input),
    output: nonNegativeOrZero(usage?.output),
    cacheRead: nonNegativeOrZero(usage?.cacheRead),
    cacheWrite: nonNegativeOrZero(usage?.cacheWrite),
    totalTokens: nonNegativeOrZero(usage?.totalTokens),
    cost: nonNegativeOrZero(cost?.total),
    ...(reported ? { costFromProvider: true } : {}),
  };
}

function hasUsage(usage: UsageTotals): boolean {
  return (
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    usage.totalTokens > 0 ||
    usage.cost > 0
  );
}

function addUsage(left: UsageTotals, right: UsageTotals): UsageTotals {
  if (!hasUsage(left) && !left.costFromProvider) return { ...right };
  if (!hasUsage(right) && !right.costFromProvider) return { ...left };
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    totalTokens: left.totalTokens + right.totalTokens,
    cost: left.cost + right.cost,
    ...(left.costFromProvider && right.costFromProvider ? { costFromProvider: true } : {}),
  };
}

export function createPromptMeter(nowMs: number): PromptMeterState {
  return {
    startedAtMs: nowMs,
    pausedTotalMs: 0,
    finalizedUsage: zeroUsage(),
    streamingUsage: zeroUsage(),
    finalizedMessageKeys: new Set(),
    turnIndexes: new Set(),
    toolCallIds: new Set(),
    compactionKeys: new Set(),
    active: true,
  };
}

export function resetPromptMeter(state: PromptMeterState, nowMs: number): void {
  state.startedAtMs = nowMs;
  state.pausedAtMs = undefined;
  state.pausedTotalMs = 0;
  state.finalizedUsage = zeroUsage();
  state.streamingMessageKey = undefined;
  state.streamingUsage = zeroUsage();
  state.finalizedMessageKeys.clear();
  state.turnIndexes.clear();
  state.toolCallIds.clear();
  state.compactionKeys.clear();
  state.outcome = undefined;
  state.active = true;
}

export function pausePromptMeter(state: PromptMeterState, nowMs: number): void {
  if (!state.active || state.pausedAtMs !== undefined) return;
  state.pausedAtMs = nowMs;
}

export function resumePromptMeter(state: PromptMeterState, nowMs: number): void {
  if (!state.active || state.pausedAtMs === undefined) return;
  state.pausedTotalMs += Math.max(0, nowMs - state.pausedAtMs);
  state.pausedAtMs = undefined;
}

export function activeElapsedMs(state: PromptMeterState, nowMs: number): number {
  const openPauseMs = state.pausedAtMs === undefined ? 0 : Math.max(0, nowMs - state.pausedAtMs);
  return Math.max(0, nowMs - state.startedAtMs - state.pausedTotalMs - openPauseMs);
}

export function setStreamingUsage(
  state: PromptMeterState,
  messageKey: string,
  usage?: ModelUsage,
): void {
  if (state.finalizedMessageKeys.has(messageKey)) return;
  state.streamingMessageKey = messageKey;
  state.streamingUsage = normalizeUsage(usage);
}

export function finalizeMessageUsage(
  state: PromptMeterState,
  messageKey: string,
  usage?: ModelUsage,
): void {
  if (state.finalizedMessageKeys.has(messageKey)) return;

  const finalUsage = normalizeUsage(usage);
  const isCurrentStream = state.streamingMessageKey === messageKey;
  const usageToFinalize = isCurrentStream && !hasUsage(finalUsage)
    ? state.streamingUsage
    : finalUsage;

  state.finalizedMessageKeys.add(messageKey);
  state.finalizedUsage = addUsage(state.finalizedUsage, usageToFinalize);

  if (isCurrentStream) {
    state.streamingMessageKey = undefined;
    state.streamingUsage = zeroUsage();
  }
}

export function recordTurn(state: PromptMeterState, turnIndex: number): void {
  if (!state.active || !Number.isInteger(turnIndex) || turnIndex < 0) return;
  state.turnIndexes.add(turnIndex);
}

export function recordToolCall(state: PromptMeterState, toolCallId: string): void {
  if (!state.active || toolCallId.length === 0) return;
  state.toolCallIds.add(toolCallId);
}

export function addCompactionUsage(
  state: PromptMeterState,
  compactionKey: string,
  usage?: ModelUsage,
): void {
  if (state.compactionKeys.has(compactionKey)) return;
  state.compactionKeys.add(compactionKey);
  state.finalizedUsage = addUsage(state.finalizedUsage, normalizeUsage(usage));
}

export function setOutcome(state: PromptMeterState, outcome: AgentActivityOutcome): void {
  state.outcome = outcome;
}

export function snapshotTotals(state: PromptMeterState): UsageTotals {
  return addUsage(state.finalizedUsage, state.streamingUsage);
}

export function snapshotActivity(state: PromptMeterState): AgentActivityCounts {
  return {
    turns: state.turnIndexes.size,
    toolCalls: state.toolCallIds.size,
    compactions: state.compactionKeys.size,
  };
}
