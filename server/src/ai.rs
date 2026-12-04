use crate::config::{AiConfig, AiProviderKind};
use crate::error::ApiError;
use optimus_engine::inventory::extract::{analyze_text, has_relative_signal};
use optimus_engine::inventory::types::{
    AnalyzeTextInput, DateConfidence, DateKind, ExtractedMetadata,
};
use optimus_engine::inventory::{local_metadata, normalize_metadata};
use reqwest::Client;
use serde_json::{json, Value};

#[derive(Clone, Debug)]
pub struct AiOutcome {
    pub metadata: ExtractedMetadata,
    pub provider: String,
    pub model: Option<String>,
}

#[derive(Clone)]
pub struct AiService {
    cfg: AiConfig,
    http: Client,
}

impl AiService {
    pub fn new(cfg: &AiConfig) -> Self {
        let http = Client::builder()
            .timeout(std::time::Duration::from_secs(cfg.timeout_secs))
            .build()
            .unwrap_or_else(|_| Client::new());
        AiService {
            cfg: cfg.clone(),
            http,
        }
    }

    pub fn provider_label(&self) -> &'static str {
        self.cfg.provider.label()
    }

    pub fn configured(&self) -> bool {
        self.cfg.configured()
    }

    pub fn model_label(&self) -> Option<String> {
        match self.cfg.provider {
            AiProviderKind::OpenAi => Some(self.cfg.model.clone()),
            AiProviderKind::Local => None,
        }
    }

    pub async fn analyze(
        &self,
        name: &str,
        description: &str,
        today: &str,
    ) -> Result<AiOutcome, ApiError> {
        match self.cfg.provider {
            AiProviderKind::Local => Ok(self.local(name, description, today)),
            AiProviderKind::OpenAi => self.openai(name, description, today).await,
        }
    }

    fn local(&self, name: &str, description: &str, today: &str) -> AiOutcome {
        let input = AnalyzeTextInput {
            name: name.to_string(),
            description: description.to_string(),
            today: Some(today.to_string()),
        };
        let analysis = analyze_text(&input);
        let metadata = normalize_metadata(local_metadata(&input, &analysis), Some(today));
        AiOutcome {
            metadata,
            provider: "local".into(),
            model: None,
        }
    }

    async fn openai(
        &self,
        name: &str,
        description: &str,
        today: &str,
    ) -> Result<AiOutcome, ApiError> {
        let key = self
            .cfg
            .api_key
            .as_ref()
            .filter(|k| !k.trim().is_empty())
            .ok_or_else(|| ApiError::ai("Kunci AI belum dikonfigurasi di server."))?;

        let system = r#"You extract structured metadata for a universal inventory app.
Return ONE JSON object only (no markdown) with exactly these keys:
summary (string), quantity (number|null), unit (string|null), category (string|null),
storage_location (string|null), purchase_date (YYYY-MM-DD|null),
expiration_date (YYYY-MM-DD|null), warranty_until (YYYY-MM-DD|null),
condition (string|null), attributes (object of string->string),
date_confidence ("confirmed"|"unconfirmed"|"none"),
ambiguous_dates (array of YYYY-MM-DD), warnings (array of strings).

Rules:
- Never invent a date, quantity, location or attribute that is not supported by the text.
- Distinguish expiry dates from purchase dates and warranty dates.
- If a date is vague or its meaning is unclear, set the relevant known field to null,
  put it in ambiguous_dates, set date_confidence to "unconfirmed", and explain in warnings.
- Use ISO 8601 dates. Today is provided for resolving relative expressions.
- Keep attributes flexible and general; do not assume the item is food.
- Write warnings in Indonesian. Summary may be in Indonesian.
- Output JSON only."#;

        let user = format!(
            "Today: {today}\nItem name: {name}\nDescription:\n{description}\n\nExtract the inventory metadata as instructed."
        );

        let base = self.cfg.base_url.trim_end_matches('/');
        let url = format!("{base}/chat/completions");

        let mut body = json!({
            "model": self.cfg.model,
            "temperature": 0.1,
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": user }
            ],
            "response_format": { "type": "json_object" }
        });

        let mut response = self
            .http
            .post(&url)
            .bearer_auth(key)
            .json(&body)
            .send()
            .await
            .map_err(|e| ApiError::ai(format!("Layanan AI tidak dapat dihubungi: {e}")))?;

        // Some OpenAI-compatible providers reject `response_format`; retry once
        // without it rather than failing a valid analysis.
        if response.status() == reqwest::StatusCode::BAD_REQUEST {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            if text.to_lowercase().contains("response_format") {
                body.as_object_mut()
                    .map(|obj| obj.remove("response_format"));
                response = self
                    .http
                    .post(&url)
                    .bearer_auth(key)
                    .json(&body)
                    .send()
                    .await
                    .map_err(|e| ApiError::ai(format!("Layanan AI tidak dapat dihubungi: {e}")))?;
            } else {
                return Err(ApiError::ai(format!(
                    "AI menolak permintaan ({status}): {}",
                    text.chars().take(200).collect::<String>()
                )));
            }
        }

        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Err(ApiError::ai("Kunci AI ditolak oleh penyedia layanan."));
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(ApiError::ai(
                "Batas permintaan AI tercapai. Tunggu sebentar lalu coba lagi.",
            ));
        }
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            return Err(ApiError::ai(format!(
                "Layanan AI gagal ({status}): {}",
                text.chars().take(200).collect::<String>()
            )));
        }

        let payload: Value = response
            .json()
            .await
            .map_err(|e| ApiError::ai(format!("Respons AI bukan JSON yang valid: {e}")))?;

        let content = payload
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
            .and_then(|choice| choice.get("message"))
            .and_then(|message| message.get("content"))
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::ai("Respons AI tidak memuat konten analisis."))?;

        let metadata = parse_ai_content(content)?;
        let metadata = guard_ai_dates(metadata, name, description, today);

        let mut metadata = metadata;
        if metadata.summary.trim().is_empty() {
            metadata.summary = description.trim().chars().take(280).collect();
        }

        let metadata = normalize_metadata(metadata, Some(today));
        Ok(AiOutcome {
            metadata,
            provider: "openai".into(),
            model: Some(self.cfg.model.clone()),
        })
    }
}

