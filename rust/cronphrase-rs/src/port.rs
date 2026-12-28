//! The Rust port of `src/shared/utilities/cronPhrase.ts`.

#![forbid(unsafe_code)]

use std::collections::{BTreeSet, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Debug)]
struct TimeOfDay {
    hour: u32,
    minute: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IntervalUnit {
    Minute,
    Hour,
    Day,
    Week,
    Month,
    Year,
}

#[derive(Clone, Copy, Debug)]
struct Interval {
    unit: IntervalUnit,
    step: u32,
}

#[derive(Clone, Copy, Debug)]
enum Nth {
    Num(u32),
    Last,
}

#[derive(Default)]
struct Extraction {
    spans: Vec<(usize, usize)>,
    times: Vec<TimeOfDay>,
    hour_range: Option<(u32, u32, bool)>,
    interval: Option<Interval>,
    interval_conflict: bool,
    step_out_of_range: Option<(u32, u32)>,
    weekdays: BTreeSet<u32>,
    weekday_range: Option<(u32, u32)>,
    nth_weekday: Option<(u32, Nth)>,
    semi_monthly: bool,
    month_days: Vec<u32>,
    last_day_of_month: bool,
    months: Vec<u32>,
}

fn re(pat: &str) -> Regex {
    // JS regexes without `/u` use ASCII-only `\b`, `\w`, `\d`, `\s`.
    Regex::new(&format!("(?-u){pat}")).expect("static regex must compile")
}

static RE_A_LAS_ONCE: LazyLock<Regex> = LazyLock::new(|| re(r"\ba las? once\b"));

static NUMBER_WORDS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"\buno\b", "1"),
        (r"\bdos\b", "2"),
        (r"\btres\b", "3"),
        (r"\bcuatro\b", "4"),
        (r"\bcinco\b", "5"),
        (r"\bseis\b", "6"),
        (r"\bsiete\b", "7"),
        (r"\bocho\b", "8"),
        (r"\bnueve\b", "9"),
        (r"\bdiez\b", "10"),
        (r"\bdoce\b", "12"),
        (r"\bone\b", "1"),
        (r"\btwo\b", "2"),
        (r"\bthree\b", "3"),
        (r"\bfour\b", "4"),
        (r"\bfive\b", "5"),
        (r"\bsix\b", "6"),
        (r"\bseven\b", "7"),
        (r"\beight\b", "8"),
        (r"\bnine\b", "9"),
        (r"\bten\b", "10"),
        (r"\beleven\b", "11"),
        (r"\btwelve\b", "12"),
    ]
    .into_iter()
    .map(|(p, d)| (re(p), d))
    .collect()
});

static WEEKDAYS: LazyLock<Vec<(Regex, u32)>> = LazyLock::new(|| {
    [
        (r"\b(?:sundays?|domingos?|dom|sun)\b", 0),
        (r"\b(?:mondays?|lunes|mon|lun)\b", 1),
        (r"\b(?:tuesdays?|martes|tue|tues|mar)\b", 2),
        (r"\b(?:wednesdays?|miercoles|wed|mie)\b", 3),
        (r"\b(?:thursdays?|jueves|thu|thur|thurs|jue)\b", 4),
        (r"\b(?:fridays?|viernes|fri|vie)\b", 5),
        (r"\b(?:saturdays?|sabados?|sat|sab)\b", 6),
    ]
    .into_iter()
    .map(|(p, v)| (re(p), v))
    .collect()
});

static MONTHS: LazyLock<Vec<(Regex, u32)>> = LazyLock::new(|| {
    [
        (r"\b(?:january|enero|jan|ene)\b", 1),
        (r"\b(?:february|febrero|feb)\b", 2),
        (r"\b(?:march|marzo)\b", 3),
        (r"\b(?:april|abril|apr|abr)\b", 4),
        (r"\b(?:may|mayo)\b", 5),
        (r"\b(?:june|junio|jun)\b", 6),
        (r"\b(?:july|julio|jul)\b", 7),
        (r"\b(?:august|agosto|aug|ago)\b", 8),
        (r"\b(?:september|septiembre|setiembre|sep|sept)\b", 9),
        (r"\b(?:october|octubre|oct)\b", 10),
        (r"\b(?:november|noviembre|nov)\b", 11),
        (r"\b(?:december|diciembre|dec|dic)\b", 12),
    ]
    .into_iter()
    .map(|(p, v)| (re(p), v))
    .collect()
});

