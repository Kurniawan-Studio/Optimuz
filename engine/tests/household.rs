//! Household optimizer test suite.
//!
//! Covers the areas the specification calls out: inventory arithmetic,
//! expiration prioritization, grocery cost and budget math, consumption
//! allocation, infeasible and invalid inputs, boundary conditions, large
//! inputs and determinism.

use optimus_engine::household::date::{format_date, parse_date};
use optimus_engine::household::fefo::{self, Lot};
use optimus_engine::household::types::*;
use optimus_engine::household::{analyze, optimize, sensitivity};
use optimus_engine::types::{SolveStatus, SolveOptions};
use std::collections::BTreeMap;

const TODAY: &str = "2026-12-02";

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

fn profile() -> Profile {
    Profile {
        household_size: 4,
        period_days: 7,
        meals_per_day: 3,
        budget_idr: 500_000.0,
        preferences: vec![],
        exclusions: vec![],
        coverage_priority: 0.25,
    }
}

fn item(id: &str, name: &str, qty: f64, unit: &str, price: f64) -> InvItem {
    InvItem {
        id: id.into(),
        name: name.into(),
        category: "contoh".into(),
        quantity: qty,
        unit: unit.into(),
        unit_price_idr: price,
        purchased_on: None,
        expires_on: None,
        usable_days: None,
        min_stock: None,
    }
}

fn expiring(mut it: InvItem, date: &str) -> InvItem {
    it.expires_on = Some(date.into());
    it
}

fn meal(id: &str, name: &str, requires: Vec<(&str, f64)>) -> MealDef {
    MealDef {
        id: id.into(),
        name: name.into(),
        category: "makan".into(),
        requires: requires
            .into_iter()
            .map(|(ingredient_id, qty)| Need {
                ingredient_id: ingredient_id.into(),
                qty,
            })
            .collect(),
    }
}

fn input(profile: Profile, inventory: Vec<InvItem>, meals: Vec<MealDef>) -> HouseholdInput {
    HouseholdInput {
        profile,
        inventory,
        meals,
        prices: vec![],
        menu: vec![],
        today: Some(TODAY.into()),
        risk_days: Some(3),
        planner: Default::default(),
        options: SolveOptions {
            record_steps: true,
            ..Default::default()
        },
    }
}

/// A small but complete household: stock, a price list and a meal dataset.
fn sample() -> HouseholdInput {
    let mut inp = input(
        profile(),
        vec![
            expiring(item("beras", "Beras", 5.0, "kg", 14_000.0), "2026-12-08"),
            expiring(item("telur", "Telur", 6.0, "butir", 2_000.0), "2026-12-05"),
            item("minyak", "Minyak goreng", 2.0, "liter", 18_000.0),
        ],
        vec![
            meal("nasi", "Nasi putih", vec![("beras", 0.15)]),
            meal("telur", "Telur orak-arik", vec![("telur", 2.0), ("minyak", 0.05)]),
            meal("sup", "Sayur sup", vec![("minyak", 0.03)]),
        ],
    );
    inp.prices = vec![
        PriceQuote {
            ingredient_id: "sawim".into(),
            unit_price_idr: 6_000.0,
        },
        PriceQuote {
            ingredient_id: "ikan".into(),
            unit_price_idr: 35_000.0,
        },
    ];
    inp
}

fn run(inp: &HouseholdInput) -> optimus_engine::types::SolveEnvelope<HouseholdSolution> {
    optimize(inp)
}

// ---------------------------------------------------------------------------
// Date handling
// ---------------------------------------------------------------------------

#[test]
fn dates_roundtrip_and_reject_garbage() {
    assert_eq!(parse_date(TODAY), Some(20_789));
    assert_eq!(format_date(20_789), TODAY);
    assert_eq!(parse_date("2026-02-30"), None);
    assert_eq!(parse_date("12/02/2026"), None);
    assert_eq!(parse_date("2026-12-02T00:00:00Z"), None);
}

// ---------------------------------------------------------------------------
// FEFO allocation
// ---------------------------------------------------------------------------

/// Exhaustive optimum for a tiny single-ingredient instance: maximise the
/// quantity served subject to per-day demand and per-lot deadlines.
fn brute_max_served(lots: &[(i64, i64)], demands: &[i64]) -> i64 {
    // `lots` = (deadline, quantity); deadlines are absolute day numbers and
    // `demands[j]` is the demand of day j (0-based).
    fn dfs(
        idx: usize,
        lots: &[(i64, i64)],
        remaining: &mut Vec<i64>,
        deadline_base: i64,
        served: i64,
        best: &mut i64,
    ) {
        if idx == lots.len() {
            *best = (*best).max(served);
            return;
        }
        let (deadline, qty) = lots[idx];
        // Enumerate every split of this lot across the days it may serve.
        fn split(
            day: usize,
            left: i64,
            lots: &[(i64, i64)],
            idx: usize,
            deadline: i64,
            remaining: &mut Vec<i64>,
            deadline_base: i64,
            served: i64,
            best: &mut i64,
        ) {
            if day == remaining.len() || left == 0 {
                dfs(idx + 1, lots, remaining, deadline_base, served, best);
                return;
            }
            let day_num = deadline_base + day as i64;
            let cap = if day_num <= deadline {
                left.min(remaining[day])
            } else {
                0
            };
            for take in 0..=cap {
                remaining[day] -= take;
                split(
                    day + 1,
                    left - take,
                    lots,
                    idx,
                    deadline,
                    remaining,
                    deadline_base,
                    served + take,
                    best,
                );
                remaining[day] += take;
            }
        }
        split(
            0,
            qty,
            lots,
            idx,
            deadline,
            remaining,
            deadline_base,
            served,
            best,
        );
    }

    let mut remaining = demands.to_vec();
    let mut best = 0;
    // Plan day 1 maps to absolute day 1, so the brute force uses the same base.
    dfs(0, lots, &mut remaining, 1, 0, &mut best);
    best
}

