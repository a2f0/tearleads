/**
 * Five-field UTC cron expressions as Cloudflare Cron Triggers read them:
 * minute, hour, day of month, month, day of week (0 or 7 is Sunday). Each
 * field takes `*`, a number, a range `a-b`, a step `*\/n` or `a-b/n`, or a
 * comma list of those. Names (`MON`, `JAN`) and `L`, `W`, `#` are refused, so
 * the catalog's schedules stay in the subset this module evaluates.
 */

interface CronField {
  readonly any: boolean;
  readonly values: ReadonlySet<number>;
}

export interface CronSchedule {
  readonly expression: string;
  readonly minute: CronField;
  readonly hour: CronField;
  readonly dayOfMonth: CronField;
  readonly month: CronField;
  readonly dayOfWeek: CronField;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A schedule that matches no day within this many years matches none. */
const SEARCH_DAYS = 366 * 5;

function parseNumber(text: string, min: number, max: number): number {
  if (!/^\d+$/u.test(text)) {
    throw new Error(`Unsupported cron value: ${text}`);
  }
  const value = Number(text);
  if (value < min || value > max) {
    throw new Error(`Cron value ${value} is outside ${min}-${max}`);
  }
  return value;
}

/** The first and last value of `*`, `a-b`, or `a` (`a/n` runs to `max`). */
function parseRange(
  range: string,
  stepped: boolean,
  min: number,
  max: number,
): readonly [number, number] {
  if (range === "*") return [min, max];
  const bounds = range.split("-");
  if (bounds.length > 2) throw new Error(`Unsupported cron value: ${range}`);
  const [lowText = "", highText] = bounds;
  const low = parseNumber(lowText, min, max);
  if (highText === undefined) return [low, stepped ? max : low];
  const high = parseNumber(highText, min, max);
  if (low > high) throw new Error(`Empty cron range: ${range}`);
  return [low, high];
}

function parseField(text: string, min: number, max: number): CronField {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [range = "", stepText, ...extraSteps] = part.split("/");
    if (extraSteps.length > 0) {
      throw new Error(`Unsupported cron value: ${part}`);
    }
    const step = stepText === undefined ? 1 : parseNumber(stepText, 1, max);
    const [low, high] = parseRange(range, stepText !== undefined, min, max);
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return { any: text === "*", values };
}

export function parseCron(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/u);
  if (fields.length !== 5) {
    throw new Error(`A cron expression has five fields: ${expression}`);
  }
  const [minute = "", hour = "", dayOfMonth = "", month = "", dayOfWeek = ""] =
    fields;
  // Cron implementations disagree on whether a stepped day field (`*/2`)
  // restricts the day, which decides how the two day fields combine; refuse it
  // rather than risk computing other times than the platform fires.
  for (const field of [dayOfMonth, dayOfWeek]) {
    if (field.includes("/")) {
      throw new Error(`Unsupported cron value in a day field: ${field}`);
    }
  }
  const weekdays = parseField(dayOfWeek, 0, 7);
  // 7 is another name for Sunday.
  const normalizedWeekdays = new Set(
    [...weekdays.values].map((day) => day % 7),
  );
  return {
    expression,
    minute: parseField(minute, 0, 59),
    hour: parseField(hour, 0, 23),
    dayOfMonth: parseField(dayOfMonth, 1, 31),
    month: parseField(month, 1, 12),
    dayOfWeek: { any: weekdays.any, values: normalizedWeekdays },
  };
}

/** Cron's day rule: when both day fields are restricted, either may match. */
function matchesDay(schedule: CronSchedule, day: Date): boolean {
  if (!schedule.month.values.has(day.getUTCMonth() + 1)) return false;
  const byMonthDay = schedule.dayOfMonth.values.has(day.getUTCDate());
  const byWeekday = schedule.dayOfWeek.values.has(day.getUTCDay());
  if (schedule.dayOfMonth.any) return byWeekday;
  if (schedule.dayOfWeek.any) return byMonthDay;
  return byMonthDay || byWeekday;
}

function sortedValues(field: CronField, direction: 1 | -1): number[] {
  return [...field.values].sort((a, b) => (a - b) * direction);
}

/** The minute-aligned times of `day` (UTC midnight) the schedule fires at. */
function* firingsOn(
  schedule: CronSchedule,
  dayStart: number,
  direction: 1 | -1,
): Generator<number> {
  for (const hour of sortedValues(schedule.hour, direction)) {
    for (const minute of sortedValues(schedule.minute, direction)) {
      yield dayStart + (hour * 60 + minute) * MINUTE_MS;
    }
  }
}

function search(
  schedule: CronSchedule,
  from: Date,
  direction: 1 | -1,
  accept: (time: number) => boolean,
): Date | null {
  const firstDay = Math.floor(from.getTime() / DAY_MS) * DAY_MS;
  for (let offset = 0; offset <= SEARCH_DAYS; offset += 1) {
    const dayStart = firstDay + offset * direction * DAY_MS;
    if (!matchesDay(schedule, new Date(dayStart))) continue;
    for (const time of firingsOn(schedule, dayStart, direction)) {
      if (accept(time)) return new Date(time);
    }
  }
  return null;
}

/** The first firing strictly after `after`, or null when none comes. */
export function nextCronTime(schedule: CronSchedule, after: Date): Date | null {
  return search(schedule, after, 1, (time) => time > after.getTime());
}

/** The last firing at or before `atOrBefore`, or null when none came. */
export function previousCronTime(
  schedule: CronSchedule,
  atOrBefore: Date,
): Date | null {
  return search(
    schedule,
    atOrBefore,
    -1,
    (time) => time <= atOrBefore.getTime(),
  );
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function single(field: CronField): number | null {
  return !field.any && field.values.size === 1
    ? (field.values.values().next().value ?? null)
    : null;
}

/** A sentence for the common shapes; anything else reads as its expression. */
export function describeCron(schedule: CronSchedule): string {
  const fields = schedule.expression.trim().split(/\s+/u);
  const [minuteText = ""] = fields;
  const daily =
    schedule.dayOfMonth.any && schedule.month.any && schedule.dayOfWeek.any;
  if (!daily) return `Cron ${schedule.expression} (UTC)`;
  const minute = single(schedule.minute);
  const hour = single(schedule.hour);
  if (schedule.hour.any) {
    if (schedule.minute.any) return "Every minute";
    const step = /^\*\/(\d+)$/u.exec(minuteText)?.[1];
    if (step !== undefined) return `Every ${step} minutes`;
    if (minute === 0) return "Every hour, on the hour";
    if (minute !== null) return `Every hour at minute ${minute}`;
  }
  if (minute !== null && hour !== null) {
    return `Every day at ${pad(hour)}:${pad(minute)} UTC`;
  }
  return `Cron ${schedule.expression} (UTC)`;
}