static FILLER: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "cron",
        "fire",
        "job",
        "task",
        "tarea",
        "schedule",
        "horario",
        "expresion",
        "expression",
        "run",
        "runs",
        "running",
        "ejecuta",
        "ejecutar",
        "ejecutame",
        "corre",
        "correr",
        "lanza",
        "lanzar",
        "programa",
        "programar",
        "a",
        "al",
        "las",
        "la",
        "el",
        "los",
        "lo",
        "de",
        "del",
        "en",
        "y",
        "e",
        "o",
        "u",
        "un",
        "una",
        "que",
        "por",
        "para",
        "punto",
        "horas",
        "hora",
        "hrs",
        "hs",
        "at",
        "of",
        "on",
        "in",
        "the",
        "and",
        "or",
        "a.m",
        "p.m",
        "am",
        "pm",
        "oclock",
        "every",
        "cada",
        "todos",
        "todas",
        "dias",
        "dia",
        "me",
        "mi",
        "my",
        "please",
    ]
    .into_iter()
    .collect()
});

static RE_HOUR_RANGE: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(?:between|entre|de|desde|from)\s+(?:las?\s+)?(\d{1,2})\s*(am|pm)?\s+(?:and|y|a|hasta|to)\s+(?:las?\s+)?(\d{1,2})\s*(am|pm)?\b",
    )
});
static RE_NOON: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:noon|mediodia)\b"));
static RE_MIDNIGHT: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:midnight|medianoche)\b"));
static RE_CLOCK_HM: LazyLock<Regex> = LazyLock::new(|| re(r"\b(\d{1,2}):(\d{2})\s*(am|pm)?\b"));
static RE_CLOCK_MERIDIEM: LazyLock<Regex> = LazyLock::new(|| re(r"\b(\d{1,2})\s*(am|pm)\b"));
static RE_HALF_QUARTER: LazyLock<Vec<(Regex, u32)>> = LazyLock::new(|| {
    [
        (r"\b(?:at\s+|a las?\s+)?(\d{1,2})\s+y\s+media\b", 30),
        (r"\b(?:at\s+|a las?\s+)?(\d{1,2})\s+y\s+cuarto\b", 15),
        (r"\bhalf past\s+(\d{1,2})\b", 30),
        (r"\bquarter past\s+(\d{1,2})\b", 15),
    ]
    .into_iter()
    .map(|(p, m)| (re(p), m))
    .collect()
});
static RE_AT_HOUR: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:at|a las?)\s+(\d{1,2})\b"));
static RE_AT_TAIL: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(?::|am|pm)"));

static RE_EVERY_OTHER: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(?:every other|each other|cada dos)\s+([a-z]+)\b"));
static RE_EVERY_N: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(?:every|each|cada)\s+(?:(\d+)\s+)?([a-z]+)\b"));
static RE_UNIT_MIN: LazyLock<Regex> = LazyLock::new(|| re(r"^min(?:s|uto?s?|utes?)?$"));
static RE_UNIT_HOUR: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:hours?|horas?|hrs?|hs)$"));
static RE_UNIT_DAY: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:days?|dias?)$"));
static RE_UNIT_WEEK: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:weeks?|semanas?)$"));
static RE_UNIT_MONTH: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:months?|mes(?:es)?)$"));
static RE_UNIT_YEAR: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:years?|anos?|anios?)$"));

static SINGLE_INTERVALS: LazyLock<Vec<(Regex, Interval)>> = LazyLock::new(|| {
    [
        (
            r"\b(?:every half hour|cada media hora)\b",
            Interval {
                unit: IntervalUnit::Minute,
                step: 30,
            },
        ),
        (
            r"\b(?:once (?:a|per) (?:day|dia)|once daily)\b",
            Interval {
                unit: IntervalUnit::Day,
                step: 1,
            },
        ),
        (
            r"\b(?:once (?:a|per) week)\b",
            Interval {
                unit: IntervalUnit::Week,
                step: 1,
            },
        ),
        (
            r"\b(?:once (?:a|per) month)\b",
            Interval {
                unit: IntervalUnit::Month,
                step: 1,
            },
        ),
        (
            r"\b(?:twice (?:a|per) (?:day|dia)|twice daily|2 veces al dia)\b",
            Interval {
                unit: IntervalUnit::Hour,
                step: 12,
            },
        ),
        (
            r"\b(?:una|1) vez al dia\b",
            Interval {
                unit: IntervalUnit::Day,
                step: 1,
            },
        ),
        (
            r"\b(?:hourly)\b",
            Interval {
                unit: IntervalUnit::Hour,
                step: 1,
            },
        ),
        (
            r"\b(?:daily|diario|diaria|diariamente|todos los dias)\b",
            Interval {
                unit: IntervalUnit::Day,
                step: 1,
            },
        ),
        (
            r"\b(?:weekly|semanal|semanalmente)\b",
            Interval {
                unit: IntervalUnit::Week,
                step: 1,
            },
        ),
        (
            r"\b(?:monthly|mensual|mensualmente)\b",
            Interval {
                unit: IntervalUnit::Month,
                step: 1,
            },
        ),
        (
            r"\b(?:quarterly|trimestral|trimestralmente|every quarter|cada trimestre)\b",
            Interval {
                unit: IntervalUnit::Month,
                step: 3,
            },
        ),
        (
            r"\b(?:yearly|annually|anual|anualmente)\b",
            Interval {
                unit: IntervalUnit::Year,
                step: 1,
            },
        ),
    ]
    .into_iter()
    .map(|(p, iv)| (re(p), iv))
    .collect()
});

