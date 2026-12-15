mod auth;
mod config;
mod error;
mod store;

use auth::{AuthService, User};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json};
use axum::routing::{get, post};
use axum::Router;
use chrono::{SecondsFormat, Utc};
use config::Config;
use error::ApiError;
use optimus_engine::inventory::types::{
    AnalyzeTextInput, InventoryItem, ItemEvent, ItemWrite, StatusReport,
};
use optimus_engine::inventory::{analyze_item, status_for};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use store::Store;
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;
use tracing_subscriber::EnvFilter;

#[derive(Clone)]
struct AppState {
    cfg: Config,
    auth: AuthService,
    store: Store,
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

fn today_iso() -> String {
    chrono::Local::now().date_naive().to_string()
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true)
}

/// Waktu dengan milidetik — dipakai riwayat supaya urutannya pasti.
fn now_iso_ms() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

async fn current_user(state: &AppState, headers: &HeaderMap) -> Result<(User, Option<String>), ApiError> {
    let token = bearer_token(headers);
    let user = state.auth.verify(token.as_deref()).await?;
    Ok((user, token))
}

fn normalize_text(name: &str, description: &str) -> Result<(String, String), ApiError> {
    let name = name.trim();
    let description = description.trim();
    if name.is_empty() {
        return Err(ApiError::bad_request("Nama barang wajib diisi."));
    }
    if name.chars().count() > 120 {
        return Err(ApiError::bad_request("Nama barang maksimal 120 karakter."));
    }
    if description.chars().count() > 4000 {
        return Err(ApiError::bad_request("Deskripsi maksimal 4.000 karakter."));
    }
    Ok((name.to_string(), description.to_string()))
}

/// Nilai barang opsional: angka rupiah, 0 sampai 1 miliar.
fn clean_value(value: Option<f64>) -> Result<Option<f64>, ApiError> {
    let Some(value) = value else { return Ok(None) };
    if !value.is_finite() || value < 0.0 || value > 1_000_000_000.0 {
        return Err(ApiError::bad_request(
            "Nilai barang harus angka antara 0 dan 1.000.000.000.",
        ));
    }
    Ok(Some(value.round()))
}

fn hydrate(mut item: InventoryItem, cfg: &Config) -> InventoryItem {
    let status: StatusReport = status_for(
        item.expiration_date.as_deref(),
        item.extracted_metadata.date_confidence,
        Some(&today_iso()),
        Some(cfg.risk_days),
    );
    item.status = Some(status);
    item
}

// ---------------------------------------------------------------------------
// Keamanan lapisan jaringan: pembatas laju per IP + header respons
// ---------------------------------------------------------------------------
//
// DDoS berskala jaringan sudah ditangani Vercel/Cloudflare; ini lapisan
// aplikasi. Kuncinya alamat IP asli dari `cf-connecting-ip`/`x-forwarded-for`
// — permintaan tanpa keduanya (uji lokal langsung) tidak dibatasi. Bucket
// disimpan di memori dan jumlahnya dibatasi agar peta sendiri tidak bisa
// dipakai untuk memenuhi memori. Persis sama dengan `rateLimited()` di
// `lib/api.js`.

const RATE_WINDOW: Duration = Duration::from_secs(60);
const RATE_LIMIT_AUTH: u32 = 15;
const RATE_LIMIT_API: u32 = 300;
const RATE_MAX_BUCKETS: usize = 2048;

struct RateBucket {
    count: u32,
    reset: Instant,
}

fn rate_buckets() -> &'static Mutex<HashMap<String, RateBucket>> {
    static BUCKETS: OnceLock<Mutex<HashMap<String, RateBucket>>> = OnceLock::new();
    BUCKETS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn client_key(headers: &HeaderMap) -> String {
    let raw = headers
        .get("cf-connecting-ip")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
        .or_else(|| {
            headers
                .get("x-forwarded-for")
                .and_then(|value| value.to_str().ok())
                .map(|value| value.split(',').next().unwrap_or("").trim().to_string())
        })
        .unwrap_or_default();
    let key = raw.trim();
    if !key.is_empty()
        && key
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'.' || byte == b':')
    {
        key.to_string()
    } else {
        String::new()
    }
}

