//! Universal inventory domain: text extraction, metadata normalization and
//! deterministic expiry status. No food-specific schema and no invented data.

pub mod extract;
pub mod normalize;
pub mod status;
pub mod types;

pub use extract::{analyze_text, ambiguous_dates, first_expiration};
pub use normalize::{local_metadata, normalize_metadata};
pub use status::{evaluate, status_for, DEFAULT_RISK_DAYS};
pub use types::*;
