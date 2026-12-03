//! Validation, conflict detection and numeric helpers shared by all solvers.

use crate::types::{Conflict, Severity, Violation};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Absolute feasibility tolerance used across the engine.
pub const EPS: f64 = 1e-9;
/// Tolerance used when deciding whether a computed value counts as integer.
pub const ROUND_EPS: f64 = 1e-7;

pub fn is_zero(v: f64) -> bool {
    v.abs() <= EPS
}

/// Cleans floating point noise (`4.000000000000001` -> `4`) without touching
/// genuinely fractional values.
pub fn tidy(v: f64) -> f64 {
    if !v.is_finite() {
        return v;
    }
    let r = v.round();
    if (v - r).abs() <= ROUND_EPS {
        r
    } else {
        (v * 1e9).round() / 1e9
    }
}

/// Maps `-0.0` to `0.0`.
///
/// An empty `f64` sum legitimately yields negative zero — it is the additive
/// identity — but it serialises as `-0` and would render as "-Rp 0" in the UI
/// and in exported JSON. `v == 0.0` is true for both zeros, so the branch
/// normalises exactly the problematic case.
pub fn pos_zero(v: f64) -> f64 {
    if v == 0.0 {
        0.0
    } else {
        v
    }
}

pub fn require_finite(v: f64, field: &str, out: &mut Vec<Violation>) -> bool {
    if v.is_finite() {
        true
    } else {
        out.push(Violation {
            code: "NOT_A_NUMBER".into(),
            field: field.to_string(),
            message: format!("{field} harus berupa angka finit."),
            severity: Severity::Error,
        });
        false
    }
}

pub fn require_positive(v: f64, field: &str, out: &mut Vec<Violation>) -> bool {
    if !require_finite(v, field, out) {
        return false;
    }
    if v > 0.0 {
        true
    } else {
        out.push(Violation {
            code: "MUST_BE_POSITIVE".into(),
            field: field.to_string(),
            message: format!("{field} harus lebih besar dari 0 (diterima: {v})."),
            severity: Severity::Error,
        });
        false
    }
}

pub fn require_non_negative(v: f64, field: &str, out: &mut Vec<Violation>) -> bool {
    if !require_finite(v, field, out) {
        return false;
    }
    if v >= 0.0 {
        true
    } else {
        out.push(Violation {
            code: "MUST_BE_NON_NEGATIVE".into(),
            field: field.to_string(),
            message: format!("{field} tidak boleh negatif (diterima: {v})."),
            severity: Severity::Error,
        });
        false
    }
}

pub fn require_non_empty(name: &str, field: &str, out: &mut Vec<Violation>) -> bool {
    if name.trim().is_empty() {
        out.push(Violation {
            code: "EMPTY_NAME".into(),
            field: field.to_string(),
            message: format!("{field} tidak boleh kosong."),
            severity: Severity::Error,
        });
        false
    } else {
        true
    }
}

pub fn has_errors(violations: &[Violation]) -> bool {
    violations.iter().any(|v| v.severity == Severity::Error)
}

/// Renders a number for humans: integers without decimals, otherwise 4 dp.
pub fn fmt_num(v: f64) -> String {
    if !v.is_finite() {
        return v.to_string();
    }
    let t = tidy(v);
    if t == t.trunc() && t.abs() < 1e15 {
        format!("{}", t as i64)
    } else {
        format!("{t:.4}")
    }
}

/// Renders a millisecond duration.
pub fn fmt_ms(v: f64) -> String {
    if v < 1.0 {
        format!("{:.3} ms", v)
    } else if v < 1000.0 {
        format!("{:.2} ms", v)
    } else {
        format!("{:.2} s", v / 1000.0)
    }
}

// ---------------------------------------------------------------------------
// Generic constraint records used by the Constraint Manager
// ---------------------------------------------------------------------------

/// A constraint expressed independently of any single solver so the Constraint
/// Manager can analyse all five problem types uniformly.
#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct ConstraintRecord {
    pub id: String,
    /// `bound`, `capacity`, `dependency`, `expression`
    pub kind: String,
    /// Variable / resource the constraint applies to.
    pub target: String,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    #[serde(default)]
    pub capacity: Option<f64>,
    #[serde(default)]
    pub demand: Option<f64>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub priority: i32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mark {
    White,
    Gray,
    Black,
}

