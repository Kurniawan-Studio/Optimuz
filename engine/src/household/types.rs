//! Typed data contract for the household food & budget optimizer.
//!
//! Everything that crosses the WASM boundary is described here so the shape is
//! explicit, serializable and testable on both sides of the bridge.

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/// Household profile and planning constraints.
#[derive(Deserialize, Debug, Clone)]
pub struct Profile {
    /// Number of people eating from this plan. Must be >= 1.
    pub household_size: u32,
    /// Planning horizon in days. Must be >= 1.
    pub period_days: u32,
    /// Servings planned per day. Defaults to 3 (breakfast/lunch/dinner).
    #[serde(default = "default_meals_per_day")]
    pub meals_per_day: u32,
    /// Grocery budget for the whole period, in IDR.
    pub budget_idr: f64,
    /// Ingredient ids the household likes; used only as a planning preference.
    #[serde(default)]
    pub preferences: Vec<String>,
    /// Ingredient ids that must never be planned or purchased.
    #[serde(default)]
    pub exclusions: Vec<String>,
    /// Coverage priority `beta` (>= 0). Raises the penalty of leaving an
    /// ingredient uncovered, so staples that many meals depend on are funded
    /// first when the budget is tight. Default 0.25.
    #[serde(default = "default_beta")]
    pub coverage_priority: f64,
}

fn default_meals_per_day() -> u32 {
    3
}
fn default_beta() -> f64 {
    0.25
}

/// One stock lot of an ingredient.
///
/// Lots sharing an `id` are the same ingredient bought at different times.
/// An expiry is only ever present when the user supplied one; `usable_days`
/// is the explicitly labelled estimated usable period.
#[derive(Deserialize, Debug, Clone)]
pub struct InvItem {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub category: String,
    /// Quantity currently on hand. Must be >= 0.
    pub quantity: f64,
    /// Unit label, e.g. `kg`, `liter`, `pcs`.
    pub unit: String,
    /// Purchase price per unit in IDR. Must be >= 0.
    pub unit_price_idr: f64,
    #[serde(default)]
    pub purchased_on: Option<String>,
    /// Real expiration date `YYYY-MM-DD`. Never invented by the engine.
    #[serde(default)]
    pub expires_on: Option<String>,
    /// Explicitly labelled estimated usable period in days from purchase.
    #[serde(default)]
    pub usable_days: Option<u32>,
    /// Low-stock threshold in the item's own unit.
    #[serde(default)]
    pub min_stock: Option<f64>,
}

/// Quantity of one ingredient needed for a single serving of a meal.
#[derive(Deserialize, Debug, Clone)]
pub struct Need {
    pub ingredient_id: String,
    pub qty: f64,
}

/// A meal definition from the transparent, user-editable dataset.
#[derive(Deserialize, Debug, Clone)]
pub struct MealDef {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub category: String,
    pub requires: Vec<Need>,
}

/// One planned meal on one day.
#[derive(Deserialize, Debug, Clone)]
pub struct MenuEntry {
    /// 1-based day inside the planning period.
    pub day: u32,
    pub meal_id: String,
    /// Number of servings. Must be >= 1.
    pub servings: f64,
}

/// A price quote for an ingredient the household does not currently hold.
///
/// Prices always come from the user or from the clearly labelled editable
/// sample dataset — the engine never fetches or invents market prices.
#[derive(Deserialize, Debug, Clone)]
pub struct PriceQuote {
    pub ingredient_id: String,
    pub unit_price_idr: f64,
}

/// Strategy the greedy consumption planner should follow.
///
/// The strategy does not change what is feasible: exclusions and the budget
/// remain hard rules. It changes the *marginal score* the planner maximises
/// while filling slots, so two households with identical stock can receive
/// different — equally valid — menus.
#[derive(Deserialize, Debug, Clone)]
pub struct PlannerPolicy {
    /// `seimbang` | `hemat` | `stok` | `variasi`.
    #[serde(default = "default_planner_strategy")]
    pub strategy: String,
    /// Extra variety multiplier (0..3) applied on top of the strategy weight.
    #[serde(default = "default_variety")]
    pub variety: f64,
}

