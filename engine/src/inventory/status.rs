//! Deterministic expiry status. Neither the browser nor the UI decides whether
//! something is expired; this module does, from an ISO date and today's date.

use super::types::{DateConfidence, ExpiryStatus, StatusInput, StatusReport};
use crate::date::{parse_date, resolve_today};

pub const DEFAULT_RISK_DAYS: u32 = 7;

/// Calculates status from an ISO date. A missing date is `no_expiry`, never a
/// guessed date. A date whose meaning was not confirmed is `unconfirmed`.
pub fn status_for(
    expiration_date: Option<&str>,
    confidence: DateConfidence,
    today: Option<&str>,
    risk_days: Option<u32>,
) -> StatusReport {
    let (today_label, today_day) = resolve_today(today);
    let risk = risk_days.unwrap_or(DEFAULT_RISK_DAYS).min(365);

    let Some(raw) = expiration_date.map(str::trim).filter(|s| !s.is_empty()) else {
        let (status, label) = if confidence == DateConfidence::Unconfirmed {
            (ExpiryStatus::Unconfirmed, "Belum dikonfirmasi".into())
        } else {
            (ExpiryStatus::NoExpiry, "Tanpa tanggal".into())
        };
        return StatusReport {
            status,
            label,
            days_remaining: None,
            today: today_label,
            risk_days: risk,
        };
    };

    let Some(day) = parse_date(raw) else {
        return StatusReport {
            status: ExpiryStatus::NoExpiry,
            label: "Tanggal tidak valid".into(),
            days_remaining: None,
            today: today_label,
            risk_days: risk,
        };
    };

    let days = day - today_day;
    if confidence == DateConfidence::Unconfirmed {
        return StatusReport {
            status: ExpiryStatus::Unconfirmed,
            label: "Belum dikonfirmasi".into(),
            days_remaining: Some(days),
            today: today_label,
            risk_days: risk,
        };
    }

    let (status, label) = if days < 0 {
        (ExpiryStatus::Expired, format!("Kedaluwarsa {} hari lalu", -days))
    } else if days == 0 {
        (ExpiryStatus::Expiring, "Kedaluwarsa hari ini".into())
    } else if days <= i64::from(risk) {
        (ExpiryStatus::Expiring, format!("{days} hari lagi"))
    } else if days > 365 {
        (ExpiryStatus::Ok, "Lebih dari setahun".into())
    } else {
        (ExpiryStatus::Ok, format!("{days} hari lagi"))
    };

    StatusReport {
        status,
        label,
        days_remaining: Some(days),
        today: today_label,
        risk_days: risk,
    }
}

pub fn evaluate(input: &StatusInput) -> StatusReport {
    status_for(
        input.expiration_date.as_deref(),
        input.date_confidence,
        input.today.as_deref(),
        input.risk_days,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(date: &str, today: &str) -> StatusReport {
        status_for(Some(date), DateConfidence::Confirmed, Some(today), None)
    }

    #[test]
    fn status_transitions() {
        assert_eq!(check("2026-12-01", "2026-12-04").status, ExpiryStatus::Expired);
        assert_eq!(check("2026-12-04", "2026-12-04").status, ExpiryStatus::Expiring);
        assert_eq!(check("2026-12-11", "2026-12-04").status, ExpiryStatus::Expiring);
        assert_eq!(check("2026-12-20", "2026-12-04").status, ExpiryStatus::Ok);
    }

    #[test]
    fn missing_date_is_not_expired() {
        let report = status_for(None, DateConfidence::None, Some("2026-12-04"), None);
        assert_eq!(report.status, ExpiryStatus::NoExpiry);
        assert_eq!(report.days_remaining, None);
    }

    #[test]
    fn ambiguous_date_without_iso_value_is_unconfirmed() {
        let report = status_for(None, DateConfidence::Unconfirmed, Some("2026-12-04"), None);
        assert_eq!(report.status, ExpiryStatus::Unconfirmed);
        assert_eq!(report.days_remaining, None);
    }

    #[test]
    fn unconfirmed_date_is_not_treated_as_certain() {
        let report = status_for(
            Some("2026-12-01"),
            DateConfidence::Unconfirmed,
            Some("2026-12-04"),
            None,
        );
        assert_eq!(report.status, ExpiryStatus::Unconfirmed);
        assert_eq!(report.days_remaining, Some(-3));
    }

    #[test]
    fn custom_risk_window() {
        let report = status_for(
            Some("2026-12-20"),
            DateConfidence::Confirmed,
            Some("2026-12-04"),
            Some(30),
        );
        assert_eq!(report.status, ExpiryStatus::Expiring);
    }
}
