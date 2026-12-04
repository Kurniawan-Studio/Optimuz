//! Validation and normalization for metadata, whether it came from an AI
//! provider or the deterministic local extractor. Nothing invalid reaches the
//! database: bad dates are dropped with a warning instead of being invented.

use super::extract::{ambiguous_dates, first_expiration};
use super::types::{
    AnalyzeTextInput, DateConfidence, DateKind, ExtractedMetadata, TextAnalysis,
};
use crate::date::{parse_date, resolve_today};

fn clean_opt(value: Option<String>, max: usize) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(|v| v.chars().take(max).collect())
}

fn valid_date(value: &str) -> bool {
    parse_date(value).is_some()
}

fn dedupe(mut values: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::BTreeSet::new();
    values.retain(|v| seen.insert(v.clone()));
    values
}

/// Normalizes an already-parsed metadata object. Warnings explain every value
/// that had to be removed so the UI can be honest about uncertainty.
pub fn normalize_metadata(mut metadata: ExtractedMetadata, today: Option<&str>) -> ExtractedMetadata {
    let (_, _) = resolve_today(today);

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
                metadata
                    .warnings
                    .push(format!("{field} dari analisis bukan tanggal ISO yang valid; diabaikan."));
                *value = None;
            }
        }
    }

    if let Some(qty) = metadata.quantity {
        if !qty.is_finite() || qty < 0.0 {
            metadata.warnings.push("Jumlah dari analisis tidak valid; diabaikan.".into());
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
        .filter(|d| valid_date(d))
        .take(8)
        .collect();
    metadata.warnings = dedupe(metadata.warnings)
        .into_iter()
        .take(12)
        .collect();

    if metadata.expiration_date.is_some() {
        if metadata.date_confidence == DateConfidence::None {
            metadata.date_confidence = DateConfidence::Confirmed;
        }
        if let Some(date) = metadata.expiration_date.as_ref() {
            if metadata.ambiguous_dates.iter().any(|d| d == date) {
                metadata.date_confidence = DateConfidence::Unconfirmed;
            }
        }
    } else if metadata.ambiguous_dates.is_empty() {
        metadata.date_confidence = DateConfidence::None;
    } else {
        // A date exists in the text but its meaning is unclear. Keep that
        // uncertainty instead of silently turning it into "no date".
        metadata.date_confidence = DateConfidence::Unconfirmed;
    }

    metadata
}

fn canonical_unit(raw: &str) -> Option<String> {
    let unit = raw
        .trim_matches(|c: char| !c.is_alphabetic())
        .to_lowercase();
    let canonical = match unit.as_str() {
        "liter" | "litre" | "liters" | "litres" | "l" => "liter",
        "ml" | "mililiter" | "milliliter" => "ml",
        "kg" | "kilogram" | "kilograms" => "kg",
        "g" | "gr" | "gram" | "grams" => "g",
        "pcs" | "pc" | "piece" | "pieces" | "buah" | "unit" | "unit(s)" => "pcs",
        "botol" | "bottle" | "bottles" => "botol",
        "box" | "dus" | "dos" => "box",
        "pak" | "pack" | "packs" => "pak",
        "tablet" | "tablets" => "tablet",
        "kapsul" | "capsule" | "capsules" => "kapsul",
        "lembar" | "sheet" | "sheets" => "lembar",
        "roll" | "gulung" => "roll",
        "kaleng" | "can" | "cans" => "kaleng",
        "sachet" | "sachets" => "sachet",
        "tube" => "tube",
        "ikat" | "bunch" => "ikat",
        _ => return None,
    };
    Some(canonical.to_string())
}

fn find_quantity(description: &str) -> (Option<f64>, Option<String>) {
    let tokens: Vec<&str> = description.split_whitespace().collect();
    for (i, token) in tokens.iter().enumerate() {
        let clean = token.trim_matches(|c: char| !c.is_ascii_digit() && c != '.' && c != ',');
        let normal = clean.replace(',', ".");
        let Ok(qty) = normal.parse::<f64>() else { continue };
        if !qty.is_finite() || qty < 0.0 {
            continue;
        }
        if let Some(next) = tokens.get(i + 1) {
            if let Some(unit) = canonical_unit(next) {
                return (Some(qty), Some(unit));
            }
        }
    }
    (None, None)
}

fn find_location(description: &str) -> Option<String> {
    let lower = description.to_lowercase();
    for (needles, label) in [
        (&["kulkas", "refrigerator", "fridge"][..], "Kulkas"),
        (&["freezer", "pembeku"][..], "Freezer"),
        (&["gudang", "warehouse", "storage room"][..], "Gudang"),
        (&["lemari", "cabinet", "cupboard", "drawer"][..], "Lemari"),
        (&["rak", "shelf"][..], "Rak"),
        (&["laci"][..], "Laci"),
    ] {
        if needles.iter().any(|needle| lower.contains(needle)) {
            return Some(label.to_string());
        }
    }
    None
}

fn find_condition(description: &str) -> Option<String> {
    let lower = description.to_lowercase();
    for (needles, label) in [
        (&["bekas", "used", "second hand", "second-hand"][..], "Bekas"),
        (&["rusak", "damaged", "broken"][..], "Rusak"),
        (&["baru", "new", "sealed"][..], "Baru"),
    ] {
        if needles.iter().any(|needle| lower.contains(needle)) {
            return Some(label.to_string());
        }
    }
    None
}

fn earliest(analysis: &TextAnalysis, kind: DateKind) -> Option<String> {
    let mut dates: Vec<&str> = analysis
        .dates
        .iter()
        .filter(|d| d.kind == kind)
        .map(|d| d.date.as_str())
        .collect();
    dates.sort_unstable();
    dates.first().map(|d| (*d).to_string())
}

/// Builds metadata from deterministic extraction. This is the fallback when no
/// AI key is configured, and it is also useful as a second opinion: it never
/// invents a date, quantity or location that is not written in the text.
pub fn local_metadata(input: &AnalyzeTextInput, analysis: &TextAnalysis) -> ExtractedMetadata {
    let expiration_date = first_expiration(analysis).map(|d| d.date.clone());
    let (quantity, unit) = find_quantity(&input.description);
    let ambiguous = ambiguous_dates(analysis);

    // An item without a date is a valid inventory item, not a problem to warn
    // about. Warnings are only raised when the text mentions something that
    // could be a date but its meaning is unclear.
    let warnings = analysis.warnings.clone();

    let date_confidence = if expiration_date.is_some() {
        DateConfidence::Confirmed
    } else if ambiguous.is_empty() {
        DateConfidence::None
    } else {
        DateConfidence::Unconfirmed
    };

    ExtractedMetadata {
        summary: input.description.trim().chars().take(280).collect(),
        quantity,
        unit,
        category: None,
        storage_location: find_location(&input.description),
        purchase_date: earliest(analysis, DateKind::Purchase),
        expiration_date,
        warranty_until: earliest(analysis, DateKind::Warranty),
        condition: find_condition(&input.description),
        attributes: Default::default(),
        date_confidence,
        ambiguous_dates: ambiguous,
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inventory::extract::analyze_text;

    #[test]
    fn invalid_ai_date_is_dropped_not_invented() {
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
    fn local_extraction_reads_quantity_location_and_expiry() {
        let input = AnalyzeTextInput {
            name: "Susu".into(),
            description: "2 liter, kedaluwarsa 12 Desember 2026, simpan di kulkas".into(),
            today: Some("2026-12-04".into()),
        };
        let analysis = analyze_text(&input);
        let meta = normalize_metadata(local_metadata(&input, &analysis), input.today.as_deref());
        assert_eq!(meta.quantity, Some(2.0));
        assert_eq!(meta.unit.as_deref(), Some("liter"));
        assert_eq!(meta.storage_location.as_deref(), Some("Kulkas"));
        assert_eq!(meta.expiration_date.as_deref(), Some("2026-12-12"));
        assert_eq!(meta.date_confidence, DateConfidence::Confirmed);
    }
}
