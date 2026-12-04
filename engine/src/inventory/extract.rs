//! Deterministic date extraction from free text.
//!
//! The extractor recognises ISO dates, Indonesian and English month names,
//! numeric day/month/year forms, day and month ranges, and relative
//! expressions such as `besok lusa`, `3 hari lalu`, `dalam 2 minggu` or
//! `expires in 7 days`. Every date is classified from the clause it appears
//! in. A date with no clear cue stays *unconfirmed* and is never used as an
//! expiry date. Approximate relative units (months, years) are also marked
//! unconfirmed.
//!
//! No part of this module consults a model, the network, or the system locale.

use super::types::{
    AnalyzeTextInput, DateConfidence, DateKind, DatePrecision, DetectedDate, TextAnalysis,
};
use crate::date::{days_from_civil, format_date, parse_date, resolve_today};
use crate::text::{
    clause_bounds, month_number, parse_number, parse_number_words, phrase_positions,
    span_distance, tokenize,
};
use std::collections::BTreeSet;

const EXPIRY_CUES: &[&str] = &[
    "expire", "expires", "expired", "expiry", "expiration", "exp", "exp date", "best before",
    "use by", "consume before", "bb", "kadaluarsa", "kedaluwarsa", "kadaluwarsa", "daluwarsa",
    "basi", "hangus", "layak konsumsi", "batas konsumsi", "batas waktu", "masa berlaku",
    "berlaku sampai", "berlaku hingga", "sebaiknya digunakan", "tanggal kedaluwarsa",
    "tgl kedaluwarsa", "tgl kadaluarsa", "tanggal kadaluarsa",
];
const WARRANTY_CUES: &[&str] = &[
    "warranty", "warranty expires", "garansi", "bergaransi", "masa garansi",
    "klaim garansi", "tanggal garansi", "tgl garansi",
];
const PURCHASE_CUES: &[&str] = &[
    "purchased", "purchase", "bought", "buy date", "dibeli", "membeli", "tanggal beli",
    "pembelian", "tgl beli", "beli", "invoice", "nota pembelian", "faktur", "kwitansi",
];

const DAY_MS: i64 = 86_400;

fn push_warning(warnings: &mut Vec<String>, message: impl Into<String>) {
    let message = message.into();
    if !warnings.iter().any(|existing| existing == &message) {
        warnings.push(message);
    }
}

/// One raw date hit before confidence is derived.
#[derive(Clone, Debug)]
struct Hit {
    date: String,
    kind: DateKind,
    precision: DatePrecision,
    approximate: bool,
    context: String,
    start: usize,
    end: usize,
    note: Option<String>,
}

fn merge_hits(hits: &mut Vec<Hit>, hit: Hit) {
    // The same calendar date can be found twice (for example by the numeric
    // and month-name scanners). Merge only when the meaning is the same, or
    // when an unknown hit can be upgraded to a known kind. The same day can
    // legitimately be both a purchase date and a warranty date.
    if let Some(existing) = hits.iter_mut().find(|other| {
        other.date == hit.date
            && (other.kind == hit.kind
                || other.kind == DateKind::Unknown
                || hit.kind == DateKind::Unknown)
    }) {
        if existing.kind == DateKind::Unknown && hit.kind != DateKind::Unknown {
            existing.kind = hit.kind;
            existing.context = hit.context;
            existing.start = hit.start;
            existing.end = hit.end;
            existing.note = hit.note;
        }
        if existing.precision == DatePrecision::Month && hit.precision == DatePrecision::Day {
            existing.precision = DatePrecision::Day;
        }
        existing.approximate &= hit.approximate;
        return;
    }
    hits.push(hit);
}

fn valid_ymd(year: i64, month: i64, day: i64) -> Option<String> {
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(1900..=2200).contains(&year)
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let (ry, rm, rd) = crate::date::civil_from_days(days);
    if (ry, rm, rd) == (year, month, day) {
        Some(format_date(days))
    } else {
        None
    }
}

fn digits_at(bytes: &[u8], start: usize, max: usize) -> Option<(i64, usize)> {
    let mut value = 0_i64;
    let mut len = 0;
    while len < max && start + len < bytes.len() && bytes[start + len].is_ascii_digit() {
        value = value * 10 + i64::from(bytes[start + len] - b'0');
        len += 1;
    }
    if len == 0 {
        None
    } else {
        Some((value, len))
    }
}

fn context_text(text: &str, start: usize, end: usize) -> String {
    let (left, right) = clause_bounds(text, start, end);
    text.get(left..right)
        .unwrap_or("")
        .trim()
        .chars()
        .take(160)
        .collect()
}

fn best_cue_in(
    text: &str,
    from: usize,
    to: usize,
    local_start: usize,
    local_end: usize,
) -> Option<DateKind> {
    let Some(span) = text.get(from..to) else {
        return None;
    };
    let lower = span.to_lowercase();
    let local_start = local_start.saturating_sub(from);
    let local_end = local_end.saturating_sub(from);
    let mut best: Option<(usize, u8, DateKind)> = None;

    for (kind, cues, priority) in [
        (DateKind::Expiration, EXPIRY_CUES, 0_u8),
        (DateKind::Warranty, WARRANTY_CUES, 1_u8),
        (DateKind::Purchase, PURCHASE_CUES, 2_u8),
    ] {
        for cue in cues {
            for position in phrase_positions(&lower, cue) {
                let distance = span_distance(local_start, local_end, position, position + cue.len());
                let better = match best {
                    None => true,
                    Some((best_distance, best_priority, _)) => {
                        distance < best_distance
                            || (distance == best_distance && priority < best_priority)
                    }
                };
                if better {
                    best = Some((distance, priority, kind));
                }
            }
        }
    }

    best.map(|(_, _, kind)| kind)
}

