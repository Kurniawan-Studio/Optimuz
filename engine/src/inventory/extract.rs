//! Deterministic date extraction from free text.
//!
//! The extractor recognises ISO dates, Indonesian and English month names,
//! numeric day/month/year forms, day ranges, and relative expressions such as
//! `besok`, `3 hari lagi` or `dalam 2 minggu`. Every date is classified from
//! the clause it appears in. A date with no clear cue stays *unconfirmed* and
//! is never used as an expiry date.
//!
//! No part of this module consults a model, the network, or the system locale.

use super::types::{
    AnalyzeTextInput, DateConfidence, DateKind, DatePrecision, DetectedDate, TextAnalysis,
};
use crate::date::{days_from_civil, format_date, parse_date, resolve_today};
use crate::text::{
    clause_bounds, month_number, parse_number, phrase_positions, span_distance, tokenize,
};
use std::collections::BTreeSet;

const EXPIRY_CUES: &[&str] = &[
    "expire", "expires", "expired", "expiry", "expiration", "exp", "best before",
    "use by", "consume before", "kadaluarsa", "kedaluwarsa", "kadaluwarsa", "basi",
    "hangus", "layak konsumsi", "batas konsumsi", "batas waktu", "sebaiknya digunakan",
];
const WARRANTY_CUES: &[&str] = &[
    "warranty", "warranty expires", "garansi", "bergaransi", "masa garansi",
    "klaim garansi",
];
const PURCHASE_CUES: &[&str] = &[
    "purchased", "purchase", "bought", "buy date", "dibeli", "membeli", "tanggal beli",
    "pembelian", "tgl beli", "beli",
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
    context: String,
    start: usize,
    end: usize,
    note: Option<String>,
}

fn merge_hits(hits: &mut Vec<Hit>, hit: Hit) {
    // The same calendar date can be found twice (for example by the numeric
    // and month-name scanners). Prefer a known kind over `Unknown`, and keep
    // the earliest source span for stable context.
    if let Some(existing) = hits.iter_mut().find(|other| other.date == hit.date) {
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
        return;
    }
    hits.push(hit);
}