static RE_WEEKDAYS_GROUP: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\b(?:weekdays?|entre semana|dias? (?:habiles|laborables)|business days)\b")
});
static RE_WEEKENDS_GROUP: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(?:weekends?|fines? de semana)\b"));

const ORDINAL_WORD: &str = r"(?:first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|last|primer[oa]?|segund[oa]|tercer[oa]?|cuart[oa]|quint[oa]|ultim[oa])";
const DAY_WORD: &str = r"(?:sundays?|domingos?|mondays?|lunes|tuesdays?|martes|wednesdays?|miercoles|thursdays?|jueves|fridays?|viernes|saturdays?|sabados?)";

static RE_NTH_WEEKDAY: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r"\b({ORDINAL_WORD})\s+({DAY_WORD})(\s+(?:of (?:the |every |each )?month|de cada mes|del mes))?\b"
    ))
});
static RE_WEEKDAY_RANGE: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r"\b({DAY_WORD})\s+(?:to|a|hasta|-)\s+({DAY_WORD})\b"
    ))
});
static RE_SEMI_MONTHLY: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(?:quincenal(?:mente)?|quincena|semi[-\s]?monthly|twice (?:a|per) month|2 veces al mes)\b",
    )
});
static RE_FIRST_DAY: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(?:first day(?: of (?:the )?month)?|primer dia(?: del? mes)?)\b"));
static RE_LAST_DAY: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(?:last day(?: of (?:the )?month)?|ultimo dia(?: del? mes)?)\b"));
static RE_BARE_ORDINAL_DAY: LazyLock<Regex> =
    LazyLock::new(|| re(r"\b(\d{1,2})(?:st|nd|rd|th)(\s+of (?:the |every |each )?month)?\b"));
static RE_LEAD_MONTH_DAY: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(?:on the|el dia|los dias|el|dia)\s+(\d{1,2})(?:st|nd|rd|th)?(\s+(?:de cada mes|del mes|of (?:the |every )?month))?\b",
    )
});
static RE_ORDINAL_SUFFIX: LazyLock<Regex> = LazyLock::new(|| re(r"(?:st|nd|rd|th)"));

fn is_js_ws(ch: char) -> bool {
    matches!(
        ch as u32,
        0x0009..=0x000D
            | 0x0020
            | 0x00A0
            | 0x1680
            | 0x2000..=0x200A
            | 0x2028
            | 0x2029
            | 0x202F
            | 0x205F
            | 0x3000
            | 0xFEFF
    )
}

fn normalize(phrase: &str) -> String {
    // 1. toLowerCase -> NFD -> strip U+0300..U+036F
    let lowered = phrase.to_lowercase();
    let mut cleaned = String::with_capacity(lowered.len());
    let mut in_ws = true;
    for ch in lowered.nfd() {
        if ('\u{0300}'..='\u{036F}').contains(&ch) {
            continue;
        }
        if matches!(ch, '.' | ',' | ';' | '!' | '?') || is_js_ws(ch) {
            if !in_ws {
                cleaned.push(' ');
                in_ws = true;
            }
        } else {
            cleaned.push(ch);
            in_ws = false;
        }
    }
    if cleaned.ends_with(' ') {
        cleaned.pop();
    }
    let mut text = RE_A_LAS_ONCE.replace_all(&cleaned, "a las 11").into_owned();
    for (regex, digit) in NUMBER_WORDS.iter() {
        text = regex.replace_all(&text, *digit).into_owned();
    }
    text
}

fn is_consumed(state: &Extraction, start: usize) -> bool {
    state.spans.iter().any(|&(s, e)| start >= s && start < e)
}

