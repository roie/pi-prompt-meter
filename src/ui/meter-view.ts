import type { ThemeColor } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth, type Component, type TUI } from '@earendil-works/pi-tui';
import type { ProjectHistoryCatalog } from '../history/catalog.ts';
import { monthKeyFromMs } from '../history/catalog.ts';
import type { SessionHistorySummary } from '../history/types.ts';
import {
  addRowsToTrendDataset,
  aggregateTrendDatasetSummary,
  createTrendDataset,
  type TrendDataset,
  type TrendRange,
  type TrendSummaryBucket,
} from '../trends.ts';
import { renderHistory, type PromptSelection, type MeterTheme } from './render-history.ts';
import { renderTrendSections, type TrendRenderSections } from './render-trends.ts';

export type MeterViewAction =
  | { action: 'close' }
  | { action: 'navigate'; sessionPath: string; userEntryId: string };

type MeterTab = 'history' | 'trends';
const RANGES: TrendRange[] = ['7d', '30d', '3mo', '6mo', '1y', 'all'];

type MeterCatalog = Pick<ProjectHistoryCatalog,
  'initialMonth' | 'shiftMonth' | 'sessionsForMonth' | 'loadDetails' | 'forEachSessionRows' | 'warnings'
>;

function themeFg(theme: MeterTheme, role: ThemeColor, value: string): string {
  try { return theme.fg?.(role, value) ?? value; } catch { return value; }
}

function themeBold(theme: MeterTheme, value: string): string {
  try { return theme.bold?.(value) ?? value; } catch { return value; }
}

function themeUnderline(theme: MeterTheme, value: string): string {
  try { return theme.underline?.(value) ?? value; } catch { return value; }
}

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

export interface MeterViewOptions {
  currentSessionPath?: string;
  now?: Date;
}

export class MeterView implements Component {
  private tab: MeterTab = 'history';
  private month: string;
  private sessions: SessionHistorySummary[] = [];
  private selected?: PromptSelection;
  private range: TrendRange = '30d';
  private trendDataset: TrendDataset | undefined;
  private buckets: TrendSummaryBucket[] = [];
  private pending: Promise<void> = Promise.resolve();
  private closed = false;
  private monthLoadGeneration = 0;

  private readonly tui: TUI;
  private readonly theme: MeterTheme;
  private readonly catalog: MeterCatalog;
  private readonly done: (result: MeterViewAction) => void;
  private readonly currentSessionPath?: string;
  private readonly now: Date;
  private readonly currentMonth: string;

  private constructor(tui: TUI, theme: MeterTheme, catalog: MeterCatalog, done: (result: MeterViewAction) => void, options: MeterViewOptions) {
    this.tui = tui;
    this.theme = theme;
    this.catalog = catalog;
    this.done = done;
    this.currentSessionPath = options.currentSessionPath;
    this.now = options.now ?? new Date();
    this.currentMonth = monthKeyFromMs(this.now.getTime());
    this.month = this.currentMonth;
  }

  static async create(
    tui: TUI,
    theme: MeterTheme,
    catalog: MeterCatalog,
    done: (result: MeterViewAction) => void,
    options: MeterViewOptions = {},
  ): Promise<MeterView> {
    const view = new MeterView(tui, theme, catalog, done, options);
    const initial = await view.catalog.initialMonth(view.now);
    if (initial && initial <= view.currentMonth) view.month = initial;
    await view.loadMonth(false);
    return view;
  }

  snapshot() {
    return {
      tab: this.tab,
      month: this.month,
      sessions: this.sessions,
      selected: this.selected ? { ...this.selected } : undefined,
      range: this.range,
    };
  }

  whenIdle(): Promise<void> {
    return this.pending;
  }

  private setPending(work: Promise<void>): void {
    this.pending = work.catch(() => {}).then(() => { this.tui.requestRender(); });
  }

  private chooseDefaultSelection(): void {
    const prompts = this.selectablePrompts();
    this.selected = prompts.find(prompt => prompt.sessionPath === this.currentSessionPath) ?? prompts[0];
  }

  private async loadMonth(requestRender = true): Promise<void> {
    const month = this.month;
    const generation = ++this.monthLoadGeneration;
    this.sessions = [];
    this.selected = undefined;
    const headers = await this.catalog.sessionsForMonth(month);
    const sessions: SessionHistorySummary[] = [];
    for (const header of headers) {
      const details = await this.catalog.loadDetails(header.sessionPath);
      sessions.push(details ?? header);
    }
    if (generation !== this.monthLoadGeneration || month !== this.month || this.closed) return;
    this.sessions = sessions;
    this.chooseDefaultSelection();
    if (requestRender) this.tui.requestRender();
  }

