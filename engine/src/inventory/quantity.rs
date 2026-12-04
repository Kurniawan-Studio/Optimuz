//! Deterministic quantity detection.
//!
//! Quantities are only reported when the text contains a number and a known
//! unit (or an explicit `isi N`). Dates, dimensions and time spans are never
//! mistaken for stock counts. The parser understands decimal numbers, compact
//! forms such as `500ml`, Indonesian number words and `N x M unit` packages.

use super::lexicon::{canonical_unit, is_time_unit};
use crate::text::{
    format_number, month_number, parse_number, parse_number_words, split_compact_package,
    split_number_unit, tokenize, Token,
};

const CONTAINER_UNITS: &[&str] = &[
    "botol", "box", "pak", "bungkus", "kaleng", "sachet", "tube", "ampul", "strip",
    "karung", "jerigen", "galon", "gelas", "mangkuk", "cangkir", "krat", "bal", "vial",
];

const DIMENSION_UNITS: &[&str] = &["cm", "mm", "inci"];
const DIMENSION_CUES: &[&str] = &[
    "ukuran", "panjang", "lebar", "tinggi", "diameter", "dimensi", "tebal", "size",
];

#[derive(Clone, Debug, Default)]
pub struct QuantityResult {
    pub value: Option<f64>,
    pub unit: Option<String>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug)]
struct Candidate {
    value: f64,
    unit: String,
}

