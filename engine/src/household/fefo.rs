//! First-Expire-First-Out (FEFO) stock allocation.
//!
//! Given fixed daily requirements, the allocator decides which lot serves which
//! day so that the quantity left to spoil is minimised.
//!
//! Lots are processed in ascending expiry order and each is pushed into the
//! earliest unserved day that still falls inside its usable window. Because
//! every lot can serve a *prefix* of days (`1 ..= expiry`), this greedy order
//! is optimal: any optimal assignment can be transformed into the greedy one
//! without reducing the served quantity. `tests/household.rs` verifies that
//! claim against exhaustive enumeration on small instances.

use super::date::{format_date, is_discrete_unit, parse_date};
use super::types::*;
use crate::types::StepLog;
use std::collections::BTreeMap;

/// Tolerance for floating point quantity comparisons.
const QTY_EPS: f64 = 1e-9;

/// A stock lot as seen by the allocator.
#[derive(Clone, Debug)]
pub struct Lot {
    /// Index into the original `inventory` vector.
    pub index: usize,
    pub ingredient_id: String,
    pub name: String,
    pub unit: String,
    pub quantity: f64,
    pub unit_price_idr: f64,
    /// Absolute day number of expiry, or `None` when the user supplied no
    /// expiry and no estimated usable period.
    pub expiry: Option<i64>,
    /// `dated` = user supplied a real date, `estimated` = usable period,
    /// `undated` = no expiry information.
    pub basis: String,
    pub expires_on: Option<String>,
    pub days_to_expiry: Option<i64>,
}

/// Per-ingredient outcome of the allocation.
#[derive(Clone, Debug, Default)]
pub struct IngredientOutcome {
    /// Quantity scheduled for consumption inside the plan.
    pub covered: f64,
    /// Quantity stranded in a lot that expires on or before the period end.
    pub expired_unused: f64,
    /// Quantity still on hand that outlives the planning window (or is undated).
    pub leftover: f64,
    /// `(lot index, plan day, quantity)` decisions.
    pub allocations: Vec<(usize, u32, f64)>,
    /// Required quantity per plan day, ascending.
    pub demand: Vec<(u32, f64)>,
    pub required: f64,
}

#[derive(Default)]
pub struct AllocationResult {
    pub per_ingredient: BTreeMap<String, IngredientOutcome>,
    pub lines: Vec<AllocationLine>,
}

/// Builds the expiry view of one inventory item.
///
/// A real expiry date always wins. Otherwise an explicitly supplied
/// `usable_days` is measured from the purchase date (falling back to the
/// reference date when the purchase date is missing). When neither exists the
/// lot is `undated` — the engine never invents an expiration.
pub fn lot_from_item(item: &InvItem, index: usize, today_day: i64) -> Lot {
    let mut expiry: Option<i64> = None;
    let mut basis = "undated";

    if let Some(raw) = item.expires_on.as_deref() {
        if let Some(day) = parse_date(raw) {
            expiry = Some(day);
            basis = "dated";
        }
    } else if let Some(days) = item.usable_days {
        let start = item
            .purchased_on
            .as_deref()
            .and_then(parse_date)
            .unwrap_or(today_day);
        expiry = Some(start + days as i64);
        basis = "estimated";
    }

    Lot {
        index,
        ingredient_id: item.id.clone(),
        name: item.name.clone(),
        unit: item.unit.clone(),
        quantity: item.quantity.max(0.0),
        unit_price_idr: item.unit_price_idr.max(0.0),
        expiry,
        basis: basis.to_string(),
        expires_on: expiry.map(format_date),
        days_to_expiry: expiry.map(|e| e - today_day),
    }
}

/// Sort key: dated lots first (soonest expiry first), undated lots last.
fn fefo_key(lot: &Lot) -> (u8, i64) {
    match lot.expiry {
        Some(e) => (0, e),
        None => (1, i64::MAX),
    }
}

/// Absolute day number of plan day `day` when the plan starts on `start_day`.
#[inline]
pub fn abs_day(start_day: i64, day: u32) -> i64 {
    start_day + day as i64 - 1
}