fn default_planner_strategy() -> String {
    "seimbang".to_string()
}
fn default_variety() -> f64 {
    1.0
}

impl Default for PlannerPolicy {
    fn default() -> Self {
        PlannerPolicy {
            strategy: default_planner_strategy(),
            variety: default_variety(),
        }
    }
}

/// Root payload for `household_optimize` and `household_analyze`.
#[derive(Deserialize, Debug, Clone)]
pub struct HouseholdInput {
    pub profile: Profile,
    #[serde(default)]
    pub inventory: Vec<InvItem>,
    /// Transparent meal dataset used for planning and requirement roll-up.
    #[serde(default)]
    pub meals: Vec<MealDef>,
    /// Editable price list for ingredients that are out of stock.
    #[serde(default)]
    pub prices: Vec<PriceQuote>,
    /// User-authored consumption plan. When empty the engine generates one.
    #[serde(default)]
    pub menu: Vec<MenuEntry>,
    /// Reference date `YYYY-MM-DD`. When absent the engine uses the clock,
    /// but tests always pass it so results stay deterministic.
    #[serde(default)]
    pub today: Option<String>,
    /// Days before expiry that count as "at risk" in the analysis view.
    #[serde(default = "default_risk_days")]
    pub risk_days: Option<u32>,
    /// Heuristic planner preferences. Defaulted so older payloads stay valid.
    #[serde(default)]
    pub planner: PlannerPolicy,
    #[serde(default)]
    pub options: crate::types::SolveOptions,
}

fn default_risk_days() -> Option<u32> {
    Some(3)
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/// How a meal entered the plan.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PlanSource {
    /// Generated by the planner heuristic.
    Auto,
    /// Supplied or edited by the user.
    Manual,
}

/// One meal slot in the consumption plan.
#[derive(Serialize, Clone, Debug)]
pub struct MealPlanLine {
    pub day: u32,
    pub meal_id: String,
    pub meal_name: String,
    pub servings: f64,
    pub source: PlanSource,
    /// Ingredient ids this serving draws on.
    pub uses: Vec<String>,
}

/// Ingredient requirement rolled up from the consumption plan.
#[derive(Serialize, Clone, Debug)]
pub struct RequirementLine {
    pub ingredient_id: String,
    pub name: String,
    pub unit: String,
    /// Total quantity the plan needs over the period.
    pub required: f64,
    /// Quantity satisfied from existing stock by FEFO allocation.
    pub from_stock: f64,
    /// `max(0, required - from_stock)`.
    pub deficit: f64,
    /// `from_stock / required` in 0..1, or 1.0 when nothing is required.
    pub covered_pct: f64,
    /// Number of planned servings that depend on this ingredient.
    pub dependents: u32,
}

/// One FEFO allocation decision.
#[derive(Serialize, Clone, Debug)]
pub struct AllocationLine {
    pub ingredient_id: String,
    pub lot_index: usize,
    pub qty: f64,
    /// Day the quantity is scheduled for consumption.
    pub day: u32,
    pub expires_on: Option<String>,
    pub reason: String,
}

/// A stock lot that will not be fully consumed before it expires.
#[derive(Serialize, Clone, Debug)]
pub struct WasteLine {
    pub ingredient_id: String,
    pub name: String,
    pub lot_index: usize,
    pub qty: f64,
    pub unit: String,
    pub value_idr: f64,
    pub expires_on: Option<String>,
    /// `expired_unused` = computed from the plan; `expiring_soon` = at risk.
    pub kind: String,
    pub reason: String,
}

/// A purchase decision.
#[derive(Serialize, Clone, Debug)]
pub struct PurchaseLine {
    pub ingredient_id: String,
    pub name: String,
    pub unit: String,
    pub qty: f64,
    pub unit_price_idr: f64,
    pub cost_idr: f64,
    /// Penalty price of leaving one unit of this ingredient uncovered.
    pub penalty_idr: f64,
    /// `penalty_idr / unit_price_idr`, the funding priority ratio.
    pub priority: f64,
    pub reason: String,
}

