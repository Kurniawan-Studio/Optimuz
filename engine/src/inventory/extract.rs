//! Deterministic date extraction from free text.
//!
//! This is deliberately conservative: it only assigns an expiry date when the
//! surrounding words clearly say so. A date with no context is reported as
//! ambiguous instead of being guessed. The same extractor is used as a local
//! fallback provider and to validate dates returned by an AI model.

use super::types::{AnalyzeTextInput, DateConfidence, DateKind, DetectedDate, TextAnalysis};
use crate::date::{days_from_civil, format_date, parse_date, resolve_today};
use std::collections::BTreeSet;

const EXPIRY_WORDS: &[&str] = &[
    "expire", "expires", "expired", "expiry", "expiration", "best before", "use by",
    "consume before", "kadaluarsa", "kedaluwarsa", "kadaluwarsa", "basi", "hangus",
    "layak konsumsi", "batas konsumsi",
];
const WARRANTY_WORDS: &[&str] = &[
    "warranty", "warranty expires", "garansi", "bergaransi", "masa garansi",
];
const PURCHASE_WORDS: &[&str] = &[
    "purchased", "purchase", "bought", "buy date", "dibeli", "membeli", "tanggal beli",
    "pembelian",
];

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| haystack.contains(needle))
}

/// Classifies a date by the words around it. Unknown is a real answer, not a
/// prompt to guess.
pub fn classify_context(context: &str) -> DateKind {
    let lower = context.to_lowercase();
    if contains_any(&lower, WARRANTY_WORDS) {
        DateKind::Warranty
    } else if contains_any(&lower, PURCHASE_WORDS) {
        DateKind::Purchase
    } else if contains_any(&lower, EXPIRY_WORDS) {
        DateKind::Expiration
    } else {
        DateKind::Unknown
    }
}

fn context_around(text: &str, start: usize, end: usize) -> String {
    let bytes = text.as_bytes();
    // Keep the context inside one clause. Without this, a warranty date near
    // the end of a sentence can "poison" the purchase date before it.
    let mut left = 0;
    for i in (0..start.min(bytes.len())).rev() {
        if matches!(bytes[i], b',' | b';' | b'\n') {
            left = i + 1;
            break;
        }
    }
    let mut right = text.len();
    for i in end.min(bytes.len())..bytes.len() {
        if matches!(bytes[i], b',' | b';' | b'\n') {
            right = i;
            break;
        }
    }
    left = left.max(start.saturating_sub(52));
    right = right.min(end + 34);
    text.get(left..right).unwrap_or("").trim().to_string()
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

fn valid_date(y: i64, m: i64, d: i64) -> Option<String> {
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || !(1900..=2200).contains(&y) {
        return None;
    }
    let day = days_from_civil(y, m, d);
    let (ry, rm, rd) = crate::date::civil_from_days(day);
    if (ry, rm, rd) == (y, m, d) {
        Some(format_date(day))
    } else {
        None
    }
}

fn month_number(word: &str) -> Option<i64> {
    let w = word.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase();
    let n = match w.as_str() {
        "januari" | "january" | "jan" => 1,
        "februari" | "february" | "feb" => 2,
        "maret" | "march" | "mar" => 3,
        "april" | "apr" => 4,
        "mei" | "may" => 5,
        "juni" | "june" | "jun" => 6,
        "juli" | "july" | "jul" => 7,
        "agustus" | "august" | "agu" | "aug" => 8,
        "september" | "sep" | "sept" => 9,
        "oktober" | "october" | "okt" | "oct" => 10,
        "november" | "nov" => 11,
        "desember" | "december" | "des" | "dec" => 12,
        _ => return None,
    };
    Some(n)
}

fn push_date(
    out: &mut Vec<DetectedDate>,
    seen: &mut BTreeSet<(String, String)>,
    date: String,
    kind: DateKind,
    context: String,
) {
    let key = (date.clone(), format!("{kind:?}"));
    if !seen.insert(key) {
        return;
    }
    let confidence = if kind == DateKind::Unknown {
        DateConfidence::Unconfirmed
    } else {
        DateConfidence::Confirmed
    };
    out.push(DetectedDate {
        date,
        kind,
        confidence,
        context,
    });
}

fn scan_numeric(text: &str, out: &mut Vec<DetectedDate>, seen: &mut BTreeSet<(String, String)>) {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }

        // ISO `2026-12-12`.
        if i + 10 <= bytes.len() && bytes.get(i + 4) == Some(&b'-') && bytes.get(i + 7) == Some(&b'-') {
            if let Some(slice) = text.get(i..i + 10) {
                if let Some(day) = parse_date(slice) {
                    let context = context_around(text, i, i + 10);
                    let kind = classify_context(&context);
                    push_date(out, seen, format_date(day), kind, context);
                    i += 10;
                    continue;
                }
            }
        }

        // `12/12/2026`, `12-12-2026`, `12.12.2026`.
        let mut cursor = i;
        if let Some((d, dl)) = digits_at(bytes, cursor, 2) {
            cursor += dl;
            if cursor < bytes.len() && matches!(bytes[cursor], b'/' | b'-' | b'.') {
                let sep = bytes[cursor];
                cursor += 1;
                if let Some((m, ml)) = digits_at(bytes, cursor, 2) {
                    cursor += ml;
                    if bytes.get(cursor) == Some(&sep) {
                        cursor += 1;
                        if let Some((y, yl)) = digits_at(bytes, cursor, 4) {
                            if yl == 4 {
                                if let Some(date) = valid_date(y, m, d) {
                                    let end = cursor + yl;
                                    let context = context_around(text, i, end);
                                    let kind = classify_context(&context);
                                    push_date(out, seen, date, kind, context);
                                    i = end;
                                    continue;
                                }
                            }
                        }
                    }
                }
            }
        }
        i += 1;
    }
}

