//! Shared inventory types. These are the contract between the Rust engine,
//! the HTTP server, the WebAssembly boundary and the browser.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Where a date came from in the free-text description.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DateKind {
    Expiration,
    Warranty,
    Purchase,
    Unknown,
}

/// How sure the extractor is that the date means what it says.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DateConfidence {
    Confirmed,
    Unconfirmed,
    None,
}

impl Default for DateConfidence {
    fn default() -> Self {
        DateConfidence::None
    }
}

/// Lifecycle of an inventory item, derived from its date and the current day.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExpiryStatus {
    Expired,
    Expiring,
    Ok,
    NoExpiry,
    Unconfirmed,
}

/// Structured metadata extracted from name + description.
///
/// Known fields cover the common cases; `attributes` keeps the model flexible
/// for anything else (serial number, dosage, model, colour, …).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ExtractedMetadata {
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub quantity: Option<f64>,
    #[serde(default)]
    pub unit: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub storage_location: Option<String>,
    #[serde(default)]
    pub purchase_date: Option<String>,
    #[serde(default)]
    pub expiration_date: Option<String>,
    #[serde(default)]
    pub warranty_until: Option<String>,
    #[serde(default)]
    pub condition: Option<String>,
    #[serde(default)]
    pub attributes: BTreeMap<String, String>,
    #[serde(default)]
    pub date_confidence: DateConfidence,
    #[serde(default)]
    pub ambiguous_dates: Vec<String>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

/// How precisely a date was written. A month-only date is deliberately kept
/// unconfirmed because the exact day is unknown.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DatePrecision {
    Day,
    Month,
}

impl Default for DatePrecision {
    fn default() -> Self {
        DatePrecision::Day
    }
}

/// One date found by the deterministic extractor.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct DetectedDate {
    pub date: String,
    pub kind: DateKind,
    pub confidence: DateConfidence,
    pub context: String,
    #[serde(default)]
    pub precision: DatePrecision,
}

/// Input for the extractor exposed to the browser.
#[derive(Deserialize, Clone, Debug)]
pub struct AnalyzeTextInput {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub today: Option<String>,
}

/// Result of deterministic date extraction.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TextAnalysis {
    pub name: String,
    pub description: String,
    pub today: String,
    pub dates: Vec<DetectedDate>,
    pub warnings: Vec<String>,
}

/// Complete preview returned to the browser: the raw date analysis and the
/// normalized metadata that will be stored.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ItemPreview {
    pub analysis: TextAnalysis,
    pub metadata: ExtractedMetadata,
}

/// Input for status calculation.
#[derive(Deserialize, Clone, Debug)]
pub struct StatusInput {
    #[serde(default)]
    pub expiration_date: Option<String>,
    #[serde(default)]
    pub date_confidence: DateConfidence,
    #[serde(default)]
    pub today: Option<String>,
    #[serde(default)]
    pub risk_days: Option<u32>,
}

/// Deterministic expiry report. `days_remaining` is negative for expired
/// items and `None` when there is no usable date.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct StatusReport {
    pub status: ExpiryStatus,
    pub label: String,
    pub days_remaining: Option<i64>,
    pub today: String,
    pub risk_days: u32,
}


/// Server response shape for one inventory item.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct InventoryItem {
    pub id: String,
    #[serde(default)]
    pub user_id: String,
    /// Nama pengguna yang menambah barang; `None` pada mode lokal.
    #[serde(default)]
    pub added_by: Option<String>,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub extracted_metadata: ExtractedMetadata,
    #[serde(default)]
    pub expiration_date: Option<String>,
    #[serde(default)]
    pub status: Option<StatusReport>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    /// Nilai taksiran barang ( Rupiah ), opsional — untuk menghitung kerugian.
    #[serde(default)]
    pub estimated_value: Option<f64>,
}

/// Satu kejadian pada inventaris bersama: siapa menambah, mengubah, atau
/// menghapus barang. Riwayat ini terlihat oleh semua akun.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ItemEvent {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub item_id: String,
    #[serde(default)]
    pub item_name: String,
    /// `added` | `updated` | `deleted`
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub actor: String,
    #[serde(default)]
    pub created_at: String,
}

/// Request body for creating or updating an item.
#[derive(Deserialize, Clone, Debug)]
pub struct ItemWrite {
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// Nilai taksiran barang ( Rupiah ), opsional.
    #[serde(default)]
    pub estimated_value: Option<f64>,
}