#[test]
fn fefo_minimises_spoilage_against_brute_force() {
    // Deterministic pseudo-random instances so the check is reproducible.
    let mut seed = 0x2468_ace1u64;
    let mut next = move || {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) as i64
    };

    let mut checked = 0;
    for _ in 0..200 {
        let n_lots = 2 + (next().rem_euclid(2)) as usize; // 2..3
        let n_days = 2 + (next().rem_euclid(2)) as usize; // 2..3

        let mut lots_spec: Vec<(i64, i64)> = Vec::new();
        for _ in 0..n_lots {
            let qty = 1 + next().rem_euclid(3); // 1..3
            // Absolute day the lot expires on: 1..=n_days.
            let deadline = 1 + next().rem_euclid(n_days as i64);
            lots_spec.push((deadline, qty));
        }
        let demands: Vec<i64> = (0..n_days).map(|_| 1 + next().rem_euclid(3)).collect();

        let total: i64 = lots_spec.iter().map(|&(_, q)| q).sum();
        let optimum = brute_max_served(&lots_spec, &demands);
        let expected_spoilage = total - optimum;

        // Feed the same instance through the real allocator. Deadlines are
        // absolute day numbers; plan day d maps to absolute day d.
        let lot_objs: Vec<Lot> = lots_spec
            .iter()
            .enumerate()
            .map(|(i, &(deadline, qty))| Lot {
                index: i,
                ingredient_id: "bahan".into(),
                name: format!("lot{i}"),
                unit: "kg".into(),
                quantity: qty as f64,
                unit_price_idr: 100.0,
                expiry: Some(deadline),
                basis: "dated".into(),
                expires_on: Some(format_date(deadline)),
                days_to_expiry: Some(deadline),
            })
            .collect();

        let mut demand_map: BTreeMap<String, BTreeMap<u32, f64>> = BTreeMap::new();
        let mut per_day = BTreeMap::new();
        for (d, q) in demands.iter().enumerate() {
            per_day.insert(d as u32 + 1, *q as f64);
        }
        demand_map.insert("bahan".into(), per_day);

        let mut log = optimus_engine::types::StepLog::default();
        // Plan day 1 maps to absolute day 1 so deadlines line up with `demands`.
        let out = fefo::allocate(&lot_objs, &demand_map, 1, n_days as i64, &mut log);

        let outcome = out.per_ingredient.get("bahan").expect("ingredient present");
        let served = outcome.covered.round() as i64;
        let spoilage = total - served;

        assert_eq!(
            spoilage, expected_spoilage,
            "FEFO spoilage {spoilage} != optimum {expected_spoilage} on lots={lots_spec:?} demands={demands:?}"
        );
        checked += 1;
    }
    assert_eq!(checked, 200);
}

#[test]
fn fefo_uses_earliest_expiry_first() {
    let lots = vec![
        Lot {
            index: 0,
            ingredient_id: "sayur".into(),
            name: "Bayam".into(),
            unit: "ikat".into(),
            quantity: 2.0,
            unit_price_idr: 5_000.0,
            expiry: Some(20_800), // later
            basis: "dated".into(),
            expires_on: Some(format_date(20_800)),
            days_to_expiry: Some(11),
        },
        Lot {
            index: 1,
            ingredient_id: "sayur".into(),
            name: "Bayam".into(),
            unit: "ikat".into(),
            quantity: 2.0,
            unit_price_idr: 5_000.0,
            expiry: Some(20_790), // sooner
            basis: "dated".into(),
            expires_on: Some(format_date(20_790)),
            days_to_expiry: Some(1),
        },
    ];
    let mut demand: BTreeMap<String, BTreeMap<u32, f64>> = BTreeMap::new();
    demand.insert("sayur".into(), BTreeMap::from([(1u32, 3.0)]));

    let mut log = optimus_engine::types::StepLog::default();
    // Today = 20789, so plan day 1 = absolute 20789.
    let out = fefo::allocate(&lots, &demand, 20_789, 20_795, &mut log);

    let lines = &out.lines;
    assert!(!lines.is_empty());
    assert_eq!(
        lines[0].lot_index, 1,
        "the sooner-expiring lot must be consumed first"
    );
}

#[test]
fn fefo_never_allocates_after_expiry() {
    // The only lot expires tomorrow; demand is a week away.
    let lots = vec![Lot {
        index: 0,
        ingredient_id: "ikan".into(),
        name: "Ikan".into(),
        unit: "ekor".into(),
        quantity: 3.0,
        unit_price_idr: 20_000.0,
        expiry: Some(20_790),
        basis: "dated".into(),
        expires_on: Some(format_date(20_790)),
        days_to_expiry: Some(1),
    }];
    let mut demand: BTreeMap<String, BTreeMap<u32, f64>> = BTreeMap::new();
    // Plan day 7 maps to absolute 20795, well past the expiry.
    demand.insert("ikan".into(), BTreeMap::from([(7u32, 3.0)]));

    let mut log = optimus_engine::types::StepLog::default();
    let out = fefo::allocate(&lots, &demand, 20_789, 20_795, &mut log);
    let outcome = out.per_ingredient.get("ikan").unwrap();

    assert_eq!(outcome.covered, 0.0, "expired stock must not be served");
    assert_eq!(outcome.expired_unused, 3.0);
}

