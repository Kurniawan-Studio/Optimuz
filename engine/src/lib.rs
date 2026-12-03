//! OPTIMUS computational engine.
//!
//! Pure Rust optimisation solvers exposed to JavaScript through `wasm-bindgen`.
//! The `cargo test` suite runs natively against the same code the browser runs,
//! so logic verification does not depend on a browser being available.

pub mod household;
pub mod solvers;
pub mod types;
pub mod util;

/// Engine identity reported to the frontend.
pub fn engine_info() -> types::EngineInfo {
    types::EngineInfo {
        name: "OPTIMUS Engine".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        schema: types::SCHEMA.to_string(),
        solvers: vec![
            "household_optimize".to_string(),
            "household_analyze".to_string(),
            "household_sensitivity".to_string(),
            "linear_program".to_string(),
        ],
    }
}

// ---------------------------------------------------------------------------
// JavaScript boundary
// ---------------------------------------------------------------------------
//
// Everything below is compiled only for `wasm32`. Each entry point follows the
// same pattern: deserialize the typed input, run the pure-Rust solver, and
// serialize the typed envelope back. A deserialization failure never panics —
// it produces the same envelope shape the UI already knows how to render, so a
// malformed request surfaces as a validation error rather than a crash.

#[cfg(target_arch = "wasm32")]
mod wasm_api {
    use crate::household;
    use crate::types::{EngineInfo, Severity, SolveEnvelope, SolveStatus, Violation, SCHEMA};
    use wasm_bindgen::prelude::*;

    /// Builds an `Invalid` envelope used whenever the JS payload itself is
    /// malformed, so the frontend can render it through the normal path.
    fn malformed(solver: &'static str, err: impl std::fmt::Display) -> JsValue {
        let mut env: SolveEnvelope<serde_json::Value> = SolveEnvelope::base(
            solver,
            crate::types::Sense::Maximize,
            crate::types::AlgorithmInfo {
                id: "none".into(),
                name: "Tidak ada".into(),
                description: "Solver tidak dijalankan karena payload masukan tidak valid.".into(),
                complexity: "-".into(),
                guarantees: "-".into(),
            },
        );
        env.violations.push(Violation {
            code: "MALFORMED_INPUT".into(),
            field: String::new(),
            message: format!("Payload masukan tidak dapat dibaca: {err}"),
            severity: Severity::Error,
        });
        let env = env.finish(
            SolveStatus::Invalid,
            "Payload masukan tidak valid.",
            "Engine menerima data yang tidak sesuai dengan skema. Periksa struktur input pada halaman Problem Builder lalu jalankan ulang.",
        );
        to_js(&env)
    }

    fn to_js<T: serde::Serialize>(value: &T) -> JsValue {
        match serde_wasm_bindgen::to_value(value) {
            Ok(v) => v,
            Err(e) => JsValue::from_str(&format!("Gagal mengserialisasi hasil engine: {e}")),
        }
    }

    fn from_js<T: serde::de::DeserializeOwned>(value: &JsValue) -> Result<T, String> {
        serde_wasm_bindgen::from_value(value.clone()).map_err(|e| e.to_string())
    }

    /// Installs a panic hook so a genuine engine bug shows its message in the
    /// browser console instead of a bare `unreachable` trap.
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
            log_error(&format!("[OPTIMUS engine panic] {msg}"));
        }));
    }

    /// Writes to `console.error` using only `js_sys`, so no extra crate is
    /// pulled into the WASM bundle.
    fn log_error(msg: &str) {
        use wasm_bindgen::JsCast;
        let global = js_sys::global();
        if let Ok(console) = js_sys::Reflect::get(&global, &JsValue::from_str("console")) {
            if let Ok(func) = js_sys::Reflect::get(&console, &JsValue::from_str("error")) {
                if let Ok(f) = func.dyn_into::<js_sys::Function>() {
                    let _ = f.call1(&console, &JsValue::from_str(msg));
                }
            }
        }
        let _ = js_sys::Reflect::set(
            &global,
            &JsValue::from_str("__optimusPanic"),
            &JsValue::from_str(msg),
        );
    }

    #[wasm_bindgen]
    pub fn engine_info() -> JsValue {
        let info: EngineInfo = crate::engine_info();
        to_js(&info)
    }

    #[wasm_bindgen]
    pub fn engine_schema() -> String {
        SCHEMA.to_string()
    }

    /// Runs the full household optimization pipeline.
    #[wasm_bindgen]
    pub fn household_optimize(input: JsValue) -> JsValue {
        match from_js::<household::types::HouseholdInput>(&input) {
            Ok(v) => to_js(&household::optimize(&v)),
            Err(e) => malformed("household_optimize", e),
        }
    }

    /// Inventory-only analysis: value, expiry priority, low stock.
    #[wasm_bindgen]
    pub fn household_analyze(input: JsValue) -> JsValue {
        match from_js::<household::types::HouseholdInput>(&input) {
            Ok(v) => to_js(&household::analyze(&v)),
            Err(e) => malformed("household_analyze", e),
        }
    }

    /// Budget sensitivity sweep: full re-solves at several budget levels.
    #[wasm_bindgen]
    pub fn household_sensitivity(input: JsValue) -> JsValue {
        match from_js::<household::types::SensitivityInput>(&input) {
            Ok(v) => to_js(&household::sensitivity(&v)),
            Err(e) => malformed("household_sensitivity", e),
        }
    }

    /// Generic linear program, exposed so the report can show the raw LP the
    /// purchase optimizer solved.
    #[wasm_bindgen]
    pub fn solve_linear_program(input: JsValue) -> JsValue {
        match from_js::<crate::solvers::lp::ResourceAllocationInput>(&input) {
            Ok(v) => to_js(&crate::solvers::lp::solve(v)),
            Err(e) => malformed("linear_program", e),
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_api::*;
