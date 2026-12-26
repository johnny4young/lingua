/**
 * Natural-language phrase → cron expression. Deterministic, bilingual, offline.
 *
 * The counterpart of `cronParser.ts`: that file explains an expression, this
 * one writes it from intent expressed in words — "cada 3 días a las 8am",
 * "weekdays at 9", "every 15 minutes between 9 and 5".
 *
 * Design constraints, in priority order:
 *
 * 1. FAITHFUL over lenient. Every token in the phrase must either be consumed
 *    by an extractor or be a known filler word; anything else fails as
 *    unrecognized rather than silently ignored. A generator that drops words
 *    it does not understand produces schedules the user did not ask for.
 * 2. Transparent defaults. Whenever the engine fills a gap (no time given →
 *    midnight; weekly with no weekday → Monday) it reports an assumption the
 *    panel renders as a chip, so the inferred parts are visible.
 * 3. Honest impossibilities. Some intents cron cannot express — a continuous
 *    "every 2 weeks", or "8:15 and 20:30" in one expression (the fields are a
 *    cross product, so that would also fire at 8:30 and 20:15). Those return
 *    a typed failure with an explanation key instead of a wrong approximation.
 * 4. Warn on the classics. A day-of-month step resets at every month boundary
 *    (the classic step-in-day-of-month gotcha); day-of-month plus weekday
 *    is an OR in cron, not an AND. Both are detected and surfaced as caveats.
 *
 * Both locales are always active — a Spanish speaker typing "cada 3 days" is
 * common enough that gating keyword tables on the UI locale would only
 * manufacture failures.
 *
 * Output expressions are built from bounded numeric sets, so they are valid by
 * construction; the panel still routes them through the real parser
 * (`cronParser.ts`), which is the single source of truth for validation,
 * explanation, and the next-runs preview. Tests additionally round-trip every
 * accepted expression through that parser.
 */

export interface CronPhraseNote {
  /** i18n key under utilities.tool.cron.phrase.* */
  readonly key: string;
  /** Interpolation values for the key, when it takes any. */
  readonly values?: Readonly<Record<string, string | number>>;
}

export type CronPhraseResult =
  | {
      readonly ok: true;
      /** Five-field cron expression reflecting the phrase. */
      readonly expression: string;
      /** Defaults the engine filled in; render as informational chips. */
      readonly assumptions: readonly CronPhraseNote[];
      /** Correctness warnings about the produced schedule; render prominently. */
      readonly caveats: readonly CronPhraseNote[];
    }
  | {
      readonly ok: false;
      readonly reason: 'empty' | 'unrecognized' | 'unsupported';
      /** For `unsupported`: which impossibility, as an i18n key. */
      readonly detail?: CronPhraseNote;
      /** For `unrecognized`: the tokens the engine could not consume. */
      readonly leftover?: readonly string[];
    };

interface TimeOfDay {
  readonly hour: number;
  readonly minute: number;
}

interface HourRange {
  readonly start: number;
  readonly end: number;
  readonly pmAssumed: boolean;
}

interface IntervalSpec {
  readonly unit: 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';
  readonly step: number;
  readonly cadenceFrame?: boolean;
  readonly minFirings?: number;
}

interface NumericRange {
  readonly from: number;
  readonly to: number;
}

interface NthWeekday {
  readonly day: number;
  readonly nth: number | 'last';
}

interface Extraction {
  /** Per-character bitmap marking indices of the normalized string consumed by extractors. */
  consumed: Uint8Array;
  times: TimeOfDay[];
  hourRanges: HourRange[];
  invalidHourRange: boolean;
  invalidNthWeekday: boolean;
  interval: IntervalSpec | null;
  intervalConflict: boolean;
  stepOutOfRange: { step: number; max: number } | null;
  weekdays: Set<number>;
  weekdayRanges: NumericRange[];
  nthWeekdays: NthWeekday[];
  semiMonthly: boolean;
  monthDays: number[];
  lastDayOfMonth: boolean;
  months: Set<number>;
  monthRanges: NumericRange[];
}

const WEEKDAYS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(?:sundays?|domingos?|dom|sun)\b/g, 0],
  [/\b(?:mondays?|lunes|mon|lun)\b/g, 1],
  [/\b(?:tuesdays?|martes|tues|tue|mar)\b/g, 2],
  [/\b(?:wednesdays?|miercoles|wed|mie)\b/g, 3],
  [/\b(?:thursdays?|jueves|thurs|thur|thu|jue)\b/g, 4],
  [/\b(?:fridays?|viernes|fri|vie)\b/g, 5],
  [/\b(?:saturdays?|sabados?|sat|sab)\b/g, 6],
];

const UNAMBIGUOUS_DAY_WORD =
  '(?:sundays?|domingos?|sun|dom|mondays?|lunes|mon|lun|tuesdays?|martes|tues|tue|wednesdays?|miercoles|wed|mie|thursdays?|jueves|thurs|thur|thu|jue|fridays?|viernes|fri|vie|saturdays?|sabados?|sat|sab)';
const DAY_WORD = `(?:${UNAMBIGUOUS_DAY_WORD}|mar)`;

const MONTHS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(?:january|enero|jan|ene)\b/g, 1],
  [/\b(?:february|febrero|feb)\b/g, 2],
  [/\b(?:march|marzo)\b/g, 3],
  [/\b(?:april|abril|apr|abr)\b/g, 4],
  [/\b(?:may|mayo)\b/g, 5],
  [/\b(?:june|junio|jun)\b/g, 6],
  [/\b(?:july|julio|jul)\b/g, 7],
  [/\b(?:august|agosto|aug|ago)\b/g, 8],
  [/\b(?:september|septiembre|setiembre|sept|sep)\b/g, 9],
  [/\b(?:october|octubre|oct)\b/g, 10],
  [/\b(?:november|noviembre|nov)\b/g, 11],
  [/\b(?:december|diciembre|dec|dic)\b/g, 12],
];

const UNAMBIGUOUS_MONTH_WORD =
  '(?:january|enero|jan|ene|february|febrero|feb|march|marzo|april|abril|apr|abr|may|mayo|june|junio|jun|july|julio|jul|august|agosto|aug|ago|september|septiembre|setiembre|sept|sep|october|octubre|oct|november|noviembre|nov|december|diciembre|dec|dic)';
const MONTH_OR_MAR_WORD = `(?:${UNAMBIGUOUS_MONTH_WORD}|mar)`;
const MONTH_MAX_DAYS = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/**
 * Words that may legitimately remain unconsumed. Anything else left over
 * fails the phrase — see design constraint 1.
 */
const FILLER = new Set([
  'cron',
  'fire',
  'job',
  'task',
  'tarea',
  'schedule',
  'horario',
  'expresion',
  'expression',
  'run',
  'runs',
  'running',
  'ejecuta',
  'ejecutar',
  'ejecutame',
  'corre',
  'correr',
  'lanza',
  'lanzar',
  'programa',
  'programar',
  'a',
  'al',
  'las',
  'la',
  'el',
  'los',
  'lo',
  'de',
  'del',
  'en',
  'y',
  'e',
  'o',
  'u',
  'un',
  'una',
  'que',
  'por',
  'para',
  'punto',
  'horas',
  'hora',
  'hrs',
  'hs',
  'at',
  'of',
  'on',
  'in',
  'the',
  'and',
  'or',
  'a.m',
  'p.m',
  'am',
  'pm',
  'oclock',
  'every',
  'cada',
  'todos',
  'todas',
  'dias',
  'dia',
  'me',
  'mi',
  'my',
  'please',
]);

