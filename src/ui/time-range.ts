const SHORT_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

export function sameLocalDate(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function formatDate(ms: number): string {
  const date = new Date(ms);
  return `${SHORT_MONTHS[date.getMonth()]} ${date.getDate()}`;
}

export function formatTime(ms: number): string {
  const date = new Date(ms);
  let hour = date.getHours();
  const minute = String(date.getMinutes()).padStart(2, '0');
  const suffix = hour >= 12 ? 'PM' : 'AM';
  hour %= 12;
  if (hour === 0) hour = 12;
  return `${hour}:${minute} ${suffix}`;
}

export function formatCompactTime(ms: number): string {
  const date = new Date(ms);
  let hour = date.getHours();
  const minute = String(date.getMinutes()).padStart(2, '0');
  hour %= 12;
  if (hour === 0) hour = 12;
  return `${hour}:${minute}`;
}

export function formatTimeRange(startedAt: number, endedAt: number, collapsePeriod = false): string {
  const start = new Date(startedAt);
  const end = new Date(endedAt);
  if (!sameLocalDate(start, end)) {
    return `${formatDate(startedAt)} · ${formatTime(startedAt)} → ${formatDate(endedAt)} · ${formatTime(endedAt)}`;
  }
  const samePeriod = (start.getHours() < 12) === (end.getHours() < 12);
  const from = collapsePeriod && samePeriod ? formatCompactTime(startedAt) : formatTime(startedAt);
  return `${from}–${formatTime(endedAt)}`;
}
