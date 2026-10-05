import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleWidth } from '@earendil-works/pi-tui';

import { MeterView } from '../src/ui/meter-view.ts';
import { reconstructSessionHistory } from '../src/history/reconstruct.ts';
import type { SessionHistorySummary } from '../src/history/types.ts';

const sep = new Date(2026, 8, 30, 10).getTime();
const aug = new Date(2026, 7, 20, 10).getTime();

function summary(path: string, startedAt: number): SessionHistorySummary {
  return {
    sessionId: path,
    sessionPath: path,
    createdMs: startedAt,
    modifiedMs: startedAt,
    rows: [{
      sessionId: path,
      sessionPath: path,
      userEntryId: 'u',
      prompt: 'Prompt',
      startedAt,
      endedAt: startedAt + 1000,
      durationMs: 1000,
      durationApproximate: false,
      input: 1,
      output: 1,
      cacheRead: 1,
      cacheWrite: 0,
      cost: .001,
      billing: 'metered',
      outcome: 'completed',
      exact: true,
    }],
    startedAt,
    endedAt: startedAt + 1000,
    durationMs: 1000,
    durationApproximate: false,
    totals: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0, cost: .001 },
  };
}

class FakeCatalog {
  byMonth = new Map([
    ['2026-09', [summary('/current', sep), summary('/other', sep - 1000)]],
    ['2026-08', [summary('/aug', aug)]],
  ]);