/**
 * Spelled-out numbers people naturally write in schedules, both languages.
 * Spanish "once" (11) is deliberately absent: it collides with English
 * "once (a day)", so it is only honored in the unambiguous clock position
 * ("a las once"), rewritten before this map runs.
 */
const NUMBER_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\buno\b/g, '1'],
  [/\bdos\b/g, '2'],
  [/\btres\b/g, '3'],
  [/\bcuatro\b/g, '4'],
  [/\bcinco\b/g, '5'],
  [/\bseis\b/g, '6'],
  [/\bsiete\b/g, '7'],
  [/\bocho\b/g, '8'],
  [/\bnueve\b/g, '9'],
  [/\bdiez\b/g, '10'],
  [/\bdoce\b/g, '12'],
  [/\bone\b/g, '1'],
  [/\btwo\b/g, '2'],
  [/\bthree\b/g, '3'],
  [/\bfour\b/g, '4'],
  [/\bfive\b/g, '5'],
  [/\bsix\b/g, '6'],
  [/\bseven\b/g, '7'],
  [/\beight\b/g, '8'],
  [/\bnine\b/g, '9'],
  [/\bten\b/g, '10'],
  [/\beleven\b/g, '11'],
  [/\btwelve\b/g, '12'],
];

/** Lowercase, strip diacritics, collapse whitespace and stray punctuation. */
function normalize(phrase: string): string {
  let text = phrase
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/gu, '')
    // Keep dots flanked by digits (9.10am, 1.5, 9..10am) intact so extractors
    // parse valid dot times or reject malformed decimal tokens cleanly.
    .replace(
      /(\d+(?:\.+\d+)+)|[.,;!?]+/gu,
      (_match, numericDots: string | undefined) => numericDots ?? ' '
    )
    .replace(/\s+/gu, ' ')
    .trim();
  text = text.replace(/\ba las? once\b/gu, 'a las 11');
  text = text.replace(/\b(a|de|desde|hasta|entre|y)\s+la\s+una\b/gu, '$1 la 1');
  for (const [regex, digit] of NUMBER_WORDS) {
    text = text.replace(regex, digit);
  }
  return text;
}

function consume(state: Extraction, start: number, end: number): void {
  state.consumed.fill(1, start, end);
}

function overlapsConsumedSpan(consumed: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (consumed[i] === 1) return true;
  }
  return false;
}

function runAll(regex: RegExp, text: string, onMatch: (m: RegExpExecArray) => void): void {
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    onMatch(match);
    if (match[0].length === 0) regex.lastIndex += 1;
  }
}

function toHour(raw: string, meridiem: string | undefined): number | null {
  let hour = Number(raw);
  if (!Number.isInteger(hour)) return null;
  if (meridiem) {
    // A meridiem-qualified clock reads 1-12; "13pm" and "0am" are not times
    // anyone says, so reject rather than reinterpret them as 24-hour values.
    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
    return hour;
  }
  return hour >= 0 && hour <= 23 ? hour : null;
}

function dayNumber(word: string): number | null {
  for (const [regex, value] of WEEKDAYS) {
    regex.lastIndex = 0;
    if (regex.test(word)) return value;
  }
  return null;
}

function monthNumber(word: string, allowMar: boolean): number | null {
  if (allowMar && word === 'mar') return 3;
  for (const [regex, value] of MONTHS) {
    regex.lastIndex = 0;
    if (regex.test(word)) return value;
  }
  return null;
}

interface ParsedRangeEndpoint {
  readonly hour: number;
  readonly minute: number;
  readonly explicitMeridiem: boolean;
}

function parseRangeEndpoint(raw: string): ParsedRangeEndpoint | null {
  if (raw === 'noon' || raw === 'mediodia') {
    return { hour: 12, minute: 0, explicitMeridiem: true };
  }
  if (raw === 'midnight' || raw === 'medianoche') {
    return { hour: 0, minute: 0, explicitMeridiem: true };
  }
  const match = /^(\d{1,2})(?:[:.](\d{2}))?(?:\s*(am|pm))?$/.exec(raw);
  if (!match) return null;
  const hour = toHour(match[1]!, match[3]);
  const minute = match[2] ? Number(match[2]) : 0;
  if (hour === null || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  return { hour, minute, explicitMeridiem: Boolean(match[3]) };
}

/**
 * Extract "between 9 and 5" / "de 9 a 17" / "entre las 9 y las 5" hour
 * windows. When the end reads lower than the start (`end` 1..11, no end
 * meridiem) and the start is either meridiem-qualified or 1..12, shift the end
 * by 12 when that exceeds `start` and report an assumption. Non-whole-hour,
 * zero-end, and overnight windows are consumed and flagged so `extractTimes`
 * never splits them into endpoints.
 */
function extractHourRange(text: string, state: Extraction): void {
  const endpoint =
    '(?:\\d{1,2}(?:[:.]\\d{2})?(?:\\s*(?:am|pm))?|noon|midnight|mediodia|medianoche)';
  const range = new RegExp(
    `\\b(?:(?:between|entre|de|desde|from)\\s+(?:(?:las?|el)\\s+)?(${endpoint})|del\\s+(mediodia|medianoche))\\s+(?:(?:and|y|a|hasta|to)\\s+(?:(?:las?|el)\\s+)?(${endpoint})|al\\s+(mediodia|medianoche))\\b(?!\\.)`,
    'g'
  );
  runAll(range, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    const startEp = parseRangeEndpoint(m[1] ?? m[2]!);
    const endEp = parseRangeEndpoint(m[3] ?? m[4]!);
    if (!startEp || !endEp) return;
    if (startEp.minute !== 0 || endEp.minute !== 0) {
      state.invalidHourRange = true;
      consume(state, m.index, endIdx);
      return;
    }
    const start = startEp.hour;
    let end = endEp.hour;
    let pmAssumed = false;
    // Apply the 12-hour PM-end heuristic to explicit-meridiem or 1..12 starts
    // with bare 1..11 ends when shifting exceeds start, so zero-end and
    // overnight ranges fall through to the overnight refusal.
    if (
      end < start &&
      !endEp.explicitMeridiem &&
      (startEp.explicitMeridiem || (start >= 1 && start <= 12)) &&
      end >= 1 &&
      end <= 11 &&
      end + 12 > start
    ) {
      end += 12;
      pmAssumed = true;
    }
    if (end <= start) {
      state.invalidHourRange = true;
      consume(state, m.index, endIdx);
      return;
    }
    state.hourRanges.push({ start, end, pmAssumed });
    consume(state, m.index, endIdx);
  });
}

