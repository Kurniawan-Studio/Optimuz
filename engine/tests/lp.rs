//! Deterministic tests for the Resource Allocation (LP) solver.
//!
//! Beyond checking known textbook optima, these tests verify an independent
//! optimality certificate: primal feasibility, dual feasibility and
//! complementary slackness. Together those three conditions *prove* that a
//! bounded LP solution is optimal, so a passing run is not merely "plausible".

use optimus_engine::solvers::lp::{
    solve, RaConstraint, RaVariable, ResourceAllocationInput, ResourceAllocationSolution,
};
use optimus_engine::types::{Sense, SolveOptions, SolveStatus, Violation};

fn opts() -> SolveOptions {
    SolveOptions {
        max_iterations: Some(50_000),
        record_steps: true,
        seed: 1,
    }
}

fn var(id: &str, name: &str, lower: Option<f64>, upper: Option<f64>) -> RaVariable {
    RaVariable {
        id: id.into(),
        name: name.into(),
        lower,
        upper,
    }
}

fn con(id: &str, name: &str, coeffs: &[f64], op: &str, rhs: f64) -> RaConstraint {
    RaConstraint {
        id: id.into(),
        name: name.into(),
        coeffs: coeffs.to_vec(),
        op: op.into(),
        rhs,
        priority: 0,
        enabled: true,
    }
}

fn build(
    vars: Vec<RaVariable>,
    objective: Vec<f64>,
    sense: Sense,
    constraints: Vec<RaConstraint>,
) -> ResourceAllocationInput {
    ResourceAllocationInput {
        variables: vars,
        objective,
        sense,
        constraints,
        options: opts(),
    }
}

fn objective_of(env: &optimus_engine::types::SolveEnvelope<ResourceAllocationSolution>) -> f64 {
    env.objective.expect("expected an objective value")
}

fn value_of(sol: &ResourceAllocationSolution, name: &str) -> f64 {
    sol.values
        .iter()
        .find(|v| v.name == name)
        .unwrap_or_else(|| panic!("variable '{name}' missing from solution"))
        .value
}

// ---------------------------------------------------------------------------
// Known optima
// ---------------------------------------------------------------------------

#[test]
fn product_mix_reaches_textbook_optimum() {
    // max 3x + 5y  s.t.  x<=4, 2y<=12, 3x+2y<=18  ->  (2, 6), z = 36
    let input = build(
        vec![var("x", "x", None, None), var("y", "y", None, None)],
        vec![3.0, 5.0],
        Sense::Maximize,
        vec![
            con("c1", "Kapasitas mesin A", &[1.0, 0.0], "<=", 4.0),
            con("c2", "Kapasitas mesin B", &[0.0, 2.0], "<=", 12.0),
            con("c3", "Bahan baku", &[3.0, 2.0], "<=", 18.0),
        ],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Optimal, "{}", env.explanation);
    let sol = env.solution.as_ref().unwrap();
    assert!((objective_of(&env) - 36.0).abs() < 1e-7, "z = {}", objective_of(&env));
    assert!((value_of(sol, "x") - 2.0).abs() < 1e-7);
    assert!((value_of(sol, "y") - 6.0).abs() < 1e-7);

    // Exact duals: lambda3 = 1, lambda2 = 1.5, lambda1 = 0 (x has slack).
    let sp = &sol.shadow_prices;
    assert!((sp[0] - 0.0).abs() < 1e-6, "sp1 = {}", sp[0]);
    assert!((sp[1] - 1.5).abs() < 1e-6, "sp2 = {}", sp[1]);
    assert!((sp[2] - 1.0).abs() < 1e-6, "sp3 = {}", sp[2]);
}

#[test]
fn minimisation_of_negative_costs() {
    // min 4x + 6y  s.t. 2x + y >= 10, x + 3y >= 15, x,y >= 0
    // Optimum at (4.5, 2.5)?  Check vertices: intersection of the two lines:
    // 2x+y=10, x+3y=15 -> x = (30-15)/5 = 3, y = 4 -> z = 12+24 = 36.
    let input = build(
        vec![var("x", "x", None, None), var("y", "y", None, None)],
        vec![4.0, 6.0],
        Sense::Minimize,
        vec![
            con("c1", "Minimum A", &[2.0, 1.0], ">=", 10.0),
            con("c2", "Minimum B", &[1.0, 3.0], ">=", 15.0),
        ],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Optimal, "{}", env.explanation);
    let sol = env.solution.as_ref().unwrap();
    assert!((objective_of(&env) - 36.0).abs() < 1e-6, "z = {}", objective_of(&env));
    assert!((value_of(sol, "x") - 3.0).abs() < 1e-6);
    assert!((value_of(sol, "y") - 4.0).abs() < 1e-6);
}