/// Returns `Some(cycle)` when the dependency edges contain a cycle. The cycle
/// is returned as a path that repeats its first node at the end.
pub fn find_dependency_cycle(nodes: &[String], edges: &[(String, String)]) -> Option<Vec<String>> {
    let known: Vec<&str> = nodes.iter().map(|s| s.as_str()).collect();
    let mut adj: HashMap<&str, Vec<&str>> = HashMap::new();
    for n in &known {
        adj.entry(n).or_default();
    }
    for (a, b) in edges {
        let (a, b) = (a.as_str(), b.as_str());
        if known.contains(&a) && known.contains(&b) {
            adj.entry(a).or_default().push(b);
        }
    }

    fn dfs<'a>(
        u: &'a str,
        adj: &HashMap<&'a str, Vec<&'a str>>,
        mark: &mut HashMap<&'a str, Mark>,
        stack: &mut Vec<&'a str>,
    ) -> Option<Vec<String>> {
        mark.insert(u, Mark::Gray);
        stack.push(u);
        let neighbours: Vec<&str> = adj.get(u).cloned().unwrap_or_default();
        for v in neighbours {
            match mark.get(v).copied().unwrap_or(Mark::White) {
                Mark::Gray => {
                    let start = stack.iter().position(|&x| x == v).unwrap_or(0);
                    let mut cyc: Vec<String> =
                        stack[start..].iter().map(|s| s.to_string()).collect();
                    cyc.push(v.to_string());
                    return Some(cyc);
                }
                Mark::White => {
                    if let Some(c) = dfs(v, adj, mark, stack) {
                        return Some(c);
                    }
                }
                Mark::Black => {}
            }
        }
        stack.pop();
        mark.insert(u, Mark::Black);
        None
    }

    let mut mark: HashMap<&str, Mark> = known.iter().map(|n| (*n, Mark::White)).collect();
    let mut stack = Vec::new();
    for &n in &known {
        if mark.get(n).copied() == Some(Mark::White) {
            if let Some(c) = dfs(n, &adj, &mut mark, &mut stack) {
                return Some(c);
            }
        }
    }
    None
}