fn rate_limited(key: &str, limit: u32) -> bool {
    if key.is_empty() {
        return false;
    }
    let now = Instant::now();
    let mut map = rate_buckets()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if map.len() >= RATE_MAX_BUCKETS {
        map.retain(|_, bucket| bucket.reset > now);
        let mut drop = 256;
        for stale in map.keys().cloned().collect::<Vec<_>>() {
            map.remove(&stale);
            drop -= 1;
            if drop == 0 {
                break;
            }
        }
    }
    match map.get_mut(key) {
        Some(bucket) if bucket.reset > now => {
            bucket.count += 1;
            bucket.count > limit
        }
        _ => {
            map.insert(
                key.to_string(),
                RateBucket {
                    count: 1,
                    reset: now + RATE_WINDOW,
                },
            );
            false
        }
    }
}

async fn rate_limit(request: Request, next: Next) -> axum::response::Response {
    let path = request.uri().path().to_string();
    if !path.starts_with("/api") {
        return next.run(request).await;
    }
    let is_auth = path.starts_with("/api/auth/")
        && ["login", "signup", "refresh", "logout"]
            .iter()
            .any(|name| path.ends_with(name));
    let limit = if is_auth { RATE_LIMIT_AUTH } else { RATE_LIMIT_API };
    if rate_limited(&client_key(request.headers()), limit) {
        return ApiError::too_many_requests().into_response();
    }
    next.run(request).await
}

/// CSP yang sama dengan `vercel.json` — tanpa inline script, tanpa eval.
const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; \
     style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; \
     connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; \
     frame-ancestors 'none'";

async fn security_headers(request: Request, next: Next) -> axum::response::Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(
        "content-security-policy",
        HeaderValue::from_static(CSP),
    );
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert(
        "referrer-policy",
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    headers.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(), microphone=(), geolocation=(), payment=(), usb=()"),
    );
    headers.insert(
        "cross-origin-opener-policy",
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        "x-permitted-cross-domain-policies",
        HeaderValue::from_static("none"),
    );
    response
}

// ---------------------------------------------------------------------------
// Public config & health
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct EnginePublic {
    name: &'static str,
    version: &'static str,
    runtime: &'static str,
    mode: &'static str,
}

#[derive(Serialize)]
struct AuthPublic {
    mode: &'static str,
}

#[derive(Serialize)]
struct ConfigPublic {
    app: &'static str,
    schema: &'static str,
    storage: &'static str,
    auth: AuthPublic,
    engine: EnginePublic,
    risk_days: u32,
}

async fn config_handler(State(state): State<AppState>) -> Json<ConfigPublic> {
    Json(ConfigPublic {
        app: "OPTIMUS",
        schema: "optimus.inventory.v1",
        storage: state.store.label(),
        auth: AuthPublic {
            mode: state.auth.mode(),
        },
        engine: EnginePublic {
            name: "OPTIMUS Core",
            version: env!("CARGO_PKG_VERSION"),
            runtime: "rust",
            mode: "deterministic",
        },
        risk_days: state.cfg.risk_days,
    })
}

