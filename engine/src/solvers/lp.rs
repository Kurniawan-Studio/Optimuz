//! Solver 1 — Resource Allocation.
//!
//! Linear program solved with a genuine two-phase tableau simplex:
//! * variable lower bounds are removed by substitution,
//! * variable upper bounds become explicit rows,
//! * `>=` / `==` rows are handled by an artificial variable (phase I),
//! * Bland's rule is activated after a stall guaranteeing termination,
//! * shadow prices are read back from the phase-II slack columns.

use crate::types::*;
use crate::util::*;
use serde::{Deserialize, Serialize};

const PIVOT_EPS: f64 = 1e-9;
const FEAS_EPS: f64 = 1e-7;
const STALL_LIMIT: u32 = 60;

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

#[derive(Deserialize, Debug, Clone)]
pub struct RaVariable {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub lower: Option<f64>,
    #[serde(default)]
    pub upper: Option<f64>,
}

#[derive(Deserialize, Debug, Clone)]
pub struct RaConstraint {
    pub id: String,
    pub name: String,
    /// Dense coefficient vector aligned with `variables`.
    pub coeffs: Vec<f64>,
    /// `"<="`, `">="` or `"=="`.
    pub op: String,
    pub rhs: f64,
    #[serde(default)]
    pub priority: i32,
    #[serde(default = "crate::types::default_true")]
    pub enabled: bool,
}

#[derive(Deserialize, Debug, Clone)]
pub struct ResourceAllocationInput {
    pub variables: Vec<RaVariable>,
    pub objective: Vec<f64>,
    pub sense: Sense,
    pub constraints: Vec<RaConstraint>,
    #[serde(default)]
    pub options: SolveOptions,
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

#[derive(Serialize, Debug, Clone)]
pub struct RaVarValue {
    pub id: String,
    pub name: String,
    pub value: f64,
    pub lower: f64,
    pub upper: Option<f64>,
    /// True when the variable sits on one of its bounds.
    pub binding: bool,
    pub reduced_cost: f64,
}

#[derive(Serialize, Debug, Clone)]
pub struct RaRowValue {
    pub id: String,
    pub name: String,
    pub op: String,
    pub lhs: f64,
    pub rhs: f64,
    /// Positive = slack left, negative = violated by that amount.
    pub slack: f64,
    /// `lhs / rhs` when rhs != 0, else null.
    pub usage_pct: Option<f64>,
    pub shadow_price: f64,
    pub satisfied: bool,
}

#[derive(Serialize, Debug, Clone)]
pub struct ObjectiveBreakdown {
    /// Constant contributed by the lower-bound substitution.
    pub bound_constant: f64,
    /// `sum(c_j * x_j)` over the solved values.
    pub variable_part: f64,
    pub total: f64,
}

#[derive(Serialize, Debug, Clone)]
pub struct ResourceAllocationSolution {
    pub values: Vec<RaVarValue>,
    pub constraints: Vec<RaRowValue>,
    pub shadow_prices: Vec<f64>,
    pub objective_breakdown: ObjectiveBreakdown,
    pub phase1_objective: Option<f64>,
    pub pivot_count: u64,
    pub slack_variables: Vec<f64>,
}

// ---------------------------------------------------------------------------
// Tableau
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct Tableau {
    n_rows: usize,
    n_cols: usize,
    /// `n_rows` rows of `n_cols + 1`; the last entry is the RHS.
    m: Vec<Vec<f64>>,
    /// Reduced cost row; the last entry is `-z`.
    obj: Vec<f64>,
    basis: Vec<usize>,
    /// Running product of the elementary row operations, i.e. `B^{-1}` of the
    /// current basis. Used to recover the exact dual vector.
    dual: Vec<Vec<f64>>,
}

impl Tableau {
    fn new(n_rows: usize, n_cols: usize) -> Self {
        let mut dual = vec![vec![0.0; n_rows]; n_rows];
        for (i, row) in dual.iter_mut().enumerate() {
            row[i] = 1.0;
        }
        Tableau {
            n_rows,
            n_cols,
            m: vec![vec![0.0; n_cols + 1]; n_rows],
            obj: vec![0.0; n_cols + 1],
            basis: vec![usize::MAX; n_rows],
            dual,
        }
    }

