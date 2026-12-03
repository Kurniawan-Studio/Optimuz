//! Grocery purchase optimizer.
//!
//! Once the consumption plan is fixed, every ingredient has a deficit:
//! `required - covered_by_stock`. The optimizer decides how much of each
//! deficit to fund inside the household's budget.
//!
//! The problem is expressed as a linear program and handed to the same
//! two-phase simplex that already backs the engine:
//!
//! ```text
//! minimize   Σ price_i·buy_i  +  Σ penalty_i·uncovered_i
//! subject to buy_i + uncovered_i  ≥  deficit_i      (coverage)
//!            Σ price_i·buy_i      ≤  budget         (budget)
//!            0 ≤ buy_i ≤ deficit_i ,  uncovered_i ≥ 0
//! ```
//!
//! `penalty_i = price_i·(1 + β·dependents_i)` prices the disruption of leaving
//! an ingredient uncovered: staples that many planned servings depend on cost
//! more to drop, so they are funded first when money is tight. The formula and
//! its inputs are surfaced verbatim in the report so the household can check
//! the arithmetic.
//!
//! The LP is always feasible (`buy = 0` satisfies every row), so a failure here
//! is an engine fault rather than an unsolvable household problem.

use super::fefo::unit_is_discrete;
use super::types::*;
use crate::solvers::lp::{self, RaConstraint, RaVariable, ResourceAllocationInput};
use crate::types::{Sense, SolveStatus, SolveOptions};
use std::collections::BTreeMap;

const EPS: f64 = 1e-7;

/// One ingredient deficit handed to the optimizer.
pub struct Deficit {
    pub ingredient_id: String,
    pub name: String,
    pub unit: String,
    pub required: f64,
    pub from_stock: f64,
    pub qty: f64,
    pub price_idr: f64,
    /// Number of planned servings that depend on this ingredient.
    pub dependents: u32,
}

/// Result of the purchase stage.
pub struct PurchaseOutcome {
    pub purchases: Vec<PurchaseLine>,
    pub rejected: Vec<RejectedLine>,
    pub requirements: Vec<RequirementLine>,
    pub budget: BudgetReport,
    pub lp_lower_bound: Option<f64>,
    pub integrality_gap: f64,
    pub status: SolveStatus,
    pub message: String,
    pub notes: Vec<Note>,
    /// LP diagnostics surfaced in the report.
    pub lp_iterations: u64,
    pub budget_shadow_price: f64,
    pub budget_binding: bool,
}

/// Penalty charged for leaving one unit of `d` uncovered.
fn penalty_of(d: &Deficit, beta: f64) -> f64 {
    d.price_idr * (1.0 + beta * d.dependents as f64)
}