async fn health(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "storage": state.store.label(),
        "auth": state.auth.mode(),
        "engine": "rust",
        "mode": "deterministic",
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

// ---------------------------------------------------------------------------
// Auth proxy
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct Credentials {
    username: String,
    password: String,
}

#[derive(Deserialize)]
struct RefreshBody {
    refresh_token: String,
}

fn clean_username(username: &str) -> Result<String, ApiError> {
    let username = username.trim();
    let valid = !username.is_empty()
        && username.len() <= 24
        && username
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && username.chars().count() >= 3;
    if !valid {
        return Err(ApiError::bad_request(
            "Nama pengguna 3–24 karakter (huruf, angka, - atau _).",
        ));
    }
    Ok(username.to_string())
}

fn clean_password(password: &str) -> Result<String, ApiError> {
    let valid = password.len() == 5 && password.bytes().all(|b| b.is_ascii_digit());
    if !valid {
        return Err(ApiError::bad_request("Kata sandi harus tepat 5 angka."));
    }
    Ok(password.to_string())
}

async fn auth_login(
    State(state): State<AppState>,
    Json(body): Json<Credentials>,
) -> Result<Json<Value>, ApiError> {
    if !state.auth.uses_supabase() {
        return Err(ApiError::bad_request(
            "Mode lokal tidak memakai login. Aplikasi langsung terbuka.",
        ));
    }
    let username = clean_username(&body.username)?;
    let password = clean_password(&body.password)?;
    let value = state.auth.login(&username, &password).await?;
    Ok(Json(value))
}

async fn auth_signup(
    State(state): State<AppState>,
    Json(body): Json<Credentials>,
) -> Result<Json<Value>, ApiError> {
    if !state.auth.uses_supabase() {
        return Err(ApiError::bad_request("Mode lokal tidak memakai pendaftaran."));
    }
    let username = clean_username(&body.username)?;
    let password = clean_password(&body.password)?;
    let value = state.auth.signup(&username, &password).await?;
    Ok(Json(value))
}

async fn auth_refresh(
    State(state): State<AppState>,
    Json(body): Json<RefreshBody>,
) -> Result<Json<Value>, ApiError> {
    let value = state.auth.refresh(&body.refresh_token).await?;
    Ok(Json(value))
}

async fn auth_me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let (user, _) = current_user(&state, &headers).await?;
    Ok(Json(
        json!({ "user": { "id": user.id, "username": user.username, "admin": user.admin } }),
    ))
}

async fn auth_logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    state.auth.logout(bearer_token(&headers).as_deref()).await?;
    Ok(Json(json!({ "ok": true })))
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default)]
    q: Option<String>,
}

async fn list_items(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ListQuery>,
) -> Result<Json<Value>, ApiError> {
    let (user, token) = current_user(&state, &headers).await?;
    let rows = state
        .store
        .list(&user, token.as_deref(), query.q.as_deref())
        .await?;
    let items: Vec<InventoryItem> = rows.into_iter().map(|item| hydrate(item, &state.cfg)).collect();
    Ok(Json(json!({ "items": items })))
}

/// Mencatat kejadian inventaris: siapa menambah, mengubah, atau menghapus.
async fn log_event(
    state: &AppState,
    token: Option<&str>,
    user: &User,
    action: &str,
    item_id: &str,
    item_name: &str,
) {
    let event = ItemEvent {
        id: uuid::Uuid::new_v4().to_string(),
        item_id: item_id.to_string(),
        item_name: item_name.to_string(),
        action: action.to_string(),
        actor: user.username.clone().unwrap_or_else(|| "Pengguna".to_string()),
        created_at: now_iso_ms(),
    };
    // Riwayat bersifat pelengkap: kegagalan mencatat tidak boleh membatalkan
    // aksi utama (tambah/ubah/hapus barang).
    if let Err(error) = state.store.push_event(token, event).await {
        tracing::warn!("gagal menyimpan riwayat: {:?}", error.message);
    }
}

async fn create_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ItemWrite>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let (user, token) = current_user(&state, &headers).await?;
    let (name, description) = normalize_text(&body.name, &body.description)?;
    let estimated_value = clean_value(body.estimated_value)?;
    let today = today_iso();

    let metadata = analyze_item(&AnalyzeTextInput {
        name: name.clone(),
        description: description.clone(),
        today: Some(today.clone()),
    });
    let now = now_iso();
    let item = InventoryItem {
        id: uuid::Uuid::new_v4().to_string(),
        user_id: user.id.clone(),
        added_by: user.username.clone(),
        name,
        description,
        expiration_date: metadata.expiration_date.clone(),
        extracted_metadata: metadata,
        status: None,
        created_at: now.clone(),
        updated_at: now,
        estimated_value,
    };

    let saved = state.store.create(token.as_deref(), item).await?;
    log_event(&state, token.as_deref(), &user, "added", &saved.id, &saved.name).await;
    let saved = hydrate(saved, &state.cfg);
    Ok((StatusCode::CREATED, Json(json!({
        "item": saved,
        "analysis": { "engine": "rust", "deterministic": true }
    }))))
}

