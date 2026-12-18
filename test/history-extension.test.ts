import test from 'node:test';
import assert from 'node:assert/strict';

import { registerPromptMeter } from '../src/index.ts';
import { formatTimeRange } from '../src/ui/time-range.ts';

class FakePi {
  handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  commands = new Map<string, { handler: (args: string, ctx: any) => unknown }>();
  appended: Array<{ customType: string; data: any }> = [];
  renderers = new Map<string, (entry: any, options: any, theme: any) => any>();

  on(name: string, handler: (event: any, ctx: any) => unknown) {
    const list = this.handlers.get(name) ?? [];
    list.push(handler);
    this.handlers.set(name, list);
    return () => {};
  }

  registerCommand(name: string, command: { handler: (args: string, ctx: any) => unknown }) {
    this.commands.set(name, command);
  }

  registerEntryRenderer(customType: string, renderer: (entry: any, options: any, theme: any) => any) {
    this.renderers.set(customType, renderer);
  }

  appendEntry(customType: string, data: any) {
    this.appended.push({ customType, data });
  }

  async emit(name: string, event: any, ctx: any) {
    for (const handler of this.handlers.get(name) ?? []) await handler(event, ctx);
  }

  async runCommand(name: string, ctx: any) {
    await this.commands.get(name)!.handler('', ctx);
  }
}

class Clock {
  nowMs = 0;
  now = () => this.nowMs;
  setInterval = () => 1;
  clearInterval = () => {};
  advance(ms: number) {
    this.nowMs += ms;
  }
}

function usage(
  input = 100,
  output = 20,
  cacheRead = 300,
  cacheWrite = 4,
  cost = 0.025,
) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { total: cost },
  };
}

function context(entries: any[] = [], subscription: boolean | 'unknown' = true) {
  const widgets = new Map<string, { lines: string[] }>();
  const working: Array<string | undefined> = [];
  const modelRegistry = subscription === 'unknown'
    ? {}
    : { isUsingOAuth: () => subscription };

  return {
    mode: 'tui',
    cwd: '/project',
    sessionManager: {
      getLeafId: () => entries.at(-1)?.id ?? null,
      getEntry: (id: string) => entries.find(entry => entry.id === id),
      getSessionFile: () => '/current',
    },
    model: subscription === 'unknown' ? undefined : { provider: 'x', id: 'm' },
    modelRegistry,
    waitForIdle: async () => {},
    navigateTree: async () => ({ cancelled: false }),
    switchSession: async () => ({ cancelled: false }),
    ui: {
      theme: {
        fg: (role: string, text: string) => role === 'dim' ? `[dim]${text}[/dim]` : text,
      },
      setStatus() {},
      setWorkingMessage(value?: string) {
        working.push(value);
      },
      setWidget(key: string, value?: string[]) {
        if (value) widgets.set(key, { lines: value });
        else widgets.delete(key);
      },
      notify() {},
      custom: async () => ({ action: 'close' }),
    },
    widgets,
    working,
  };
}

function transcriptMeterText(pi: FakePi, ctx: any, index = 0): string | undefined {
  const renderer = pi.renderers.get('pi-prompt-meter/v1');
  const data = pi.appended[index]?.data;
  if (!renderer || !data) return undefined;
  const component = renderer({ data }, { expanded: false }, ctx.ui.theme);
  return component?.render?.(160)?.[0]?.trim();
}

async function beginPrompt(
  pi: FakePi,
  ctx: any,
  entries: any[],
  prompt = 'Fix it',
  id = 'u1',
) {
  const user = { role: 'user', content: prompt, timestamp: 1 };
  await pi.emit('before_agent_start', { type: 'before_agent_start', messageType: 'user', prompt }, ctx);
  await pi.emit('message_start', { type: 'message_start', message: user }, ctx);
  entries.push({ type: 'message', id, message: user });
}

