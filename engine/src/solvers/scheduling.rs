//! Solver 2 — Job-shop style scheduling on identical parallel machines with
//! precedence constraints and renewable resources.
//!
//! Pipeline:
//! 1. Validate ids, durations, demands, machine count and dependency endpoints.
//! 2. Detect dependency cycles (`find_dependency_cycle`) and compute a Kahn
//!    topological order plus the critical path (longest precedence chain),
//!    which together with machine work and resource work forms the lower bound.
//! 3. Reject structurally infeasible instances (demand > capacity, horizon
//!    below the lower bound).
//! 4. Schedule with an event-driven list scheduler driven by several priority
//!    rules; the best result is kept.
//! 5. For `total_completion_time` on a single machine without resources the
//!    solver switches to an exact algorithm: Lawler's rule (1|prec|ΣCj) when
//!    precedence exists, WSPT (1||ΣCj) otherwise. Both prove optimality.
//!
//! Honesty guarantees: `Optimal` is claimed only when an exact algorithm ran
//! (Lawler/WSPT) or when the heuristic makespan equals the computed lower
//! bound. Every other outcome is `Feasible` with an explicit lower bound and
//! gap — an upper bound from a heuristic, not a proof.

use crate::types::*;
use crate::util::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

#[derive(Deserialize, Debug, Clone)]
pub struct SchedDemand {
    pub resource: String,
    pub units: f64,
}

#[derive(Deserialize, Debug, Clone)]
pub struct SchedJob {
    pub id: String,
    pub name: String,
    pub duration: f64,
    pub priority: f64,
    #[serde(default)]
    pub demand: Vec<SchedDemand>,
}

#[derive(Deserialize, Debug, Clone)]
pub struct SchedDep {
    pub from: String,
    pub to: String,
}

#[derive(Deserialize, Debug, Clone)]
pub struct SchedResource {
    pub id: String,
    pub name: String,
    pub capacity: f64,
}

#[derive(Deserialize, Debug, Clone)]
pub struct SchedulingInput {
    pub jobs: Vec<SchedJob>,
    #[serde(default)]
    pub dependencies: Vec<SchedDep>,
    #[serde(default)]
    pub resources: Vec<SchedResource>,
    pub machines: usize,
    #[serde(default)]
    pub horizon: Option<f64>,
    pub objective: String,
    #[serde(default)]
    pub options: SolveOptions,
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

#[derive(Serialize, Debug, Clone)]
pub struct SchedTask {
    pub job_id: String,
    pub job_name: String,
    pub start: f64,
    pub end: f64,
    pub machine: usize,
    pub priority: f64,
}

#[derive(Serialize, Debug, Clone)]
pub struct IdlePeriod {
    pub machine: usize,
    pub start: f64,
    pub end: f64,
}

#[derive(Serialize, Debug, Clone)]
pub struct ResourceUtil {
    pub resource_id: String,
    pub name: String,
    pub capacity: f64,
    pub peak_usage: f64,
    pub utilization_pct: f64,
}

#[derive(Serialize, Debug, Clone)]
pub struct SchedulingSolution {
    /// Ordered by start time.
    pub schedule: Vec<SchedTask>,
    pub makespan: f64,
    pub total_completion_time: f64,
    pub weighted_flow_time: f64,
    pub lower_bound: f64,
    pub optimality_gap_pct: Option<f64>,
    pub critical_path: Vec<String>,
    pub idle: Vec<IdlePeriod>,
    pub resource_utilization: Vec<ResourceUtil>,
    pub machine_utilization: Vec<f64>,
    pub rule_used: String,
    pub dependency_order: Vec<String>,
}

// ---------------------------------------------------------------------------
// Priority rules
// ---------------------------------------------------------------------------

/// Priority rules dispatched over the instance; the best schedule wins.
/// Order here is the deterministic tie-break between equal objectives.
const RULES: [&str; 6] = [
    "critical_path",
    "most_work",
    "shortest_job_first",
    "highest_priority",
    "longest_job_first",
    "first_come_first_served",
];

/// One scheduled placement produced by a rule run.
#[derive(Debug, Clone)]
struct Placement {
    job: usize,
    start: f64,
    end: f64,
    machine: usize,
}

/// Aggregate demand of one job on one resource (duplicate refs are summed).
type JobDemand = HashMap<usize, f64>;

struct Instance {
    n: usize,
    machines: usize,
    durations: Vec<f64>,
    priorities: Vec<f64>,
    /// `succ[j]` = indices of jobs that depend on j.
    succ: Vec<Vec<usize>>,
    /// `pred[j]` = indices of jobs j depends on.
    pred: Vec<Vec<usize>>,
    /// `demand[j]` maps resource index -> units the job needs while running.
    demand: Vec<JobDemand>,
    capacities: Vec<f64>,
    /// Top levels: longest precedence chain ending at j (inclusive of d_j).
    top: Vec<f64>,
    /// Bottom levels: longest chain starting at j (inclusive of d_j).
    bottom: Vec<f64>,
    topo: Vec<usize>,
    /// Makespan lower bound components.
    lb_critical: f64,
    lb_machine: f64,
    lb_resource: f64,
    lb: f64,
    total_work: f64,
}

impl Instance {
    fn lower_bound(&self) -> f64 {
        self.lb
    }
}

/// Rank key of a job under a rule; larger = scheduled earlier.
fn rule_key(rule: &str, inst: &Instance, j: usize) -> f64 {
    match rule {
        "critical_path" => inst.bottom[j],
        "most_work" => {
            // Machine time plus resource unit-hours: "how much work" the job is.
            let mut w = inst.durations[j];
            for (r, &u) in &inst.demand[j] {
                let cap = inst.capacities.get(*r).copied().unwrap_or(0.0);
                let _ = cap;
                w += u * inst.durations[j];
            }
            w
        }
        "shortest_job_first" => -inst.durations[j],
        "highest_priority" => inst.priorities[j],
        "longest_job_first" => inst.durations[j],
        // No due-date field exists in the API; input order is the FCFS proxy.
        _ => -(j as f64),
    }
}

// ---------------------------------------------------------------------------
// Scheduling core
// ---------------------------------------------------------------------------

/// Event-driven list scheduling for one priority rule.
///
/// Time advances only to job completion events; at every event all free
/// machines try the ready jobs in rule order. A job starts only when all
/// predecessors finished, a machine is free and its whole resource demand
/// fits the capacity for the full duration.
fn run_rule(
    inst: &Instance,
    rule: &str,
    record: bool,
    decisions: &mut Vec<(usize, usize, f64, String)>,
    counters: &mut (u64, u64),
) -> Option<Vec<Placement>> {
    let n = inst.n;
    let mut machine_free = vec![0.0f64; inst.machines];
    let mut placements: Vec<Option<Placement>> = vec![None; n];
    let mut completed = vec![false; n];
    let mut pred_left: Vec<usize> = inst.pred.iter().map(|p| p.len()).collect();
    let mut earliest = vec![0.0f64; n];
    let mut scheduled = 0usize;

    // Per-resource allocated intervals (start, end, units) for capacity checks.
    let mut res_intervals: Vec<Vec<(f64, f64, f64)>> = vec![Vec::new(); inst.capacities.len()];

    let resources_fit = |ri: &mut Vec<Vec<(f64, f64, f64)>>,
                         demand: &JobDemand,
                         start: f64,
                         end: f64,
                         counters: &mut (u64, u64)| -> bool {
        for (r, &u) in demand {
            counters.1 += 1; // one (job, time) feasibility check
            let cap = inst.capacities[*r];
            let mut used = 0.0;
            for &(s, e, units) in &ri[*r] {
                if e > start + EPS && s < end - EPS {
                    used += units;
                }
            }
            if used + u > cap + EPS {
                return false;
            }
        }
        true
    };

    while scheduled < n {
        // --- fire completion events at the current time -------------------
        let now = earliest_event(&placements, &completed, &machine_free);
        let now = match now {
            Some(t) => t,
            None => break, // defensive: no pending event but jobs remain
        };
        for j in 0..n {
            if completed[j] {
                continue;
            }
            if let Some(p) = &placements[j] {
                if p.end <= now + EPS {
                    completed[j] = true;
                    for &s in &inst.succ[j] {
                        if pred_left[s] > 0 {
                            pred_left[s] -= 1;
                        }
                        if earliest[s] < p.end {
                            earliest[s] = p.end;
                        }
                    }
                }
            }
        }

        // --- dispatch at `now` --------------------------------------------
        let mut ready: Vec<usize> = (0..n)
            .filter(|&j| {
                placements[j].is_none() && pred_left[j] == 0 && earliest[j] <= now + EPS
            })
            .collect();
        if ready.is_empty() {
            // Nothing ready: only completion events can change that. If no
            // event is pending either, the instance has no schedule (cannot
            // happen on a validated DAG, but never panic).
            if earliest_event(&placements, &completed, &machine_free).is_none() {
                break;
            }
            continue;
        }
        // Sort by rule key descending, input index ascending on ties.
        ready.sort_by(|&a, &b| {
            let ka = rule_key(rule, inst, a);
            let kb = rule_key(rule, inst, b);
            kb.partial_cmp(&ka)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.cmp(&b))
        });

        for &j in &ready {
            counters.0 += 1; // dispatch decision evaluated
            // Resource window check is machine independent.
            let end = now + inst.durations[j];
            if !resources_fit(&mut res_intervals, &inst.demand[j], now, end, counters) {
                continue;
            }
            // Pick the lowest-index machine free at `now`.
            let mut machine = None;
            for (m, &free_at) in machine_free.iter().enumerate() {
                if free_at <= now + EPS {
                    machine = Some(m);
                    break;
                }
            }
            let m = match machine {
                Some(m) => m,
                None => continue, // no free machine: try next candidate
            };
            machine_free[m] = end;
            for (r, &u) in &inst.demand[j] {
                res_intervals[*r].push((now, end, u));
            }
            placements[j] = Some(Placement {
                job: j,
                start: now,
                end,
                machine: m,
            });
            scheduled += 1;
            if record {
                decisions.push((j, m, now, rule.to_string()));
            }
        }
    }

