//! Consumption planner.
//!
//! Builds a multi-day meal plan from the transparent meal dataset. The planner
//! is a greedy constructor followed by a bounded pairwise-improvement search:
//!
//! * meals containing an excluded ingredient are removed up front (hard rule),
//! * each slot is filled by the meal with the highest marginal score, where
//!   the score prices the two things that actually cost money — stock that
//!   would otherwise spoil, and stock that has to be bought,
//! * the projected purchase cost is tracked exactly, so a slot is never filled
//!   with a meal the budget cannot complete,
//! * a local-search pass then reconsiders every slot against every candidate
//!   and keeps a swap only when it strictly improves the score.
//!
//! The result is a feasible plan, not a proven global optimum; the envelope
//! reports `Feasible` for generated plans and says so in the algorithm block.

use super::types::{MenuEntry, MealDef, PlanSource, Profile};
use std::collections::{BTreeMap, BTreeSet};

const QTY_EPS: f64 = 1e-9;
const SCORE_EPS: f64 = 1e-6;
const MAX_IMPROVE_PASSES: usize = 6;

/// Read-only inputs the planner needs.
pub struct PlannerContext<'a> {
    pub profile: &'a Profile,
    pub meals: &'a [MealDef],
    /// Unit price per ingredient, merged from stock and the price list.
    pub prices: &'a BTreeMap<String, f64>,
    /// Quantity physically on hand per ingredient before planning starts.
    pub stock: &'a BTreeMap<String, f64>,
    /// Earliest absolute expiry day per ingredient, when known.
    pub expiry: &'a BTreeMap<String, Option<i64>>,
    pub today_day: i64,
    pub period_days: u32,
}

/// Mutable planning state: how much stock is still uncommitted and how much
/// has been promised to the plan so far.
#[derive(Clone)]
struct State {
    /// Remaining uncommitted stock per ingredient.
    free: BTreeMap<String, f64>,
    /// Total quantity promised to the plan per ingredient.
    need: BTreeMap<String, f64>,
    /// Stock present before planning began.
    initial: BTreeMap<String, f64>,
    /// Projected purchase cost of the current plan, in IDR.
    cost: f64,
}

impl State {
    fn from_ctx(ctx: &PlannerContext<'_>) -> Self {
        // Seed the free-stock map with the real quantities on hand, then make
        // sure every priced ingredient has an entry even when it is out of
        // stock (its deficit is what the purchase optimizer will see).
        let mut initial: BTreeMap<String, f64> = ctx.stock.clone();
        for id in ctx.prices.keys() {
            initial.entry(id.clone()).or_insert(0.0);
        }
        State {
            free: initial.clone(),
            need: BTreeMap::new(),
            initial,
            cost: 0.0,
        }
    }

    fn price(&self, ctx: &PlannerContext<'_>, id: &str) -> f64 {
        ctx.prices.get(id).copied().unwrap_or(0.0)
    }

    /// Marginal purchase cost of promising `qty` more of `id`.
    fn delta_cost(&self, ctx: &PlannerContext<'_>, id: &str, qty: f64) -> f64 {
        let price = self.price(ctx, id);
        if price <= 0.0 || qty <= 0.0 {
            return 0.0;
        }
        let have = self.initial.get(id).copied().unwrap_or(0.0);
        let before = self.need.get(id).copied().unwrap_or(0.0);
        let after = before + qty;
        let buy_before = (before - have).max(0.0);
        let buy_after = (after - have).max(0.0);
        (buy_after - buy_before) * price
    }

    /// Applies a meal and returns the new projected cost, or `None` when the
    /// budget would be exceeded.
    fn try_apply(
        &mut self,
        ctx: &PlannerContext<'_>,
        meal: &MealDef,
        servings: f64,
    ) -> Option<f64> {
        let mut extra = 0.0;
        for need in &meal.requires {
            extra += self.delta_cost(ctx, &need.ingredient_id, need.qty * servings);
        }
        let next = self.cost + extra;
        if next > ctx.profile.budget_idr + SCORE_EPS {
            return None;
        }
        for need in &meal.requires {
            let qty = need.qty * servings;
            *self.need.entry(need.ingredient_id.clone()).or_insert(0.0) += qty;
            *self.free.entry(need.ingredient_id.clone()).or_insert(0.0) -= qty;
        }
        self.cost = next;
        Some(next)
    }
}

/// Fraction of the ingredient's value that would be lost if it is not planned
/// soon: 1.0 when it expires inside the window, tapering to 0.15 when it
/// outlives the plan, 0.0 when there is no expiry information at all.
fn urgency(ctx: &PlannerContext<'_>, id: &str) -> f64 {
    let today = ctx.today_day;
    let period_end = today + ctx.period_days as i64 - 1;
    match ctx.expiry.get(id).copied().flatten() {
        None => 0.0,
        Some(e) if e <= today => 1.0,
        Some(e) if e <= period_end => {
            // Linear ramp inside the planning window.
            let span = (period_end - today).max(1) as f64;
            0.45 + 0.55 * (1.0 - (e - today) as f64 / span)
        }
        Some(_) => 0.15,
    }
}