test('settled prompt persists one exact record and renders it as a durable transcript meter', async () => {
  const pi = new FakePi();
  const clock = new Clock();
  const entries: any[] = [];
  const ctx: any = context(entries, true);
  registerPromptMeter(pi as any, clock as any);

  await beginPrompt(pi, ctx, entries);
  await pi.emit('turn_start', { type: 'turn_start', turnIndex: 0, timestamp: 1 }, ctx);
  await pi.emit('turn_start', { type: 'turn_start', turnIndex: 1, timestamp: 2 }, ctx);
  await pi.emit('turn_start', { type: 'turn_start', turnIndex: 1, timestamp: 2 }, ctx);
  await pi.emit('tool_execution_start', {
    type: 'tool_execution_start',
    toolCallId: 'tool-1',
    toolName: 'codemode',
  }, ctx);
  await pi.emit('tool_execution_start', {
    type: 'tool_execution_start',
    toolCallId: 'tool-1/1',
    toolName: 'read',
    parentToolCallId: 'tool-1',
  }, ctx);
  await pi.emit('tool_execution_start', {
    type: 'tool_execution_start',
    toolCallId: 'tool-1/1',
    toolName: 'read',
    parentToolCallId: 'tool-1',
  }, ctx);
  clock.advance(5_000);
  await pi.emit('message_end', {
    type: 'message_end',
    message: { role: 'assistant', timestamp: 2, usage: usage(100, 20, 300, 4, 0.025) },
  }, ctx);
  await pi.emit('message_end', {
    type: 'message_end',
    message: { role: 'toolResult', toolCallId: 'tool-1', usage: usage(5, 1, 10, 0, 0.001) },
  }, ctx);
  await pi.emit('session_compact', {
    type: 'session_compact',
    compactionEntry: { id: 'compact-1', usage: usage(50, 5, 100, 0, 0.01) },
  }, ctx);
  await pi.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed' }, ctx);
  await pi.emit('agent_settled', { type: 'agent_settled' }, ctx);

  assert.equal(pi.appended.length, 1);
  assert.equal(pi.appended[0]?.customType, 'pi-prompt-meter/v1');
  assert.deepEqual(
    { ...pi.appended[0]?.data, cost: undefined },
    {
      userEntryId: 'u1',
      prompt: 'Fix it',
      startedAt: 0,
      endedAt: 5_000,
      durationMs: 5_000,
      input: 155,
      output: 26,
      cacheRead: 410,
      cacheWrite: 4,
      cost: undefined,
      turns: 2,
      toolCalls: 2,
      compactions: 1,
      transcript: true,
      billing: 'subscription',
      outcome: 'completed',
    },
  );
  assert.ok(Math.abs((pi.appended[0]?.data.cost ?? 0) - 0.036) < 1e-12);
  assert.equal(ctx.widgets.has('pi-prompt-meter'), false);
  assert.equal(
    transcriptMeterText(pi, ctx),
    `[dim]Prompt Meter · ${formatTimeRange(0, 5_000, true)} · 00:05 · ↑155 ↓26 R410 W4 · ↻2 TC2 Cmp1 · $0.036 (sub)[/dim]`,
  );
});

test('history-only v1 records do not become transcript rows after reload', () => {
  const pi = new FakePi();
  const clock = new Clock();
  const ctx: any = context([], true);
  registerPromptMeter(pi as any, clock as any);

  const renderer = pi.renderers.get('pi-prompt-meter/v1');
  assert.ok(renderer);

  const component = renderer!(
    {
      data: {
        userEntryId: 'u-old',
        prompt: 'Old',
        startedAt: 0,
        endedAt: 1_000,
        durationMs: 1_000,
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        billing: 'subscription',
        outcome: 'completed',
      },
    },
    { expanded: false },
    ctx.ui.theme,
  );
  assert.equal(component, undefined);
});

test('canceled and error prompts persist their exact outcomes', async () => {
  const cases = [
    ['aborted', 'canceled', 'Canceled'],
    ['error', 'error', 'Error'],
  ] as const;

  for (const [agentOutcome, storedOutcome, label] of cases) {
    const pi = new FakePi();
    const clock = new Clock();
    const entries: any[] = [];
    const ctx: any = context(entries, false);
    registerPromptMeter(pi as any, clock as any);

    await beginPrompt(pi, ctx, entries, agentOutcome);
    clock.advance(1_500);
    await pi.emit('agent_before_settle', {
      type: 'agent_before_settle',
      outcome: agentOutcome,
    }, ctx);
    await pi.emit('agent_settled', { type: 'agent_settled' }, ctx);

    assert.equal(pi.appended[0]?.data.outcome, storedOutcome);
    assert.equal(pi.appended[0]?.data.billing, 'metered');
    assert.equal(ctx.widgets.has('pi-prompt-meter'), false);
    assert.ok((transcriptMeterText(pi, ctx) ?? '').startsWith(`${label} · ${formatTimeRange(0, 1_500, true)} · 00:01 ·`));
  }
});

test('exact history duration excludes time paused for UI input', async () => {
  const pi = new FakePi();
  const clock = new Clock();
  const entries: any[] = [];
  const ctx: any = context(entries, false);
  registerPromptMeter(pi as any, clock as any);

  await beginPrompt(pi, ctx, entries, 'Approve this');
  clock.advance(2_000);
  await pi.emit('ui_prompt_start', { type: 'ui_prompt_start' }, ctx);
  clock.advance(10_000);
  await pi.emit('ui_prompt_end', { type: 'ui_prompt_end' }, ctx);
  clock.advance(3_000);
  await pi.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed' }, ctx);
  await pi.emit('agent_settled', { type: 'agent_settled' }, ctx);

  assert.equal(pi.appended[0]?.data.startedAt, 0);
  assert.equal(pi.appended[0]?.data.endedAt, 15_000);
  assert.equal(pi.appended[0]?.data.durationMs, 5_000);
  assert.equal(ctx.widgets.has('pi-prompt-meter'), false);
  assert.ok((transcriptMeterText(pi, ctx) ?? '').includes(`Prompt Meter · ${formatTimeRange(0, 15_000, true)} · 00:05 ·`));
});

