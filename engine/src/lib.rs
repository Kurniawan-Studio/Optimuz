//! OPTIMUS core engine.
//!
//! Deterministic inventory logic shared by the Axum server and the browser
//! WebAssembly module. Every piece of metadata is derived from the user's own
//! words by this crate: no model, network call, or API key is involved.

pub mod date;
pub mod inventory;
pub mod text;

use inventory::extract::analyze_text;
use inventory::types::{
    AnalyzeTextInput, ItemPreview, StatusInput, StatusReport, TextAnalysis,
};

/// Engine identity reported to the frontend and the server.
#[derive(serde::Serialize)]
pub struct EngineInfo {
    pub name: &'static str,
    pub version: &'static str,
    pub schema: &'static str,
    pub solvers: [&'static str; 3],
}

pub fn engine_info() -> EngineInfo {
    EngineInfo {
        name: "OPTIMUS Core",
        version: env!("CARGO_PKG_VERSION"),
        schema: "optimus.inventory.v1",
        solvers: ["inventory_extract", "inventory_status", "inventory_preview"],
    }
}

/// Deterministic date extraction, callable from tests and the server.
pub fn extract_dates(input: &AnalyzeTextInput) -> TextAnalysis {
    analyze_text(input)
}

/// Deterministic status, callable from tests and the server.
pub fn item_status(input: &StatusInput) -> StatusReport {
    inventory::evaluate(input)
}

/// Full deterministic analysis: dates plus normalized metadata.
pub fn preview_item(input: &AnalyzeTextInput) -> ItemPreview {
    let analysis = analyze_text(input);
    let metadata = inventory::normalize::local_metadata(input, &analysis);
    ItemPreview { analysis, metadata }
}

// ---------------------------------------------------------------------------
// WebAssembly boundary
// ---------------------------------------------------------------------------

#[cfg(target_arch = "wasm32")]
mod wasm_api {
    use super::{extract_dates, item_status, preview_item};
    use crate::inventory::types::{AnalyzeTextInput, StatusInput};
    use wasm_bindgen::prelude::*;

    fn to_js<T: serde::Serialize>(value: &T) -> JsValue {
        match serde_wasm_bindgen::to_value(value) {
            Ok(v) => v,
            Err(e) => JsValue::from_str(&format!("Gagal menserialisasi hasil engine: {e}")),
        }
    }

    fn from_js<T: serde::de::DeserializeOwned>(value: &JsValue) -> Result<T, String> {
        serde_wasm_bindgen::from_value(value.clone()).map_err(|e| e.to_string())
    }

    #[wasm_bindgen(start)]
    pub fn auto_init() {
        std::panic::set_hook(Box::new(|info| {
            let msg = if let Some(s) = info.payload().downcast_ref::<&str>() {
                s.to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "panic tanpa pesan".to_string()
            };
            let _ = js_sys::Reflect::set(
                &js_sys::global(),
                &JsValue::from_str("__optimusPanic"),
                &JsValue::from_str(&format!("[OPTIMUS panic] {msg}")),
            );
        }));
    }

    #[wasm_bindgen]
    pub fn engine_info() -> JsValue {
        to_js(&crate::engine_info())
    }

    #[wasm_bindgen]
    pub fn engine_schema() -> String {
        "optimus.inventory.v1".to_string()
    }

    /// Extracts dates from a draft description for the live preview.
    #[wasm_bindgen]
    pub fn inventory_extract(input: JsValue) -> JsValue {
        match from_js::<AnalyzeTextInput>(&input) {
            Ok(v) => to_js(&extract_dates(&v)),
            Err(e) => JsValue::from_str(&format!("Masukan tidak valid: {e}")),
        }
    }

    /// Extracts dates and metadata for the live draft preview.
    #[wasm_bindgen]
    pub fn inventory_preview(input: JsValue) -> JsValue {
        match from_js::<AnalyzeTextInput>(&input) {
            Ok(v) => to_js(&preview_item(&v)),
            Err(e) => JsValue::from_str(&format!("Masukan tidak valid: {e}")),
        }
    }

    /// Recomputes expiry status from an ISO date and today.
    #[wasm_bindgen]
    pub fn inventory_status(input: JsValue) -> JsValue {
        match from_js::<StatusInput>(&input) {
            Ok(v) => to_js(&item_status(&v)),
            Err(e) => JsValue::from_str(&format!("Masukan tidak valid: {e}")),
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_api::*;

#[cfg(test)]
mod tests {
    use super::*;
    use inventory::types::{AnalyzeTextInput, DateConfidence, ExpiryStatus, StatusInput};

    #[test]
    fn engine_identity_is_inventory_only() {
        let info = engine_info();
        assert_eq!(info.schema, "optimus.inventory.v1");
        assert!(info.solvers.contains(&"inventory_extract"));
        assert!(info.solvers.contains(&"inventory_preview"));
    }

    #[test]
    fn public_wrappers_delegate_to_core() {
        let extracted = extract_dates(&AnalyzeTextInput {
            name: "Milk".into(),
            description: "expires 2026-12-12".into(),
            today: Some("2026-12-04".into()),
        });
        assert_eq!(extracted.dates[0].date, "2026-12-12");

        let status = item_status(&StatusInput {
            expiration_date: Some("2026-12-01".into()),
            date_confidence: DateConfidence::Confirmed,
            today: Some("2026-12-04".into()),
            risk_days: None,
        });
        assert_eq!(status.status, ExpiryStatus::Expired);

        let preview = preview_item(&AnalyzeTextInput {
            name: "Susu".into(),
            description: "2 liter, kedaluwarsa 12 Desember 2026, di kulkas".into(),
            today: Some("2026-12-04".into()),
        });
        assert_eq!(preview.metadata.expiration_date.as_deref(), Some("2026-12-12"));
        assert_eq!(preview.metadata.quantity, Some(2.0));
        assert_eq!(preview.analysis.dates[0].date, "2026-12-12");
    }
}