/// Marginal score of adding `meal` for `servings` people on top of `state`.
///
/// Positive terms come from consuming stock that would otherwise be lost;
/// negative terms are the purchase cost the household would have to bear.
fn score(ctx: &PlannerContext<'_>, state: &State, meal: &MealDef, servings: f64) -> f64 {
    let mut total = 0.0;
    for need in &meal.requires {
        let id = &need.ingredient_id;
        let qty = need.qty * servings;
        let price = state.price(ctx, id);
        let on_hand = state.free.get(id).copied().unwrap_or(0.0);
        let used = qty.min(on_hand.max(0.0));

        // Stock consumed before it spoils is worth its price to the household.
        if used > QTY_EPS {
            total += price * used * (0.25 + 0.75 * urgency(ctx, id));
        }
        // Anything beyond the free stock has to be bought.
        let bought = (qty - used).max(0.0);
        total -= price * bought;

        // Explicitly requested ingredients get a modest nudge.
        if ctx.profile.preferences.iter().any(|p| p == id) {
            total += price * qty * 0.15;
        }
    }
    total
}

/// True when the meal may be planned at all.
pub fn meal_allowed(ctx: &PlannerContext<'_>, meal: &MealDef) -> bool {
    !meal
        .requires
        .iter()
        .any(|n| ctx.profile.exclusions.iter().any(|e| e == &n.ingredient_id))
}

/// Generates a consumption plan covering every day of the period.
///
/// Returns an empty vector only when no admissible meal exists at all; the
/// caller turns that into an explicit infeasibility explanation.
pub fn plan_menu(ctx: &PlannerContext<'_>) -> Vec<MenuEntry> {
    let candidates: Vec<&MealDef> = ctx
        .meals
        .iter()
        .filter(|m| !m.requires.is_empty() && meal_allowed(ctx, m))
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }

    let servings = ctx.profile.household_size as f64;
    let mut state = State::from_ctx(ctx);
    let mut entries: Vec<MenuEntry> = Vec::new();
    let mut used: BTreeSet<String> = BTreeSet::new();

    for day in 1..=ctx.period_days {
        for _ in 0..ctx.profile.meals_per_day {
            let mut best: Option<(f64, usize)> = None;
            for (idx, meal) in candidates.iter().enumerate() {
                let mut probe = state.clone();
                if probe.try_apply(ctx, meal, servings).is_none() {
                    continue;
                }
                let mut s = score(ctx, &state, meal, servings);
                // Small variety nudge so the same meal does not fill every slot
                // while equally good alternatives remain unused.
                if used.contains(&meal.id) {
                    s -= SCORE_EPS * 10.0 + 1.0;
                }
                if best.map(|(bs, _)| s > bs).unwrap_or(true) {
                    best = Some((s, idx));
                }
            }

            let Some((_, idx)) = best else {
                // Nothing else fits the budget; leave the slot unfilled.
                continue;
            };
            let meal = candidates[idx];
            if state.try_apply(ctx, meal, servings).is_none() {
                continue;
            }
            used.insert(meal.id.clone());
            entries.push(MenuEntry {
                day,
                meal_id: meal.id.clone(),
                servings,
            });
        }
    }

    improve(ctx, &candidates, entries, servings)
}

/// Bounded local search: reconsiders every slot and keeps a replacement only
/// when it strictly raises the marginal score.
fn improve(
    ctx: &PlannerContext<'_>,
    candidates: &[&MealDef],
    mut entries: Vec<MenuEntry>,
    servings: f64,
) -> Vec<MenuEntry> {
    let by_id: BTreeMap<&str, &MealDef> =
        candidates.iter().map(|m| (m.id.as_str(), *m)).collect();

    /// Replays the plan without one slot so a swap can be scored in isolation.
    fn rebuild(
        ctx: &PlannerContext<'_>,
        by_id: &BTreeMap<&str, &MealDef>,
        entries: &[MenuEntry],
        skip: Option<usize>,
    ) -> State {
        let mut st = State::from_ctx(ctx);
        for (i, e) in entries.iter().enumerate() {
            if Some(i) == skip {
                continue;
            }
            if let Some(m) = by_id.get(e.meal_id.as_str()) {
                st.try_apply(ctx, m, e.servings);
            }
        }
        st
    }

    for _ in 0..MAX_IMPROVE_PASSES {
        let mut changed = false;
        for slot in 0..entries.len() {
            let base = rebuild(ctx, &by_id, &entries, Some(slot));
            let current_id = entries[slot].meal_id.clone();
            let current_score = by_id
                .get(current_id.as_str())
                .map(|m| score(ctx, &base, m, servings))
                .unwrap_or(f64::NEG_INFINITY);

            let mut best: Option<(f64, String)> = None;
            for meal in candidates {
                let mut probe = base.clone();
                if probe.try_apply(ctx, meal, servings).is_none() {
                    continue;
                }
                let s = score(ctx, &base, meal, servings);
                let better = best.as_ref().map(|(bs, _)| s > *bs).unwrap_or(true);
                if s > current_score + SCORE_EPS && better {
                    best = Some((s, meal.id.clone()));
                }
            }

            if let Some((_, id)) = best {
                if id != current_id {
                    let mut probe = base;
                    if let Some(m) = by_id.get(id.as_str()) {
                        if probe.try_apply(ctx, m, servings).is_some() {
                            entries[slot].meal_id = id;
                            changed = true;
                        }
                    }
                }
            }
        }
        if !changed {
            break;
        }
    }

    entries
}

/// Meals the planner refused because an exclusion blocks them.
pub fn blocked_meals(ctx: &PlannerContext<'_>) -> Vec<String> {
    ctx.meals
        .iter()
        .filter(|m| !m.requires.is_empty() && !meal_allowed(ctx, m))
        .map(|m| m.name.clone())
        .collect()
}

/// Source tag for a generated plan.
pub fn generated_source() -> PlanSource {
    PlanSource::Auto
}
