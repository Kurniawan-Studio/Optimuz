//! Small text utilities shared by the inventory extractor.
//!
//! The engine deliberately avoids a regex or NLP dependency: the same code must
//! compile to native Rust and to WebAssembly, stay deterministic across
//! platforms, and explain every decision. These helpers provide the primitives
//! — tokens, clauses, phrase matching and Indonesian number words — that the
//! domain modules build on.

/// One word-like token with byte offsets into the original text.
#[derive(Clone, Debug)]
pub struct Token<'a> {
    pub raw: &'a str,
    pub lower: String,
    pub start: usize,
    pub end: usize,
}

/// Splits text into alphanumeric tokens. Punctuation is not a token, but byte
/// offsets keep it available for clause boundaries and date scanning.
pub fn tokenize(text: &str) -> Vec<Token<'_>> {
    let mut tokens = Vec::new();
    let mut start: Option<usize> = None;
    for (index, ch) in text.char_indices() {
        if ch.is_alphanumeric() {
            if start.is_none() {
                start = Some(index);
            }
        } else if let Some(from) = start.take() {
            if let Some(raw) = text.get(from..index) {
                tokens.push(Token {
                    raw,
                    lower: raw.to_lowercase(),
                    start: from,
                    end: index,
                });
            }
        }
    }
    if let Some(from) = start {
        if let Some(raw) = text.get(from..) {
            tokens.push(Token {
                raw,
                lower: raw.to_lowercase(),
                start: from,
                end: text.len(),
            });
        }
    }
    tokens
}

fn left_boundary(text: &[u8], index: usize) -> bool {
    index == 0 || !text[index - 1].is_ascii_alphanumeric()
}

fn right_boundary(text: &[u8], index: usize) -> bool {
    index >= text.len() || !text[index].is_ascii_alphanumeric()
}

/// All start offsets of `phrase` in `haystack` where both ends fall on word
/// boundaries. `haystack` must already be lowercase.
pub fn phrase_positions(haystack: &str, phrase: &str) -> Vec<usize> {
    if phrase.is_empty() || haystack.len() < phrase.len() {
        return Vec::new();
    }
    let bytes = haystack.as_bytes();
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(relative) = haystack[from..].find(phrase) {
        let start = from + relative;
        let end = start + phrase.len();
        if left_boundary(bytes, start) && right_boundary(bytes, end) {
            found.push(start);
        }
        from = start + phrase.len().max(1);
        if from >= haystack.len() {
            break;
        }
    }
    found
}

/// True when the lowercase `haystack` contains `phrase` as a whole word or
/// phrase, not as a substring of another word.
pub fn contains_phrase(haystack: &str, phrase: &str) -> bool {
    !phrase_positions(haystack, phrase).is_empty()
}

/// True when any phrase matches.
pub fn contains_any(haystack: &str, phrases: &[&str]) -> bool {
    phrases.iter().any(|phrase| contains_phrase(haystack, phrase))
}

/// First matching phrase from the list.
pub fn first_phrase<'a>(haystack: &str, phrases: &[&'a str]) -> Option<&'a str> {
    phrases
        .iter()
        .copied()
        .find(|phrase| contains_phrase(haystack, phrase))
}

/// Clause around `[start, end)`. A clause ends at a comma, semicolon, newline
/// or a sentence-ending period followed by whitespace. Limiting context to one
/// clause stops a warranty note from relabelling an expiry date in another
/// clause.
pub fn clause_bounds(text: &str, start: usize, end: usize) -> (usize, usize) {
    let bytes = text.as_bytes();
    let mut left = 0;
    for index in (0..start.min(bytes.len())).rev() {
        let stop = match bytes[index] {
            b',' | b';' | b'\n' => true,
            b'.' => bytes.get(index + 1).is_none_or(|next| next.is_ascii_whitespace()),
            _ => false,
        };
        if stop {
            left = index + 1;
            break;
        }
    }
    let mut right = text.len();
    for index in end.min(bytes.len())..bytes.len() {
        let stop = match bytes[index] {
            b',' | b';' | b'\n' => true,
            b'.' => bytes.get(index + 1).is_none_or(|next| next.is_ascii_whitespace()),
            _ => false,
        };
        if stop {
            right = index;
            break;
        }
    }
    (left, right)
}