fn scan_month_names(text: &str, out: &mut Vec<DetectedDate>, seen: &mut BTreeSet<(String, String)>) {
    let mut tokens: Vec<(usize, &str)> = Vec::new();
    let mut search_from = 0;
    for token in text.split_whitespace() {
        let Some(rel) = text[search_from..].find(token) else { continue };
        let pos = search_from + rel;
        tokens.push((pos, token));
        search_from = pos + token.len();
    }
    for (idx, (pos, token)) in tokens.iter().enumerate() {
        let Some(month) = month_number(token) else { continue };

        let mut day: Option<i64> = None;
        let mut year: Option<i64> = None;

        // Day immediately before the month, year immediately after.
        if idx > 0 {
            if let Ok(v) = tokens[idx - 1]
                .1
                .trim_matches(|c: char| !c.is_ascii_digit())
                .parse::<i64>()
            {
                if (1..=31).contains(&v) {
                    day = Some(v);
                }
            }
        }
        for look in 1..=2 {
            if let Some(next) = tokens.get(idx + look) {
                if let Ok(v) = next
                    .1
                    .trim_matches(|c: char| !c.is_ascii_digit())
                    .parse::<i64>()
                {
                    if (1900..=2200).contains(&v) && year.is_none() {
                        year = Some(v);
                    }
                }
            }
        }
        // Day immediately after the month when no day came before it.
        if day.is_none() {
            if let Some(next) = tokens.get(idx + 1) {
                if let Ok(v) = next
                    .1
                    .trim_matches(|c: char| !c.is_ascii_digit())
                    .parse::<i64>()
                {
                    if (1..=31).contains(&v) {
                        day = Some(v);
                    }
                }
            }
        }

        let Some(d) = day else { continue };
        let Some(y) = year else { continue };
        let Some(date) = valid_date(y, month, d) else { continue };

        let context = context_around(text, *pos, *pos + token.len());
        let kind = classify_context(&context);
        push_date(out, seen, date, kind, context);
    }
}

