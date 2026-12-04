//! Text primitives shared by the inventory engine.
//!
//! The engine deliberately avoids a regex or NLP dependency: the same code must
//! compile to native Rust and to WebAssembly, stay deterministic across
//! platforms, and explain every decision. These helpers provide tokens with
//! byte offsets, clause boundaries, phrase matching, Indonesian number words
//! and number/unit splitting.

/// One word-like token with byte offsets into the original text.
#[derive(Clone, Debug)]
pub struct Token<'a> {
    pub raw: &'a str,
    pub lower: String,
    pub start: usize,
    pub end: usize,
}

/// Splits text into alphanumeric tokens while keeping decimal and thousands
/// separators inside numbers (`2,5`, `10.000`, `1.234,56`). Punctuation is not
/// a token, but byte offsets keep it available for clause boundaries.
pub fn tokenize(text: &str) -> Vec<Token<'_>> {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut tokens = Vec::new();
    let mut start: Option<usize> = None;

    for (index, &(byte, ch)) in chars.iter().enumerate() {
        let numeric_separator = matches!(ch, '.' | ',' | '/')
            && start.is_some()
            && index > 0
            && chars[index - 1].1.is_ascii_digit()
            && chars
                .get(index + 1)
                .is_some_and(|(_, next)| next.is_ascii_digit());

        if ch.is_alphanumeric() || numeric_separator {
            if start.is_none() {
                start = Some(byte);
            }
        } else if let Some(from) = start.take() {
            if let Some(raw) = text.get(from..byte) {
                tokens.push(Token {
                    raw,
                    lower: raw.to_lowercase(),
                    start: from,
                    end: byte,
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

fn boundary_before(text: &str, index: usize) -> bool {
    index == 0
        || !text
            .get(..index)
            .and_then(|prefix| prefix.chars().next_back())
            .is_some_and(char::is_alphanumeric)
}

fn boundary_after(text: &str, index: usize) -> bool {
    index >= text.len()
        || !text
            .get(index..)
            .and_then(|suffix| suffix.chars().next())
            .is_some_and(char::is_alphanumeric)
}

/// All start offsets of `phrase` in `haystack` where both ends fall on word
/// boundaries. `haystack` must already be lowercase.
pub fn phrase_positions(haystack: &str, phrase: &str) -> Vec<usize> {
    if phrase.is_empty() || haystack.len() < phrase.len() {
        return Vec::new();
    }
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(relative) = haystack[from..].find(phrase) {
        let start = from + relative;
        let end = start + phrase.len();
        if boundary_before(haystack, start) && boundary_after(haystack, end) {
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

/// Most specific matching phrase: the longest one wins, so `merah muda` is
/// not swallowed by `merah`. Ties keep the earliest occurrence.
pub fn best_phrase<'a>(haystack: &str, phrases: &[&'a str]) -> Option<&'a str> {
    let mut best: Option<(&'a str, usize)> = None;
    for phrase in phrases {
        let Some(position) = phrase_positions(haystack, phrase).first().copied() else {
            continue;
        };
        let better = match best {
            None => true,
            Some((best_phrase, best_position)) => {
                phrase.len() > best_phrase.len()
                    || (phrase.len() == best_phrase.len() && position < best_position)
            }
        };
        if better {
            best = Some((phrase, position));
        }
    }
    best.map(|(phrase, _)| phrase)
}

/// Common abbreviations whose trailing period does not end a sentence.
/// Without this, `exp. 12/12/2026` would detach its cue from the date.
fn is_abbreviation(text: &str, dot: usize) -> bool {
    let before = text.get(..dot).unwrap_or("").to_lowercase();
    let trimmed = before.trim_end();
    [
        "exp", "tgl", "no", "dll", "dsb", "etc", "s.d", "s/d", "jl", "dr", "pt", "cv",
        "rmh", "lt", "hal", "hlm", "tel", "telp", "faq", "ybs", "yth",
    ]
    .iter()
    .any(|abbreviation| {
        trimmed.ends_with(abbreviation)
            && boundary_before_abbreviation(trimmed, abbreviation.len())
    })
}

fn boundary_before_abbreviation(text: &str, suffix_len: usize) -> bool {
    let end = text.len().saturating_sub(suffix_len);
    end == 0
        || !text
            .get(..end)
            .and_then(|prefix| prefix.chars().next_back())
            .is_some_and(char::is_alphanumeric)
}

fn is_clause_stop(text: &str, index: usize, ch: u8) -> bool {
    match ch {
        b',' | b';' | b'\n' => true,
        b'.' => {
            let followed_by_space = text
                .as_bytes()
                .get(index + 1)
                .is_none_or(|next| next.is_ascii_whitespace());
            followed_by_space && !is_abbreviation(text, index)
        }
        _ => false,
    }
}

/// Clause around `[start, end)`. A clause ends at a comma, semicolon, newline
/// or a sentence-ending period followed by whitespace. Abbreviations such as
/// `exp.` or `tgl.` stay inside their clause.
pub fn clause_bounds(text: &str, start: usize, end: usize) -> (usize, usize) {
    let bytes = text.as_bytes();
    let mut left = 0;
    for index in (0..start.min(bytes.len())).rev() {
        if is_clause_stop(text, index, bytes[index]) {
            left = index + 1;
            break;
        }
    }
    let mut right = text.len();
    for index in end.min(bytes.len())..bytes.len() {
        if is_clause_stop(text, index, bytes[index]) {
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
    if cleaned.is_empty() || !cleaned.chars().any(|c| c.is_ascii_digit()) {
        return None;
    }

    let dots = cleaned.matches('.').count();
    let commas = cleaned.matches(',').count();
    let normalized = if dots > 0 && commas > 0 {
        let last_dot = cleaned.rfind('.').unwrap_or(0);
        let last_comma = cleaned.rfind(',').unwrap_or(0);
        if last_comma > last_dot {
            // Indonesian: dots group thousands, comma is the decimal mark.
            cleaned.replace('.', "").replace(',', ".")
        } else {
            // English: commas group thousands, dot is the decimal mark.
            cleaned.replace(',', "")
        }
    } else if commas > 0 {
        if commas > 1 {
            cleaned.replace(',', "")
        } else if let Some((whole, fraction)) = cleaned.split_once(',') {
            if fraction.len() == 3 && !whole.is_empty() && whole != "0" {
                format!("{whole}{fraction}")
            } else {
                cleaned.replace(',', ".")
            }
        } else {
            cleaned
        }
    } else if dots > 1 {
        cleaned.replace('.', "")
    } else if let Some((whole, fraction)) = cleaned.split_once('.') {
        if fraction.len() == 3 && !whole.is_empty() && whole != "0" {
            format!("{whole}{fraction}")
        } else {
            cleaned
        }
    } else {
        cleaned
    };

    normalized.parse::<f64>().ok().filter(|value| value.is_finite())
}

/// Parses a number from one token, including `2,5`, `2.5`, `10.000`,
/// `10,000` and `1/2`.
pub fn parse_number(token: &str) -> Option<f64> {
    let trimmed = token.trim_matches(|c: char| {
        !c.is_ascii_digit() && c != '.' && c != ',' && c != '/'
    });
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

fn digit_word(word: &str) -> Option<f64> {
    let value = match word {
        "nol" => 0.0,
        "satu" => 1.0,
        "dua" => 2.0,
        "tiga" => 3.0,
        "empat" => 4.0,
        "lima" => 5.0,
        "enam" => 6.0,
        "tujuh" => 7.0,
        "delapan" => 8.0,
        "sembilan" => 9.0,
        _ => return None,
    };
    Some(value)
}

fn parse_integer_words(words: &[&str]) -> Option<f64> {
    let mut total = 0.0;
    let mut current = 0.0;
    let mut index = 0;
    let mut saw = false;
    let mut last_was_bare_digit = false;

    while index < words.len() {
        let word = words[index];
        if let Some(digit) = digit_word(word) {
            // `satu dua` is not an Indonesian number; only a multiplier or a
            // place word may separate two bare digit words.
            if last_was_bare_digit {
                return None;
            }
            saw = true;
            match words.get(index + 1).copied() {
                Some("puluh") => {
                    current += digit * 10.0;
                    index += 2;
                    last_was_bare_digit = false;
                    if let Some(ones) = words.get(index).and_then(|word| digit_word(word)) {
                        current += ones;
                        index += 1;
                        last_was_bare_digit = true;
                    }
                }
                Some("belas") => {
                    current += digit + 10.0;
                    index += 2;
                    last_was_bare_digit = false;
                }
                Some("ratus") => {
                    current += digit * 100.0;
                    index += 2;
                    last_was_bare_digit = false;
                }
                Some("ribu") => {
                    total += (current + digit) * 1_000.0;
                    current = 0.0;
                    index += 2;
                    last_was_bare_digit = false;
                }
                Some("juta") => {
                    total += (current + digit) * 1_000_000.0;
                    current = 0.0;
                    index += 2;
                    last_was_bare_digit = false;
                }
                _ => {
                    current += digit;
                    index += 1;
                    last_was_bare_digit = true;
                }
            }
            continue;
        }

        saw = true;
        last_was_bare_digit = false;
        match word {
            "sepuluh" => current += 10.0,
            "sebelas" => current += 11.0,
            "seratus" => current += 100.0,
            "seribu" => {
                total += (if current == 0.0 { 1.0 } else { current }) * 1_000.0;
                current = 0.0;
            }
            "sejuta" => {
                total += (if current == 0.0 { 1.0 } else { current }) * 1_000_000.0;
                current = 0.0;
            }
            "puluh" => current += 10.0,
            "belas" => current += 10.0,
            "ratus" => current += 100.0,
            "ribu" => {
                total += current.max(1.0) * 1_000.0;
                current = 0.0;
            }
            "juta" => {
                total += current.max(1.0) * 1_000_000.0;
                current = 0.0;
            }
            _ => return None,
        }
        index += 1;
    }

    if !saw {
        return None;
    }
    let value = total + current;
    (value.is_finite() && (0.0..=1_000_000_000_000.0).contains(&value)).then_some(value)
}

/// Parses Indonesian number words from one or more tokens:
/// `dua`, `dua puluh`, `lima belas`, `seratus dua puluh lima`,
/// `seribu dua ratus`, `setengah`, `satu setengah`, `tiga perempat`.
/// Anything unclear returns `None` instead of a guess.
pub fn parse_number_words(tokens: &[&str]) -> Option<f64> {
    let words: Vec<String> = tokens
        .iter()
        .map(|token| {
            token
                .trim_matches(|c: char| !c.is_alphanumeric())
                .to_lowercase()
        })
        .filter(|token| !token.is_empty())
        .collect();
    if words.is_empty() {
        return None;
    }

    let mut fraction = 0.0;
    let mut integer: Vec<&str> = Vec::new();
    let mut index = 0;
    while index < words.len() {
        match words[index].as_str() {
            "setengah" => {
                fraction += 0.5;
                index += 1;
            }
            "seperempat" => {
                fraction += 0.25;
                index += 1;
            }
            "satu" if words.get(index + 1).is_some_and(|w| w == "perempat") => {
                fraction += 0.25;
                index += 2;
            }
            "dua" if words.get(index + 1).is_some_and(|w| w == "perempat") => {
                fraction += 0.5;
                index += 2;
            }
            "tiga" if words.get(index + 1).is_some_and(|w| w == "perempat") => {
                fraction += 0.75;
                index += 2;
            }
            other => {
                integer.push(other);
                index += 1;
            }
        }
    }

    if integer.is_empty() {
        return (fraction > 0.0).then_some(fraction);
    }
    let base = parse_integer_words(&integer)?;
    Some(base + fraction)
}

/// `true` when the word is a month name or common abbreviation.
pub fn month_number(word: &str) -> Option<i64> {
    let word = word
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase();
    let month = match word.as_str() {
        "januari" | "january" | "jan" => 1,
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

/// Splits a compact quantity such as `500ml`, `2L`, `10kg` or `250gram` into
/// its number and unit parts. Returns `None` when the token is not a plain
/// number followed by letters.
pub fn split_number_unit(raw: &str) -> Option<(f64, &str)> {
    let mut split = 0;
    for (index, ch) in raw.char_indices() {
        if ch.is_ascii_digit()
            || ((ch == '.' || ch == ',' || ch == '/') && index > 0)
        {
            split = index + ch.len_utf8();
        } else {
            break;
        }
    }
    if split == 0 || split >= raw.len() {
        return None;
    }
    let (number, unit) = raw.split_at(split);
    if !unit.chars().all(|ch| ch.is_alphabetic()) {
        return None;
    }
    Some((parse_number(number)?, unit))
}

/// Splits a compact package such as `2x500ml` or `3x1liter` into
/// `(packages, contents, unit)`.
pub fn split_compact_package(raw: &str) -> Option<(f64, f64, &str)> {
    let position = raw.find(['x', 'X', '×'])?;
    let separator = raw.get(position..)?.chars().next()?;
    let (left, right_with_separator) = raw.split_at(position);
    let right = right_with_separator.get(separator.len_utf8()..)?;
    let packages = parse_number(left)?;
    let (contents, unit) = split_number_unit(right)?;
    Some((packages, contents, unit))
}

/// Formats a number without trailing zeroes while keeping genuine decimals.
/// Integer thousands use dots (`10.000`) and decimals use commas (`1,5`).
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
        return if integer < 0 {
            format!("-{grouped}")
        } else {
            grouped
        };
    }

    let negative = value < 0.0;
    let text = format!("{:.3}", value.abs());
    let trimmed = text
        .trim_end_matches('0')
        .trim_end_matches('.')
        .replace('.', ",");
    if negative {
        format!("-{trimmed}")
    } else {
        trimmed
    }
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
        assert_eq!(
            &"Susu 2 liter, di kulkas."[tokens[4].start..tokens[4].end],
            "kulkas"
        );
    }

    #[test]
    fn keeps_decimal_and_thousands_separators() {
        let tokens = tokenize("2,5 liter dan 10.000 mAh");
        let raw: Vec<&str> = tokens.iter().map(|token| token.raw).collect();
        assert_eq!(raw, vec!["2,5", "liter", "dan", "10.000", "mAh"]);
        assert_eq!(parse_number("2,5"), Some(2.5));
        assert_eq!(parse_number("10.000"), Some(10_000.0));
        assert_eq!(parse_number("10,000"), Some(10_000.0));
        assert_eq!(parse_number("1.234,56"), Some(1234.56));
        assert_eq!(parse_number("1,234.56"), Some(1234.56));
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
    fn abbreviations_do_not_end_a_clause() {
        let text = "exp. 12/12/2026, di kulkas";
        let at = text.find("12/12").unwrap();
        let (left, right) = clause_bounds(text, at, at + 10);
        assert!(text[left..right].starts_with("exp."));
        assert!(contains_phrase("exp. 12/12/2026", "exp"));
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
        assert_eq!(
            parse_number_words(&["seratus", "dua", "puluh", "lima"]),
            Some(125.0)
        );
        assert_eq!(
            parse_number_words(&["seribu", "dua", "ratus"]),
            Some(1_200.0)
        );
        assert_eq!(
            parse_number_words(&["dua", "ribu", "lima", "ratus"]),
            Some(2_500.0)
        );
        assert_eq!(parse_number_words(&["satu", "setengah"]), Some(1.5));
        assert_eq!(parse_number_words(&["setengah"]), Some(0.5));
        assert_eq!(parse_number_words(&["seperempat"]), Some(0.25));
        assert_eq!(parse_number_words(&["satu", "perempat"]), Some(0.25));
        assert_eq!(parse_number_words(&["dua", "perempat"]), Some(0.5));
        assert_eq!(parse_number_words(&["tiga", "perempat"]), Some(0.75));
        assert_eq!(parse_number_words(&["entah"]), None);
        assert_eq!(parse_number_words(&["satu", "dua"]), None);
        assert_eq!(parse_number_words(&["dua", "lima"]), None);
        assert_eq!(
            parse_number_words(&["seratus", "dua"]),
            Some(102.0)
        );
    }

    #[test]
    fn splits_compact_quantities_and_packages() {
        assert_eq!(split_number_unit("500ml"), Some((500.0, "ml")));
        assert_eq!(split_number_unit("2L"), Some((2.0, "L")));
        assert_eq!(split_number_unit("10kg"), Some((10.0, "kg")));
        assert_eq!(split_number_unit("2x500ml"), None);
        assert_eq!(split_compact_package("2x500ml"), Some((2.0, 500.0, "ml")));
        assert_eq!(split_compact_package("3×1liter"), Some((3.0, 1.0, "liter")));
    }

    #[test]
    fn formats_numbers_for_indonesian() {
        assert_eq!(format_number(2.0), "2");
        assert_eq!(format_number(1.5), "1,5");
        assert_eq!(format_number(10_000.0), "10.000");
        assert_eq!(format_number(0.125), "0,125");
    }
    #[test]
    fn keeps_fraction_tokens_together() {
        let tokens = tokenize("1/2 kg dan 12/12/2026");
        let raw: Vec<&str> = tokens.iter().map(|token| token.raw).collect();
        assert_eq!(raw, vec!["1/2", "kg", "dan", "12/12/2026"]);
        assert_eq!(parse_number("1/2"), Some(0.5));
        assert_eq!(split_number_unit("1/2kg"), Some((0.5, "kg")));
    }

    #[test]
    fn best_phrase_prefers_the_most_specific_match() {
        let colors = ["merah", "merah muda", "hijau"];
        assert_eq!(best_phrase("warna merah muda", &colors), Some("merah muda"));
        let materials = ["stainless", "stainless steel", "kaca"];
        assert_eq!(
            best_phrase("bahan stainless steel", &materials),
            Some("stainless steel")
        );
    }

}