/** Extract explicit clock times: "8am", "14:30", "a las 8", "noon", "medianoche". */
function extractTimes(text: string, state: Extraction): void {
  runAll(/\b(?:noon|mediodia)\b/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    state.times.push({ hour: 12, minute: 0 });
    consume(state, m.index, endIdx);
  });
  runAll(/\b(?:midnight|medianoche)\b/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    state.times.push({ hour: 0, minute: 0 });
    consume(state, m.index, endIdx);
  });

  // With colon minutes, meridiem optional: 14:30, 8:15pm.
  runAll(/(?<!\.)\b(\d{1,2}):(\d{2})\s*(am|pm)?\b(?!\.)/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    const hour = toHour(m[1]!, m[3]);
    const minute = Number(m[2]);
    if (hour === null || minute < 0 || minute > 59) return;
    state.times.push({ hour, minute });
    consume(state, m.index, endIdx);
  });

  // Dot-separated clock times (9.10am, at 14.30) require meridiem or at/a las
  // so arbitrary version/decimal numbers are not read as times.
  runAll(/(?<!\.)\b(?:(?:at|a las?)\s+)?(\d{1,2})\.(\d{2})\s*(am|pm)\b(?!\.)/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    const hour = toHour(m[1]!, m[3]);
    const minute = Number(m[2]);
    if (hour === null || minute < 0 || minute > 59) return;
    state.times.push({ hour, minute });
    consume(state, m.index, endIdx);
  });
  runAll(/(?<!\.)\b(?:at|a las?)\s+(\d{1,2})\.(\d{2})\b(?!\.)/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    if (/^\s*(?:am|pm)\b/.test(text.slice(endIdx))) return;
    const hour = toHour(m[1]!, undefined);
    const minute = Number(m[2]);
    if (hour === null || minute < 0 || minute > 59) return;
    state.times.push({ hour, minute });
    consume(state, m.index, endIdx);
  });

  // Half/quarter past forms, both languages. These must run before both bare
  // "8 pm" and bare "at N" or those consume the hour and strand "half"/"media".
  const halfQuarter: ReadonlyArray<readonly [RegExp, number]> = [
    [/(?<!\.)\b(?:at\s+|a las?\s+)?(\d{1,2})\s+y\s+media(?:\s*(am|pm))?\b/g, 30],
    [/(?<!\.)\b(?:at\s+|a las?\s+)?(\d{1,2})\s+y\s+cuarto(?:\s*(am|pm))?\b/g, 15],
    [/(?<!\.)\bhalf past\s+(\d{1,2})(?:\s*(am|pm))?\b/g, 30],
    [/(?<!\.)\bquarter past\s+(\d{1,2})(?:\s*(am|pm))?\b/g, 15],
  ];
  for (const [regex, minute] of halfQuarter) {
    runAll(regex, text, (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      const hour = toHour(m[1]!, m[2]);
      if (hour === null) return;
      state.times.push({ hour, minute });
      consume(state, m.index, endIdx);
    });
  }

  // Bare hour WITH meridiem: "8am", "8 pm".
  runAll(/(?<!\.)\b(\d{1,2})\s*(am|pm)\b(?!\.)/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    const hour = toHour(m[1]!, m[2]);
    if (hour === null) return;
    state.times.push({ hour, minute: 0 });
    consume(state, m.index, endIdx);
  });

  // Bare hour introduced by "at / a las": "at 8", "a las 17".
  runAll(/(?<!\.)\b(?:at|a las?)\s+(\d{1,2})\b/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    const tail = text.slice(endIdx);
    if (/^(?:\s*(?::|am|pm)|\.)/.test(tail)) return; // richer or decimal form
    const hour = toHour(m[1]!, undefined);
    if (hour === null) return;
    state.times.push({ hour, minute: 0 });
    consume(state, m.index, endIdx);
  });
}

function isDailyCadenceFrame(interval: IntervalSpec): boolean {
  return interval.unit === 'day' && interval.step === 1 && interval.cadenceFrame === true;
}

function isSubDayUnit(unit: IntervalSpec['unit']): boolean {
  return unit === 'minute' || unit === 'hour';
}

function recordInterval(state: Extraction, next: IntervalSpec): void {
  const cur = state.interval;
  if (!cur) {
    state.interval = next;
    return;
  }
  if (cur.unit === next.unit && cur.step === next.step) {
    if (!next.cadenceFrame && cur.cadenceFrame) {
      state.interval = next;
    }
    return;
  }
  if (isDailyCadenceFrame(cur) && isSubDayUnit(next.unit)) {
    state.interval = next;
    return;
  }
  if (isSubDayUnit(cur.unit) && isDailyCadenceFrame(next)) {
    return;
  }
  state.intervalConflict = true;
}

/** Extract "every N unit" intervals and their single-word forms. */
function extractInterval(text: string, state: Extraction): void {
  const unitOf = (word: string): IntervalSpec['unit'] | null => {
    if (/^min(?:s|uto?s?|utes?)?$/.test(word)) return 'minute';
    if (/^(?:hours?|horas?|hrs?|hs)$/.test(word)) return 'hour';
    if (/^(?:days?|dias?)$/.test(word)) return 'day';
    if (/^(?:weeks?|semanas?)$/.test(word)) return 'week';
    if (/^(?:months?|mes(?:es)?)$/.test(word)) return 'month';
    if (/^(?:years?|anos?|anios?)$/.test(word)) return 'year';
    return null;
  };

  // A step has to fit the cron field it lands in: */60 in the minute field
  // or */13 in the month field parse nowhere. Weeks are exempt here because
  // step>1 weeks gets its own, more useful unsupported explanation later.
  const FIELD_MAX: Record<'minute' | 'hour' | 'day' | 'month', number> = {
    minute: 59,
    hour: 23,
    day: 31,
    month: 12,
  };
  // "every other day" is a step of 2. Common enough that its absence reads as
  // a bug; several sibling libraries are documented as failing on it.
  runAll(/\b(?:every other|each other|cada dos)\s+([a-z]+)\b/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    const unit = unitOf(m[1]!);
    if (!unit) return;
    recordInterval(state, { unit, step: 2 });
    consume(state, m.index, endIdx);
  });

  runAll(/\b(?:every|each|cada)\s+(?:(\d+)\s+)?([a-z]+)\b/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    const unit = unitOf(m[2]!);
    if (!unit) return;
    const step = m[1] ? Number(m[1]) : 1;
    if (!Number.isInteger(step) || step < 1 || step > 999) return;
    if (unit !== 'week' && unit !== 'year' && step > FIELD_MAX[unit]) {
      state.stepOutOfRange = { step, max: FIELD_MAX[unit] };
      consume(state, m.index, endIdx);
      return;
    }
    recordInterval(
      state,
      unit === 'day' && step === 1 ? { unit, step, cadenceFrame: true } : { unit, step }
    );
    consume(state, m.index, endIdx);
  });

  const singles: ReadonlyArray<readonly [RegExp, IntervalSpec]> = [
    [/\b(?:every half hour|cada media hora)\b/g, { unit: 'minute', step: 30 }],
    // Explicit once-per-day frequencies are not passive cadence frames, so
    // combining them with a sub-day interval reports an interval conflict.
    [/\b(?:once (?:a|per) (?:day|dia)|once daily)\b/g, { unit: 'day', step: 1 }],
    [/\b(?:once (?:a|per) week)\b/g, { unit: 'week', step: 1 }],
    [/\b(?:once (?:a|per) month)\b/g, { unit: 'month', step: 1 }],
    // Post-normalization forms: "dos veces" already reads "2 veces" here.
    [
      /\b(?:twice (?:a|per) (?:day|dia)|twice daily|2 veces al dia)\b/g,
      { unit: 'hour', step: 12, minFirings: 2 },
    ],
    [/\b(?:una|1) vez al dia\b/g, { unit: 'day', step: 1 }],
    [/\b(?:hourly)\b/g, { unit: 'hour', step: 1 }],
    [
      /\b(?:daily|diario|diaria|diariamente|todos los dias)\b/g,
      { unit: 'day', step: 1, cadenceFrame: true },
    ],
    [/\b(?:weekly|semanal|semanalmente)\b/g, { unit: 'week', step: 1 }],
    [/\b(?:monthly|mensual|mensualmente)\b/g, { unit: 'month', step: 1 }],
    [
      /\b(?:quarterly|trimestral|trimestralmente|every quarter|cada trimestre)\b/g,
      { unit: 'month', step: 3 },
    ],
    [/\b(?:yearly|annually|anual|anualmente)\b/g, { unit: 'year', step: 1 }],
  ];
  for (const [regex, interval] of singles) {
    runAll(regex, text, (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      recordInterval(state, interval);
      consume(state, m.index, endIdx);
    });
  }
}