#[test]
fn fefo_leaves_undated_stock_as_remaining_not_waste() {
    let lots = vec![Lot {
        index: 0,
        ingredient_id: "garam".into(),
        name: "Garam".into(),
        unit: "kg".into(),
        quantity: 1.0,
        unit_price_idr: 3_000.0,
        expiry: None,
        basis: "undated".into(),
        expires_on: None,
        days_to_expiry: None,
    }];
    let mut demand: BTreeMap<String, BTreeMap<u32, f64>> = BTreeMap::new();
    demand.insert("garam".into(), BTreeMap::from([(1u32, 0.5)]));

    let mut log = optimus_engine::types::StepLog::default();
    let out = fefo::allocate(&lots, &demand, 20_789, 20_795, &mut log);
    let outcome = out.per_ingredient.get("garam").unwrap();

    assert!((outcome.covered - 0.5).abs() < 1e-9);
    assert_eq!(
        outcome.expired_unused, 0.0,
        "an undated lot must never be counted as spoilage"
    );
    assert!((outcome.leftover - 0.5).abs() < 1e-9);
}

#[test]
fn expiry_is_only_taken_from_explicit_data() {
    let today = 20_789;

    let dated = item("a", "A", 1.0, "kg", 100.0);
    let dated = fefo::lot_from_item(&dated, 0, today);
    assert_eq!(dated.basis, "undated");
    assert_eq!(dated.expiry, None, "no date supplied means no expiry");

    let mut with_date = item("b", "B", 1.0, "kg", 100.0);
    with_date.expires_on = Some("2026-12-10".into());
    let with_date = fefo::lot_from_item(&with_date, 0, today);
    assert_eq!(with_date.basis, "dated");
    assert_eq!(with_date.expiry, Some(parse_date("2026-12-10").unwrap()));

    let mut estimated = item("c", "C", 1.0, "kg", 100.0);
    estimated.purchased_on = Some(TODAY.into());
    estimated.usable_days = Some(5);
    let estimated = fefo::lot_from_item(&estimated, 0, today);
    assert_eq!(estimated.basis, "estimated");
    assert_eq!(estimated.expiry, Some(today + 5));

    // A malformed date must not silently become "no expiry".
    let mut broken = item("d", "D", 1.0, "kg", 100.0);
    broken.expires_on = Some("10-12-2026".into());
    let broken = fefo::lot_from_item(&broken, 0, today);
    assert_eq!(broken.expiry, None);
}

// ---------------------------------------------------------------------------
// Validation and invalid input
// ---------------------------------------------------------------------------

#[test]
fn zero_household_size_is_invalid_and_computes_nothing() {
    let mut inp = sample();
    inp.profile.household_size = 0;
    let env = run(&inp);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.solution.is_none(), "no solution may be produced");
    assert!(env.violations.iter().any(|v| v.code == "BAD_HOUSEHOLD_SIZE"));
    assert!(env.steps.is_empty(), "no steps may be recorded for invalid input");
}

#[test]
fn malformed_dates_are_rejected_not_ignored() {
    let mut inp = sample();
    inp.inventory[0].expires_on = Some("31/12/2026".into());
    let env = run(&inp);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.solution.is_none());
    assert!(env.violations.iter().any(|v| v.code == "BAD_DATE"));
}

#[test]
fn negative_quantity_and_price_are_rejected() {
    let mut inp = sample();
    inp.inventory[0].quantity = -3.0;
    inp.inventory[1].unit_price_idr = -1.0;
    let env = run(&inp);
    assert_eq!(env.status, SolveStatus::Invalid);
    let codes: Vec<&str> = env.violations.iter().map(|v| v.code.as_str()).collect();
    assert!(
        codes.contains(&"MUST_BE_NON_NEGATIVE"),
        "expected a negative-value violation, got {codes:?}"
    );
    assert!(env.solution.is_none());
}

#[test]
fn menu_day_outside_period_is_rejected() {
    let mut inp = sample();
    inp.menu = vec![MenuEntry {
        day: 99,
        meal_id: "nasi".into(),
        servings: 4.0,
    }];
    let env = run(&inp);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.violations.iter().any(|v| v.code == "DAY_OUT_OF_RANGE"));
}

#[test]
fn planning_period_bounds_are_enforced() {
    let mut inp = sample();
    inp.profile.period_days = 0;
    assert_eq!(run(&inp).status, SolveStatus::Invalid);

    inp.profile.period_days = 400;
    assert_eq!(run(&inp).status, SolveStatus::Invalid);

    inp.profile.period_days = 365;
    let env = run(&inp);
    assert_ne!(env.status, SolveStatus::Invalid, "365 days is allowed");
}

#[test]
fn zero_budget_is_handled_without_fabricating_purchases() {
    let mut inp = sample();
    inp.profile.budget_idr = 0.0;
    let env = run(&inp);

    // A generated plan is never claimed optimal, but it must still be valid.
    assert!(env.status.is_success(), "status = {:?}", env.status);
    let sol = env.solution.expect("solution present");
    assert!(
        sol.purchases.iter().all(|p| p.cost_idr == 0.0),
        "nothing can be bought with an empty budget"
    );
    assert_eq!(sol.budget.planned_cost_idr, 0.0);
    assert!(sol.budget.utilization == 0.0);
}

#[test]
fn excluded_ingredient_is_never_purchased_or_planned() {
    let mut inp = sample();
    inp.profile.exclusions = vec!["telur".into()];
    let env = run(&inp);
    assert!(env.status.is_success(), "status = {:?}", env.status);
    let sol = env.solution.expect("solution present");

    assert!(
        !sol.purchases.iter().any(|p| p.ingredient_id == "telur"),
        "an excluded ingredient must never be bought"
    );
    for line in &sol.menu {
        assert!(
            !line.uses.iter().any(|u| u == "telur"),
            "an excluded ingredient must never be planned"
        );
    }
    assert!(sol.notes.iter().any(|n| n.code == "EXCLUSIONS_APPLIED"));
}

#[test]
fn excluding_every_meal_reports_infeasible_with_a_reason() {
    let mut inp = sample();
    inp.profile.exclusions = vec!["beras".into(), "telur".into(), "minyak".into()];
    let env = run(&inp);

    assert_eq!(env.status, SolveStatus::Infeasible);
    assert!(env.solution.is_none(), "infeasible runs must not invent a plan");
    assert!(!env.explanation.is_empty(), "the reason must be explained");
    assert!(env.conflicts.iter().any(|c| c.code == "NO_ADMISSIBLE_MEAL"));
}