/// Static analysis of a generic constraint set, run before any solver so the
/// UI can explain *why* an instance would be infeasible.
pub fn detect_conflicts(records: &[ConstraintRecord]) -> Vec<Conflict> {
    let mut out: Vec<Conflict> = Vec::new();

    for r in records {
        if let (Some(lo), Some(hi)) = (r.min, r.max) {
            if lo > hi + EPS {
                out.push(Conflict {
                    code: "MIN_GREATER_THAN_MAX".into(),
                    severity: Severity::Error,
                    message: format!(
                        "Batas bawah '{}' ({lo}) lebih besar dari batas atasnya ({hi}).",
                        r.target
                    ),
                    involved: vec![r.id.clone()],
                    suggestion: format!("Perbaiki salah satu batas agar lower <= upper untuk '{}'.", r.target),
                });
            }
        }
        if let Some(c) = r.capacity {
            if c < 0.0 {
                out.push(Conflict {
                    code: "NEGATIVE_CAPACITY".into(),
                    severity: Severity::Error,
                    message: format!("Kapasitas '{}' bernilai negatif ({c}).", r.target),
                    involved: vec![r.id.clone()],
                    suggestion: "Kapasitas harus >= 0.".to_string(),
                });
            }
            if let Some(d) = r.demand {
                if d > c + EPS {
                    out.push(Conflict {
                        code: "DEMAND_EXCEEDS_CAPACITY".into(),
                        severity: Severity::Error,
                        message: format!(
                            "Permintaan ({d}) melebihi kapasitas ({c}) untuk '{}'.",
                            r.target
                        ),
                        involved: vec![r.id.clone()],
                        suggestion: format!(
                            "Tidak mungkin mengeksekusi '{}' dalam satu waktu: butuh {d} unit, tersedia {c}. Tambah kapasitas atau kurangi permintaan.",
                            r.target
                        ),
                    });
                }
            }
        }
    }

    // Aggregate: the sum of simultaneous minima must fit in the capacity.
    let mut min_by_target: HashMap<&str, f64> = HashMap::new();
    let mut capacity_by_target: HashMap<&str, f64> = HashMap::new();
    let mut ids_by_target: HashMap<&str, Vec<String>> = HashMap::new();
    for r in records {
        if r.kind == "capacity" {
            if let Some(lo) = r.min {
                *min_by_target.entry(r.target.as_str()).or_insert(0.0) += lo;
            }
            if let Some(c) = r.capacity {
                capacity_by_target.insert(r.target.as_str(), c);
            }
            ids_by_target
                .entry(r.target.as_str())
                .or_default()
                .push(r.id.clone());
        }
    }
    for (target, required) in &min_by_target {
        if let Some(cap) = capacity_by_target.get(target) {
            if *required > *cap + EPS {
                out.push(Conflict {
                    code: "AGGREGATE_OVER_CAPACITY".into(),
                    severity: Severity::Error,
                    message: format!(
                        "Total minimum bersamaan '{target}' ({required}) melebihi kapasitasnya ({cap})."
                    ),
                    involved: ids_by_target.get(target).cloned().unwrap_or_default(),
                    suggestion: format!(
                        "Kurangi jumlah kebutuhan bersamaan pada '{target}' atau tambah kapasitas."
                    ),
                });
            }
        }
    }

    // Dependency analysis: unknown references, then cycles.
    let all_ids: Vec<String> = records.iter().map(|r| r.id.clone()).collect();
    let mut edges: Vec<(String, String)> = Vec::new();
    for r in records {
        for d in &r.depends_on {
            if all_ids.iter().any(|x| x == d) {
                edges.push((r.id.clone(), d.clone()));
            } else {
                out.push(Conflict {
                    code: "UNKNOWN_DEPENDENCY".into(),
                    severity: Severity::Error,
                    message: format!("'{}' merujuk dependensi '{}' yang tidak ada.", r.id, d),
                    involved: vec![r.id.clone(), d.clone()],
                    suggestion: "Tambahkan entri yang dimaksud atau hapus referensi tersebut.".to_string(),
                });
            }
        }
    }
    if let Some(cycle) = find_dependency_cycle(&all_ids, &edges) {
        out.push(Conflict {
            code: "DEPENDENCY_CYCLE".into(),
            severity: Severity::Error,
            message: format!("Siklik dependensi terdeteksi: {}.", cycle.join(" -> ")),
            involved: cycle.clone(),
            suggestion:
                "Pecah salah satu kaitan dependensi. Penjadwalan membutuhkan graf acyclik (DAG)."
                    .to_string(),
        });
    }

    // Ranged conflict: one target pinned low by one record and high by another.
    let mut ranges: HashMap<&str, (f64, f64, Vec<String>)> = HashMap::new();
    for r in records {
        if r.kind == "bound" {
            let e = ranges
                .entry(r.target.as_str())
                .or_insert((f64::NEG_INFINITY, f64::INFINITY, Vec::new()));
            if let Some(lo) = r.min {
                if lo > e.0 {
                    e.0 = lo;
                }
            }
            if let Some(hi) = r.max {
                if hi < e.1 {
                    e.1 = hi;
                }
            }
            e.2.push(r.id.clone());
        }
    }
    for (target, (lo, hi, ids)) in ranges {
        if lo > hi + EPS {
            out.push(Conflict {
                code: "RANGE_CONFLICT".into(),
                severity: Severity::Error,
                message: format!(
                    "Persyaratan pada '{target}' saling bertabrakan: butuh minimal {lo} namun maksimal {hi}."
                ),
                involved: ids,
                suggestion: format!("Longgarkan salah satu batas pada '{target}' agar himpunannya tidak kosong."),
            });
        }
    }

    out
}

impl std::fmt::Display for Severity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Severity::Error => write!(f, "error"),
            Severity::Warning => write!(f, "warning"),
            Severity::Info => write!(f, "info"),
        }
    }
}