  private changeMonth(delta: number): void {
    const month = this.catalog.shiftMonth(this.month, delta);
    if (month > this.currentMonth) return;
    this.month = month;
    this.setPending(this.loadMonth(false));
  }

  private selectablePrompts(): PromptSelection[] {
    const prompts: PromptSelection[] = [];
    for (const session of this.sessions) {
      for (const [rowIndex, row] of session.rows.entries()) {
        prompts.push({ sessionPath: session.sessionPath, rowIndex, userEntryId: row.userEntryId });
      }
    }
    return prompts;
  }

  private moveSelection(delta: number): void {
    const prompts = this.selectablePrompts();
    if (prompts.length === 0) return;
    const selectedIndex = this.selected
      ? prompts.findIndex(
          (prompt) =>
            prompt.sessionPath === this.selected?.sessionPath
            && prompt.rowIndex === this.selected?.rowIndex,
        )
      : -1;
    const nextIndex = Math.max(0, Math.min(prompts.length - 1, (selectedIndex < 0 ? 0 : selectedIndex) + delta));
    this.selected = prompts[nextIndex];
    this.tui.requestRender();
  }

  private activateSelection(): void {
    if (!this.selected) return;
    this.closed = true;
    this.done({
      action: 'navigate',
      sessionPath: this.selected.sessionPath,
      userEntryId: this.selected.userEntryId,
    });
  }

  private recomputeTrends(): void {
    this.buckets = this.trendDataset
      ? aggregateTrendDatasetSummary(this.trendDataset, this.range, this.now)
      : [];
  }