/** Extract "first monday of the month" / "last friday" Quartz nth-weekday anchors. */
function extractNthWeekdays(text: string, state: Extraction): void {
  const ORDINALS: ReadonlyArray<readonly [RegExp, number | 'last']> = [
    [/^(?:first|1st|primer|primero|primera)$/, 1],
    [/^(?:second|2nd|segundo|segunda)$/, 2],
    [/^(?:third|3rd|tercer|tercero|tercera)$/, 3],
    [/^(?:fourth|4th|cuarto|cuarta)$/, 4],
    [/^(?:fifth|5th|quinto|quinta)$/, 5],
    [/^(?:last|ultimo|ultima)$/, 'last'],
  ];
  const marFollowedByMonthRe = new RegExp(
    `^(?:\\s+(?:(?:to|al?|hasta|-)(?:\\s+(?:los?|el))?|(?:and|y|or|o)(?:\\s+(?:in|en))?))?\\s+${UNAMBIGUOUS_MONTH_WORD}\\b`
  );
  const validNumericDateOrdinalRe = /^(?:(?:[4-9]|1\d|2[04-9]|30)th|(?:[23]?1)st|2?2nd|2?3rd)\b/;
  const ordinalWord =
    '(?:first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|last|primer[oa]?|segund[oa]|tercer[oa]?|cuart[oa]|quint[oa]|ultim[oa])';
  const nthRe = new RegExp(
    `\\b(${ordinalWord})\\s+(${DAY_WORD})(\\s+(?:of (?:the |every |each )?month|de cada mes|del mes))?\\b`,
    'g'
  );
  runAll(nthRe, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    // Leave "9 y cuarto lunes" for extractTimes ("9:15") + extractWeekdays ("lunes").
    if (/^cuarto$/.test(m[1]!) && /\b\d{1,2}\s+y\s+$/.test(text.slice(0, m.index))) return;
    // Leave numeric date ordinals like "1st mar and apr" / "1st mar to may" for date + month extraction.
    if (
      /^\d/.test(m[1]!) &&
      m[2] === 'mar' &&
      !m[3] &&
      marFollowedByMonthRe.test(text.slice(endIdx))
    ) {
      return;
    }
    const day = dayNumber(m[2]!);
    if (day === null) return;
    const nth = ORDINALS.find(([re]) => re.test(m[1]!))?.[1];
    if (nth === undefined) return;
    state.nthWeekdays.push({ day, nth });
    consume(state, m.index, endIdx);
  });

  // Catch malformed or out-of-range nth-weekday ordinals (0th, 01st, 2th, 6th+,
  // sexto, etc.) before extractMonthDays turns them into a DOM-OR-DOW union.
  const outOfRangeWordOrdinal =
    '(?:sixth|seventh|eighth|ninth|tenth|sext[oa]|septim[oa]|octav[oa]|noven[oa]|decim[oa])';
  const outOfRangeNthRe = new RegExp(
    `\\b(?:\\d+(?:st|nd|rd|th|to|mo|vo|no|ro|do|[oa])|${outOfRangeWordOrdinal})\\s+(${DAY_WORD})(\\s+(?:of (?:the |every |each )?month|de cada mes|del mes))?\\b`,
    'g'
  );
  runAll(outOfRangeNthRe, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    if (
      validNumericDateOrdinalRe.test(m[0]) &&
      m[1] === 'mar' &&
      !m[2] &&
      marFollowedByMonthRe.test(text.slice(endIdx))
    ) {
      return;
    }
    state.invalidNthWeekday = true;
    consume(state, m.index, endIdx);
  });
}

/** Extract weekday/weekend group phrases before intervals can grab "todos los dias". */
function extractWeekdayGroups(text: string, state: Extraction): void {
  runAll(
    /\b(?:weekdays?|entre semana|dias? (?:habiles|laborables)|business days)\b/g,
    text,
    (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      state.weekdayRanges.push({ from: 1, to: 5 });
      consume(state, m.index, endIdx);
    }
  );
  runAll(/\b(?:weekends?|fines? de semana)\b/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    state.weekdays.add(6);
    state.weekdays.add(0);
    consume(state, m.index, endIdx);
  });
}

/** Extract weekday ranges ("lunes a viernes", "lun a vie") and individual weekday names. */
function extractWeekdays(text: string, state: Extraction): void {
  const rangePatterns = [
    new RegExp(
      `\\b(?:(?:from|del?|desde)\\s+)?(?:(?:los?|el)\\s+)?(${DAY_WORD})\\s+(?:to|al?|hasta|-)\\s+(?:(?:los?|el)\\s+)?(${DAY_WORD})\\b`,
      'g'
    ),
    new RegExp(
      `\\b(?:between|entre)\\s+(?:(?:los?|el)\\s+)?(${DAY_WORD})\\s+(?:and|y)\\s+(?:(?:los?|el)\\s+)?(${DAY_WORD})\\b`,
      'g'
    ),
  ];
  for (const rangeRe of rangePatterns) {
    runAll(rangeRe, text, (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      const from = dayNumber(m[1]!);
      const to = dayNumber(m[2]!);
      if (from === null || to === null || from === to) return;
      state.weekdayRanges.push({ from, to });
      consume(state, m.index, endIdx);
    });
  }

  for (const [regex, value] of WEEKDAYS) {
    runAll(new RegExp(regex.source, 'g'), text, (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      state.weekdays.add(value);
      consume(state, m.index, endIdx);
    });
  }
}

