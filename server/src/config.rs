use std::env;
use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AiProviderKind {
    OpenAi,
    Local,
}

impl AiProviderKind {
    pub fn label(&self) -> &'static str {
        match self {
            AiProviderKind::OpenAi => "openai",
            AiProviderKind::Local => "local",
        }
    }
}

#[derive(Clone, Debug)]
pub struct AiConfig {
    pub provider: AiProviderKind,
    pub api_key: Option<String>,
    pub base_url: String,
    pub model: String,
    pub timeout_secs: u64,
}

impl AiConfig {
    pub fn configured(&self) -> bool {
        match self.provider {
            AiProviderKind::OpenAi => self.api_key.as_ref().is_some_and(|k| !k.trim().is_empty()),
            AiProviderKind::Local => true,
        }
    }
}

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
    pub ai: AiConfig,
    pub supabase: Option<SupabaseConfig>,
    pub risk_days: u32,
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

        let provider_raw = env_non_empty("AI_PROVIDER").unwrap_or_else(|| "auto".into());
        let api_key = env_non_empty("AI_API_KEY");
        let provider = match provider_raw.as_str() {
            "local" | "rules" => AiProviderKind::Local,
            "openai" | "compatible" => AiProviderKind::OpenAi,
            "auto" => {
                if api_key.is_some() {
                    AiProviderKind::OpenAi
                } else {
                    AiProviderKind::Local
                }
            }
            other => return Err(format!("AI_PROVIDER tidak dikenal: {other}")),
        };

        if provider == AiProviderKind::OpenAi && api_key.is_none() {
            return Err("AI_PROVIDER=openai tetapi AI_API_KEY kosong.".into());
        }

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

        Ok(Config {
            port,
            root,
            data_dir,
            store,
            ai: AiConfig {
                provider,
                api_key,
                base_url: env_non_empty("AI_BASE_URL")
                    .unwrap_or_else(|| "https://api.openai.com/v1".into()),
                model: env_non_empty("AI_MODEL").unwrap_or_else(|| "gpt-4.1-mini".into()),
                timeout_secs: env_non_empty("AI_TIMEOUT_SECS")
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(30),
            },
            supabase,
            risk_days,
        })
    }
}