fn to_hour(raw: &str, meridiem: Option<&str>) -> Option<u32> {
    let mut hour: u32 = raw.parse().ok()?;
    if let Some(m) = meridiem {
        if !(1..=12).contains(&hour) {
            return None;
        }
        if m == "pm" && hour < 12 {
            hour += 12;
        }
        if m == "am" && hour == 12 {
            hour = 0;
        }
        return Some(hour);
    }
    if hour <= 23 { Some(hour) } else { None }
}

fn extract_hour_range(text: &str, state: &mut Extraction) {
    for caps in RE_HOUR_RANGE.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        let Some(start) = to_hour(
            caps.get(1).map_or("", |m| m.as_str()),
            caps.get(2).map(|m| m.as_str()),
        ) else {
            continue;
        };
        let end_mer = caps.get(4).map(|m| m.as_str());
        let Some(mut end) = to_hour(caps.get(3).map_or("", |m| m.as_str()), end_mer) else {
            continue;
        };
        let mut pm_assumed = false;
        if end < start && end_mer.is_none() && end <= 12 && end + 12 <= 23 {
            end += 12;
            pm_assumed = true;
        }
        if end <= start {
            continue;
        }
        state.hour_range = Some((start, end, pm_assumed));
        state.spans.push((full.start(), full.end()));
    }
}

fn extract_times(text: &str, state: &mut Extraction) {
    for m in RE_NOON.find_iter(text) {
        state.times.push(TimeOfDay {
            hour: 12,
            minute: 0,
        });
        state.spans.push((m.start(), m.end()));
    }
    for m in RE_MIDNIGHT.find_iter(text) {
        state.times.push(TimeOfDay { hour: 0, minute: 0 });
        state.spans.push((m.start(), m.end()));
    }
    for caps in RE_CLOCK_HM.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        let Some(hour) = to_hour(
            caps.get(1).map_or("", |m| m.as_str()),
            caps.get(3).map(|m| m.as_str()),
        ) else {
            continue;
        };
        let Ok(minute) = caps.get(2).map_or("", |m| m.as_str()).parse::<u32>() else {
            continue;
        };
        if minute > 59 {
            continue;
        }
        state.times.push(TimeOfDay { hour, minute });
        state.spans.push((full.start(), full.end()));
    }
    for caps in RE_CLOCK_MERIDIEM.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        if is_consumed(state, full.start()) {
            continue;
        }
        let Some(hour) = to_hour(
            caps.get(1).map_or("", |m| m.as_str()),
            caps.get(2).map(|m| m.as_str()),
        ) else {
            continue;
        };
        state.times.push(TimeOfDay { hour, minute: 0 });
        state.spans.push((full.start(), full.end()));
    }
    for (regex, minute) in RE_HALF_QUARTER.iter() {
        for caps in regex.captures_iter(text) {
            let Some(full) = caps.get(0) else { continue };
            if is_consumed(state, full.start()) {
                continue;
            }
            let Some(hour) = to_hour(caps.get(1).map_or("", |m| m.as_str()), None) else {
                continue;
            };
            state.times.push(TimeOfDay {
                hour,
                minute: *minute,
            });
            state.spans.push((full.start(), full.end()));
        }
    }
    for caps in RE_AT_HOUR.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        if is_consumed(state, full.start()) {
            continue;
        }
        let tail = &text[full.end()..];
        if RE_AT_TAIL.is_match(tail) {
            continue;
        }
        let Some(hour) = to_hour(caps.get(1).map_or("", |m| m.as_str()), None) else {
            continue;
        };
        state.times.push(TimeOfDay { hour, minute: 0 });
        state.spans.push((full.start(), full.end()));
    }
}

fn unit_of(word: &str) -> Option<IntervalUnit> {
    if RE_UNIT_MIN.is_match(word) {
        Some(IntervalUnit::Minute)
    } else if RE_UNIT_HOUR.is_match(word) {
        Some(IntervalUnit::Hour)
    } else if RE_UNIT_DAY.is_match(word) {
        Some(IntervalUnit::Day)
    } else if RE_UNIT_WEEK.is_match(word) {
        Some(IntervalUnit::Week)
    } else if RE_UNIT_MONTH.is_match(word) {
        Some(IntervalUnit::Month)
    } else if RE_UNIT_YEAR.is_match(word) {
        Some(IntervalUnit::Year)
    } else {
        None
    }
}