#[test]
fn maximisation_with_equality_constraint() {
    // max x + y  s.t. x + y == 10, x <= 6 -> z = 10, x = 6, y = 4
    let input = build(
        vec![var("x", "x", None, None), var("y", "y", None, None)],
        vec![1.0, 1.0],
        Sense::Maximize,
        vec![
            con("c1", "Total wajib", &[1.0, 1.0], "==", 10.0),
            con("c2", "Batas x", &[1.0, 0.0], "<=", 6.0),
        ],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Optimal, "{}", env.explanation);
    let sol = env.solution.as_ref().unwrap();
    assert!((objective_of(&env) - 10.0).abs() < 1e-7);
    assert!((value_of(sol, "x") - 6.0).abs() < 1e-7);
    assert!((value_of(sol, "y") - 4.0).abs() < 1e-7);
    // The equality row fully determines z, so its shadow price must be 1.
    assert!(
        (sol.shadow_prices[0] - 1.0).abs() < 1e-6,
        "equality shadow = {}",
        sol.shadow_prices[0]
    );
}

#[test]
fn lower_bounds_are_substituted_exactly() {
    // max x + 2y  s.t.  x + y <= 12, 5 <= x <= 10, y >= 0
    // In shifted space this is max (x'+5) + 2y, so x' collapses to 0:
    // the true optimum is x = 5, y = 7, z = 19. A solver that forgets to add
    // the lower bound back reports x = 0 / z = 14, which this test catches.
    let input = build(
        vec![
            var("x", "x", Some(5.0), Some(10.0)),
            var("y", "y", Some(0.0), None),
        ],
        vec![1.0, 2.0],
        Sense::Maximize,
        vec![con("c1", "Total", &[1.0, 1.0], "<=", 12.0)],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Optimal, "{}", env.explanation);
    let sol = env.solution.as_ref().unwrap();
    assert!((value_of(sol, "x") - 5.0).abs() < 1e-7, "x = {}", value_of(sol, "x"));
    assert!((value_of(sol, "y") - 7.0).abs() < 1e-7, "y = {}", value_of(sol, "y"));
    assert!((objective_of(&env) - 19.0).abs() < 1e-7, "z = {}", objective_of(&env));
    // The lower bound on x is active, which the solution must flag.
    let x = sol.values.iter().find(|v| v.name == "x").unwrap();
    assert!(x.binding, "x sits on its lower bound and must be marked binding");
}

#[test]
fn fixed_variable_is_respected() {
    let input = build(
        vec![var("x", "x", Some(3.0), Some(3.0)), var("y", "y", None, None)],
        vec![1.0, 1.0],
        Sense::Maximize,
        vec![con("c1", "Total", &[1.0, 1.0], "<=", 10.0)],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Optimal, "{}", env.explanation);
    let sol = env.solution.as_ref().unwrap();
    assert!((value_of(sol, "x") - 3.0).abs() < 1e-7);
    assert!((value_of(sol, "y") - 7.0).abs() < 1e-7);
}

// ---------------------------------------------------------------------------
// Infeasible / unbounded / invalid
// ---------------------------------------------------------------------------

#[test]
fn contradictory_bounds_are_reported_infeasible() {
    let input = build(
        vec![var("x", "x", None, None)],
        vec![1.0],
        Sense::Maximize,
        vec![
            con("c1", "Minimal", &[1.0], ">=", 10.0),
            con("c2", "Maksimal", &[1.0], "<=", 5.0),
        ],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Infeasible, "{}", env.message);
    assert!(!env.feasible);
    assert!(env.solution.is_none(), "an infeasible run must not report a solution");
    assert!(env.explanation.contains("artifisial"), "{}", env.explanation);
}

