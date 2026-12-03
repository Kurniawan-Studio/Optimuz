//! Household optimization pipeline.
//!
//! Ties the stages together in a fixed order and produces the single envelope
//! the frontend renders:
//!
//! 1. validate the payload — errors abort with `Invalid` and no solution,
//! 2. resolve the reference date and build the stock lots,
//! 3. take the user's consumption plan, or generate one,
//! 4. roll requirements up from the plan,
//! 5. allocate stock FEFO,
//! 6. optimize purchases inside the budget,
//! 7. derive waste risk, remaining stock and metrics,
//! 8. explain every decision the household can verify.

use super::date::{format_date, parse_date, resolve_today};
use super::fefo::{self, Lot};
use super::plan::{self, PlannerContext};
use super::purchase::{self, Deficit};
use super::types::*;
use crate::types::*;
use crate::util::*;
use std::collections::{BTreeMap, BTreeSet};

const EPS: f64 = 1e-7;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

fn validate(input: &HouseholdInput) -> Vec<Violation> {
    let mut v: Vec<Violation> = Vec::new();
    let p = &input.profile;

    if p.household_size == 0 || p.household_size > 100 {
        v.push(Violation {
            code: "BAD_HOUSEHOLD_SIZE".into(),
            field: "profile.household_size".into(),
            message: format!(
                "Jumlah anggota rumah tangga harus antara 1 dan 100, diterima {}.",
                p.household_size
            ),
            severity: Severity::Error,
        });
    }
    if p.period_days == 0 || p.period_days > 365 {
        v.push(Violation {
            code: "BAD_PERIOD".into(),
            field: "profile.period_days".into(),
            message: format!(
                "Periode perencanaan harus antara 1 dan 365 hari, diterima {}.",
                p.period_days
            ),
            severity: Severity::Error,
        });
    }
    if p.meals_per_day == 0 || p.meals_per_day > 6 {
        v.push(Violation {
            code: "BAD_MEALS_PER_DAY".into(),
            field: "profile.meals_per_day".into(),
            message: format!(
                "Jumlah makan per hari harus antara 1 dan 6, diterima {}.",
                p.meals_per_day
            ),
            severity: Severity::Error,
        });
    }
    require_finite(p.budget_idr, "profile.budget_idr", &mut v);
    require_non_negative(p.budget_idr, "profile.budget_idr", &mut v);
    require_finite(p.coverage_priority, "profile.coverage_priority", &mut v);
    if p.coverage_priority < 0.0 {
        v.push(Violation {
            code: "NEGATIVE_PRIORITY".into(),
            field: "profile.coverage_priority".into(),
            message: "Prioritas cakupan tidak boleh negatif.".into(),
            severity: Severity::Error,
        });
    }

    let mut seen_lot: BTreeSet<(String, String, String)> = BTreeSet::new();
    for (i, item) in input.inventory.iter().enumerate() {
        let f = format!("inventory[{i}]");
        require_non_empty(&item.id, &format!("{f}.id"), &mut v);
        require_non_empty(&item.name, &format!("{f}.name"), &mut v);
        require_finite(item.quantity, &format!("{f}.quantity"), &mut v);
        require_non_negative(item.quantity, &format!("{f}.quantity"), &mut v);
        require_finite(item.unit_price_idr, &format!("{f}.unit_price_idr"), &mut v);
        require_non_negative(item.unit_price_idr, &format!("{f}.unit_price_idr"), &mut v);

        // A malformed date is an error, never silently dropped: the household
        // explicitly supplied it and the plan depends on it.
        for (label, raw) in [
            ("purchased_on", item.purchased_on.as_deref()),
            ("expires_on", item.expires_on.as_deref()),
        ] {
            if let Some(text) = raw {
                if parse_date(text).is_none() {
                    v.push(Violation {
                        code: "BAD_DATE".into(),
                        field: format!("{f}.{label}"),
                        message: format!(
                            "'{text}' bukan tanggal YYYY-MM-DD yang valid. Periksa kembali tanggal pada '{name}'.",
                            name = item.name
                        ),
                        severity: Severity::Error,
                    });
                }
            }
        }

        if let (Some(buy), Some(exp)) = (item.purchased_on.as_deref(), item.expires_on.as_deref()) {
            if let (Some(b), Some(e)) = (parse_date(buy), parse_date(exp)) {
                if e < b {
                    v.push(Violation {
                        code: "EXPIRY_BEFORE_PURCHASE".into(),
                        field: format!("{f}.expires_on"),
                        message: format!(
                            "Tanggal kedaluwarsa '{}' lebih awal dari tanggal beli '{}' untuk '{}'.",
                            exp, buy, item.name
                        ),
                        severity: Severity::Warning,
                    });
                }
            }
        }

        if item.min_stock.is_some_and(|m| !m.is_finite() || m < 0.0) {
            v.push(Violation {
                code: "BAD_MIN_STOCK".into(),
                field: format!("{f}.min_stock"),
                message: format!("Batas stok minimum '{}' tidak valid.", item.name),
                severity: Severity::Error,
            });
        }

        if !seen_lot.insert((
            item.id.clone(),
            item.purchased_on.clone().unwrap_or_default(),
            item.expires_on.clone().unwrap_or_default(),
        )) {
            v.push(Violation {
                code: "DUPLICATE_LOT".into(),
                field: f,
                message: format!(
                    "Ada dua baris stok '{}' dengan tanggal beli dan kedaluwarsa identik. Gabungkan jumlahnya atau perbedakan tanggalnya.",
                    item.name
                ),
                severity: Severity::Warning,
            });
        }
    }

    let known: BTreeSet<&str> = input.inventory.iter().map(|i| i.id.as_str()).collect();
    for (i, meal) in input.meals.iter().enumerate() {
        let f = format!("meals[{i}]");
        require_non_empty(&meal.id, &format!("{f}.id"), &mut v);
        require_non_empty(&meal.name, &format!("{f}.name"), &mut v);
        if meal.requires.is_empty() {
            v.push(Violation {
                code: "MEAL_WITHOUT_INGREDIENTS".into(),
                field: f.clone(),
                message: format!("Masakan '{}' tidak memiliki daftar bahan.", meal.name),
                severity: Severity::Warning,
            });
        }
        for (j, need) in meal.requires.iter().enumerate() {
            require_non_empty(&need.ingredient_id, &format!("{f}.requires[{j}].ingredient_id"), &mut v);
            require_finite(need.qty, &format!("{f}.requires[{j}].qty"), &mut v);
            require_non_negative(need.qty, &format!("{f}.requires[{j}].qty"), &mut v);
            if !known.contains(need.ingredient_id.as_str()) {
                v.push(Violation {
                    code: "UNKNOWN_INGREDIENT".into(),
                    field: format!("{f}.requires[{j}].ingredient_id"),
                    message: format!(
                        "Masakan '{}' membutuhkan '{}' yang tidak ada di stok maupun daftar harga.",
                        meal.name, need.ingredient_id
                    ),
                    severity: Severity::Warning,
                });
            }
        }
    }

    let meal_ids: BTreeSet<&str> = input.meals.iter().map(|m| m.id.as_str()).collect();
    let exclusions: BTreeSet<&str> =
        input.profile.exclusions.iter().map(|s| s.as_str()).collect();
    for (i, entry) in input.menu.iter().enumerate() {
        let f = format!("menu[{i}]");
        if entry.day == 0 || entry.day > input.profile.period_days {
            v.push(Violation {
                code: "DAY_OUT_OF_RANGE".into(),
                field: format!("{f}.day"),
                message: format!(
                    "Hari {} di luar periode 1–{}.",
                    entry.day, input.profile.period_days
                ),
                severity: Severity::Error,
            });
        }
        if !meal_ids.contains(entry.meal_id.as_str()) {
            v.push(Violation {
                code: "UNKNOWN_MEAL".into(),
                field: format!("{f}.meal_id"),
                message: format!("Masakan '{}' tidak ditemukan di dataset.", entry.meal_id),
                severity: Severity::Error,
            });
        }
        if !entry.servings.is_finite() || entry.servings < 1.0 {
            v.push(Violation {
                code: "BAD_SERVINGS".into(),
                field: format!("{f}.servings"),
                message: "Jumlah porsi harus minimal 1.".into(),
                severity: Severity::Error,
            });
        }
        if let Some(meal) = input.meals.iter().find(|m| m.id == entry.meal_id) {
            let blocked = meal
                .requires
                .iter()
                .any(|n| exclusions.contains(n.ingredient_id.as_str()));
            if blocked {
                v.push(Violation {
                    code: "EXCLUDED_MEAL_PLANNED".into(),
                    field: f,
                    message: format!(
                        "Masakan '{}' dijadwalkan padahal mengandung bahan yang dikecualikan.",
                        meal.name
                    ),
                    severity: Severity::Error,
                });
            }
        }
    }

    for (i, quote) in input.prices.iter().enumerate() {
        require_non_empty(&quote.ingredient_id, &format!("prices[{i}].ingredient_id"), &mut v);
        require_finite(quote.unit_price_idr, &format!("prices[{i}].unit_price_idr"), &mut v);
        require_non_negative(quote.unit_price_idr, &format!("prices[{i}].unit_price_idr"), &mut v);
    }

    v
}

