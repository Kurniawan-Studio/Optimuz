use crate::auth::User;
use crate::config::{Config, StoreKind, SupabaseConfig};
use crate::error::ApiError;
use optimus_engine::inventory::types::{InventoryItem, ItemEvent};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

#[derive(Clone)]
pub struct FileStore {
    path: PathBuf,
    events_path: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl FileStore {
    pub fn new(data_dir: PathBuf) -> Self {
        FileStore {
            path: data_dir.join("inventory_items.json"),
            events_path: data_dir.join("inventory_events.json"),
            lock: Arc::new(Mutex::new(())),
        }
    }

    async fn read_all(&self) -> Result<Vec<InventoryItem>, ApiError> {
        match tokio::fs::read(&self.path).await {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| ApiError::internal_logged("Data tidak dapat dibaca.", e)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(ApiError::internal_logged("Data tidak dapat dibaca.", err)),
        }
    }

    async fn write_all(&self, rows: &[InventoryItem]) -> Result<(), ApiError> {
        if let Some(parent) = self.path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| ApiError::internal_logged("Data tidak dapat disiapkan.", e))?;
        }
        let bytes = serde_json::to_vec_pretty(rows)
            .map_err(|e| ApiError::internal_logged("Data tidak dapat disiapkan.", e))?;
        let tmp = self.path.with_extension("json.tmp");
        tokio::fs::write(&tmp, bytes)
            .await
            .map_err(|e| ApiError::internal_logged("Data tidak dapat disimpan.", e))?;
        tokio::fs::rename(&tmp, &self.path)
            .await
            .map_err(|e| ApiError::internal_logged("Data tidak dapat disimpan.", e))?;
        Ok(())
    }

    async fn list(&self, user: &User, query: Option<&str>) -> Result<Vec<InventoryItem>, ApiError> {
        let _guard = self.lock.lock().await;
        let mut rows = self.read_all().await?;
        rows.retain(|row| row.user_id == user.id);
        if let Some(q) = query.map(str::trim).filter(|q| !q.is_empty()) {
            let needle = q.to_lowercase();
            rows.retain(|row| {
                row.name.to_lowercase().contains(&needle)
                    || row.description.to_lowercase().contains(&needle)
            });
        }
        rows.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(rows)
    }

    async fn get(&self, user: &User, id: &str) -> Result<InventoryItem, ApiError> {
        let _guard = self.lock.lock().await;
        let rows = self.read_all().await?;
        rows.into_iter()
            .find(|row| row.id == id && row.user_id == user.id)
            .ok_or_else(|| ApiError::not_found("Barang tidak ditemukan."))
    }

    async fn create(&self, item: InventoryItem) -> Result<InventoryItem, ApiError> {
        let _guard = self.lock.lock().await;
        let mut rows = self.read_all().await?;
        rows.push(item.clone());
        self.write_all(&rows).await?;
        Ok(item)
    }

    async fn update(&self, item: InventoryItem) -> Result<InventoryItem, ApiError> {
        let _guard = self.lock.lock().await;
        let mut rows = self.read_all().await?;
        let Some(slot) = rows.iter_mut().find(|row| row.id == item.id && row.user_id == item.user_id) else {
            return Err(ApiError::not_found("Barang tidak ditemukan."));
        };
        *slot = item.clone();
        self.write_all(&rows).await?;
        Ok(item)
    }

    async fn delete(&self, user: &User, id: &str) -> Result<(), ApiError> {
        let _guard = self.lock.lock().await;
        let mut rows = self.read_all().await?;
        let before = rows.len();
        rows.retain(|row| !(row.id == id && row.user_id == user.id));
        if rows.len() == before {
            return Err(ApiError::not_found("Barang tidak ditemukan."));
        }
        self.write_all(&rows).await?;
        Ok(())
    }

    /// Riwayat kejadian: dibaca semua orang, ditulis siapa pun yang menambah.
    async fn push_event(&self, event: ItemEvent) -> Result<(), ApiError> {
        let _guard = self.lock.lock().await;
        let mut rows = self.read_events().await?;
        rows.push(event);
        if rows.len() > 500 {
            let drop = rows.len() - 500;
            rows.drain(0..drop);
        }
        self.write_events(&rows).await
    }

    async fn list_events(&self) -> Result<Vec<ItemEvent>, ApiError> {
        let _guard = self.lock.lock().await;
        let mut rows = self.read_events().await?;
        // ASC lalu dibalik: untuk waktu yang sama, kejadian terakhir lebih dulu.
        rows.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        rows.reverse();
        rows.truncate(100);
        Ok(rows)
    }

    async fn read_events(&self) -> Result<Vec<ItemEvent>, ApiError> {
        match tokio::fs::read(&self.events_path).await {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| ApiError::internal_logged("Riwayat tidak dapat dibaca.", e)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(ApiError::internal_logged("Riwayat tidak dapat dibaca.", err)),
        }
    }

    async fn write_events(&self, rows: &[ItemEvent]) -> Result<(), ApiError> {
        if let Some(parent) = self.events_path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| ApiError::internal_logged("Riwayat tidak dapat disiapkan.", e))?;
        }
        let bytes = serde_json::to_vec_pretty(rows)
            .map_err(|e| ApiError::internal_logged("Riwayat tidak dapat disiapkan.", e))?;
        let tmp = self.events_path.with_extension("json.tmp");
        tokio::fs::write(&tmp, bytes)
            .await
            .map_err(|e| ApiError::internal_logged("Riwayat tidak dapat disimpan.", e))?;
        tokio::fs::rename(&tmp, &self.events_path)
            .await
            .map_err(|e| ApiError::internal_logged("Riwayat tidak dapat disimpan.", e))?;
        Ok(())
    }
}