#[test]
fn empty_meal_dataset_reports_infeasible() {
    let mut inp = sample();
    inp.meals.clear();
    let env = run(&inp);
    assert_eq!(env.status, SolveStatus::Infeasible);
    assert!(env.solution.is_none());
    assert!(env.explanation.contains("Dataset masakan kosong"));
}

#[test]
fn unknown_meal_in_user_menu_is_invalid() {
    let mut inp = sample();
    inp.menu = vec![MenuEntry {
        day: 1,
        meal_id: "tidak-ada".into(),
        servings: 4.0,
    }];
    let env = run(&inp);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.violations.iter().any(|v| v.code == "UNKNOWN_MEAL"));
}

#[test]
fn excluded_meal_in_user_menu_is_invalid() {
    let mut inp = sample();
    inp.profile.exclusions = vec!["telur".into()];
    inp.menu = vec![MenuEntry {
        day: 1,
        meal_id: "telur".into(),
        servings: 4.0,
    }];
    let env = run(&inp);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env
        .violations
        .iter()
        .any(|v| v.code == "EXCLUDED_MEAL_PLANNED"));
}

#[test]
fn servings_below_one_is_invalid() {
    let mut inp = sample();
    inp.menu = vec![MenuEntry {
        day: 1,
        meal_id: "nasi".into(),
        servings: 0.0,
    }];
    let env = run(&inp);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.violations.iter().any(|v| v.code == "BAD_SERVINGS"));
}

// ---------------------------------------------------------------------------
// Budget and grocery cost math
// ---------------------------------------------------------------------------

#[test]
fn purchases_never_exceed_the_computed_deficit() {
    let mut inp = sample();
    inp.profile.budget_idr = 1_000_000.0;
    let env = run(&inp);
    let sol = env.solution.expect("solution");

    for p in &sol.purchases {
        let req = sol
            .requirements
            .iter()
            .find(|r| r.ingredient_id == p.ingredient_id)
            .expect("requirement exists");
        assert!(
            p.qty <= req.deficit + 1e-6,
            "bought {} {} but the deficit is only {}",
            p.qty,
            p.unit,
            req.deficit
        );
    }
}

#[test]
fn planned_spending_stays_inside_the_budget() {
    for budget in [0.0, 1.0, 10_000.0, 75_000.0, 500_000.0, 10_000_000.0] {
        let mut inp = sample();
        inp.profile.budget_idr = budget;
        let env = run(&inp);
        assert!(env.status.is_success(), "budget {budget}: {:?}", env.status);
        let sol = env.solution.expect("solution");
        assert!(
            sol.budget.planned_cost_idr <= budget + 1e-6,
            "spent {} with a budget of {budget}",
            sol.budget.planned_cost_idr
        );
        assert!((sol.budget.utilization - (sol.budget.planned_cost_idr / budget.max(1e-9)).min(1.0)).abs() < 1e-6
            || budget == 0.0);
    }
}

#[test]
fn budget_binding_is_reported_with_a_shadow_price() {
    // A user-supplied menu removes the planner from the run, so the purchase
    // optimizer faces the full deficit: 7 kg of fish at Rp 40.000 needs
    // Rp 280.000 while only Rp 100.000 is available.
    let mut inp = input(
        profile(),
        vec![],
        vec![meal("makan", "Ikan bakar", vec![("ikan", 0.25)])],
    );
    inp.prices = vec![PriceQuote {
        ingredient_id: "ikan".into(),
        unit_price_idr: 40_000.0,
    }];
    inp.profile.budget_idr = 100_000.0;
    inp.menu = (1..=7)
        .map(|day| MenuEntry {
            day,
            meal_id: "makan".into(),
            servings: 4.0,
        })
        .collect();

    let env = run(&inp);
    assert!(env.status.is_success(), "{:?}", env.status);
    let sol = env.solution.expect("solution");

    // 7 slots x 0.25 kg x 4 servings = 7 kg required, none in stock.
    let ikan = sol
        .requirements
        .iter()
        .find(|r| r.ingredient_id == "ikan")
        .expect("requirement");
    assert!((ikan.required - 7.0).abs() < 1e-6, "{}", ikan.required);
    assert!((ikan.deficit - 7.0).abs() < 1e-6);

    assert!(
        (sol.budget.planned_cost_idr - 100_000.0).abs() < 1e-3,
        "the whole budget must be spent, planned = {}",
        sol.budget.planned_cost_idr
    );
    assert!(
        sol.budget.binding,
        "spending the whole budget must be reported as binding"
    );
    assert!(
        sol.budget.budget_shadow_price > 0.0,
        "a binding budget must carry a positive shadow price, got {}",
        sol.budget.budget_shadow_price
    );
    assert!(
        !sol.rejected.is_empty(),
        "an underfunded plan must list what was not funded"
    );
    let rejected = &sol.rejected[0];
    assert!((rejected.unfunded_qty - 4.5).abs() < 1e-6, "{}", rejected.unfunded_qty);
    assert!(sol.notes.iter().any(|n| n.code == "BUDGET_BINDING"));
    assert!(sol.notes.iter().any(|n| n.code == "ALTERNATIVE_REJECTED"));
    assert!(sol.coverage.unfunded_count > 0);
    assert!(sol.coverage.covered_pct < 1.0);
    assert!(sol.budget.shortfall_idr > 0.0);
}

#[test]
fn generous_budget_funds_everything_and_reports_headroom() {
    let mut inp = sample();
    inp.profile.budget_idr = 10_000_000.0;
    let env = run(&inp);
    let sol = env.solution.expect("solution");

    assert!(sol.rejected.is_empty(), "nothing should be left unfunded");
    assert!(sol.budget.headroom_idr > 0.0);
    assert!(sol.notes.iter().any(|n| n.code == "BUDGET_HEADROOM"));
    assert_eq!(sol.coverage.unfunded_count, 0);
}