/// Parses the model's content into metadata. Kept separate from the HTTP call
/// so malformed responses and fenced JSON can be tested without a network.
fn parse_ai_content(content: &str) -> Result<ExtractedMetadata, ApiError> {
    let cleaned = strip_fence(content);
    let value: Value = serde_json::from_str(cleaned)
        .map_err(|e| ApiError::ai(format!("AI mengembalikan JSON yang tidak valid: {e}")))?;
    let raw_value = value.get("metadata").cloned().unwrap_or(value);
    serde_json::from_value(raw_value)
        .map_err(|e| ApiError::ai(format!("Struktur metadata AI tidak sesuai: {e}")))
}

fn date_supported(date: &str, analysis: &optimus_engine::inventory::types::TextAnalysis, relative: bool) -> bool {
    relative || analysis.dates.iter().any(|found| found.date == date)
}

/// Cross-checks model output against the deterministic extractor. The AI may
/// understand language, but it does not get to invent a date or relabel a
/// warranty date as an expiry date.
fn guard_ai_dates(
    mut metadata: ExtractedMetadata,
    name: &str,
    description: &str,
    today: &str,
) -> ExtractedMetadata {
    let analysis = analyze_text(&AnalyzeTextInput {
        name: name.to_string(),
        description: description.to_string(),
        today: Some(today.to_string()),
    });
    let combined = format!("{name} {description}");
    let relative = has_relative_signal(&combined);

    // The description has no recognisable date and no relative expression. Any
    // date the model produced is unsupported and must be discarded.
    if analysis.dates.is_empty() && !relative && metadata_has_dates(&metadata) {
        metadata.expiration_date = None;
        metadata.purchase_date = None;
        metadata.warranty_until = None;
        metadata.ambiguous_dates.clear();
        metadata.date_confidence = DateConfidence::None;
        metadata.warnings.push(
            "AI mengembalikan tanggal padahal deskripsi tidak memuat tanggal; tanggal diabaikan."
                .into(),
        );
        return metadata;
    }

    // Purchase and warranty dates must exist in the user's text too.
    for (label, field) in [
        ("pembelian", &mut metadata.purchase_date),
        ("garansi", &mut metadata.warranty_until),
    ] {
        if let Some(date) = field.clone() {
            if !date_supported(&date, &analysis, relative) {
                *field = None;
                metadata.warnings.push(format!(
                    "Tanggal {label} dari AI tidak ditemukan pada deskripsi; diabaikan."
                ));
            }
        }
    }

    if let Some(expiration) = metadata.expiration_date.clone() {
        let kinds: Vec<DateKind> = analysis
            .dates
            .iter()
            .filter(|found| found.date == expiration)
            .map(|found| found.kind)
            .collect();

        if kinds.contains(&DateKind::Expiration) {
            // The text explicitly calls this an expiry date.
        } else if kinds.contains(&DateKind::Unknown) {
            // The date is mentioned but its meaning is unclear. Keep the value
            // for the user to confirm, but never present it as certain.
            metadata.date_confidence = DateConfidence::Unconfirmed;
            if !metadata.ambiguous_dates.contains(&expiration) {
                metadata.ambiguous_dates.push(expiration);
            }
            metadata.warnings.push(
                "AI menandai tanggal sebagai kedaluwarsa, tetapi teks tidak menjelaskan artinya; konfirmasi diperlukan."
                    .into(),
            );
        } else if !kinds.is_empty() || !relative {
            // Either the text labels it as a warranty/purchase date, or the
            // model invented a date that does not appear in the description.
            metadata.expiration_date = None;
            metadata.date_confidence = DateConfidence::None;
            metadata.warnings.push(
                "Tanggal kedaluwarsa dari AI tidak cocok dengan deskripsi; tanggal diabaikan."
                    .into(),
            );
        }
        // `relative == true && kinds.is_empty()`: a relative expression such as
        // "besok" that the deterministic extractor intentionally leaves to AI.
    }

    metadata
}