/// Runs the purchase optimization.
///
/// `budget` is the amount available for this period's purchases.
pub fn optimize_purchases(
    deficits: &[Deficit],
    budget: f64,
    beta: f64,
    options: &SolveOptions,
) -> PurchaseOutcome {
    let mut purchases: Vec<PurchaseLine> = Vec::new();
    let mut rejected: Vec<RejectedLine> = Vec::new();
    let mut requirements: Vec<RequirementLine> = Vec::new();
    let mut notes: Vec<Note> = Vec::new();

    // Ingredients that are required but fully covered need no purchase.
    for d in deficits.iter().filter(|d| d.qty <= EPS) {
        requirements.push(RequirementLine {
            ingredient_id: d.ingredient_id.clone(),
            name: d.name.clone(),
            unit: d.unit.clone(),
            required: d.required,
            from_stock: d.from_stock,
            deficit: 0.0,
            covered_pct: if d.required > EPS {
                (d.from_stock / d.required).min(1.0)
            } else {
                1.0
            },
            dependents: d.dependents,
        });
    }

    // Zero-price ingredients are free: buying the full deficit costs nothing,
    // so they are settled before the LP is built. Leaving them uncovered would
    // otherwise look "free" to the objective and be wrongly dropped.
    let mut priced: Vec<&Deficit> = Vec::new();
    for d in deficits.iter().filter(|d| d.qty > EPS) {
        if d.price_idr <= 0.0 {
            purchases.push(PurchaseLine {
                ingredient_id: d.ingredient_id.clone(),
                name: d.name.clone(),
                unit: d.unit.clone(),
                qty: d.qty,
                unit_price_idr: 0.0,
                cost_idr: 0.0,
                penalty_idr: 0.0,
                priority: 0.0,
                reason: "Tidak tercatat harganya sebagai biaya — dibeli penuh karena defisit harus tertutup.".into(),
            });
            requirements.push(RequirementLine {
                ingredient_id: d.ingredient_id.clone(),
                name: d.name.clone(),
                unit: d.unit.clone(),
                required: d.required,
                from_stock: d.from_stock,
                deficit: d.qty,
                covered_pct: if d.required > EPS {
                    (d.from_stock / d.required).min(1.0)
                } else {
                    1.0
                },
                dependents: d.dependents,
            });
            continue;
        }
        priced.push(d);
    }

    if priced.is_empty() {
        let full: f64 = purchases.iter().map(|p| p.cost_idr).sum();
        let planned = full;
        return PurchaseOutcome {
            purchases,
            rejected,
            requirements,
            budget: BudgetReport {
                budget_idr: budget,
                planned_cost_idr: planned,
                utilization: if budget > EPS {
                    (planned / budget).min(1.0)
                } else if planned <= EPS {
                    0.0
                    } else {
                    1.0
                },
                headroom_idr: (budget - planned).max(0.0),
                full_coverage_cost_idr: full,
                shortfall_idr: (full - planned).max(0.0),
                budget_shadow_price: 0.0,
                binding: false,
            },
            lp_lower_bound: None,
            integrality_gap: 0.0,
            status: SolveStatus::Optimal,
            message: "Tidak ada bahan yang perlu dibeli.".into(),
            notes,
            lp_iterations: 0,
            budget_shadow_price: 0.0,
            budget_binding: false,
        };
    }

    // ---- build the LP ----------------------------------------------------
    let n = priced.len();
    let mut variables: Vec<RaVariable> = Vec::with_capacity(2 * n);
    let mut objective: Vec<f64> = Vec::with_capacity(2 * n);
    let mut index: BTreeMap<&str, usize> = BTreeMap::new();

    for (i, d) in priced.iter().enumerate() {
        index.insert(d.ingredient_id.as_str(), i);
        variables.push(RaVariable {
            id: format!("buy:{}", d.ingredient_id),
            name: format!("Beli {}", d.name),
            lower: Some(0.0),
            upper: Some(d.qty),
        });
        objective.push(d.price_idr);
    }
    for d in priced.iter() {
        variables.push(RaVariable {
            id: format!("unc:{}", d.ingredient_id),
            name: format!("Tanpa {}", d.name),
            lower: Some(0.0),
            upper: None,
        });
        objective.push(penalty_of(d, beta));
    }

    let mut constraints: Vec<RaConstraint> = Vec::with_capacity(n + 1);
    for (i, d) in priced.iter().enumerate() {
        let mut coeffs = vec![0.0; 2 * n];
        coeffs[i] = 1.0;
        coeffs[n + i] = 1.0;
        constraints.push(RaConstraint {
            id: format!("cov:{}", d.ingredient_id),
            name: format!("Cakupan {}", d.name),
            coeffs,
            op: ">=".into(),
            rhs: d.qty,
            priority: 0,
            enabled: true,
        });
    }
    let mut budget_coeffs = vec![0.0; 2 * n];
    for (i, d) in priced.iter().enumerate() {
        budget_coeffs[i] = d.price_idr;
    }
    constraints.push(RaConstraint {
        id: "budget".into(),
        name: "Anggaran belanja".into(),
        coeffs: budget_coeffs,
        op: "<=".into(),
        rhs: budget,
        priority: 0,
        enabled: true,
    });

    let input = ResourceAllocationInput {
        variables,
        objective,
        sense: Sense::Minimize,
        constraints,
        options: options.clone(),
    };

    let env = lp::solve(input);
    if !env.status.is_success() {
        return PurchaseOutcome {
            purchases,
            rejected,
            requirements,
            budget: BudgetReport {
                budget_idr: budget,
                planned_cost_idr: 0.0,
                utilization: 0.0,
                headroom_idr: budget.max(0.0),
                full_coverage_cost_idr: 0.0,
                shortfall_idr: 0.0,
                budget_shadow_price: 0.0,
                binding: false,
            },
            lp_lower_bound: None,
            integrality_gap: 0.0,
            status: env.status,
            message: env.message.clone(),
            notes,
            lp_iterations: env.stats.iterations,
            budget_shadow_price: 0.0,
            budget_binding: false,
        };
    }

    let solution = env.solution.clone().expect("successful LP returns a solution");
    let value_of = |id: &str| -> f64 {
        solution
            .values
            .iter()
            .find(|v| v.id == id)
            .map(|v| v.value)
            .unwrap_or(0.0)
    };

    let lp_bound = env.objective.unwrap_or(0.0);

    // ---- read the budget row --------------------------------------------
    let budget_row = solution.constraints.iter().find(|c| c.id == "budget");
    // The shadow price is d(objective)/d(rhs). For a minimisation program a
    // `<=` row relaxes as its right-hand side grows, so the raw dual is
    // non-positive; the household-facing figure is its magnitude: how much
    // less disruption one extra rupiah of budget buys.
    let (shadow_raw, budget_binding) = match budget_row {
        Some(r) => (r.shadow_price, r.slack.abs() <= EPS * 10.0 || !r.satisfied),
        None => (0.0, false),
    };
    let shadow_price = (-shadow_raw).max(0.0);

    // ---- repair to whole units ------------------------------------------
    let mut planned_cost = 0.0;
    let mut final_objective = 0.0;
    let mut fractional: Option<(usize, f64, f64)> = None; // (index, raw, price)

    let mut buys: Vec<(usize, f64)> = Vec::with_capacity(n); // (deficit index, qty)
    for (i, d) in priced.iter().enumerate() {
        let raw = value_of(&format!("buy:{}", d.ingredient_id)).clamp(0.0, d.qty);
        buys.push((i, raw));
        if unit_is_discrete(&d.unit) && (raw - raw.floor()) > EPS {
            fractional = Some((i, raw, d.price_idr));
        }
    }

    // Flooring a partially funded discrete purchase can never break the budget.
    if let Some((i, raw, _)) = fractional {
        buys[i].1 = raw.floor();
    }

    for (i, &(_, qty)) in buys.iter().enumerate() {
        let d = priced[i];
        planned_cost += qty * d.price_idr;
    }

    // Try to restore the floored unit when the budget still allows it.
    if let Some((i, raw, _)) = fractional {
        let d = priced[i];
        let extra = (raw.ceil() - raw.floor()) * d.price_idr;
        if planned_cost + extra <= budget + EPS && raw.ceil() <= d.qty + EPS {
            buys[i].1 = raw.ceil();
            planned_cost += extra;
        }
    }

    // ---- assemble the outcome -------------------------------------------
    for &(def_idx, qty) in &buys {
        let d = priced[def_idx];
        let penalty = penalty_of(d, beta);
        let unfunded = (d.qty - qty).max(0.0);
        final_objective += qty * d.price_idr + unfunded * penalty;

        requirements.push(RequirementLine {
            ingredient_id: d.ingredient_id.clone(),
            name: d.name.clone(),
            unit: d.unit.clone(),
            required: d.required,
            from_stock: d.from_stock,
            deficit: d.qty,
            covered_pct: if d.required > EPS {
                (d.from_stock / d.required).min(1.0)
            } else {
                1.0
            },
            dependents: d.dependents,
        });

        if qty > EPS {
            let priority = penalty / d.price_idr;
            let reason = if unfunded <= EPS {
                format!(
                    "Defisit {:.4} {} tertutup penuh. Prioritas pendanaan {:.2} = penalty {:.0} / harga {:.0}.",
                    d.qty, d.unit, priority, penalty, d.price_idr
                )
            } else {
                format!(
                    "Didanai {:.4} dari {:.4} {} (Rp {:.0}). Sisa {:.4} tidak terjangkau anggaran.",
                    qty, d.qty, d.unit, qty * d.price_idr, unfunded
                )
            };
            purchases.push(PurchaseLine {
                ingredient_id: d.ingredient_id.clone(),
                name: d.name.clone(),
                unit: d.unit.clone(),
                qty,
                unit_price_idr: d.price_idr,
                cost_idr: qty * d.price_idr,
                penalty_idr: penalty,
                priority,
                reason,
            });
        }

        if unfunded > EPS {
            rejected.push(RejectedLine {
                ingredient_id: d.ingredient_id.clone(),
                name: d.name.clone(),
                unit: d.unit.clone(),
                unfunded_qty: unfunded,
                cost_idr: unfunded * d.price_idr,
                priority: penalty / d.price_idr,
                reason: format!(
                    "Anggaran menyisihkan bahan ini lebih dulu karena rasio prioritas {:.2} lebih rendah dari bahan lain.",
                    penalty / d.price_idr
                ),
            });
        }
    }

    purchases.sort_by(|a, b| {
        b.priority
            .partial_cmp(&a.priority)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    rejected.sort_by(|a, b| {
        b.priority
            .partial_cmp(&a.priority)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    requirements.sort_by(|a, b| b.required.partial_cmp(&a.required).unwrap_or(std::cmp::Ordering::Equal));

    let full_coverage: f64 = priced.iter().map(|d| d.qty * d.price_idr).sum();
    let gap = if lp_bound.abs() > EPS {
        ((final_objective - lp_bound) / lp_bound.abs()).max(0.0)
    } else {
        0.0
    };

    let utilization = if budget > EPS {
        (planned_cost / budget).min(1.0)
    } else if planned_cost <= EPS {
        0.0
    } else {
        1.0
    };

    // ---- explanation -----------------------------------------------------
    if budget_binding {
        notes.push(Note {
            code: "BUDGET_BINDING".into(),
            title: "Anggaran menjadi batas utama".into(),
            detail: format!(
                "Seluruh anggaran Rp {:.0} terpakai. Setiap tambahan Rp 1.000 mengurangi gangguan rencana senilai sekitar Rp {:.2}.",
                budget,
                shadow_price.max(0.0) * 1000.0
            ),
            kind: "constraint".into(),
            severity: "info".into(),
            refs: vec!["budget".into()],
        });
    } else {
        notes.push(Note {
            code: "BUDGET_HEADROOM".into(),
            title: "Anggaran belum menjadi batas".into(),
            detail: format!(
                "Tersisa Rp {:.0} dari anggaran Rp {:.0}. Defisit yang tersisa bukan karena uang, melainkan karena stok atau batas kebutuhan.",
                (budget - planned_cost).max(0.0),
                budget
            ),
            kind: "constraint".into(),
            severity: "info".into(),
            refs: vec!["budget".into()],
        });
    }

    if !rejected.is_empty() {
        let top = &rejected[0];
        notes.push(Note {
            code: "ALTERNATIVE_REJECTED".into(),
            title: "Bahan yang tidak didanai".into(),
            detail: format!(
                "{} diprioritaskan terakhir dengan rasio {:.2} dan menyisakan {:.4} {} (Rp {:.0}) tanpa pendanaan. Alternatif lain yang lebih rendah rasionya juga ditolak.",
                top.name, top.priority, top.unfunded_qty, top.unit, top.cost_idr
            ),
            kind: "rejected".into(),
            severity: "warning".into(),
            refs: vec![top.ingredient_id.clone()],
        });
    }

    if gap > 1e-9 {
        notes.push(Note {
            code: "INTEGRALITY_GAP".into(),
            title: "Pembulatan satuan bulat".into(),
            detail: format!(
                "LP merekomendasikan {:.4} dari satuan bulat. Setelah dibulatkan agar sesuai satuan belanja, hasil akhir berada {:.4}% di atas batas bawah LP sebesar Rp {:.0}.",
                fractional.map(|(_, raw, _)| raw).unwrap_or(0.0),
                gap * 100.0,
                lp_bound
            ),
            kind: "tradeoff".into(),
            severity: "info".into(),
            refs: vec![],
        });
    }

    let status = if gap <= 1e-9 {
        SolveStatus::Optimal
    } else {
        SolveStatus::Feasible
    };

    let message = if rejected.is_empty() {
        format!(
            "Rencana belanja Rp {:.0} dari anggaran Rp {:.0} ({:.1}%).",
            planned_cost,
            budget,
            utilization * 100.0
        )
    } else {
        format!(
            "Rencana belanja Rp {:.0} dari anggaran Rp {:.0}; {} bahan belum terdanai karena anggaran.",
            planned_cost,
            budget,
            rejected.len()
        )
    };

    PurchaseOutcome {
        purchases,
        rejected,
        requirements,
        budget: BudgetReport {
            budget_idr: budget,
            planned_cost_idr: planned_cost,
            utilization,
            headroom_idr: (budget - planned_cost).max(0.0),
            full_coverage_cost_idr: full_coverage,
            shortfall_idr: (full_coverage - planned_cost).max(0.0),
            budget_shadow_price: shadow_price.max(0.0),
            binding: budget_binding,
        },
        lp_lower_bound: Some(lp_bound),
        integrality_gap: gap,
        status,
        message,
        notes,
        lp_iterations: env.stats.iterations,
        budget_shadow_price: shadow_price.max(0.0),
        budget_binding,
    }
}