#[derive(Clone)]
pub struct SupabaseStore {
    http: Client,
    cfg: SupabaseConfig,
}

impl SupabaseStore {
    pub fn new(cfg: SupabaseConfig) -> Self {
        SupabaseStore {
            http: Client::builder()
                .timeout(std::time::Duration::from_secs(20))
                .build()
                .unwrap_or_else(|_| Client::new()),
            cfg,
        }
    }

    fn rest_url(&self, path: &str) -> String {
        format!("{}/rest/v1/{}", self.cfg.url.trim_end_matches('/'), path)
    }

    fn request(&self, method: reqwest::Method, url: &str, token: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, url)
            .header("apikey", &self.cfg.anon_key)
            .bearer_auth(token)
            .header("Accept", "application/json")
    }

    async fn decode_items(response: reqwest::Response) -> Result<Vec<InventoryItem>, ApiError> {
        let status = response.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(ApiError::unauthorized("Sesi tidak berhak mengakses inventaris ini."));
        }
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::upstream_logged(
                "Data tidak dapat diproses. Coba lagi.",
                format!("{status}: {}", body.chars().take(220).collect::<String>()),
            ));
        }
        response
            .json::<Vec<InventoryItem>>()
            .await
            .map_err(|e| ApiError::upstream_logged("Data tidak dapat dibaca. Coba lagi.", e))
    }

    async fn list(
        &self,
        _user: &User,
        token: &str,
        query: Option<&str>,
    ) -> Result<Vec<InventoryItem>, ApiError> {
        let mut url = reqwest::Url::parse(&self.rest_url("inventory_items"))
            .map_err(|e| ApiError::internal_logged("Konfigurasi data tidak valid.", e))?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("select", "*");
            pairs.append_pair("order", "created_at.desc");
            if let Some(q) = query.map(str::trim).filter(|q| !q.is_empty()) {
                let safe: String = q
                    .chars()
                    .filter(|c| !matches!(c, ',' | '(' | ')' | '*' | '"'))
                    .take(80)
                    .collect();
                if !safe.is_empty() {
                    pairs.append_pair(
                        "or",
                        &format!("(name.ilike.*{safe}*,description.ilike.*{safe}*)"),
                    );
                }
            }
        }
        let response = self
            .request(reqwest::Method::GET, url.as_str(), token)
            .send()
            .await
            .map_err(|e| ApiError::upstream_logged("Data tidak dapat dihubungi. Coba lagi.", e))?;
        Self::decode_items(response).await
    }

    async fn get(&self, _user: &User, token: &str, id: &str) -> Result<InventoryItem, ApiError> {
        let mut url = reqwest::Url::parse(&self.rest_url("inventory_items"))
            .map_err(|e| ApiError::internal_logged("Konfigurasi data tidak valid.", e))?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("select", "*");
            pairs.append_pair("id", &format!("eq.{id}"));
            pairs.append_pair("limit", "1");
        }
        let rows = Self::decode_items(
            self.request(reqwest::Method::GET, url.as_str(), token)
                .send()
                .await
                .map_err(|e| ApiError::upstream_logged("Data tidak dapat dihubungi. Coba lagi.", e))?,
        )
        .await?;
        rows.into_iter()
            .next()
            .ok_or_else(|| ApiError::not_found("Barang tidak ditemukan."))
    }

    async fn write(
        &self,
        method: reqwest::Method,
        token: &str,
        payload: Value,
        query: Option<&str>,
    ) -> Result<InventoryItem, ApiError> {
        let mut url = reqwest::Url::parse(&self.rest_url("inventory_items"))
            .map_err(|e| ApiError::internal_logged("Konfigurasi data tidak valid.", e))?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("select", "*");
            if let Some(q) = query {
                pairs.append_pair("id", q);
            }
        }
        let response = self
            .request(method, url.as_str(), token)
            .header("Prefer", "return=representation")
            .header("Content-Type", "application/json")
            .json(&payload)
            .send()
            .await
            .map_err(|e| ApiError::upstream_logged("Data tidak dapat dihubungi. Coba lagi.", e))?;

        let status = response.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(ApiError::unauthorized("Sesi tidak berhak mengubah inventaris ini."));
        }
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::upstream_logged(
                "Data tidak dapat diproses. Coba lagi.",
                format!("{status}: {}", body.chars().take(220).collect::<String>()),
            ));
        }
        let rows: Vec<InventoryItem> = response
            .json()
            .await
            .map_err(|e| ApiError::upstream_logged("Data tidak dapat dibaca. Coba lagi.", e))?;
        rows.into_iter()
            .next()
            .ok_or_else(|| ApiError::not_found("Barang tidak ditemukan."))
    }

    async fn create(&self, token: &str, item: &InventoryItem) -> Result<InventoryItem, ApiError> {
        self.write(
            reqwest::Method::POST,
            token,
            json!({
                "id": item.id,
                "name": item.name,
                "description": item.description,
                "added_by": item.added_by,
                "extracted_metadata": item.extracted_metadata,
                "expiration_date": item.expiration_date,
                "estimated_value": item.estimated_value,
                "created_at": item.created_at,
                "updated_at": item.updated_at,
            }),
            None,
        )
        .await
    }

    async fn update(
        &self,
        _user: &User,
        token: &str,
        item: &InventoryItem,
    ) -> Result<InventoryItem, ApiError> {
        let mut url = reqwest::Url::parse(&self.rest_url("inventory_items"))
            .map_err(|e| ApiError::internal_logged("Konfigurasi data tidak valid.", e))?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("select", "*");
            pairs.append_pair("id", &format!("eq.{}", item.id));
        }
        let payload = json!({
            "name": item.name,
            "description": item.description,
            "extracted_metadata": item.extracted_metadata,
            "expiration_date": item.expiration_date,
            "estimated_value": item.estimated_value,
            "updated_at": item.updated_at,
        });
        let response = self
            .request(reqwest::Method::PATCH, url.as_str(), token)
            .header("Prefer", "return=representation")
            .header("Content-Type", "application/json")
            .json(&payload)
            .send()
            .await
            .map_err(|e| ApiError::upstream_logged("Data tidak dapat dihubungi. Coba lagi.", e))?;
        let rows = Self::decode_items(response).await?;
        rows.into_iter()
            .next()
            .ok_or_else(|| ApiError::not_found("Barang tidak ditemukan."))
    }

    async fn delete(&self, _user: &User, token: &str, id: &str) -> Result<(), ApiError> {
        let mut url = reqwest::Url::parse(&self.rest_url("inventory_items"))
            .map_err(|e| ApiError::internal_logged("Konfigurasi data tidak valid.", e))?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("id", &format!("eq.{id}"));
        }
        let response = self
            .request(reqwest::Method::DELETE, url.as_str(), token)
            .header("Prefer", "return=representation")
            .send()
            .await
            .map_err(|e| ApiError::upstream_logged("Data tidak dapat dihubungi. Coba lagi.", e))?;
        let status = response.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(ApiError::unauthorized("Sesi tidak berhak menghapus inventaris ini."));
        }
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::upstream_logged(
                "Data tidak dapat diproses. Coba lagi.",
                format!("{status}: {}", body.chars().take(220).collect::<String>()),
            ));
        }
        Ok(())
    }

    /// Riwayat kejadian disimpan di tabel `inventory_events`.
    async fn push_event(&self, token: &str, event: &ItemEvent) -> Result<(), ApiError> {
        let url = self.rest_url("inventory_events");
        let response = self
            .request(reqwest::Method::POST, &url, token)
            .header("Content-Type", "application/json")
            .json(event)
            .send()
            .await
            .map_err(|e| ApiError::upstream_logged("Riwayat tidak dapat disimpan.", e))?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::upstream_logged(
                "Riwayat tidak dapat disimpan.",
                format!("{status}: {}", body.chars().take(220).collect::<String>()),
            ));
        }
        Ok(())
    }

    async fn list_events(&self, token: &str) -> Result<Vec<ItemEvent>, ApiError> {
        let mut url = reqwest::Url::parse(&self.rest_url("inventory_events"))
            .map_err(|e| ApiError::internal_logged("Konfigurasi data tidak valid.", e))?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("select", "*");
            pairs.append_pair("order", "created_at.desc");
            pairs.append_pair("limit", "100");
        }
        let response = self
            .request(reqwest::Method::GET, url.as_str(), token)
            .send()
            .await
            .map_err(|e| ApiError::upstream_logged("Riwayat tidak dapat dihubungi.", e))?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::upstream_logged(
                "Riwayat tidak dapat dibaca. Coba lagi.",
                format!("{status}: {}", body.chars().take(220).collect::<String>()),
            ));
        }
        response
            .json::<Vec<ItemEvent>>()
            .await
            .map_err(|e| ApiError::upstream_logged("Riwayat tidak dapat dibaca. Coba lagi.", e))
    }
}