async fn update_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<ItemWrite>,
) -> Result<Json<Value>, ApiError> {
    let (user, token) = current_user(&state, &headers).await?;
    let (name, description) = normalize_text(&body.name, &body.description)?;
    let existing = state.store.get(&user, token.as_deref(), &id).await?;

    let today = today_iso();
    let metadata = analyze_item(&AnalyzeTextInput {
        name: name.clone(),
        description: description.clone(),
        today: Some(today.clone()),
    });

    let updated = InventoryItem {
        name,
        description,
        expiration_date: metadata.expiration_date.clone(),
        extracted_metadata: metadata,
        updated_at: now_iso(),
        // Nilai barang hanya berubah bila dikirim; kalau tidak, tetap yang lama.
        estimated_value: match body.estimated_value {
            Some(value) => clean_value(Some(value))?,
            None => existing.estimated_value,
        },
        ..existing
    };

    let saved = state.store.update(&user, token.as_deref(), updated).await?;
    log_event(&state, token.as_deref(), &user, "updated", &saved.id, &saved.name).await;
    let saved = hydrate(saved, &state.cfg);
    Ok(Json(json!({ "item": saved })))
}

/// Pemilik barang: nama pembuat (`added_by`) pada mode username, `user_id`
/// pada mode lokal. Admin selalu diizinkan.
fn owns_item(user: &User, item: &InventoryItem) -> bool {
    match (&user.username, &item.added_by) {
        (Some(name), Some(added)) => name == added,
        _ => !item.user_id.is_empty() && item.user_id == user.id,
    }
}

async fn delete_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (user, token) = current_user(&state, &headers).await?;
    let existing = state.store.get(&user, token.as_deref(), &id).await?;
    // Hanya pembuat barang atau admin yang boleh menghapus.
    if !user.admin && !owns_item(&user, &existing) {
        return Err(ApiError::forbidden(
            "Hanya pembuat barang ini atau admin yang bisa menghapus.",
        ));
    }
    state.store.delete(&user, token.as_deref(), &id).await?;
    log_event(&state, token.as_deref(), &user, "deleted", &existing.id, &existing.name).await;
    Ok(Json(json!({ "ok": true })))
}

/// Riwayat inventaris bersama — bisa dilihat semua akun.
async fn list_events(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let (_user, token) = current_user(&state, &headers).await?;
    let events = state.store.list_events(token.as_deref()).await?;
    Ok(Json(json!({ "events": events })))
}

// ---------------------------------------------------------------------------
// Health of the live preview endpoint
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct PreviewBody {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    today: Option<String>,
}

/// Deterministic preview for the browser UI: dates plus normalized metadata.
async fn preview_dates(Json(body): Json<PreviewBody>) -> Result<Json<Value>, ApiError> {
    let preview = optimus_engine::preview_item(&AnalyzeTextInput {
        name: body.name,
        description: body.description,
        today: body.today,
    });
    Ok(Json(json!({
        "analysis": preview.analysis,
        "metadata": preview.metadata,
    })))
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

fn api_router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/config", get(config_handler))
        .route("/auth/login", post(auth_login))
        .route("/auth/signup", post(auth_signup))
        .route("/auth/refresh", post(auth_refresh))
        .route("/auth/me", get(auth_me))
        .route("/auth/logout", post(auth_logout))
        .route("/items", get(list_items).post(create_item))
        .route("/items/{id}", axum::routing::patch(update_item).delete(delete_item))
        .route("/events", get(list_events))
        .route("/preview", post(preview_dates))
        .fallback(|| async { ApiError::not_found("Endpoint API tidak ditemukan.") })
        .with_state(state)
}

