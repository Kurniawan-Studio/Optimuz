use crate::config::{Config, SupabaseConfig};
use crate::error::ApiError;
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Clone, Debug)]
pub struct User {
    pub id: String,
    pub email: String,
}

#[derive(Clone)]
pub struct AuthService {
    http: Client,
    supabase: Option<SupabaseConfig>,
}

#[derive(Deserialize)]
struct SupabaseUser {
    id: String,
    #[serde(default)]
    email: String,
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
        }
    }

    pub fn mode(&self) -> &'static str {
        if self.supabase.is_some() {
            "supabase"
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
            .ok_or_else(|| ApiError::unauthorized("Autentikasi Supabase belum dikonfigurasi."))
    }

    fn base(url: &str) -> String {
        url.trim_end_matches('/').to_string()
    }

    /// Verifies a Supabase access token. In local mode there is one local user
    /// and the browser does not need to sign in.
    pub async fn verify(&self, token: Option<&str>) -> Result<User, ApiError> {
        let Some(sb) = self.supabase.as_ref() else {
            return Ok(User {
                id: "local-user".into(),
                email: "Mode lokal".into(),
            });
        };

        let token = token
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .ok_or_else(|| ApiError::unauthorized("Sesi tidak ditemukan. Silakan masuk kembali."))?;

        let response = self
            .http
            .get(format!("{}/auth/v1/user", Self::base(&sb.url)))
            .header("apikey", &sb.anon_key)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| ApiError::upstream(format!("Tidak dapat menghubungi Supabase: {e}")))?;

        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err(ApiError::unauthorized("Sesi kedaluwarsa. Silakan masuk kembali."));
        }
        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::upstream(format!(
                "Verifikasi sesi gagal ({status}): {}",
                body.chars().take(180).collect::<String>()
            )));
        }

        let user: SupabaseUser = response
            .json()
            .await
            .map_err(|e| ApiError::upstream(format!("Respons pengguna Supabase tidak valid: {e}")))?;
        Ok(User {
            id: user.id,
            email: user.email,
        })
    }

    async fn auth_post(&self, path: &str, body: Value) -> Result<Value, ApiError> {
        let sb = self.sb()?;
        let response = self
            .http
            .post(format!("{}{}", Self::base(&sb.url), path))
            .header("apikey", &sb.anon_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| ApiError::upstream(format!("Tidak dapat menghubungi Supabase: {e}")))?;

        let status = response.status();
        let value: Value = response.json().await.unwrap_or_else(|_| json!({}));
        if status.is_success() {
            return Ok(value);
        }

        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::BAD_REQUEST {
            return Err(ApiError::unauthorized(
                "Email atau kata sandi tidak cocok, atau email belum dikonfirmasi.",
            ));
        }
        let detail = value
            .get("msg")
            .or_else(|| value.get("error_description"))
            .or_else(|| value.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("Permintaan autentikasi ditolak.");
        Err(ApiError::upstream(format!("{detail} ({status})")))
    }

    pub async fn login(&self, email: &str, password: &str) -> Result<Value, ApiError> {
        self.auth_post(
            "/auth/v1/token?grant_type=password",
            json!({ "email": email, "password": password }),
        )
        .await
    }

    pub async fn signup(&self, email: &str, password: &str) -> Result<Value, ApiError> {
        self.auth_post(
            "/auth/v1/signup",
            json!({ "email": email, "password": password }),
        )
        .await
    }

    pub async fn refresh(&self, refresh_token: &str) -> Result<Value, ApiError> {
        self.auth_post(
            "/auth/v1/token?grant_type=refresh_token",
            json!({ "refresh_token": refresh_token }),
        )
        .await
    }
}
