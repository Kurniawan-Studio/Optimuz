use crate::config::{Config, SupabaseConfig};
use crate::error::ApiError;
use chrono::{SecondsFormat, Utc};
use reqwest::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

/// Masa berlaku sesi login, sama dengan `SESSION_TTL_MS` di lib/api.js.
const SESSION_TTL_DAYS: i64 = 30;

#[derive(Clone, Debug)]
pub struct User {
    pub id: String,
    /// Nama pengguna pada mode username; `None` pada mode lokal.
    pub username: Option<String>,
    /// True bila nama pengguna terdaftar di `OPTIMUS_ADMINS` (mode lokal
    /// selalu admin karena hanya ada satu pengguna tetap).
    pub admin: bool,
}

#[derive(Clone)]
pub struct AuthService {
    http: Client,
    supabase: Option<SupabaseConfig>,
    admins: Vec<String>,
}

impl AuthService {
    pub fn new(cfg: &Config) -> Self {
        let http = Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| Client::new());
        AuthService {
            http,
            supabase: cfg.supabase.clone(),
            admins: cfg.admins.clone(),
        }
    }

    /// `username` bila Supabase terisi (login nama pengguna + 5 angka wajib),
    /// `local` bila tidak — sama dengan `publicConfig()` di lib/api.js.
    pub fn mode(&self) -> &'static str {
        if self.supabase.is_some() {
            "username"
        } else {
            "local"
        }
    }

    pub fn uses_supabase(&self) -> bool {
        self.supabase.is_some()
    }

    fn sb(&self) -> Result<&SupabaseConfig, ApiError> {
        self.supabase
            .as_ref()
            .ok_or_else(|| ApiError::unauthorized("Masuk belum tersedia."))
    }

    fn base(url: &str) -> String {
        url.trim_end_matches('/').to_string()
    }

    fn now_millis() -> String {
        Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
    }

    /// `salt:sha256(salt:password)` — identik dengan `hashPassword()` di lib/api.js.
    fn hash_password(password: &str, salt: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(format!("{salt}:{password}"));
        let digest = hasher.finalize();
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        format!("{salt}:{hex}")
    }

    fn verify_password(password: &str, stored: &str) -> bool {
        match stored.split_once(':') {
            Some((salt, _)) => Self::hash_password(password, salt) == stored,
            None => false,
        }
    }

    /// Padanan `TOKEN_RE` di `lib/api.js`: `[A-Za-z0-9_-]{32,128}`. Token yang
    /// formatnya aneh ditolak sebelum menyentuh jaringan.
    /// Peran admin dari `OPTIMUS_ADMINS` — tanpa kolom database.
    fn is_admin(&self, username: Option<&str>) -> bool {
        username
            .map(|name| self.admins.iter().any(|admin| admin == name))
            .unwrap_or(false)
    }

    fn valid_token(token: &str) -> bool {
        (32..=128).contains(&token.len())
            && token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    }

    async fn rest_get(
        &self,
        sb: &SupabaseConfig,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<Value, ApiError> {
        let mut url = reqwest::Url::parse(&format!("{}/rest/v1/{}", Self::base(&sb.url), path))
            .map_err(|e| ApiError::internal_logged("Konfigurasi data tidak valid.", e))?;
        {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
        }
        let response = self
            .http
            .get(url.as_str())
            .header("apikey", &sb.anon_key)
            .bearer_auth(&sb.anon_key)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| ApiError::upstream_logged("Data tidak dapat dihubungi. Coba lagi.", e))?;
        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Err(ApiError::unauthorized(
                "Sesi tidak berhak mengakses data ini.",
            ));
        }
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::upstream_logged(
                "Data tidak dapat diproses. Coba lagi.",
                format!("{status}: {}", body.chars().take(220).collect::<String>()),
            ));
        }
        response
            .json::<Value>()
            .await
            .map_err(|e| ApiError::upstream_logged("Respons data tidak valid.", e))
    }

    async fn rest_post(
        &self,
        sb: &SupabaseConfig,
        path: &str,
        body: Value,
        conflict: &'static str,
    ) -> Result<Value, ApiError> {
        let url = format!("{}/rest/v1/{}", Self::base(&sb.url), path);
        let response = self
            .http
            .post(url)
            .header("apikey", &sb.anon_key)
            .bearer_auth(&sb.anon_key)
            .header("Accept", "application/json")
            .header("Prefer", "return=representation")
            .json(&body)
            .send()
            .await
            .map_err(|e| ApiError::upstream_logged("Data tidak dapat dihubungi. Coba lagi.", e))?;
        let status = response.status();
        if status == reqwest::StatusCode::CONFLICT {
            return Err(ApiError::new(
                axum::http::StatusCode::CONFLICT,
                "conflict",
                conflict,
            ));
        }
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Err(ApiError::unauthorized(
                "Sesi tidak berhak mengakses data ini.",
            ));
        }
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::upstream_logged(
                "Data tidak dapat diproses. Coba lagi.",
                format!("{status}: {}", body.chars().take(220).collect::<String>()),
            ));
        }
        response
            .json::<Value>()
            .await
            .map_err(|e| ApiError::upstream_logged("Respons data tidak valid.", e))
    }

    /// Menghapus satu baris sesi (logout). Gagal dianggap tidak apa-apa:
    /// token tetap hidup sampai kedaluwarsa, tapi klien sudah membersihkannya.
    async fn rest_delete(
        &self,
        sb: &SupabaseConfig,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<(), ApiError> {
        let mut url = reqwest::Url::parse(&format!("{}/rest/v1/{}", Self::base(&sb.url), path))
            .map_err(|e| ApiError::internal_logged("Konfigurasi data tidak valid.", e))?;
        {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
        }
        let response = self
            .http
            .delete(url.as_str())
            .header("apikey", &sb.anon_key)
            .bearer_auth(&sb.anon_key)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| ApiError::upstream_logged("Data tidak dapat dihubungi. Coba lagi.", e))?;
        let status = response.status();
        if !status.is_success() && status != reqwest::StatusCode::NO_CONTENT {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::upstream_logged(
                "Data tidak dapat diproses. Coba lagi.",
                format!("{status}: {}", body.chars().take(220).collect::<String>()),
            ));
        }
        Ok(())
    }

    /// Token sesi → pengguna; `None` bila tidak dikenal atau kedaluwarsa.
    async fn session_user(&self, token: &str) -> Result<Option<User>, ApiError> {
        if !Self::valid_token(token) {
            return Ok(None);
        }
        let sb = self.sb()?;
        let rows = self
            .rest_get(
                sb,
                "app_sessions",
                &[
                    ("select", "expires_at,app_users(id,username)".to_string()),
                    ("token", format!("eq.{token}")),
                    ("expires_at", format!("gt.{}", Self::now_millis())),
                    ("limit", "1".to_string()),
                ],
            )
            .await?;
        let embed = rows
            .as_array()
            .and_then(|list| list.first())
            .and_then(|row| row.get("app_users"))
            .filter(|value| !value.is_null());
        Ok(embed.and_then(|value| {
            let id = value.get("id")?.as_str()?.to_string();
            let username = value.get("username")?.as_str().map(str::to_string);
            let admin = self.is_admin(username.as_deref());
            Some(User { id, username, admin })
        }))
    }

    /// Verifikasi token sesi. Mode lokal punya satu pengguna tetap dan
    /// peramban tidak perlu masuk.
    pub async fn verify(&self, token: Option<&str>) -> Result<User, ApiError> {
        if self.supabase.is_none() {
            return Ok(User {
                id: "local-user".into(),
                username: None,
                admin: true,
            });
        }
        let token = token
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .ok_or_else(|| ApiError::unauthorized("Sesi tidak ditemukan. Silakan masuk kembali."))?;
        self.session_user(token)
            .await?
            .ok_or_else(|| ApiError::unauthorized("Sesi kedaluwarsa. Silakan masuk kembali."))
    }

    async fn create_session(&self, sb: &SupabaseConfig, user_id: &str) -> Result<String, ApiError> {
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let expires_at = (Utc::now() + chrono::Duration::days(SESSION_TTL_DAYS))
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        self.rest_post(
            sb,
            "app_sessions",
            json!({
                "token": token,
                "user_id": user_id,
                "created_at": Self::now_millis(),
                "expires_at": expires_at,
            }),
            "Sesi gagal dibuat.",
        )
        .await?;
        Ok(token)
    }

    fn session_value(user: &User, token: &str) -> Value {
        json!({
            "access_token": token,
            "refresh_token": token,
            "user": { "id": user.id, "username": user.username, "admin": user.admin },
        })
    }

    pub async fn login(&self, username: &str, password: &str) -> Result<Value, ApiError> {
        let sb = self.sb()?;
        let rows = self
            .rest_get(
                sb,
                "app_users",
                &[
                    ("select", "id,username,password_hash".to_string()),
                    ("username", format!("eq.{username}")),
                    ("limit", "1".to_string()),
                ],
            )
            .await?;
        let row = match rows.as_array().and_then(|list| list.first()) {
            Some(row) => row,
            None => {
                // Waktu "pengguna tak ada" disamakan dengan "kata sandi salah"
                // agar daftar username tidak bisa ditebak lewat selisih waktu.
                let _ = Self::hash_password(
                    password,
                    "00000000000000000000000000000000",
                );
                return Err(ApiError::unauthorized(
                    "Nama pengguna atau kata sandi salah.",
                ));
            }
        };
        let stored = row
            .get("password_hash")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !Self::verify_password(password, stored) {
            return Err(ApiError::unauthorized(
                "Nama pengguna atau kata sandi salah.",
            ));
        }
        let username = row
            .get("username")
            .and_then(Value::as_str)
            .map(str::to_string);
        let user = User {
            id: row
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            admin: self.is_admin(username.as_deref()),
            username,
        };
        let token = self.create_session(sb, &user.id).await?;
        Ok(Self::session_value(&user, &token))
    }

    pub async fn signup(&self, username: &str, password: &str) -> Result<Value, ApiError> {
        let sb = self.sb()?;
        let id = Uuid::new_v4().to_string();
        let salt = Uuid::new_v4().simple().to_string();
        let rows = self
            .rest_post(
                sb,
                "app_users",
                json!({
                    "id": id,
                    "username": username,
                    "password_hash": Self::hash_password(password, &salt),
                    "created_at": Self::now_millis(),
                }),
                "Nama pengguna sudah dipakai.",
            )
            .await?;
        let user = User {
            id: rows
                .as_array()
                .and_then(|list| list.first())
                .and_then(|row| row.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or(id),
            username: Some(username.to_string()),
            admin: self.is_admin(Some(username)),
        };
        let token = self.create_session(sb, &user.id).await?;
        Ok(Self::session_value(&user, &token))
    }

    pub async fn refresh(&self, refresh_token: &str) -> Result<Value, ApiError> {
        let user = self
            .session_user(refresh_token)
            .await?
            .ok_or_else(|| ApiError::unauthorized("Sesi kedaluwarsa. Silakan masuk kembali."))?;
        Ok(Self::session_value(&user, refresh_token))
    }

    /// Mencabut satu sesi (logout). Token tidak valid atau mode lokal →
    /// diabaikan dengan aman, selalu `Ok`.
    pub async fn logout(&self, token: Option<&str>) -> Result<(), ApiError> {
        let token = token.unwrap_or_default().trim().to_string();
        if self.supabase.is_none() || !Self::valid_token(&token) {
            return Ok(());
        }
        let sb = self.sb()?;
        if let Err(error) = self
            .rest_delete(
                sb,
                "app_sessions",
                &[("token", format!("eq.{token}"))],
            )
            .await
        {
            tracing::warn!("logout: sesi tidak dapat dicabut ({error:?})");
        }
        Ok(())
    }
}