// ---------------------------------------------------------------------------
// Shared context
// ---------------------------------------------------------------------------

struct Run {
    today: String,
    today_day: i64,
    period_end: i64,
    lots: Vec<Lot>,
    prices: BTreeMap<String, f64>,
    /// Total quantity on hand per ingredient, before any allocation.
    stock: BTreeMap<String, f64>,
    expiry: BTreeMap<String, Option<i64>>,
    risk_days: u32,
}

fn build_run(input: &HouseholdInput) -> Run {
    let (today, today_day) = resolve_today(input.today.as_deref());
    let period_end = today_day + input.profile.period_days as i64 - 1;
    let risk_days = input.risk_days.unwrap_or(3);

    let lots: Vec<Lot> = input
        .inventory
        .iter()
        .enumerate()
        .map(|(i, item)| fefo::lot_from_item(item, i, today_day))
        .collect();

    // Price precedence: recorded stock price wins, then the editable list.
    let mut prices: BTreeMap<String, f64> = BTreeMap::new();
    for quote in &input.prices {
        prices.insert(quote.ingredient_id.clone(), quote.unit_price_idr.max(0.0));
    }
    for item in &input.inventory {
        if item.unit_price_idr > 0.0 {
            prices
                .entry(item.id.clone())
                .or_insert(item.unit_price_idr.max(0.0));
        } else {
            prices.entry(item.id.clone()).or_insert(0.0);
        }
    }

    let mut expiry: BTreeMap<String, Option<i64>> = BTreeMap::new();
    for lot in &lots {
        let slot = expiry.entry(lot.ingredient_id.clone()).or_insert(None);
        if let Some(e) = lot.expiry {
            match *slot {
                None => *slot = Some(e),
                Some(cur) if e < cur => *slot = Some(e),
                _ => {}
            }
        }
    }

    let mut stock: BTreeMap<String, f64> = BTreeMap::new();
    for lot in &lots {
        *stock.entry(lot.ingredient_id.clone()).or_insert(0.0) += lot.quantity;
    }

    Run {
        today,
        today_day,
        period_end,
        lots,
        prices,
        stock,
        expiry,
        risk_days,
    }
}

