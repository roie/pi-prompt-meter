import type { ThemeColor } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { formatCost, formatDuration, formatOptionalActivity, formatTokens } from '../format.ts';
import {
  scaleTrendActivity,
  trendGroupingLabel,
  type TrendRange,
  type TrendSummaryBucket,
} from '../trends.ts';
import type { MeterTheme } from './render-history.ts';

const RANGES: TrendRange[] = ['7d', '30d', '3mo', '6mo', '1y', 'all'];
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

function themeFg(theme: MeterTheme | undefined, role: ThemeColor, text: string): string {
  try { return theme?.fg?.(role, text) ?? text; } catch { return text; }
}

function themeBold(theme: MeterTheme | undefined, text: string): string {
  try { return theme?.bold?.(text) ?? text; } catch { return text; }
}

function themeUnderline(theme: MeterTheme | undefined, text: string): string {
  try { return theme?.underline?.(text) ?? text; } catch { return text; }
}

function activeChoice(theme: MeterTheme | undefined, label: string, active: boolean): string {
  if (!active) return themeFg(theme, 'muted', label);
  return themeFg(theme, 'accent', themeUnderline(theme, themeBold(theme, label)));
}

function dayLabel(ms: number): string {
  const date = new Date(ms);
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

function monthLabel(ms: number): string {
  const date = new Date(ms);
  return `${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

function addDays(ms: number, days: number): number {
  const date = new Date(ms);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

function sameMonth(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
}

function weeklyLabel(ms: number): string {
  const start = new Date(ms);
  const end = new Date(addDays(ms, 6));
  if (sameMonth(start, end)) {
    return `${MONTHS[start.getMonth()]} ${start.getDate()}–${end.getDate()}`;
  }
  return `${MONTHS[start.getMonth()]} ${start.getDate()}–${MONTHS[end.getMonth()]} ${end.getDate()}`;
}

function bucketLabel(bucket: TrendSummaryBucket, range: TrendRange): string {
  if (range === '1y' || range === 'all') return monthLabel(bucket.startedAt);
  if (range === '3mo' || range === '6mo') return weeklyLabel(bucket.startedAt);
  return dayLabel(bucket.startedAt);
}

function formatTrendTime(bucket: TrendSummaryBucket): string {
  if (!bucket.hasActivity) return '00:00';
  if (!bucket.timeKnown) return '—';
  const value = bucket.time > 0 && bucket.time < 1_000 ? '<0:01' : formatDuration(bucket.time);
  return `${bucket.timeApproximate ? '≈' : ''}${value}`;
}

function tokenValue(
  bucket: TrendSummaryBucket,
  field: 'input' | 'output' | 'cache',
  knownField: 'inputKnown' | 'outputKnown' | 'cacheKnown',
  prefix: string,
): string {
  if (!bucket.hasActivity) return `${prefix}0`;
  if (!bucket[knownField]) return `${prefix}—`;
  return `${prefix}${formatTokens(bucket[field])}`;
}

function costValue(bucket: TrendSummaryBucket): string {
  if (!bucket.hasActivity) return '$0.000';
  return bucket.costKnown ? formatCost(bucket.cost, bucket.costFromProvider) : '$—';
}

function padRight(text: string, width: number): string {
  const clipped = truncateToWidth(text, width, '…');
  return clipped + ' '.repeat(Math.max(0, width - visibleWidth(clipped)));
}

function padLeft(text: string, width: number): string {
  const clipped = truncateToWidth(text, width, '…');
  return ' '.repeat(Math.max(0, width - visibleWidth(clipped))) + clipped;
}

function compactBucketContent(bucket: TrendSummaryBucket, label: string): string {
  const usage = [
    tokenValue(bucket, 'input', 'inputKnown', '↑'),
    tokenValue(bucket, 'output', 'outputKnown', '↓'),
    tokenValue(bucket, 'cache', 'cacheKnown', 'R'),
  ].join(' ');
  return `${label} · ${formatTrendTime(bucket)} · ${usage} · ${formatOptionalActivity(bucket)} · ${costValue(bucket)}`;
}

function compactBucketLine(
  bucket: TrendSummaryBucket,
  label: string,
  barLength: number,
  width: number,
  theme?: MeterTheme,
): string {
  const bar = barLength > 0 ? themeFg(theme, 'accent', '█'.repeat(barLength)) : themeFg(theme, 'muted', '·');
  return truncateToWidth(`${compactBucketContent(bucket, label)} · ${bar}`, width, '…');
}

export interface TrendRenderSections {
  headers: string[];
  rows: string[];
}

export function renderTrends(options: Parameters<typeof renderTrendSections>[0]): string[] {
  const { headers, rows } = renderTrendSections(options);
  return [...headers, ...rows];
}

export function renderTrendSections(options: {
  range: TrendRange;
  buckets: TrendSummaryBucket[];
  width: number;
  theme?: MeterTheme;
  compact?: boolean;
}): TrendRenderSections {
  const rows: string[] = [];
  const width = Math.max(1, Math.floor(options.width));
  const rangeChoices = RANGES
    .map((range) => activeChoice(options.theme, range === 'all' ? 'All' : range, range === options.range))
    .join('   ');
  const grouping = trendGroupingLabel(options.range);
  const lines = [
    truncateToWidth(
      `${themeFg(options.theme, 'warning', themeBold(options.theme, 'Range:'))}  ${rangeChoices}`,
      width,
      '…',
    ),
    '',
  ];

  if (options.buckets.length === 0) {
    const sectionWidth = Math.min(width, 72);
    lines.push(themeFg(options.theme, 'accent', themeBold(options.theme, `By ${grouping}`)));
    lines.push(themeFg(options.theme, 'dim', '─'.repeat(sectionWidth)));
    lines.push(themeFg(options.theme, 'muted', 'No history'));
    return { headers: lines, rows };
  }

  const activeRows = options.buckets
    .map((bucket, index) => ({ bucket, index }))
    .filter(({ bucket }) => bucket.hasActivity);


  if (activeRows.length === 0) {
    const sectionWidth = Math.min(width, 72);
    lines.push(themeFg(options.theme, 'accent', themeBold(options.theme, `By ${grouping}`)));
    lines.push(themeFg(options.theme, 'dim', '─'.repeat(sectionWidth)));
    lines.push(themeFg(options.theme, 'muted', 'No activity in this range'));
    return { headers: lines, rows };
  }

  const labels = activeRows.map(({ bucket }) => bucketLabel(bucket, options.range));
  const dateWidth = Math.min(20, Math.max(12, ...labels.map(visibleWidth)));
  const timeWidth = 11;
  const inputWidth = 8;
  const outputWidth = 8;
  const cacheWidth = 8;
  const costWidth = 9;
  const countColumns = ([
    { field: 'turns', label: 'Turns' },
    { field: 'toolCalls', label: 'Tools' },
    { field: 'compactions', label: 'Cmp' },
  ] as const).map(({ field, label }) => ({
    field,
    label,
    width: Math.max(label.length, ...activeRows.map(({ bucket }) => String(bucket[field] ?? '—').length)),
  }));
  const countWidth = countColumns.reduce((sum, column) => sum + column.width, 0);
  const fixedWidth = dateWidth + timeWidth + inputWidth + outputWidth + cacheWidth + countWidth + costWidth + 9;
  const groupingTitle = `By ${grouping} · ↻ Turns · TC Tool calls · Cmp Compactions`;

  if (width < 86 || width < fixedWidth + 4 || options.compact) {
    const longest = Math.max(...activeRows.map(({ bucket }, rowIndex) => visibleWidth(compactBucketContent(bucket, labels[rowIndex]!))));
    const activity = scaleTrendActivity(options.buckets, Math.max(1, Math.min(20, width - longest - 3)));
    const sectionWidth = Math.min(width, 72);
    lines.push(themeFg(options.theme, 'accent', themeBold(options.theme, truncateToWidth(groupingTitle, width, '…'))));
    lines.push(themeFg(options.theme, 'dim', '─'.repeat(sectionWidth)));
    lines.push(themeFg(options.theme, 'dim', truncateToWidth('Time · ↑Input ↓Output RCache · Cost · Activity', width, '…')));
    for (const { bucket, index } of activeRows) {
      rows.push(
        compactBucketLine(
          bucket,
          bucketLabel(bucket, options.range),
          activity[index] ?? 0,
          width,
          options.theme,
        ),
      );
    }
    return { headers: lines, rows };
  }

  const activityWidth = Math.min(20, Math.max(4, width - fixedWidth));
  const activity = scaleTrendActivity(options.buckets, activityWidth);

  const header = [
    padRight('Date', dateWidth),
    padLeft('Time', timeWidth),
    padLeft('Input', inputWidth),
    padLeft('Output', outputWidth),
    padLeft('Cache', cacheWidth),
    ...countColumns.map(column => padLeft(column.label, column.width)),
    padLeft('Cost', costWidth),
    padRight('Activity', activityWidth),
  ].join(' ');
  const tableWidth = Math.min(width, visibleWidth(header));
  lines.push(themeFg(options.theme, 'accent', themeBold(options.theme, `By ${grouping}`)));
  lines.push(themeFg(options.theme, 'dim', '─'.repeat(tableWidth)));
  lines.push(themeFg(options.theme, 'dim', truncateToWidth(header, width, '')));
  lines.push(themeFg(options.theme, 'dim', '─'.repeat(tableWidth)));

  for (let rowIndex = 0; rowIndex < activeRows.length; rowIndex++) {
    const { bucket, index } = activeRows[rowIndex]!;
    const label = labels[rowIndex]!;
    const barLength = activity[index] ?? 0;
    const barText = (barLength > 0 ? '█'.repeat(barLength) : '·').padEnd(activityWidth);
    const bar = themeFg(options.theme, barLength > 0 ? 'accent' : 'muted', barText);
    const line = [
      padRight(label, dateWidth),
      padLeft(formatTrendTime(bucket), timeWidth),
      padLeft(tokenValue(bucket, 'input', 'inputKnown', '↑'), inputWidth),
      padLeft(tokenValue(bucket, 'output', 'outputKnown', '↓'), outputWidth),
      padLeft(tokenValue(bucket, 'cache', 'cacheKnown', 'R'), cacheWidth),
      ...countColumns.map(column => padLeft(String(bucket[column.field] ?? '—'), column.width)),
      padLeft(costValue(bucket), costWidth),
      bar,
    ].join(' ');
    rows.push(truncateToWidth(line, width, '…'));
  }

  return { headers: lines, rows };
}
