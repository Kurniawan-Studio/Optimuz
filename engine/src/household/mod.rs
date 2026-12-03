//! Household food & budget optimization engine.
//!
//! This is the computational core of OPTIMUS: it turns a household profile,
//! a stock list, an editable meal dataset and a grocery budget into a
//! consumption plan, a purchase list, a waste-risk estimate and a verifiable
//! explanation of every decision.
//!
//! Modules:
//! * [`date`]   — ISO date arithmetic, no external crate,
//! * [`fefo`]   — first-expiry-first-out stock allocation,
//! * [`plan`]   — consumption planner (greedy + local search),
//! * [`purchase`] — budget-constrained purchase optimizer (linear program),
//! * [`optimize`] — pipeline, validation, analysis and explanation.

pub mod date;
pub mod fefo;
pub mod optimize;
pub mod plan;
pub mod purchase;
pub mod types;

pub use optimize::{analyze, optimize, sensitivity};