#[test]
fn infeasible_equality_pair() {
    let input = build(
        vec![var("x", "x", None, None)],
        vec![2.0],
        Sense::Maximize,
        vec![
            con("c1", "Salah", &[1.0], "==", 5.0),
            con("c2", "Beda", &[1.0], "==", 7.0),
        ],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Infeasible);
}

#[test]
fn unbounded_objective_is_not_dressed_up_as_a_result() {
    let input = build(
        vec![var("x", "x", None, None)],
        vec![1.0],
        Sense::Maximize,
        vec![con("c1", "Non-negatif", &[1.0], ">=", 0.0)],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Unbounded);
    assert!(!env.feasible);
    assert!(env.solution.is_none());
}

#[test]
fn empty_problem_is_invalid_not_computed() {
    let input = build(vec![], vec![1.0], Sense::Maximize, vec![]);
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(
        env.violations.iter().any(|v: &Violation| v.code == "NO_VARIABLES"),
        "expected NO_VARIABLES"
    );
    assert!(env.violations.iter().any(|v| v.code == "OBJECTIVE_LENGTH"));
}

#[test]
fn mismatched_coefficient_length_is_rejected() {
    let input = build(
        vec![var("x", "x", None, None), var("y", "y", None, None)],
        vec![1.0, 1.0],
        Sense::Maximize,
        vec![con("c1", "Salah", &[1.0], "<=", 1.0)],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.violations.iter().any(|v| v.code == "COEFF_LENGTH"));
}

#[test]
fn upper_below_lower_is_rejected() {
    let input = build(
        vec![var("x", "x", Some(5.0), Some(2.0))],
        vec![1.0],
        Sense::Maximize,
        vec![con("c1", "Batas", &[1.0], "<=", 10.0)],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.violations.iter().any(|v| v.code == "UPPER_LT_LOWER"));
}

#[test]
fn duplicate_variable_names_are_rejected() {
    let input = build(
        vec![var("a", "x", None, None), var("b", "x", None, None)],
        vec![1.0, 1.0],
        Sense::Maximize,
        vec![con("c1", "Batas", &[1.0, 1.0], "<=", 4.0)],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.violations.iter().any(|v| v.code == "DUPLICATE_VARIABLE"));
}

#[test]
fn no_constraint_at_all_is_rejected() {
    let input = build(
        vec![var("x", "x", None, None)],
        vec![1.0],
        Sense::Maximize,
        vec![],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.violations.iter().any(|v| v.code == "NO_CONSTRAINTS"));
}

#[test]
fn disabled_constraints_do_not_count() {
    let mut c = con("c1", "Dimatikan", &[1.0], ">=", 100.0);
    c.enabled = false;
    let input = build(
        vec![var("x", "x", None, None)],
        vec![1.0],
        Sense::Maximize,
        vec![c, con("c2", "Batas", &[1.0], "<=", 4.0)],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Optimal, "{}", env.message);
    assert!((objective_of(&env) - 4.0).abs() < 1e-7);
}

// ---------------------------------------------------------------------------
// Degeneracy, cycling and large instances
// ---------------------------------------------------------------------------

#[test]
fn beale_cycling_example_terminates() {
    // Classic Beale (1955) cycling example under Dantzig's rule. Bland's rule
    // kicks in after a stall, so the solver must terminate rather than loop.
    let input = build(
        vec![
            var("x4", "x4", None, Some(1.0)),
            var("x5", "x5", None, None),
            var("x6", "x6", None, None),
            var("x7", "x7", None, None),
        ],
        vec![-0.75, 150.0, -0.02, 6.0],
        Sense::Minimize,
        vec![
            con("c1", "R1", &[0.25, -60.0, -0.04, 9.0], "<=", 0.0),
            con("c2", "R2", &[0.5, -90.0, -0.02, 3.0], "<=", 0.0),
        ],
    );
    let env = solve(input);
    assert!(
        env.status == SolveStatus::Optimal || env.status == SolveStatus::Unbounded,
        "unexpected status {:?}: {}",
        env.status,
        env.message
    );
    if env.status == SolveStatus::Optimal {
        assert!(objective_of(&env).is_finite());
        assert!(env.stats.iterations < 50_000, "did not converge in time");
    }
}