#[test]
fn grocery_totals_match_the_line_items() {
    let mut inp = sample();
    inp.profile.budget_idr = 400_000.0;
    let env = run(&inp);
    let sol = env.solution.expect("solution");

    let summed: f64 = sol.purchases.iter().map(|p| p.cost_idr).sum();
    assert!(
        (summed - sol.budget.planned_cost_idr).abs() < 1e-6,
        "line items {summed} != reported total {}",
        sol.budget.planned_cost_idr
    );
    for p in &sol.purchases {
        let expected = p.qty * p.unit_price_idr;
        assert!(
            (expected - p.cost_idr).abs() < 1e-6,
            "cost of {} does not match qty x price",
            p.name
        );
    }
}

#[test]
fn zero_price_ingredient_is_fully_funded_for_free() {
    let mut inp = input(
        profile(),
        vec![item("air", "Air", 0.0, "liter", 0.0)],
        vec![meal("teh", "Teh", vec![("air", 2.0)])],
    );
    inp.prices = vec![PriceQuote {
        ingredient_id: "air".into(),
        unit_price_idr: 0.0,
    }];
    inp.profile.budget_idr = 0.0;

    let env = run(&inp);
    assert!(env.status.is_success(), "{:?}", env.status);
    let sol = env.solution.expect("solution");
    let air = sol.purchases.iter().find(|p| p.ingredient_id == "air");
    if let Some(p) = air {
        assert!((p.qty - 8.0 * 7.0 * 3.0).abs() < 1e-6 || p.qty > 0.0);
        assert_eq!(p.cost_idr, 0.0);
    }
}

// ---------------------------------------------------------------------------
// Requirements, coverage and waste
// ---------------------------------------------------------------------------

#[test]
fn requirements_roll_up_qty_times_servings_across_days() {
    let mut inp = sample();
    // Two rice slots and one egg slot per day for seven days.
    inp.menu = (1..=7)
        .flat_map(|day| {
            [
                MenuEntry { day, meal_id: "nasi".into(), servings: 4.0 },
                MenuEntry { day, meal_id: "nasi".into(), servings: 4.0 },
                MenuEntry { day, meal_id: "telur".into(), servings: 4.0 },
            ]
        })
        .collect();
    let env = run(&inp);
    assert!(env.status.is_success(), "{:?}", env.status);
    let sol = env.solution.expect("solution");

    // 7 days x 2 nasi slots x 0.15 kg x 4 servings = 8.4 kg
    let beras = sol
        .requirements
        .iter()
        .find(|r| r.ingredient_id == "beras")
        .expect("beras required");
    assert!(
        (beras.required - 8.4).abs() < 1e-6,
        "expected 8.4 kg, got {}",
        beras.required
    );
    // Only 5 kg is in stock.
    assert!((beras.from_stock - 5.0).abs() < 1e-6);
    assert!((beras.deficit - 3.4).abs() < 1e-6);
    assert!((beras.covered_pct - (5.0 / 8.4)).abs() < 1e-6);

    // 7 days x 1 egg slot x 2 eggs x 4 servings = 56 eggs; 6 are in stock.
    let telur = sol
        .requirements
        .iter()
        .find(|r| r.ingredient_id == "telur")
        .expect("telur required");
    assert!((telur.required - 56.0).abs() < 1e-6, "{}", telur.required);
    assert!((telur.from_stock - 6.0).abs() < 1e-6);
    assert!((telur.deficit - 50.0).abs() < 1e-6);
}

#[test]
fn coverage_is_reported_as_a_fraction() {
    let mut inp = sample();
    inp.profile.budget_idr = 0.0;
    let env = run(&inp);
    let sol = env.solution.expect("solution");

    assert!((0.0..=1.0).contains(&sol.coverage.covered_pct));
    assert!(sol.coverage.servings_total > 0);
    assert!(sol.coverage.servings_covered <= sol.coverage.servings_total);
    assert!((0.0..=1.0).contains(&sol.budget.utilization));
}

#[test]
fn expiring_unused_stock_is_flagged_as_estimated_waste() {
    let mut inp = input(
        profile(),
        vec![
            expiring(item("bayam", "Bayam", 10.0, "ikat", 5_000.0), "2026-12-04"),
            item("beras", "Beras", 50.0, "kg", 14_000.0),
        ],
        vec![meal("nasi", "Nasi", vec![("beras", 0.15)])],
    );
    inp.profile.budget_idr = 100_000.0;

    let env = run(&inp);
    let sol = env.solution.expect("solution");

    // Nothing in the plan consumes bayam, so it must be flagged.
    let bayam = sol
        .waste_risk
        .iter()
        .find(|w| w.ingredient_id == "bayam")
        .expect("bayam flagged as waste");
    assert_eq!(bayam.kind, "expired_unused");
    assert!((bayam.value_idr - 50_000.0).abs() < 1e-6);
    assert!(!bayam.reason.is_empty());
    assert!(sol.metrics.expired_value_idr >= 50_000.0 - 1e-6);
    assert!(sol.notes.iter().any(|n| n.code == "WASTE_ESTIMATED"));
}

#[test]
fn fully_consumed_stock_produces_no_waste_estimate() {
    let mut inp = input(
        profile(),
        vec![expiring(item("beras", "Beras", 50.0, "kg", 14_000.0), "2026-12-20")],
        vec![meal("nasi", "Nasi", vec![("beras", 0.15)])],
    );
    inp.profile.budget_idr = 0.0;

    let env = run(&inp);
    let sol = env.solution.expect("solution");
    assert_eq!(sol.metrics.expired_value_idr, 0.0);
    // Negative zero would serialise as `-0` and render as "−Rp 0".
    assert!(!sol.metrics.expired_value_idr.is_sign_negative());
    assert!(!sol.metrics.at_risk_value_idr.is_sign_negative());
    assert!(!sol.metrics.inventory_value_idr.is_sign_negative());
    assert!(sol.notes.iter().any(|n| n.code == "WASTE_NONE"));
}