/// A deficit the budget could not fund — the rejected alternative.
#[derive(Serialize, Clone, Debug)]
pub struct RejectedLine {
    pub ingredient_id: String,
    pub name: String,
    pub unit: String,
    pub unfunded_qty: f64,
    pub cost_idr: f64,
    pub priority: f64,
    pub reason: String,
}

/// A stock lot still on hand after the plan runs.
#[derive(Serialize, Clone, Debug)]
pub struct RemainingLine {
    pub ingredient_id: String,
    pub name: String,
    pub lot_index: usize,
    pub qty: f64,
    pub unit: String,
    pub value_idr: f64,
    pub expires_on: Option<String>,
    /// Days until expiry from the reference date; `None` when undated.
    pub days_to_expiry: Option<i64>,
}

/// Budget accounting for the run.
#[derive(Serialize, Clone, Debug)]
pub struct BudgetReport {
    pub budget_idr: f64,
    pub planned_cost_idr: f64,
    /// `planned_cost / budget`, 0 when budget is 0.
    pub utilization: f64,
    /// `max(0, budget - planned_cost)`.
    pub headroom_idr: f64,
    /// Cost of funding every remaining deficit — what a sufficient budget
    /// would need. Equal to `planned_cost` when nothing is left unfunded.
    pub full_coverage_cost_idr: f64,
    /// Shortfall against full coverage; 0 when fully funded.
    pub shortfall_idr: f64,
    /// Marginal value of one extra rupiah of budget, in penalty units.
    /// 0 when the budget constraint is not binding.
    pub budget_shadow_price: f64,
    pub binding: bool,
}

/// Coverage accounting for the run.
#[derive(Serialize, Clone, Debug)]
pub struct CoverageReport {
    pub required_units: f64,
    pub covered_units: f64,
    pub covered_pct: f64,
    /// Servings fully covered by stock plus purchases.
    pub servings_covered: u32,
    pub servings_total: u32,
    /// Number of ingredients with an unfunded deficit.
    pub unfunded_count: u32,
}

/// Small numeric roll-ups used by the dashboard.
#[derive(Serialize, Clone, Debug, Default)]
pub struct Metrics {
    /// Retail value of all stock on hand at recorded unit prices.
    pub inventory_value_idr: f64,
    /// Estimated value of stock that expires unused under this plan.
    pub expired_value_idr: f64,
    /// Estimated value of stock expiring inside the risk window.
    pub at_risk_value_idr: f64,
    /// Ingredients at or below their low-stock threshold.
    pub low_stock_count: u32,
    /// Lots with a dated expiry inside the risk window.
    pub expiring_count: u32,
    /// Lots with no expiry data at all.
    pub undated_count: u32,
}

/// A single explanation entry produced by the explanation engine.
#[derive(Serialize, Clone, Debug)]
pub struct Note {
    /// Stable code, e.g. `BUDGET_BINDING`.
    pub code: String,
    pub title: String,
    pub detail: String,
    /// `why` | `constraint` | `rejected` | `tradeoff` | `info`.
    pub kind: String,
    pub severity: String,
    /// Ingredient or meal ids the note refers to.
    pub refs: Vec<String>,
}

/// Reference date plus the day offsets used across the run.
#[derive(Serialize, Clone, Debug)]
pub struct Context {
    pub today: String,
    pub period_days: u32,
    pub end_date: String,
    pub risk_days: u32,
}

/// Quantitative quality report for the consumption plan. Produced by the
/// planner itself so the frontend never has to recount meal slots in JS.
#[derive(Serialize, Clone, Debug, Default)]
pub struct PlanStats {
    /// `seimbang` | `hemat` | `stok` | `variasi` | `manual`.
    pub strategy: String,
    pub slots_total: u32,
    pub slots_filled: u32,
    pub distinct_meals: u32,
    pub max_repeats: u32,
    /// True when the greedy planner could not fill a slot because the budget
    /// would have been exceeded.
    pub budget_limited: bool,
}