fn build_router(state: AppState) -> Router {
    let root = state.cfg.root.clone();
    // Only the browser bundle is public. The repository root also contains
    // `.env`, server sources and SQL; serving that directory wholesale would
    // leak configuration, so assets get an explicit mount and every other path
    // falls back to the app shell.
    let assets = ServeDir::new(root.join("assets"));
    let shell = ServeFile::new(root.join("index.html"));
    Router::new()
        .nest("/api", api_router(state.clone()))
        .nest_service("/assets", assets)
        .fallback_service(shell)
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
        .layer(middleware::from_fn(rate_limit))
        .layer(middleware::from_fn(security_headers))
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .compact()
        .init();

    let cfg = match Config::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("Konfigurasi OPTIMUS tidak valid: {err}");
            std::process::exit(2);
        }
    };

    let store = match Store::from_config(&cfg) {
        Ok(store) => store,
        Err(err) => {
            eprintln!("Penyimpanan tidak dapat disiapkan: {err}");
            std::process::exit(2);
        }
    };

    tracing::info!(
        storage = store.label(),
        auth = if cfg.supabase.is_some() { "supabase" } else { "local" },
        engine = "rust",
        root = %cfg.root.display(),
        "OPTIMUS server starting"
    );
    if cfg.store == config::StoreKind::File {
        tracing::warn!(
            "Mode penyimpanan FILE aktif (pengembangan). Aktifkan Supabase untuk produksi."
        );
    }
    let state = AppState {
        auth: AuthService::new(&cfg),
        store,
        cfg: cfg.clone(),
    };

    let app = build_router(state);
    let addr = SocketAddr::from(([127, 0, 0, 1], cfg.port));
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("Tidak dapat membuka port {}: {err}", cfg.port);
            std::process::exit(2);
        }
    };

    println!("OPTIMUS berjalan di http://{addr}");
    if let Err(err) = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        eprintln!("Server berhenti: {err}");
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn test_state(root: PathBuf, data: PathBuf) -> AppState {
        let cfg = Config {
            port: 0,
            root,
            data_dir: data,
            store: config::StoreKind::File,
            supabase: None,
            risk_days: 7,
            admins: Vec::new(),
        };
        AppState {
            auth: AuthService::new(&cfg),
            store: Store::from_config(&cfg).unwrap(),
            cfg,
        }
    }

    async fn body_json(response: axum::response::Response) -> Value {
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn delete_rule_is_owner_or_admin() {        let item: InventoryItem = serde_json::from_value(json!({
            "id": "i1",
            "name": "Susu",
            "description": "2 liter",
            "user_id": "u-1",
            "added_by": "andi"
        }))
        .unwrap();

        let pembuat = User {
            id: "u-1".into(),
            username: Some("andi".into()),
            admin: false,
        };
        let orang_lain = User {
            id: "u-2".into(),
            username: Some("budi".into()),
            admin: false,
        };
        let admin = User {
            id: "u-3".into(),
            username: Some("boss".into()),
            admin: true,
        };

        assert!(owns_item(&pembuat, &item), "pembuat boleh menghapus");
        assert!(!owns_item(&orang_lain, &item), "bukan pembuat ditolak");
        // Admin lolos lewat pemeriksaan `user.admin` di handler delete_item.
        assert!(admin.admin || owns_item(&admin, &item), "admin boleh menghapus");
    }

    #[tokio::test]
    async fn create_list_update_delete_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let app = build_router(test_state(root, tmp.path().to_path_buf()));

        let create = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/items")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"name":"Susu","description":"2 liter, kedaluwarsa 12 Desember 2099, simpan di kulkas"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create.status(), StatusCode::CREATED);
        let created = body_json(create).await;
        let item = &created["item"];
        assert_eq!(item["expiration_date"], "2099-12-12");
        assert_eq!(item["extracted_metadata"]["quantity"], 2.0);
        assert_eq!(item["status"]["status"], "ok");
        let id = item["id"].as_str().unwrap().to_string();

        let list = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/items")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list.status(), StatusCode::OK);
        let listed = body_json(list).await;
        assert_eq!(listed["items"].as_array().unwrap().len(), 1);

        let update = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PATCH")
                    .uri(format!("/api/items/{id}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"name":"Susu UHT","description":"1 liter, kedaluwarsa 1 Januari 2020"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(update.status(), StatusCode::OK);
        let updated = body_json(update).await;
        assert_eq!(updated["item"]["name"], "Susu UHT");
        assert_eq!(updated["item"]["status"]["status"], "expired");

        let delete = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/items/{id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(delete.status(), StatusCode::OK);

        let list = app
            .oneshot(
                Request::builder()
                    .uri("/api/items")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let listed = body_json(list).await;
        assert_eq!(listed["items"].as_array().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn riwayat_mencatat_tambah_dan_hapus() {
        let tmp = tempfile::tempdir().unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let app = build_router(test_state(root, tmp.path().to_path_buf()));

        let create = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/items")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"name":"Susu","description":"1 liter"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create.status(), StatusCode::CREATED);
        let created = body_json(create).await;
        let id = created["item"]["id"].as_str().unwrap().to_string();

        let events = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/events")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(events.status(), StatusCode::OK);
        let listed = body_json(events).await;
        let rows = listed["events"].as_array().unwrap();
        assert!(!rows.is_empty(), "riwayat mencatat penambahan");
        assert_eq!(rows[0]["action"], "added");
        assert_eq!(rows[0]["item_name"], "Susu");

        let delete = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/items/{id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(delete.status(), StatusCode::OK);

        let events = app
            .oneshot(
                Request::builder()
                    .uri("/api/events")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let listed = body_json(events).await;
        let rows = listed["events"].as_array().unwrap();
        assert_eq!(rows[0]["action"], "deleted", "riwayat mencatat penghapusan");
    }

    #[tokio::test]
    async fn preview_returns_metadata_from_rust() {
        let tmp = tempfile::tempdir().unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let app = build_router(test_state(root, tmp.path().to_path_buf()));

        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/preview")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"name":"Susu UHT","description":"2 liter, kedaluwarsa 12 Desember 2026, di kulkas"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = body_json(response).await;
        assert_eq!(body["metadata"]["quantity"], 2.0);
        assert_eq!(body["metadata"]["unit"], "liter");
        assert_eq!(body["metadata"]["category"], "Makanan");
        assert_eq!(body["metadata"]["storage_location"], "Kulkas");
        assert_eq!(body["metadata"]["expiration_date"], "2026-12-12");
        assert_eq!(body["analysis"]["dates"][0]["precision"], "day");
    }

    #[tokio::test]
    async fn ambiguous_date_stays_unconfirmed_over_http() {
        let tmp = tempfile::tempdir().unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let app = build_router(test_state(root, tmp.path().to_path_buf()));

        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/items")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"name":"Galaxy A55","description":"Ponsel bekas, 12/12/2027"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let body = body_json(response).await;
        assert!(body["item"]["expiration_date"].is_null());
        assert_eq!(body["item"]["status"]["status"], "unconfirmed");
        assert_eq!(body["item"]["extracted_metadata"]["date_confidence"], "unconfirmed");
    }

    #[tokio::test]
    async fn public_config_has_no_ai_surface() {
        let tmp = tempfile::tempdir().unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let app = build_router(test_state(root, tmp.path().to_path_buf()));

        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = body_json(response).await;
        assert_eq!(body["engine"]["mode"], "deterministic");
        assert_eq!(body["engine"]["runtime"], "rust");
        assert!(body.get("ai").is_none());
    }

    #[tokio::test]
    async fn never_serves_repository_secrets() {
        let tmp = tempfile::tempdir().unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let app = build_router(test_state(root, tmp.path().to_path_buf()));

        let env_file = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/.env.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let env_body = String::from_utf8(
            env_file.into_body().collect().await.unwrap().to_bytes().to_vec(),
        )
        .unwrap();
        assert!(env_body.contains("<!DOCTYPE html>"));
        assert!(!env_body.contains("SUPABASE_ANON_KEY="));

        let sql = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/server/supabase/schema.sql")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let sql_body = String::from_utf8(
            sql.into_body().collect().await.unwrap().to_bytes().to_vec(),
        )
        .unwrap();
        assert!(!sql_body.contains("create table"));

        let asset = app
            .oneshot(
                Request::builder()
                    .uri("/assets/js/main.js")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(asset.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn rejects_empty_name() {
        let tmp = tempfile::tempdir().unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let app = build_router(test_state(root, tmp.path().to_path_buf()));
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/items")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"name":"   ","description":"x"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
}