fn valid_ymd(year: i64, month: i64, day: i64) -> Option<String> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || !(1900..=2200).contains(&year) {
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
    if len == 0 { None } else { Some((value, len)) }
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

/// Classifies a date by the nearest cue in its clause, falling back to the
/// whole text when the clause has no cue. Unknown is a valid, honest answer.
fn classify_at(text: &str, start: usize, end: usize) -> DateKind {
    let (left, right) = clause_bounds(text, start, end);
    let clause = text.get(left..right).unwrap_or("").to_lowercase();
    let local_start = start.saturating_sub(left);
    let local_end = end.saturating_sub(left);
    let mut best: Option<(usize, u8, DateKind)> = None;
    for (kind, cues, priority) in [
        (DateKind::Expiration, EXPIRY_CUES, 0_u8),
        (DateKind::Warranty, WARRANTY_CUES, 1_u8),
        (DateKind::Purchase, PURCHASE_CUES, 2_u8),
    ] {
        for cue in cues {
            for position in phrase_positions(&clause, cue) {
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
    if let Some((_, _, kind)) = best {
        return kind;
    }

    // A single clause may omit the cue while the item name carries it:
    // `Susu kedaluwarsa` + date in the next clause. Only use globally unique
    // cues to avoid relabelling unrelated dates.
    let lower = text.to_lowercase();
    let mut found = BTreeSet::new();
    for (kind, cues) in [
        (DateKind::Expiration, EXPIRY_CUES),
        (DateKind::Warranty, WARRANTY_CUES),
        (DateKind::Purchase, PURCHASE_CUES),
    ] {
        if cues.iter().any(|cue| !phrase_positions(&lower, cue).is_empty()) {
            found.insert(format!("{kind:?}"));
        }
    }
    if found.len() == 1 {
        let key = found.into_iter().next().unwrap_or_default();
        return match key.as_str() {
            "Expiration" => DateKind::Expiration,
            "Warranty" => DateKind::Warranty,
            "Purchase" => DateKind::Purchase,
            _ => DateKind::Unknown,
        };
    }
    DateKind::Unknown
}

fn make_hit(
    text: &str,
    start: usize,
    end: usize,
    date: String,
    precision: DatePrecision,
    note: Option<String>,
) -> Hit {
    Hit {
        kind: classify_at(text, start, end),
        context: context_text(text, start, end),
        date,
        precision,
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

        // ISO `2026-12-12`.
        if index + 10 <= bytes.len()
            && bytes.get(index + 4) == Some(&b'-')
            && bytes.get(index + 7) == Some(&b'-')
        {
            if let Some(slice) = text.get(index..index + 10) {
                if let Some(day) = parse_date(slice) {
                    merge_hits(
                        hits,
                        make_hit(
                            text,
                            index,
                            index + 10,
                            format_date(day),
                            DatePrecision::Day,
                            None,
                        ),
                    );
                    index += 10;
                    continue;
                }
            }
        }

        // `2026/12/12`.
        if index + 10 <= bytes.len()
            && bytes.get(index + 4) == Some(&b'/')
            && bytes.get(index + 7) == Some(&b'/')
        {
            let (y, yl) = digits_at(bytes, index, 4).unwrap_or((0, 0));
            let (m, ml) = digits_at(bytes, index + yl + 1, 2).unwrap_or((0, 0));
            let (d, dl) = digits_at(bytes, index + yl + 1 + ml + 1, 2).unwrap_or((0, 0));
            if yl == 4 && ml >= 1 && dl >= 1 {
                if let Some(date) = valid_ymd(y, m, d) {
                    let end = index + yl + 1 + ml + 1 + dl;
                    merge_hits(
                        hits,
                        make_hit(text, index, end, date, DatePrecision::Day, None),
                    );
                    index = end;
                    continue;
                }
            }
        }

        // `12/12/2026`, `12-12-2026`, `12.12.2026`.
        let (d, dl) = digits_at(bytes, index, 2).unwrap_or((0, 0));
        let mut cursor = index + dl;
        if dl >= 1 && cursor < bytes.len() && matches!(bytes[cursor], b'/' | b'-' | b'.') {
            let separator = bytes[cursor];
            cursor += 1;
            if let Some((m, ml)) = digits_at(bytes, cursor, 2) {
                cursor += ml;
                if bytes.get(cursor) == Some(&separator) {
                    cursor += 1;
                    if let Some((y, yl)) = digits_at(bytes, cursor, 4) {
                        if yl == 4 {
                            if let Some(date) = valid_ymd(y, m, d) {
                                let end = cursor + yl;
                                merge_hits(
                                    hits,
                                    make_hit(text, index, end, date, DatePrecision::Day, None),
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
    let Some(separator) = text.get(left..right) else { return false };
    let cleaned: String = separator
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase();
    matches!(cleaned.as_str(), "-" | "–" | "—" | "s/d" | "s.d." | "sampai" | "hingga" | "to")
}

fn scan_month_names(text: &str, hits: &mut Vec<Hit>, warnings: &mut Vec<String>) {
    let tokens = tokenize(text);
    for (index, token) in tokens.iter().enumerate() {
        let Some(month) = month_number(token.raw) else { continue };

        // Day before the month; two tokens before may start a range.
        let mut day = None;
        let mut day_start = None;
        if index > 0 {
            if let Some(value) = parse_number(tokens[index - 1].raw) {
                let value = value as i64;
                if (1..=31).contains(&value) {
                    day = Some(value);
                    day_start = Some(tokens[index - 1].start);
                }
            }
        }
        // Year after the month (`12 Desember 2026`, `Desember 2026`).
        let mut year = None;
        let mut year_end = token.end;
        for look in 1..=2 {
            if let Some(next) = tokens.get(index + look) {
                if let Some(value) = parse_number(next.raw) {
                    let value = value as i64;
                    if (1900..=2200).contains(&value) {
                        year = Some(value);
                        year_end = next.end;
                        break;
                    }
                }
            }
        }

        // English style `December 12, 2026`: day after the month.
        if day.is_none() {
            if let Some(next) = tokens.get(index + 1) {
                if let Some(value) = parse_number(next.raw) {
                    let value = value as i64;
                    if (1..=31).contains(&value) {
                        day = Some(value);
                        day_start = Some(next.start);
                    }
                }
            }
        }

        match (day, year) {
            (Some(day), Some(year)) => {
                let date = match valid_ymd(year, month, day) {
                    Some(date) => date,
                    None => continue,
                };
                let start = day_start.unwrap_or(token.start).min(token.start);
                let end = year_end.max(token.end);

                // Detect `12-15 Desember 2026` and use the end of the range.
                let mut range_note = None;
                if let Some(day_start) = day_start {
                    if index >= 2 {
                        let previous = &tokens[index - 2];
                        if let Some(previous_day) = parse_number(previous.raw) {
                            let previous_day = previous_day as i64;
                            if (1..=31).contains(&previous_day)
                                && is_range_separator(text, previous.end, day_start)
                            {
                                if let Some(range_start) = valid_ymd(year, month, previous_day) {
                                    if range_start != date {
                                        range_note = Some(format!(
                                            "Rentang {range_start} sampai {date} terdeteksi; tanggal akhir dipakai."
                                        ));
                                    }
                                }
                            }
                        }
                    }
                }

                merge_hits(
                    hits,
                    make_hit(text, start, end, date, DatePrecision::Day, range_note),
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
    let word = word.trim_matches(|c: char| !c.is_alphabetic()).to_lowercase();
    let (days, approximate) = match word.as_str() {
        "hari" | "day" | "days" => (1, false),
        "minggu" | "week" | "weeks" => (7, false),
        "bulan" | "month" | "months" => (30, true),
        "tahun" | "year" | "years" => (365, true),
        _ => return None,
    };
    Some((days, approximate))
}

fn scan_relative(
    text: &str,
    today: i64,
    hits: &mut Vec<Hit>,
    warnings: &mut Vec<String>,
) {
    let tokens = tokenize(text);

    // Fixed expressions. Longest phrases are checked first so `minggu depan`
    // does not also produce a bare `minggu` reading.
    for (phrases, delta, note) in [
        (
            &["hari ini", "today"][..],
            0_i64,
            None::<&str>,
        ),
        (&["besok", "tomorrow"][..], 1, None),
        (&["lusa"][..], 2, None),
        (&["kemarin", "yesterday"][..], -1, None),
        (&["minggu depan", "next week"][..], 7, None),
        (&["bulan depan", "next month"][..], 30, Some("Bulan dihitung 30 hari.")),
        (&["tahun depan", "next year"][..], 365, Some("Tahun dihitung 365 hari.")),
        (&["minggu lalu", "last week"][..], -7, None),
        (&["bulan lalu", "last month"][..], -30, None),
    ] {
        for phrase in phrases {
            for position in phrase_positions(&text.to_lowercase(), phrase) {
                let date = format_date(today + delta);
                merge_hits(
                    hits,
                    make_hit(
                        text,
                        position,
                        position + phrase.len(),
                        date,
                        DatePrecision::Day,
                        note.map(str::to_string),
                    ),
                );
            }
        }
    }

    // Numeric relative expressions: `dalam 7 hari`, `3 minggu lagi`,
    // `expires in 7 days`, `5 days left`.
    for (index, token) in tokens.iter().enumerate() {
        let Some(value) = parse_number(token.raw) else { continue };
        if value > 1000.0 {
            continue;
        }
        let Some(unit_token) = tokens.get(index + 1) else { continue };
        let Some((unit_days, approximate)) = time_unit_days(unit_token.raw) else { continue };

        let before_token = index
            .checked_sub(1)
            .and_then(|previous| tokens.get(previous));
        let before = before_token.map(|token| token.lower.as_str());
        let after_token = tokens.get(index + 2);
        let after_two_token = tokens.get(index + 3);
        let after = after_token.map(|token| token.lower.as_str());
        let after_two = after_two_token.map(|token| token.lower.as_str());

        let forward = matches!(before, Some("dalam" | "in" | "within"))
            || matches!(after, Some("lagi" | "left" | "ahead" | "kedepan" | "kedepannya"))
            || (after == Some("ke") && after_two == Some("depan"))
            || (after == Some("from") && after_two == Some("now"))
            || (after == Some("dari") && after_two == Some("sekarang"));

        if !forward {
            continue;
        }

        let delta = (value as i64).saturating_mul(unit_days);
        let start = if matches!(before, Some("dalam" | "in" | "within")) {
            before_token.map(|token| token.start).unwrap_or(token.start)
        } else {
            token.start
        };
        let end = match (after, after_two) {
            (Some("ke"), Some("depan")) | (Some("from"), Some("now"))
            | (Some("dari"), Some("sekarang")) => {
                after_two_token.map(|token| token.end).unwrap_or(unit_token.end)
            }
            _ => after_token.map(|token| token.end).unwrap_or(unit_token.end),
        };

        let note = if approximate {
            Some(format!(
                "Perkiraan memakai {} hari per {}.",
                unit_days,
                unit_token.raw.to_lowercase()
            ))
        } else {
            None
        };
        if let Some(note) = note.clone() {
            push_warning(warnings, note);
        }

        merge_hits(
            hits,
            make_hit(
                text,
                start.max(0),
                end,
                format_date(today + delta),
                DatePrecision::Day,
                note,
            ),
        );
    }

    // The scan above relies on ASCII digit tokens. Indonesian number words are
    // supported for the common `dua hari lagi` form.
    for (index, token) in tokens.iter().enumerate() {
        let Some(value) = crate::text::parse_number_words(&[token.raw]) else {
            continue;
        };
        if value > 31.0 {
            continue;
        }
        let Some(unit_token) = tokens.get(index + 1) else { continue };
        let Some((unit_days, approximate)) = time_unit_days(unit_token.raw) else { continue };
        let after = tokens.get(index + 2).map(|token| token.lower.as_str());
        if !matches!(after, Some("lagi" | "left" | "ahead")) {
            continue;
        }
        let note = if approximate {
            Some(format!("Perkiraan memakai {} hari per unit.", unit_days))
        } else {
            None
        };
        if let Some(note) = note.clone() {
            push_warning(warnings, note);
        }
        merge_hits(
            hits,
            make_hit(
                text,
                token.start,
                unit_token.end,
                format_date(today + (value as i64) * unit_days),
                DatePrecision::Day,
                note,
            ),
        );
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Extracts every date the text actually supports, plus warnings for dates
/// whose meaning or precision is unclear.
pub fn analyze_text(input: &AnalyzeTextInput) -> TextAnalysis {
    let (today_label, today_day) = resolve_today(input.today.as_deref());
    let text = input.description.as_str();
    let mut hits = Vec::new();
    let mut warnings = Vec::new();

    scan_numeric(text, &mut hits);
    scan_month_names(text, &mut hits, &mut warnings);
    scan_relative(text, today_day, &mut hits, &mut warnings);

    // A lone unclassified date can inherit the item name's context, but only
    // when no other date competes for that context.
    if hits.len() == 1 && hits[0].kind == DateKind::Unknown {
        let combined = format!("{} {}", input.name, input.description);
        let kind = classify_at(&combined, 0, 0);
        if kind != DateKind::Unknown {
            hits[0].kind = kind;
        }
    }

    let mut dates = Vec::new();
    let mut seen = BTreeSet::new();
    for hit in &hits {
        let confidence = match (hit.kind, hit.precision) {
            (DateKind::Unknown, _) => DateConfidence::Unconfirmed,
            (_, DatePrecision::Month) => DateConfidence::Unconfirmed,
            _ => DateConfidence::Confirmed,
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

    dates.sort_by(|a, b| a.date.cmp(&b.date).then_with(|| format!("{:?}", a.kind).cmp(&format!("{:?}", b.kind))));

    if dates.iter().filter(|date| date.kind == DateKind::Expiration).count() > 1 {
        push_warning(
            &mut warnings,
            "Ada lebih dari satu tanggal kedaluwarsa; tanggal paling awal dipakai.",
        );
    }
    if dates.iter().filter(|date| date.kind == DateKind::Warranty).count() > 1 {
        push_warning(
            &mut warnings,
            "Ada lebih dari satu tanggal garansi; tanggal paling akhir dipakai.",
        );
    }

    TextAnalysis {
        name: input.name.trim().to_string(),
        description: input.description.trim().to_string(),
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
    fn parses_iso_with_slashes() {
        let out = analyze_text(&input("exp 2026/12/12"));
        assert_eq!(out.dates[0].date, "2026-12-12");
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
    fn day_without_year_is_not_invented() {
        let out = analyze_text(&input("kedaluwarsa 12 Desember"));
        assert!(out.dates.is_empty());
        assert!(out.warnings.iter().any(|w| w.contains("tanpa tahun")));
    }

    #[test]
    fn detects_day_range_and_uses_end() {
        let out = analyze_text(&input("best before 12-15 Desember 2026"));
        assert_eq!(first_expiration(&out).map(|d| d.date.as_str()), Some("2026-12-15"));
        assert!(out.warnings.iter().any(|w| w.contains("Rentang")));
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
    fn detects_fixed_relative_words() {
        let out = analyze_text(&input("expired besok"));
        assert_eq!(out.dates[0].date, "2026-12-05");
        let out = analyze_text(&input("dibeli kemarin"));
        assert_eq!(out.dates[0].date, "2026-12-03");
        assert_eq!(out.dates[0].kind, DateKind::Purchase);
    }

    #[test]
    fn multiple_expiry_dates_warn_and_pick_earliest() {
        let out = analyze_text(&input("kedaluwarsa 20 Desember 2026, kemasan lain 10 Desember 2026"));
        assert_eq!(first_expiration(&out).map(|d| d.date.as_str()), Some("2026-12-10"));
        assert!(out.warnings.iter().any(|w| w.contains("lebih dari satu")));
    }

    #[test]
    fn rejects_impossible_dates() {
        let out = analyze_text(&input("kedaluwarsa 30 Februari 2026"));
        assert!(out.dates.is_empty());
    }

    #[test]
    fn context_does_not_leak_across_clauses() {
        let out = analyze_text(&input(
            "Dibeli 1 Maret 2025, garansi 1 Maret 2027. Kedaluwarsa 1 Juni 2026.",
        ));
        let expiry = out.dates.iter().find(|d| d.kind == DateKind::Expiration).unwrap();
        assert_eq!(expiry.date, "2026-06-01");
        let warranty = out.dates.iter().find(|d| d.kind == DateKind::Warranty).unwrap();
        assert_eq!(warranty.date, "2027-03-01");
    }
}