/// Full solution payload.
#[derive(Serialize, Clone, Debug)]
pub struct HouseholdSolution {
    pub context: Context,
    pub menu: Vec<MealPlanLine>,
    pub requirements: Vec<RequirementLine>,
    pub allocations: Vec<AllocationLine>,
    pub purchases: Vec<PurchaseLine>,
    pub rejected: Vec<RejectedLine>,
    pub waste_risk: Vec<WasteLine>,
    pub remaining: Vec<RemainingLine>,
    pub budget: BudgetReport,
    pub coverage: CoverageReport,
    pub metrics: Metrics,
    pub notes: Vec<Note>,
    /// Lower bound on the objective from the LP relaxation, before integer
    /// repair. `None` when no purchase problem was built.
    pub lp_lower_bound: Option<f64>,
    /// `(final_objective - lp_lower_bound) / |lp_lower_bound|`, 0 when exact.
    pub integrality_gap: f64,
    /// True when the consumption plan was generated by the heuristic rather
    /// than supplied by the user.
    pub plan_generated: bool,
    /// Measured diversity and fill rate of the menu that was actually used.
    pub plan_stats: PlanStats,
}

/// Inventory-only analysis payload (no purchase optimization).
#[derive(Serialize, Clone, Debug)]
pub struct HouseholdAnalysis {
    pub context: Context,
    pub metrics: Metrics,
    pub low_stock: Vec<LowStockLine>,
    pub expiring: Vec<ExpiringLine>,
    pub lots: Vec<LotInfo>,
    /// Total recorded value per category.
    pub by_category: Vec<CategoryValue>,
    /// Suggested restock quantities and their cost at the recorded prices.
    pub reorder: Vec<ReorderLine>,
}

/// One restock suggestion derived from a low-stock line.
#[derive(Serialize, Clone, Debug)]
pub struct ReorderLine {
    pub ingredient_id: String,
    pub name: String,
    pub unit: String,
    pub qty: f64,
    pub min_stock: f64,
    pub estimated_cost_idr: f64,
}

/// One budget point in the sensitivity sweep. Every point is a complete
/// engine solve at that budget — never an interpolation or a browser guess.
#[derive(Serialize, Clone, Debug)]
pub struct SensitivityPoint {
    pub budget_idr: f64,
    pub budget_factor: f64,
    pub status: crate::types::SolveStatus,
    pub feasible: bool,
    pub optimal: bool,
    pub planned_cost_idr: Option<f64>,
    pub headroom_idr: Option<f64>,
    pub coverage_pct: Option<f64>,
    pub waste_value_idr: Option<f64>,
    pub unfunded_count: Option<u32>,
    pub message: String,
}

/// Result of `household_sensitivity`.
#[derive(Serialize, Clone, Debug)]
pub struct SensitivityReport {
    pub baseline_budget_idr: f64,
    pub baseline_coverage_pct: Option<f64>,
    pub points: Vec<SensitivityPoint>,
}

/// Request wrapper for `household_sensitivity`.
#[derive(Deserialize, Debug, Clone)]
pub struct SensitivityInput {
    pub input: HouseholdInput,
    /// Budget multipliers relative to the active budget, e.g. `[0.5, 1, 1.5]`.
    #[serde(default)]
    pub factors: Vec<f64>,
}

#[derive(Serialize, Clone, Debug)]
pub struct LowStockLine {
    pub ingredient_id: String,
    pub name: String,
    pub qty: f64,
    pub unit: String,
    pub min_stock: f64,
    pub deficit: f64,
}

#[derive(Serialize, Clone, Debug)]
pub struct ExpiringLine {
    pub ingredient_id: String,
    pub name: String,
    pub lot_index: usize,
    pub qty: f64,
    pub unit: String,
    pub value_idr: f64,
    pub expires_on: Option<String>,
    pub days_to_expiry: Option<i64>,
    /// `dated` = real expiry given by the user; `estimated` = usable period;
    /// `undated` = no expiry information at all.
    pub basis: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct LotInfo {
    pub ingredient_id: String,
    pub name: String,
    pub lot_index: usize,
    pub qty: f64,
    pub unit: String,
    pub value_idr: f64,
    pub days_to_expiry: Option<i64>,
    pub basis: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct CategoryValue {
    pub category: String,
    pub value_idr: f64,
    pub lots: u32,
}