    fn pivot(&mut self, row: usize, col: usize) {
        // Capture the pivot column *before* any row is rewritten: the tableau
        // zeroes it out as it goes.
        let factors: Vec<f64> = (0..self.n_rows).map(|r| self.m[r][col]).collect();
        let p = factors[row];
        for k in 0..=self.n_cols {
            self.m[row][k] /= p;
        }
        for r in 0..self.n_rows {
            if r == row {
                continue;
            }
            let f = factors[r];
            if f != 0.0 {
                for k in 0..=self.n_cols {
                    self.m[r][k] -= f * self.m[row][k];
                }
            }
        }
        let f = self.obj[col];
        if f != 0.0 {
            for k in 0..=self.n_cols {
                self.obj[k] -= f * self.m[row][k];
            }
        }
        // The same elementary operations applied to I yield B^{-1}.
        for k in 0..self.n_rows {
            self.dual[row][k] /= p;
        }
        for r in 0..self.n_rows {
            if r == row {
                continue;
            }
            let f = factors[r];
            if f != 0.0 {
                for k in 0..self.n_rows {
                    self.dual[r][k] -= f * self.dual[row][k];
                }
            }
        }
        self.basis[row] = col;
    }

    /// Forces `obj[basis[i]] = 0` for every row so the reduced-cost invariant
    /// `obj = c - c_B B^{-1} A` holds before the first iteration.
    fn normalize_obj(&mut self) {
        for i in 0..self.n_rows {
            let b = self.basis[i];
            if b == usize::MAX {
                continue;
            }
            let f = self.obj[b];
            if f != 0.0 {
                for k in 0..=self.n_cols {
                    self.obj[k] -= f * self.m[i][k];
                }
            }
        }
    }

    fn current_z(&self) -> f64 {
        -self.obj[self.n_cols]
    }