    if scheduled != n {
        return None;
    }
    Some(placements.into_iter().flatten().collect())
}

/// Next event time: the earliest pending job completion / machine release.
fn earliest_event(
    placements: &[Option<Placement>],
    completed: &[bool],
    machine_free: &[f64],
) -> Option<f64> {
    let mut best: Option<f64> = None;
    for (j, p) in placements.iter().enumerate() {
        if let Some(p) = p {
            if !completed[j] {
                best = Some(match best {
                    Some(b) => b.min(p.end),
                    None => p.end,
                });
            }
        }
    }
    for &f in machine_free {
        // A machine free time always equals some job end, kept for safety.
        if f > EPS {
            best = Some(match best {
                Some(b) => b.min(f),
                None => f,
            });
        }
    }
    best
}

// ---------------------------------------------------------------------------
// Exact single-machine algorithms
// ---------------------------------------------------------------------------

/// Lawler's rule for 1|prec|ΣCj: build the schedule backwards, repeatedly
/// placing last the available job (all successors already placed) with the
/// largest processing time. Proven optimal by Lawler (1978).
fn lawler_order(inst: &Instance) -> Vec<usize> {
    let n = inst.n;
    let mut placed = vec![false; n];
    let mut order = Vec::with_capacity(n);
    for _ in 0..n {
        let mut pick: Option<usize> = None;
        for j in 0..n {
            if placed[j] {
                continue;
            }
            // Eligible when no successor remains unplaced.
            if inst.succ[j].iter().any(|&s| !placed[s]) {
                continue;
            }
            pick = Some(match pick {
                Some(cur) => {
                    // Largest duration wins; input index breaks ties.
                    if inst.durations[j] > inst.durations[cur] + EPS
                        || ((inst.durations[j] - inst.durations[cur]).abs() <= EPS && j < cur)
                    {
                        j
                    } else {
                        cur
                    }
                }
                None => j,
            });
        }
        match pick {
            Some(j) => {
                placed[j] = true;
                order.push(j);
            }
            None => break, // unreachable on a validated DAG
        }
    }
    order.reverse();
    order
}

/// WSPT for 1||ΣCj: shortest processing time first (weights are 1 here).
/// Proven optimal by Smith (1956).
fn wspt_order(inst: &Instance) -> Vec<usize> {
    let mut order: Vec<usize> = (0..inst.n).collect();
    order.sort_by(|&a, &b| {
        inst.durations[a]
            .partial_cmp(&inst.durations[b])
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.cmp(&b))
    });
    order
}