test('history billing records subscription, metered, and unknown explicitly', async () => {
  const cases = [
    [true, 'subscription'],
    [false, 'metered'],
    ['unknown', 'unknown'],
  ] as const;

  for (const [subscription, expected] of cases) {
    const pi = new FakePi();
    const clock = new Clock();
    const entries: any[] = [];
    const ctx: any = context(entries, subscription);
    registerPromptMeter(pi as any, clock as any);

    await beginPrompt(pi, ctx, entries, expected);
    await pi.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed' }, ctx);
    await pi.emit('agent_settled', { type: 'agent_settled' }, ctx);

    assert.equal(pi.appended[0]?.data.billing, expected);
  }
});

test('persistence failures do not affect live meter', async () => {
  const pi = new FakePi();
  const clock = new Clock();
  const entries: any[] = [];
  const ctx: any = context(entries, false);
  registerPromptMeter(pi as any, clock as any);

  await beginPrompt(pi, ctx, entries, 'x');
  pi.appendEntry = () => {
    throw new Error('disk');
  };
  await pi.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'aborted' }, ctx);
  await assert.doesNotReject(() => pi.emit('agent_settled', { type: 'agent_settled' }, ctx));
  assert.equal(ctx.widgets.size, 0);
  assert.equal(ctx.working.at(-1), undefined);
  assert.equal(pi.appended.length, 0);
});

test('session startup performs no history listing or parsing', async () => {
  const pi = new FakePi();
  const clock = new Clock();
  let historyReads = 0;
  registerPromptMeter(pi as any, clock as any, {
    listProjectHistory: async () => {
      historyReads++;
      throw new Error('history should be lazy');
    },
    createMeterView: async () => {
      throw new Error('view should not open');
    },
    navigateToHistoryPrompt: async () => 'unavailable',
  } as any);

  const ctx: any = context();
  await pi.emit('session_start', { type: 'session_start', reason: 'startup' }, ctx);
  assert.equal(historyReads, 0);
});

test('history read failures are isolated from ordinary live-meter prompts', async () => {
  const pi = new FakePi();
  const clock = new Clock();
  let historyReads = 0;
  registerPromptMeter(pi as any, clock as any, {
    listProjectHistory: async () => {
      historyReads++;
      throw new Error('broken history');
    },
    createMeterView: async () => {
      throw new Error('broken history');
    },
    navigateToHistoryPrompt: async () => 'unavailable',
  } as any);

  const entries: any[] = [];
  const ctx: any = context(entries, false);
  await beginPrompt(pi, ctx, entries, 'normal prompt');
  clock.advance(2_000);
  await pi.emit('agent_before_settle', { type: 'agent_before_settle', outcome: 'completed' }, ctx);
  await pi.emit('agent_settled', { type: 'agent_settled' }, ctx);

  assert.equal(historyReads, 0);
  assert.equal(ctx.widgets.has('pi-prompt-meter'), false);
  assert.ok((transcriptMeterText(pi, ctx) ?? '').includes(`Prompt Meter · ${formatTimeRange(0, 2_000, true)} · 00:02 ·`));
});

test('/meter is lazy, TUI-only, and delegates navigation target', async () => {
  const pi = new FakePi();
  const clock = new Clock();
  let lists = 0;
  let navigated: any;
  registerPromptMeter(pi as any, clock as any, {
    listProjectHistory: async (cwd: string) => {
      lists++;
      assert.equal(cwd, '/project');
      return {} as any;
    },
    createMeterView: async (_t: any, _th: any, _c: any, done: any) => {
      done({ action: 'navigate', sessionPath: '/old', userEntryId: 'u9' });
      return { render: () => [] };
    },
    navigateToHistoryPrompt: async (_ctx: any, target: any) => {
      navigated = target;
      return 'navigated';
    },
  } as any);

  assert.equal(lists, 0);
  const ctx: any = context();
  ctx.ui.custom = async (factory: any) => await new Promise(async (resolve) => {
    await factory({ requestRender() {} }, ctx.ui.theme, {}, resolve);
  });
  await pi.runCommand('meter', ctx);
  assert.equal(lists, 1);
  assert.deepEqual(navigated, { sessionPath: '/old', userEntryId: 'u9' });

  const print: any = context();
  print.mode = 'print';
  const notices: string[] = [];
  print.ui.notify = (message: string) => notices.push(message);
  await pi.runCommand('meter', print);
  assert.equal(lists, 1);
  assert.match(notices[0] ?? '', /requires TUI/i);
});