fn extract_interval(text: &str, state: &mut Extraction) {
    for caps in RE_EVERY_OTHER.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        let Some(unit) = unit_of(caps.get(1).map_or("", |m| m.as_str())) else {
            continue;
        };
        state.interval = Some(Interval { unit, step: 2 });
        state.spans.push((full.start(), full.end()));
    }
    for caps in RE_EVERY_N.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        if is_consumed(state, full.start()) {
            continue;
        }
        let Some(unit) = unit_of(caps.get(2).map_or("", |m| m.as_str())) else {
            continue;
        };
        let step: u32 = match caps.get(1) {
            Some(m) => match m.as_str().parse::<u32>() {
                Ok(n) => n,
                Err(_) => continue,
            },
            None => 1,
        };
        if !(1..=999).contains(&step) {
            continue;
        }
        let field_max = match unit {
            IntervalUnit::Minute => Some(59),
            IntervalUnit::Hour => Some(23),
            IntervalUnit::Day => Some(31),
            IntervalUnit::Month => Some(12),
            IntervalUnit::Week | IntervalUnit::Year => None,
        };
        if let Some(max) = field_max
            && step > max
        {
            state.step_out_of_range = Some((step, max));
            state.spans.push((full.start(), full.end()));
            continue;
        }
        if let Some(prev) = state.interval
            && (prev.unit != unit || prev.step != step)
        {
            state.interval_conflict = true;
            state.spans.push((full.start(), full.end()));
            continue;
        }
        state.interval = Some(Interval { unit, step });
        state.spans.push((full.start(), full.end()));
    }
    if state.interval.is_none() {
        for (regex, iv) in SINGLE_INTERVALS.iter() {
            for m in regex.find_iter(text) {
                state.interval = Some(*iv);
                state.spans.push((m.start(), m.end()));
            }
        }
    }
}

fn day_number(word: &str) -> Option<u32> {
    for (regex, value) in WEEKDAYS.iter() {
        if regex.is_match(word) {
            return Some(*value);
        }
    }
    None
}

fn parse_ordinal(word: &str) -> Option<Nth> {
    match word {
        "first" | "1st" | "primer" | "primero" | "primera" => Some(Nth::Num(1)),
        "second" | "2nd" | "segundo" | "segunda" => Some(Nth::Num(2)),
        "third" | "3rd" | "tercer" | "tercero" | "tercera" => Some(Nth::Num(3)),
        "fourth" | "4th" | "cuarto" | "cuarta" => Some(Nth::Num(4)),
        "fifth" | "5th" | "quinto" | "quinta" => Some(Nth::Num(5)),
        "last" | "ultimo" | "ultima" => Some(Nth::Last),
        _ => None,
    }
}

fn extract_weekdays(text: &str, state: &mut Extraction) {
    for m in RE_WEEKDAYS_GROUP.find_iter(text) {
        state.weekday_range = Some((1, 5));
        state.spans.push((m.start(), m.end()));
    }
    for m in RE_WEEKENDS_GROUP.find_iter(text) {
        state.weekdays.insert(6);
        state.weekdays.insert(0);
        state.spans.push((m.start(), m.end()));
    }
    for caps in RE_NTH_WEEKDAY.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        let Some(day) = day_number(caps.get(2).map_or("", |m| m.as_str())) else {
            continue;
        };
        let Some(nth) = parse_ordinal(caps.get(1).map_or("", |m| m.as_str())) else {
            continue;
        };
        state.nth_weekday = Some((day, nth));
        state.spans.push((full.start(), full.end()));
    }
    for caps in RE_WEEKDAY_RANGE.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        let Some(from) = day_number(caps.get(1).map_or("", |m| m.as_str())) else {
            continue;
        };
        let Some(to) = day_number(caps.get(2).map_or("", |m| m.as_str())) else {
            continue;
        };
        if from == to {
            continue;
        }
        state.weekday_range = Some((from, to));
        state.spans.push((full.start(), full.end()));
    }
    for (regex, value) in WEEKDAYS.iter() {
        for m in regex.find_iter(text) {
            if is_consumed(state, m.start()) {
                continue;
            }
            state.weekdays.insert(*value);
            state.spans.push((m.start(), m.end()));
        }
    }
}

fn extract_semi_monthly(text: &str, state: &mut Extraction) {
    for m in RE_SEMI_MONTHLY.find_iter(text) {
        if is_consumed(state, m.start()) {
            continue;
        }
        state.semi_monthly = true;
        state.month_days.push(1);
        state.month_days.push(15);
        state.spans.push((m.start(), m.end()));
    }
}