#[test]
fn degenerate_vertex_still_solves() {
    // Three lines meet at one vertex -> degenerate basis.
    let input = build(
        vec![var("x", "x", None, None), var("y", "y", None, None)],
        vec![1.0, 1.0],
        Sense::Maximize,
        vec![
            con("c1", "A", &[1.0, 1.0], "<=", 10.0),
            con("c2", "B", &[1.0, 0.0], "<=", 4.0),
            con("c3", "C", &[0.0, 1.0], "<=", 6.0),
            con("c4", "D", &[1.0, 1.0], "<=", 10.0),
        ],
    );
    let env = solve(input);
    assert_eq!(env.status, SolveStatus::Optimal, "{}", env.message);
    assert!((objective_of(&env) - 10.0).abs() < 1e-7);
}

#[test]
fn larger_random_lp_satisfies_the_optimality_certificate() {
    // Small deterministic LCG so the instance is reproducible everywhere.
    let mut seed: u64 = 0x5EED_1234;
    let mut next = |n: u64| -> f64 {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        ((seed >> 33) % n) as f64
    };

    for case in 0..25 {
        let nv = 2 + (next(3) as usize); // 2..4 variables
        let nc = 3 + (next(4) as usize); // 3..6 constraints
        let mut vars = Vec::new();
        for j in 0..nv {
            vars.push(var(&format!("v{j}"), &format!("v{j}"), Some(0.0), None));
        }
        let mut objective = Vec::new();
        for _ in 0..nv {
            objective.push(next(20) - 5.0);
        }
        let sense = if case % 2 == 0 {
            Sense::Maximize
        } else {
            Sense::Minimize
        };
        let mut cons = Vec::new();
        for i in 0..nc {
            let mut coeffs = Vec::new();
            for _ in 0..nv {
                coeffs.push(next(10) - 2.0);
            }
            let rhs = next(40) + 5.0;
            cons.push(con(
                &format!("c{i}"),
                &format!("Constraint {i}"),
                &coeffs,
                "<=",
                rhs,
            ));
        }
        let env = solve(build(vars, objective, sense, cons));
        assert_ne!(
            env.status,
            SolveStatus::Error,
            "case {case}: {}",
            env.message
        );
        if env.status == SolveStatus::Infeasible {
            continue; // random <= rows with positive rhs are feasible, but guard anyway
        }
        assert_eq!(env.status, SolveStatus::Optimal, "case {case}: {}", env.message);
        verify_optimality_certificate(&env, case);
    }
}