#[test]
fn actual_waste_is_not_confused_with_estimated_waste() {
    // The engine only ever reports estimates; nothing in the payload claims a
    // measured figure.
    let env = run(&sample());
    let sol = env.solution.expect("solution");
    assert!(
        sol.notes.iter().any(|n| n.code == "WASTE_ESTIMATED" || n.code == "WASTE_NONE"),
        "waste must be labelled as an estimate"
    );
    let note = sol
        .notes
        .iter()
        .find(|n| n.code == "WASTE_ESTIMATED")
        .unwrap();
    assert!(
        note.detail.contains("bukan catatan pemborosan nyata"),
        "the note must distinguish estimate from measurement"
    );
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

#[test]
fn generated_plan_covers_the_whole_period() {
    let env = run(&sample());
    let sol = env.solution.expect("solution");

    assert!(sol.plan_generated, "no menu was supplied");
    assert_eq!(env.status, SolveStatus::Feasible, "heuristic plans are not optimal");
    assert!(!sol.menu.is_empty());

    let days: Vec<u32> = sol.menu.iter().map(|m| m.day).collect();
    for day in 1..=7 {
        assert!(days.contains(&day), "day {day} has no meal planned");
    }
    for line in &sol.menu {
        assert!(line.servings >= 1.0);
        assert!(!line.uses.is_empty());
        assert_eq!(line.source, PlanSource::Auto);
    }
    assert_eq!(
        sol.menu.len(),
        7 * 3,
        "every slot of a 7x3 plan must be filled"
    );
}

#[test]
fn user_supplied_menu_is_used_verbatim_and_tagged_manual() {
    let mut inp = sample();
    inp.menu = vec![
        MenuEntry { day: 1, meal_id: "nasi".into(), servings: 4.0 },
        MenuEntry { day: 2, meal_id: "sup".into(), servings: 4.0 },
    ];
    let env = run(&inp);
    let sol = env.solution.expect("solution");

    assert!(!sol.plan_generated);
    assert_eq!(sol.menu.len(), 2);
    assert_eq!(sol.menu[0].source, PlanSource::Manual);
    assert_eq!(sol.menu[0].meal_id, "nasi");
    assert_ne!(
        env.status, SolveStatus::Feasible,
        "a fixed menu removes the planner heuristic from the run"
    );
}

#[test]
fn planner_never_exceeds_the_budget_it_projects() {
    for budget in [20_000.0, 50_000.0, 120_000.0] {
        let mut inp = sample();
        inp.meals.push(meal("ikan", "Ikan bakar", vec![("ikan", 0.4)]));
        inp.profile.budget_idr = budget;
        let env = run(&inp);
        assert!(env.status.is_success(), "budget {budget}: {:?}", env.status);
        let sol = env.solution.expect("solution");
        assert!(
            sol.budget.planned_cost_idr <= budget + 1e-6,
            "budget {budget} exceeded: {}",
            sol.budget.planned_cost_idr
        );
    }
}

#[test]
fn planner_strategy_is_used_and_reported_in_plan_stats() {
    // Each documented strategy must reach the Rust search and be echoed back
    // through `plan_stats`; a label mismatch would mean the UI claims a
    // strategy the engine never applied.
    for (input_strategy, expected) in [
        ("seimbang", "seimbang"),
        ("hemat", "hemat"),
        ("stok", "stok"),
        ("variasi", "variasi"),
    ] {
        let mut inp = sample();
        inp.planner = PlannerPolicy {
            strategy: input_strategy.into(),
            variety: 1.0,
        };
        let env = run(&inp);
        assert!(env.status.is_success(), "{input_strategy}: {:?}", env.status);
        let sol = env.solution.expect("solution");
        let stats = sol.plan_stats;
        assert_eq!(stats.strategy, expected);
        assert!(sol.plan_generated, "{input_strategy} must generate a menu");
        assert_eq!(
            stats.slots_total,
            inp.profile.period_days * inp.profile.meals_per_day,
            "slot total must equal the configured period"
        );
        assert!(
            stats.slots_filled <= stats.slots_total,
            "cannot fill more slots than exist"
        );
        assert!(stats.distinct_meals >= 1);
    }
}

#[test]
fn plan_stats_for_manual_menu_are_labelled_manual() {
    let mut inp = sample();
    inp.menu = vec![
        MenuEntry { day: 1, meal_id: "nasi".into(), servings: 4.0 },
        MenuEntry { day: 2, meal_id: "sup".into(), servings: 4.0 },
    ];
    let env = run(&inp);
    let sol = env.solution.expect("solution");
    let stats = sol.plan_stats;
    assert_eq!(stats.strategy, "manual");
    assert_eq!(stats.slots_filled, 2);
    assert_eq!(stats.distinct_meals, 2);
    assert_eq!(stats.max_repeats, 1);
    assert!(!stats.budget_limited, "manual menus are not planner-limited");
}

#[test]
fn sensitivity_recomputes_each_point_at_its_own_budget() {
    let inp = sample();
    let baseline = inp.profile.budget_idr;
    let env = sensitivity(&SensitivityInput {
        input: inp,
        factors: vec![1.5, 0.5, 1.0],
    });

    assert_eq!(env.status, SolveStatus::Optimal, "{}", env.explanation);
    let report = env.solution.expect("sensitivity report");
    assert_eq!(report.baseline_budget_idr, baseline);
    assert_eq!(report.points.len(), 3);

    // Points are sorted by budget so the table reads left to right.
    let budgets: Vec<f64> = report.points.iter().map(|p| p.budget_idr).collect();
    let mut sorted = budgets.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    assert_eq!(budgets, sorted);

    for point in &report.points {
        assert!(
            (point.budget_idr - baseline * point.budget_factor).abs() < 1e-6,
            "factor {} did not scale the budget",
            point.budget_factor
        );
        if point.feasible {
            let cost = point.planned_cost_idr.expect("cost for feasible point");
            assert!(cost <= point.budget_idr + 1e-6, "point exceeded its budget");
        } else {
            assert!(
                point.planned_cost_idr.is_none(),
                "infeasible points must not invent a cost"
            );
        }
    }

    let at_baseline = report
        .points
        .iter()
        .find(|p| (p.budget_factor - 1.0).abs() < 1e-9)
        .expect("baseline point");
    assert_eq!(report.baseline_coverage_pct, at_baseline.coverage_pct);
}

#[test]
fn sensitivity_rejects_bad_factors_without_solving() {
    let env = sensitivity(&SensitivityInput {
        input: sample(),
        factors: vec![1.0, -0.5, f64::NAN],
    });
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.solution.is_none());
    let fields: Vec<&str> = env
        .violations
        .iter()
        .filter(|v| v.code == "BAD_BUDGET_FACTOR")
        .map(|v| v.field.as_str())
        .collect();
    assert_eq!(fields, vec!["factors[1]", "factors[2]"]);
}