fn extract_month_days(text: &str, state: &mut Extraction) {
    for m in RE_FIRST_DAY.find_iter(text) {
        state.month_days.push(1);
        state.spans.push((m.start(), m.end()));
    }
    for m in RE_LAST_DAY.find_iter(text) {
        state.last_day_of_month = true;
        state.spans.push((m.start(), m.end()));
    }
    for caps in RE_BARE_ORDINAL_DAY.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        if is_consumed(state, full.start()) {
            continue;
        }
        let Ok(day) = caps.get(1).map_or("", |m| m.as_str()).parse::<u32>() else {
            continue;
        };
        if !(1..=31).contains(&day) {
            continue;
        }
        state.month_days.push(day);
        state.spans.push((full.start(), full.end()));
    }
    for caps in RE_LEAD_MONTH_DAY.captures_iter(text) {
        let Some(full) = caps.get(0) else { continue };
        if is_consumed(state, full.start()) {
            continue;
        }
        if caps.get(2).is_none() && !RE_ORDINAL_SUFFIX.is_match(full.as_str()) {
            continue;
        }
        let Ok(day) = caps.get(1).map_or("", |m| m.as_str()).parse::<u32>() else {
            continue;
        };
        if !(1..=31).contains(&day) {
            continue;
        }
        state.month_days.push(day);
        state.spans.push((full.start(), full.end()));
    }
}

fn extract_months(text: &str, state: &mut Extraction) {
    for (regex, value) in MONTHS.iter() {
        for m in regex.find_iter(text) {
            if is_consumed(state, m.start()) {
                continue;
            }
            if !state.months.contains(value) {
                state.months.push(*value);
            }
            state.spans.push((m.start(), m.end()));
        }
    }
}

fn leftover_tokens(text: &str, spans: &[(usize, usize)]) -> Vec<String> {
    let mut masked = String::with_capacity(text.len());
    for (byte_idx, ch) in text.char_indices() {
        if spans.iter().any(|&(s, e)| byte_idx >= s && byte_idx < e) {
            masked.push(' ');
        } else {
            masked.push(ch);
        }
    }
    masked
        .split(' ')
        .map(str::trim)
        .filter(|t| !t.is_empty() && !FILLER.contains(*t))
        .map(str::to_string)
        .collect()
}

fn format_dow(state: &Extraction) -> Option<String> {
    if let Some((day, nth)) = state.nth_weekday {
        return Some(match nth {
            Nth::Last => format!("{day}L"),
            Nth::Num(n) => format!("{day}#{n}"),
        });
    }
    if let Some((from, to)) = state.weekday_range {
        return Some(if from < to {
            format!("{from}-{to}")
        } else {
            format!("{from}-6,0-{to}")
        });
    }
    if !state.weekdays.is_empty() {
        return Some(
            state
                .weekdays
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(","),
        );
    }
    None
}

fn note(key: &str) -> Value {
    json!({ "key": key })
}

fn note_with_values(key: &str, pairs: &[(&str, u32)]) -> Value {
    let mut vals = Map::new();
    for &(k, v) in pairs {
        vals.insert(k.to_string(), Value::from(v));
    }
    let mut obj = Map::new();
    obj.insert("key".to_string(), Value::from(key));
    obj.insert("values".to_string(), Value::Object(vals));
    Value::Object(obj)
}