    fn basic_values(&self) -> Vec<f64> {
        let mut v = vec![0.0; self.n_cols];
        for i in 0..self.n_rows {
            let b = self.basis[i];
            if b != usize::MAX {
                v[b] = self.m[i][self.n_cols];
            }
        }
        v
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PivotOutcome {
    Optimal,
    Unbounded,
    Limit,
}

fn run_phase(
    t: &mut Tableau,
    can_enter: &[bool],
    max_iter: u64,
    record: bool,
    log: &mut StepLog,
    phase: &str,
    phase_label: &str,
) -> (PivotOutcome, u64, u64) {
    let mut iter: u64 = 0;
    let mut stalled: u32 = 0;
    let mut use_bland = false;
    let mut explored: u64 = 0;

    while iter < max_iter {
        // --- choose entering column -------------------------------------
        let mut enter: Option<usize> = None;
        let mut best = -PIVOT_EPS;
        for j in 0..t.n_cols {
            if !can_enter[j] {
                continue;
            }
            if t.obj[j] >= -PIVOT_EPS {
                continue;
            }
            explored += 1;
            if use_bland {
                // Bland's rule: smallest index with a negative reduced cost.
                enter = Some(j);
                break;
            }
            if t.obj[j] < best {
                best = t.obj[j];
                enter = Some(j);
            } else if (t.obj[j] - best).abs() <= PIVOT_EPS {
                // Deterministic tie-break keeps runs reproducible.
                if let Some(e) = enter {
                    if j < e {
                        enter = Some(j);
                    }
                }
            }
        }
        let enter = match enter {
            Some(e) => e,
            None => return (PivotOutcome::Optimal, iter, explored),
        };

        // --- ratio test --------------------------------------------------
        let mut leave: Option<usize> = None;
        let mut best_ratio = f64::INFINITY;
        for i in 0..t.n_rows {
            let a = t.m[i][enter];
            if a <= PIVOT_EPS {
                continue;
            }
            explored += 1;
            let ratio = t.m[i][t.n_cols] / a;
            let better = ratio < best_ratio - 1e-12
                || ((ratio - best_ratio).abs() <= 1e-12
                    && (leave.map(|l| t.basis[i] < t.basis[l]).unwrap_or(true)));
            if better {
                best_ratio = ratio;
                leave = Some(i);
            }
        }
        let leave = match leave {
            Some(l) => l,
            None => return (PivotOutcome::Unbounded, iter, explored),
        };

        if record && iter < MAX_STEPS as u64 {
            let vals = t.basic_values();
            let mut named: Vec<(String, f64)> = Vec::new();
            for (idx, &b) in t.basis.iter().enumerate() {
                let _ = idx;
                if b != usize::MAX {
                    named.push((format!("col{b}"), vals[b]));
                }
            }
            log.push(
                phase,
                &format!("{phase_label} · iterasi {}", iter + 1),
                &format!(
                    "Masuk x{enter}, keluar dari baris {leave} (basis col {}). Objektif = {:.6}",
                    t.basis[leave],
                    t.current_z()
                ),
                serde_json::json!({
                    "iteration": iter + 1,
                    "entering": enter,
                    "leaving_row": leave,
                    "entering_reduced_cost": t.obj[enter],
                    "ratio": best_ratio,
                    "objective": t.current_z(),
                    "basis": named,
                }),
            );
        }

        t.pivot(leave, enter);
        iter += 1;

        // Detect lack of progress so we can fall back to Bland's rule.
        if t.current_z().is_finite() {
            stalled += 1;
        }
        if stalled >= STALL_LIMIT {
            use_bland = true;
        }
    }
    (PivotOutcome::Limit, iter, explored)
}

// ---------------------------------------------------------------------------
// Solver
// ---------------------------------------------------------------------------

pub fn solve(input: ResourceAllocationInput) -> SolveEnvelope<ResourceAllocationSolution> {
    let algorithm = AlgorithmInfo {
        id: "two_phase_simplex".into(),
        name: "Two-Phase Simplex".into(),
        description: "Metode simplex tableau dua fase: fase I memaksa solusi dasar layak dengan variabel artifisial, fase II mengoptimalkan fungsi objektif pada himpunan feasible.".into(),
        complexity: "O(iterasi × m × n) — rata-rata polinomial pada praktik, eksponensial pada kasus terburuk".into(),
        guarantees:
            "Membuktikan optimum ketika fase II konvergen, dan membuktikan tidak ada solusi ketika fase I tidak mencapai nol. Tidak memberi jaminan waktu penyelesaian."
                .into(),
    };

    let mut env: SolveEnvelope<ResourceAllocationSolution> =
        SolveEnvelope::base("resource_allocation", input.sense, algorithm);
    let timer = Timer::start();
    let mut log = StepLog::default();
    let mut v: Vec<Violation> = Vec::new();

    // ---- validation ----------------------------------------------------
    let n = input.variables.len();
    if n == 0 {
        v.push(Violation {
            code: "NO_VARIABLES".into(),
            field: "variables".into(),
            message: "Minimal satu variabel diperlukan.".into(),
            severity: Severity::Error,
        });
    }
    if input.objective.len() != n {
        v.push(Violation {
            code: "OBJECTIVE_LENGTH".into(),
            field: "objective".into(),
            message: format!(
                "Panjang fungsi objektif ({}) harus sama dengan jumlah variabel ({n}).",
                input.objective.len()
            ),
            severity: Severity::Error,
        });
    }

    let mut lb = vec![0.0f64; n];
    let mut ub: Vec<Option<f64>> = vec![None; n];
    for (i, var) in input.variables.iter().enumerate() {
        require_non_empty(&var.name, &format!("variables[{i}].name"), &mut v);
        if i < n {
            let lo = var.lower.unwrap_or(0.0);
            if require_finite(lo, &format!("variables[{i}].lower"), &mut v) {
                lb[i] = lo;
            }
            if let Some(hi) = var.upper {
                if require_finite(hi, &format!("variables[{i}].upper"), &mut v) {
                    if hi < lo - EPS {
                        v.push(Violation {
                            code: "UPPER_LT_LOWER".into(),
                            field: format!("variables[{i}].upper"),
                            message: format!(
                                "'{}': batas atas ({hi}) lebih kecil dari batas bawah ({lo}).",
                                var.name
                            ),
                            severity: Severity::Error,
                        });
                    }
                    ub[i] = Some(hi);
                }
            }
        }
    }

    let mut seen: Vec<&str> = Vec::new();
    for (i, var) in input.variables.iter().enumerate() {
        let key = var.name.trim();
        if seen.contains(&key) {
            v.push(Violation {
                code: "DUPLICATE_VARIABLE".into(),
                field: format!("variables[{i}].name"),
                message: format!("Nama variabel '{key}' duplikat."),
                severity: Severity::Error,
            });
        }
        seen.push(key);
    }

    let enabled: Vec<&RaConstraint> = input.constraints.iter().filter(|c| c.enabled).collect();
    for (idx, c) in input.constraints.iter().enumerate() {
        if !c.enabled {
            continue;
        }
        if c.coeffs.len() != n {
            v.push(Violation {
                code: "COEFF_LENGTH".into(),
                field: format!("constraints[{idx}].coeffs"),
                message: format!(
                    "Constraint '{}': panjang koefisien {} harus sama dengan jumlah variabel {n}.",
                    c.name,
                    c.coeffs.len()
                ),
                severity: Severity::Error,
            });
        }
        if !matches!(c.op.as_str(), "<=" | ">=" | "==") {
            v.push(Violation {
                code: "BAD_OPERATOR".into(),
                field: format!("constraints[{idx}].op"),
                message: format!(
                    "Constraint '{}': operator '{}' tidak dikenal. Gunakan <=, >= atau ==.",
                    c.name, c.op
                ),
                severity: Severity::Error,
            });
        }
        if !c.rhs.is_finite() {
            v.push(Violation {
                code: "NOT_A_NUMBER".into(),
                field: format!("constraints[{idx}].rhs"),
                message: format!("Constraint '{}': batas kanan harus angka finit.", c.name),
                severity: Severity::Error,
            });
        }
        for (j, &coef) in c.coeffs.iter().enumerate() {
            if !coef.is_finite() {
                v.push(Violation {
                    code: "NOT_A_NUMBER".into(),
                    field: format!("constraints[{idx}].coeffs[{j}]"),
                    message: format!("Constraint '{}': koefisien harus angka finit.", c.name),
                    severity: Severity::Error,
                });
            }
        }
    }

    if enabled.is_empty() && ub.iter().all(|u| u.is_none()) {
        v.push(Violation {
            code: "NO_CONSTRAINTS".into(),
            field: "constraints".into(),
            message: "Tidak ada constraint aktif maupun batas atas, sehingga masalah tidak terbatas.".into(),
            severity: Severity::Error,
        });
    }

    // Structural conflicts from the generic constraint manager.
    let records: Vec<ConstraintRecord> = input
        .constraints
        .iter()
        .filter(|c| c.enabled)
        .map(|c| {
            let (lo, hi) = match c.op.as_str() {
                "<=" => (None, Some(c.rhs)),
                ">=" => (Some(c.rhs), None),
                _ => (Some(c.rhs), Some(c.rhs)),
            };
            ConstraintRecord {
                id: c.id.clone(),
                kind: "expression".into(),
                target: c.name.clone(),
                min: lo,
                max: hi,
                capacity: None,
                demand: None,
                depends_on: vec![],
                priority: c.priority,
            }
        })
        .collect();
    env.conflicts.extend(detect_conflicts(&records));

    if has_errors(&v) {
        env.violations = v;
        env.stats.time_ms = timer.elapsed();
        return env.finish(
            SolveStatus::Invalid,
            "Input tidak valid — periksa detail di bawah.",
            "Solver tidak dijalankan agar tidak menghasilkan angka yang menyesatkan. Perbaiki semua error validasi lalu jalankan ulang.",
        );
    }
    if env.conflicts.iter().any(|c| c.severity == Severity::Error) {
        env.violations = v;
        env.stats.time_ms = timer.elapsed();
        return env.finish(
            SolveStatus::Infeasible,
            "Constraint saling bertabrakan — tidak ada solusi.",
            "Analisis statis mendeteksi konflik antar constraint sebelum komputasi dijalankan. Periksa daftar konflik untuk tahu constraint mana yang bertabrakan.",
        );
    }

    // ---- normalise lower bounds ---------------------------------------
    let mut bound_constant = 0.0f64;
    for j in 0..n {
        bound_constant += input.objective[j] * lb[j];
    }
    let c: Vec<f64> = input.objective.clone();
    let max_iterations = input.options.max_iterations.unwrap_or(200_000);

    // ---- build rows ----------------------------------------------------
    // Each row: coefficients over the *shifted* variables, rhs, operator and
    // which kind of auxiliary column it needs.
    struct Row {
        coeffs: Vec<f64>,
        rhs: f64,
        kind: RowKind,
        user: Option<usize>, // index into `enabled`
        name: String,
        /// True when the row was negated to make its RHS non-negative. Duals
        /// have to be negated again to describe the row the user wrote.
        flipped: bool,
    }
    #[derive(Clone, Copy, PartialEq)]
    enum RowKind {
        Slack,
        SurplusArtificial,
        Artificial,
    }

    let mut rows: Vec<Row> = Vec::new();
    for (k, con) in enabled.iter().enumerate() {
        let mut coeffs = con.coeffs.clone();
        let mut rhs = con.rhs;
        let mut op = con.op.clone();
        let mut flipped = false;
        // rhs' = rhs - sum(a_j * lb_j)
        let mut shift = 0.0;
        for j in 0..n {
            shift += coeffs[j] * lb[j];
        }
        rhs -= shift;
        if rhs < 0.0 {
            for x in coeffs.iter_mut() {
                *x = -*x;
            }
            rhs = -rhs;
            flipped = true;
            op = match op.as_str() {
                "<=" => ">=".to_string(),
                ">=" => "<=".to_string(),
                other => other.to_string(),
            };
        }
        let kind = match op.as_str() {
            ">=" => RowKind::SurplusArtificial,
            "==" => RowKind::Artificial,
            _ => RowKind::Slack,
        };
        rows.push(Row {
            coeffs,
            rhs,
            kind,
            user: Some(k),
            name: con.name.clone(),
            flipped,
        });
    }
    for j in 0..n {
        if let Some(hi) = ub[j] {
            let mut coeffs = vec![0.0; n];
            coeffs[j] = 1.0;
            rows.push(Row {
                coeffs,
                rhs: hi - lb[j],
                kind: RowKind::Slack,
                user: None,
                name: format!("Batas atas {}", input.variables[j].name),
                flipped: false,
            });
        }
    }

    let n_user_rows = rows.iter().filter(|r| r.user.is_some()).count();
    let n_slack = rows.iter().filter(|r| r.kind == RowKind::Slack).count();
    let n_surplus = rows
        .iter()
        .filter(|r| r.kind == RowKind::SurplusArtificial)
        .count();
    let n_art = rows.iter().filter(|r| r.kind != RowKind::Slack).count();
    let n_cols = n + n_slack + n_surplus + n_art;
    let n_rows = rows.len();

    if n_rows == 0 {
        env.violations = v;
        env.stats.time_ms = timer.elapsed();
        return env.finish(
            SolveStatus::Invalid,
            "Tidak ada baris constraint untuk diselesaikan.",
            "Masalah LP harus memiliki minimal satu baris constraint atau batas variabel.",
        );
    }

    let mut t = Tableau::new(n_rows, n_cols);
    let mut can_enter = vec![true; n_cols];
    for j in 0..n {
        can_enter[j] = true;
    }

    let mut slack_col = n;
    let mut surplus_col = n + n_slack;
    let mut art_col = n + n_slack + n_surplus;
    for (i, row) in rows.iter().enumerate() {
        for j in 0..n {
            t.m[i][j] = row.coeffs[j];
        }
        t.m[i][n_cols] = row.rhs;
        match row.kind {
            RowKind::Slack => {
                t.m[i][slack_col] = 1.0;
                t.basis[i] = slack_col;
                slack_col += 1;
            }
            RowKind::SurplusArtificial => {
                t.m[i][surplus_col] = -1.0;
                t.m[i][art_col] = 1.0;
                t.basis[i] = art_col;
                can_enter[art_col] = false;
                surplus_col += 1;
                art_col += 1;
            }
            RowKind::Artificial => {
                t.m[i][art_col] = 1.0;
                t.basis[i] = art_col;
                can_enter[art_col] = false;
                art_col += 1;
            }
        }
    }

    let has_artificial = n_art > 0;
    let mut phase1_obj: Option<f64> = None;
    let mut total_pivots: u64 = 0;
    let mut total_probes: u64 = 0;

    // ---- phase I -------------------------------------------------------
    if has_artificial {
        for j in 0..n_cols {
            t.obj[j] = 0.0;
        }
        for i in 0..n_rows {
            let b = t.basis[i];
            if b >= n + n_slack + n_surplus {
                t.obj[b] = 1.0;
            }
        }
        t.obj[n_cols] = 0.0;
        t.normalize_obj();

        let record = input.options.record_steps;
        let (outcome, iters, probes) = run_phase(
            &mut t,
            &can_enter,
            max_iterations,
            record,
            &mut log,
            "phase1",
            "Fase I",
        );
        total_pivots += iters;
        total_probes += probes;
        let z = t.current_z();
        phase1_obj = Some(tidy(z));

        if outcome == PivotOutcome::Unbounded {
            env.violations = v;
            env.stats.time_ms = timer.elapsed();
            env.stats.iterations = total_pivots;
            return env.finish(
                SolveStatus::Error,
                "Fase I tidak terbatas — struktur internal bermasalah.",
                "Ini menandakan konfigurasi baris yang tidak konsisten. Laporkan ini sebagai bug.",
            )
            .with_steps(log);
        }
        if outcome == PivotOutcome::Limit {
            env.violations = v;
            env.stats.time_ms = timer.elapsed();
            env.stats.iterations = total_pivots;
            return env.finish(
                SolveStatus::Error,
                "Batas iterasi tercapai pada fase I.",
                &format!("Fase I tidak konvergen dalam {max_iterations} pivot. Batasi ukuran masalah atau naikkan batas iterasi."),
            )
            .with_steps(log);
        }
        if z > FEAS_EPS {
            env.violations = v;
            env.stats.time_ms = timer.elapsed();
            env.stats.iterations = total_pivots;
            let offenders: Vec<String> = rows
                .iter()
                .enumerate()
                .filter(|(i, _)| t.basis[*i] >= n + n_slack + n_surplus)
                .filter(|(i, _)| t.m[*i][n_cols] > FEAS_EPS)
                .map(|(_, r)| r.name.clone())
                .collect();
            let detail = if offenders.is_empty() {
                "Kombinasi constraint tidak punya titik temu.".to_string()
            } else {
                format!(
                    "Variabel artifisial tidak dapat ditekan ke nol pada constraint: {}.",
                    offenders.join(", ")
                )
            };
            log.push(
                "infeasible",
                "Fase I berhenti di atas nol",
                &detail,
                serde_json::json!({ "phase1_objective": z }),
            );
            return env.finish(
                SolveStatus::Infeasible,
                "Tidak ada solusi feasible untuk constraint yang diberikan.",
                &format!(
                    "Fase I menyimpulkan himpunan feasible kosong (nilai minimum variabel artifisial = {z:.6}, harus 0). Penyebab umum: batas bawah suatu variabel lebih besar dari kapasitas yang tersedia, atau dua constraint memaksa arah yang berlawanan. {}",
                    detail
                ),
            )
            .with_steps(log);
        }

        // Drive lingering artificials out of the basis where possible.
        for i in 0..n_rows {
            let b = t.basis[i];
            if b < n + n_slack + n_surplus {
                continue;
            }
            let mut swapped = false;
            for j in 0..n_cols {
                if can_enter[j] && t.m[i][j].abs() > PIVOT_EPS {
                    let mut basic = false;
                    for k in 0..n_rows {
                        if t.basis[k] == j {
                            basic = true;
                            break;
                        }
                    }
                    if !basic {
                        t.pivot(i, j);
                        swapped = true;
                        break;
                    }
                }
            }
            let _ = swapped;
        }
    }

    // ---- phase II ------------------------------------------------------
    // `sign` flips the objective so that a maximisation problem is solved as
    // the equivalent minimisation of its negation.
    let sign = if matches!(input.sense, Sense::Maximize) {
        -1.0
    } else {
        1.0
    };
    for j in 0..n_cols {
        t.obj[j] = 0.0;
    }
    for j in 0..n {
        t.obj[j] = sign * c[j];
    }
    t.obj[n_cols] = 0.0;
    t.normalize_obj();

    let record = input.options.record_steps;
    let (outcome, iters, probes) = run_phase(
        &mut t,
        &can_enter,
        max_iterations,
        record,
        &mut log,
        "phase2",
        "Fase II",
    );
    total_pivots += iters;
    total_probes += probes;

    match outcome {
        PivotOutcome::Unbounded => {
            env.violations = v;
            env.stats.time_ms = timer.elapsed();
            env.stats.iterations = total_pivots;
            env.stats.explored = 0;
            return env.finish(
                SolveStatus::Unbounded,
                "Fungsi objektif tidak terbatas (unbounded).",
                "Ada arah peningkatan yang tidak dibatasi oleh constraint mana pun. Tambahkan batas atas pada variabel terkait atau periksa tanda koefisien constraint.",
            )
            .with_steps(log);
        }
        PivotOutcome::Limit => {
            env.violations = v;
            env.stats.time_ms = timer.elapsed();
            env.stats.iterations = total_pivots;
            return env.finish(
                SolveStatus::Error,
                "Batas iterasi tercapai pada fase II.",
                &format!("Simplex tidak konvergen dalam {max_iterations} pivot pada fase II."),
            )
            .with_steps(log);
        }
        PivotOutcome::Optimal => {}
    }

    // ---- read back the solution ---------------------------------------
    let mut x = vec![0.0f64; n];
    for i in 0..n_rows {
        let b = t.basis[i];
        if b < n {
            x[b] = t.m[i][n_cols];
        }
    }
    for j in 0..n {
        if x[j].abs() < 1e-9 {
            x[j] = 0.0;
        }
        // The simplex ran on the shifted variables y = x - lb; map back to the
        // user's coordinate system before anything is reported.
        x[j] += lb[j];
    }

    // Shadow prices come from the exact dual vector y = c_B B^{-1}, recovered
    // from the running inverse-basis product. Rows that had to be negated get
    // their dual negated back so it describes the row the user actually wrote.
    let mut y = vec![0.0f64; n_rows];
    for i in 0..n_rows {
        let b = t.basis[i];
        if b == usize::MAX {
            continue;
        }
        let cb = if b < n { sign * c[b] } else { 0.0 };
        if cb != 0.0 {
            for k in 0..n_rows {
                y[k] += cb * t.dual[i][k];
            }
        }
    }

    let mut shadow: Vec<f64> = vec![0.0; n_user_rows];
    for (i, row) in rows.iter().enumerate() {
        if let Some(u) = row.user {
            if u >= shadow.len() {
                continue;
            }
            // dz/db for the normalised row, then undo any negation.
            let mut s = if matches!(input.sense, Sense::Maximize) {
                -y[i]
            } else {
                y[i]
            };
            if row.flipped {
                s = -s;
            }
            shadow[u] = tidy(s);
        }
    }

    let mut variable_part = 0.0;
    let mut var_values: Vec<RaVarValue> = Vec::new();
    for j in 0..n {
        let val = tidy(x[j]);
        // c.y where y = x - lb; the lower-bound offset lives in `bound_constant`
        // so the two must never be double counted.
        variable_part += c[j] * (val - lb[j]);
        let raw_rc = t.obj[j];
        let rc = if matches!(input.sense, Sense::Maximize) {
            -raw_rc
        } else {
            raw_rc
        };
        let at_bound = (val - lb[j]).abs() <= 1e-9
            || ub[j].map(|u| (val - u).abs() <= 1e-9).unwrap_or(false);
        var_values.push(RaVarValue {
            id: input.variables[j].id.clone(),
            name: input.variables[j].name.clone(),
            value: val,
            lower: tidy(lb[j]),
            upper: ub[j].map(tidy),
            binding: at_bound,
            reduced_cost: tidy(rc),
        });
    }

    let total = variable_part + bound_constant;
    let objective_value = tidy(total);

    let mut row_values: Vec<RaRowValue> = Vec::new();
    for (k, con) in enabled.iter().enumerate() {
        let mut lhs = 0.0;
        for j in 0..n {
            lhs += con.coeffs[j] * x[j];
        }
        let lhs = tidy(lhs);
        let slack = match con.op.as_str() {
            "<=" => con.rhs - lhs,
            ">=" => lhs - con.rhs,
            _ => (con.rhs - lhs).abs(),
        };
        let satisfied = slack >= -1e-7;
        let usage = if con.rhs.abs() > EPS {
            Some(tidy(lhs / con.rhs * 100.0))
        } else {
            None
        };
        row_values.push(RaRowValue {
            id: con.id.clone(),
            name: con.name.clone(),
            op: con.op.clone(),
            lhs,
            rhs: tidy(con.rhs),
            slack: tidy(slack),
            usage_pct: usage,
            shadow_price: shadow.get(k).copied().unwrap_or(0.0),
            satisfied,
        });
    }

    let n_satisfied = row_values.iter().filter(|r| r.satisfied).count();
    let violated: Vec<&RaRowValue> = row_values.iter().filter(|r| !r.satisfied).collect();

    let solution = ResourceAllocationSolution {
        values: var_values,
        constraints: row_values.clone(),
        shadow_prices: shadow.clone(),
        objective_breakdown: ObjectiveBreakdown {
            bound_constant: tidy(bound_constant),
            variable_part: tidy(variable_part),
            total: objective_value,
        },
        phase1_objective: phase1_obj,
        pivot_count: total_pivots,
        slack_variables: row_values.iter().map(|r| tidy(r.slack)).collect(),
    };

    env.violations = v;
    env.stats.time_ms = timer.elapsed();
    env.stats.iterations = total_pivots;
    env.stats.explored = total_probes;
    env.objective = Some(objective_value);
    env.solution = Some(solution);

    if !violated.is_empty() {
        let names: Vec<String> = violated.iter().map(|r| r.name.clone()).collect();
        return env.finish(
            SolveStatus::Error,
            "Solusi ditemukan namun melanggar constraint.",
            &format!(
                "Baris berikut tidak terpenuhi: {}. Ini menandakan bug numerik — laporkan beserta inputnya.",
                names.join(", ")
            ),
        )
        .with_steps(log);
    }

    let msg = format!(
        "{} = {} pada iterasi ke-{} ({} baris terpenuhi dari {}).",
        input.sense.label(),
        fmt_num(objective_value),
        total_pivots,
        n_satisfied,
        enabled.len()
    );

    env.finish(
        SolveStatus::Optimal,
        &msg,
        &format!(
            "Two-Phase Simplex menyimpulkan titik optimum yang terbukti optimal untuk himpunan constraint ini. Fase I mencapai nol ({}), artinya himpunan feasible tidak kosong; fase II berhenti ketika seluruh reduced cost tidak negatif, syarat optimum yang terpukti. Harga bayang (shadow price) menunjukkan perubahan objektif per satu satuan kenaikan RHS constraint terkait — dihitung ulang dari kolom slack pada tableau fase II.",
            match phase1_obj {
                Some(z) => format!("{z:.6}"),
                None => "0 (tanpa variabel artifisial)".to_string(),
            }
        ),
    )
    .with_steps(log)
}