/// Character distance between two non-overlapping spans.
pub fn span_distance(a_start: usize, a_end: usize, b_start: usize, b_end: usize) -> usize {
    if a_end <= b_start {
        b_start - a_end
    } else if b_end <= a_start {
        a_start - b_end
    } else {
        0
    }
}

fn digit_value(token: &str) -> Option<f64> {
    let cleaned: String = token
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '.' || *c == ',')
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    // Indonesian uses `.` as a thousands separator and `,` as a decimal mark.
    // When both appear, remove dots and treat the comma as the decimal point.
    let normalized = if cleaned.contains(',') && cleaned.contains('.') {
        cleaned.replace('.', "").replace(',', ".")
    } else if cleaned.contains(',') {
        cleaned.replace(',', ".")
    } else if cleaned.matches('.').count() > 1 {
        cleaned.replace('.', "")
    } else if let Some((whole, fraction)) = cleaned.split_once('.') {
        // `10.000` is a thousand separator, `2.5` a decimal. A three-digit
        // fraction with a non-zero integer part is almost always the former.
        if fraction.len() == 3 && !whole.is_empty() && whole != "0" {
            format!("{whole}{fraction}")
        } else {
            cleaned
        }
    } else {
        cleaned
    };
    let value = normalized.parse::<f64>().ok()?;
    if value.is_finite() { Some(value) } else { None }
}

/// Parses a number from one token, including `2,5`, `2.5`, `10.000` and `1/2`.
pub fn parse_number(token: &str) -> Option<f64> {
    let trimmed = token.trim_matches(|c: char| !c.is_ascii_digit() && c != '.' && c != ',' && c != '/');
    if trimmed.is_empty() {
        return None;
    }
    if let Some((top, bottom)) = trimmed.split_once('/') {
        let top = digit_value(top)?;
        let bottom = digit_value(bottom)?;
        if bottom == 0.0 {
            return None;
        }
        return Some(top / bottom);
    }
    digit_value(trimmed)
}

fn unit_word(word: &str) -> Option<f64> {
    let value = match word {
        "nol" => 0.0,
        "satu" | "se" => 1.0,
        "dua" => 2.0,
        "tiga" => 3.0,
        "empat" => 4.0,
        "lima" => 5.0,
        "enam" => 6.0,
        "tujuh" => 7.0,
        "delapan" => 8.0,
        "sembilan" => 9.0,
        "sepuluh" => 10.0,
        "sebelas" => 11.0,
        "dua belas" | "duabelas" => 12.0,
        "seratus" => 100.0,
        "seribu" => 1000.0,
        _ => return None,
    };
    Some(value)
}

/// Parses Indonesian number words from one or two tokens: `dua`, `dua puluh`,
/// `lima belas`, `seratus`, and halves such as `setengah` or `satu setengah`.
/// Decimal word support is intentionally small; anything unclear returns
/// `None` instead of a guess.
pub fn parse_number_words(tokens: &[&str]) -> Option<f64> {
    let words: Vec<String> = tokens
        .iter()
        .map(|token| token.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase())
        .filter(|token| !token.is_empty())
        .collect();
    if words.is_empty() {
        return None;
    }

    // Fractions and mixed forms.
    if let Some(first) = words.first().map(String::as_str) {
        match first {
            "setengah" => return Some(0.5),
            "seperempat" => return Some(0.25),
            "tiga perempat" | "tigaperempat" => return Some(0.75),
            _ => {}
        }
    }
    if words.len() == 2 && words[1] == "setengah" {
        if let Some(value) = unit_word(&words[0]) {
            return Some(value + 0.5);
        }
    }
    if words.len() == 3 && words[1] == "setengah" {
        if let Some(value) = unit_word(&words[0]) {
            let _ = value;
        }
    }

    // Tens and teens.
    if words.len() == 2 {
        if words[1] == "puluh" {
            return unit_word(&words[0]).map(|value| value * 10.0);
        }
        if words[1] == "belas" {
            return unit_word(&words[0]).map(|value| value + 10.0);
        }
        if words[1] == "ratus" {
            return unit_word(&words[0]).map(|value| value * 100.0);
        }
    }
    if words.len() == 3 {
        if words[1] == "puluh" {
            let tens = unit_word(&words[0])? * 10.0;
            return unit_word(&words[2]).map(|ones| tens + ones);
        }
        if words[1] == "ratus" {
            let hundreds = unit_word(&words[0])? * 100.0;
            if words[2] == "puluh" {
                return Some(hundreds + 10.0);
            }
            return unit_word(&words[2]).map(|rest| hundreds + rest);
        }
    }

    if words.len() == 1 {
        return unit_word(&words[0]);
    }
    None
}