/**
 * "cada quincena" / semi-monthly. Spanish payroll and billing say this
 * constantly, and unlike "cada 2 semanas" it does have an exact cron form:
 * the conventional reading is the 1st and the 15th — the very fallback the
 * multi-week refusal already recommends. The reading is an interpretation
 * rather than a literal 14-day cadence, so it reports an assumption, and the
 * gap it produces is uneven, so it reports a caveat.
 *
 * "bimonthly" is deliberately absent: in English it means both every two
 * months and twice a month, and picking one would be exactly the kind of
 * silent guess this engine refuses to make.
 */
function extractSemiMonthly(text: string, state: Extraction): void {
  runAll(
    /\b(?:quincenal(?:mente)?|quincena|semi[-\s]?monthly|twice (?:a|per) month|2 veces al mes)\b/g,
    text,
    (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      state.semiMonthly = true;
      state.monthDays.push(1, 15);
      consume(state, m.index, endIdx);
    }
  );
}

/** Extract day-of-month anchors: "el 15", "on the 1st", "primer dia del mes", "ultimo dia". */
function extractMonthDays(text: string, state: Extraction): void {
  runAll(
    /\b(?:first day(?:\s+of (?:the |every |each )?month)?|primer dia(?:\s+(?:de cada|del?) mes)?)\b/g,
    text,
    (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      state.monthDays.push(1);
      consume(state, m.index, endIdx);
    }
  );
  runAll(
    /\b(?:last day(?:\s+of (?:the |every |each )?month)?|ultimo dia(?:\s+(?:de cada|del?) mes)?)\b/g,
    text,
    (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      state.lastDayOfMonth = true;
      consume(state, m.index, endIdx);
    }
  );

  // Bare English ordinals ("every 25th", "the 1st and 15th", "3rd of January").
  // The suffix itself disambiguates a date from a clock hour, so no lead-in
  // phrase is required — unlike the Spanish "el 15", handled below.
  runAll(/\b(\d{1,2})(?:st|nd|rd|th)(\s+of (?:the |every |each )?month)?\b/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    const day = Number(m[1]);
    if (!Number.isInteger(day) || day < 1 || day > 31) return;
    state.monthDays.push(day);
    consume(state, m.index, endIdx);
  });

  runAll(
    /\b(?:on the|el dia|los dias|el|dia)\s+(\d{1,2})(?:st|nd|rd|th)?(\s+(?:de cada mes|del? mes|of (?:the |every |each )?month))?\b/g,
    text,
    (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      // Without the "of the month" tail, a bare "el 15" is ambiguous with an
      // hour in Spanish ("el 15" vs "a las 15") — require the tail OR an
      // ordinal suffix to read it as a date.
      if (!m[2] && !/(?:st|nd|rd|th)/.test(m[0])) return;
      const day = Number(m[1]);
      if (!Number.isInteger(day) || day < 1 || day > 31) return;
      state.monthDays.push(day);
      consume(state, m.index, endIdx);
    }
  );
}

/** Extract month ranges before weekdays so "de ene a mar" resolves "mar" as March. */
function extractMonthRanges(text: string, state: Extraction): void {
  const rangePatterns = [
    new RegExp(
      `\\b(?:(?:from|del?|desde)\\s+)?(?:(?:los?|el)\\s+)?(${MONTH_OR_MAR_WORD})\\s+(?:to|al?|hasta|-)\\s+(?:(?:los?|el)\\s+)?(${MONTH_OR_MAR_WORD})\\b`,
      'g'
    ),
    new RegExp(
      `\\b(?:between|entre)\\s+(?:(?:los?|el)\\s+)?(${MONTH_OR_MAR_WORD})\\s+(?:and|y)\\s+(?:(?:los?|el)\\s+)?(${MONTH_OR_MAR_WORD})\\b`,
      'g'
    ),
  ];
  for (const rangeRe of rangePatterns) {
    runAll(rangeRe, text, (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      const left = m[1]!;
      const right = m[2]!;
      // Only accept "mar" as March when paired with an unambiguous month.
      const leftUnambiguous = monthNumber(left, false) !== null;
      const rightUnambiguous = monthNumber(right, false) !== null;
      if (!leftUnambiguous && !rightUnambiguous) return;
      const from = monthNumber(left, true);
      const to = monthNumber(right, true);
      if (from === null || to === null || from === to) return;
      state.monthRanges.push({ from, to });
      consume(state, m.index, endIdx);
    });
  }
}

/**
 * Extract single month names, and resolve "mar" as March when it appears
 * directly alongside an unambiguous month in a list rather than a weekday range.
 */
function extractSingleMonths(text: string, state: Extraction): void {
  for (const [regex, value] of MONTHS) {
    runAll(new RegExp(regex.source, 'g'), text, (m) => {
      const endIdx = m.index + m[0].length;
      if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
      state.months.add(value);
      consume(state, m.index, endIdx);
    });
  }

  if (state.months.size === 0 && state.monthRanges.length === 0) return;

  const precededByExplicitWeekdayRe = new RegExp(
    `\\b${UNAMBIGUOUS_DAY_WORD}\\s+(?:and|y|or|o|to|al?|hasta|-)(?:\\s+(?:on|los?|el))?\\s+$`
  );
  const followedByExplicitWeekdayRe = new RegExp(
    `^\\s+(?:and|y|or|o|to|al?|hasta|-)(?:\\s+(?:on|los?|el))?\\s+${UNAMBIGUOUS_DAY_WORD}\\b`
  );
  const precededByExplicitMonthRe = new RegExp(
    `\\b${UNAMBIGUOUS_MONTH_WORD}\\s+(?:and|y|or|o)(?:\\s+(?:in|en))?\\s+$`
  );
  const followedByExplicitMonthRe = new RegExp(
    `^\\s+(?:and|y|or|o)(?:\\s+(?:in|en))?\\s+${UNAMBIGUOUS_MONTH_WORD}\\b`
  );
  const precededByInEnRe = /\b(?:in|en)\s+$/;
  const precededByBareWeekdayRe = new RegExp(`\\b${UNAMBIGUOUS_DAY_WORD}\\s+$`);
  const followedByBareWeekdayRe = new RegExp(`^\\s+${UNAMBIGUOUS_DAY_WORD}\\b`);
  const precededByBareMonthRe = new RegExp(`\\b${UNAMBIGUOUS_MONTH_WORD}\\s+$`);
  const followedByBareMonthRe = new RegExp(`^\\s+${UNAMBIGUOUS_MONTH_WORD}\\b`);
  runAll(/\bmar\b/g, text, (m) => {
    const endIdx = m.index + m[0].length;
    if (overlapsConsumedSpan(state.consumed, m.index, endIdx)) return;
    const before = text.slice(0, m.index);
    const after = text.slice(endIdx);
    // Precedence: explicit weekday link > explicit month link > bare weekday > bare month.
    if (precededByExplicitWeekdayRe.test(before) || followedByExplicitWeekdayRe.test(after)) {
      return;
    }
    if (
      precededByExplicitMonthRe.test(before) ||
      followedByExplicitMonthRe.test(after) ||
      precededByInEnRe.test(before)
    ) {
      state.months.add(3);
      consume(state, m.index, endIdx);
      return;
    }
    if (precededByBareWeekdayRe.test(before) || followedByBareWeekdayRe.test(after)) {
      return;
    }
    if (precededByBareMonthRe.test(before) || followedByBareMonthRe.test(after)) {
      state.months.add(3);
      consume(state, m.index, endIdx);
    }
  });
}