#[derive(Clone)]
pub enum Store {
    File(FileStore),
    Supabase(SupabaseStore),
}

impl Store {
    pub fn from_config(cfg: &Config) -> Result<Self, String> {
        match cfg.store {
            StoreKind::File => Ok(Store::File(FileStore::new(cfg.data_dir.clone()))),
            StoreKind::Supabase => cfg
                .supabase
                .clone()
                .map(SupabaseStore::new)
                .map(Store::Supabase)
                .ok_or_else(|| "Konfigurasi Supabase tidak lengkap.".to_string()),
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Store::File(_) => "file",
            Store::Supabase(_) => "supabase",
        }
    }

    pub async fn list(
        &self,
        user: &User,
        token: Option<&str>,
        query: Option<&str>,
    ) -> Result<Vec<InventoryItem>, ApiError> {
        match self {
            Store::File(store) => store.list(user, query).await,
            Store::Supabase(store) => {
                let token = token.ok_or_else(|| ApiError::unauthorized("Sesi tidak ditemukan."))?;
                store.list(user, token, query).await
            }
        }
    }

    pub async fn get(
        &self,
        user: &User,
        token: Option<&str>,
        id: &str,
    ) -> Result<InventoryItem, ApiError> {
        match self {
            Store::File(store) => store.get(user, id).await,
            Store::Supabase(store) => {
                let token = token.ok_or_else(|| ApiError::unauthorized("Sesi tidak ditemukan."))?;
                store.get(user, token, id).await
            }
        }
    }