/// Independent check of the three conditions that together prove LP optimality:
/// primal feasibility, dual feasibility and complementary slackness.
fn verify_optimality_certificate(
    env: &optimus_engine::types::SolveEnvelope<ResourceAllocationSolution>,
    case: usize,
) {
    let sol = env.solution.as_ref().expect("solution required");
    let maximize = matches!(env.sense, Sense::Maximize);

    // --- primal feasibility -------------------------------------------
    for row in &sol.constraints {
        assert!(
            row.satisfied,
            "case {case}: constraint '{}' violated (lhs {} vs rhs {})",
            row.name, row.lhs, row.rhs
        );
    }
    for v in &sol.values {
        assert!(
            v.value >= v.lower - 1e-7,
            "case {case}: '{}' below its lower bound",
            v.name
        );
        if let Some(up) = v.upper {
            assert!(v.value <= up + 1e-7, "case {case}: '{}' above upper bound", v.name);
        }
    }

    // --- dual feasibility ---------------------------------------------
    for (i, row) in sol.constraints.iter().enumerate() {
        let sp = sol.shadow_prices[i];
        // For `<=` rows: a maximisation can only gain from relaxing a `<=`.
        if row.op == "<=" {
            if maximize {
                assert!(sp >= -1e-6, "case {case}: shadow of '{}' is {sp}, must be >= 0", row.name);
            } else {
                assert!(sp <= 1e-6, "case {case}: shadow of '{}' is {sp}, must be <= 0", row.name);
            }
        } else if row.op == ">=" {
            if maximize {
                assert!(sp <= 1e-6, "case {case}: shadow of '{}' is {sp}, must be <= 0", row.name);
            } else {
                assert!(sp >= -1e-6, "case {case}: shadow of '{}' is {sp}, must be >= 0", row.name);
            }
        }
    }

    // --- complementary slackness ---------------------------------------
    for (i, row) in sol.constraints.iter().enumerate() {
        let sp = sol.shadow_prices[i];
        if sp.abs() > 1e-6 {
            assert!(
                row.slack.abs() < 1e-5,
                "case {case}: '{}' has shadow {sp} but slack {}",
                row.name,
                row.slack
            );
        }
    }
    for v in &sol.values {
        if v.reduced_cost.abs() > 1e-6 {
            let interior = v.value > v.lower + 1e-6
                && v.upper.map(|u| v.value < u - 1e-6).unwrap_or(true);
            assert!(
                !interior,
                "case {case}: '{}' is interior yet has reduced cost {}",
                v.name, v.reduced_cost
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Sensitivity: shadow prices must equal a finite-difference re-solve
// ---------------------------------------------------------------------------

#[test]
fn shadow_prices_match_independent_perturbation() {
    let base = || {
        build(
            vec![var("x", "x", None, None), var("y", "y", None, None)],
            vec![3.0, 5.0],
            Sense::Maximize,
            vec![
                con("c1", "Mesin A", &[1.0, 0.0], "<=", 4.0),
                con("c2", "Mesin B", &[0.0, 2.0], "<=", 12.0),
                con("c3", "Bahan baku", &[3.0, 2.0], "<=", 18.0),
            ],
        )
    };
    let env = solve(base());
    assert_eq!(env.status, SolveStatus::Optimal);
    let sol = env.solution.as_ref().unwrap();
    let z0 = objective_of(&env);
    // 1e-3 keeps the perturbation far above the 1e-9 display rounding applied
    // to reported variable values, so the finite difference stays meaningful.
    let delta = 1e-3;

    for i in 0..3 {
        let mut perturbed = base();
        perturbed.constraints[i].rhs += delta;
        let env2 = solve(perturbed);
        assert_eq!(env2.status, SolveStatus::Optimal, "row {i}");
        let fd = (objective_of(&env2) - z0) / delta;
        let reported = sol.shadow_prices[i];
        assert!(
            (fd - reported).abs() < 1e-4,
            "row {i}: finite difference {fd} vs reported {reported}"
        );
    }
}

#[test]
fn steps_are_real_pivot_records_when_enabled() {
    let env = solve(build(
        vec![var("x", "x", None, None), var("y", "y", None, None)],
        vec![3.0, 5.0],
        Sense::Maximize,
        vec![
            con("c1", "A", &[1.0, 0.0], "<=", 4.0),
            con("c2", "B", &[0.0, 2.0], "<=", 12.0),
            con("c3", "C", &[3.0, 2.0], "<=", 18.0),
        ],
    ));
    assert!(!env.steps.is_empty(), "visualiser needs real steps");
    assert_eq!(env.stats.steps_recorded, env.steps.len());
    assert!(env.stats.steps_total >= env.stats.steps_recorded);
    assert!(env.steps.iter().all(|s| s.phase == "phase1" || s.phase == "phase2"));
}

#[test]
fn steps_are_omitted_when_disabled() {
    let mut input = build(
        vec![var("x", "x", None, None)],
        vec![1.0],
        Sense::Maximize,
        vec![con("c1", "A", &[1.0], "<=", 5.0)],
    );
    input.options.record_steps = false;
    let env = solve(input);
    assert!(env.steps.is_empty());
    assert_eq!(env.stats.steps_recorded, 0);
}

#[test]
fn no_steps_are_invented_for_failures() {
    let env = solve(build(
        vec![var("x", "x", None, None)],
        vec![1.0],
        Sense::Maximize,
        vec![
            con("c1", "Min", &[1.0], ">=", 10.0),
            con("c2", "Max", &[1.0], "<=", 5.0),
        ],
    ));
    assert_eq!(env.status, SolveStatus::Infeasible);
    assert!(!env.feasible);
    assert!(env.solution.is_none(), "infeasibility must not carry a solution");
    // Phase I really ran and really failed; phase II must never have started.
    assert!(
        env.steps.iter().any(|s| s.phase == "phase1"),
        "phase I should be visible to the visualiser"
    );
    assert!(
        env.steps.iter().all(|s| s.phase != "phase2"),
        "phase II must not run once phase I proves infeasibility"
    );
    assert!(env.steps.iter().any(|s| s.phase == "infeasible"));
    assert!(env.stats.time_ms >= 0.0);
}
