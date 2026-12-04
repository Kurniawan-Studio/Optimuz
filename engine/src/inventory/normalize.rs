//! Metadata construction and validation.
//!
//! The extractor finds what the text supports. This module turns that into the
//! stable inventory contract: quantity and unit, category, storage location,
//! condition, attributes, dates and warnings. It also performs integrity checks
//! that no UI or model is allowed to skip.

use super::extract::{
    ambiguous_dates, earliest_purchase, first_expiration, latest_warranty,
};
use super::lexicon::{
    attributes, canonical_unit, category, condition, is_time_unit, package_pattern,
    storage_location,
};
use super::types::{
    AnalyzeTextInput, DateConfidence, ExtractedMetadata, TextAnalysis,
};
use crate::date::{parse_date, resolve_today};
use crate::text::{
    format_number, month_number, parse_number, parse_number_words, tokenize,
};

fn clean_opt(value: Option<String>, max: usize) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(max).collect())
}

fn valid_date(value: &str) -> bool {
    parse_date(value).is_some()
}

fn dedupe(values: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::BTreeSet::new();
    values
        .into_iter()
        .filter(|value| seen.insert(value.clone()))
        .collect()
}

fn push_warning(warnings: &mut Vec<String>, message: impl Into<String>) {
    let message = message.into();
    if !warnings.iter().any(|existing| existing == &message) {
        warnings.push(message);
    }
}

// ---------------------------------------------------------------------------
// Quantity
// ---------------------------------------------------------------------------

fn is_date_fragment(text: &str, token: &crate::text::Token<'_>) -> bool {
    let bytes = text.as_bytes();
    let previous = token.start.checked_sub(1).and_then(|index| bytes.get(index));
    let next = bytes.get(token.end);
    let date_separator = |byte: Option<&u8>| {
        matches!(byte, Some(b'/') | Some(b'-') | Some(b'.'))
    };
    if date_separator(previous) || date_separator(next) {
        return true;
    }
    // A standalone four-digit year is not a quantity.
    if token.raw.len() == 4 {
        if let Some(value) = parse_number(token.raw) {
            if (1900.0..=2200.0).contains(&value) && value.fract() == 0.0 {
                return true;
            }
        }
    }
    // `12 Desember` is a date, not twelve pieces.
    if let Some(next_token) = tokenize(text)
        .into_iter()
        .find(|candidate| candidate.start == token.end)
    {
        if month_number(next_token.raw).is_some() {
            return true;
        }
    }
    false
}