fn strip_fence(content: &str) -> &str {
    let trimmed = content.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let rest = rest.strip_prefix("json").unwrap_or(rest);
        return rest.trim().trim_end_matches("```").trim();
    }
    trimmed
}

fn metadata_has_dates(metadata: &ExtractedMetadata) -> bool {
    metadata.expiration_date.is_some()
        || metadata.purchase_date.is_some()
        || metadata.warranty_until.is_some()
        || !metadata.ambiguous_dates.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(value: Value) -> ExtractedMetadata {
        serde_json::from_value(value).expect("metadata uji")
    }

    #[test]
    fn accepts_fenced_json() {
        let parsed = parse_ai_content(
            "```json\n{\"summary\":\"Susu\",\"quantity\":2,\"date_confidence\":\"none\"}\n```",
        )
        .expect("JSON berpagar harus diterima");
        assert_eq!(parsed.quantity, Some(2.0));
        assert_eq!(parsed.summary, "Susu");
    }

    #[test]
    fn rejects_malformed_json() {
        let err = parse_ai_content("ini bukan json").unwrap_err();
        assert_eq!(err.code, "ai_unavailable");
        assert!(err.message.contains("JSON"));
    }

    #[test]
    fn discards_dates_when_text_never_mentions_one() {
        let raw = meta(serde_json::json!({
            "expiration_date": "2026-12-12",
            "date_confidence": "confirmed"
        }));
        let out = guard_ai_dates(raw, "Susu", "Susu di kulkas", "2026-12-04");
        assert_eq!(out.expiration_date, None);
        assert_eq!(out.date_confidence, DateConfidence::None);
        assert!(out.warnings.iter().any(|w| w.contains("tidak memuat tanggal")));
    }

    #[test]
    fn marks_unlabelled_date_as_unconfirmed() {
        let raw = meta(serde_json::json!({
            "expiration_date": "2027-12-12",
            "date_confidence": "confirmed"
        }));
        let out = guard_ai_dates(raw, "Ponsel", "Ponsel bekas, 12/12/2027", "2026-12-04");
        assert_eq!(out.expiration_date.as_deref(), Some("2027-12-12"));
        assert_eq!(out.date_confidence, DateConfidence::Unconfirmed);
        assert!(out.ambiguous_dates.contains(&"2027-12-12".to_string()));
    }

    #[test]
    fn does_not_turn_warranty_into_expiry() {
        let raw = meta(serde_json::json!({
            "expiration_date": "2028-12-12",
            "date_confidence": "confirmed"
        }));
        let out = guard_ai_dates(
            raw,
            "Kabel",
            "Garansi sampai 12 Desember 2028",
            "2026-12-04",
        );
        assert_eq!(out.expiration_date, None);
    }

    #[test]
    fn drops_unsupported_purchase_date() {
        let raw = meta(serde_json::json!({
            "expiration_date": "2026-12-12",
            "purchase_date": "2020-01-01",
            "date_confidence": "confirmed"
        }));
        let out = guard_ai_dates(
            raw,
            "Susu",
            "Kedaluwarsa 12 Desember 2026",
            "2026-12-04",
        );
        assert_eq!(out.purchase_date, None);
        assert_eq!(out.expiration_date.as_deref(), Some("2026-12-12"));
    }

    #[test]
    fn allows_relative_expression_resolved_by_ai() {
        let raw = meta(serde_json::json!({
            "expiration_date": "2026-12-05",
            "date_confidence": "confirmed"
        }));
        let out = guard_ai_dates(raw, "Susu", "Habis besok", "2026-12-04");
        assert_eq!(out.expiration_date.as_deref(), Some("2026-12-05"));
    }
}
