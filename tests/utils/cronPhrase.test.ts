import { describe, expect, it } from 'vitest';

import { phraseToCron } from '../../src/renderer/utils/cronPhrase';
import { allExtractedReflected } from '../../src/shared/utilities/cronPhrase';
import { parseCronExpression } from '../../src/renderer/utils/cronParser';

/**
 * The engine's contract has four legs, and the matrix below exercises each:
 *
 * 1. Faithfulness — the expression reflects every scheduling token, and a
 *    phrase with tokens the engine cannot consume FAILS instead of guessing.
 * 2. Transparent defaults — filled gaps surface as assumption keys.
 * 3. Honest impossibilities — intents cron cannot express return typed
 *    unsupported failures, never a wrong approximation.
 * 4. The classic gotchas — day-of-month steps and DOM+DOW union — arrive as
 *    caveat keys.
 *
 * Every accepted expression additionally round-trips through the real parser
 * (cron-parser via parseCronExpression), so the engine can never emit a
 * string the rest of the panel would reject.
 */

const K = 'utilities.tool.cron.phrase';

interface OkCase {
  readonly phrase: string;
  readonly expression: string;
  readonly assumptions?: readonly string[];
  readonly caveats?: readonly string[];
}

const OK_CASES: readonly OkCase[] = [
  // ---- the motivating example, both languages -------------------------
  {
    phrase: 'cron cada 3 dias 8am',
    expression: '0 8 */3 * *',
    caveats: [`${K}.caveat.domStepReset`],
  },
  {
    phrase: 'cada 3 días a las 8am',
    expression: '0 8 */3 * *',
    caveats: [`${K}.caveat.domStepReset`],
  },
  {
    phrase: 'every 3 days at 8am',
    expression: '0 8 */3 * *',
    caveats: [`${K}.caveat.domStepReset`],
  },

  // ---- minute and hour intervals --------------------------------------
  { phrase: 'cada 15 minutos', expression: '*/15 * * * *' },
  { phrase: 'every minute', expression: '* * * * *' },
  {
    phrase: 'every 15 minutes between 9 and 5',
    expression: '*/15 9-17 * * *',
    assumptions: [`${K}.assumption.pmWindowEnd`],
  },
  { phrase: 'cada 30 minutos de 9 a 17', expression: '*/30 9-17 * * *' },
  {
    phrase: 'cada hora',
    expression: '0 * * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'hourly',
    expression: '0 * * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'cada 2 horas entre las 9 y las 17',
    expression: '0 9-17/2 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  { phrase: 'cada 5 minutos los lunes', expression: '*/5 * * * 1' },

  // ---- plain times → daily schedules ----------------------------------
  {
    phrase: 'a las 8',
    expression: '0 8 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: '8am y 8pm',
    expression: '0 8,20 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  { phrase: 'daily at noon', expression: '0 12 * * *' },
  { phrase: 'todos los dias a las 7', expression: '0 7 * * *' },
  { phrase: 'diario a medianoche', expression: '0 0 * * *' },

  // ---- weekdays --------------------------------------------------------
  { phrase: 'lunes a viernes a las 9', expression: '0 9 * * 1-5' },
  { phrase: 'weekdays at 9:30', expression: '30 9 * * 1-5' },
  { phrase: 'los lunes y jueves a las 7', expression: '0 7 * * 1,4' },
  { phrase: 'fines de semana a mediodia', expression: '0 12 * * 0,6' },
  { phrase: 'miércoles a las 14:30', expression: '30 14 * * 3' },
  {
    phrase: 'entre semana',
    expression: '0 0 * * 1-5',
    assumptions: [`${K}.assumption.midnight`],
  },

  // ---- weekly / monthly ------------------------------------------------
  {
    phrase: 'weekly',
    expression: '0 0 * * 1',
    assumptions: [`${K}.assumption.monday`, `${K}.assumption.midnight`],
  },
  { phrase: 'cada semana los viernes a las 5pm', expression: '0 17 * * 5' },
  {
    phrase: 'monthly',
    expression: '0 0 1 * *',
    assumptions: [`${K}.assumption.firstOfMonth`, `${K}.assumption.midnight`],
  },
  { phrase: 'el 15 de cada mes a las 6am', expression: '0 6 15 * *' },
  { phrase: 'on the 1st at 6am', expression: '0 6 1 * *' },
  {
    phrase: 'cada 3 meses el 1st a las 9',
    expression: '0 9 1 */3 *',
  },
  {
    phrase: 'ultimo dia del mes a las 23:45',
    expression: '45 23 L * *',
    caveats: [`${K}.caveat.nonstandardLast`],
  },

  // ---- months ----------------------------------------------------------
  { phrase: 'sundays at 10am in january', expression: '0 10 * 1 0' },
  {
    phrase: 'first day of january at 8am',
    expression: '0 8 1 1 *',
  },

  // ---- DOM + DOW union caveat -----------------------------------------
  {
    phrase: 'on the 15th and mondays at 8am',
    expression: '0 8 15 * 1',
    caveats: [`${K}.caveat.domDowUnion`],
  },

  // ---- uneven steps get reset caveats ---------------------------------
  {
    phrase: 'every 40 minutes',
    expression: '*/40 * * * *',
    caveats: [`${K}.caveat.minuteStepUneven`],
  },
  { phrase: 'cada 30 minutos', expression: '*/30 * * * *' },
  {
    phrase: 'every 5 hours',
    expression: '0 */5 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
    caveats: [`${K}.caveat.hourStepUneven`],
  },
  {
    phrase: 'cada 2 horas',
    expression: '0 */2 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'cada 5 meses el 1st a las 9',
    expression: '0 9 1 */5 *',
    caveats: [`${K}.caveat.monthStepUneven`],
  },

  // ---- grammar expansion: number words, half/quarter, once/twice ------
  {
    phrase: 'cada dos dias a las 8',
    expression: '0 8 */2 * *',
    caveats: [`${K}.caveat.domStepReset`],
  },
  { phrase: 'every ten minutes', expression: '*/10 * * * *' },
  {
    phrase: 'de nueve a cinco cada 30 minutos',
    expression: '*/30 9-17 * * *',
    assumptions: [`${K}.assumption.pmWindowEnd`],
  },
  {
    phrase: 'a las ocho y media',
    expression: '30 8 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'half past 8',
    expression: '30 8 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  { phrase: 'quarter past 9 on weekdays', expression: '15 9 * * 1-5' },
  {
    phrase: 'a las once',
    expression: '0 11 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'a las dos y cuarto',
    expression: '15 2 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'once a day',
    expression: '0 0 * * *',
    assumptions: [`${K}.assumption.midnight`],
  },
  { phrase: 'once a day at 6am', expression: '0 6 * * *' },
  {
    phrase: 'twice a day',
    expression: '0 */12 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'una vez al dia a las 7',
    expression: '0 7 * * *',
  },
  { phrase: 'cada media hora', expression: '*/30 * * * *' },
  {
    phrase: 'once a week',
    expression: '0 0 * * 1',
    assumptions: [`${K}.assumption.monday`, `${K}.assumption.midnight`],
  },

  // ---- grammar drawn from sibling open-source parsers -------------------
  // These phrases come from the documented vocabularies of english-to-cron,
  // cron-talk and natural-cron-expression. Running their corpus through this
  // engine is what surfaced each gap below.
  {
    phrase: 'every year',
    expression: '0 0 1 1 *',
    assumptions: [
      `${K}.assumption.january`,
      `${K}.assumption.firstOfMonth`,
      `${K}.assumption.midnight`,
    ],
  },
  {
    phrase: 'annually',
    expression: '0 0 1 1 *',
    assumptions: [
      `${K}.assumption.january`,
      `${K}.assumption.firstOfMonth`,
      `${K}.assumption.midnight`,
    ],
  },
  {
    phrase: 'anualmente',
    expression: '0 0 1 1 *',
    assumptions: [
      `${K}.assumption.january`,
      `${K}.assumption.firstOfMonth`,
      `${K}.assumption.midnight`,
    ],
  },
  {
    phrase: 'every quarter',
    expression: '0 0 1 */3 *',
    assumptions: [`${K}.assumption.firstOfMonth`, `${K}.assumption.midnight`],
  },
  // Bare ordinals: the suffix marks a date, so no "on the" lead-in is needed.
  {
    phrase: 'every 25th',
    expression: '0 0 25 * *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'every 3rd of January',
    expression: '0 0 3 1 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'the 1st and 15th of the month',
    expression: '0 0 1,15 * *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'every other day',
    expression: '0 0 */2 * *',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.domStepReset`],
  },
  {
    phrase: 'cada dos dias',
    expression: '0 0 */2 * *',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.domStepReset`],
  },
  // nth/last weekday: cron's day-of-month field cannot express these, but the
  // Quartz # and L operators can — hence the non-standard caveat.
  {
    phrase: 'first monday of the month',
    expression: '0 0 * * 1#1',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'last friday of the month',
    expression: '0 0 * * 5L',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardLastWeekday`],
  },
  {
    phrase: 'primer lunes del mes',
    expression: '0 0 * * 1#1',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'ultimo viernes del mes',
    expression: '0 0 * * 5L',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardLastWeekday`],
  },
  // "cada quincena" is the Spanish payroll idiom. Unlike "cada 2 semanas" it
  // HAS an exact cron form — the 1st and the 15th — so it must be accepted,
  // not refused; the notes carry the reading and the uneven gap.
  {
    phrase: 'cada quincena',
    expression: '0 0 1,15 * *',
    assumptions: [`${K}.assumption.semiMonthly`, `${K}.assumption.midnight`],
    caveats: [`${K}.caveat.semiMonthlyGap`],
  },
  {
    phrase: 'quincenalmente',
    expression: '0 0 1,15 * *',
    assumptions: [`${K}.assumption.semiMonthly`, `${K}.assumption.midnight`],
    caveats: [`${K}.caveat.semiMonthlyGap`],
  },
  {
    phrase: 'cada quincena a las 8am',
    expression: '0 8 1,15 * *',
    assumptions: [`${K}.assumption.semiMonthly`],
    caveats: [`${K}.caveat.semiMonthlyGap`],
  },
  {
    phrase: 'twice a month',
    expression: '0 0 1,15 * *',
    assumptions: [`${K}.assumption.semiMonthly`, `${K}.assumption.midnight`],
    caveats: [`${K}.caveat.semiMonthlyGap`],
  },
  {
    phrase: 'semi-monthly',
    expression: '0 0 1,15 * *',
    assumptions: [`${K}.assumption.semiMonthly`, `${K}.assumption.midnight`],
    caveats: [`${K}.caveat.semiMonthlyGap`],
  },
  { phrase: 'each day at 6am', expression: '0 6 * * *' },
  { phrase: 'every weekday at 9', expression: '0 9 * * 1-5' },

  // ---- windows without an interval ------------------------------------
  {
    phrase: 'weekdays between 9 and 5',
    expression: '0 9-17 * * 1-5',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },

  // ---- composed multi-part schedules (faithfulness regressions) --------
  { phrase: 'weekdays and saturdays at 9am', expression: '0 9 * * 1-5,6' },
  { phrase: 'entre semana y los sabados a las 9', expression: '0 9 * * 1-5,6' },
  { phrase: 'monday, wednesday to friday at 9', expression: '0 9 * * 1,3-5' },
  { phrase: 'lunes, miercoles a viernes a las 9', expression: '0 9 * * 1,3-5' },
  {
    phrase: 'todos los dias de 9 a 17',
    expression: '0 9-17 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },
  {
    phrase: 'every day between 9 and 5',
    expression: '0 9-17 * * *',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'cada hora de 8 a 12 y de 14 a 18',
    expression: '0 8-12,14-18 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'every hour from 8 to 12 and from 14 to 18',
    expression: '0 8-12,14-18 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'de enero a marzo el dia 1 de cada mes',
    expression: '0 0 1 1-3 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'from january to march on the 1st of the month',
    expression: '0 0 1 1-3 *',
    assumptions: [`${K}.assumption.midnight`],
  },

  // ---- multiple & wraparound weekday/month ranges ----------------------
  { phrase: 'monday to wednesday and friday to saturday at 9', expression: '0 9 * * 1-3,5-6' },
  { phrase: 'saturday to sunday at 9', expression: '0 9 * * 0,6' },
  {
    phrase: 'de noviembre a febrero el dia 1 de cada mes',
    expression: '0 0 1 1-2,11-12 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'from january to march and june on the 1st',
    expression: '0 0 1 1-3,6 *',
    assumptions: [`${K}.assumption.midnight`],
  },

  // ---- abbreviated ranges & mar disambiguation -------------------------
  { phrase: 'lun a vie a las 9', expression: '0 9 * * 1-5' },
  {
    phrase: 'de ene a mar el dia 1 de cada mes',
    expression: '0 0 1 1-3 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  { phrase: 'mar a jue a las 9', expression: '0 9 * * 2-4' },

  // ---- weekday groups combined with "todos los dias" -------------------
  { phrase: 'todos los dias habiles a las 9', expression: '0 9 * * 1-5' },
  {
    phrase: 'todos los dias laborables de 9 a 17',
    expression: '0 9-17 * * 1-5',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },

  // ---- nth-weekday ordering, abbreviations, cadence, and "y cuarto" ----
  {
    phrase: '1st monday at 9',
    expression: '0 9 * * 1#1',
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: '1st fri at 9',
    expression: '0 9 * * 5#1',
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'the 3rd friday of the month',
    expression: '0 0 * * 5#3',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'first monday of every month at 9',
    expression: '0 9 * * 1#1',
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'primer lunes de cada mes a las 9',
    expression: '0 9 * * 1#1',
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'monthly on the first monday at 9',
    expression: '0 9 * * 1#1',
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  { phrase: 'a las 9 y cuarto lunes', expression: '15 9 * * 1' },

  // ---- compatible daily cadence frame with sub-day intervals -----------
  { phrase: 'cada 15 minutos todos los dias de 9 a 17', expression: '*/15 9-17 * * *' },
  {
    phrase: 'cada 2 horas todos los dias',
    expression: '0 */2 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'hourly daily',
    expression: '0 * * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  { phrase: 'every 5 minutes at 8am', expression: '*/5 8 * * *' },

  // ---- multiple hour windows and coarser intervals + hour windows ------
  {
    phrase: 'cada 2 horas de 8 a 12 y de 14 a 18',
    expression: '0 8-12/2,14-18/2 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'every 15 minutes from 8 to 12 and from 14 to 18',
    expression: '*/15 8-12,14-18 * * *',
  },
  {
    phrase: 'every 3 days between 9 and 5',
    expression: '0 9-17 */3 * *',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
    caveats: [`${K}.caveat.domStepReset`],
  },
  {
    phrase: 'weekly between 9 and 5',
    expression: '0 9-17 * * 1',
    assumptions: [
      `${K}.assumption.monday`,
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'monthly between 9 and 5',
    expression: '0 9-17 1 * *',
    assumptions: [
      `${K}.assumption.firstOfMonth`,
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'yearly between 9 and 5',
    expression: '0 9-17 1 1 *',
    assumptions: [
      `${K}.assumption.january`,
      `${K}.assumption.firstOfMonth`,
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },

  // ---- overlapping/touching stepped hour windows -----------------------
  {
    phrase: 'every 2 hours from 8 to 12 and from 10 to 14',
    expression: '0 8-14/2 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'cada 2 horas de 8 a 12 y de 10 a 12',
    expression: '0 8-12/2 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'every 2 hours from 8 to 12 and from 12 to 16',
    expression: '0 8-16/2 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'every 2 hours from 8 to 12 and from 9 to 13 and from 10 to 14',
    expression: '0 8-14/2,9-13/2 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
  {
    phrase: 'every 3 hours from 9 to 15 and from 12 to 18',
    expression: '0 9-18/3 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },

  // ---- 12h PM-end shift boundary and :00 / noon / midnight / articles --
  {
    phrase: 'from 12 to 5',
    expression: '0 12-17 * * *',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'cada 15 minutos de 9:00 a 17:00',
    expression: '*/15 9-17 * * *',
  },
  {
    phrase: 'todos los dias de 9:00 a 17:00',
    expression: '0 9-17 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },
  {
    phrase: 'cada 15 minutos de 8am a mediodia',
    expression: '*/15 8-12 * * *',
  },
  {
    phrase: 'del lunes al viernes a las 9',
    expression: '0 9 * * 1-5',
  },
  {
    phrase: 'de los lunes a los viernes a las 9',
    expression: '0 9 * * 1-5',
  },
  {
    phrase: 'de enero al marzo el dia 1 de cada mes',
    expression: '0 0 1 1-3 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'from 9:00 to 17:00',
    expression: '0 9-17 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },
  {
    phrase: 'from 8am to noon',
    expression: '0 8-12 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },
  {
    phrase: 'between 9:00am and 5:00pm',
    expression: '0 9-17 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },
  {
    phrase: 'from midnight to 6am',
    expression: '0 0-6 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },
  {
    phrase: 'del mediodia a las 5pm',
    expression: '0 12-17 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },

  // ---- calendar date boundaries ----------------------------------------
  {
    phrase: '29th of February',
    expression: '0 0 29 2 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: '31st of January and April',
    expression: '0 0 31 1,4 *',
    assumptions: [`${K}.assumption.midnight`],
  },

  // ---- mar disambiguation in month lists vs weekday lists --------------
  {
    phrase: 'jan, feb, mar',
    expression: '0 0 * 1,2,3 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'ene, feb, mar, abr',
    expression: '0 0 * 1,2,3,4 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'from nov to feb and mar',
    expression: '0 0 * 1-2,3,11-12 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'mar, apr, may',
    expression: '0 0 * 3,4,5 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'weekdays in jan, feb, mar',
    expression: '0 0 * 1,2,3 1-5',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'lun, mar, mie',
    expression: '0 0 * * 1,2,3',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'lun, mar en enero',
    expression: '0 0 * 1 1,2',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'mar en enero',
    expression: '0 0 * 1 2',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'mar a jue en enero',
    expression: '0 0 * 1 2-4',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en febrero, mar y jue',
    expression: '0 0 * 2 2,4',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en enero, mar y mie',
    expression: '0 0 * 1 2,3',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'lun, mar, enero',
    expression: '0 0 * 1 1,2',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'de ene a feb, mar y jue',
    expression: '0 0 * 1-2 2,4',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'entre lun y mar, enero',
    expression: '0 0 * 1 1-2',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'between mon and mar, jan',
    expression: '0 0 * 1 1-2',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en ene, en mar',
    expression: '0 0 * 1,3 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'in jan, in mar',
    expression: '0 0 * 1,3 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en mar, en abr',
    expression: '0 0 * 3,4 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'in mar, in apr',
    expression: '0 0 * 3,4 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en ene, feb, mar los lunes',
    expression: '0 0 * 1,2,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'in jan, feb, mar on mon',
    expression: '0 0 * 1,2,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'in jan and mar, mon',
    expression: '0 0 * 1,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en ene y mar, lun',
    expression: '0 0 * 1,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'in jan and in mar, mon',
    expression: '0 0 * 1,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en ene y en mar, lun',
    expression: '0 0 * 1,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'in jan, in mar, mon',
    expression: '0 0 * 1,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en ene, en mar, lun',
    expression: '0 0 * 1,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'mon, mar and apr',
    expression: '0 0 * 3,4 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'lun, mar y abr',
    expression: '0 0 * 3,4 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'mon, mar and in apr',
    expression: '0 0 * 3,4 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'lun, mar y en abr',
    expression: '0 0 * 3,4 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'in mar, in apr, mon',
    expression: '0 0 * 3,4 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en mar, en abr, lun',
    expression: '0 0 * 3,4 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'in jan, mon, in mar',
    expression: '0 0 * 1,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en ene, lun, en mar',
    expression: '0 0 * 1,3 1',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'en ene y mar, lun y mar',
    expression: '0 0 * 1,3 1,2',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: '15th mar and apr',
    expression: '0 0 15 3,4 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: '6th mar and apr',
    expression: '0 0 6 3,4 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: '1st mar and apr',
    expression: '0 0 1 3,4 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: '1st mar, apr',
    expression: '0 0 1 3,4 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: '15th mar to may',
    expression: '0 0 15 3-5 *',
    assumptions: [`${K}.assumption.midnight`],
  },
  {
    phrase: 'primer mar, abr',
    expression: '0 0 * 4 2#1',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'ultimo mar, abr',
    expression: '0 0 * 4 2L',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardLastWeekday`],
  },
  {
    phrase: 'first mar, apr',
    expression: '0 0 * 4 2#1',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'last mar, apr',
    expression: '0 0 * 4 2L',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardLastWeekday`],
  },
  {
    phrase: 'second mar, apr',
    expression: '0 0 * 4 2#2',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'tercer mar, abr',
    expression: '0 0 * 4 2#3',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'from 0 to 6',
    expression: '0 0-6 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },
  {
    phrase: 'from 1pm to 5',
    expression: '0 13-17 * * *',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'from 2pm to 5',
    expression: '0 14-17 * * *',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'from 12pm to 5',
    expression: '0 12-17 * * *',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'de la una a las 5',
    expression: '0 1-5 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },
  {
    phrase: 'entre las 10 y la una',
    expression: '0 10-13 * * *',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'entre las 9 y la una pm',
    expression: '0 9-13 * * *',
    assumptions: [`${K}.assumption.minuteZero`, `${K}.assumption.hourlyWindow`],
  },
  {
    phrase: 'entre el mediodia y la una',
    expression: '0 12-13 * * *',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'de la una pm a las 5',
    expression: '0 13-17 * * *',
    assumptions: [
      `${K}.assumption.minuteZero`,
      `${K}.assumption.hourlyWindow`,
      `${K}.assumption.pmWindowEnd`,
    ],
  },
  {
    phrase: 'at 9am.',
    expression: '0 9 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'at 9.',
    expression: '0 9 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'every 5 minutes...',
    expression: '*/5 * * * *',
  },
  {
    phrase: 'quarter past 9 pm',
    expression: '15 21 * * *',
    assumptions: [`${K}.assumption.daily`],
  },

  // ---- Spanish time idioms and dot-separated times ---------------------
  {
    phrase: 'a las 8 y media pm',
    expression: '30 20 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'a las 9 y cuarto pm',
    expression: '15 21 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'a las 12 y media am',
    expression: '30 0 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'half past 8 pm',
    expression: '30 20 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'lunes a la una',
    expression: '0 1 * * 1',
  },
  {
    phrase: 'todos los dias a la una pm',
    expression: '0 13 * * *',
  },
  {
    phrase: 'a la una y media pm',
    expression: '30 13 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'a la una y cuarto',
    expression: '15 1 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'a la una am',
    expression: '0 1 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'at 9.10am',
    expression: '10 9 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'at 9.05pm',
    expression: '5 21 * * *',
    assumptions: [`${K}.assumption.daily`],
  },
  {
    phrase: 'at 14.30',
    expression: '30 14 * * *',
    assumptions: [`${K}.assumption.daily`],
  },

  // ---- quarterly/yearly with nth-weekday & wide twice-a-day windows ----
  {
    phrase: 'quarterly on the first monday',
    expression: '0 0 * */3 1#1',
    assumptions: [`${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardNthWeekday`],
  },
  {
    phrase: 'yearly on the last friday',
    expression: '0 0 * 1 5L',
    assumptions: [`${K}.assumption.january`, `${K}.assumption.midnight`],
    caveats: [`${K}.caveat.nonstandardLastWeekday`],
  },
  {
    phrase: 'twice a day between 6am and 10pm',
    expression: '0 6-22/12 * * *',
    assumptions: [`${K}.assumption.minuteZero`],
  },
];

describe('phraseToCron — accepted phrases', () => {
  for (const testCase of OK_CASES) {
    it(`"${testCase.phrase}" → ${testCase.expression}`, () => {
      const result = phraseToCron(testCase.phrase);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(result.expression).toBe(testCase.expression);
      expect(result.assumptions.map(note => note.key)).toEqual(testCase.assumptions ?? []);
      expect(result.caveats.map(note => note.key)).toEqual(testCase.caveats ?? []);
    });
  }

  it('round-trips every accepted expression through the real parser', async () => {
    for (const testCase of OK_CASES) {
      const result = phraseToCron(testCase.phrase);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      const parsed = await parseCronExpression(result.expression, {
        locale: 'en',
        nextCount: 3,
        now: new Date('2026-08-10T12:00:00Z'),
        tz: 'UTC',
      });
      expect(parsed.ok, `${testCase.phrase} → ${result.expression}`).toBe(true);
    }
  });
});

describe('phraseToCron — honest failures', () => {
  it('rejects the empty phrase', () => {
    expect(phraseToCron('   ')).toEqual({ ok: false, reason: 'empty' });
  });

  it('fails a phrase with tokens it cannot consume instead of guessing', () => {
    const result = phraseToCron('deploy the flux capacitor at 8am');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unrecognized');
    expect(result.leftover).toEqual(['deploy', 'flux', 'capacitor']);
  });

  it('fails when nothing schedulable was found', () => {
    const result = phraseToCron('cron job please');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unrecognized');
    expect(result.leftover).toEqual([]);
  });

  it('refuses a continuous every-2-weeks instead of approximating it', () => {
    const result = phraseToCron('cada 2 semanas a las 8');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unsupported');
    expect(result.detail?.key).toBe(`${K}.unsupported.multiWeek`);
  });

  it('refuses mixed-minute times a single expression cannot express', () => {
    // 8:15 and 20:30 as one expression would be minute 15,30 × hour 8,20 —
    // firing at 8:30 and 20:15 too. The engine says so instead of shipping it.
    const result = phraseToCron('a las 8:15 y a las 20:30');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unsupported');
    expect(result.detail?.key).toBe(`${K}.unsupported.mixedTimes`);
  });

  it('rejects meridiem-qualified clocks outside 1-12 instead of reading them as 24h', () => {
    expect(phraseToCron('at 13pm').ok).toBe(false);
    expect(phraseToCron('at 0am').ok).toBe(false);
  });

  it('refuses a window whose inferred-pm end would leave the day', () => {
    // 12 + 12 = 24 fits no cron hour field; the range is rejected rather
    // than emitted as 23-24 for the downstream parser to choke on.
    expect(phraseToCron('every 15 minutes between 23 and 12').ok).toBe(false);
  });

  it('refuses steps that do not fit their cron field, naming the maximum', () => {
    for (const [phrase, max] of [
      ['every 60 minutes', 59],
      ['every 24 hours', 23],
      ['every 32 days', 31],
      ['every 13 months', 12],
    ] as const) {
      const result = phraseToCron(phrase);
      expect(result.ok, phrase).toBe(false);
      if (result.ok) continue;
      expect(result.reason).toBe('unsupported');
      expect(result.detail?.key).toBe(`${K}.unsupported.stepOutOfRange`);
      expect(result.detail?.values).toMatchObject({ max });
    }
  });

  it('refuses competing intervals instead of silently keeping one', () => {
    const result = phraseToCron('every 2 hours every 3 days');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unsupported');
    expect(result.detail?.key).toBe(`${K}.unsupported.conflictingIntervals`);
  });

  it('rejects out-of-range clock values rather than clamping them', () => {
    const result = phraseToCron('at 25:00');
    expect(result.ok).toBe(false);
  });

  it('refuses incompatible schedule combinations instead of silently dropping constraints', () => {
    const conflictingSchedulePhrases = [
      // Hourly interval + explicit clock time
      'cada 2 horas a las 8',
      'every 2 hours at 8am',
      'cada hora a las 8:30',
      'every hour at 8am',
      // Overnight windows (standalone and combined)
      'de 10pm a 6am',
      'lunes a viernes de 10pm a 6am',
      'cada 15 minutos de 10pm a 6am',
      // Multiple or mixed nth-weekday constraints
      'first monday and last friday of the month',
      'first monday of the month and fridays at 9am',
      // Minute interval + non-zero minute
      'every 5 minutes at 8:15',
      // Explicit clock time + hour window
      'at 8am between 9 and 5',
      'at 8:30 between 9 and 5',
      'every 5 minutes at 8am between 9 and 5',
      'every day at 8am between 9 and 5',
      // Day step > 1 + explicit dates or last day
      'every 3 days on the 15th at 8am',
      'every 3 days last day of the month',
      // Month step > 1 + explicit months
      'every 3 months in january',
      'quarterly in january',
      // Inverted / 24h overnight / zero-end / non-whole-hour windows
      'from 9 to 0',
      'between 8 and 0',
      'de 1 a 0',
      'de 17 a 9',
      'from 17 to 6',
      'from 22 to 11',
      'de 9:30 a 17:30',
      'from 9:30 to 17:30',
      'de 17:00 a 9:00',
      'from 17:00 to 9:00',
      'de 10:00pm a 6:00am',
      'from 8am to midnight',
      'from 6pm to 5',
      'from 5pm to 5',
      // Impossible calendar dates
      '30th of February',
      '31st of April',
      '31st of April and June',
      'el dia 30 del mes en febrero',
      '30th and 31st of April',
      // Out-of-range and malformed nth-weekday ordinals
      '6th monday',
      '7th friday',
      '0th monday',
      '01st monday',
      '2th monday',
      '4st monday',
      '6to lunes',
      'sexto lunes',
      'sexto mar, abr',
      'sixth mar, apr',
      '6to mar, abr',
      '2th mar and apr',
      '0th mar and apr',
      // Monthly / yearly / quarterly cadences with plain weekdays
      'quarterly on weekdays',
      'monthly on Mondays',
      'yearly on Fridays',
      // Hour step / frequency wider than window (single or per-window)
      'twice a day between 9 and 5',
      '2 veces al dia de 9 a 17',
      'every 12 hours from 9 to 17',
      'every 12 hours from 9 to 10 and from 14 to 15',
      'every 2 hours from 8 to 9 and from 10 to 12',
      'twice a day from 9 to 10 and from 11 to 12',
      'twice a day from 6am to 10pm and from 7am to 9pm',
    ];

    for (const phrase of conflictingSchedulePhrases) {
      const result = phraseToCron(phrase);
      expect(result.ok, phrase).toBe(false);
      if (result.ok) continue;
      expect(result.reason, phrase).toBe('unsupported');
      expect(result.detail?.key, phrase).toBe(`${K}.unsupported.conflictingSchedule`);
    }
  });

  it('rejects invalid 12h half/quarter times and malformed decimal tokens', () => {
    for (const phrase of [
      'a las 13 y media am',
      'a las 0 y media am',
      'half past 13 am',
      'at 9.5am',
      'at 9.65am',
      'at 9..10am',
      'at 1.2.3am',
      'from 9 to 5..6',
      'every 1..5 hours',
      'every 1.5 hours',
      'del 1 al 15 de cada mes',
    ]) {
      const result = phraseToCron(phrase);
      expect(result.ok, phrase).toBe(false);
      if (result.ok) continue;
      expect(result.reason, phrase).toBe('unrecognized');
    }
  });

  it('handles long repeated inputs in linear time without dropping leftover tokens', () => {
    const repeated = Array.from({ length: 400 }, () => 'weekdays').join(' ');
    const result = phraseToCron(`${repeated} mysterytoken at 9am`);
    expect(result).toEqual({
      ok: false,
      reason: 'unrecognized',
      leftover: ['mysterytoken'],
    });
  });

  it('refuses competing cadences across explicit once-a-day, every-other, and single-word forms', () => {
    const conflictingIntervalPhrases = [
      'once a day every 2 hours',
      'una vez al dia cada 2 horas',
      'every other hour every other day',
      'cada 3 dias todos los dias',
      'daily weekly',
      'weekly monthly',
    ];

    for (const phrase of conflictingIntervalPhrases) {
      const result = phraseToCron(phrase);
      expect(result.ok, phrase).toBe(false);
      if (result.ok) continue;
      expect(result.reason, phrase).toBe('unsupported');
      expect(result.detail?.key, phrase).toBe(`${K}.unsupported.conflictingIntervals`);
    }
  });
});

interface AtomicClause {
  readonly text: string;
  readonly minute?: readonly number[];
  readonly hour?: readonly number[];
  readonly hourRange?: readonly [number, number];
  readonly minuteStep?: number;
  readonly hourStep?: number;
  readonly dom?: readonly number[];
  readonly domStep?: number;
  readonly domLast?: boolean;
  readonly month?: readonly number[];
  readonly dow?: readonly number[];
  readonly dowLiteral?: string;
}

function expandFieldForCheck(field: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const [base, stepText] = part.split('/');
    const step = stepText ? Number(stepText) : 1;
    if (!base || !Number.isInteger(step) || step < 1) return null;
    let start: number;
    let end: number;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const [a, b] = base.split('-').map(Number);
      if (a === undefined || b === undefined || Number.isNaN(a) || Number.isNaN(b)) return null;
      start = a;
      end = b;
    } else {
      const n = Number(base);
      if (Number.isNaN(n)) return null;
      start = n;
      end = n;
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  return values;
}

function expectedNumericSet(
  clauses: readonly AtomicClause[],
  field: 'minute' | 'hour' | 'dom' | 'month' | 'dow'
): Set<number> | null {
  const minMax: Record<'minute' | 'hour' | 'dom' | 'month' | 'dow', readonly [number, number]> = {
    minute: [0, 59],
    hour: [0, 23],
    dom: [1, 31],
    month: [1, 12],
    dow: [0, 6],
  };
  const [min, max] = minMax[field];

  if (field === 'minute') {
    const stepClause = clauses.find((c) => c.minuteStep !== undefined);
    if (stepClause) {
      const s = new Set<number>();
      for (let v = min; v <= max; v += stepClause.minuteStep!) s.add(v);
      return s;
    }
    const mins = clauses.flatMap((c) => c.minute ?? []);
    if (mins.length > 0) return new Set(mins);
    return new Set([0]); // default minute zero or midnight
  }

  if (field === 'hour') {
    const hourStep = clauses.find((c) => c.hourStep !== undefined)?.hourStep;
    const ranges = clauses.flatMap((c) => (c.hourRange ? [c.hourRange] : []));
    const hours = clauses.flatMap((c) => c.hour ?? []);
    if (ranges.length > 0) {
      const s = new Set<number>();
      const step = hourStep ?? 1;
      for (const [start, end] of ranges) {
        for (let h = start; h <= end; h += step) s.add(h);
      }
      return s;
    }
    if (hourStep !== undefined) {
      const s = new Set<number>();
      for (let h = min; h <= max; h += hourStep) s.add(h);
      return s;
    }
    if (hours.length > 0) return new Set(hours);
    const hasMinuteStep = clauses.some((c) => c.minuteStep !== undefined);
    if (hasMinuteStep) {
      const s = new Set<number>();
      for (let h = min; h <= max; h += 1) s.add(h);
      return s;
    }
    return new Set([0]); // default midnight
  }

  if (field === 'dom') {
    const domStep = clauses.find((c) => c.domStep !== undefined)?.domStep;
    if (domStep !== undefined) {
      const s = new Set<number>();
      for (let d = min; d <= max; d += domStep) s.add(d);
      return s;
    }
    const days = clauses.flatMap((c) => c.dom ?? []);
    if (days.length > 0) return new Set(days);
    const s = new Set<number>();
    for (let d = min; d <= max; d += 1) s.add(d);
    return s;
  }

  if (field === 'month') {
    const months = clauses.flatMap((c) => c.month ?? []);
    if (months.length > 0) return new Set(months);
    const s = new Set<number>();
    for (let m = min; m <= max; m += 1) s.add(m);
    return s;
  }

  const dows = clauses.flatMap((c) => c.dow ?? []);
  if (dows.length > 0) return new Set(dows);
  const s = new Set<number>();
  for (let d = min; d <= max; d += 1) s.add(d);
  return s;
}

describe('phraseToCron — bilingual faithfulness property checks', () => {
  const EN_CLAUSES: readonly AtomicClause[] = [
    { text: 'at 9am', minute: [0], hour: [9] },
    { text: 'at 2:30pm', minute: [30], hour: [14] },
    { text: 'from 8 to 12', hourRange: [8, 12] },
    { text: 'from 14 to 18', hourRange: [14, 18] },
    { text: 'every 15 minutes', minuteStep: 15 },
    { text: 'every 2 hours', hourStep: 2 },
    { text: 'every 3 days', domStep: 3 },
    { text: 'weekdays', dow: [1, 2, 3, 4, 5] },
    { text: 'saturdays', dow: [6] },
    { text: 'first monday of the month', dowLiteral: '1#1' },
    { text: 'on the 15th', dom: [15] },
    { text: 'last day of the month', domLast: true },
    { text: 'from january to march', month: [1, 2, 3] },
    { text: 'in june', month: [6] },
  ];

  const ES_CLAUSES: readonly AtomicClause[] = [
    { text: 'a las 9am', minute: [0], hour: [9] },
    { text: 'a las 14:30', minute: [30], hour: [14] },
    { text: 'de 8 a 12', hourRange: [8, 12] },
    { text: 'de 14 a 18', hourRange: [14, 18] },
    { text: 'cada 15 minutos', minuteStep: 15 },
    { text: 'cada 2 horas', hourStep: 2 },
    { text: 'cada 3 dias', domStep: 3 },
    { text: 'lun a vie', dow: [1, 2, 3, 4, 5] },
    { text: 'los sabados', dow: [6] },
    { text: 'primer lunes del mes', dowLiteral: '1#1' },
    { text: 'el 15 de cada mes', dom: [15] },
    { text: 'ultimo dia del mes', domLast: true },
    { text: 'de ene a mar', month: [1, 2, 3] },
    { text: 'en junio', month: [6] },
  ];

  const MUST_ACCEPT_EN = [
    'weekdays and saturdays at 9am',
    'every 15 minutes from 8 to 12 and from 14 to 18',
    'every 2 hours from 8 to 12 and from 14 to 18',
    'from january to march and in june on the 15th at 9am',
    'first monday of the month at 9am in june',
    'on the 15th and last day of the month at 2:30pm',
  ];

  const MUST_ACCEPT_ES = [
    'lun a vie y los sabados a las 9am',
    'cada 15 minutos de 8 a 12 y de 14 a 18',
    'cada 2 horas de 8 a 12 y de 14 a 18',
    'de ene a mar y en junio el 15 de cada mes a las 9am',
    'primer lunes del mes a las 9am en junio',
    'el 15 de cada mes y ultimo dia del mes a las 14:30',
  ];

  it.each([
    ['en', EN_CLAUSES, ' and ', MUST_ACCEPT_EN],
    ['es', ES_CLAUSES, ' y ', MUST_ACCEPT_ES],
  ] as const)(
    'never drops any clause across 2- and 3-clause %s combinations',
    async (_locale, clauses, joiner, mustAccept) => {
      for (const phrase of mustAccept) {
        expect(phraseToCron(phrase).ok, phrase).toBe(true);
      }

      const subsets: AtomicClause[][] = [];
      for (let i = 0; i < clauses.length; i += 1) {
        for (let j = i + 1; j < clauses.length; j += 1) {
          subsets.push([clauses[i]!, clauses[j]!]);
          for (let k = j + 1; k < clauses.length; k += 1) {
            subsets.push([clauses[i]!, clauses[j]!, clauses[k]!]);
          }
        }
      }

      let acceptedCount = 0;
      for (const subset of subsets) {
        const phrase = subset.map((c) => c.text).join(joiner);
        const result = phraseToCron(phrase);
        if (!result.ok) continue;
        acceptedCount += 1;

        const parsed = await parseCronExpression(result.expression, {
          locale: 'en',
          nextCount: 1,
          now: new Date('2026-08-10T12:00:00Z'),
          tz: 'UTC',
        });
        expect(parsed.ok, `${phrase} → ${result.expression}`).toBe(true);

        const [minuteField, hourField, domField, monthField, dowField] =
          result.expression.split(' ');
        expect(expandFieldForCheck(minuteField!, 0, 59), `${phrase} minute`).toEqual(
          expectedNumericSet(subset, 'minute')
        );
        expect(expandFieldForCheck(hourField!, 0, 23), `${phrase} hour`).toEqual(
          expectedNumericSet(subset, 'hour')
        );

        const hasDomLast = subset.some((c) => c.domLast);
        const domTokens = domField!.split(',');
        expect(domTokens.includes('L'), `${phrase} dom L`).toBe(hasDomLast);
        const numericDomTokens = domTokens.filter((t) => t !== 'L');
        if (hasDomLast && subset.every((c) => c.dom === undefined && c.domStep === undefined)) {
          expect(numericDomTokens, `${phrase} dom only L`).toEqual([]);
        } else {
          expect(expandFieldForCheck(numericDomTokens.join(','), 1, 31), `${phrase} dom`).toEqual(
            expectedNumericSet(subset, 'dom')
          );
        }

        expect(expandFieldForCheck(monthField!, 1, 12), `${phrase} month`).toEqual(
          expectedNumericSet(subset, 'month')
        );

        const literalDow = subset.find((c) => c.dowLiteral !== undefined)?.dowLiteral;
        if (literalDow) {
          expect(dowField, `${phrase} dow literal`).toBe(literalDow);
        } else {
          expect(expandFieldForCheck(dowField!, 0, 6), `${phrase} dow`).toEqual(
            expectedNumericSet(subset, 'dow')
          );
        }

        // Removing any single clause must fail or produce a strictly different expression.
        for (let dropIdx = 0; dropIdx < subset.length; dropIdx += 1) {
          const reduced = subset.filter((_, idx) => idx !== dropIdx);
          const reducedResult = phraseToCron(reduced.map((c) => c.text).join(joiner));
          if (reducedResult.ok) {
            expect(
              reducedResult.expression,
              `dropping "${subset[dropIdx]!.text}" from "${phrase}" did not change ${result.expression}`
            ).not.toBe(result.expression);
          }
        }
      }

      expect(acceptedCount).toBeGreaterThan(100);
    }
  );
});

describe('allExtractedReflected — defense-in-depth composition guard', () => {
  const emptyState = () => ({
    times: [] as Array<{ readonly hour: number; readonly minute: number }>,
    hourRanges: [] as Array<{
      readonly start: number;
      readonly end: number;
      readonly pmAssumed: boolean;
    }>,
    interval: null as {
      readonly unit: 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';
      readonly step: number;
      readonly cadenceFrame?: boolean;
    } | null,
    weekdays: new Set<number>(),
    weekdayRanges: [] as Array<{ readonly from: number; readonly to: number }>,
    nthWeekdays: [] as Array<{ readonly day: number; readonly nth: number | 'last' }>,
    monthDays: [] as number[],
    lastDayOfMonth: false,
    months: new Set<number>(),
    monthRanges: [] as Array<{ readonly from: number; readonly to: number }>,
  });

  const wildcardFields = { minute: '*', hour: '*', dom: '*', month: '*', dow: '*' };

  it('returns false when an extracted time is missing from hour or minute', () => {
    const state = { ...emptyState(), times: [{ hour: 8, minute: 30 }] };
    expect(allExtractedReflected(state, { ...wildcardFields, minute: '30', hour: '*' })).toBe(
      false
    );
    expect(allExtractedReflected(state, { ...wildcardFields, minute: '0', hour: '8' })).toBe(false);
    expect(allExtractedReflected(state, { ...wildcardFields, minute: '30', hour: '8' })).toBe(true);
  });

  it('returns false when an extracted hour range is missing, overwritten, or has duplicate values', () => {
    const state = {
      ...emptyState(),
      hourRanges: [
        { start: 8, end: 12, pmAssumed: false },
        { start: 14, end: 18, pmAssumed: false },
      ],
    };
    expect(allExtractedReflected(state, { ...wildcardFields, minute: '0', hour: '14-18' })).toBe(
      false
    );
    expect(
      allExtractedReflected(state, { ...wildcardFields, minute: '0', hour: '8-12,14-18' })
    ).toBe(true);

    const steppedState = {
      ...emptyState(),
      interval: { unit: 'hour' as const, step: 2 },
      hourRanges: [
        { start: 8, end: 12, pmAssumed: false },
        { start: 10, end: 14, pmAssumed: false },
      ],
    };
    expect(
      allExtractedReflected(steppedState, {
        ...wildcardFields,
        minute: '0',
        hour: '8-12/2,10-14/2',
      })
    ).toBe(false);
    expect(
      allExtractedReflected(steppedState, { ...wildcardFields, minute: '0', hour: '8-14/2' })
    ).toBe(true);
  });

  it('returns false when weekdays or weekday ranges are dropped', () => {
    const state = {
      ...emptyState(),
      weekdayRanges: [{ from: 1, to: 5 }],
      weekdays: new Set([6]),
    };
    expect(allExtractedReflected(state, { ...wildcardFields, dow: '1-5' })).toBe(false);
    expect(allExtractedReflected(state, { ...wildcardFields, dow: '1-5,6' })).toBe(true);
  });

  it('returns false when nth-weekday is dropped or mixed', () => {
    const state = {
      ...emptyState(),
      nthWeekdays: [{ day: 1, nth: 1 as const }],
    };
    expect(allExtractedReflected(state, { ...wildcardFields, dow: '*' })).toBe(false);
    expect(allExtractedReflected(state, { ...wildcardFields, dow: '1#1' })).toBe(true);
  });

  it('returns false when month days or lastDayOfMonth are dropped', () => {
    const state = { ...emptyState(), monthDays: [15], lastDayOfMonth: true };
    expect(allExtractedReflected(state, { ...wildcardFields, dom: '15' })).toBe(false);
    expect(allExtractedReflected(state, { ...wildcardFields, dom: 'L' })).toBe(false);
    expect(allExtractedReflected(state, { ...wildcardFields, dom: '15,L' })).toBe(true);
  });

  it('returns false when months or month ranges are dropped', () => {
    const state = { ...emptyState(), monthRanges: [{ from: 1, to: 3 }], months: new Set([6]) };
    expect(allExtractedReflected(state, { ...wildcardFields, month: '1,3' })).toBe(false);
    expect(allExtractedReflected(state, { ...wildcardFields, month: '1-3,6' })).toBe(true);
  });

  it('returns false when step intervals are not reflected in their target field', () => {
    expect(
      allExtractedReflected(
        { ...emptyState(), interval: { unit: 'minute', step: 15 } },
        { ...wildcardFields, minute: '0' }
      )
    ).toBe(false);
    expect(
      allExtractedReflected(
        { ...emptyState(), interval: { unit: 'hour', step: 2 } },
        { ...wildcardFields, minute: '0', hour: '8' }
      )
    ).toBe(false);
    expect(
      allExtractedReflected(
        { ...emptyState(), interval: { unit: 'day', step: 3 } },
        { ...wildcardFields, dom: '15' }
      )
    ).toBe(false);
    expect(
      allExtractedReflected(
        { ...emptyState(), interval: { unit: 'month', step: 3 } },
        { ...wildcardFields, month: '1' }
      )
    ).toBe(false);
  });
});