/// Rolls the plan up into per-ingredient, per-day requirements.
fn roll_requirements(
    input: &HouseholdInput,
    menu: &[MenuEntry],
) -> (BTreeMap<String, BTreeMap<u32, f64>>, BTreeMap<String, u32>) {
    let mut req: BTreeMap<String, BTreeMap<u32, f64>> = BTreeMap::new();
    let mut dependents: BTreeMap<String, u32> = BTreeMap::new();

    for entry in menu {
        let Some(meal) = input.meals.iter().find(|m| m.id == entry.meal_id) else {
            continue;
        };
        for need in &meal.requires {
            *req.entry(need.ingredient_id.clone())
                .or_default()
                .entry(entry.day)
                .or_insert(0.0) += need.qty * entry.servings;
            *dependents.entry(need.ingredient_id.clone()).or_insert(0) += 1;
        }
    }
    (req, dependents)
}

fn context_of(run: &Run, input: &HouseholdInput) -> Context {
    Context {
        today: run.today.clone(),
        period_days: input.profile.period_days,
        end_date: format_date(run.period_end),
        risk_days: run.risk_days,
    }
}

/// Projects raw menu entries into the reportable plan lines.
fn to_plan_lines(input: &HouseholdInput, menu: &[MenuEntry], generated: bool) -> Vec<MealPlanLine> {
    let source = if generated {
        PlanSource::Auto
    } else {
        PlanSource::Manual
    };
    let mut lines: Vec<MealPlanLine> = menu
        .iter()
        .map(|entry| {
            let meal = input.meals.iter().find(|m| m.id == entry.meal_id);
            MealPlanLine {
                day: entry.day,
                meal_id: entry.meal_id.clone(),
                meal_name: meal
                    .map(|m| m.name.clone())
                    .unwrap_or_else(|| entry.meal_id.clone()),
                servings: entry.servings,
                source: source.clone(),
                uses: meal
                    .map(|m| {
                        m.requires
                            .iter()
                            .map(|n| n.ingredient_id.clone())
                            .collect()
                    })
                    .unwrap_or_default(),
            }
        })
        .collect();
    lines.sort_by_key(|l| (l.day, l.meal_name.clone()));
    lines
}

// ---------------------------------------------------------------------------
// Analyze
// ---------------------------------------------------------------------------