/// Classifies a date by the nearest cue in its own clause. A cue in another
/// clause never relabels a date: `kedaluwarsa 20 Desember 2026, 10 Desember
/// 2026` leaves the second date unknown on purpose. Unknown is a valid,
/// honest answer and is safer than borrowing a meaning from elsewhere.
fn classify_at(text: &str, start: usize, end: usize) -> DateKind {
    let (clause_left, clause_right) = clause_bounds(text, start, end);
    best_cue_in(text, clause_left, clause_right, start, end).unwrap_or(DateKind::Unknown)
}

fn make_hit(
    text: &str,
    start: usize,
    end: usize,
    date: String,
    precision: DatePrecision,
    approximate: bool,
    note: Option<String>,
) -> Hit {
    Hit {
        kind: classify_at(text, start, end),
        context: context_text(text, start, end),
        date,
        precision,
        approximate,
        start,
        end,
        note,
    }
}

// ---------------------------------------------------------------------------
// Scanners
// ---------------------------------------------------------------------------

fn scan_numeric(text: &str, hits: &mut Vec<Hit>) {
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if !bytes[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        // Never start in the middle of a digit run. Otherwise an impossible
        // `32/12/2026` could be re-read as the valid `2/12/2026`.
        if index > 0 && bytes[index - 1].is_ascii_digit() {
            index += 1;
            continue;
        }

        // ISO-style `2026-12-12`, `2026/12/12`, `2026.12.12`.
        if index + 10 <= bytes.len()
            && matches!(bytes.get(index + 4), Some(b'-') | Some(b'/') | Some(b'.'))
            && bytes.get(index + 7) == bytes.get(index + 4)
        {
            let (year, year_len) = digits_at(bytes, index, 4).unwrap_or((0, 0));
            let (month, month_len) = digits_at(bytes, index + 5, 2).unwrap_or((0, 0));
            let (day, day_len) = digits_at(bytes, index + 8, 2).unwrap_or((0, 0));
            if year_len == 4 && month_len >= 1 && day_len >= 1 {
                if let Some(date) = valid_ymd(year, month, day) {
                    let end = index + 8 + day_len;
                    if bytes.get(end).is_some_and(u8::is_ascii_digit) {
                        index += 1;
                        continue;
                    }
                    merge_hits(
                        hits,
                        make_hit(
                            text,
                            index,
                            end,
                            date,
                            DatePrecision::Day,
                            false,
                            None,
                        ),
                    );
                    index = end;
                    continue;
                }
            }
        }

        // `12/12/2026`, `12-12-2026`, `12.12.2026` with 1-2 digit parts.
        let (day, day_len) = digits_at(bytes, index, 2).unwrap_or((0, 0));
        let mut cursor = index + day_len;
        if day_len >= 1 && cursor < bytes.len() && matches!(bytes[cursor], b'/' | b'-' | b'.')
        {
            let separator = bytes[cursor];
            cursor += 1;
            if let Some((month, month_len)) = digits_at(bytes, cursor, 2) {
                cursor += month_len;
                if bytes.get(cursor) == Some(&separator) {
                    cursor += 1;
                    if let Some((year, year_len)) = digits_at(bytes, cursor, 4) {
                        if year_len == 4 {
                            if let Some(date) = valid_ymd(year, month, day) {
                                let end = cursor + year_len;
                                if bytes.get(end).is_some_and(u8::is_ascii_digit) {
                                    index += 1;
                                    continue;
                                }
                                merge_hits(
                                    hits,
                                    make_hit(
                                        text,
                                        index,
                                        end,
                                        date,
                                        DatePrecision::Day,
                                        false,
                                        None,
                                    ),
                                );
                                index = end;
                                continue;
                            }
                        }
                    }
                }
            }
        }
        index += 1;
    }
}

fn is_range_separator(text: &str, left: usize, right: usize) -> bool {
    let Some(separator) = text.get(left..right) else {
        return false;
    };
    let cleaned: String = separator
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase();
    matches!(
        cleaned.as_str(),
        "-" | "–" | "—" | "s/d" | "s.d." | "sd" | "sampai" | "hingga" | "to"
            | "until" | "through" | "thru"
    )
}