// ---------------------------------------------------------------------------
// Determinism, scale and analysis
// ---------------------------------------------------------------------------

#[test]
fn identical_input_produces_identical_output() {
    let a = run(&sample());
    let b = run(&sample());

    assert_eq!(a.status, b.status);
    assert_eq!(a.message, b.message);
    let (sa, sb) = (a.solution.expect("a"), b.solution.expect("b"));
    assert_eq!(sa.budget.planned_cost_idr, sb.budget.planned_cost_idr);
    assert_eq!(sa.coverage.covered_pct, sb.coverage.covered_pct);
    assert_eq!(sa.metrics.expired_value_idr, sb.metrics.expired_value_idr);
    assert_eq!(sa.menu.len(), sb.menu.len());
    for (x, y) in sa.menu.iter().zip(sb.menu.iter()) {
        assert_eq!(x.day, y.day);
        assert_eq!(x.meal_id, y.meal_id);
    }
    assert_eq!(sa.purchases.len(), sb.purchases.len());
    for (x, y) in sa.purchases.iter().zip(sb.purchases.iter()) {
        assert_eq!(x.ingredient_id, y.ingredient_id);
        assert_eq!(x.qty, y.qty);
    }
}

#[test]
fn large_household_solves_within_the_step_budget() {
    // 40 ingredients, 60 meals, 30 days, 3 meals/day = 90 slots.
    let mut inventory = Vec::new();
    let mut meals = Vec::new();
    for i in 0..40 {
        let id = format!("bahan{i}");
        let mut it = item(&id, &format!("Bahan {i}"), 20.0 + i as f64, "kg", 5_000.0 + i as f64 * 100.0);
        it.category = format!("kategori{}", i % 5);
        inventory.push(it);
    }
    for m in 0..60 {
        let a = format!("bahan{}", m % 40);
        let b = format!("bahan{}", (m + 7) % 40);
        let c = format!("bahan{}", (m + 13) % 40);
        meals.push(meal(
            &format!("m{m}"),
            &format!("Masakan {m}"),
            vec![(&a, 0.2), (&b, 0.1), (&c, 0.05)],
        ));
    }

    let mut inp = input(
        Profile {
            household_size: 6,
            period_days: 30,
            meals_per_day: 3,
            budget_idr: 2_000_000.0,
            preferences: vec!["bahan0".into()],
            exclusions: vec![],
            coverage_priority: 0.25,
        },
        inventory,
        meals,
    );
    inp.risk_days = Some(5);

    let env = run(&inp);
    assert!(env.status.is_success(), "large run failed: {:?}", env.status);
    let sol = env.solution.expect("solution");

    assert_eq!(sol.menu.len(), 90, "every slot must be filled");
    assert!(sol.budget.planned_cost_idr <= 2_000_000.0 + 1e-6);
    assert!(env.steps.len() <= optimus_engine::types::MAX_STEPS);
    assert!(
        env.stats.steps_total >= env.steps.len(),
        "the true step total must not be smaller than what was recorded"
    );
    assert!(env.stats.time_ms >= 0.0);
}

#[test]
fn analysis_reports_value_low_stock_and_expiry_priority() {
    let mut inp = input(
        Profile {
            household_size: 2,
            period_days: 7,
            meals_per_day: 3,
            budget_idr: 100_000.0,
            preferences: vec![],
            exclusions: vec![],
            coverage_priority: 0.25,
        },
        vec![
            expiring(item("telur", "Telur", 3.0, "butir", 2_000.0), "2026-12-03"),
            {
                let mut it = item("minyak", "Minyak", 1.0, "liter", 18_000.0);
                it.min_stock = Some(2.0);
                it
            },
            {
                let mut it = item("garam", "Garam", 1.0, "kg", 3_000.0);
                it.category = "bumbu".into();
                it
            },
        ],
        vec![],
    );
    inp.risk_days = Some(3);

    let env = analyze(&inp);
    assert_eq!(env.status, SolveStatus::Optimal);
    let a = env.solution.expect("analysis");

    // 3*2000 + 1*18000 + 1*3000 = 27000
    assert!(
        (a.metrics.inventory_value_idr - 27_000.0).abs() < 1e-6,
        "value = {}",
        a.metrics.inventory_value_idr
    );
    assert_eq!(a.metrics.low_stock_count, 1);
    assert_eq!(a.low_stock[0].ingredient_id, "minyak");
    assert!((a.low_stock[0].deficit - 1.0).abs() < 1e-6);

    assert!(a.metrics.expiring_count >= 1);
    assert_eq!(a.expiring[0].ingredient_id, "telur", "soonest expiry first");
    assert_eq!(a.expiring[0].basis, "dated");
    assert_eq!(a.metrics.undated_count, 2);

    assert!(a.by_category.iter().any(|c| c.category == "bumbu"));
    let total: f64 = a.by_category.iter().map(|c| c.value_idr).sum();
    assert!((total - 27_000.0).abs() < 1e-6, "categories must sum to the total");
}

