//! Universal inventory domain: text extraction, metadata normalization and
//! deterministic expiry status. No food-specific schema and no invented data.

pub mod extract;
pub mod lexicon;
pub mod normalize;
pub mod quantity;
pub mod status;
pub mod types;

pub use extract::{
    ambiguous_dates, analyze_text, earliest_purchase, first_expiration, latest_warranty,
};
pub use normalize::{analyze_item, local_metadata, normalize_metadata, quantity_label};
pub use status::{evaluate, status_for, DEFAULT_RISK_DAYS};
pub use types::*;