fn day_before_month(tokens: &[crate::text::Token<'_>], month_index: usize) -> Option<(i64, usize)> {
    if month_index == 0 {
        return None;
    }
    for take in (1..=4).rev() {
        if month_index < take {
            continue;
        }
        let slice = &tokens[month_index - take..month_index];
        let words: Vec<&str> = slice.iter().map(|token| token.raw).collect();
        if let Some(value) = parse_number_words(&words) {
            if value.fract() == 0.0 && (1.0..=31.0).contains(&value) {
                return Some((value as i64, month_index - take));
            }
        }
    }
    let previous = &tokens[month_index - 1];
    parse_number(previous.raw).and_then(|value| {
        (value.fract() == 0.0 && (1.0..=31.0).contains(&value))
            .then_some((value as i64, month_index - 1))
    })
}

fn range_start_before(
    text: &str,
    tokens: &[crate::text::Token<'_>],
    day_token_index: usize,
) -> Option<i64> {
    for back in 1..=3 {
        let index = day_token_index.checked_sub(back)?;
        let token = &tokens[index];
        let Some(value) = parse_number(token.raw) else {
            continue;
        };
        if value.fract() != 0.0 || !(1.0..=31.0).contains(&value) {
            continue;
        }
        let gap_from = token.end;
        let gap_to = tokens[day_token_index].start;
        if is_range_separator(text, gap_from, gap_to) {
            return Some(value as i64);
        }
    }
    None
}

fn scan_month_names(text: &str, hits: &mut Vec<Hit>, warnings: &mut Vec<String>) {
    let tokens = tokenize(text);
    for (index, token) in tokens.iter().enumerate() {
        let Some(month) = month_number(token.raw) else {
            continue;
        };

        let before = day_before_month(&tokens, index);
        let mut day = before.map(|(day, _)| day);
        let mut day_token_index = before.map(|(_, index)| index);

        let mut year = None;
        let mut year_end = token.end;
        for look in 1..=2 {
            if let Some(next) = tokens.get(index + look) {
                if let Some(value) = parse_number(next.raw) {
                    if value.fract() == 0.0 && (1900.0..=2200.0).contains(&value) {
                        year = Some(value as i64);
                        year_end = next.end;
                        break;
                    }
                }
            }
        }

        if day.is_none() {
            if let Some(next) = tokens.get(index + 1) {
                if let Some(value) = parse_number(next.raw) {
                    if value.fract() == 0.0 && (1.0..=31.0).contains(&value) {
                        day = Some(value as i64);
                        day_token_index = Some(index + 1);
                    }
                }
            }
        }

        match (day, year) {
            (Some(day), Some(year)) => {
                let Some(date) = valid_ymd(year, month, day) else {
                    push_warning(
                        warnings,
                        "Ada tanggal yang tidak valid; tanggal tersebut diabaikan.",
                    );
                    continue;
                };
                let day_token_index = day_token_index.unwrap_or(index);
                let start = before
                    .map(|(_, index)| tokens[index].start)
                    .unwrap_or_else(|| tokens[day_token_index].start)
                    .min(token.start);
                let end = year_end.max(token.end);

                let mut range_note = None;
                if let Some(previous_day) = range_start_before(text, &tokens, day_token_index) {
                    if let Some(range_start) = valid_ymd(year, month, previous_day) {
                        if range_start != date {
                            range_note = Some(format!(
                                "Rentang {range_start} sampai {date} terdeteksi; tanggal akhir dipakai."
                            ));
                        }
                    }
                }

                merge_hits(
                    hits,
                    make_hit(
                        text,
                        start,
                        end,
                        date,
                        DatePrecision::Day,
                        false,
                        range_note,
                    ),
                );
            }
            (None, Some(year)) => {
                // Month + year only. The day is genuinely unknown, so keep the
                // last day as an approximate value and mark it unconfirmed.
                let days = if month == 12 {
                    days_from_civil(year + 1, 1, 1) - 1
                } else {
                    days_from_civil(year, month + 1, 1) - 1
                };
                let date = format_date(days);
                let note = format!(
                    "Tanggal {date} hanya menyebut bulan dan tahun; tanggal pasti belum diketahui."
                );
                push_warning(warnings, note.clone());
                merge_hits(
                    hits,
                    make_hit(
                        text,
                        token.start,
                        year_end,
                        date,
                        DatePrecision::Month,
                        true,
                        Some(note),
                    ),
                );
            }
            (Some(_), None) => {
                // Day and month without a year. Converting it would require
                // guessing the year, which this engine refuses to do.
                push_warning(
                    warnings,
                    "Ada tanggal tanpa tahun; tanggal tersebut tidak dipakai.",
                );
            }
            (None, None) => {}
        }
    }
}

fn time_unit_days(word: &str) -> Option<(i64, bool)> {
    let word = word
        .trim_matches(|c: char| !c.is_alphabetic())
        .to_lowercase();
    let (days, approximate) = match word.as_str() {
        "hari" | "day" | "days" => (1, false),
        "minggu" | "pekan" | "week" | "weeks" => (7, false),
        "bulan" | "month" | "months" => (30, true),
        "tahun" | "year" | "years" => (365, true),
        _ => return None,
    };
    Some((days, approximate))
}

fn relative_shorthand(word: &str) -> Option<(i64, i64, bool)> {
    let word = word
        .trim_matches(|c: char| !c.is_alphabetic())
        .to_lowercase();
    let (value, days, approximate) = match word.as_str() {
        "sehari" => (1, 1, false),
        "seminggu" => (1, 7, false),
        "sepekan" => (1, 7, false),
        "sebulan" => (1, 30, true),
        "setahun" => (1, 365, true),
        _ => return None,
    };
    Some((value, days, approximate))
}

fn direction_from_words(
    before: Option<&str>,
    after_one: Option<&str>,
    after_two: Option<&str>,
    after_three: Option<&str>,
) -> Option<bool> {
    // true = future, false = past.
    if matches!(before, Some("dalam" | "in" | "within" | "setelah")) {
        return Some(true);
    }
    if matches!(
        after_one,
        Some("lagi" | "left" | "ahead" | "kemudian" | "kedepan" | "depan")
    ) {
        return Some(true);
    }
    if (after_one == Some("ke") && after_two == Some("depan"))
        || (after_one == Some("dari") && after_two == Some("sekarang"))
        || (after_one == Some("from") && matches!(after_two, Some("now" | "today")))
        || (after_one == Some("yang")
            && after_two == Some("akan")
            && after_three == Some("datang"))
    {
        return Some(true);
    }
    if matches!(after_one, Some("lalu" | "ago" | "sebelumnya" | "back" | "kemarin"))
        || (after_one == Some("yang") && after_two == Some("lalu"))
    {
        return Some(false);
    }
    None
}

fn number_like_word(raw: &str) -> bool {
    parse_number(raw).is_some() || parse_number_words(&[raw]).is_some()
}

fn has_number_before(tokens: &[crate::text::Token<'_>], position: usize) -> bool {
    tokens
        .iter()
        .rfind(|token| token.end <= position)
        .is_some_and(|token| number_like_word(token.raw))
}

fn scan_fixed_relative(
    text: &str,
    today: i64,
    hits: &mut Vec<Hit>,
) {
    let lower = text.to_lowercase();
    let tokens = tokenize(text);
    let mut occupied: Vec<(usize, usize)> = Vec::new();

    // Longest phrases first so `besok lusa` never also produces `besok`.
    for (phrases, delta, note) in [
        (&["besok lusa", "the day after tomorrow", "day after tomorrow"][..], 2_i64, None),
        (&["kemarin lusa"][..], -2, None),
        (&["hari ini", "today"][..], 0, None),
        (&["minggu depan", "pekan depan", "next week"][..], 7, None),
        (&["bulan depan", "next month"][..], 30, Some("Bulan dihitung 30 hari.")),
        (&["tahun depan", "next year"][..], 365, Some("Tahun dihitung 365 hari.")),
        (&["minggu lalu", "pekan lalu", "last week"][..], -7, None),
        (&["bulan lalu", "last month"][..], -30, Some("Bulan dihitung 30 hari.")),
        (&["tahun lalu", "last year"][..], -365, Some("Tahun dihitung 365 hari.")),
        (&["minggu kemarin", "pekan kemarin"][..], -7, None),
        (&["bulan kemarin"][..], -30, Some("Bulan dihitung 30 hari.")),
        (&["tahun kemarin"][..], -365, Some("Tahun dihitung 365 hari.")),
        (&["besok", "tomorrow"][..], 1, None),
        (&["lusa"][..], 2, None),
        (&["kemarin", "yesterday"][..], -1, None),
    ] {
        for phrase in phrases {
            let starts_with_unit = matches!(
                phrase.split_whitespace().next(),
                Some("minggu" | "pekan" | "bulan" | "tahun")
            );
            for position in phrase_positions(&lower, phrase) {
                let end = position + phrase.len();
                if occupied
                    .iter()
                    .any(|(from, to)| position < *to && end > *from)
                {
                    continue;
                }
                // `2 minggu lalu` belongs to the duration scanner; emitting a
                // second fixed `-1 week` date would be wrong. Still occupy the
                // whole phrase so a standalone `kemarin` cannot fire inside it.
                if starts_with_unit && has_number_before(&tokens, position) {
                    occupied.push((position, end));
                    continue;
                }
                occupied.push((position, end));
                let approximate = note.is_some();
                merge_hits(
                    hits,
                    make_hit(
                        text,
                        position,
                        end,
                        format_date(today + delta),
                        DatePrecision::Day,
                        approximate,
                        note.map(str::to_string),
                    ),
                );
            }
        }
    }
}

fn number_words_before(
    tokens: &[crate::text::Token<'_>],
    unit_index: usize,
) -> Option<(i64, usize)> {
    for take in (1..=4).rev() {
        if unit_index < take {
            continue;
        }
        let slice = &tokens[unit_index - take..unit_index];
        let words: Vec<&str> = slice.iter().map(|token| token.raw).collect();
        if let Some(value) = parse_number_words(&words) {
            if value.fract() == 0.0 && (0.0..=1_000.0).contains(&value) {
                return Some((value as i64, unit_index - take));
            }
        }
    }
    let previous = &tokens[unit_index - 1];
    parse_number(previous.raw).and_then(|value| {
        (value.fract() == 0.0 && (0.0..=1_000.0).contains(&value))
            .then_some((value as i64, unit_index - 1))
    })
}

fn scan_duration(
    text: &str,
    today: i64,
    hits: &mut Vec<Hit>,
    warnings: &mut Vec<String>,
) {
    let tokens = tokenize(text);

    for (unit_index, token) in tokens.iter().enumerate() {
        let shorthand = relative_shorthand(token.raw);
        let (value, unit_days, approximate, number_start) = if let Some((value, days, approximate)) =
            shorthand
        {
            (value, days, approximate, unit_index)
        } else {
            let Some((days, approximate)) = time_unit_days(token.raw) else {
                continue;
            };
            let Some((value, start)) = number_words_before(&tokens, unit_index) else {
                continue;
            };
            (value, days, approximate, start)
        };

        let before_token = number_start
            .checked_sub(1)
            .and_then(|index| tokens.get(index));
        let after_one_token = tokens.get(unit_index + 1);
        let after_two_token = tokens.get(unit_index + 2);
        let after_three_token = tokens.get(unit_index + 3);

        let Some(forward) = direction_from_words(
            before_token.map(|token| token.lower.as_str()),
            after_one_token.map(|token| token.lower.as_str()),
            after_two_token.map(|token| token.lower.as_str()),
            after_three_token.map(|token| token.lower.as_str()),
        ) else {
            continue;
        };

        let signed_days = if forward {
            value.saturating_mul(unit_days)
        } else {
            -value.saturating_mul(unit_days)
        };
        let date = format_date(today + signed_days);
        let unit_label = token.raw.to_lowercase();
        let note = if approximate {
            Some(format!(
                "Perkiraan memakai {unit_days} hari per {unit_label}."
            ))
        } else {
            None
        };
        if let Some(note) = note.clone() {
            push_warning(warnings, note);
        }

        let start = if matches!(
            before_token.map(|token| token.lower.as_str()),
            Some("dalam" | "in" | "within" | "setelah")
        ) {
            before_token.map(|token| token.start).unwrap_or(token.start)
        } else {
            tokens[number_start].start
        };
        let end = match (
            after_one_token.map(|token| token.lower.as_str()),
            after_two_token.map(|token| token.lower.as_str()),
        ) {
            (Some("ke" | "dari" | "from" | "yang"), Some(_)) => after_two_token
                .map(|token| token.end)
                .unwrap_or(token.end),
            _ => after_one_token.map(|token| token.end).unwrap_or(token.end),
        };

        merge_hits(
            hits,
            make_hit(
                text,
                start,
                end,
                date,
                DatePrecision::Day,
                approximate,
                note,
            ),
        );
    }
}

/// A range like `12 Desember 2026 s/d 15 Januari 2027` produces two date hits.
/// When the gap is a real range separator, keep the later date and explain it.
fn merge_date_ranges(text: &str, hits: &mut Vec<Hit>) {
    hits.sort_by_key(|hit| hit.start);
    let mut index = 0;
    while index + 1 < hits.len() {
        let a = &hits[index];
        let b = &hits[index + 1];
        let gap = text.get(a.end..b.start).unwrap_or("");
        if a.kind != b.kind
            || a.precision != DatePrecision::Day
            || b.precision != DatePrecision::Day
            || !is_range_separator(text, a.end, b.start)
        {
            index += 1;
            continue;
        }

        let (earlier, later) = if a.date <= b.date {
            (a.date.clone(), b.date.clone())
        } else {
            (b.date.clone(), a.date.clone())
        };
        let note = format!(
            "Rentang {earlier} sampai {later} terdeteksi; tanggal akhir dipakai."
        );
        let start = a.start;
        let end = b.end;
        let kind = a.kind;
        let approximate = a.approximate || b.approximate;
        let _ = gap;

        hits.remove(index + 1);
        hits.remove(index);
        hits.insert(
            index,
            make_hit(
                text,
                start,
                end,
                later,
                DatePrecision::Day,
                approximate,
                Some(note),
            ),
        );
        let _ = kind;
    }
}

fn suppress_month_only(hits: &mut Vec<Hit>) {
    let precise_months: BTreeSet<String> = hits
        .iter()
        .filter(|hit| hit.precision == DatePrecision::Day)
        .filter_map(|hit| hit.date.get(..7).map(str::to_string))
        .collect();
    hits.retain(|hit| {
        hit.precision == DatePrecision::Day
            || !precise_months.contains(&hit.date[..7].to_string())
    });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

pub(crate) fn combined_text(name: &str, description: &str) -> String {
    let name = name.trim();
    let description = description.trim();
    if name.is_empty() {
        description.to_string()
    } else if description.is_empty() {
        name.to_string()
    } else {
        // A period keeps the name and description as separate sentences, so a
        // cue in the name cannot silently label a date in the description.
        format!("{name} . {description}")
    }
}

/// Extracts every date the text actually supports, plus warnings for dates
/// whose meaning or precision is unclear.
pub fn analyze_text(input: &AnalyzeTextInput) -> TextAnalysis {
    let (today_label, today_day) = resolve_today(input.today.as_deref());
    let name = input.name.trim();
    let description = input.description.trim();
    let combined = combined_text(name, description);
    let text = combined.as_str();

    let mut hits = Vec::new();
    let mut warnings = Vec::new();

    scan_numeric(text, &mut hits);
    scan_month_names(text, &mut hits, &mut warnings);
    scan_fixed_relative(text, today_day, &mut hits);
    scan_duration(text, today_day, &mut hits, &mut warnings);
    suppress_month_only(&mut hits);
    merge_date_ranges(text, &mut hits);

    // A lone unclassified date may inherit the item name's cue, but only when
    // exactly one date exists. A cue in another clause never relabels a date.
    if hits.len() == 1 && hits[0].kind == DateKind::Unknown {
        let kind = classify_at(text, 0, 0);
        if kind != DateKind::Unknown {
            hits[0].kind = kind;
        }
    }

    let mut dates = Vec::new();
    let mut seen = BTreeSet::new();
    for hit in &hits {
        let confidence = if hit.kind == DateKind::Unknown
            || hit.precision == DatePrecision::Month
            || hit.approximate
        {
            DateConfidence::Unconfirmed
        } else {
            DateConfidence::Confirmed
        };
        let key = (hit.date.clone(), format!("{:?}", hit.kind));
        if !seen.insert(key) {
            continue;
        }
        dates.push(DetectedDate {
            date: hit.date.clone(),
            kind: hit.kind,
            confidence,
            context: hit.context.clone(),
            precision: hit.precision,
        });
        if let Some(note) = &hit.note {
            push_warning(&mut warnings, note.clone());
        }
        if hit.kind == DateKind::Unknown {
            push_warning(
                &mut warnings,
                format!(
                    "Tanggal {} belum jelas apakah kedaluwarsa, garansi, atau pembelian.",
                    hit.date
                ),
            );
        }
    }

    dates.sort_by(|a, b| {
        a.date
            .cmp(&b.date)
            .then_with(|| format!("{:?}", a.kind).cmp(&format!("{:?}", b.kind)))
    });

    if dates
        .iter()
        .filter(|date| date.kind == DateKind::Expiration)
        .count()
        > 1
    {
        push_warning(
            &mut warnings,
            "Ada lebih dari satu tanggal kedaluwarsa; tanggal paling awal dipakai.",
        );
    }
    if dates
        .iter()
        .filter(|date| date.kind == DateKind::Warranty)
        .count()
        > 1
    {
        push_warning(
            &mut warnings,
            "Ada lebih dari satu tanggal garansi; tanggal paling akhir dipakai.",
        );
    }

    TextAnalysis {
        name: name.to_string(),
        description: description.to_string(),
        today: today_label,
        dates,
        warnings,
    }
}

/// Earliest confirmed, day-precision expiry date. Range detection already
/// selected the end date, and multiple explicit expiry dates choose the
/// earliest because that is the safest date on which to act.
pub fn first_expiration(analysis: &TextAnalysis) -> Option<&DetectedDate> {
    analysis
        .dates
        .iter()
        .filter(|date| {
            date.kind == DateKind::Expiration
                && date.confidence == DateConfidence::Confirmed
                && date.precision == DatePrecision::Day
        })
        .min_by(|a, b| a.date.cmp(&b.date))
}

/// Latest warranty date, or `None` when nothing was explicitly labelled.
pub fn latest_warranty(analysis: &TextAnalysis) -> Option<&DetectedDate> {
    analysis
        .dates
        .iter()
        .filter(|date| {
            date.kind == DateKind::Warranty
                && date.confidence == DateConfidence::Confirmed
                && date.precision == DatePrecision::Day
        })
        .max_by(|a, b| a.date.cmp(&b.date))
}

/// Earliest purchase date. Buying the same item twice is unusual; the earliest
/// date is the one that belongs to the current physical item.
pub fn earliest_purchase(analysis: &TextAnalysis) -> Option<&DetectedDate> {
    analysis
        .dates
        .iter()
        .filter(|date| {
            date.kind == DateKind::Purchase
                && date.confidence == DateConfidence::Confirmed
                && date.precision == DatePrecision::Day
        })
        .min_by(|a, b| a.date.cmp(&b.date))
}

/// Dates that exist in the text but cannot be trusted as an expiry date:
/// unknown meaning or month-level precision.
pub fn ambiguous_dates(analysis: &TextAnalysis) -> Vec<String> {
    let mut dates: Vec<String> = analysis
        .dates
        .iter()
        .filter(|date| date.confidence == DateConfidence::Unconfirmed)
        .map(|date| date.date.clone())
        .collect();
    dates.sort();
    dates.dedup();
    dates
}

/// Day count helper used by tests and the health endpoint.
pub fn days_between(from: &str, to: &str) -> Option<i64> {
    Some((parse_date(to)? - parse_date(from)?) / DAY_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(description: &str) -> AnalyzeTextInput {
        AnalyzeTextInput {
            name: "Item".into(),
            description: description.into(),
            today: Some("2026-12-04".into()),
        }
    }

    fn named(name: &str, description: &str) -> AnalyzeTextInput {
        AnalyzeTextInput {
            name: name.into(),
            description: description.into(),
            today: Some("2026-12-04".into()),
        }
    }

    #[test]
    fn detects_iso_expiry() {
        let out = analyze_text(&input("2 liters, expires on 2026-12-12, in the fridge"));
        assert_eq!(out.dates.len(), 1);
        assert_eq!(out.dates[0].date, "2026-12-12");
        assert_eq!(out.dates[0].kind, DateKind::Expiration);
    }

    #[test]
    fn detects_indonesian_month_and_context() {
        let out = analyze_text(&input("Kedaluwarsa 12 Desember 2026, simpan di kulkas"));
        assert_eq!(out.dates[0].date, "2026-12-12");
        assert_eq!(out.dates[0].kind, DateKind::Expiration);
    }

    #[test]
    fn distinguishes_warranty_and_purchase() {
        let out = analyze_text(&input("Dibeli 3 Maret 2025, garansi sampai 3 Maret 2027"));
        assert!(out.dates.iter().any(|d| d.kind == DateKind::Purchase));
        assert!(out.dates.iter().any(|d| d.kind == DateKind::Warranty));
        assert!(first_expiration(&out).is_none());
    }

    #[test]
    fn unknown_date_is_unconfirmed_not_expiry() {
        let out = analyze_text(&input("Samsung Galaxy A55, 12/12/2027"));
        assert!(out.dates.iter().all(|d| d.kind == DateKind::Unknown));
        assert!(first_expiration(&out).is_none());
        assert!(!out.warnings.is_empty());
    }

    #[test]
    fn date_in_a_later_clause_does_not_inherit_an_unrelated_cue() {
        let out = analyze_text(&input("Dibeli 1 Maret 2025. 12 Desember 2027"));
        assert_eq!(out.dates.len(), 2);
        let later = out
            .dates
            .iter()
            .find(|date| date.date == "2027-12-12")
            .unwrap();
        assert_eq!(later.kind, DateKind::Unknown);
    }

    #[test]
    fn relative_date_uses_today() {
        let out = analyze_text(&input("expires in 7 days"));
        assert_eq!(out.dates[0].date, "2026-12-11");
        assert_eq!(out.dates[0].kind, DateKind::Expiration);
    }

    #[test]
    fn never_invents_a_date() {
        let out = analyze_text(&input("Milk in the fridge"));
        assert!(out.dates.is_empty());
    }

    #[test]
    fn parses_slash_date() {
        let out = analyze_text(&input("best before 12/12/2026"));
        assert_eq!(out.dates[0].date, "2026-12-12");
        assert_eq!(out.dates[0].kind, DateKind::Expiration);
    }

    #[test]
    fn parses_english_month_order() {
        let out = analyze_text(&input("Best before December 12, 2026"));
        assert_eq!(out.dates[0].date, "2026-12-12");
        assert_eq!(out.dates[0].kind, DateKind::Expiration);
    }

    #[test]
    fn parses_iso_with_slashes_and_dots() {
        let out = analyze_text(&input("exp 2026/12/12"));
        assert_eq!(out.dates[0].date, "2026-12-12");
        let out = analyze_text(&input("exp 2026.12.12"));
        assert_eq!(out.dates[0].date, "2026-12-12");
    }

    #[test]
    fn abbreviation_does_not_detach_the_cue() {
        let out = analyze_text(&input("exp. 12/12/2026, di kulkas"));
        assert_eq!(out.dates[0].kind, DateKind::Expiration);
    }

    #[test]
    fn month_year_is_approximate_not_confirmed() {
        let out = analyze_text(&input("kedaluwarsa Desember 2026"));
        assert_eq!(out.dates[0].date, "2026-12-31");
        assert_eq!(out.dates[0].confidence, DateConfidence::Unconfirmed);
        assert_eq!(out.dates[0].precision, DatePrecision::Month);
        assert!(first_expiration(&out).is_none());
    }

    #[test]
    fn precise_date_suppresses_a_month_only_guess() {
        let out = analyze_text(&input(
            "kedaluwarsa Desember 2026, kemasan ini 12 Desember 2026",
        ));
        assert_eq!(out.dates.len(), 1);
        assert_eq!(out.dates[0].date, "2026-12-12");
    }

    #[test]
    fn day_without_year_is_not_invented() {
        let out = analyze_text(&input("kedaluwarsa 12 Desember"));
        assert!(out.dates.is_empty());
        assert!(out.warnings.iter().any(|w| w.contains("tanpa tahun")));
    }

    #[test]
    fn detects_day_range_and_uses_end() {
        let out = analyze_text(&input("best before 12-15 Desember 2026"));
        assert_eq!(
            first_expiration(&out).map(|d| d.date.as_str()),
            Some("2026-12-15")
        );
        assert!(out.warnings.iter().any(|w| w.contains("Rentang")));
    }

    #[test]
    fn detects_wordy_day_range() {
        let out = analyze_text(&input("best before 12 s/d 15 Desember 2026"));
        assert_eq!(
            first_expiration(&out).map(|d| d.date.as_str()),
            Some("2026-12-15")
        );
    }

    #[test]
    fn detects_cross_month_range_and_uses_end() {
        let out = analyze_text(&input(
            "kedaluwarsa 12 Desember 2026 s/d 15 Januari 2027",
        ));
        assert_eq!(
            first_expiration(&out).map(|d| d.date.as_str()),
            Some("2027-01-15")
        );
        assert!(out.warnings.iter().any(|w| w.contains("Rentang")));
    }

    #[test]
    fn detects_number_word_days() {
        let out = analyze_text(&input("kedaluwarsa dua belas Desember 2026"));
        assert_eq!(out.dates[0].date, "2026-12-12");
    }

    #[test]
    fn detects_relative_indonesian_forms() {
        let out = analyze_text(&input("kedaluwarsa 3 hari lagi"));
        assert_eq!(out.dates[0].date, "2026-12-07");
        let out = analyze_text(&input("garansi 2 minggu lagi"));
        assert_eq!(out.dates[0].date, "2026-12-18");
        assert_eq!(out.dates[0].kind, DateKind::Warranty);
    }

    #[test]
    fn detects_past_relative_forms() {
        let out = analyze_text(&input("dibeli 3 hari yang lalu"));
        assert_eq!(out.dates[0].date, "2026-12-01");
        assert_eq!(out.dates[0].kind, DateKind::Purchase);
        let out = analyze_text(&input("dibeli 2 minggu lalu"));
        assert_eq!(out.dates[0].date, "2026-11-20");
    }

    #[test]
    fn detects_shorthand_weeks_and_months() {
        let out = analyze_text(&input("kedaluwarsa seminggu lagi"));
        assert_eq!(out.dates[0].date, "2026-12-11");
        let out = analyze_text(&input("kedaluwarsa sebulan lagi"));
        assert_eq!(out.dates[0].date, "2027-01-03");
        assert_eq!(out.dates[0].confidence, DateConfidence::Unconfirmed);
    }

    #[test]
    fn fixed_relative_words() {
        let out = analyze_text(&input("expired besok"));
        assert_eq!(out.dates[0].date, "2026-12-05");
        let out = analyze_text(&input("dibeli kemarin"));
        assert_eq!(out.dates[0].date, "2026-12-03");
        assert_eq!(out.dates[0].kind, DateKind::Purchase);
    }

    #[test]
    fn besok_lusa_is_two_days_not_two_dates() {
        let out = analyze_text(&input("expired besok lusa"));
        assert_eq!(out.dates.len(), 1);
        assert_eq!(out.dates[0].date, "2026-12-06");
    }

    #[test]
    fn kemarin_lusa_is_two_days_ago() {
        let out = analyze_text(&input("dibeli kemarin lusa"));
        assert_eq!(out.dates.len(), 1);
        assert_eq!(out.dates[0].date, "2026-12-02");
    }

    #[test]
    fn multiple_expiry_dates_warn_and_pick_earliest() {
        // Both dates share one clause, so both carry the expiry cue.
        let out = analyze_text(&input(
            "kedaluwarsa 20 Desember 2026 dan kemasan lain 10 Desember 2026",
        ));
        assert_eq!(
            first_expiration(&out).map(|d| d.date.as_str()),
            Some("2026-12-10")
        );
        assert!(out.warnings.iter().any(|w| w.contains("lebih dari satu")));
    }

    #[test]
    fn rejects_impossible_dates() {
        let out = analyze_text(&input("kedaluwarsa 30 Februari 2026"));
        assert!(out.dates.is_empty());
        assert!(out.warnings.iter().any(|w| w.contains("tidak valid")));
    }

    #[test]
    fn context_does_not_leak_across_clauses() {
        let out = analyze_text(&input(
            "Dibeli 1 Maret 2025, garansi 1 Maret 2027. Kedaluwarsa 1 Juni 2026.",
        ));
        let expiry = out
            .dates
            .iter()
            .find(|d| d.kind == DateKind::Expiration)
            .unwrap();
        assert_eq!(expiry.date, "2026-06-01");
        let warranty = out
            .dates
            .iter()
            .find(|d| d.kind == DateKind::Warranty)
            .unwrap();
        assert_eq!(warranty.date, "2027-03-01");
    }

    #[test]
    fn finds_dates_in_the_item_name_too() {
        let out = analyze_text(&named("Susu 12 Desember 2026", "di kulkas"));
        assert_eq!(out.dates[0].date, "2026-12-12");
        assert_eq!(out.dates[0].kind, DateKind::Unknown);
        let out = analyze_text(&named("Susu kedaluwarsa 12 Desember 2026", "di kulkas"));
        assert_eq!(out.dates[0].kind, DateKind::Expiration);
    }

    #[test]
    fn item_name_cue_can_label_a_lone_date_in_description() {
        let out = analyze_text(&named("Susu kedaluwarsa", "12 Desember 2026"));
        assert_eq!(out.dates[0].kind, DateKind::Expiration);
    }

    #[test]
    fn durations_without_direction_are_not_dates() {
        let out = analyze_text(&input("masa simpan 2 hari, garansi 1 tahun"));
        assert!(out.dates.is_empty());
    }

    #[test]
    fn approximate_month_duration_is_unconfirmed() {
        let out = analyze_text(&input("kedaluwarsa 2 bulan lagi"));
        assert_eq!(out.dates[0].date, "2027-02-02");
        assert_eq!(out.dates[0].confidence, DateConfidence::Unconfirmed);
    }
    #[test]
    fn numeric_duration_is_not_also_a_fixed_relative_date() {
        let out = analyze_text(&input("dibeli 2 minggu lalu"));
        assert_eq!(out.dates.len(), 1, "hanya satu tanggal: {:?}", out.dates);
        assert_eq!(out.dates[0].date, "2026-11-20");
        assert_eq!(out.dates[0].kind, DateKind::Purchase);

        let out = analyze_text(&input("kedaluwarsa 2 bulan lalu"));
        assert_eq!(out.dates.len(), 1, "hanya satu tanggal: {:?}", out.dates);
        assert_eq!(out.dates[0].date, "2026-10-05");
        assert_eq!(out.dates[0].confidence, DateConfidence::Unconfirmed);
    }

    #[test]
    fn word_duration_and_kemarin_are_understood() {
        let out = analyze_text(&input("dibeli dua minggu lalu"));
        assert_eq!(out.dates.len(), 1);
        assert_eq!(out.dates[0].date, "2026-11-20");

        let out = analyze_text(&input("dibeli minggu kemarin"));
        assert_eq!(out.dates[0].date, "2026-11-27");

        let out = analyze_text(&input("dibeli 2 minggu kemarin"));
        assert_eq!(out.dates.len(), 1);
        assert_eq!(out.dates[0].date, "2026-11-20");
    }

    #[test]
    fn shorthand_durations_use_today() {
        let out = analyze_text(&input("kedaluwarsa seminggu lagi"));
        assert_eq!(out.dates[0].date, "2026-12-11");
        let out = analyze_text(&input("dibeli seminggu yang lalu"));
        assert_eq!(out.dates[0].date, "2026-11-27");
        assert_eq!(out.dates[0].kind, DateKind::Purchase);
    }

    #[test]
    fn same_day_can_be_purchase_and_warranty() {
        let out = analyze_text(&input(
            "dibeli 12 Desember 2026, garansi 12 Desember 2026",
        ));
        assert_eq!(out.dates.len(), 2, "dua makna berbeda: {:?}", out.dates);
        assert!(out.dates.iter().any(|d| d.kind == DateKind::Purchase));
        assert!(out.dates.iter().any(|d| d.kind == DateKind::Warranty));
        assert_eq!(
            earliest_purchase(&out).map(|d| d.date.as_str()),
            Some("2026-12-12")
        );
        assert_eq!(
            latest_warranty(&out).map(|d| d.date.as_str()),
            Some("2026-12-12")
        );
    }

    #[test]
    fn a_cue_never_crosses_a_comma_into_another_clause() {
        let out = analyze_text(&input(
            "kedaluwarsa 20 Desember 2026, kemasan lain 10 Desember 2026",
        ));
        assert_eq!(
            first_expiration(&out).map(|d| d.date.as_str()),
            Some("2026-12-20")
        );
        let later = out
            .dates
            .iter()
            .find(|date| date.date == "2026-12-10")
            .unwrap();
        assert_eq!(later.kind, DateKind::Unknown);
        assert_eq!(later.confidence, DateConfidence::Unconfirmed);
        assert!(out.warnings.iter().any(|w| w.contains("belum jelas")));
    }

    #[test]
    fn en_dash_day_range_is_supported() {
        let out = analyze_text(&input("best before 12 – 15 Desember 2026"));
        assert_eq!(
            first_expiration(&out).map(|d| d.date.as_str()),
            Some("2026-12-15")
        );
        assert!(out.warnings.iter().any(|w| w.contains("Rentang")));
    }

    #[test]
    fn fractional_durations_are_not_truncated() {
        let out = analyze_text(&input("kedaluwarsa 1,5 hari lagi"));
        assert!(out.dates.is_empty(), "fraksi hari tidak boleh dibulatkan");
    }

    #[test]
    fn impossible_numeric_dates_are_not_partially_reparsed() {
        for text in [
            "kedaluwarsa 32/12/2026",
            "kedaluwarsa 99/12/2026",
            "kedaluwarsa 12/32/2026",
            "kedaluwarsa 12/12/20261",
        ] {
            let out = analyze_text(&input(text));
            assert!(out.dates.is_empty(), "{text} menghasilkan {:?}", out.dates);
        }
    }

}