fn scan_relative(
    text: &str,
    today: i64,
    out: &mut Vec<DetectedDate>,
    seen: &mut BTreeSet<(String, String)>,
) {
    let lower = text.to_lowercase();
    let triggers = [" in ", "dalam "];
    for trigger in triggers {
        let mut from = 0;
        while let Some(found) = lower[from..].find(trigger) {
            let start = from + found;
            let after = &lower[start + trigger.len()..];
            let mut parts = after.split_whitespace();
            if let (Some(n_raw), Some(unit)) = (parts.next(), parts.next()) {
                if let Ok(n) = n_raw.parse::<i64>() {
                    let unit = unit.trim_matches(|c: char| !c.is_alphabetic());
                    let days = match unit {
                        "day" | "days" | "hari" => Some(n),
                        "week" | "weeks" | "minggu" => Some(n * 7),
                        "month" | "months" | "bulan" => Some(n * 30),
                        _ => None,
                    };
                    if let Some(delta) = days {
                        let date = format_date(today + delta);
                        let context = context_around(text, start, start + trigger.len() + n_raw.len() + unit.len() + 1);
                        let kind = classify_context(&context);
                        push_date(out, seen, date, kind, context);
                    }
                }
            }
            from = start + trigger.len();
            if from >= lower.len() {
                break;
            }
        }
    }
}

/// Extracts every explicit/relative date it can justify, plus warnings for
/// dates whose meaning is unclear.
pub fn analyze_text(input: &AnalyzeTextInput) -> TextAnalysis {
    let (today, today_day) = resolve_today(input.today.as_deref());
    let mut dates = Vec::new();
    let mut seen = BTreeSet::new();

    scan_numeric(&input.description, &mut dates, &mut seen);
    scan_month_names(&input.description, &mut dates, &mut seen);
    scan_relative(&input.description, today_day, &mut dates, &mut seen);

    // A single undated-context date inherits the description's only clear cue.
    if dates.len() == 1 && dates[0].kind == DateKind::Unknown {
        let whole = format!("{} {}", input.name, input.description);
        let kind = classify_context(&whole);
        if kind != DateKind::Unknown {
            dates[0].kind = kind;
            dates[0].confidence = DateConfidence::Confirmed;
        }
    }

    let mut warnings = Vec::new();
    for date in &dates {
        if date.kind == DateKind::Unknown {
            warnings.push(format!(
                "Tanggal {} belum jelas apakah kedaluwarsa, garansi, atau pembelian.",
                date.date
            ));
        }
    }
    if dates.iter().filter(|d| d.kind == DateKind::Expiration).count() > 1 {
        warnings.push("Ada lebih dari satu tanggal kedaluwarsa; pilih yang paling relevan.".into());
    }

    TextAnalysis {
        name: input.name.trim().to_string(),
        description: input.description.trim().to_string(),
        today,
        dates,
        warnings,
    }
}

/// Returns the first confirmed expiry date, used by the local fallback.
pub fn first_expiration(analysis: &TextAnalysis) -> Option<&DetectedDate> {
    let mut candidates: Vec<&DetectedDate> = analysis
        .dates
        .iter()
        .filter(|d| d.kind == DateKind::Expiration)
        .collect();
    candidates.sort_by(|a, b| a.date.cmp(&b.date));
    candidates.first().copied()
}

/// Dates whose meaning is unclear. They are stored for the UI, never used as
/// an expiry date.
pub fn ambiguous_dates(analysis: &TextAnalysis) -> Vec<String> {
    analysis
        .dates
        .iter()
        .filter(|d| d.kind == DateKind::Unknown)
        .map(|d| d.date.clone())
        .collect()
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
}

/// True when the text uses a relative expression the deterministic extractor
/// does not turn into a concrete date on its own (for example "besok" or
/// "minggu depan"). The server uses this to decide whether an AI-provided date
/// is still anchored in the user's words.
pub fn has_relative_signal(text: &str) -> bool {
    let lower = text.to_lowercase();
    [
        "besok", "kemarin", "minggu depan", "bulan depan", "tahun depan",
        "hari lagi", "minggu lagi", "bulan lagi", "tahun lagi",
        "next week", "next month", "next year", "tomorrow", "yesterday",
        "in a week", "in a month", "days left",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}