function leftoverTokens(text: string, consumed: Uint8Array): string[] {
  const tokens: string[] = [];
  let tokenStart = -1;
  for (let i = 0; i <= text.length; i += 1) {
    const isSep = i === text.length || consumed[i] === 1 || /\s/.test(text[i]!);
    if (isSep) {
      if (tokenStart !== -1) {
        const token = text.slice(tokenStart, i);
        if (!FILLER.has(token)) tokens.push(token);
        tokenStart = -1;
      }
    } else if (tokenStart === -1) {
      tokenStart = i;
    }
  }
  return tokens;
}

function formatBoundedRangeField(
  ranges: ReadonlyArray<NumericRange>,
  singles: ReadonlySet<number>,
  min: number,
  max: number
): string | null {
  const intervals: Array<[number, number]> = [];
  for (const { from, to } of ranges) {
    if (from <= to) {
      intervals.push([from, to]);
    } else {
      intervals.push([from, max], [min, to]);
    }
  }
  for (const value of singles) {
    intervals.push([value, value]);
  }
  if (intervals.length === 0) return null;

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of intervals) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1]) {
      prev[1] = Math.max(prev[1], end);
    } else {
      merged.push([start, end]);
    }
  }

  return merged
    .map(([start, end]) => (start === end ? String(start) : `${start}-${end}`))
    .join(',');
}

function formatHourRanges(ranges: ReadonlyArray<HourRange>, step: number): string {
  // Bucket by start % step so ranges with the same step parity merge when
  // overlapping or touching, while distinct parity buckets stay disjoint.
  const buckets = new Map<number, Array<{ start: number; end: number }>>();
  for (const range of ranges) {
    const key = step === 1 ? 0 : range.start % step;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push({ start: range.start, end: range.end });
  }

  const merged: Array<{ start: number; end: number }> = [];
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => a.start - b.start || a.end - b.end);
    const bucketMerged: Array<{ start: number; end: number }> = [];
    for (const range of bucket) {
      const prev = bucketMerged[bucketMerged.length - 1];
      if (prev && range.start <= prev.end) {
        prev.end = Math.max(prev.end, range.end);
      } else {
        bucketMerged.push({ start: range.start, end: range.end });
      }
    }
    merged.push(...bucketMerged);
  }

  merged.sort((a, b) => a.start - b.start || a.end - b.end);
  return merged
    .map(({ start, end }) => (step === 1 ? `${start}-${end}` : `${start}-${end}/${step}`))
    .join(',');
}

function expandCronField(field: string, min: number, max: number): Set<number> | null {
  const result = new Set<number>();
  for (const part of field.split(',')) {
    if (part.length === 0) return null;
    const slashParts = part.split('/');
    if (slashParts.length > 2) return null;
    const base = slashParts[0]!;
    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1]!)) return null;
      step = Number(slashParts[1]);
      if (!Number.isInteger(step) || step < 1) return null;
    }

    let rangeStart: number;
    let rangeEnd: number;
    if (base === '*') {
      rangeStart = min;
      rangeEnd = max;
    } else if (base.includes('-')) {
      const bounds = base.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) {
        return null;
      }
      rangeStart = Number(bounds[0]);
      rangeEnd = Number(bounds[1]);
      if (rangeStart < min || rangeEnd > max || rangeStart > rangeEnd) return null;
    } else {
      if (!/^\d+$/.test(base) || slashParts.length === 2) return null;
      const value = Number(base);
      if (value < min || value > max) return null;
      rangeStart = value;
      rangeEnd = value;
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      if (result.has(v)) return null;
      result.add(v);
    }
  }
  return result;
}

function setsEqual(a: ReadonlySet<number> | null, b: ReadonlySet<number>): boolean {
  if (!a || a.size !== b.size) return false;
  for (const value of b) {
    if (!a.has(value)) return false;
  }
  return true;
}

function expandBoundedRanges(
  ranges: ReadonlyArray<NumericRange>,
  singles: ReadonlySet<number>,
  min: number,
  max: number
): Set<number> {
  const values = new Set<number>(singles);
  for (const { from, to } of ranges) {
    if (from <= to) {
      for (let v = from; v <= to; v += 1) values.add(v);
    } else {
      for (let v = from; v <= max; v += 1) values.add(v);
      for (let v = min; v <= to; v += 1) values.add(v);
    }
  }
  return values;
}

/**
 * Defense-in-depth composition invariant: verifies that every non-empty
 * extracted schedule component is faithfully represented in the final 5 cron
 * fields before `phraseToCron` returns `ok: true`.
 */
export function allExtractedReflected(
  state: Readonly<{
    times: ReadonlyArray<TimeOfDay>;
    hourRanges: ReadonlyArray<HourRange>;
    interval: IntervalSpec | null;
    weekdays: ReadonlySet<number>;
    weekdayRanges: ReadonlyArray<NumericRange>;
    nthWeekdays: ReadonlyArray<NthWeekday>;
    monthDays: ReadonlyArray<number>;
    lastDayOfMonth: boolean;
    months: ReadonlySet<number>;
    monthRanges: ReadonlyArray<NumericRange>;
  }>,
  fields: Readonly<{
    minute: string;
    hour: string;
    dom: string;
    month: string;
    dow: string;
  }>
): boolean {
  if (state.times.length > 0) {
    const expectedHours = new Set(state.times.map((t) => t.hour));
    if (!setsEqual(expandCronField(fields.hour, 0, 23), expectedHours)) return false;
    if (state.interval?.unit === 'minute') {
      if (state.times.some((t) => t.minute !== 0)) return false;
    } else {
      const expectedMinutes = new Set(state.times.map((t) => t.minute));
      if (!setsEqual(expandCronField(fields.minute, 0, 59), expectedMinutes)) return false;
    }
  }

  if (state.hourRanges.length > 0) {
    const step = state.interval?.unit === 'hour' ? state.interval.step : 1;
    const expectedHours = new Set<number>();
    for (const { start, end } of state.hourRanges) {
      for (let h = start; h <= end; h += step) expectedHours.add(h);
    }
    if (!setsEqual(expandCronField(fields.hour, 0, 23), expectedHours)) return false;
  }

  if (state.nthWeekdays.length > 0) {
    if (
      state.nthWeekdays.length !== 1 ||
      state.weekdays.size > 0 ||
      state.weekdayRanges.length > 0
    ) {
      return false;
    }
    const { day, nth } = state.nthWeekdays[0]!;
    const expectedToken = nth === 'last' ? `${day}L` : `${day}#${nth}`;
    if (fields.dow !== expectedToken) return false;
  } else if (state.weekdays.size > 0 || state.weekdayRanges.length > 0) {
    const expectedDow = expandBoundedRanges(state.weekdayRanges, state.weekdays, 0, 6);
    if (!setsEqual(expandCronField(fields.dow, 0, 6), expectedDow)) return false;
  }

  if (state.monthDays.length > 0 || state.lastDayOfMonth) {
    const tokens = fields.dom.split(',');
    if (tokens.includes('L') !== state.lastDayOfMonth) return false;
    const numericTokens = tokens.filter((token) => token !== 'L');
    if (state.monthDays.length > 0) {
      if (numericTokens.length === 0) return false;
      const expectedDom = new Set(state.monthDays);
      if (!setsEqual(expandCronField(numericTokens.join(','), 1, 31), expectedDom)) return false;
    } else if (numericTokens.length > 0) {
      return false;
    }
  }

  if (state.months.size > 0 || state.monthRanges.length > 0) {
    const expectedMonths = expandBoundedRanges(state.monthRanges, state.months, 1, 12);
    if (!setsEqual(expandCronField(fields.month, 1, 12), expectedMonths)) return false;
  }

  if (state.interval !== null) {
    const { unit, step } = state.interval;
    if (unit === 'minute') {
      const expectedMinutes = new Set<number>();
      for (let m = 0; m <= 59; m += step) expectedMinutes.add(m);
      if (!setsEqual(expandCronField(fields.minute, 0, 59), expectedMinutes)) return false;
    } else if (unit === 'hour' && state.hourRanges.length === 0) {
      const expectedHours = new Set<number>();
      for (let h = 0; h <= 23; h += step) expectedHours.add(h);
      if (!setsEqual(expandCronField(fields.hour, 0, 23), expectedHours)) return false;
    } else if (unit === 'day' && step > 1) {
      if (fields.dom !== `*/${step}`) return false;
    } else if (unit === 'month' && step > 1) {
      if (fields.month !== `*/${step}`) return false;
    }
  }

  return true;
}