/// Port of `phraseToCron` (`src/shared/utilities/cronPhrase.ts:593`).
pub fn phrase_to_cron(phrase: String) -> Result<Value, String> {
    let text = normalize(&phrase);
    if text.is_empty() {
        return Ok(json!({ "ok": false, "reason": "empty" }));
    }

    let mut state = Extraction::default();
    extract_hour_range(&text, &mut state);
    extract_interval(&text, &mut state);
    extract_weekdays(&text, &mut state);
    extract_semi_monthly(&text, &mut state);
    extract_month_days(&text, &mut state);
    extract_months(&text, &mut state);
    extract_times(&text, &mut state);

    let leftover = leftover_tokens(&text, &state.spans);
    if !leftover.is_empty() {
        return Ok(json!({
            "ok": false,
            "reason": "unrecognized",
            "leftover": leftover,
        }));
    }

    if let Some((step, max)) = state.step_out_of_range {
        return Ok(json!({
            "ok": false,
            "reason": "unsupported",
            "detail": note_with_values(
                "utilities.tool.cron.phrase.unsupported.stepOutOfRange",
                &[("step", step), ("max", max)],
            ),
        }));
    }
    if state.interval_conflict {
        return Ok(json!({
            "ok": false,
            "reason": "unsupported",
            "detail": note("utilities.tool.cron.phrase.unsupported.conflictingIntervals"),
        }));
    }

    let anything_extracted = !state.times.is_empty()
        || state.hour_range.is_some()
        || state.interval.is_some()
        || !state.weekdays.is_empty()
        || state.weekday_range.is_some()
        || state.nth_weekday.is_some()
        || !state.month_days.is_empty()
        || state.last_day_of_month
        || !state.months.is_empty();
    if !anything_extracted {
        return Ok(json!({
            "ok": false,
            "reason": "unrecognized",
            "leftover": [],
        }));
    }

    let mut assumptions: Vec<Value> = Vec::new();
    let mut caveats: Vec<Value> = Vec::new();

    if let Some(iv) = state.interval
        && iv.unit == IntervalUnit::Week
        && iv.step > 1
    {
        return Ok(json!({
            "ok": false,
            "reason": "unsupported",
            "detail": note_with_values(
                "utilities.tool.cron.phrase.unsupported.multiWeek",
                &[("step", iv.step)],
            ),
        }));
    }
    let unique_minutes: HashSet<u32> = state.times.iter().map(|t| t.minute).collect();
    if state.times.len() > 1 && unique_minutes.len() > 1 {
        return Ok(json!({
            "ok": false,
            "reason": "unsupported",
            "detail": note("utilities.tool.cron.phrase.unsupported.mixedTimes"),
        }));
    }

    let mut minute = String::from("*");
    let mut hour = String::from("*");
    let mut dom = String::from("*");
    let mut month = String::from("*");
    let mut dow = String::from("*");

    if let Some(dow_value) = format_dow(&state) {
        dow = dow_value;
    }
    if let Some((_, nth)) = state.nth_weekday {
        caveats.push(note(match nth {
            Nth::Last => "utilities.tool.cron.phrase.caveat.nonstandardLastWeekday",
            Nth::Num(_) => "utilities.tool.cron.phrase.caveat.nonstandardNthWeekday",
        }));
    }

    if !state.month_days.is_empty() {
        let unique_days: BTreeSet<u32> = state.month_days.iter().copied().collect();
        dom = unique_days
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
    }
    if state.semi_monthly {
        assumptions.push(note("utilities.tool.cron.phrase.assumption.semiMonthly"));
        caveats.push(note("utilities.tool.cron.phrase.caveat.semiMonthlyGap"));
    }
    if state.last_day_of_month {
        dom = if dom == "*" {
            String::from("L")
        } else {
            format!("{dom},L")
        };
        caveats.push(note("utilities.tool.cron.phrase.caveat.nonstandardLast"));
    }
    if !state.months.is_empty() {
        let mut sorted_months = state.months.clone();
        sorted_months.sort_unstable();
        month = sorted_months
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
    }

    let unique_hours = || {
        let hours: BTreeSet<u32> = state.times.iter().map(|t| t.hour).collect();
        hours
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",")
    };

    if !state.times.is_empty() {
        minute = state.times[0].minute.to_string();
        hour = unique_hours();
    }

    if let Some(iv) = state.interval {
        match iv.unit {
            IntervalUnit::Minute => {
                minute = if iv.step == 1 {
                    String::from("*")
                } else {
                    format!("*/{}", iv.step)
                };
                if iv.step > 1 && !60_u32.is_multiple_of(iv.step) {
                    caveats.push(note_with_values(
                        "utilities.tool.cron.phrase.caveat.minuteStepUneven",
                        &[("step", iv.step), ("tail", 60 % iv.step)],
                    ));
                }
                if !state.times.is_empty() {
                    hour = unique_hours();
                }
                if let Some((s, e, _)) = state.hour_range {
                    hour = format!("{s}-{e}");
                }
            }
            IntervalUnit::Hour => {
                hour = if iv.step == 1 {
                    String::from("*")
                } else {
                    format!("*/{}", iv.step)
                };
                if iv.step > 1 && !24_u32.is_multiple_of(iv.step) {
                    caveats.push(note_with_values(
                        "utilities.tool.cron.phrase.caveat.hourStepUneven",
                        &[("step", iv.step), ("tail", 24 % iv.step)],
                    ));
                }
                if state.times.is_empty() {
                    minute = String::from("0");
                    assumptions.push(note("utilities.tool.cron.phrase.assumption.minuteZero"));
                }
                if let Some((s, e, _)) = state.hour_range {
                    hour = if iv.step == 1 {
                        format!("{s}-{e}")
                    } else {
                        format!("{s}-{e}/{}", iv.step)
                    };
                }
            }
            IntervalUnit::Day => {
                if iv.step > 1 {
                    dom = format!("*/{}", iv.step);
                    caveats.push(note_with_values(
                        "utilities.tool.cron.phrase.caveat.domStepReset",
                        &[("step", iv.step)],
                    ));
                }
                if state.times.is_empty() && state.hour_range.is_none() {
                    minute = String::from("0");
                    hour = String::from("0");
                    assumptions.push(note("utilities.tool.cron.phrase.assumption.midnight"));
                }
            }
            IntervalUnit::Week => {
                if dow == "*" {
                    dow = String::from("1");
                    assumptions.push(note("utilities.tool.cron.phrase.assumption.monday"));
                }
                if state.times.is_empty() {
                    minute = String::from("0");
                    hour = String::from("0");
                    assumptions.push(note("utilities.tool.cron.phrase.assumption.midnight"));
                }
            }
            IntervalUnit::Year => {
                if month == "*" {
                    month = String::from("1");
                    assumptions.push(note("utilities.tool.cron.phrase.assumption.january"));
                }
                if dom == "*" {
                    dom = String::from("1");
                    assumptions.push(note("utilities.tool.cron.phrase.assumption.firstOfMonth"));
                }
                if iv.step > 1 {
                    caveats.push(note_with_values(
                        "utilities.tool.cron.phrase.caveat.noYearField",
                        &[("step", iv.step)],
                    ));
                }
                if state.times.is_empty() {
                    minute = String::from("0");
                    hour = String::from("0");
                    assumptions.push(note("utilities.tool.cron.phrase.assumption.midnight"));
                }
            }
            IntervalUnit::Month => {
                if iv.step > 1 {
                    month = format!("*/{}", iv.step);
                    if !12_u32.is_multiple_of(iv.step) {
                        caveats.push(note_with_values(
                            "utilities.tool.cron.phrase.caveat.monthStepUneven",
                            &[("step", iv.step), ("tail", 12 % iv.step)],
                        ));
                    }
                }
                if dom == "*" {
                    dom = String::from("1");
                    assumptions.push(note("utilities.tool.cron.phrase.assumption.firstOfMonth"));
                }
                if state.times.is_empty() {
                    minute = String::from("0");
                    hour = String::from("0");
                    assumptions.push(note("utilities.tool.cron.phrase.assumption.midnight"));
                }
            }
        }
    }

    if state.interval.is_none()
        && let Some((s, e, _)) = state.hour_range
    {
        hour = format!("{s}-{e}");
        if state.times.is_empty() {
            minute = String::from("0");
            assumptions.push(note("utilities.tool.cron.phrase.assumption.minuteZero"));
        }
        assumptions.push(note("utilities.tool.cron.phrase.assumption.hourlyWindow"));
    }

    if let Some((_, e, true)) = state.hour_range {
        assumptions.push(note_with_values(
            "utilities.tool.cron.phrase.assumption.pmWindowEnd",
            &[("end", e - 12), ("shifted", e)],
        ));
    }

    if state.interval.is_none()
        && state.hour_range.is_none()
        && !state.times.is_empty()
        && dom == "*"
        && dow == "*"
        && month == "*"
    {
        assumptions.push(note("utilities.tool.cron.phrase.assumption.daily"));
    }

    if state.interval.is_none() && state.hour_range.is_none() && state.times.is_empty() {
        minute = String::from("0");
        hour = String::from("0");
        assumptions.push(note("utilities.tool.cron.phrase.assumption.midnight"));
    }

    if dom != "*" && dow != "*" {
        caveats.push(note("utilities.tool.cron.phrase.caveat.domDowUnion"));
    }

    Ok(json!({
        "ok": true,
        "expression": format!("{minute} {hour} {dom} {month} {dow}"),
        "assumptions": assumptions,
        "caveats": caveats,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bilingual_and_caveats() {
        let res = phrase_to_cron("cada 3 días a las 8am".to_string()).unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["expression"], "0 8 */3 * *");
        assert_eq!(res["caveats"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn rejects_empty_and_unrecognized() {
        assert_eq!(
            phrase_to_cron("   ".to_string()).unwrap()["reason"],
            "empty"
        );
        let bad = phrase_to_cron("every potato".to_string()).unwrap();
        assert_eq!(bad["reason"], "unrecognized");
        assert_eq!(bad["leftover"], json!(["potato"]));
    }

    #[test]
    fn handles_multi_week_and_mixed_times() {
        let mw = phrase_to_cron("every 2 weeks".to_string()).unwrap();
        assert_eq!(mw["reason"], "unsupported");
        let mt = phrase_to_cron("at 8:15 and 20:30".to_string()).unwrap();
        assert_eq!(mt["reason"], "unsupported");
    }
}
