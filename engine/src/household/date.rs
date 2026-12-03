//! Minimal ISO-8601 date handling (`YYYY-MM-DD`) with no external crate.
//!
//! Dates are converted to a day number so expiry arithmetic is plain integer
//! math, which keeps the FEFO allocator deterministic and easy to test.

/// Days since 1970-01-01 for a civil date (Howard Hinnant's algorithm).
pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as i64; // [0, 399]
    let mp = (m + 9) % 12; // Mar=0 .. Feb=11
    let doy = (153 * mp + 2) / 5 + d - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146097 + doe - 719468
}

/// Inverse of [`days_from_civil`].
pub fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Parses `YYYY-MM-DD`. Returns `None` for anything else, including
/// impossible dates such as `2026-02-30`.
pub fn parse_date(text: &str) -> Option<i64> {
    let t = text.trim();
    let b = t.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: i64 = t.get(0..4)?.parse().ok()?;
    let m: i64 = t.get(5..7)?.parse().ok()?;
    let d: i64 = t.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&m) || d < 1 || d > 31 {
        return None;
    }
    // Round-trip rejects day-of-month overflow (e.g. Feb 30).
    let day = days_from_civil(y, m, d);
    let (ry, rm, rd) = civil_from_days(day);
    if ry != y || rm != m || rd != d {
        return None;
    }
    Some(day)
}

/// Formats a day number back to `YYYY-MM-DD`.
pub fn format_date(day: i64) -> String {
    let (y, m, d) = civil_from_days(day);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Resolves the reference date: an explicit `today` when supplied, otherwise
/// the platform clock. Tests always pass an explicit date.
pub fn resolve_today(explicit: Option<&str>) -> (String, i64) {
    if let Some(raw) = explicit {
        if let Some(day) = parse_date(raw) {
            return (format_date(day), day);
        }
    }
    let day = system_today();
    (format_date(day), day)
}

fn system_today() -> i64 {
    #[cfg(target_arch = "wasm32")]
    {
        let ms = js_sys::Date::now();
        // Shift by the local UTC offset so the label matches the user's day.
        let date = js_sys::Date::new(&js_sys::Number::from(ms));
        let y = date.get_full_year() as i64;
        let m = (date.get_month() + 1) as i64;
        let d = date.get_date() as i64;
        days_from_civil(y, m, d)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        // Fixed +07:00 (WIB) — the default audience's zone.
        let (y, m, d) = civil_from_days((secs + 7 * 3600) / 86_400);
        days_from_civil(y, m, d)
    }
}

/// True when the unit label denotes a countable item that cannot be bought
/// in fractions.
pub fn is_discrete_unit(unit: &str) -> bool {
    matches!(
        unit.trim().to_ascii_lowercase().as_str(),
        "pcs"
            | "pc"
            | "butir"
            | "bungkus"
            | "sachet"
            | "botol"
            | "kaleng"
            | "karung"
            | "ikat"
            | "ekor"
            | "buah"
            | "lbr"
            | "lembar"
            | "pak"
            | "paket"
            | "batang"
            | "siung"
            | "cup"
            | "box"
            | " dus"
            | "dos"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_roundtrip() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(civil_from_days(0), (1970, 1, 1));
    }

    #[test]
    fn known_dates() {
        // Cross-checked against the Unix epoch day count.
        assert_eq!(parse_date("2026-12-02"), Some(20789));
        assert_eq!(parse_date("2000-02-29"), Some(11016));
        assert_eq!(parse_date("1999-02-29"), None);
    }

    #[test]
    fn rejects_malformed() {
        assert_eq!(parse_date("2026-13-01"), None);
        assert_eq!(parse_date("2026-02-30"), None);
        assert_eq!(parse_date("02/12/2026"), None);
        assert_eq!(parse_date(""), None);
        assert_eq!(parse_date("2026-12-2"), None);
    }

    #[test]
    fn format_roundtrip_across_century() {
        for day in [-100_000_i64, -1, 0, 1, 20_857, 80_000] {
            let text = format_date(day);
            assert_eq!(parse_date(&text), Some(day), "roundtrip {text}");
        }
    }

    #[test]
    fn discrete_units() {
        assert!(is_discrete_unit("PCS"));
        assert!(is_discrete_unit("butir"));
        assert!(!is_discrete_unit("kg"));
        assert!(!is_discrete_unit("liter"));
    }
}
