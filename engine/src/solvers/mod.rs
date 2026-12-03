//! Lower-level optimization primitives.
//!
//! [`lp`] is the generic linear-programming core (two-phase simplex) that the
//! household purchase optimizer builds on. It is kept as its own module so the
//! simplex can be tested in isolation from the domain pipeline.

pub mod lp;