  async initialMonth() { return '2026-09'; }
  shiftMonth(key: string, delta: number) {
    const [y, m] = key.split('-').map(Number);
    const d = new Date(y!, m! - 1 + delta, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  async sessionsForMonth(key: string) { return this.byMonth.get(key) ?? []; }
  async loadDetails(path: string) {
    return [...this.byMonth.values()].flat().find((s) => s.sessionPath === path);
  }
  async forEachSessionRows(visit: (rows: any[]) => void | Promise<void>) {
    for (const session of [...this.byMonth.values()].flat()) await visit(session.rows);
  }
}

class FakeTui {
  requests = 0;
  terminal = { rows: 24 };
  requestRender() { this.requests++; }
}

async function makeView() {
  const tui = new FakeTui();
  let result: any;
  const view = await MeterView.create(
    tui as any,
    {} as any,
    new FakeCatalog() as any,
    (r) => { result = r; },
    { currentSessionPath: '/current', now: new Date(2026, 8, 30, 12) },
  );
  return { view, tui, getResult: () => result };
}

test('History starts with prompts nested for the selected month and selects the current-session prompt', async () => {
  const { view } = await makeView();
  const state = view.snapshot();
  assert.equal(state.mode, 'history');
  assert.equal(state.month, '2026-09');
  assert.deepEqual(state.selected, { kind: 'prompt', sessionPath: '/current', rowIndex: 0, userEntryId: 'u' });
  assert.equal(state.sessions.every((session) => session.rows.length > 0), true);
});

test('month paging loads that month prompts and resets selection to its first prompt', async () => {
  const { view } = await makeView();
  view.handleInput('\u001b[D');
  await view.whenIdle();
  const state = view.snapshot();
  assert.equal(state.month, '2026-08');
  assert.deepEqual(state.selected, { kind: 'prompt', sessionPath: '/aug', rowIndex: 0, userEntryId: 'u' });
});

test('History ignores forward paging at the current month without clearing selection or loading', async () => {
  const catalog = new FakeCatalog();
  const loads: string[] = [];
  const original = catalog.sessionsForMonth.bind(catalog);
  catalog.sessionsForMonth = async key => { loads.push(key); return original(key); };
  const tui = new FakeTui();
  const view = await MeterView.create(tui as any, {}, catalog, () => {}, {
    currentSessionPath: '/current', now: new Date(2026, 8, 30, 12),
  });
  view.handleInput('\u001b[B');
  const before = view.snapshot();
  const renderRequests = tui.requests;
  for (let i = 0; i < 3; i++) view.handleInput('\u001b[C');
  await view.whenIdle();
  assert.deepEqual(view.snapshot(), before);
  assert.deepEqual(loads, ['2026-09']);
  assert.equal(tui.requests, renderRequests);
  view.handleInput('\u001b[D');
  await view.whenIdle();
  view.handleInput('\u001b[C');
  await view.whenIdle();
  assert.equal(view.snapshot().month, '2026-09');
  assert.deepEqual(loads, ['2026-09', '2026-08', '2026-09']);
});

test('History permits an empty current month after older activity, including across a year boundary', async () => {
  const catalog = new FakeCatalog();
  catalog.initialMonth = async () => '2026-12';
  catalog.byMonth.clear();
  catalog.byMonth.set('2026-12', [summary('/dec', new Date(2026, 11, 31).getTime())]);
  const dimmed: string[] = [];
  const theme = { fg: (role: string, text: string) => {
    if (role === 'dim') dimmed.push(text);
    return text;
  } };
  const view = await MeterView.create(new FakeTui() as any, theme, catalog, () => {}, {
    now: new Date(2027, 0, 1, 0, 30),
  });
  view.render(108);
  assert.equal(dimmed.includes('›'), false);
  view.handleInput('\u001b[C');
  await view.whenIdle();
  assert.equal(view.snapshot().month, '2027-01');
  const lines = view.render(108);
  assert.match(lines.join('\n'), /‹ January 2027 ›/);
  assert.match(lines.join('\n'), /No history/);
  assert.equal(dimmed.includes('›'), true);
  view.handleInput('\u001b[C');
  await view.whenIdle();
  assert.equal(view.snapshot().month, '2027-01');
  view.handleInput('\u001b[D');
  await view.whenIdle();
  assert.equal(view.snapshot().month, '2026-12');
});

test('History clamps a future initial history month to the current local month', async () => {
  const catalog = new FakeCatalog();
  catalog.initialMonth = async () => '2026-10';
  const view = await MeterView.create(new FakeTui() as any, {}, catalog, () => {}, {
    now: new Date(2026, 8, 30, 23, 30),
  });
  assert.equal(view.snapshot().month, '2026-09');
});

test('overlapping month loads cannot restore stale sessions or activate stale selection', async () => {
  const catalog = new FakeCatalog();
  const july = summary('/july', new Date(2026, 6, 10).getTime());
  catalog.byMonth.set('2026-07', [july]);
  const releases = new Map<string, (sessions: SessionHistorySummary[]) => void>();
  const original = catalog.sessionsForMonth.bind(catalog);
  catalog.sessionsForMonth = key => key === '2026-09'
    ? original(key)
    : new Promise(resolve => releases.set(key, resolve));
  let result: unknown;
  const view = await MeterView.create(new FakeTui() as any, {}, catalog, r => { result = r; });
  view.handleInput('\u001b[D');
  const augustLoad = view.whenIdle();
  view.handleInput('\u001b[D');
  const julyLoad = view.whenIdle();
  assert.equal(view.snapshot().month, '2026-07');
  assert.deepEqual(view.snapshot().sessions, []);
  view.handleInput('\u001b[B');
  view.handleInput('\r');
  assert.equal(result, undefined);
  releases.get('2026-07')!([july]);
  await julyLoad;
  releases.get('2026-08')!(catalog.byMonth.get('2026-08')!);
  await augustLoad;
  assert.deepEqual(view.snapshot().sessions, [july]);
  assert.equal(view.snapshot().selected?.sessionPath, '/july');
  view.handleInput('\r');
  assert.deepEqual(result, { kind: 'navigate', sessionPath: '/july', userEntryId: 'u' });
});

test('up/down navigate prompts only and Enter always jumps to the selected prompt', async () => {
  const { view, getResult } = await makeView();

  view.handleInput('\u001b[B');
  assert.deepEqual(view.snapshot().selected, {
    kind: 'prompt',
    sessionPath: '/other',
    rowIndex: 0,
    userEntryId: 'u',
  });

  view.handleInput('\r');
  assert.deepEqual(getResult(), {
    kind: 'navigate',
    sessionPath: '/other',
    userEntryId: 'u',
  });
});

test('exact and uncovered History rows traverse independently and jump to their initiating user', async () => {
  const entry = (id: string, parentId: string | null, ms: number, extra: { type: string } & Record<string, unknown>) => ({
    id, parentId, timestamp: new Date(sep + ms).toISOString(), ...extra,
  });
  const usage = (input: number) => ({ input, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: .001 } });
  const session = reconstructSessionHistory([
    entry('u1', null, 0, { type: 'message', message: { role: 'user', content: 'First prompt' } }),
    entry('a1', 'u1', 1000, { type: 'message', message: { role: 'assistant', usage: usage(10), stopReason: 'stop' } }),
    entry('m1', 'a1', 1100, { type: 'custom', customType: 'pi-prompt-meter/v1', data: {
      userEntryId: 'u1', prompt: 'First prompt', startedAt: sep, endedAt: sep + 1000, durationMs: 1000,
      input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: .001,
      turns: 1, toolCalls: 2, compactions: 0, billing: 'metered', outcome: 'completed',
    } }),
    entry('c1', 'm1', 2000, { type: 'compaction', usage: usage(7) }),
    entry('u2', 'c1', 3000, { type: 'message', message: { role: 'user', content: 'Next prompt' } }),
    entry('a2', 'u2', 4000, { type: 'message', message: { role: 'assistant', usage: usage(20), stopReason: 'stop' } }),
  ], { id: 's', path: '/s', createdMs: sep, modifiedMs: sep + 4000 });
  assert.deepEqual(session.rows.map(row => [row.userEntryId, row.input, row.exact]), [
    ['u1', 10, true], ['u1', 7, false], ['u2', 20, false],
  ]);
  assert.deepEqual(session.totals, { input: 37, output: 3, cacheRead: 0, cacheWrite: 0, cost: .003 });
  assert.deepEqual([session.rows[0]?.turns, session.rows[0]?.toolCalls, session.rows[0]?.compactions], [1, 2, 0]);
  const unchanged = structuredClone(session);
  const catalog = new FakeCatalog();
  catalog.byMonth.set('2026-09', [session, summary('/other', sep)]);
  const create = async () => {
    const tui = new FakeTui();
    tui.terminal.rows = 40;
    let result: unknown;
    const view = await MeterView.create(tui as any, {}, catalog, r => { result = r; }, {
      currentSessionPath: '/s', now: new Date(sep),
    });
    return { view, getResult: () => result };
  };
  const assertHighlighted = (view: MeterView, prompt: string, input: number) => {
    const lines = view.render(108);
    const selectedLines = lines.flatMap((line, index) => line.includes('› ') ? [index] : []);
    assert.equal(selectedLines.length, 1, 'only the selected row is highlighted');
    assert.ok(lines[selectedLines[0]!]!.includes(`› ${prompt}`));
    assert.match(lines[selectedLines[0]! + 1]!, new RegExp(`↑${input}\\b`));
  };
  const { view } = await create();
  const expected = [['First prompt', 10], ['First prompt', 7], ['Next prompt', 20], ['Prompt', 1]] as const;
  assertHighlighted(view, ...expected[0]);
  for (const [key, index] of [
    ['\u001b[B', 1], ['\u001b[B', 2], ['\u001b[B', 3], ['\u001b[B', 3],
    ['\u001b[A', 2], ['\u001b[A', 1], ['\u001b[A', 0], ['\u001b[A', 0],
  ] as const) {
    view.handleInput(key);
    const [prompt, input] = expected[index];
    assertHighlighted(view, prompt, input);
  }
  for (let index = 0; index < 4; index++) {
    const { view: jumpView, getResult } = await create();
    for (let step = 0; step < index; step++) jumpView.handleInput('\u001b[B');
    jumpView.handleInput('\r');
    assert.deepEqual(getResult(), {
      kind: 'navigate', sessionPath: index === 3 ? '/other' : '/s', userEntryId: index === 3 ? 'u' : index === 2 ? 'u2' : 'u1',
    });
  }
  assert.deepEqual(session, unchanged, 'selection and navigation leave accounting unchanged');
});

test('selected month loads details for every session without touching other months', async () => {
  const catalog: any = new FakeCatalog();
  catalog.detailLoads = [] as string[];
  catalog.sessionsForMonth = async (key: string) =>
    (catalog.byMonth.get(key) ?? []).map((s: SessionHistorySummary) => ({ ...s, rows: [] }));
  catalog.loadDetails = async (path: string) => {
    catalog.detailLoads.push(path);
    return [...catalog.byMonth.values()].flat().find((s: SessionHistorySummary) => s.sessionPath === path);
  };

  const tui = new FakeTui();
  const view = await MeterView.create(
    tui as any,
    {} as any,
    catalog,
    () => {},
    { currentSessionPath: '/current', now: new Date(2026, 8, 30, 12) },
  );

  assert.deepEqual(catalog.detailLoads, ['/current', '/other']);
  assert.equal(view.snapshot().sessions.every((session) => session.rows.length === 1), true);

  view.handleInput('\u001b[D');
  await view.whenIdle();
  assert.deepEqual(catalog.detailLoads, ['/current', '/other', '/aug']);
});

test('tab switches History and Trends; Trends changes range only; escape closes', async () => {
  const { view, getResult } = await makeView();
  view.handleInput('\t');
  await view.whenIdle();
  assert.equal(view.snapshot().mode, 'trends');
  assert.equal(view.snapshot().range, '30d');
  assert.equal('metric' in view.snapshot(), false);
  view.handleInput('\u001b[C');
  assert.equal(view.snapshot().range, '3mo');
  view.handleInput('\u001b[D');
  assert.equal(view.snapshot().range, '30d');
  assert.match(view.render(108).at(-1) ?? '', /←→ Range · Tab History · Esc Close/);
  view.handleInput('\u001b');
  assert.deepEqual(getResult(), { kind: 'close' });
});

test('empty month renders No history and has no prompt selection', async () => {
  const { view } = await makeView();
  view.handleInput('\u001b[D');
  await view.whenIdle();
  view.handleInput('\u001b[D');
  await view.whenIdle();
  assert.match(view.render(70).join('\n'), /No history/);
  assert.equal(view.snapshot().selected, undefined);
});

test('Trends retains aggregate dataset instead of all historical prompt rows', async () => {
  const catalog: any = new FakeCatalog();
  let visits = 0;
  catalog.forEachSessionRows = async (visit: (rows: any[]) => void) => {
    for (const sessions of catalog.byMonth.values()) {
      for (const session of sessions) {
        visits++;
        visit(session.rows);
      }
    }
  };

  const tui = new FakeTui();
  const view = await MeterView.create(
    tui as any,
    {} as any,
    catalog,
    () => {},
    { currentSessionPath: '/current', now: new Date(2026, 8, 30, 12) },
  );

  view.handleInput('\t');
  await view.whenIdle();
  assert.ok(visits > 0);
  assert.equal((view as any).trendRows, undefined);
  assert.ok((view as any).trendDataset);
});

test('constrained Trends retain layout headers and count only omitted date buckets', async () => {
  const catalog = new FakeCatalog();
  const sessions = Array.from({ length: 30 }, (_, i) => summary(`/day${i}`, new Date(2026, 8, i + 1).getTime()));
  catalog.byMonth.set('2026-09', sessions);
  const view = await MeterView.create(new FakeTui() as any, {}, catalog, () => {}, { now: new Date(sep) });
  view.handleInput('\t');
  await view.whenIdle();
  for (const width of [108, 72]) {
    const lines = view.render(width);
    const dates = lines.filter(line => /^\s+Sep \d+/.test(line));
    const omitted = Number(lines.find(line => line.includes('earlier rows'))?.match(/… (\d+)/)?.[1]);
    assert.equal(omitted + dates.length, 30);
    assert.match(dates.at(-1)!, /Sep 30/);
    assert.match(dates[0]!, new RegExp(`Sep ${31 - dates.length}\\b`));
    assert.ok(lines.length <= 24);
    if (width === 108) {
      const heading = lines.findIndex(line => /Date\s+Time\s+Input\s+Output\s+Cache\s+Turns\s+Tools\s+Cmp\s+Cost\s+Activity/.test(line));
      assert.ok(heading > 0);
      assert.match(lines[heading - 1]!, /^\s+─+$/);
      assert.equal(lines[heading - 1], lines[heading + 1]);
    } else {
      assert.match(dates.at(-1)!, /Sep 30 · 00:01/);
    }
  }
});

for (const width of [108, 72]) {
  for (const height of [14, 16, 24]) {
    for (const warningCount of [0, 1]) {
      test(`Trends fits width ${width} at height ${height} with ${warningCount} warnings, labeled latest activity and controls`, async () => {
        const catalog = Object.assign(new FakeCatalog(), {
          warnings: Array.from({ length: warningCount }, () => ({ sessionPath: '/unreadable', message: 'unreadable' })),
        });
        catalog.byMonth.set('2026-09', Array.from({ length: 30 }, (_, i) => {
          const session = summary(`/day${i}`, new Date(2026, 8, i + 1).getTime());
          session.rows = session.rows.map(row => ({ ...row, turns: 3, toolCalls: 7, compactions: 0 }));
          return session;
        }));
        const tui = new FakeTui();
        tui.terminal.rows = height;
        const view = await MeterView.create(tui as any, {}, catalog, () => {}, { now: new Date(sep) });
        view.handleInput('\t');
        await view.whenIdle();
        const lines = view.render(width);
        assert.ok(lines.length <= height - 3, `${lines.length} lines exceeds ${height - 3} component budget`);
        assert.ok(lines.every(line => visibleWidth(line) <= width));
        const dates = lines.filter(line => /^\s+Sep \d+/.test(line));
        assert.match(dates.at(-1)!, /Sep 30/);
        const wideTable = lines.some(line => /Turns\s+Tools\s+Cmp\s+Cost/.test(line));
        assert.match(dates.at(-1)!, wideTable ? /R1\s+3\s+7\s+0\s+\$0\.001/ : /↻3 TC7 Cmp0/);
        const omitted = Number(lines.find(line => /earlier rows?/.test(line))?.match(/… (\d+)/)?.[1]);
        assert.equal(omitted + dates.length, 30);
        const counterLabels = wideTable ? ['Turns', 'Tools', 'Cmp'] : ['Turns', 'Tool calls', 'Compactions'];
        for (const metric of ['Time', 'Input', 'Output', 'Cache', 'Cost', 'Activity', ...counterLabels]) {
          assert.ok(lines.some(line => line.includes(metric)), `missing ${metric} label`);
        }
        assert.match(lines.at(-1)!, /←→ Range · Tab History · Esc Close/);
        assert.match(lines.join('\n'), /Range:.*30d/);
        if (warningCount) assert.match(lines.join('\n'), /1 unreadable session skipped/);
        if (width === 108 && !warningCount) {
          assert.ok(lines.some(line => /Date\s+Time\s+Input\s+Output\s+Cache\s+Turns\s+Tools\s+Cmp\s+Cost\s+Activity/.test(line)));
        }
        if (width === 72 || (height === 14 && warningCount)) {
          assert.match(lines.join('\n'), /↑Input ↓Output RCache/);
        }
      });
    }
  }
}

test('busy History keeps the selected nested prompt visible within terminal-height viewport', async () => {
  const busy = Array.from({ length: 20 }, (_, i) => summary(`/s${i}`, sep - i * 60_000));
  const catalog: any = new FakeCatalog();
  catalog.byMonth.set('2026-09', busy);
  catalog.sessionsForMonth = async (key: string) =>
    (catalog.byMonth.get(key) ?? []).map((s: SessionHistorySummary) => ({ ...s, rows: [] }));
  catalog.loadDetails = async (path: string) => busy.find((s) => s.sessionPath === path);
  catalog.forEachSessionRows = async () => {};

  const tui = new FakeTui();
  tui.terminal.rows = 14;
  const view = await MeterView.create(
    tui as any,
    {} as any,
    catalog,
    () => {},
    { currentSessionPath: '/s0', now: new Date(2026, 8, 30, 12) },
  );

  for (let i = 0; i < 20; i++) view.handleInput('\u001b[B');
  for (const height of [14, 16, 24]) {
    for (const warnings of [[], [{ sessionPath: '/unreadable', message: 'unreadable' }]]) {
      catalog.warnings = warnings;
      tui.terminal.rows = height;
      const lines = view.render(80);
      assert.ok(lines.length <= height - 3, `${lines.length} lines exceeds ${height - 3} component budget`);
      assert.match(lines.join('\n'), /› Prompt/);
      assert.match(lines.at(-1)!, /↑↓ Navigate · ←→ Month · Enter Jump · Tab Trends · Esc Close/);
      if (warnings.length) assert.match(lines.join('\n'), /1 unreadable session skipped/);
      assert.equal(lines.some((line) => /[▾▸]/.test(line)), false);
    }
  }
});

test('History and Trends use context-style inset notes and individually styled shortcuts', async () => {
  const calls: Array<[string, string]> = [];
  const theme = { fg: (role: string, text: string) => { calls.push([role, text]); return text; } };
  const tui = new FakeTui();
  const view = await MeterView.create(tui as any, theme, new FakeCatalog() as any, () => {}, {
    now: new Date(2026, 8, 30, 12),
  });
  for (const mode of ['history', 'trends']) {
    calls.length = 0;
    const lines = view.render(108);
    assert.ok(lines.filter(Boolean).every(line => line.startsWith('  ')));
    assert.ok(lines.every(line => visibleWidth(line) <= 108));
    assert.ok(calls.some(([role, text]) => role === 'dim' && text.includes(
      mode === 'history' ? '≈ marks duration' : 'Activity bars are relative',
    )));
    assert.ok(calls.some(([role, text]) => role === 'dim' && text === 'Esc'));
    assert.ok(calls.some(([role, text]) => role === 'muted' && text === ' Close'));
    assert.ok(calls.some(([role, text]) => role === 'dim' && text === ' · '));
    for (const width of [1, 20, 70, 180]) {
      assert.ok(view.render(width).every(line => visibleWidth(line) <= Math.min(width, 108)));
    }
    view.handleInput('\t');
    await view.whenIdle();
  }
});

test('meter view keeps the bounded /context-style frame with resume-style History content', async () => {
  const { view } = await makeView();
  const lines = view.render(180);
  assert.match(lines[0] ?? '', /Prompt Meter/);
  assert.equal(lines[1], '');
  assert.match(lines[2] ?? '', /History/);
  assert.match(lines[2] ?? '', /Trends/);
  assert.equal(lines.some((line) => /^─+$/.test(line)), false);
  assert.equal(lines.some((line) => line.trim() === '‹ September 2026 ›'), true);
  assert.match(lines.join('\n'), /› Prompt/);
  assert.match(lines.at(-1) ?? '', /Enter Jump/);
  assert.equal(lines.some((line) => /≈ marks duration/.test(line)), true);
  assert.ok(lines.length < 24);
  assert.equal(lines.every((line) => visibleWidth(line) <= 108), true);
});
