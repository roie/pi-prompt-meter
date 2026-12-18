import type { AgentActivityOutcome, ExtensionAPI, ExtensionContext, MessageStartEvent } from '@earendil-works/pi-coding-agent';
import { listProjectHistory } from './history/catalog.ts';
import { navigateToHistoryPrompt } from './navigation.ts';
import { MeterView, type MeterViewAction } from './ui/meter-view.ts';
import { renderMeterHistoryEntry } from './ui/render-meter-entry.ts';
import { isStandaloneUsage } from './history/reconstruct.ts';
import { METER_ENTRY_TYPE } from './history/record.ts';
import type { BillingMethod, MeterHistoryOutcome, MeterHistoryRecordV1 } from './history/types.ts';
import { formatMeter } from './format.ts';
import {
  activeElapsedMs,
  addCompactionUsage,
  createPromptMeter,
  finalizeMessageUsage,
  pausePromptMeter,
  recordToolCall,
  recordTurn,
  resumePromptMeter,
  setOutcome,
  setStreamingUsage,
  snapshotActivity,
  snapshotTotals,
  type PromptMeterState,
} from './state.ts';

const STATUS_KEY = 'pi-prompt-meter';
const TICK_MS = 1_000;

type AssistantMessage = Extract<MessageStartEvent['message'], { role: 'assistant' }>;

export interface PromptMeterServices {
  listProjectHistory: typeof listProjectHistory;
  createMeterView: typeof MeterView.create;
  navigateToHistoryPrompt: typeof navigateToHistoryPrompt;
}

const defaultServices: PromptMeterServices = {
  listProjectHistory,
  createMeterView: (...args) => MeterView.create(...args),
  navigateToHistoryPrompt,
};

export interface PromptMeterRuntime {
  now(): number;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const defaultRuntime: PromptMeterRuntime = {
  now: () => Date.now(),
  setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as number),
};

function billingMethod(ctx: ExtensionContext): BillingMethod {
  if (!ctx.model) return 'unknown';
  return ctx.modelRegistry.isUsingOAuth(ctx.model) ? 'subscription' : 'metered';
}

function historyOutcome(outcome: AgentActivityOutcome | undefined): MeterHistoryOutcome {
  if (outcome === 'aborted') return 'canceled';
  if (outcome === 'error') return 'error';
  return 'completed';
}

function clearStatus(ctx: ExtensionContext): void {
  try {
    ctx.ui.setStatus(STATUS_KEY, undefined);
  } catch {
    // Display failures must never interfere with the agent run.
  }
}

function safeSetWorkingMessage(ctx: ExtensionContext, text?: string): void {
  try {
    ctx.ui.setWorkingMessage(text);
  } catch {
    // Display failures must never interfere with the agent run.
  }
}

function clearWidget(ctx: ExtensionContext): void {
  try {
    ctx.ui.setWidget(STATUS_KEY, undefined, { placement: 'aboveEditor' });
  } catch {
    // Display failures must never interfere with the agent run.
  }
}