    pub async fn create(
        &self,
        token: Option<&str>,
        item: InventoryItem,
    ) -> Result<InventoryItem, ApiError> {
        match self {
            Store::File(store) => store.create(item).await,
            Store::Supabase(store) => {
                let token = token.ok_or_else(|| ApiError::unauthorized("Sesi tidak ditemukan."))?;
                store.create(token, &item).await
            }
        }
    }

    pub async fn update(
        &self,
        user: &User,
        token: Option<&str>,
        item: InventoryItem,
    ) -> Result<InventoryItem, ApiError> {
        match self {
            Store::File(store) => store.update(item).await,
            Store::Supabase(store) => {
                let token = token.ok_or_else(|| ApiError::unauthorized("Sesi tidak ditemukan."))?;
                store.update(user, token, &item).await
            }
        }
    }

    pub async fn delete(
        &self,
        user: &User,
        token: Option<&str>,
        id: &str,
    ) -> Result<(), ApiError> {
        match self {
            Store::File(store) => store.delete(user, id).await,
            Store::Supabase(store) => {
                let token = token.ok_or_else(|| ApiError::unauthorized("Sesi tidak ditemukan."))?;
                store.delete(user, token, id).await
            }
        }
    }

    /// Mencatat kejadian inventaris — terlihat oleh semua akun.
    pub async fn push_event(&self, token: Option<&str>, event: ItemEvent) -> Result<(), ApiError> {
        match self {
            Store::File(store) => store.push_event(event).await,
            Store::Supabase(store) => {
                let token = token.ok_or_else(|| ApiError::unauthorized("Sesi tidak ditemukan."))?;
                store.push_event(token, &event).await
            }
        }
    }

    pub async fn list_events(&self, token: Option<&str>) -> Result<Vec<ItemEvent>, ApiError> {
        match self {
            Store::File(store) => store.list_events().await,
            Store::Supabase(store) => {
                let token = token.ok_or_else(|| ApiError::unauthorized("Sesi tidak ditemukan."))?;
                store.list_events(token).await
            }
        }
    }
}