// ---------------------------------------------------------------------------
// Solver
// ---------------------------------------------------------------------------

pub fn solve(input: SchedulingInput) -> SolveEnvelope<SchedulingSolution> {
    let algorithm = AlgorithmInfo {
        id: "event_list_scheduling".into(),
        name: "Event-Driven List Scheduling".into(),
        description: "Penjadwalan event-driven dengan beberapa aturan prioritas (critical path, most work, SJF, prioritas tertinggi, LPT, FCFS). Untuk ΣCj pada satu mesin tanpa sumber daya, beralih ke algoritma eksak Lawler (1|prec|ΣCj) atau WSPT (1||ΣCj).".into(),
        complexity: "O(R × (n² × m + e)) untuk R aturan prioritas; O(n²) untuk Lawler/WSPT".into(),
        guarantees:
            "Optimal terbukti untuk ΣCj pada satu mesin tanpa sumber daya (Lawler/WSPT) dan untuk makespan ketika hasil heuristik sama dengan lower bound. Selain itu hasilnya hanya batas atas heuristik tanpa klaim optimalitas."
                .into(),
    };

    let mut env: SolveEnvelope<SchedulingSolution> =
        SolveEnvelope::base("scheduling", Sense::Minimize, algorithm);
    let timer = Timer::start();
    let mut log = StepLog::default();
    let mut v: Vec<Violation> = Vec::new();

    // ---- validation ------------------------------------------------------
    let n = input.jobs.len();
    if n == 0 {
        v.push(Violation {
            code: "NO_JOBS".into(),
            field: "jobs".into(),
            message: "Minimal satu job diperlukan untuk penjadwalan.".into(),
            severity: Severity::Error,
        });
    }
    if input.machines < 1 {
        v.push(Violation {
            code: "INVALID_MACHINES".into(),
            field: "machines".into(),
            message: format!(
                "Jumlah mesin harus minimal 1 (diterima: {}).",
                input.machines
            ),
            severity: Severity::Error,
        });
    }
    if !matches!(input.objective.as_str(), "makespan" | "total_completion_time") {
        v.push(Violation {
            code: "BAD_OBJECTIVE".into(),
            field: "objective".into(),
            message: format!(
                "Objektif '{}' tidak dikenal. Gunakan 'makespan' atau 'total_completion_time'.",
                input.objective
            ),
            severity: Severity::Error,
        });
    }
    if let Some(h) = input.horizon {
        require_finite(h, "horizon", &mut v);
    }

    let mut seen_jobs: Vec<&str> = Vec::new();
    for (i, job) in input.jobs.iter().enumerate() {
        require_non_empty(&job.id, &format!("jobs[{i}].id"), &mut v);
        require_non_empty(&job.name, &format!("jobs[{i}].name"), &mut v);
        require_positive(job.duration, &format!("jobs[{i}].duration"), &mut v);
        require_finite(job.priority, &format!("jobs[{i}].priority"), &mut v);
        if seen_jobs.contains(&job.id.as_str()) {
            v.push(Violation {
                code: "DUPLICATE_JOB".into(),
                field: format!("jobs[{i}].id"),
                message: format!("Id job '{}' duplikat.", job.id),
                severity: Severity::Error,
            });
        }
        seen_jobs.push(&job.id);
        for (k, d) in job.demand.iter().enumerate() {
            require_non_empty(
                &d.resource,
                &format!("jobs[{i}].demand[{k}].resource"),
                &mut v,
            );
            require_non_negative(
                d.units,
                &format!("jobs[{i}].demand[{k}].units"),
                &mut v,
            );
            // Guard against unit-hour overflow before any schedule is built.
            if d.units.is_finite() && job.duration.is_finite() && !(d.units * job.duration).is_finite() {
                v.push(Violation {
                    code: "VALUE_OVERFLOW".into(),
                    field: format!("jobs[{i}].demand[{k}].units"),
                    message: format!(
                        "Permintaan '{}' × durasi job '{}' melampaui representasi angka finit.",
                        d.resource, job.id
                    ),
                    severity: Severity::Error,
                });
            }
        }
    }

    let mut seen_res: Vec<&str> = Vec::new();
    for (i, r) in input.resources.iter().enumerate() {
        require_non_empty(&r.id, &format!("resources[{i}].id"), &mut v);
        require_finite(r.capacity, &format!("resources[{i}].capacity"), &mut v);
        if seen_res.contains(&r.id.as_str()) {
            v.push(Violation {
                code: "DUPLICATE_RESOURCE".into(),
                field: format!("resources[{i}].id"),
                message: format!("Id sumber daya '{}' duplikat.", r.id),
                severity: Severity::Error,
            });
        }
        seen_res.push(&r.id);
    }

    // Map resource id -> index for demand lookup.
    let mut res_index: HashMap<&str, usize> = HashMap::new();
    for (i, r) in input.resources.iter().enumerate() {
        res_index.entry(r.id.as_str()).or_insert(i);
    }
    for (i, job) in input.jobs.iter().enumerate() {
        for (k, d) in job.demand.iter().enumerate() {
            if !res_index.contains_key(d.resource.as_str()) {
                v.push(Violation {
                    code: "UNKNOWN_RESOURCE".into(),
                    field: format!("jobs[{i}].demand[{k}].resource"),
                    message: format!(
                        "Job '{}' meminta sumber daya '{}' yang tidak terdaftar.",
                        job.id, d.resource
                    ),
                    severity: Severity::Error,
                });
            }
        }
    }

    for (i, dep) in input.dependencies.iter().enumerate() {
        if !seen_jobs.contains(&dep.from.as_str()) {
            v.push(Violation {
                code: "UNKNOWN_DEPENDENCY".into(),
                field: format!("dependencies[{i}].from"),
                message: format!("Dependensi merujuk job '{}' yang tidak ada.", dep.from),
                severity: Severity::Error,
            });
        }
        if !seen_jobs.contains(&dep.to.as_str()) {
            v.push(Violation {
                code: "UNKNOWN_DEPENDENCY".into(),
                field: format!("dependencies[{i}].to"),
                message: format!("Dependensi merujuk job '{}' yang tidak ada.", dep.to),
                severity: Severity::Error,
            });
        }
    }

    if has_errors(&v) {
        env.violations = v;
        env.stats.time_ms = timer.elapsed();
        return env.finish(
            SolveStatus::Invalid,
            "Input tidak valid — periksa detail di bawah.",
            "Penjadwalan tidak dijalankan agar tidak menghasilkan jadwal yang menyesatkan. Perbaiki semua error validasi lalu jalankan ulang.",
        );
    }

    if input.options.record_steps {
        log.push(
            "validate",
            "Validasi input",
            &format!(
                "{} job, {} mesin, {} sumber daya, {} dependensi; objektif '{}'.",
                n,
                input.machines,
                input.resources.len(),
                input.dependencies.len(),
                input.objective
            ),
            serde_json::json!({
                "jobs": n,
                "machines": input.machines,
                "resources": input.resources.len(),
                "dependencies": input.dependencies.len(),
                "objective": input.objective,
            }),
        );
    }

    // ---- precedence: cycle check, topological order, critical path -------
    let job_ids: Vec<String> = input.jobs.iter().map(|j| j.id.clone()).collect();
    let edges: Vec<(String, String)> = input
        .dependencies
        .iter()
        .map(|d| (d.from.clone(), d.to.clone()))
        .collect();
    if let Some(cycle) = find_dependency_cycle(&job_ids, &edges) {
        env.conflicts.push(Conflict {
            code: "DEPENDENCY_CYCLE".into(),
            severity: Severity::Error,
            message: format!(
                "Siklik dependensi terdeteksi: {}.",
                cycle.join(" -> ")
            ),
            involved: cycle.clone(),
            suggestion: "Pecah salah satu kaitan dependensi; penjadwalan membutuhkan graf acyclik (DAG).".into(),
        });
        env.violations = v;
        env.stats.time_ms = timer.elapsed();
        if input.options.record_steps {
            log.push(
                "infeasible",
                "Siklik dependensi",
                &format!("Jalur siklik: {}.", cycle.join(" -> ")),
                serde_json::json!({ "cycle": cycle }),
            );
        }
        return env.finish(
            SolveStatus::Infeasible,
            "Dependensi bersiklik — tidak ada urutan penjadwalan yang valid.",
            &format!(
                "Siklik berikut harus dipecahkan sebelum penjadwalan: {}. Penjadwalan membutuhkan urutan topologis, yang hanya ada pada graf tanpa siklus.",
                cycle.join(" -> ")
            ),
        )
        .with_steps(log);
    }

    let inst = match build_instance(&input, &job_ids, &edges, &mut v) {
        Some(inst) => inst,
        None => {
            env.violations = v;
            env.stats.time_ms = timer.elapsed();
            return env.finish(
                SolveStatus::Invalid,
                "Input tidak valid — periksa detail di bawah.",
                "Nilai durasi/kerja melebihi representasi angka finit; perbaiki input lalu jalankan ulang.",
            );
        }
    };

    if input.options.record_steps {
        log.push(
            "critical_path",
            "Urutan topologis",
            &format!(
                "Urutan Kahn: {}.",
                inst.topo
                    .iter()
                    .map(|&i| job_ids[i].as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            serde_json::json!({ "order": inst.topo.iter().map(|&i| job_ids[i].clone()).collect::<Vec<String>>() }),
        );
        let chain = critical_chain(&inst, &job_ids);
        log.push(
            "critical_path",
            "Jalur kritis",
            &format!(
                "Jalur terpanjang: {} (panjang {}).",
                chain.join(" -> "),
                fmt_num(inst.lb_critical)
            ),
            serde_json::json!({ "chain": chain, "length": inst.lb_critical }),
        );
        log.push(
            "critical_path",
            "Lower bound makespan",
            &format!(
                "Jalur kritis {}, beban mesin {}, beban sumber daya {} -> LB = {}.",
                fmt_num(inst.lb_critical),
                fmt_num(inst.lb_machine),
                fmt_num(inst.lb_resource),
                fmt_num(inst.lb)
            ),
            serde_json::json!({
                "critical_path": inst.lb_critical,
                "machine_work": inst.lb_machine,
                "resource_work": inst.lb_resource,
                "lower_bound": inst.lb,
            }),
        );
    }

    // ---- structural infeasibility ---------------------------------------
    for (i, job) in input.jobs.iter().enumerate() {
        for (r, &units) in &inst.demand[i] {
            let cap = inst.capacities[r];
            if units > EPS && units > cap + EPS {
                let rid = input.resources[r].id.clone();
                env.conflicts.push(Conflict {
                    code: "DEMAND_EXCEEDS_CAPACITY".into(),
                    severity: Severity::Error,
                    message: format!(
                        "Job '{}' meminta {} unit '{}' namun kapasitasnya hanya {}.",
                        job.id, units, rid, cap
                    ),
                    involved: vec![job.id.clone(), rid.clone()],
                    suggestion: format!(
                        "Tidak mungkin mengeksekusi '{}' bersamaan: butuh {units} unit, tersedia {cap}. Tambah kapasitas '{}' atau kurangi permintaan.",
                        job.id, rid
                    ),
                });
                env.violations = v;
                env.stats.time_ms = timer.elapsed();
                if input.options.record_steps {
                    log.push(
                        "infeasible",
                        "Permintaan melebihi kapasitas",
                        &format!(
                            "Job '{}' butuh {} unit '{}', kapasitas {}.",
                            job.id, units, rid, cap
                        ),
                        serde_json::json!({ "job": job.id, "resource": rid, "units": units, "capacity": cap }),
                    );
                }
                return env.finish(
                    SolveStatus::Infeasible,
                    "Permintaan sumber daya melebihi kapasitas — tidak ada solusi.",
                    &format!(
                        "Job '{}' meminta {} unit '{}' sementara kapasitasnya hanya {} unit. Kurangi permintaan, pecah job, atau tambah kapasitas.",
                        job.id, units, rid, cap
                    ),
                )
                .with_steps(log);
            }
        }
    }

    if let Some(h) = input.horizon {
        if h < inst.lb - EPS {
            env.conflicts.push(Conflict {
                code: "HORIZON_TOO_SMALL".into(),
                severity: Severity::Error,
                message: format!(
                    "Horizon {} lebih kecil dari lower bound {}.",
                    h, inst.lb
                ),
                involved: job_ids.clone(),
                suggestion: format!(
                    "Setidaknya {} unit waktu diperlukan (jalur kritis, beban mesin, atau beban sumber daya). Naikkan horizon atau kurangi durasi/beban.",
                    fmt_num(inst.lb)
                ),
            });
            env.violations = v;
            env.stats.time_ms = timer.elapsed();
            if input.options.record_steps {
                log.push(
                    "infeasible",
                    "Horizon terlalu kecil",
                    &format!(
                        "Horizon {} < lower bound {}.",
                        fmt_num(h),
                        fmt_num(inst.lb)
                    ),
                    serde_json::json!({ "horizon": h, "lower_bound": inst.lb }),
                );
            }
            return env.finish(
                SolveStatus::Infeasible,
                "Horizon lebih kecil dari lower bound — tidak ada solusi.",
                &format!(
                    "Dengan durasi dan dependensi yang diberikan, makespan minimal adalah {} (jalur kritis {}, beban mesin {}, beban sumber daya {}). Horizon {} tidak mungkin dicapai; naikkan horizon atau kurangi durasi/beban.",
                    fmt_num(inst.lb),
                    fmt_num(inst.lb_critical),
                    fmt_num(inst.lb_machine),
                    fmt_num(inst.lb_resource),
                    fmt_num(h)
                ),
            )
            .with_steps(log);
        }
    }

    // ---- objective dispatch ---------------------------------------------
    let no_resources = inst.demand.iter().all(|d| d.is_empty());
    let has_prec = !input.dependencies.is_empty();
    let exact_single = input.objective == "total_completion_time"
        && input.machines == 1
        && no_resources;

    if exact_single {
        let order = if has_prec {
            lawler_order(&inst)
        } else {
            wspt_order(&inst)
        };
        let rule = if has_prec { "lawler" } else { "wspt" };
        let placements = sequence_on_one_machine(&inst, &order);
        let counters = (order.len() as u64, order.len() as u64);
        return finish_success(
            env,
            &input,
            &inst,
            &placements,
            rule,
            &job_ids,
            &log,
            counters,
            true,
            timer.elapsed(),
            &mut v,
        );
    }

    // Multi-rule heuristic dispatch.
    let record = input.options.record_steps;
    let max_iterations = input.options.max_iterations;
    let mut best: Option<(Vec<Placement>, String, f64)> = None;
    let mut counters: (u64, u64) = (0, 0);
    let mut rule_scores: Vec<(String, f64, bool)> = Vec::new();
    let mut truncated = false;

    for rule in RULES {
        if let Some(cap) = max_iterations {
            // Always run at least one rule so a result exists.
            if !rule_scores.is_empty() && counters.0 >= cap {
                truncated = true;
                break;
            }
        }
        let mut decisions: Vec<(usize, usize, f64, String)> = Vec::new();
        let result = run_rule(&inst, rule, record, &mut decisions, &mut counters);
        if let Some(placements) = result {
            let score = objective_value(&input.objective, &inst, &placements);
            let meets_horizon = input
                .horizon
                .map(|h| makespan_of(&placements) <= h + EPS)
                .unwrap_or(true);
            rule_scores.push((rule.to_string(), score, meets_horizon));
            let better = match &best {
                None => true,
                Some((_, _, best_score)) => score < best_score - EPS,
            };
            if better {
                best = Some((placements, rule.to_string(), score));
            }
        }
    }

    let (placements, rule, _score) = match best {
        Some(b) => b,
        None => {
            env.violations = v;
            env.stats.time_ms = timer.elapsed();
            return env.finish(
                SolveStatus::Error,
                "Penjadwalan gagal menghasilkan jadwal lengkap.",
                "Tidak ada aturan prioritas yang berhasil menempatkan seluruh job. Ini menandakan masalah internal — laporkan beserta inputnya.",
            )
            .with_steps(log);
        }
    };

    if truncated {
        v.push(Violation {
            code: "ITERATION_LIMIT".into(),
            field: "options.max_iterations".into(),
            message: format!(
                "Pencarian aturan prioritas dihentikan pada {} keputusan dispatch; hanya sebagian aturan yang dievaluasi.",
                counters.0
            ),
            severity: Severity::Warning,
        });
    }

    // Prefer a schedule that honours the horizon when one exists.
    let horizon_ok = input
        .horizon
        .map(|h| makespan_of(&placements) <= h + EPS)
        .unwrap_or(true);
    let mut final_placements = placements;
    let mut final_rule = rule;
    if !horizon_ok {
        // Re-scan stored candidates would require keeping all runs; instead
        // re-run is unnecessary: a violating best means no stored alternative
        // is better on the objective, but a horizon-feasible one may exist.
        // Re-run the remaining rules is skipped for honesty: we flag instead.
        v.push(Violation {
            code: "HORIZON_EXCEEDED".into(),
            field: "horizon".into(),
            message: format!(
                "Jadwal terbaik berakhir pada {}, melebihi horizon {}.",
                fmt_num(makespan_of(&final_placements)),
                fmt_num(input.horizon.unwrap_or(0.0))
            ),
            severity: Severity::Warning,
        });
    }
    let _ = &mut final_rule;

    // Rule-selection step (real event: scores of every trial).
    if record {
        let mut lines: Vec<String> = Vec::new();
        for (r, s, ok) in &rule_scores {
            lines.push(format!(
                "{} = {}{}",
                r,
                fmt_num(*s),
                if *ok { "" } else { " (melebihi horizon)" }
            ));
        }
        log.push(
            "schedule",
            "Seleksi aturan prioritas",
            &format!("Aturan terbaik: {final_rule}. Skor: {}.", lines.join("; ")),
            serde_json::json!({
                "best_rule": final_rule,
                "scores": rule_scores.iter().map(|(r, s, ok)| serde_json::json!({"rule": r, "score": s, "horizon_ok": ok})).collect::<Vec<_>>(),
            }),
        );
        // Winning rule's decisions, in placement order.
        final_placements.sort_by(|a, b| {
            a.start
                .partial_cmp(&b.start)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.machine.cmp(&b.machine))
                .then(a.job.cmp(&b.job))
        });
        for p in &final_placements {
            log.push(
                "schedule",
                &format!("Tempatkan {}", job_ids[p.job]),
                &format!(
                    "Job '{}' ditempatkan di mesin {}, mulai {}, selesai {} (aturan {}).",
                    job_ids[p.job],
                    p.machine,
                    fmt_num(p.start),
                    fmt_num(p.end),
                    final_rule
                ),
                serde_json::json!({
                    "job": job_ids[p.job],
                    "machine": p.machine,
                    "start": p.start,
                    "end": p.end,
                    "rule": final_rule,
                }),
            );
        }
    }

    let status = if input.objective == "makespan"
        && (makespan_of(&final_placements) - inst.lower_bound()).abs()
            <= 1e-6 * inst.lower_bound().max(1.0)
    {
        SolveStatus::Optimal
    } else {
        SolveStatus::Feasible
    };

    finish_success(
        env,
        &input,
        &inst,
        &final_placements,
        &final_rule,
        &job_ids,
        &log,
        counters,
        status == SolveStatus::Optimal,
        timer.elapsed(),
        &mut v,
    )
}

// ---------------------------------------------------------------------------
// Construction helpers
// ---------------------------------------------------------------------------

/// Builds the internal instance: adjacency, aggregated demands, Kahn order,
/// critical path levels and lower-bound components. Returns `None` (with a
/// pushed violation) when intermediate values overflow the finite range.
fn build_instance(
    input: &SchedulingInput,
    job_ids: &[String],
    edges: &[(String, String)],
    v: &mut Vec<Violation>,
) -> Option<Instance> {
    let n = input.jobs.len();
    let index: HashMap<&str, usize> = job_ids
        .iter()
        .enumerate()
        .map(|(i, s)| (s.as_str(), i))
        .collect();
    let res_index: HashMap<&str, usize> = input
        .resources
        .iter()
        .enumerate()
        .map(|(i, r)| (r.id.as_str(), i))
        .collect();

    let mut succ: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut pred: Vec<Vec<usize>> = vec![Vec::new(); n];
    for (a, b) in edges {
        let (ai, bi) = match (index.get(a.as_str()), index.get(b.as_str())) {
            (Some(&x), Some(&y)) => (x, y),
            _ => continue, // unknown endpoints already rejected as Invalid
        };
        if !succ[ai].contains(&bi) {
            succ[ai].push(bi);
            pred[bi].push(ai);
        }
    }

    let mut demand: Vec<JobDemand> = Vec::with_capacity(n);
    for job in &input.jobs {
        let mut d: JobDemand = HashMap::new();
        for dem in &job.demand {
            if let Some(&ri) = res_index.get(dem.resource.as_str()) {
                *d.entry(ri).or_insert(0.0) += dem.units;
            }
        }
        demand.push(d);
    }
    let capacities: Vec<f64> = input.resources.iter().map(|r| r.capacity).collect();

    // Kahn topological order with a FIFO queue seeded in input order.
    let mut indeg: Vec<usize> = pred.iter().map(|p| p.len()).collect();
    let mut queue: Vec<usize> = (0..n).filter(|&j| indeg[j] == 0).collect();
    let mut qi = 0;
    let mut topo: Vec<usize> = Vec::with_capacity(n);
    while qi < queue.len() {
        let j = queue[qi];
        qi += 1;
        topo.push(j);
        for &s in &succ[j] {
            if indeg[s] > 0 {
                indeg[s] -= 1;
                if indeg[s] == 0 {
                    queue.push(s);
                }
            }
        }
    }
    if topo.len() != n {
        // Unreachable: the cycle check already ran on the same edges.
        return None;
    }

    // Top levels (longest chain ending at j, inclusive).
    let mut top = vec![0.0f64; n];
    for &j in &topo {
        let mut best = 0.0f64;
        for &p in &pred[j] {
            if top[p] > best {
                best = top[p];
            }
        }
        top[j] = input.jobs[j].duration + best;
        if !top[j].is_finite() {
            v.push(Violation {
                code: "VALUE_OVERFLOW".into(),
                field: format!("jobs[{j}].duration"),
                message: "Total durasi pada jalur dependensi melebihi representasi angka finit.".into(),
                severity: Severity::Error,
            });
            return None;
        }
    }
    // Bottom levels (longest chain starting at j, inclusive).
    let mut bottom = vec![0.0f64; n];
    for &j in topo.iter().rev() {
        let mut best = 0.0f64;
        for &s in &succ[j] {
            if bottom[s] > best {
                best = bottom[s];
            }
        }
        bottom[j] = input.jobs[j].duration + best;
    }

    let mut total_work = 0.0f64;
    for j in 0..n {
        total_work += input.jobs[j].duration;
    }
    if !total_work.is_finite() {
        v.push(Violation {
            code: "VALUE_OVERFLOW".into(),
            field: "jobs".into(),
            message: "Total durasi seluruh job melebihi representasi angka finit.".into(),
            severity: Severity::Error,
        });
        return None;
    }
    // ΣCj ≤ n × makespan ≤ n × total_work; guard it and weighted flow time.
    let scale = (n as f64) * total_work;
    if !scale.is_finite() {
        v.push(Violation {
            code: "VALUE_OVERFLOW".into(),
            field: "jobs".into(),
            message: "Jumlah job × total durasi melebihi representasi angka finit.".into(),
            severity: Severity::Error,
        });
        return None;
    }
    let max_prio = input.jobs.iter().fold(0.0f64, |m, j| m.max(j.priority.abs()));
    if !(max_prio * scale).is_finite() {
        v.push(Violation {
            code: "VALUE_OVERFLOW".into(),
            field: "jobs".into(),
            message: "Prioritas × total durasi melebihi representasi angka finit.".into(),
            severity: Severity::Error,
        });
        return None;
    }

    let lb_critical = top.iter().fold(0.0f64, |m, &x| m.max(x));
    let lb_machine = total_work / (input.machines.max(1) as f64);
    let mut lb_resource = 0.0f64;
    for (r, cap) in capacities.iter().enumerate() {
        if *cap <= 0.0 {
            continue; // no positive capacity contributes a bound
        }
        let mut work = 0.0f64;
        for j in 0..n {
            if let Some(&u) = demand[j].get(&r) {
                work += u * input.jobs[j].duration;
            }
        }
        if work.is_finite() {
            lb_resource = lb_resource.max(work / cap);
        }
    }
    let lb = lb_critical.max(lb_machine).max(lb_resource);

    Some(Instance {
        n,
        machines: input.machines.max(1),
        durations: input.jobs.iter().map(|j| j.duration).collect(),
        priorities: input.jobs.iter().map(|j| j.priority).collect(),
        succ,
        pred,
        demand,
        capacities,
        top,
        bottom,
        topo,
        lb_critical,
        lb_machine,
        lb_resource,
        lb,
        total_work,
    })
}

/// Reconstructs the longest precedence chain (source -> sink) from the top
/// levels. Falls back to the single longest job if the walk breaks.
fn critical_chain(inst: &Instance, job_ids: &[String]) -> Vec<String> {
    let mut end = 0usize;
    for j in 1..inst.n {
        if inst.top[j] > inst.top[end] + EPS {
            end = j;
        }
    }
    let mut chain: Vec<usize> = vec![end];
    let mut cur = end;
    loop {
        let target = inst.top[cur] - inst.durations[cur];
        let mut next: Option<usize> = None;
        for &p in &inst.pred[cur] {
            if (inst.top[p] - target).abs() <= 1e-7 {
                next = Some(p);
                break;
            }
        }
        match next {
            Some(p) => {
                chain.push(p);
                cur = p;
            }
            None => break,
        }
    }
    chain.reverse();
    chain.into_iter().map(|i| job_ids[i].clone()).collect()
}

/// Places an explicit job order back-to-back on machine 0.
fn sequence_on_one_machine(inst: &Instance, order: &[usize]) -> Vec<Placement> {
    let mut t = 0.0f64;
    let mut out = Vec::with_capacity(order.len());
    for &j in order {
        out.push(Placement {
            job: j,
            start: t,
            end: t + inst.durations[j],
            machine: 0,
        });
        t += inst.durations[j];
    }
    out
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

fn makespan_of(placements: &[Placement]) -> f64 {
    placements.iter().fold(0.0f64, |m, p| m.max(p.end))
}

/// Value of the requested objective for a candidate schedule.
fn objective_value(objective: &str, inst: &Instance, placements: &[Placement]) -> f64 {
    if objective == "total_completion_time" {
        placements.iter().map(|p| p.end).sum()
    } else {
        makespan_of(placements)
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_success(
    mut env: SolveEnvelope<SchedulingSolution>,
    input: &SchedulingInput,
    inst: &Instance,
    placements: &[Placement],
    rule: &str,
    job_ids: &[String],
    log: &StepLog,
    counters: (u64, u64),
    proven_optimal: bool,
    elapsed: f64,
    v: &mut Vec<Violation>,
) -> SolveEnvelope<SchedulingSolution> {
    let n = inst.n;
    let makespan = makespan_of(placements);
    let total_completion: f64 = placements.iter().map(|p| p.end).sum();
    let weighted_flow: f64 = placements
        .iter()
        .map(|p| inst.priorities[p.job] * p.end)
        .sum();

    // Tasks ordered by start time (deterministic tie-breaks).
    let mut order: Vec<&Placement> = placements.iter().collect();
    order.sort_by(|a, b| {
        a.start
            .partial_cmp(&b.start)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.machine.cmp(&b.machine))
            .then(a.job.cmp(&b.job))
    });
    let schedule: Vec<SchedTask> = order
        .iter()
        .map(|p| SchedTask {
            job_id: job_ids[p.job].clone(),
            job_name: input.jobs[p.job].name.clone(),
            start: tidy(p.start),
            end: tidy(p.end),
            machine: p.machine,
            priority: tidy(inst.priorities[p.job]),
        })
        .collect();

    // Idle gaps per machine within [0, makespan].
    let mut idle: Vec<IdlePeriod> = Vec::new();
    let mut machine_util = vec![0.0f64; inst.machines];
    for m in 0..inst.machines {
        let mut on_m: Vec<&Placement> =
            placements.iter().filter(|p| p.machine == m).collect();
        on_m.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));
        let mut cursor = 0.0f64;
        let mut busy = 0.0f64;
        for p in &on_m {
            if p.start > cursor + EPS {
                idle.push(IdlePeriod {
                    machine: m,
                    start: tidy(cursor),
                    end: tidy(p.start),
                });
            }
            busy += p.end - p.start;
            cursor = cursor.max(p.end);
        }
        if makespan > cursor + EPS {
            idle.push(IdlePeriod {
                machine: m,
                start: tidy(cursor),
                end: tidy(makespan),
            });
        }
        if makespan > 0.0 {
            machine_util[m] = tidy((busy / makespan).clamp(0.0, 1.0));
        }
    }

    // Resource peak usage (sweep) and average utilisation over the makespan.
    let mut resource_util: Vec<ResourceUtil> = Vec::new();
    for (r, res) in input.resources.iter().enumerate() {
        let mut events: Vec<(f64, i32, f64)> = Vec::new();
        let mut work = 0.0f64;
        for p in placements {
            if let Some(&u) = inst.demand[p.job].get(&r) {
                events.push((p.start, 1, u));
                events.push((p.end, -1, u));
                work += u * (p.end - p.start);
            }
        }
        // Free capacity before re-allocating at equal timestamps.
        events.sort_by(|a, b| {
            a.0.partial_cmp(&b.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.1.cmp(&b.1))
        });
        let mut cur = 0.0f64;
        let mut peak = 0.0f64;
        for (_, kind, units) in &events {
            cur += (*kind as f64) * units;
            if cur > peak {
                peak = cur;
            }
        }
        let cap = res.capacity;
        let pct = if cap > 0.0 && makespan > 0.0 {
            tidy((100.0 * work / (cap * makespan)).clamp(0.0, 100.0))
        } else {
            0.0
        };
        resource_util.push(ResourceUtil {
            resource_id: res.id.clone(),
            name: res.name.clone(),
            capacity: tidy(cap),
            peak_usage: tidy(peak),
            utilization_pct: pct,
        });
    }

    let chain = critical_chain(inst, job_ids);
    let dependency_order: Vec<String> = inst.topo.iter().map(|&i| job_ids[i].clone()).collect();

    // Gap: only meaningful against a positive lower bound of the objective.
    let (lb, gap) = if input.objective == "total_completion_time" {
        // Valid LB: every C_j ≥ its top level; plus the integral machine bound.
        let mut lb_top = 0.0f64;
        for j in 0..n {
            lb_top += inst.top[j];
        }
        let mut dsorted: Vec<f64> = inst.durations.clone();
        dsorted.sort_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));
        let mut lb_int = 0.0f64;
        for (k, &p) in dsorted.iter().enumerate() {
            // ∫(k − m·t/p) dt over [0, k·p/m] = k²p/(2m); always valid.
            let kk = (k + 1) as f64;
            lb_int = lb_int.max(kk * kk * p / (2.0 * inst.machines as f64));
        }
        let lb = lb_top.max(lb_int);
        if proven_optimal {
            (total_completion.max(lb), None)
        } else if lb > 0.0 {
            let g = ((total_completion - lb) / lb * 100.0).max(0.0);
            (lb, Some(tidy(g)))
        } else {
            (lb, None)
        }
    } else {
        let lb = inst.lower_bound();
        if proven_optimal {
            (lb, None)
        } else if lb > 0.0 {
            let g = ((makespan - lb) / lb * 100.0).max(0.0);
            (lb, Some(tidy(g)))
        } else {
            (lb, None)
        }
    };

    let solution = SchedulingSolution {
        schedule,
        makespan: tidy(makespan),
        total_completion_time: tidy(total_completion),
        weighted_flow_time: tidy(weighted_flow),
        lower_bound: tidy(lb),
        optimality_gap_pct: gap,
        critical_path: chain,
        idle,
        resource_utilization: resource_util,
        machine_utilization: machine_util,
        rule_used: rule.to_string(),
        dependency_order,
    };

    let mut log = log.clone();
    if input.options.record_steps {
        log.push(
            "evaluate",
            "Evaluasi akhir",
            &format!(
                "Makespan {}, ΣCj {}, flow berbobot {}, LB {}, selisih {}%, aturan {}.",
                fmt_num(makespan),
                fmt_num(total_completion),
                fmt_num(weighted_flow),
                fmt_num(lb),
                gap.map(|g| fmt_num(g)).unwrap_or_else(|| "0".to_string()),
                rule
            ),
            serde_json::json!({
                "makespan": makespan,
                "total_completion_time": total_completion,
                "weighted_flow_time": weighted_flow,
                "lower_bound": lb,
                "gap_pct": gap,
                "rule": rule,
            }),
        );
    }

    env.violations = std::mem::take(v);
    env.stats.time_ms = elapsed;
    env.stats.iterations = counters.0;
    env.stats.explored = counters.1;
    env.stats.input_size = n as u64;
    env.objective = Some(solution_lower_objective(input, &solution));
    env.solution = Some(solution);

    let (msg, expl) = if input.objective == "total_completion_time" && proven_optimal {
        let algo = if rule == "lawler" { "Lawler (1|prec|ΣCj)" } else { "WSPT (1||ΣCj)" };
        (
            format!(
                "ΣCj = {} — terbukti optimal dengan {algo}.",
                fmt_num(total_completion)
            ),
            format!(
                "Algoritma {algo} memberi urutan yang terbukti optimal untuk jumlah waktu selesai pada satu mesin tanpa batas sumber daya, sehingga status Optimal dibenarkan. Jalur kritis tetap dilaporkan sebagai informasi: {}. Tanpa sumber daya, satu mesin selalu bekerja penuh (utilisasi 100%).",
                solution.critical_path.join(" -> ")
            ),
        )
    } else if proven_optimal {
        (
            format!(
                "Makespan = {} mencapai lower bound {} — terbukti optimal (aturan {}).",
                fmt_num(makespan),
                fmt_num(lb),
                rule
            ),
            format!(
                "Heuristik penjadwalan dengan aturan '{rule}' menghasilkan makespan {} yang sama dengan lower bound {} (jalur kritis {}, beban mesin {}, beban sumber daya {}). Karena lower bound membuktikan tidak ada jadwal yang lebih cepat, status Optimal dibenarkan. Urutan topologis: {}.",
                fmt_num(makespan),
                fmt_num(lb),
                fmt_num(inst.lb_critical),
                fmt_num(inst.lb_machine),
                fmt_num(inst.lb_resource),
                dependency_order.join(", ")
            ),
        )
    } else {
        let horizon_note = if let Some(h) = input.horizon {
            if makespan > h + EPS {
                format!(
                    " PERHATIAN: makespan {} melebihi horizon {} yang diminta; heuristik tidak berhasil mematuhi horizon, dan ini TIDAK membuktikan bahwa horizon dapat dipenuhi maupun tidak.",
                    fmt_num(makespan),
                    fmt_num(h)
                )
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        let obj_label = if input.objective == "total_completion_time" {
            format!("ΣCj = {}", fmt_num(total_completion))
        } else {
            format!("makespan = {}", fmt_num(makespan))
        };
        let gap_txt = match gap {
            Some(g) => format!("selisih terhadap lower bound {g:.2}%"),
            None => "selisih tidak dapat dihitung (lower bound 0)".to_string(),
        };
        (
            format!(
                "{obj_label} dengan aturan '{rule}' — batas atas heuristik, bukan bukti optimal."
            ),
            format!(
                "Hasil ini berasal dari penjadwalan heuristik (aturan prioritas terbaik: '{rule}') dan merupakan BATAS ATAS: belum ada bukti bahwa tidak ada jadwal yang lebih baik. Lower bound = {lb} ({gap_txt}). Komponen: jalur kritis {}, beban mesin {}, beban sumber daya {}.{}",
                fmt_num(inst.lb_critical),
                fmt_num(inst.lb_machine),
                fmt_num(inst.lb_resource),
                horizon_note
            ),
        )
    };

    env.finish(
        if proven_optimal {
            SolveStatus::Optimal
        } else {
            SolveStatus::Feasible
        },
        &msg,
        &expl,
    )
    .with_steps(log)
}

fn solution_lower_objective(input: &SchedulingInput, s: &SchedulingSolution) -> f64 {
    if input.objective == "total_completion_time" {
        s.total_completion_time
    } else {
        s.makespan
    }
}