/// `true` when the word is a month name or common abbreviation.
pub fn month_number(word: &str) -> Option<i64> {
    let word = word
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase();
    let month = match word.as_str() {
        "januari" | "january" | "jan" | "ja" => 1,
        "februari" | "february" | "feb" | "pebruari" => 2,
        "maret" | "march" | "mar" => 3,
        "april" | "apr" | "apl" => 4,
        "mei" | "may" => 5,
        "juni" | "june" | "jun" => 6,
        "juli" | "july" | "jul" => 7,
        "agustus" | "august" | "agu" | "agt" | "aug" => 8,
        "september" | "sept" | "sep" => 9,
        "oktober" | "october" | "okt" | "oct" => 10,
        "november" | "nopember" | "nov" | "nop" => 11,
        "desember" | "december" | "des" | "dec" => 12,
        _ => return None,
    };
    Some(month)
}

/// Formats a number without trailing zeroes while keeping one decimal for
/// genuine halves. Used for metadata values such as `1,5`.
pub fn format_number(value: f64) -> String {
    if (value.fract()).abs() < 1e-9 {
        let integer = value as i64;
        let digits = integer.abs().to_string();
        let mut grouped = String::new();
        for (index, ch) in digits.chars().enumerate() {
            if index > 0 && (digits.len() - index) % 3 == 0 {
                grouped.push('.');
            }
            grouped.push(ch);
        }
        return if integer < 0 { format!("-{grouped}") } else { grouped };
    }
    let text = format!("{value:.2}");
    text.trim_end_matches('0')
        .trim_end_matches('.')
        .replace('.', ",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenizes_and_keeps_offsets() {
        let tokens = tokenize("Susu 2 liter, di kulkas.");
        assert_eq!(tokens.len(), 5);
        assert_eq!(tokens[0].lower, "susu");
        assert_eq!(tokens[1].lower, "2");
        assert_eq!(tokens[4].lower, "kulkas");
        assert_eq!(&"Susu 2 liter, di kulkas."[tokens[4].start..tokens[4].end], "kulkas");
    }

    #[test]
    fn phrase_matching_respects_word_boundaries() {
        assert!(contains_phrase("expires tomorrow", "expires"));
        assert!(!contains_phrase("expiration", "exp"));
        assert!(contains_phrase("best before 12/12", "best before"));
        assert!(!contains_phrase("unexpired", "expired"));
    }

    #[test]
    fn clause_stops_at_commas_and_sentences() {
        let text = "Dibeli 1 Maret 2025, garansi 1 Maret 2027. Simpan di kulkas";
        let at = text.find("garansi").unwrap();
        let (left, right) = clause_bounds(text, at, at + 7);
        assert_eq!(text[left..right].trim(), "garansi 1 Maret 2027");
    }

    #[test]
    fn parses_indonesian_numbers() {
        assert_eq!(parse_number("2"), Some(2.0));
        assert_eq!(parse_number("2,5"), Some(2.5));
        assert_eq!(parse_number("2.5"), Some(2.5));
        assert_eq!(parse_number("10.000"), Some(10_000.0));
        assert_eq!(parse_number("1/2"), Some(0.5));
        assert_eq!(parse_number_words(&["dua"]), Some(2.0));
        assert_eq!(parse_number_words(&["dua", "puluh"]), Some(20.0));
        assert_eq!(parse_number_words(&["lima", "belas"]), Some(15.0));
        assert_eq!(parse_number_words(&["seratus"]), Some(100.0));
        assert_eq!(parse_number_words(&["satu", "setengah"]), Some(1.5));
        assert_eq!(parse_number_words(&["setengah"]), Some(0.5));
        assert_eq!(parse_number_words(&["entah"]), None);
    }

    #[test]
    fn formats_numbers_for_indonesian() {
        assert_eq!(format_number(2.0), "2");
        assert_eq!(format_number(1.5), "1,5");
        assert_eq!(format_number(0.25), "0,25");
    }
}