fn number_before(tokens: &[Token<'_>], unit_index: usize) -> Option<(f64, usize)> {
    if unit_index == 0 {
        return None;
    }
    for take in (1..=5).rev() {
        if unit_index < take {
            continue;
        }
        let slice = &tokens[unit_index - take..unit_index];
        let words: Vec<&str> = slice.iter().map(|token| token.raw).collect();
        if let Some(value) = parse_number_words(&words) {
            if (0.0..=1_000_000.0).contains(&value) {
                return Some((value, unit_index - take));
            }
        }
    }
    let previous = &tokens[unit_index - 1];
    parse_number(previous.raw)
        .filter(|value| (0.0..=1_000_000.0).contains(value))
        .map(|value| (value, unit_index - 1))
}

fn token_is_year(token: &Token<'_>) -> bool {
    if token.raw.len() != 4 {
        return false;
    }
    parse_number(token.raw)
        .is_some_and(|value| (1900.0..=2200.0).contains(&value) && value.fract() == 0.0)
}

fn window_has_year(text: &str, start: usize, end: usize) -> bool {
    let from = start.saturating_sub(18);
    let to = (end + 18).min(text.len());
    let Some(window) = text.get(from..to) else {
        return false;
    };
    tokenize(window).iter().any(token_is_year)
}

fn has_month_neighbor(tokens: &[Token<'_>], start: usize, end: usize) -> bool {
    if start > 0 && month_number(tokens[start - 1].raw).is_some() {
        return true;
    }
    tokens
        .get(end + 1)
        .is_some_and(|token| month_number(token.raw).is_some())
}

fn is_date_fragment(
    text: &str,
    tokens: &[Token<'_>],
    start_index: usize,
    end_index: usize,
    value: f64,
) -> bool {
    let start = tokens[start_index].start;
    let end = tokens[end_index].end;
    let bytes = text.as_bytes();
    let before = start.checked_sub(1).and_then(|index| bytes.get(index));
    let after = bytes.get(end);

    if matches!(before, Some(b'/')) || matches!(after, Some(b'/')) {
        return true;
    }
    if (matches!(before, Some(b'-')) || matches!(after, Some(b'-')))
        && window_has_year(text, start, end)
    {
        return true;
    }
    if tokens
        .get(start_index)
        .is_some_and(|token| token.raw.matches('/').count() >= 2)
    {
        return true;
    }
    let _ = value;
    // A standalone four-digit number is only a date when it sits next to a
    // month or a date separator. `2000 gram` is a quantity, not the year 2000.
    has_month_neighbor(tokens, start_index, end_index)
}

fn is_dimension(tokens: &[Token<'_>], number_index: usize, unit: &str) -> bool {
    if !DIMENSION_UNITS.contains(&unit) {
        return false;
    }
    let from = number_index.saturating_sub(4);
    if tokens[from..number_index]
        .iter()
        .any(|token| DIMENSION_CUES.contains(&token.lower.as_str()))
    {
        return true;
    }
    // `20 x 30 cm` and `20x30 cm` are sizes, not stock counts.
    let current = tokens[number_index].raw.to_lowercase();
    current.contains(['x', '×'])
        || (number_index > 0
            && tokens[number_index - 1]
                .raw
                .to_lowercase()
                .contains(['x', '×']))
}

fn number_after_cue(tokens: &[Token<'_>], index: usize) -> Option<f64> {
    for take in (1..=4).rev() {
        let end = index + 1 + take;
        if end > tokens.len() {
            continue;
        }
        let slice = &tokens[index + 1..end];
        let words: Vec<&str> = slice.iter().map(|token| token.raw).collect();
        if let Some(value) = parse_number_words(&words) {
            if (0.0..=1_000_000.0).contains(&value) {
                return Some(value);
            }
        }
    }
    let next = tokens.get(index + 1)?;
    parse_number(next.raw).filter(|value| (0.0..=1_000_000.0).contains(value))
}

fn dedupe_warning(warnings: &mut Vec<String>, message: String) {
    if !warnings.iter().any(|existing| existing == &message) {
        warnings.push(message);
    }
}

/// Finds the primary quantity plus any warnings about competing counts.
pub fn find_quantity(text: &str) -> QuantityResult {
    let tokens = tokenize(text);
    let mut candidates: Vec<Candidate> = Vec::new();

    for (index, token) in tokens.iter().enumerate() {
        if let Some((_packages, contents, raw_unit)) = split_compact_package(token.raw) {
            if let Some(unit) = canonical_unit(raw_unit) {
                if !is_time_unit(raw_unit) {
                    candidates.push(Candidate {
                        value: contents,
                        unit: unit.to_string(),
                    });
                }
            }
        }

        if let Some((value, raw_unit)) = split_number_unit(token.raw) {
            if let Some(unit) = canonical_unit(raw_unit) {
                if !is_time_unit(raw_unit) {
                    candidates.push(Candidate {
                        value,
                        unit: unit.to_string(),
                    });
                }
            }
        }

        let Some(unit) = canonical_unit(token.raw) else {
            continue;
        };
        if is_time_unit(token.raw) {
            continue;
        }
        let Some((value, number_index)) = number_before(&tokens, index) else {
            continue;
        };
        if is_date_fragment(text, &tokens, number_index, index, value) {
            continue;
        }
        if is_dimension(&tokens, number_index, unit) {
            continue;
        }
        candidates.push(Candidate {
            value,
            unit: unit.to_string(),
        });
    }

    // A count without a unit is still useful when the text explicitly says
    // `isi 10`; never invent a unit for it.
    if candidates.is_empty() {
        for (index, token) in tokens.iter().enumerate() {
            if matches!(token.lower.as_str(), "isi" | "berisi" | "jumlah") {
                if let Some(value) = number_after_cue(&tokens, index) {
                    if value > 0.0 {
                        candidates.push(Candidate {
                            value,
                            unit: String::new(),
                        });
                        break;
                    }
                }
            }
        }
    }

    // Zero is a real stock count (`0 botol` means out of stock), but only when
    // it is attached to an explicitly written unit or an `isi` cue.
    candidates.retain(|candidate| {
        candidate.value.is_finite() && (0.0..=1_000_000.0).contains(&candidate.value)
    });

    let Some(primary) = candidates.first().cloned() else {
        return QuantityResult::default();
    };

    let mut warnings = Vec::new();
    let distinct: Vec<(f64, &str)> = {
        let mut seen = std::collections::BTreeSet::new();
        candidates
            .iter()
            .filter(|candidate| {
                seen.insert((
                    (candidate.value * 1000.0).round() as i64,
                    candidate.unit.clone(),
                ))
            })
            .map(|candidate| (candidate.value, candidate.unit.as_str()))
            .collect()
    };

    if distinct.len() > 1 {
        let first_is_container = CONTAINER_UNITS.contains(&primary.unit.as_str());
        let other_is_content = candidates
            .iter()
            .skip(1)
            .any(|candidate| !CONTAINER_UNITS.contains(&candidate.unit.as_str()));
        if !(first_is_container && other_is_content) {
            let label = if primary.unit.is_empty() {
                format_number(primary.value)
            } else {
                format!("{} {}", format_number(primary.value), primary.unit)
            };
            dedupe_warning(
                &mut warnings,
                format!("Ada beberapa jumlah di deskripsi; {label} dipakai."),
            );
        }
    }

    QuantityResult {
        value: Some(primary.value),
        unit: if primary.unit.is_empty() {
            None
        } else {
            Some(primary.unit)
        },
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quantity(text: &str) -> QuantityResult {
        find_quantity(text)
    }

    #[test]
    fn reads_plain_decimal_and_word_quantities() {
        assert_eq!(quantity("2,5 liter di kulkas").value, Some(2.5));
        assert_eq!(quantity("2,5 liter di kulkas").unit.as_deref(), Some("liter"));
        assert_eq!(quantity("dua puluh kg di gudang").value, Some(20.0));
        assert_eq!(quantity("dua puluh kg di gudang").unit.as_deref(), Some("kg"));
        assert_eq!(quantity("seratus dua puluh lima gram").value, Some(125.0));
    }

    #[test]
    fn reads_compact_units() {
        let result = quantity("500ml sirup");
        assert_eq!(result.value, Some(500.0));
        assert_eq!(result.unit.as_deref(), Some("ml"));
        let result = quantity("10kg beras");
        assert_eq!(result.value, Some(10.0));
        assert_eq!(result.unit.as_deref(), Some("kg"));
    }

    #[test]
    fn reads_compact_packages() {
        let result = quantity("2x500ml susu");
        assert_eq!(result.value, Some(500.0));
        assert_eq!(result.unit.as_deref(), Some("ml"));
    }

    #[test]
    fn reads_isi_without_inventing_a_unit() {
        let result = quantity("isi 10 tablet");
        assert_eq!(result.value, Some(10.0));
        assert_eq!(result.unit.as_deref(), Some("tablet"));
        let result = quantity("isi 10");
        assert_eq!(result.value, Some(10.0));
        assert_eq!(result.unit, None);
        let result = quantity("isi dua belas");
        assert_eq!(result.value, Some(12.0));
        assert_eq!(result.unit, None);
    }

    #[test]
    fn never_turns_dates_into_quantities() {
        assert_eq!(quantity("kedaluwarsa 12/12/2026").value, None);
        assert_eq!(quantity("kedaluwarsa 12 Desember 2026").value, None);
        assert_eq!(quantity("12.12.2026").value, None);
        assert_eq!(quantity("dibeli 3 hari lalu").value, None);
    }

    #[test]
    fn dates_do_not_block_real_quantities() {
        let result = quantity("2 liter, kedaluwarsa 12 Desember 2026");
        assert_eq!(result.value, Some(2.0));
        assert_eq!(result.unit.as_deref(), Some("liter"));
    }

    #[test]
    fn dimensions_are_not_stock_quantity() {
        assert_eq!(quantity("ukuran 20 cm").value, None);
        assert_eq!(quantity("kotak 20 x 30 cm").value, None);
        assert_eq!(quantity("kotak 20x30 cm").value, None);
        assert_eq!(quantity("kain lebar 150 cm").value, None);
        let result = quantity("kabel panjang 2 meter");
        assert_eq!(result.value, Some(2.0));
        assert_eq!(result.unit.as_deref(), Some("meter"));
    }

    #[test]
    fn container_and_contents_are_not_reported_as_a_conflict() {
        let result = quantity("1 botol isi 30 tablet");
        assert_eq!(result.value, Some(1.0));
        assert_eq!(result.unit.as_deref(), Some("botol"));
        assert!(result.warnings.is_empty());
    }

    #[test]
    fn competing_counts_are_flagged() {
        let result = quantity("2 liter lalu 500 ml");
        assert_eq!(result.value, Some(2.0));
        assert!(result.warnings.iter().any(|warning| warning.contains("beberapa jumlah")));
    }
    #[test]
    fn reads_compact_uppercase_and_fraction_units() {
        let result = quantity("2L air");
        assert_eq!(result.value, Some(2.0));
        assert_eq!(result.unit.as_deref(), Some("liter"));
        let result = quantity("10kg beras");
        assert_eq!(result.value, Some(10.0));
        assert_eq!(result.unit.as_deref(), Some("kg"));
        let result = quantity("1/2 kg gula");
        assert_eq!(result.value, Some(0.5));
        assert_eq!(result.unit.as_deref(), Some("kg"));
        let result = quantity("seperempat liter");
        assert_eq!(result.value, Some(0.25));
        assert_eq!(result.unit.as_deref(), Some("liter"));
    }

    #[test]
    fn explicit_zero_is_a_real_stock_count() {
        let result = quantity("0 botol");
        assert_eq!(result.value, Some(0.0));
        assert_eq!(result.unit.as_deref(), Some("botol"));
    }

    #[test]
    fn english_decimal_and_thousands_are_not_misread() {
        assert_eq!(parse_number("10,000"), Some(10_000.0));
        assert_eq!(parse_number("1,234.56"), Some(1234.56));
    }

    #[test]
    fn year_sized_quantities_are_not_mistaken_for_dates() {
        let result = quantity("2000 gram");
        assert_eq!(result.value, Some(2000.0));
        assert_eq!(result.unit.as_deref(), Some("g"));
        let result = quantity("2026 ml");
        assert_eq!(result.value, Some(2026.0));
        assert_eq!(result.unit.as_deref(), Some("ml"));
    }

}