fn quantity_before(tokens: &[crate::text::Token<'_>], unit_index: usize) -> Option<f64> {
    if unit_index == 0 {
        return None;
    }
    // Try the longest number-word phrase first: `satu setengah` must beat the
    // bare `setengah` reading.
    for take in (1..=3).rev() {
        if unit_index < take {
            continue;
        }
        let slice = &tokens[unit_index - take..unit_index];
        let words: Vec<&str> = slice.iter().map(|token| token.raw).collect();
        if let Some(value) = parse_number_words(&words) {
            if (0.0..=1_000_000.0).contains(&value) {
                return Some(value);
            }
        }
    }
    let previous = &tokens[unit_index - 1];
    parse_number(previous.raw).filter(|value| (0.0..=1_000_000.0).contains(value))
}

fn find_quantity(text: &str) -> (Option<f64>, Option<String>) {
    let tokens = tokenize(text);
    for (index, token) in tokens.iter().enumerate() {
        let Some(unit) = canonical_unit(token.raw) else { continue };
        if is_time_unit(token.raw) {
            continue;
        }
        let Some(value) = quantity_before(&tokens, index) else { continue };
        let source = tokens.get(index.saturating_sub(1));
        if let Some(source) = source {
            if is_date_fragment(text, source) {
                continue;
            }
        }
        if value == 0.0 {
            // "0 pcs" is a valid but useless quantity; keep it only when the
            // text explicitly says zero and does not look like a range.
            if !text.to_lowercase().contains("nol") {
                continue;
            }
        }
        return (Some(value), Some(unit.to_string()));
    }

    // `isi 10` without a unit is still a useful count. Do not invent a unit.
    for (index, token) in tokens.iter().enumerate() {
        if token.lower == "isi" || token.lower == "berisi" || token.lower == "jumlah" {
            if let Some(next) = tokens.get(index + 1) {
                if let Some(value) = parse_number(next.raw) {
                    if value > 0.0 && value <= 1_000_000.0 {
                        return (Some(value), None);
                    }
                }
            }
        }
    }
    (None, None)
}

// ---------------------------------------------------------------------------
// Integrity checks
// ---------------------------------------------------------------------------

fn check_date_order(metadata: &mut ExtractedMetadata, today: &str) {
    let today_day = parse_date(today);
    let expiration = metadata.expiration_date.as_deref().and_then(parse_date);
    let purchase = metadata.purchase_date.as_deref().and_then(parse_date);
    let warranty = metadata.warranty_until.as_deref().and_then(parse_date);

    if let (Some(expiration), Some(purchase)) = (expiration, purchase) {
        if expiration < purchase {
            push_warning(
                &mut metadata.warnings,
                "Tanggal kedaluwarsa lebih awal daripada tanggal pembelian; periksa kembali.",
            );
        }
    }
    if let (Some(warranty), Some(purchase)) = (warranty, purchase) {
        if warranty < purchase {
            push_warning(
                &mut metadata.warnings,
                "Tanggal garansi lebih awal daripada tanggal pembelian; periksa kembali.",
            );
        }
    }
    if let (Some(warranty), Some(today)) = (warranty, today_day) {
        if warranty < today {
            push_warning(
                &mut metadata.warnings,
                format!("Masa garansi sudah berakhir per {today}."),
            );
        }
    }
    if let (Some(expiration), Some(today)) = (expiration, today_day) {
        if expiration > today + 365 * 50 {
            push_warning(
                &mut metadata.warnings,
                "Tanggal kedaluwarsa sangat jauh; periksa kembali apakah tahunnya benar.",
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Building metadata
// ---------------------------------------------------------------------------

/// Deterministic metadata builder. This is the only analysis path in the
/// product: there is no API key, no model and no network call.
pub fn local_metadata(input: &AnalyzeTextInput, analysis: &TextAnalysis) -> ExtractedMetadata {
    let today = analysis.today.clone();
    let expiration_date = first_expiration(analysis).map(|date| date.date.clone());
    let purchase_date = earliest_purchase(analysis).map(|date| date.date.clone());
    let warranty_until = latest_warranty(analysis).map(|date| date.date.clone());
    let ambiguous = ambiguous_dates(analysis);
    let (quantity, unit) = find_quantity(&input.description);

    let mut warnings = analysis.warnings.clone();
    if expiration_date.is_some() && !ambiguous.is_empty() {
        push_warning(
            &mut warnings,
            "Selain tanggal kedaluwarsa, ada tanggal lain yang belum jelas dan tidak dipakai.",
        );
    }

    let mut extra = attributes(&input.description);
    if let Some(package) = package_pattern(&input.description) {
        extra.insert("Kemasan".into(), package);
    }

    let date_confidence = if expiration_date.is_some() {
        DateConfidence::Confirmed
    } else if ambiguous.is_empty() {
        DateConfidence::None
    } else {
        DateConfidence::Unconfirmed
    };

    let mut metadata = ExtractedMetadata {
        summary: input.description.trim().chars().take(280).collect(),
        quantity,
        unit,
        category: category(&input.name, &input.description),
        storage_location: storage_location(&input.description),
        purchase_date,
        expiration_date,
        warranty_until,
        condition: condition(&input.description),
        attributes: extra,
        date_confidence,
        ambiguous_dates: ambiguous,
        warnings: Vec::new(),
    };

    check_date_order(&mut metadata, &today);
    warnings.extend(metadata.warnings);
    metadata.warnings = warnings;
    normalize_metadata(metadata, Some(&today))
}

/// Runs extraction and metadata construction in one call. Used by the HTTP
/// server and the WebAssembly preview.
pub fn analyze_item(input: &AnalyzeTextInput) -> ExtractedMetadata {
    let analysis = super::extract::analyze_text(input);
    local_metadata(input, &analysis)
}

// ---------------------------------------------------------------------------
// Validation and normalization
// ---------------------------------------------------------------------------

/// Normalizes an already-built metadata object. Nothing invalid reaches the
/// database: bad dates are dropped with a warning instead of being invented.
pub fn normalize_metadata(mut metadata: ExtractedMetadata, today: Option<&str>) -> ExtractedMetadata {
    let (today_label, _) = resolve_today(today);

    metadata.summary = metadata.summary.trim().chars().take(280).collect();
    metadata.unit = clean_opt(metadata.unit, 24);
    metadata.category = clean_opt(metadata.category, 40);
    metadata.storage_location = clean_opt(metadata.storage_location, 60);
    metadata.condition = clean_opt(metadata.condition, 60);

    for (field, value) in [
        ("tanggal kedaluwarsa", &mut metadata.expiration_date),
        ("tanggal pembelian", &mut metadata.purchase_date),
        ("tanggal garansi", &mut metadata.warranty_until),
    ] {
        if let Some(date) = value.as_ref() {
            if !valid_date(date) {
                push_warning(
                    &mut metadata.warnings,
                    format!("{field} bukan tanggal ISO yang valid; diabaikan."),
                );
                *value = None;
            }
        }
    }

    if let Some(quantity) = metadata.quantity {
        if !quantity.is_finite() || quantity < 0.0 || quantity > 1_000_000.0 {
            push_warning(
                &mut metadata.warnings,
                "Jumlah tidak masuk akal; diabaikan.",
            );
            metadata.quantity = None;
        }
    }

    let mut attributes = std::collections::BTreeMap::new();
    for (key, value) in std::mem::take(&mut metadata.attributes) {
        let key: String = key.trim().chars().take(40).collect();
        let value: String = value.trim().chars().take(180).collect();
        if !key.is_empty() && !value.is_empty() && attributes.len() < 24 {
            attributes.insert(key, value);
        }
    }
    metadata.attributes = attributes;

    metadata.ambiguous_dates = dedupe(metadata.ambiguous_dates)
        .into_iter()
        .filter(|date| valid_date(date))
        .take(8)
        .collect();
    if metadata.expiration_date.is_some() {
        if metadata.date_confidence == DateConfidence::None {
            metadata.date_confidence = DateConfidence::Confirmed;
        }
        if let Some(date) = metadata.expiration_date.as_ref() {
            if metadata.ambiguous_dates.iter().any(|ambiguous| ambiguous == date) {
                metadata.date_confidence = DateConfidence::Unconfirmed;
            }
        }
    } else if metadata.ambiguous_dates.is_empty() {
        metadata.date_confidence = DateConfidence::None;
    } else {
        metadata.date_confidence = DateConfidence::Unconfirmed;
    }

    check_date_order(&mut metadata, &today_label);
    metadata.warnings = dedupe(metadata.warnings).into_iter().take(16).collect();
    metadata.quantity = metadata.quantity.map(|value| {
        // Strip floating-point noise without changing a genuine half.
        (value * 1000.0).round() / 1000.0
    });
    metadata
}

/// Human-readable quantity, used in tests and as a stable example for the UI.
pub fn quantity_label(quantity: Option<f64>, unit: Option<&str>) -> Option<String> {
    let quantity = quantity?;
    let value = format_number(quantity);
    Some(match unit {
        Some(unit) => format!("{value} {unit}"),
        None => value,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inventory::extract::analyze_text;

    fn analyze(name: &str, description: &str) -> ExtractedMetadata {
        let input = AnalyzeTextInput {
            name: name.into(),
            description: description.into(),
            today: Some("2026-12-04".into()),
        };
        analyze_item(&input)
    }

    #[test]
    fn invalid_date_is_dropped_not_invented() {
        let raw = ExtractedMetadata {
            expiration_date: Some("2026-02-30".into()),
            date_confidence: DateConfidence::Confirmed,
            ..Default::default()
        };
        let out = normalize_metadata(raw, Some("2026-12-04"));
        assert_eq!(out.expiration_date, None);
        assert_eq!(out.date_confidence, DateConfidence::None);
        assert!(!out.warnings.is_empty());
    }

    #[test]
    fn reads_quantity_location_and_expiry() {
        let meta = analyze("Susu", "2 liter, kedaluwarsa 12 Desember 2026, simpan di kulkas");
        assert_eq!(meta.quantity, Some(2.0));
        assert_eq!(meta.unit.as_deref(), Some("liter"));
        assert_eq!(meta.storage_location.as_deref(), Some("Kulkas"));
        assert_eq!(meta.expiration_date.as_deref(), Some("2026-12-12"));
        assert_eq!(meta.date_confidence, DateConfidence::Confirmed);
        assert_eq!(meta.category.as_deref(), Some("Makanan"));
    }

    #[test]
    fn reads_number_words() {
        let meta = analyze("Beras", "dua puluh kg, simpan di gudang");
        assert_eq!(meta.quantity, Some(20.0));
        assert_eq!(meta.unit.as_deref(), Some("kg"));
        let meta = analyze("Minyak", "satu setengah liter di dapur");
        assert_eq!(meta.quantity, Some(1.5));
    }

    #[test]
    fn reads_package_pattern_without_losing_count() {
        let meta = analyze("Susu", "2 x 500 ml, kedaluwarsa 12 Desember 2026");
        assert_eq!(meta.quantity, Some(500.0));
        assert_eq!(meta.unit.as_deref(), Some("ml"));
        assert_eq!(meta.attributes.get("Kemasan").map(String::as_str), Some("2 x 500 ml"));
        assert_eq!(meta.expiration_date.as_deref(), Some("2026-12-12"));
    }

    #[test]
    fn reads_category_location_condition_and_attributes() {
        let meta = analyze(
            "Kabel HDMI",
            "2 meter, warna hitam, kondisi mulus, garansi sampai 12 Desember 2028, di laci ruang kerja",
        );
        assert_eq!(meta.category.as_deref(), Some("Elektronik"));
        assert_eq!(meta.storage_location.as_deref(), Some("Ruang kerja"));
        assert_eq!(meta.condition.as_deref(), Some("Mulus"));
        assert_eq!(meta.attributes.get("Warna").map(String::as_str), Some("Hitam"));
        assert_eq!(meta.warranty_until.as_deref(), Some("2028-12-12"));
        assert_eq!(meta.expiration_date, None);
    }

    #[test]
    fn month_only_date_stays_unconfirmed() {
        let meta = analyze("Susu", "kedaluwarsa Desember 2026");
        assert_eq!(meta.expiration_date, None);
        assert_eq!(meta.date_confidence, DateConfidence::Unconfirmed);
        assert_eq!(meta.ambiguous_dates, vec!["2026-12-31".to_string()]);
    }

    #[test]
    fn no_date_is_valid_and_not_warned() {
        let meta = analyze("Tisu", "2 pak di lemari");
        assert_eq!(meta.expiration_date, None);
        assert_eq!(meta.date_confidence, DateConfidence::None);
        assert!(meta.ambiguous_dates.is_empty());
        assert!(meta.warnings.is_empty());
    }

    #[test]
    fn contradictory_dates_are_flagged() {
        let meta = analyze(
            "Obat",
            "dibeli 12 Desember 2027, kedaluwarsa 1 Januari 2026",
        );
        assert_eq!(meta.expiration_date.as_deref(), Some("2026-01-01"));
        assert_eq!(meta.purchase_date.as_deref(), Some("2027-12-12"));
        assert!(meta.warnings.iter().any(|warning| warning.contains("lebih awal")));
    }

    #[test]
    fn expired_warranty_is_reported_without_changing_dates() {
        let meta = analyze("Kabel", "garansi sampai 1 Januari 2020");
        assert_eq!(meta.warranty_until.as_deref(), Some("2020-01-01"));
        assert!(meta.warnings.iter().any(|warning| warning.contains("garansi sudah berakhir")));
        assert_eq!(meta.expiration_date, None);
    }

    #[test]
    fn quantity_label_is_stable() {
        assert_eq!(quantity_label(Some(2.0), Some("liter")).as_deref(), Some("2 liter"));
        assert_eq!(quantity_label(Some(1.5), None).as_deref(), Some("1,5"));
        assert_eq!(quantity_label(None, Some("kg")), None);
    }

    #[test]
    fn does_not_treat_dates_as_quantities() {
        let input = AnalyzeTextInput {
            name: "Susu".into(),
            description: "kedaluwarsa 12/12/2026".into(),
            today: Some("2026-12-04".into()),
        };
        let analysis = analyze_text(&input);
        let meta = analyze_item(&input);
        assert_eq!(analysis.dates[0].date, "2026-12-12");
        assert_eq!(meta.quantity, None);
        assert_eq!(meta.unit, None);
    }
}