const CONFLICTING_SCHEDULE_RESULT: CronPhraseResult = {
  ok: false,
  reason: 'unsupported',
  detail: { key: 'utilities.tool.cron.phrase.unsupported.conflictingSchedule' },
};

export function phraseToCron(phrase: string): CronPhraseResult {
  const text = normalize(phrase);
  if (text.length === 0) return { ok: false, reason: 'empty' };

  const state: Extraction = {
    consumed: new Uint8Array(text.length),
    times: [],
    hourRanges: [],
    invalidHourRange: false,
    invalidNthWeekday: false,
    interval: null,
    intervalConflict: false,
    stepOutOfRange: null,
    weekdays: new Set(),
    weekdayRanges: [],
    nthWeekdays: [],
    semiMonthly: false,
    monthDays: [],
    lastDayOfMonth: false,
    months: new Set(),
    monthRanges: [],
  };

  // Compound spans run before their sub-tokens so inner pieces are never stolen.
  extractHourRange(text, state);
  extractSemiMonthly(text, state);
  extractNthWeekdays(text, state);
  extractMonthDays(text, state);
  extractWeekdayGroups(text, state);
  extractInterval(text, state);
  extractMonthRanges(text, state);
  extractSingleMonths(text, state);
  extractWeekdays(text, state);
  extractTimes(text, state);

  const leftover = leftoverTokens(text, state.consumed);
  if (leftover.length > 0) {
    return { ok: false, reason: 'unrecognized', leftover };
  }

  // Out-of-range, conflicting cadences, and invalid hour windows must win over
  // "nothing found" so their specific explanation is never lost.
  if (state.stepOutOfRange) {
    return {
      ok: false,
      reason: 'unsupported',
      detail: {
        key: 'utilities.tool.cron.phrase.unsupported.stepOutOfRange',
        values: { step: state.stepOutOfRange.step, max: state.stepOutOfRange.max },
      },
    };
  }
  if (state.intervalConflict) {
    return {
      ok: false,
      reason: 'unsupported',
      detail: { key: 'utilities.tool.cron.phrase.unsupported.conflictingIntervals' },
    };
  }
  if (state.invalidHourRange || state.invalidNthWeekday) {
    return CONFLICTING_SCHEDULE_RESULT;
  }

  const anythingExtracted =
    state.times.length > 0 ||
    state.hourRanges.length > 0 ||
    state.interval !== null ||
    state.weekdays.size > 0 ||
    state.weekdayRanges.length > 0 ||
    state.nthWeekdays.length > 0 ||
    state.monthDays.length > 0 ||
    state.lastDayOfMonth ||
    state.months.size > 0 ||
    state.monthRanges.length > 0;
  if (!anythingExtracted) {
    return { ok: false, reason: 'unrecognized', leftover: [] };
  }

  const assumptions: CronPhraseNote[] = [];
  const caveats: CronPhraseNote[] = [];

  // ---- impossibilities first -------------------------------------------
  if (state.interval && state.interval.unit === 'week' && state.interval.step > 1) {
    return {
      ok: false,
      reason: 'unsupported',
      detail: {
        key: 'utilities.tool.cron.phrase.unsupported.multiWeek',
        values: { step: state.interval.step },
      },
    };
  }
  const uniqueMinutes = new Set(state.times.map((t) => t.minute));
  if (state.times.length > 1 && uniqueMinutes.size > 1) {
    return {
      ok: false,
      reason: 'unsupported',
      detail: { key: 'utilities.tool.cron.phrase.unsupported.mixedTimes' },
    };
  }
  if (
    state.nthWeekdays.length > 1 ||
    (state.nthWeekdays.length === 1 &&
      (state.weekdays.size > 0 || state.weekdayRanges.length > 0)) ||
    (state.times.length > 0 && state.hourRanges.length > 0) ||
    (state.interval?.unit === 'hour' && state.times.length > 0) ||
    (state.interval?.unit === 'minute' && state.times.some((t) => t.minute !== 0)) ||
    (state.interval?.unit === 'day' &&
      state.interval.step > 1 &&
      (state.monthDays.length > 0 || state.lastDayOfMonth)) ||
    (state.interval?.unit === 'month' &&
      state.interval.step > 1 &&
      (state.months.size > 0 || state.monthRanges.length > 0)) ||
    ((state.interval?.unit === 'month' || state.interval?.unit === 'year') &&
      (state.weekdays.size > 0 || state.weekdayRanges.length > 0) &&
      state.monthDays.length === 0 &&
      !state.lastDayOfMonth)
  ) {
    return CONFLICTING_SCHEDULE_RESULT;
  }

  // ---- field composition ------------------------------------------------
  let minute = '*';
  let hour = '*';
  let dom = '*';
  let month = '*';
  let dow = '*';

  if (state.nthWeekdays.length === 1) {
    const { day, nth } = state.nthWeekdays[0]!;
    dow = nth === 'last' ? `${day}L` : `${day}#${nth}`;
    caveats.push({
      key:
        nth === 'last'
          ? 'utilities.tool.cron.phrase.caveat.nonstandardLastWeekday'
          : 'utilities.tool.cron.phrase.caveat.nonstandardNthWeekday',
    });
  } else {
    const dowValue = formatBoundedRangeField(state.weekdayRanges, state.weekdays, 0, 6);
    if (dowValue) dow = dowValue;
  }

  if (state.monthDays.length > 0) {
    dom = [...new Set(state.monthDays)].sort((a, b) => a - b).join(',');
  }
  if (state.semiMonthly) {
    assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.semiMonthly' });
    caveats.push({ key: 'utilities.tool.cron.phrase.caveat.semiMonthlyGap' });
  }
  if (state.lastDayOfMonth) {
    dom = dom === '*' ? 'L' : `${dom},L`;
    caveats.push({ key: 'utilities.tool.cron.phrase.caveat.nonstandardLast' });
  }
  const monthValue = formatBoundedRangeField(state.monthRanges, state.months, 1, 12);
  if (monthValue) month = monthValue;

  if (state.times.length > 0) {
    const minuteValue = state.times[0]!.minute;
    minute = String(minuteValue);
    hour = [...new Set(state.times.map((t) => t.hour))].sort((a, b) => a - b).join(',');
  }

  const interval = state.interval;
  if (interval) {
    switch (interval.unit) {
      case 'minute': {
        minute = interval.step === 1 ? '*' : `*/${interval.step}`;
        if (interval.step > 1 && 60 % interval.step !== 0) {
          caveats.push({
            key: 'utilities.tool.cron.phrase.caveat.minuteStepUneven',
            values: { step: interval.step, tail: 60 % interval.step },
          });
        }
        if (state.times.length > 0) {
          // "every 5 minutes at 8am" reads as: within hour 8.
          hour = [...new Set(state.times.map((t) => t.hour))].sort((a, b) => a - b).join(',');
        }
        if (state.hourRanges.length > 0) {
          hour = formatHourRanges(state.hourRanges, 1);
        }
        break;
      }
      case 'hour': {
        hour = interval.step === 1 ? '*' : `*/${interval.step}`;
        if (interval.step > 1 && 24 % interval.step !== 0) {
          caveats.push({
            key: 'utilities.tool.cron.phrase.caveat.hourStepUneven',
            values: { step: interval.step, tail: 24 % interval.step },
          });
        }
        minute = '0';
        assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.minuteZero' });
        if (state.hourRanges.length > 0) {
          if (
            interval.step > 1 &&
            state.hourRanges.some((range) => range.end - range.start < interval.step)
          ) {
            return CONFLICTING_SCHEDULE_RESULT;
          }
          hour = formatHourRanges(state.hourRanges, interval.step);
          if (interval.step > 1 || interval.minFirings !== undefined) {
            const expandedHours = expandCronField(hour, 0, 23);
            if (!expandedHours) {
              return CONFLICTING_SCHEDULE_RESULT;
            }
            if (interval.minFirings !== undefined) {
              if (expandedHours.size !== interval.minFirings) {
                return CONFLICTING_SCHEDULE_RESULT;
              }
            } else if (expandedHours.size < 2) {
              return CONFLICTING_SCHEDULE_RESULT;
            }
          }
        }
        break;
      }
      case 'day': {
        if (interval.step > 1) {
          dom = `*/${interval.step}`;
          caveats.push({
            key: 'utilities.tool.cron.phrase.caveat.domStepReset',
            values: { step: interval.step },
          });
        }
        if (state.times.length === 0 && state.hourRanges.length === 0) {
          minute = '0';
          hour = '0';
          assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.midnight' });
        }
        break;
      }
      case 'week': {
        if (dow === '*') {
          dow = '1';
          assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.monday' });
        }
        if (state.times.length === 0 && state.hourRanges.length === 0) {
          minute = '0';
          hour = '0';
          assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.midnight' });
        }
        break;
      }
      case 'year': {
        // Cron has no year field; a yearly cadence is January 1st.
        if (month === '*') {
          month = '1';
          assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.january' });
        }
        if (dom === '*' && dow === '*') {
          dom = '1';
          assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.firstOfMonth' });
        }
        if (interval.step > 1) {
          caveats.push({
            key: 'utilities.tool.cron.phrase.caveat.noYearField',
            values: { step: interval.step },
          });
        }
        if (state.times.length === 0 && state.hourRanges.length === 0) {
          minute = '0';
          hour = '0';
          assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.midnight' });
        }
        break;
      }
      case 'month': {
        if (interval.step > 1) {
          month = `*/${interval.step}`;
          if (12 % interval.step !== 0) {
            caveats.push({
              key: 'utilities.tool.cron.phrase.caveat.monthStepUneven',
              values: { step: interval.step, tail: 12 % interval.step },
            });
          }
        }
        if (dom === '*' && dow === '*') {
          dom = '1';
          assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.firstOfMonth' });
        }
        if (state.times.length === 0 && state.hourRanges.length === 0) {
          minute = '0';
          hour = '0';
          assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.midnight' });
        }
        break;
      }
    }
  }

  if (
    state.hourRanges.length > 0 &&
    (!interval || (interval.unit !== 'minute' && interval.unit !== 'hour'))
  ) {
    // A bare window or a window on a coarser cadence runs hourly within it.
    hour = formatHourRanges(state.hourRanges, 1);
    minute = '0';
    assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.minuteZero' });
    assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.hourlyWindow' });
  }

  const seenPmEnds = new Set<number>();
  for (const range of state.hourRanges) {
    if (range.pmAssumed && !seenPmEnds.has(range.end)) {
      seenPmEnds.add(range.end);
      assumptions.push({
        key: 'utilities.tool.cron.phrase.assumption.pmWindowEnd',
        values: { end: range.end - 12, shifted: range.end },
      });
    }
  }

  // Times only, no interval and no date anchor → a daily schedule.
  if (
    !interval &&
    state.hourRanges.length === 0 &&
    state.times.length > 0 &&
    dom === '*' &&
    dow === '*' &&
    month === '*'
  ) {
    assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.daily' });
  }

  // Weekday-only or date-only phrases still need a time.
  if (!interval && state.hourRanges.length === 0 && state.times.length === 0) {
    minute = '0';
    hour = '0';
    assumptions.push({ key: 'utilities.tool.cron.phrase.assumption.midnight' });
  }

  if (state.monthDays.length > 0 && month !== '*') {
    const selectedMonths = expandCronField(month, 1, 12);
    if (!selectedMonths || selectedMonths.size === 0) {
      return CONFLICTING_SCHEDULE_RESULT;
    }
    let maxMonthLength = 0;
    for (const m of selectedMonths) {
      const len = MONTH_MAX_DAYS[m] ?? 0;
      if (len > maxMonthLength) maxMonthLength = len;
    }
    if (state.monthDays.some((day) => day > maxMonthLength)) {
      return CONFLICTING_SCHEDULE_RESULT;
    }
  }

  if (dom !== '*' && dow !== '*') {
    caveats.push({ key: 'utilities.tool.cron.phrase.caveat.domDowUnion' });
  }

  if (!allExtractedReflected(state, { minute, hour, dom, month, dow })) {
    return CONFLICTING_SCHEDULE_RESULT;
  }

  return {
    ok: true,
    expression: `${minute} ${hour} ${dom} ${month} ${dow}`,
    assumptions,
    caveats,
  };
}