/// Inventory-only analysis: value, expiry priority and low-stock warnings.
pub fn analyze(input: &HouseholdInput) -> SolveEnvelope<HouseholdAnalysis> {
    let algorithm = AlgorithmInfo {
        id: "inventory_analysis".into(),
        name: "Analisis Inventori".into(),
        description: "Menghitung nilai persediaan, urutan prioritas kedaluwarsa, dan peringatan stok rendah langsung dari data yang dimasukkan pengguna.".into(),
        complexity: "O(n) pada jumlah lot".into(),
        guarantees: "Semua angka adalah hasil hitungan atas data input; tidak ada proyeksi pasar atau nilai gizi yang ditambahkan.".into(),
    };

    let mut env: SolveEnvelope<HouseholdAnalysis> =
        SolveEnvelope::base("household_analyze", Sense::Minimize, algorithm);
    let timer = Timer::start();
    let log = StepLog::default();

    let v = validate(input);
    env.violations = v.clone();
    if has_errors(&v) {
        return env.finish(
            SolveStatus::Invalid,
            "Data inventori tidak valid.",
            "Periksa pelanggaran di bawah, perbaiki input, lalu jalankan ulang. Hasil analisis tidak dihitung agar tidak menyesatkan.",
        );
    }

    let run = build_run(input);
    let mut metrics = Metrics::default();
    let mut lots: Vec<LotInfo> = Vec::new();
    let mut expiring: Vec<ExpiringLine> = Vec::new();
    let mut by_category: BTreeMap<String, (f64, u32)> = BTreeMap::new();

    // Latest stock per ingredient drives the low-stock test.
    let mut totals: BTreeMap<String, (f64, String, String)> = BTreeMap::new();
    for (i, item) in input.inventory.iter().enumerate() {
        let entry = totals
            .entry(item.id.clone())
            .or_insert((0.0, item.name.clone(), item.unit.clone()));
        entry.0 += run.lots[i].quantity;
    }

    let mut low_stock: Vec<LowStockLine> = Vec::new();
    let mut seen_min: BTreeSet<String> = BTreeSet::new();
    for item in &input.inventory {
        let Some(min) = item.min_stock else { continue };
        if !seen_min.insert(item.id.clone()) {
            continue;
        }
        let (qty, name, unit) = totals.get(&item.id).cloned().unwrap_or((0.0, item.name.clone(), item.unit.clone()));
        if qty <= min + EPS {
            low_stock.push(LowStockLine {
                ingredient_id: item.id.clone(),
                name,
                qty,
                unit,
                min_stock: min,
                deficit: (min - qty).max(0.0),
            });
        }
    }
    low_stock.sort_by(|a, b| {
        (b.min_stock - b.qty)
            .partial_cmp(&(a.min_stock - a.qty))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    metrics.low_stock_count = low_stock.len() as u32;

    for (i, lot) in run.lots.iter().enumerate() {
        let value = lot.quantity * lot.unit_price_idr;
        metrics.inventory_value_idr += value;

        if lot.expiry.is_none() {
            metrics.undated_count += 1;
        }
        if let Some(d) = lot.days_to_expiry {
            if (0..=run.risk_days as i64).contains(&d) {
                metrics.expiring_count += 1;
            }
        }

        let basis = lot.basis.clone();
        lots.push(LotInfo {
            ingredient_id: lot.ingredient_id.clone(),
            name: lot.name.clone(),
            lot_index: lot.index,
            qty: lot.quantity,
            unit: lot.unit.clone(),
            value_idr: value,
            days_to_expiry: lot.days_to_expiry,
            basis: basis.clone(),
        });

        if let Some(d) = lot.days_to_expiry {
            if d <= run.risk_days as i64 {
                expiring.push(ExpiringLine {
                    ingredient_id: lot.ingredient_id.clone(),
                    name: lot.name.clone(),
                    lot_index: lot.index,
                    qty: lot.quantity,
                    unit: lot.unit.clone(),
                    value_idr: value,
                    expires_on: lot.expires_on.clone(),
                    days_to_expiry: lot.days_to_expiry,
                    basis,
                });
            }
        }

        let category = input
            .inventory
            .get(i)
            .map(|it| {
                if it.category.trim().is_empty() {
                    "tanpa kategori".to_string()
                } else {
                    it.category.clone()
                }
            })
            .unwrap_or_else(|| "tanpa kategori".to_string());
        let slot = by_category.entry(category).or_insert((0.0, 0));
        slot.0 += value;
        slot.1 += 1;
    }

    expiring.sort_by(|a, b| {
        a.days_to_expiry
            .cmp(&b.days_to_expiry)
            .then(a.name.cmp(&b.name))
    });
    lots.sort_by(|a, b| {
        a.days_to_expiry
            .cmp(&b.days_to_expiry)
            .then(a.name.cmp(&b.name))
    });

    let mut by_category_values: Vec<CategoryValue> = by_category
        .into_iter()
        .map(|(category, (value_idr, lots))| CategoryValue {
            category,
            value_idr,
            lots,
        })
        .collect();
    by_category_values.sort_by(|a, b| {
        b.value_idr
            .partial_cmp(&a.value_idr)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let reorder = reorder_lines(&low_stock, &run.prices);
    let analysis = HouseholdAnalysis {
        context: context_of(&run, input),
        metrics,
        low_stock,
        expiring,
        lots,
        by_category: by_category_values,
        reorder,
    };

    env.stats.time_ms = timer.elapsed();
    env.stats.input_size = input.inventory.len() as u64;
    env = env.with_steps(log);
    env.finish(
        SolveStatus::Optimal,
        &format!("{} lot dianalisis.", analysis.lots.len()),
        "Semua angka berasal langsung dari data yang dimasukkan: nilai persediaan = jumlah × harga beli tercatat, prioritas kedaluwarsa = selisih hari dari tanggal rujukan.",
    )
    .with_solution(analysis)
}

/// Turns "below minimum" lines into a restock suggestion priced at the
/// recorded unit price. The engine never invents a market price: when no price
/// is recorded the estimate is 0 and the row says so through its amount.
fn reorder_lines(
    low_stock: &[LowStockLine],
    prices: &BTreeMap<String, f64>,
) -> Vec<ReorderLine> {
    let mut lines: Vec<ReorderLine> = low_stock
        .iter()
        .filter(|line| line.deficit > EPS)
        .map(|line| {
            let unit_price = prices.get(&line.ingredient_id).copied().unwrap_or(0.0);
            ReorderLine {
                ingredient_id: line.ingredient_id.clone(),
                name: line.name.clone(),
                unit: line.unit.clone(),
                qty: line.deficit,
                min_stock: line.min_stock,
                estimated_cost_idr: line.deficit * unit_price,
            }
        })
        .collect();
    lines.sort_by(|a, b| {
        b.estimated_cost_idr
            .partial_cmp(&a.estimated_cost_idr)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.name.cmp(&b.name))
    });
    lines
}

// ---------------------------------------------------------------------------
// Optimize
// ---------------------------------------------------------------------------

/// Runs the full household optimization pipeline.
pub fn optimize(input: &HouseholdInput) -> SolveEnvelope<HouseholdSolution> {
    let algorithm = AlgorithmInfo {
        id: "fefo_lp_pipeline".into(),
        name: "Perencana FEFO + Simplex Belanja".into(),
        description: "Tiga tahap berurutan: (1) perencana menu greedy dengan pencarian lokal, (2) alokasi stok first-expiry-first-out yang meminimalkan barang kedaluwarsa, (3) program linear simplex dua fase untuk memilih pembelian yang didanai dalam anggaran.".into(),
        complexity: "O(P·M·I) untuk perencana, O(L·D) untuk alokasi, O(iterasi·m·n) untuk simplex".into(),
        guarantees: "Alokasi FEFO meminimalkan jumlah kedaluwarsa untuk menu yang sudah tetap. Simplex membuktikan optimum untuk pemilihan pembelian. Perencana menu adalah heuristik: hasilnya layak, bukan optimum global — statusnya dilaporkan sebagai Feasible.".into(),
    };

    let mut env: SolveEnvelope<HouseholdSolution> =
        SolveEnvelope::base("household_optimize", Sense::Minimize, algorithm);
    let timer = Timer::start();
    let mut log = StepLog::default();

    // ---- 1. validation ---------------------------------------------------
    let v = validate(input);
    env.violations = v.clone();
    if has_errors(&v) {
        return env.finish(
            SolveStatus::Invalid,
            "Masukan tidak valid — optimasi tidak dijalankan.",
            "Periksa daftar pelanggaran pada kolom status, perbaiki data yang ditandai, lalu jalankan ulang. Engine sengaja tidak menghasilkan rencana dari data yang rusak agar angka yang tampil dapat dipercaya.",
        );
    }

    let run = build_run(input);
    let ctx = context_of(&run, input);

    // ---- 2. consumption plan -------------------------------------------
    let planner_ctx = PlannerContext {
        profile: &input.profile,
        meals: &input.meals,
        prices: &run.prices,
        stock: &run.stock,
        expiry: &run.expiry,
        today_day: run.today_day,
        period_days: input.profile.period_days,
        policy: &input.planner,
    };

    let plan_generated = input.menu.is_empty();
    let (menu, plan_stats): (Vec<MenuEntry>, PlanStats) = if plan_generated {
        plan::plan_menu(&planner_ctx)
    } else {
        let menu = input.menu.clone();
        let slots_total = input.profile.period_days * input.profile.meals_per_day;
        let stats = plan::menu_stats(&menu, slots_total, "manual", false);
        (menu, stats)
    };

    if menu.is_empty() {
        let blocked = plan::blocked_meals(&planner_ctx);
        let detail = if !input.meals.is_empty() && !blocked.is_empty() {
            format!(
                "Semua {} masakan di dataset mengandung bahan yang Anda kecualikan: {}. longgar daftar pengecualian atau tambahkan masakan yang tidak memakai bahan tersebut.",
                blocked.len(),
                blocked.join(", ")
            )
        } else if input.meals.is_empty() {
            "Dataset masakan kosong. Tambahkan minimal satu masakan sebelum menjalankan optimasi.".to_string()
        } else {
            "Tidak ada masakan yang dapat dijadwalkan pada periode ini. Periksa periode, anggaran, dan daftar bahan yang dikecualikan.".to_string()
        };
        env.conflicts.push(Conflict {
            code: "NO_ADMISSIBLE_MEAL".into(),
            severity: Severity::Error,
            message: "Tidak ada rencana konsumsi yang dapat dibuat.".into(),
            involved: blocked.clone(),
            suggestion: detail.clone(),
        });
        return env.finish(
            SolveStatus::Infeasible,
            "Tidak ada rencana konsumsi yang layak.",
            &detail,
        );
    }

    log.push(
        "perencana",
        "Rencana konsumsi dibuat",
        &format!(
            "{} slot makan dijadwalkan untuk {} hari ({}).",
            menu.len(),
            input.profile.period_days,
            if plan_generated { "dihasilkan otomatis" } else { "dari input pengguna" }
        ),
        serde_json::json!({ "slots": menu.len(), "generated": plan_generated }),
    );

    // ---- 3. requirements -------------------------------------------------
    let (requirements, dependents) = roll_requirements(input, &menu);

    // ---- 4. FEFO allocation ---------------------------------------------
    let alloc = fefo::allocate(&run.lots, &requirements, run.today_day, run.period_end, &mut log);

    // ---- 5. purchase optimization ---------------------------------------
    let mut deficit_list: Vec<Deficit> = Vec::new();
    for (id, per_day) in &requirements {
        let mut required: f64 = per_day.values().sum();
        let covered = alloc
            .per_ingredient
            .get(id)
            .map(|o| o.covered)
            .unwrap_or(0.0);
        let name = run
            .lots
            .iter()
            .find(|l| l.ingredient_id == *id)
            .map(|l| l.name.clone())
            .or_else(|| {
                input
                    .inventory
                    .iter()
                    .find(|i| i.id == *id)
                    .map(|i| i.name.clone())
            })
            .unwrap_or_else(|| id.clone());
        let unit = fefo::unit_for(&input.inventory, id)
            .map(|s| s.to_string())
            .unwrap_or_else(|| "unit".to_string());

        // Countable goods cannot be bought in fractions: round the requirement
        // and the resulting gap up to the next whole unit.
        if fefo::unit_is_discrete(&unit) {
            required = required.ceil();
        }
        let mut deficit = (required - covered).max(0.0);
        if fefo::unit_is_discrete(&unit) {
            deficit = deficit.ceil();
        }

        deficit_list.push(Deficit {
            ingredient_id: id.clone(),
            name,
            unit,
            required,
            from_stock: covered,
            qty: deficit,
            price_idr: run.prices.get(id).copied().unwrap_or(0.0),
            dependents: dependents.get(id).copied().unwrap_or(0),
        });
    }
    deficit_list.sort_by(|a, b| {
        b.qty.partial_cmp(&a.qty).unwrap_or(std::cmp::Ordering::Equal)
    });

    let purchase = purchase::optimize_purchases(
        &deficit_list,
        input.profile.budget_idr,
        input.profile.coverage_priority,
        &input.options,
    );

    // ---- 6. waste risk, remaining stock, metrics -------------------------
    let mut waste_risk: Vec<WasteLine> = Vec::new();
    let mut remaining: Vec<RemainingLine> = Vec::new();
    let mut metrics = Metrics::default();

    let mut allocated_by_lot: BTreeMap<usize, f64> = BTreeMap::new();
    for outcome in alloc.per_ingredient.values() {
        for &(lot_idx, _, qty) in &outcome.allocations {
            *allocated_by_lot.entry(lot_idx).or_insert(0.0) += qty;
        }
    }

    for lot in &run.lots {
        let used = allocated_by_lot.get(&lot.index).copied().unwrap_or(0.0);
        let unallocated = (lot.quantity - used).max(0.0);
        metrics.inventory_value_idr += lot.quantity * lot.unit_price_idr;
        if lot.expiry.is_none() {
            metrics.undated_count += 1;
        }
        if let Some(d) = lot.days_to_expiry {
            if (0..=run.risk_days as i64).contains(&d) {
                metrics.expiring_count += 1;
            }
        }

        if unallocated > EPS {
            remaining.push(RemainingLine {
                ingredient_id: lot.ingredient_id.clone(),
                name: lot.name.clone(),
                lot_index: lot.index,
                qty: unallocated,
                unit: lot.unit.clone(),
                value_idr: unallocated * lot.unit_price_idr,
                expires_on: lot.expires_on.clone(),
                days_to_expiry: lot.days_to_expiry,
            });

            if let Some(e) = lot.expiry {
                let kind = if e <= run.period_end {
                    "expired_unused"
                } else if e <= run.today_day + run.risk_days as i64 {
                    "expiring_soon"
                } else {
                    // Outlives the plan and the risk window: not waste.
                    ""
                };
                if !kind.is_empty() {
                    let reason = if kind == "expired_unused" {
                        format!(
                            "Lot ini kedaluwarsa {} dan rencana hanya menghabiskan {:.4} dari {:.4} {}. Sisa {:.4} diperkirakan terbuang.",
                            lot.expires_on.clone().unwrap_or_default(),
                            used,
                            lot.quantity,
                            lot.unit,
                            unallocated
                        )
                    } else {
                        format!(
                            "Kedaluwarsa {} di luar periode rencana; {:.4} {} belum terpakai.",
                            lot.expires_on.clone().unwrap_or_default(),
                            unallocated,
                            lot.unit
                        )
                    };
                    waste_risk.push(WasteLine {
                        ingredient_id: lot.ingredient_id.clone(),
                        name: lot.name.clone(),
                        lot_index: lot.index,
                        qty: unallocated,
                        unit: lot.unit.clone(),
                        value_idr: unallocated * lot.unit_price_idr,
                        expires_on: lot.expires_on.clone(),
                        kind: kind.to_string(),
                        reason,
                    });
                }
            }
        }
    }

    waste_risk.sort_by(|a, b| {
        a.days_to_expiry_sort()
            .cmp(&b.days_to_expiry_sort())
    });
    remaining.sort_by(|a, b| {
        a.days_to_expiry
            .cmp(&b.days_to_expiry)
            .then(a.name.cmp(&b.name))
    });

    metrics.expired_value_idr = pos_zero(
        waste_risk
            .iter()
            .filter(|w| w.kind == "expired_unused")
            .map(|w| w.value_idr)
            .sum(),
    );
    metrics.at_risk_value_idr = pos_zero(waste_risk.iter().map(|w| w.value_idr).sum());

    // ---- 7. coverage -----------------------------------------------------
    let funded: BTreeSet<String> = purchase
        .purchases
        .iter()
        .filter(|p| p.qty > EPS)
        .map(|p| p.ingredient_id.clone())
        .collect();
    let partially_funded: BTreeSet<String> = purchase
        .rejected
        .iter()
        .map(|r| r.ingredient_id.clone())
        .collect();
    let covered_ingredient = |id: &str| funded.contains(id) && !partially_funded.contains(id);

    let mut servings_total = 0u32;
    let mut servings_covered = 0u32;
    for entry in &menu {
        servings_total += 1;
        let Some(meal) = input.meals.iter().find(|m| m.id == entry.meal_id) else {
            continue;
        };
        let ok = meal.requires.iter().all(|n| {
            let required: f64 = requirements
                .get(&n.ingredient_id)
                .map(|m| m.values().sum())
                .unwrap_or(0.0);
            let covered = alloc
                .per_ingredient
                .get(&n.ingredient_id)
                .map(|o| o.covered)
                .unwrap_or(0.0);
            if covered + EPS >= required {
                return true;
            }
            covered_ingredient(&n.ingredient_id)
        });
        if ok {
            servings_covered += 1;
        }
    }

    let required_units: f64 = requirements.values().map(|m| m.values().sum::<f64>()).sum();
    let covered_units: f64 = alloc
        .per_ingredient
        .values()
        .map(|o| o.covered)
        .sum::<f64>();
    let purchased_units: f64 = purchase.purchases.iter().map(|p| p.qty).sum();
    let total_covered = (covered_units + purchased_units).min(required_units);

    let coverage = CoverageReport {
        required_units,
        covered_units: total_covered,
        covered_pct: if required_units > EPS {
            (total_covered / required_units).min(1.0)
        } else {
            1.0
        },
        servings_covered,
        servings_total,
        unfunded_count: purchase.rejected.len() as u32,
    };

    // ---- 8. explanation --------------------------------------------------
    let mut notes: Vec<Note> = Vec::new();
    notes.extend(purchase.notes);

    // Expiry prioritisation.
    let mut urgent: Vec<&Lot> = run
        .lots
        .iter()
        .filter(|l| l.expiry.is_some())
        .collect();
    urgent.sort_by_key(|l| l.expiry.unwrap_or(i64::MAX));
    if let Some(top) = urgent.first() {
        let planned = alloc
            .per_ingredient
            .get(&top.ingredient_id)
            .map(|o| o.covered)
            .unwrap_or(0.0);
        notes.push(Note {
            code: "EXPIRY_PRIORITY".into(),
            title: format!("{} diprioritaskan", top.name),
            detail: format!(
                "Kedaluwarsa {} ({} hari lagi) — paling mendesak di antara {} lot bertanggal. Rencana mengalokasikan {:.4} {} ke hari-hari awal sebelum tanggal itu.",
                top.expires_on.clone().unwrap_or_default(),
                top.days_to_expiry.unwrap_or(0),
                urgent.len(),
                planned,
                top.unit
            ),
            kind: "why".into(),
            severity: "info".into(),
            refs: vec![top.ingredient_id.clone()],
        });
    }

    // Why purchases are necessary.
    let need_buy: Vec<&Deficit> = deficit_list.iter().filter(|d| d.qty > EPS).collect();
    if let Some(top) = need_buy.first() {
        notes.push(Note {
            code: "PURCHASE_NECESSARY".into(),
            title: format!("{} perlu dibeli", top.name),
            detail: format!(
                "Kebutuhan rencana {:.4} {}, stok yang dapat dialokasikan hanya {:.4} {} setelah alokasi FEFO, sehingga defisit {:.4} {}.",
                top.required, top.unit, top.from_stock, top.unit, top.qty, top.unit
            ),
            kind: "why".into(),
            severity: "info".into(),
            refs: vec![top.ingredient_id.clone()],
        });
    }

    // Waste trade-off.
    if metrics.expired_value_idr > EPS {
        notes.push(Note {
            code: "WASTE_ESTIMATED".into(),
            title: "Potensi pemborosan terhitung".into(),
            detail: format!(
                "Rp {:.0} bahan diperkirakan kedaluwarsa tanpa terpakai pada periode ini. Ini estimasi dari rencana, bukan catatan pemborosan nyata — pemborosan aktual dicatat terpisah pada modul Pemborosan.",
                metrics.expired_value_idr
            ),
            kind: "tradeoff".into(),
            severity: "warning".into(),
            refs: vec![],
        });
    } else {
        notes.push(Note {
            code: "WASTE_NONE".into(),
            title: "Tidak ada pemborosan terhitung".into(),
            detail: "Seluruh stok bertanggal teralokasikan habis sebelum kedaluwarsa menurut rencana ini.".into(),
            kind: "tradeoff".into(),
            severity: "ok".into(),
            refs: vec![],
        });
    }

    // Purchases never exceed need — verifiable claim.
    notes.push(Note {
        code: "NO_OVERBUY".into(),
        title: "Pembelian dibatasi kebutuhan".into(),
        detail: format!(
            "Setiap pembelian dibatasi defisit rencana, sehingga surplus pembelian dalam periode ini Rp 0. Total rencana belanja Rp {:.0} dari anggaran Rp {:.0}.",
            purchase.budget.planned_cost_idr, purchase.budget.budget_idr
        ),
        kind: "constraint".into(),
        severity: "ok".into(),
        refs: vec![],
    });

    // Blocked meals.
    let blocked = plan::blocked_meals(&planner_ctx);
    if !blocked.is_empty() {
        notes.push(Note {
            code: "EXCLUSIONS_APPLIED".into(),
            title: format!("{} masakan dikecualikan", blocked.len()),
            detail: format!(
                "Masakan berikut mengandung bahan yang dikecualikan dan tidak pernah masuk rencana: {}.",
                blocked.join(", ")
            ),
            kind: "constraint".into(),
            severity: "info".into(),
            refs: vec![],
        });
    }

    // ---- 9. status -------------------------------------------------------
    let solution = HouseholdSolution {
        context: ctx,
        menu: to_plan_lines(input, &menu, plan_generated),
        requirements: purchase.requirements,
        allocations: alloc.lines,
        purchases: purchase.purchases,
        rejected: purchase.rejected,
        waste_risk,
        remaining,
        budget: purchase.budget,
        coverage,
        metrics,
        notes,
        lp_lower_bound: purchase.lp_lower_bound,
        integrality_gap: purchase.integrality_gap,
        plan_generated,
        plan_stats,
    };

    env.stats.time_ms = timer.elapsed();
    env.stats.iterations = purchase.lp_iterations;
    env.stats.input_size = (input.inventory.len() + input.meals.len() + input.menu.len()) as u64;
    env.objective = Some(solution.budget.planned_cost_idr);
    // Steps are only attached when the caller asked for them; a disabled log
    // is discarded rather than silently reported as empty-but-recorded.
    if input.options.record_steps {
        env = env.with_steps(log);
    }

    let coverage_pct = solution.coverage.covered_pct * 100.0;
    let status = if plan_generated {
        // The menu came from a heuristic, so the run as a whole is not proven
        // optimal even though the purchase LP inside it is.
        SolveStatus::Feasible
    } else {
        purchase.status
    };

    let headline = if plan_generated {
        format!(
            "Rencana layak: cakupan {:.1}%, belanja Rp {:.0} dari anggaran Rp {:.0}.",
            coverage_pct,
            solution.budget.planned_cost_idr,
            solution.budget.budget_idr
        )
    } else {
        purchase.message.clone()
    };

    let explanation = format!(
        "Menu {} pada {} slot. Alokasi FEFO memakai stok paling cepat kedaluwarsa lebih dulu dan menyisakan Rp {:.0} berpotensi terbuang. Simplex memilih pembelian senilai Rp {:.0} dengan batas bawah LP Rp {:.0} (selisih {:.4}%). {}",
        if plan_generated { "dihasilkan heuristik" } else { "dari pengguna" },
        solution.menu.len(),
        solution.metrics.expired_value_idr,
        solution.budget.planned_cost_idr,
        solution.lp_lower_bound.unwrap_or(solution.budget.planned_cost_idr),
        solution.integrality_gap * 100.0,
        if solution.coverage.unfunded_count > 0 {
            format!("{} bahan belum terdanai karena anggaran.", solution.coverage.unfunded_count)
        } else {
            "Seluruh defisit terdanai.".to_string()
        }
    );

    env.finish(status, &headline, &explanation)
        .with_solution(solution)
}

/// Budget sensitivity sweep: re-solves the full pipeline at several budget
/// multipliers. Every point is a complete engine run — never an interpolation
/// or a browser-side estimate — so the table can be trusted as "what the same
/// household would get with this budget".
pub fn sensitivity(req: &SensitivityInput) -> SolveEnvelope<SensitivityReport> {
    let algorithm = AlgorithmInfo {
        id: "budget_sensitivity".into(),
        name: "Sapuan Sensitivitas Anggaran".into(),
        description: "Menjalankan ulang seluruh pipeline optimasi pada beberapa tingkat anggaran untuk menunjukkan bagaimana cakupan, belanja, dan risiko sampah berubah.".into(),
        complexity: "O(K · biaya satu optimasi), K = jumlah titik anggaran".into(),
        guarantees: "Setiap titik adalah hasil solver penuh pada anggaran tersebut, bukan interpolasi. Status tiap titik mengikuti status optimasi aslinya.".into(),
    };

    let mut env: SolveEnvelope<SensitivityReport> =
        SolveEnvelope::base("household_sensitivity", Sense::Minimize, algorithm);
    let timer = Timer::start();

    let factors = if req.factors.is_empty() {
        vec![0.75, 1.0, 1.25]
    } else {
        req.factors.clone()
    };

    let mut violations = validate(&req.input);
    for (i, factor) in factors.iter().enumerate() {
        if !factor.is_finite() || *factor < 0.0 {
            violations.push(Violation {
                code: "BAD_BUDGET_FACTOR".into(),
                field: format!("factors[{i}]"),
                message: "Faktor anggaran harus angka nol atau lebih.".into(),
                severity: Severity::Error,
            });
        }
    }
    env.violations = violations.clone();
    if has_errors(&violations) {
        return env.finish(
            SolveStatus::Invalid,
            "Permintaan sapuan tidak valid.",
            "Perbaiki pelanggaran di bawah, lalu jalankan sapuan ulang. Tidak ada titik anggaran yang dihitung dari data rusak.",
        );
    }

    let baseline = req.input.profile.budget_idr;
    let mut points: Vec<SensitivityPoint> = Vec::with_capacity(factors.len());

    for factor in factors {
        let mut scaled = req.input.clone();
        scaled.profile.budget_idr = (baseline * factor).max(0.0);
        scaled.options.record_steps = false;
        let out = optimize(&scaled);

        let point = if let Some(sol) = out.solution.as_ref() {
            SensitivityPoint {
                budget_idr: scaled.profile.budget_idr,
                budget_factor: factor,
                status: out.status,
                feasible: out.feasible,
                optimal: out.optimal,
                planned_cost_idr: Some(sol.budget.planned_cost_idr),
                headroom_idr: Some(sol.budget.headroom_idr),
                coverage_pct: Some(sol.coverage.covered_pct),
                waste_value_idr: Some(sol.metrics.expired_value_idr),
                unfunded_count: Some(sol.coverage.unfunded_count),
                message: out.message.clone(),
            }
        } else {
            SensitivityPoint {
                budget_idr: scaled.profile.budget_idr,
                budget_factor: factor,
                status: out.status,
                feasible: out.feasible,
                optimal: out.optimal,
                planned_cost_idr: None,
                headroom_idr: None,
                coverage_pct: None,
                waste_value_idr: None,
                unfunded_count: None,
                message: out.message.clone(),
            }
        };
        points.push(point);
    }

    points.sort_by(|a, b| {
        a.budget_idr
            .partial_cmp(&b.budget_idr)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let baseline_coverage_pct = points
        .iter()
        .find(|p| (p.budget_factor - 1.0).abs() < 1e-9)
        .or_else(|| points.first())
        .and_then(|p| p.coverage_pct);

    let report = SensitivityReport {
        baseline_budget_idr: baseline,
        baseline_coverage_pct,
        points,
    };

    env.stats.time_ms = timer.elapsed();
    env.stats.input_size = report.points.len() as u64;
    let successes = report.points.iter().filter(|p| p.feasible).count();
    env.finish(
        SolveStatus::Optimal,
        &format!(
            "{} dari {} titik anggaran menghasilkan rencana layak.",
            successes,
            report.points.len()
        ),
        "Setiap baris dihitung dengan solver yang sama seperti optimasi utama. Baseline adalah anggaran yang sedang aktif pada profil.",
    )
    .with_solution(report)
}

/// Helper so waste lines sort by expiry without carrying the raw day number.
trait WasteSort {
    fn days_to_expiry_sort(&self) -> i64;
}

impl WasteSort for WasteLine {
    fn days_to_expiry_sort(&self) -> i64 {
        // `expires_on` is a validated YYYY-MM-DD produced by the engine, so the
        // lexicographic order of the string equals chronological order.
        self.expires_on
            .clone()
            .and_then(|s| parse_date(&s))
            .unwrap_or(i64::MAX)
    }
}