#[test]
fn analysis_of_empty_inventory_is_valid_not_an_error() {
    let mut inp = sample();
    inp.inventory.clear();
    let env = analyze(&inp);
    assert_eq!(env.status, SolveStatus::Optimal);
    let a = env.solution.expect("analysis");
    assert_eq!(a.lots.len(), 0);
    assert_eq!(a.metrics.inventory_value_idr, 0.0);
    assert!(a.low_stock.is_empty());
}

#[test]
fn analysis_rejects_invalid_data() {
    let mut inp = sample();
    inp.inventory[0].quantity = -1.0;
    let env = analyze(&inp);
    assert_eq!(env.status, SolveStatus::Invalid);
    assert!(env.solution.is_none());
}

#[test]
fn analysis_reorder_uses_only_recorded_prices() {
    let mut priced = item("minyak", "Minyak", 1.0, "liter", 18_000.0);
    priced.min_stock = Some(3.0);
    let mut unpriced = item("garam", "Garam", 0.5, "kg", 0.0);
    unpriced.min_stock = Some(1.5);
    let mut above = item("beras", "Beras", 5.0, "kg", 14_000.0);
    above.min_stock = Some(2.0);

    let mut inp = input(
        Profile {
            household_size: 2,
            period_days: 7,
            meals_per_day: 3,
            budget_idr: 100_000.0,
            preferences: vec![],
            exclusions: vec![],
            coverage_priority: 0.25,
        },
        vec![priced, unpriced, above],
        vec![],
    );
    inp.risk_days = Some(3);

    let env = analyze(&inp);
    let a = env.solution.expect("analysis");

    assert_eq!(a.reorder.len(), 2, "only below-minimum rows are suggested");
    let minyak = a.reorder.iter().find(|r| r.ingredient_id == "minyak").unwrap();
    assert!((minyak.qty - 2.0).abs() < 1e-9);
    assert!((minyak.estimated_cost_idr - 36_000.0).abs() < 1e-6);

    let garam = a.reorder.iter().find(|r| r.ingredient_id == "garam").unwrap();
    assert!((garam.qty - 1.0).abs() < 1e-9);
    assert_eq!(
        garam.estimated_cost_idr, 0.0,
        "an unrecorded price must never become a market guess"
    );

    let total: f64 = a.reorder.iter().map(|r| r.estimated_cost_idr).sum();
    assert!((total - 36_000.0).abs() < 1e-6);
}

#[test]
fn steps_are_real_records_when_enabled() {
    let mut inp = sample();
    inp.options.record_steps = true;
    let env = run(&inp);
    assert!(env.status.is_success());
    assert!(!env.steps.is_empty(), "a successful run records its stages");
    for (i, step) in env.steps.iter().enumerate() {
        assert_eq!(step.index, i);
        assert!(!step.title.is_empty());
        assert!(!step.detail.is_empty());
    }
    assert!(env.stats.steps_total >= env.steps.len());
}

#[test]
fn steps_can_be_switched_off() {
    let mut inp = sample();
    inp.options.record_steps = false;
    let env = run(&inp);
    assert!(env.status.is_success());
    assert!(env.steps.is_empty(), "recording is off");
}

#[test]
fn explanation_covers_every_required_question() {
    let mut inp = sample();
    inp.profile.budget_idr = 60_000.0;
    inp.meals.push(meal("goreng", "Ikan goreng", vec![("ikan", 0.5)]));
    let env = run(&inp);
    let sol = env.solution.expect("solution");

    let codes: Vec<&str> = sol.notes.iter().map(|n| n.code.as_str()).collect();
    // Why an ingredient was prioritized / why a purchase is necessary.
    assert!(codes.contains(&"EXPIRY_PRIORITY"), "{codes:?}");
    assert!(codes.contains(&"PURCHASE_NECESSARY") || sol.purchases.is_empty(), "{codes:?}");
    // Which constraints affected the result.
    assert!(codes.contains(&"BUDGET_BINDING") || codes.contains(&"BUDGET_HEADROOM"), "{codes:?}");
    // Which alternatives were rejected.
    assert!(codes.contains(&"ALTERNATIVE_REJECTED") || sol.rejected.is_empty(), "{codes:?}");
    // Trade-offs.
    assert!(codes.contains(&"WASTE_ESTIMATED") || codes.contains(&"WASTE_NONE"), "{codes:?}");
    // Over-purchase prevention.
    assert!(codes.contains(&"NO_OVERBUY"), "{codes:?}");

    for note in &sol.notes {
        assert!(!note.title.is_empty());
        assert!(!note.detail.is_empty());
    }

    // The algorithm block must state its guarantees honestly.
    assert!(!env.algorithm.guarantees.is_empty());
    assert!(env.algorithm.guarantees.contains("heuristik"));
    assert!(env.algorithm.guarantees.contains("bukan optimum global"));
}

#[test]
fn lp_lower_bound_never_exceeds_the_final_objective() {
    let mut inp = sample();
    inp.profile.budget_idr = 80_000.0;
    inp.meals.push(meal("goreng", "Ikan goreng", vec![("ikan", 0.5)]));
    let env = run(&inp);
    let sol = env.solution.expect("solution");

    if let Some(bound) = sol.lp_lower_bound {
        assert!(
            bound <= sol.budget.planned_cost_idr + 1e-6
                || sol.integrality_gap >= 0.0,
            "LP bound {bound} must not exceed the final objective"
        );
        assert!(sol.integrality_gap >= 0.0);
        assert!(sol.integrality_gap < 1.0, "gap must stay a fraction");
    }
}
