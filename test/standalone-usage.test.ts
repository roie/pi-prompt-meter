import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { registerPromptMeter } from '../src/index.ts';
import { excludeInheritedEntries, reconstructSessionHistory } from '../src/history/reconstruct.ts';
import { METER_ENTRY_TYPE } from '../src/history/record.ts';
import { addRowsToTrendDataset, aggregateTrendDatasetSummary, aggregateTrendSummary, createTrendDataset } from '../src/trends.ts';
import { renderHistory } from '../src/ui/render-history.ts';
import { formatMeterHistoryEntry } from '../src/ui/render-meter-entry.ts';
import { renderTrends } from '../src/ui/render-trends.ts';

const timestamp = Date.now();
const meta = { id: 'test', path: '/session', createdMs: timestamp, modifiedMs: timestamp };
const usage = (input: number, totalFromProvider = true) => ({
  input, output: 1, cacheRead: 2, cacheWrite: 3, totalTokens: input + 6,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: input / 100, totalFromProvider },
});

function setup() {
  const manager = SessionManager.inMemory('/project');
  const handlers = new Map<string, (event: any, ctx: any) => void>();
  let tick: () => void;
  let working: string | undefined;
  const ctx = {
    sessionManager: manager, modelRegistry: {},
    ui: { setStatus() {}, setWorkingMessage(text?: string) { working = text; }, setWidget() {} },
  };
  registerPromptMeter({
    on(name, handler) { handlers.set(name, handler); return () => {}; },
    registerCommand() {},
    registerEntryRenderer() {},
    appendEntry(type, data) { manager.appendCustomEntry(type, data); },
  }, {
    now: () => timestamp,
    setInterval(callback) { tick = callback; return 1; },
    clearInterval() {},
  });
  const emit = (type: string, event = {}) => handlers.get(type)!({ type, ...event }, ctx);
  return { manager, emit, refresh() { tick(); return working; } };
}

test('standalone usage is counted once across ticks, settlement, transcript, History and Trends', () => {
  const { manager, emit, refresh } = setup();
  manager.appendUsage('subagent', 'test', 'previous', usage(900));
  emit('before_agent_start', { messageType: 'user', prompt: 'First' });
  const user = { role: 'user' as const, content: 'First', timestamp };
  emit('message_start', { message: user });
  manager.appendMessage(user);
  const message = {
    role: 'assistant' as const, content: [], api: 'openai-responses' as const, provider: 'test', model: 'main',
    timestamp, usage: usage(100), stopReason: 'stop' as const,
  };
  emit('message_start', { message });
  manager.appendMessage(message);
  emit('message_end', { message });
  manager.appendUsage('cache_warm', 'test', 'main', usage(500, false));
  manager.appendUsage('subagent', 'test', 'child', usage(50));
  assert.match(refresh()!, /↑150 .*\$1\.500✓/);
  assert.match(refresh()!, /↑150 /);
  manager.appendUsage('classifier', 'test', 'small', usage(25));
  emit('agent_settled', { aborted: false });
  const meter = manager.getLeafEntry();
  assert.ok(meter?.type === 'custom');
  assert.match(formatMeterHistoryEntry(meter.data)!.text, /↑175 ↓3 R6 W9 .*\$1\.750✓/);
  manager.appendUsage('cache_warm', 'test', 'idle', usage(800));
  manager.appendUsage('subagent', 'test', 'idle', usage(999));
  const summary = reconstructSessionHistory(manager.getEntries(), meta);
  assert.equal(summary.rows.length, 1);
  assert.equal(summary.totals.input, 175);
  const history = renderHistory({ sessions: [summary], month: '2026-10', width: 150 });
  assert.equal(history.filter(line => line.includes('$1.750✓')).length, 2);
  const dataset = createTrendDataset();
  addRowsToTrendDataset(dataset, summary.rows);
  const buckets = aggregateTrendDatasetSummary(dataset, '7d', new Date(timestamp));
  assert.match(renderTrends({ range: '7d', buckets, width: 150 }).join('\n'), /\$1\.750✓/);
});

test('legacy sessions and old settled records include standalone usage without changing saved data', () => {
  const manager = SessionManager.inMemory('/project');
  const userEntryId = manager.appendMessage({ role: 'user', content: 'First', timestamp });
  manager.appendUsage('subagent', 'test', 'child', usage(50));
  manager.appendUsage('cache_warm', 'test', 'main', usage(900, false));
  const parent = manager.getEntries();
  const legacy = reconstructSessionHistory(parent, meta);
  assert.equal(legacy.totals.input, 50);
  assert.equal(legacy.totals.costFromProvider, true);
  const record = {
    userEntryId, prompt: 'First', startedAt: timestamp, endedAt: timestamp, durationMs: 0,
    input: 100, output: 1, cacheRead: 2, cacheWrite: 3, cost: 1, billing: 'metered', outcome: 'completed',
  };
  manager.appendCustomEntry(METER_ENTRY_TYPE, record);
  const summary = reconstructSessionHistory(manager.getEntries(), meta);
  assert.equal(summary.totals.input, 150);
  assert.equal(summary.totals.cost, 1.5);
  assert.equal(record.input, 100);
});

test('fork totals exclude inherited usage and mixed trend totals lose the provider marker', () => {
  const manager = SessionManager.inMemory('/project');
  manager.appendMessage({ role: 'user', content: 'First', timestamp });
  manager.appendUsage('subagent', 'test', 'child', usage(50));
  const inherited = manager.getEntries();
  const legacy = reconstructSessionHistory(inherited, meta);
  manager.appendUsage('subagent', 'test', 'other', usage(20, false));
  const fork = reconstructSessionHistory(excludeInheritedEntries(manager.getEntries(), inherited), meta);
  assert.equal(fork.totals.input, 20);
  const rows = [...legacy.rows, ...fork.rows];
  const dataset = createTrendDataset();
  addRowsToTrendDataset(dataset, rows);
  const direct = aggregateTrendSummary(rows, '7d', new Date(timestamp));
  assert.equal(direct.at(-1)?.costFromProvider, false);
  assert.deepEqual(aggregateTrendDatasetSummary(dataset, '7d', new Date(timestamp)), direct);
});

test('a follow-up after a live refresh keeps the original prompt and its usage', () => {
  const { manager, emit, refresh } = setup();
  manager.appendMessage({ role: 'user', content: 'Old prompt', timestamp });
  manager.appendUsage('subagent', 'test', 'previous', usage(900));
  emit('before_agent_start', { messageType: 'user', prompt: 'First' });
  const userEntryId = manager.appendMessage({ role: 'user', content: 'First', timestamp });
  manager.appendUsage('subagent', 'test', 'child', usage(30));
  assert.match(refresh()!, /↑30 /);
  manager.appendMessage({ role: 'user', content: 'Follow-up', timestamp });
  manager.appendUsage('subagent', 'test', 'child', usage(20));
  emit('agent_settled', { aborted: true });
  const meter = manager.getLeafEntry();
  assert.ok(meter?.type === 'custom');
  assert.equal(meter.data.userEntryId, userEntryId);
  assert.equal(meter.data.input, 50);
  assert.equal(meter.data.outcome, 'canceled');
});

test('custom extension runs do not create a user meter', () => {
  const { manager, emit } = setup();
  emit('before_agent_start', { messageType: 'custom', prompt: 'not a user prompt' });
  const message = { role: 'user' as const, content: 'queued', timestamp };
  emit('message_start', { message });
  manager.appendMessage(message);
  emit('agent_settled', { aborted: false });
  assert.equal(manager.getLeafEntry()?.type, 'message');
});
