//! Shared, typed data contracts between the Rust engine and JavaScript.
//!
//! Every payload that crosses the WASM boundary is described here with `serde`
//! so the shape is explicit, serializable and testable on both sides.

use serde::{Deserialize, Serialize};

/// Schema tag stamped on every engine response. Bump on breaking changes.
pub const SCHEMA: &str = "optimus.solve.v1";

/// Static description of the engine handed to the frontend at startup.
#[derive(Serialize, Clone, Debug)]
pub struct EngineInfo {
    pub name: String,
    pub version: String,
    pub schema: String,
    pub solvers: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Sense {
    Maximize,
    Minimize,
}

impl Sense {
    pub fn label(&self) -> &'static str {
        match self {
            Sense::Maximize => "Maksimumkan",
            Sense::Minimize => "Minimumkan",
        }
    }
}

/// Outcome of a solve. `Optimal` is only ever used when the executed algorithm
/// actually proves optimality for that instance.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum SolveStatus {
    /// Algorithm proved this solution optimal for the given instance.
    Optimal,
    /// A valid solution was produced but optimality is not proven.
    Feasible,
    /// The instance has no solution.
    Infeasible,
    /// The objective can be improved without bound.
    Unbounded,
    /// The input failed validation before any computation.
    Invalid,
    /// An internal failure occurred.
    Error,
}

impl SolveStatus {
    pub fn is_success(&self) -> bool {
        matches!(self, SolveStatus::Optimal | SolveStatus::Feasible)
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct Violation {
    /// Stable machine readable code, e.g. `NEGATIVE_CAPACITY`.
    pub code: String,
    /// Dotted path of the offending field, e.g. `variables[2].upper`.
    pub field: String,
    pub message: String,
    pub severity: Severity,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Error,
    Warning,
    Info,
}

#[derive(Serialize, Clone, Debug)]
pub struct Conflict {
    pub code: String,
    pub severity: Severity,
    pub message: String,
    /// The constraint / variable ids that participate in the conflict.
    pub involved: Vec<String>,
    /// Actionable explanation of how to resolve it.
    pub suggestion: String,
}

/// Description of the algorithm that actually ran.
#[derive(Serialize, Clone, Debug)]
pub struct AlgorithmInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub complexity: String,
    /// What this implementation does and does not guarantee.
    pub guarantees: String,
}

/// Runtime measurements taken while the algorithm executed.
#[derive(Serialize, Clone, Debug, Default)]
pub struct Stats {
    /// Wall clock milliseconds spent inside the solver.
    pub time_ms: f64,
    /// Pivot / iteration / augmentation count.
    pub iterations: u64,
    /// Nodes, cells or decisions explored (solver specific).
    pub explored: u64,
    /// Size of the normalized input handed to the solver.
    pub input_size: u64,
    /// Steps actually pushed to the visualizer.
    pub steps_recorded: usize,
    /// Steps the algorithm produced before truncation.
    pub steps_total: usize,
}

/// One visualizable moment of an algorithm run.
#[derive(Serialize, Clone, Debug)]
pub struct Step {
    pub index: usize,
    /// Coarse grouping used by the visualizer to pick a scene.
    pub phase: String,
    pub title: String,
    pub detail: String,
    /// Solver-specific structured payload for the visualizer.
    pub data: serde_json::Value,
}

/// Hard cap so a huge run never floods the browser.
pub const MAX_STEPS: usize = 400;

/// Collects steps while enforcing [`MAX_STEPS`] and tracking the true total.
#[derive(Default, Debug)]
pub struct StepLog {
    pub steps: Vec<Step>,
    pub total: usize,
}

impl StepLog {
    pub fn push(&mut self, phase: &str, title: &str, detail: &str, data: serde_json::Value) {
        self.total += 1;
        if self.steps.len() < MAX_STEPS {
            self.steps.push(Step {
                index: self.steps.len(),
                phase: phase.to_string(),
                title: title.to_string(),
                detail: detail.to_string(),
                data,
            });
        }
    }
}

/// Uniform envelope returned by every solver.
#[derive(Serialize, Clone, Debug)]
pub struct SolveEnvelope<T: Serialize> {
    pub schema: &'static str,
    pub solver: &'static str,
    pub status: SolveStatus,
    pub feasible: bool,
    pub optimal: bool,
    pub objective: Option<f64>,
    pub sense: Sense,
    /// Human readable one line result.
    pub message: String,
    /// Longer explanation of what happened, including infeasibility reasons.
    pub explanation: String,
    pub algorithm: AlgorithmInfo,
    pub stats: Stats,
    pub steps: Vec<Step>,
    pub violations: Vec<Violation>,
    pub conflicts: Vec<Conflict>,
    pub solution: Option<T>,
}

impl<T: Serialize> SolveEnvelope<T> {
    pub fn base(solver: &'static str, sense: Sense, algorithm: AlgorithmInfo) -> Self {
        SolveEnvelope {
            schema: SCHEMA,
            solver,
            status: SolveStatus::Error,
            feasible: false,
            optimal: false,
            objective: None,
            sense,
            message: String::new(),
            explanation: String::new(),
            algorithm,
            stats: Stats::default(),
            steps: Vec::new(),
            violations: Vec::new(),
            conflicts: Vec::new(),
            solution: None,
        }
    }

    pub fn finish(mut self, status: SolveStatus, message: &str, explanation: &str) -> Self {
        self.status = status;
        self.feasible = status.is_success();
        self.optimal = status == SolveStatus::Optimal;
        self.message = message.to_string();
        self.explanation = explanation.to_string();
        self
    }

    pub fn with_steps(mut self, log: StepLog) -> Self {
        self.stats.steps_recorded = log.steps.len();
        self.stats.steps_total = log.total;
        self.steps = log.steps;
        self
    }

    /// Attaches the computed solution. Kept separate from [`Self::finish`] so
    /// call sites always set the status explicitly and never ship a solution
    /// under an accidental default.
    pub fn with_solution(mut self, solution: T) -> Self {
        self.solution = Some(solution);
        self
    }
}

/// Options shared by every solver request.
#[derive(Deserialize, Clone, Debug, Default)]
pub struct SolveOptions {
    /// Cap on how many iterations are allowed before stopping early.
    #[serde(default)]
    pub max_iterations: Option<u64>,
    /// Record visualizer steps (false = faster pure compute).
    #[serde(default = "default_true")]
    pub record_steps: bool,
    /// Deterministic seed for any randomized/heuristic restarts.
    #[serde(default = "default_seed")]
    pub seed: u64,
}

pub fn default_true() -> bool {
    true
}
pub fn default_seed() -> u64 {
    42
}

/// Milliseconds of wall clock time, measured natively on each target.
pub fn now_ms() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        js_sys::Date::now()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::time::Instant;
        // Lazily anchored monotonic clock; saturating millisecond delta.
        thread_local! {
            static ORIGIN: Instant = Instant::now();
        }
        ORIGIN.with(|o| o.elapsed().as_secs_f64() * 1000.0)
    }
}

/// RAII timer used by every solver.
pub struct Timer {
    start: f64,
}

impl Timer {
    pub fn start() -> Self {
        Timer { start: now_ms() }
    }
    pub fn elapsed(&self) -> f64 {
        (now_ms() - self.start).max(0.0)
    }
}
