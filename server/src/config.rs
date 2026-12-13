use std::env;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct SupabaseConfig {
    pub url: String,
    pub anon_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StoreKind {
    File,
    Supabase,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub root: PathBuf,
    pub data_dir: PathBuf,
    pub store: StoreKind,
    pub supabase: Option<SupabaseConfig>,
    pub risk_days: u32,
    /// Nama pengguna admin, dari `OPTIMUS_ADMINS` (dipisah koma).
    pub admins: Vec<String>,
}

fn env_non_empty(key: &str) -> Option<String> {
    env::var(key).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        dotenvy::dotenv().ok();

        let supabase = match (env_non_empty("SUPABASE_URL"), env_non_empty("SUPABASE_ANON_KEY")) {
            (Some(url), Some(anon_key)) => Some(SupabaseConfig { url, anon_key }),
            (None, None) => None,
            _ => {
                return Err(
                    "SUPABASE_URL dan SUPABASE_ANON_KEY harus diisi bersama.".to_string(),
                )
            }
        };

        let requested_store = env_non_empty("OPTIMUS_STORE").unwrap_or_else(|| "auto".into());
        let store = match requested_store.as_str() {
            "supabase" => {
                if supabase.is_none() {
                    return Err("OPTIMUS_STORE=supabase tetapi kredensial Supabase belum lengkap.".into());
                }
                StoreKind::Supabase
            }
            "file" => StoreKind::File,
            _ => {
                if supabase.is_some() {
                    StoreKind::Supabase
                } else {
                    StoreKind::File
                }
            }
        };

        let root = env_non_empty("OPTIMUS_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".."));

        let data_dir = env_non_empty("OPTIMUS_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| root.join("data"));

        let port = env_non_empty("PORT")
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(8080);

        let risk_days = env_non_empty("OPTIMUS_RISK_DAYS")
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(7)
            .min(365);

        let admins = env_non_empty("OPTIMUS_ADMINS")
            .map(|value| {
                value
                    .split(',')
                    .map(|name| name.trim().to_string())
                    .filter(|name| !name.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        Ok(Config {
            port,
            root,
            data_dir,
            store,
            supabase,
            risk_days,
            admins,
        })
    }
}