  private ensureTrendRows(): void {
    if (this.trendDataset) {
      this.recomputeTrends();
      return;
    }
    this.setPending((async () => {
      const dataset = createTrendDataset();
      await this.catalog.forEachSessionRows((rows) => addRowsToTrendDataset(dataset, rows));
      this.trendDataset = dataset;
      this.recomputeTrends();
    })());
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, 'escape')) {
      this.closed = true;
      this.done({ action: 'close' });
      return;
    }
    if (matchesKey(data, 'tab')) {
      this.tab = this.tab === 'history' ? 'trends' : 'history';
      if (this.tab === 'trends') this.ensureTrendRows();
      this.tui.requestRender();
      return;
    }

    if (this.tab === 'history') {
      if (matchesKey(data, 'left')) this.changeMonth(-1);
      else if (matchesKey(data, 'right')) this.changeMonth(1);
      else if (matchesKey(data, 'up')) this.moveSelection(-1);
      else if (matchesKey(data, 'down')) this.moveSelection(1);
      else if (matchesKey(data, 'return') || matchesKey(data, 'enter')) this.activateSelection();
      return;
    }

    const rangeIndex = RANGES.indexOf(this.range);
    if (matchesKey(data, 'right')) this.range = RANGES[Math.min(RANGES.length - 1, rangeIndex + 1)]!;
    else if (matchesKey(data, 'left')) this.range = RANGES[Math.max(0, rangeIndex - 1)]!;
    else return;
    this.recomputeTrends();
    this.tui.requestRender();
  }

  private contentWidth(width: number): number {
    return Math.max(1, Math.min(Math.floor(width), 108));
  }

  private header(width: number): string[] {
    const tabLabel = (label: string, active: boolean): string => {
      const styled = active ? themeUnderline(this.theme, themeBold(this.theme, label)) : label;
      return themeFg(this.theme, active ? 'accent' : 'muted', styled);
    };
    return [
      truncateToWidth(themeFg(this.theme, 'accent', themeBold(this.theme, 'Prompt Meter')), width, '…'),
      '',
      truncateToWidth(`${tabLabel('History', this.tab === 'history')}   ${tabLabel('Trends', this.tab === 'trends')}`, width, '…'),
      '',
    ];
  }

  private footer(width: number): string[] {
    const note = this.tab === 'history'
      ? '≈ marks duration reconstructed from historical session timestamps.'
      : 'Activity bars are relative to Time within the selected range.';
    const hints: Array<[string, string]> = this.tab === 'history'
      ? [['↑↓', 'Navigate'], ['←→', 'Month'], ['Enter', 'Jump'], ['Tab', 'Trends'], ['Esc', 'Close']]
      : [['←→', 'Range'], ['Tab', 'History'], ['Esc', 'Close']];
    const controls = hints.map(([key, action]) =>
      themeFg(this.theme, 'dim', key) + themeFg(this.theme, 'muted', ` ${action}`),
    ).join(themeFg(this.theme, 'dim', ' · '));
    const lines = [truncateToWidth(themeFg(this.theme, 'dim', note), width, '…')];
    const warningCount = this.catalog.warnings?.length ?? 0;
    if (warningCount > 0) {
      const warning = `⚠ ${warningCount} unreadable session${warningCount === 1 ? '' : 's'} skipped`;
      lines.push(truncateToWidth(themeFg(this.theme, 'warning', warning), width, '…'));
    }
    lines.push('');
    lines.push(truncateToWidth(controls, width, '…'));
    return lines;
  }

  private availableBodyLines(footerLines: number): number | undefined {
    const terminalRows = this.tui.terminal?.rows;
    if (!terminalRows) return undefined;
    const headerLines = 4;
    const piChromeReserve = 3;
    return Math.max(3, terminalRows - headerLines - footerLines - piChromeReserve);
  }

  private historyViewport(lines: string[], maxLines: number | undefined): string[] {
    if (!maxLines || lines.length <= maxLines) return lines;
    const headerCount = Math.min(2, lines.length);
    const header = lines.slice(0, headerCount);
    const body = lines.slice(headerCount);
    const bodyLimit = Math.max(1, maxLines - headerCount);
    const selectedIndex = body.findIndex((line) => stripAnsi(line).trimStart().startsWith('› '));
    const center = selectedIndex < 0 ? 0 : selectedIndex;
    const start = Math.max(0, Math.min(body.length - bodyLimit, center - Math.floor(bodyLimit / 2)));
    return [...header, ...body.slice(start, start + bodyLimit)];
  }

  private trendsViewport({ headers: header, rows: body }: TrendRenderSections, maxLines: number | undefined): string[] {
    const lines = [...header, ...body];
    if (!maxLines || lines.length <= maxLines) return lines;
    const bodyLimit = Math.max(1, maxLines - header.length);
    if (body.length <= bodyLimit) return lines;
    if (bodyLimit === 1) return [...header, body.at(-1)!];
    const visibleCount = bodyLimit - 1;
    const omitted = Math.max(0, body.length - visibleCount);
    return [
      ...header,
      themeFg(this.theme, 'muted', `… ${omitted} earlier row${omitted === 1 ? '' : 's'}`),
      ...body.slice(-visibleCount),
    ];
  }

  render(width: number): string[] {
    const indent = ' '.repeat(Math.min(2, Math.max(0, Math.floor(width) - 1)));
    const contentWidth = Math.max(1, this.contentWidth(width) - indent.length);
    let header = this.header(contentWidth);
    let footer = this.footer(contentWidth);
    const terminalRows = this.tui.terminal?.rows;
    const frameLimit = terminalRows ? Math.max(0, terminalRows - 3) : undefined;
    let sections: TrendRenderSections | undefined;
    let bodyLimit = this.availableBodyLines(footer.length);
    if (this.tab === 'trends') {
      const options = { range: this.range, buckets: this.buckets, width: contentWidth, theme: this.theme };
      sections = renderTrendSections(options);
      const minimumRows = Math.min(2, sections.rows.length);
      if (frameLimit !== undefined) {
        bodyLimit = Math.max(0, frameLimit - header.length - footer.length);
        if (sections.headers.length + minimumRows > bodyLimit) {
          header = header.filter(Boolean);
          footer = footer.filter(Boolean);
          sections.headers = sections.headers.filter(Boolean);
          bodyLimit = Math.max(0, frameLimit - header.length - footer.length);
          if (sections.headers.length + minimumRows > bodyLimit) {
            sections = renderTrendSections({ ...options, compact: true });
            sections.headers = sections.headers.filter(Boolean);
          }
        }
      }
    }
    const body = this.tab === 'history'
      ? this.historyViewport(
          renderHistory({
            month: this.month,
            canGoForward: this.month < this.currentMonth,
            sessions: this.sessions,
            selected: this.selected,
            width: contentWidth,
            theme: this.theme,
          }),
          bodyLimit,
        )
      : this.trendsViewport(
          sections!,
          bodyLimit,
        );

    const lines = [...header, ...body];
    const safeRemaining = terminalRows
      ? Math.max(0, terminalRows - 3 - lines.length - footer.length)
      : 1;
    const padding = Math.min(3, safeRemaining);
    for (let i = 0; i < padding; i++) lines.push('');
    return [...lines, ...footer].map(line => line ? indent + truncateToWidth(line, contentWidth, '…') : line);
  }
  invalidate(): void {}
}