export function registerPromptMeter(
  pi: ExtensionAPI,
  runtime: PromptMeterRuntime = defaultRuntime,
  services: PromptMeterServices = defaultServices,
): void {
  let state: PromptMeterState | undefined;
  let timer: unknown;
  let isSubscription = false;
  let turnOffset = 0;
  let assistantKeysByTimestamp = new Map<number, string>();
  let currentAssistantKey: string | undefined;
  let nextAssistantKey = 1;
  let promptText = '';
  let userEntryId: string | undefined;
  let lastLeaf: string | null = null;
  let includesUsageEntries = false;

  pi.registerEntryRenderer(
    METER_ENTRY_TYPE,
    (entry, _options, theme) => renderMeterHistoryEntry(entry.data, theme),
  );

  const stopTimer = (): void => {
    if (timer === undefined) return;
    runtime.clearInterval(timer);
    timer = undefined;
  };

  const clearPromptState = (ctx: ExtensionContext): void => {
    stopTimer();
    state = undefined;
    isSubscription = false;
    turnOffset = 0;
    assistantKeysByTimestamp = new Map<number, string>();
    currentAssistantKey = undefined;
    nextAssistantKey = 1;
    promptText = '';
    userEntryId = undefined;
    lastLeaf = null;
    includesUsageEntries = false;
    clearStatus(ctx);
    clearWidget(ctx);
    safeSetWorkingMessage(ctx);
  };

  const rememberAssistantKey = (message: AssistantMessage, key: string): string => {
    if (typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)) {
      assistantKeysByTimestamp.set(message.timestamp, key);
    }
    return key;
  };

  const beginAssistant = (message: AssistantMessage): string => {
    const key = rememberAssistantKey(message, `assistant:${nextAssistantKey++}`);
    currentAssistantKey = key;
    return key;
  };

  const assistantKey = (message: AssistantMessage): string => {
    if (typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)) {
      const existing = assistantKeysByTimestamp.get(message.timestamp);
      if (existing) return existing;
    }
    if (currentAssistantKey) return rememberAssistantKey(message, currentAssistantKey);
    return beginAssistant(message);
  };

  const refreshWorking = (ctx: ExtensionContext): void => {
    if (!state?.active) return;
    safeSetWorkingMessage(
      ctx,
      formatMeter(
        'Working',
        activeElapsedMs(state, runtime.now()),
        snapshotTotals(state),
        isSubscription,
        snapshotActivity(state),
      ),
    );
  };

  const collectEntries = ({ sessionManager }: ExtensionContext): void => {
    if (!state) return;
    const leaf = sessionManager.getLeafId();
    if (leaf === lastLeaf) return;

    let id = leaf;
    let firstUserId: string | undefined;
    const seen = new Set<string>();
    while (id && id !== lastLeaf && !seen.has(id)) {
      seen.add(id);
      const entry = sessionManager.getEntry(id);
      if (!entry) break;
      if (entry.type === 'message' && entry.message.role === 'user') firstUserId = entry.id;
      if (isStandaloneUsage(entry)) {
        finalizeMessageUsage(state, `usage:${entry.id}`, entry.usage);
        includesUsageEntries = true;
      }
      id = entry.parentId;
    }
    userEntryId ??= firstUserId;
    lastLeaf = leaf;
  };

  const startTimer = (ctx: ExtensionContext): void => {
    stopTimer();
    timer = runtime.setInterval(() => {
      collectEntries(ctx);
      refreshWorking(ctx);
    }, TICK_MS);
  };

  pi.registerCommand('meter', {
    description: 'Show prompt history and usage trends',
    handler: async (_args, ctx) => {
      if (ctx.mode !== 'tui') {
        ctx.ui.notify('/meter requires TUI mode', 'warning');
        return;
      }

      await ctx.waitForIdle();
      let catalog;
      try {
        catalog = await services.listProjectHistory(ctx.cwd);
      } catch (error) {
        ctx.ui.notify(`Unable to read prompt history: ${error instanceof Error ? error.message : String(error)}`, 'warning');
        return;
      }

      const result = await ctx.ui.custom<MeterViewAction>(
        (tui, theme, _keybindings, done) =>
          services.createMeterView(tui, theme, catalog, done, {
            currentSessionPath: ctx.sessionManager.getSessionFile(),
          }),
      );

      if (result.action === 'navigate') {
        await services.navigateToHistoryPrompt(ctx, {
          sessionPath: result.sessionPath,
          userEntryId: result.userEntryId,
        });
        return;
      }
    },
  });

  pi.on('session_start', (_event, ctx) => {
    clearPromptState(ctx);
  });

  pi.on('session_shutdown', (_event, ctx) => {
    clearPromptState(ctx);
  });

  pi.on('before_agent_start', (event, ctx) => {
    clearPromptState(ctx);
    if (event.messageType !== 'user') return;
    const hasPromptContent = event.prompt.trim().length > 0 || (event.images?.length ?? 0) > 0;
    if (!hasPromptContent) return;
    lastLeaf = ctx.sessionManager.getLeafId();
    state = createPromptMeter(runtime.now());
    isSubscription = billingMethod(ctx) === 'subscription';
    promptText = event.prompt;
    refreshWorking(ctx);
    startTimer(ctx);
  });

  pi.on('agent_start', () => {
    if (!state?.active) return;
    turnOffset = snapshotActivity(state).turns;
  });

  pi.on('turn_start', (event) => {
    if (!state?.active) return;
    recordTurn(state, turnOffset + event.turnIndex);
  });

  pi.on('tool_execution_start', (event) => {
    if (!state?.active) return;
    recordToolCall(state, event.toolCallId);
  });

  pi.on('message_start', (event) => {
    if (!state?.active) return;
    if (event.message.role === 'assistant') beginAssistant(event.message);
  });

  pi.on('message_update', (event, ctx) => {
    if (!state?.active || event.message.role !== 'assistant') return;
    setStreamingUsage(state, assistantKey(event.message), event.message.usage);
    refreshWorking(ctx);
  });

  pi.on('message_end', (event, ctx) => {
    if (!state?.active) return;

    if (event.message.role === 'assistant') {
      const key = assistantKey(event.message);
      finalizeMessageUsage(state, key, event.message.usage);
      const { stopReason } = event.message;
      setOutcome(state, stopReason === 'aborted' || stopReason === 'error' ? stopReason : 'completed');
      if (currentAssistantKey === key) currentAssistantKey = undefined;
    } else if (event.message.role === 'toolResult') {
      if (!event.message.toolCallId) return;
      finalizeMessageUsage(state, `tool:${event.message.toolCallId}`, event.message.usage);
    } else {
      return;
    }

    refreshWorking(ctx);
  });

  pi.on('session_compact', (event, ctx) => {
    if (!state?.active) return;
    addCompactionUsage(state, `compaction:${event.compactionEntry.id}`, event.compactionEntry.usage);
    refreshWorking(ctx);
  });

  pi.on('ui_prompt_start', (_event, ctx) => {
    if (!state?.active) return;
    pausePromptMeter(state, runtime.now());
    refreshWorking(ctx);
  });

  pi.on('ui_prompt_end', (_event, ctx) => {
    if (!state?.active) return;
    resumePromptMeter(state, runtime.now());
    refreshWorking(ctx);
  });

  pi.on('agent_before_settle', (event) => {
    if (!state?.active) return;
    setOutcome(state, event.outcome);
  });

  pi.on('agent_settled', (event, ctx) => {
    if (!state?.active) return;
    if (event.aborted) setOutcome(state, 'aborted');

    const settledAt = runtime.now();
    resumePromptMeter(state, settledAt);
    const elapsedMs = activeElapsedMs(state, settledAt);
    const activity = snapshotActivity(state);

    state.active = false;
    stopTimer();
    safeSetWorkingMessage(ctx);
    clearStatus(ctx);
    clearWidget(ctx);
    let persisted = false;

    try {
      collectEntries(ctx);
      const usage = snapshotTotals(state);
      if (userEntryId) {
        pi.appendEntry<MeterHistoryRecordV1>(METER_ENTRY_TYPE, {
          userEntryId,
          prompt: promptText,
          startedAt: state.startedAtMs,
          endedAt: settledAt,
          durationMs: elapsedMs,
          input: usage.input,
          output: usage.output,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
          cost: usage.cost,
          ...(usage.costFromProvider ? { costFromProvider: true } : {}),
          ...(includesUsageEntries ? { includesUsageEntries: true } : {}),
          turns: activity.turns,
          toolCalls: activity.toolCalls,
          compactions: activity.compactions,
          transcript: true,
          billing: billingMethod(ctx),
          outcome: historyOutcome(state.outcome),
        });
        persisted = true;
      }
    } catch {
      // appendEntry can throw after persistence; retrying could duplicate the meter.
    }

    if (!persisted) {
      try {
        ctx.ui.notify('Prompt meter transcript unavailable; no fallback meter was created.', 'warning');
      } catch {
        // Notifications are best-effort.
      }
    }
  });
}

export default function piPromptMeter(pi: ExtensionAPI): void {
  registerPromptMeter(pi);
}