/// Allocates every lot to the planned demand under FEFO.
///
/// * `requirements` maps ingredient id -> (plan day -> quantity required).
/// * `start_day` is the absolute day number of plan day 1 (usually "today").
/// * `period_end` is the absolute day of the final plan day; a lot expiring on
///   or before it that still holds stock counts as `expired_unused`.
pub fn allocate(
    lots: &[Lot],
    requirements: &BTreeMap<String, BTreeMap<u32, f64>>,
    start_day: i64,
    period_end: i64,
    log: &mut StepLog,
) -> AllocationResult {
    let mut result = AllocationResult::default();

    // Group lot positions by ingredient; ingredients with demand but no stock
    // are still visited so their requirement is reported as fully uncovered.
    let mut by_ingredient: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (pos, lot) in lots.iter().enumerate() {
        by_ingredient
            .entry(lot.ingredient_id.clone())
            .or_default()
            .push(pos);
    }
    for id in requirements.keys() {
        by_ingredient.entry(id.clone()).or_default();
    }

    for (ingredient_id, mut positions) in by_ingredient {
        positions.sort_by_key(|&p| fefo_key(&lots[p]));

        let empty = BTreeMap::new();
        let demand_map = requirements.get(&ingredient_id).unwrap_or(&empty);

        let mut remaining: Vec<(u32, f64)> = demand_map
            .iter()
            .map(|(&d, &q)| (d, q))
            .filter(|(_, q)| *q > QTY_EPS)
            .collect();
        remaining.sort_by_key(|&(d, _)| d);

        let mut outcome = IngredientOutcome {
            required: remaining.iter().map(|&(_, q)| q).sum(),
            demand: remaining.clone(),
            ..Default::default()
        };

        for &pos in &positions {
            let lot = &lots[pos];
            let mut available = lot.quantity;
            if available <= QTY_EPS {
                continue;
            }

            for entry in remaining.iter_mut() {
                if available <= QTY_EPS {
                    break;
                }
                let day = entry.0;
                if entry.1 <= QTY_EPS {
                    continue;
                }
                // Expired stock cannot be served on or after its expiry day.
                if let Some(e) = lot.expiry {
                    if abs_day(start_day, day) > e {
                        break;
                    }
                }
                let take = available.min(entry.1);
                if take <= QTY_EPS {
                    continue;
                }
                available -= take;
                entry.1 -= take;
                outcome.covered += take;
                outcome.allocations.push((lot.index, day, take));
                let expiry_label = lot
                    .expires_on
                    .clone()
                    .unwrap_or_else(|| "tidak bertanggal".into());
                result.lines.push(AllocationLine {
                    ingredient_id: ingredient_id.clone(),
                    lot_index: lot.index,
                    qty: take,
                    day,
                    expires_on: lot.expires_on.clone(),
                    reason: format!("Lot kedaluwarsa {expiry_label} — dipakai paling awal pada hari {day}."),
                });
                log.push(
                    "alokasi",
                    &format!("Alokasi {}", lot.name),
                    &format!(
                        "{take:.4} {} dialokasikan ke hari {day} (kedaluwarsa {expiry_label}).",
                        lot.unit
                    ),
                    serde_json::json!({
                        "ingredient": ingredient_id,
                        "lot": lot.index,
                        "day": day,
                        "qty": take,
                        "expiry": lot.expires_on,
                    }),
                );
            }

            // Whatever is left either spoils inside the window or survives it.
            if available > QTY_EPS {
                match lot.expiry {
                    Some(e) if e <= period_end => outcome.expired_unused += available,
                    _ => outcome.leftover += available,
                }
            }
        }

        result.per_ingredient.insert(ingredient_id.clone(), outcome);
    }

    result
}

/// Total value of a set of lots at their recorded unit prices.
pub fn value_of(lots: &[Lot]) -> f64 {
    lots.iter().map(|l| l.quantity * l.unit_price_idr).sum()
}

/// Unit label recorded for an ingredient, searched through the inventory.
pub fn unit_for<'a>(items: &'a [InvItem], id: &str) -> Option<&'a str> {
    items.iter().find(|i| i.id == id).map(|i| i.unit.as_str())
}

/// True when purchases of this unit must be whole numbers.
pub fn unit_is_discrete(unit: &str) -> bool {
    is_discrete_unit(unit)
}
