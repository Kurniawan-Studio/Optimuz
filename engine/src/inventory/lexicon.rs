//! Domain lexicon for universal inventory items.
//!
//! These tables are intentionally explicit instead of statistical: a
//! deterministic engine must be able to explain why `susu` became `Makanan`
//! and why `laci dapur` became `Laci`. Keywords are matched as whole words or
//! phrases, so `program` never becomes `gram`.

use crate::text::{contains_any, contains_phrase, first_phrase, phrase_positions, tokenize};
use std::collections::BTreeMap;

// ---------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------

/// Canonical unit for a token, or `None` when the token is not a known unit.
pub fn canonical_unit(raw: &str) -> Option<&'static str> {
    let unit = raw
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase();
    let canonical = match unit.as_str() {
        "liter" | "litre" | "liters" | "litres" | "l" => "liter",
        "ml" | "mililiter" | "milliliter" | "mililitre" | "cc" => "ml",
        "kg" | "kilogram" | "kilograms" | "kilo" => "kg",
        "g" | "gr" | "gram" | "grams" => "g",
        "mg" | "miligram" | "milligram" => "mg",
        "pcs" | "pc" | "piece" | "pieces" | "buah" | "unit" | "units" | "biji" => "pcs",
        "butir" | "butirnya" => "butir",
        "botol" | "bottle" | "bottles" => "botol",
        "box" | "dus" | "dos" | "karton" | "carton" => "box",
        "pak" | "pack" | "packs" => "pak",
        "bungkus" | "wrapping" => "bungkus",
        "tablet" | "tablets" | "tab" => "tablet",
        "kapsul" | "capsule" | "capsules" | "cap" => "kapsul",
        "lembar" | "sheet" | "sheets" => "lembar",
        "roll" | "gulung" | "gulungan" => "roll",
        "kaleng" | "can" | "cans" => "kaleng",
        "sachet" | "sachets" | "saset" => "sachet",
        "tube" => "tube",
        "ampul" | "ampoule" | "ampulnya" => "ampul",
        "tetes" | "drop" | "drops" => "tetes",
        "strip" | "blister" => "strip",
        "ikat" | "bunch" | "bunches" => "ikat",
        "pasang" | "pair" | "pairs" => "pasang",
        "set" | "setnya" => "set",
        "lusin" | "dozen" => "lusin",
        "kodi" => "kodi",
        "rim" => "rim",
        "meter" | "metre" | "meters" | "m" => "meter",
        "cm" | "sentimeter" | "centimeter" => "cm",
        "mm" | "milimeter" | "millimeter" => "mm",
        "karung" | "sack" => "karung",
        "jerigen" | "jerrycan" => "jerigen",
        "galon" | "gallon" => "galon",
        "batang" | "bar" => "batang",
        _ => return None,
    };
    Some(canonical)
}

/// Units that describe time rather than a countable quantity.
pub fn is_time_unit(raw: &str) -> bool {
    let unit = raw.trim().to_lowercase();
    matches!(
        unit.as_str(),
        "hari" | "day" | "days" | "minggu" | "week" | "weeks" | "bulan" | "month"
            | "months" | "tahun" | "year" | "years" | "jam" | "hour" | "hours"
            | "menit" | "minute" | "minutes"
    )
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

const CATEGORIES: &[(&str, &[&str])] = &[
    ("Obat & Kesehatan", &[
        "obat", "vitamin", "suplemen", "tablet", "kapsul", "sirup obat", "salep",
        "plester", "perban", "antiseptik", "alkohol", "masker", "termometer",
        "tensimeter", "p3k", "redoxon", "paracetamol", "ibuprofen", "amoxicillin",
        "sirup batuk", "tetes mata", "krim", "gel", "suplement",
    ]),
    ("Makanan", &[
        "susu", "roti", "beras", "telur", "daging", "ayam", "ikan", "udang", "buah",
        "sayur", "sayuran", "snack", "camilan", "biskuit", "gula",
        "tepung", "minyak", "bumbu", "mie", "mi", "pasta", "sereal", "madu", "selai",
        "cokelat", "keju", "yogurt", "makanan", "lauk", "frozen", "nugget", "sosis",
        "kornet", "sarden", "kacang", "keripik", "es krim", "mentega", "margarin",
        "kecap", "saus", "mayones", "oat", "havermout", "bawang", "cabai", "tomat",
        "kentang", "wortel", "jeruk", "apel", "pisang", "mangga", "anggur",
    ]),
    ("Minuman", &[
        "air mineral", "air", "jus", "juice", "soda", "sirup", "minuman", "kopi",
        "kopi sachet", "teh", "teh celup", "teh botol", "energi", "isotonik", "boba",
        "susu cair",
    ]),
    ("Kebersihan", &[
        "sabun", "sampo", "pasta gigi", "sikat gigi", "deterjen", "detergen",
        "pembersih", "tisu", "tissue", "pewangi", "pembalut", "popok", "diaper",
        "hand sanitizer", "sanitizer", "pembersih lantai", "pembersih kaca",
        "pembersih wajah", "masker wajah", "sabun cuci", "pel", "sapu", "karbol",
        "pemutih", "pelembut", "pengharum", "kapas", "cotton bud",
    ]),
    ("Elektronik", &[
        "kabel", "charger", "adaptor", "baterai", "battery", "lampu", "ponsel",
        "handphone", "hp", "laptop", "komputer", "headphone", "headset", "earphone",
        "speaker", "mouse", "keyboard", "monitor", "tv", "televisi", "kipas",
        "rice cooker", "blender", "setrika", "power bank", "powerbank", "hardisk",
        "hard disk", "flashdisk", "flash disk", "kamera", "printer", "router",
        "modem", "proyektor", "konsol", "gamepad", "remote", "sensor", "lampu led",
        "ssd", "ram", "vga", "processor", "ups", "stabilizer", "tripod",
    ]),
    ("Alat Rumah Tangga", &[
        "piring", "gelas", "sendok", "garpu", "pisau", "panci", "wajan", "teflon",
        "taleman", "talenan", "sapu", "pel", "ember", "jemuran", "selimut", "bantal",
        "guling", "handuk", "kasur", "sprei", "sarung bantal", "keset", "tempat sampah",
        "toples", "wadah", "kotak makan", "termos", "dispenser", "kompor", "gas",
        "regulator", "selang", "keran", "lampu tidur", "jam dinding", "vas", "pot",
    ]),
    ("Alat Tulis", &[
        "pulpen", "pena", "pensil", "buku", "buku tulis", "kertas", "map", "lem",
        "gunting", "penghapus", "penggaris", "spidol", "tinta", "stapler", "staples",
        "clip", "binder", "amplop", "sticky note", "post it", "kalkulator", "rautan",
        "papan tulis", "spidol papan", "printer ink", "toner", "kertas hvs",
    ]),
    ("Pakaian & Aksesori", &[
        "baju", "kaos", "kemeja", "celana", "jaket", "sepatu", "sandal", "topi",
        "kaus kaki", "kaos kaki", "tas", "ransel", "dompet", "ikat pinggang",
        "sabuk", "jam tangan", "kacamata", "perhiasan", "gelang", "kalung", "cincin",
        "seragam", "piyama", "hoodie", "sweater", "rok", "dress", "jilbab",
    ]),
    ("Kosmetik", &[
        "parfum", "lotion", "sunscreen", "bedak", "lipstik", "skincare", "serum",
        "toner", "cleanser", "pelembap", "masker rambut", "cat kuku", "eyeliner",
        "mascara", "foundation", "blush", "sabun wajah", "deodorant", "shampoo",
    ]),
    ("Bayi & Anak", &[
        "popok bayi", "susu formula", "botol bayi", "dot", "mainan", "stroller",
        "baby oil", "bedak bayi", "cebok", "selimut bayi", "baju bayi", "mpasi",
    ]),
    ("Hewan Peliharaan", &[
        "pakan", "makanan kucing", "makanan anjing", "pasir kucing", "cat litter",
        "vitamin hewan", "obat kucing", "obat anjing", "kalung kucing", "mainan kucing",
    ]),
    ("Kendaraan", &[
        "oli", "ban", "helm", "jok", "lampu motor", "lampu mobil", "aki", "busi",
        "filter udara", "kampas rem", "rantai motor", "kunci motor", "sarung tangan",
    ]),
    ("Perkakas", &[
        "obeng", "tang", "palu", "bor", "gergaji", "sekrup", "paku", "meteran",
        "kunci inggris", "kunci pas", "lem tembak", "gerinda", "mesin", "kompresor",
        "selotip", "lakban", "isolasi", "kawat", "tali", "baut", "mur",
    ]),
    ("Dokumen", &[
        "sertifikat", "paspor", "sim", "stnk", "bpkb", "garansi", "kwitansi",
        "dokumen", "surat", "kontrak", "ijazah", "akta", "faktur", "nota",
    ]),
    ("Stok Usaha", &[
        "stok", "stok usaha", "grosir", "reseller", "jual", "dagangan", "etalase",
        "bahan baku", "kemasan", "label", "stiker",
    ]),
];

/// Scores categories by keyword hits in the name (weight 3) and description
/// (weight 1). The first table entry wins ties, keeping the result stable.
pub fn category(name: &str, description: &str) -> Option<String> {
    let name_lower = name.to_lowercase();
    let desc_lower = description.to_lowercase();
    let mut best: Option<(&str, usize)> = None;
    for (label, keywords) in CATEGORIES {
        let mut score = 0;
        for keyword in *keywords {
            if contains_phrase(&name_lower, keyword) {
                score += 3;
            }
            if contains_phrase(&desc_lower, keyword) {
                score += 1;
            }
        }
        if score == 0 {
            continue;
        }
        if best.is_none_or(|(_, current)| score > current) {
            best = Some((label, score));
        }
    }
    best.map(|(label, _)| (*label).to_string())
}

// ---------------------------------------------------------------------------
// Storage locations
// ---------------------------------------------------------------------------

const LOCATIONS: &[(&str, &[&str])] = &[
    ("Kotak obat", &["kotak obat", "kotak p3k", "first aid", "p3k", "lemari obat"]),
    ("Kulkas", &["kulkas", "refrigerator", "fridge", "chiller", "lemari es"]),
    ("Freezer", &["freezer", "pembeku", "freezer box"]),
    ("Kamar mandi", &["kamar mandi", "bathroom", "rak kamar mandi"]),
    ("Ruang kerja", &["ruang kerja", "meja kerja", "meja kantor", "office", "kantor"]),
    ("Dapur", &["dapur", "kitchen", "rak dapur", "meja makan"]),
    ("Gudang", &["gudang", "warehouse", "storage room", "ruang penyimpanan"]),
    ("Garasi", &["garasi", "garage"]),
    ("Pantry", &["pantry", "sembako", "lemari sembako"]),
    ("Lemari", &["lemari", "cupboard", "wardrobe", "cabinet"]),
    ("Laci", &["laci", "drawer"]),
    ("Rak", &["rak", "shelf", "rak buku"]),
    ("Tas", &["tas", "ransel", "backpack", "tote bag"]),
    ("Mobil", &["mobil", "bagasi", "dashboard mobil", "car"]),
    ("Bawah tempat tidur", &["bawah tempat tidur", "kolong tempat tidur", "under bed"]),
];

/// Storage location, preferring the most specific phrase. A blank answer is
/// better than a location the text never mentioned.
pub fn storage_location(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    for (label, keywords) in LOCATIONS {
        if contains_any(&lower, keywords) {
            return Some((*label).to_string());
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Condition
// ---------------------------------------------------------------------------

const CONDITIONS: &[(&str, &[&str])] = &[
    ("Tersegel", &["tersegel", "segel", "belum dibuka", "unopened", "sealed"]),
    ("Sudah dibuka", &["sudah dibuka", "terbuka", "opened", "open"]),
    ("Hampir habis", &["hampir habis", "sisa sedikit", "almost empty", "low stock"]),
    ("Berjamur", &["berjamur", "jamuran", "moldy", "mouldy"]),
    ("Pecah", &["pecah", "broken glass", "shattered"]),
    ("Retak", &["retak", "cracked"]),
    ("Rusak", &["rusak", "damaged", "broken", "tidak berfungsi", "mati"]),
    ("Bekas", &["bekas", "used", "second hand", "second-hand", "preloved"]),
    ("Mulus", &["mulus", "mint condition", "like new"]),
    ("Baru", &["baru", "new", "brand new"]),
    ("Setengah", &["setengah", "half full"]),
    ("Penuh", &["penuh", "full"]),
];

pub fn condition(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    for (label, keywords) in CONDITIONS {
        if contains_any(&lower, keywords) {
            return Some((*label).to_string());
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Attributes
// ---------------------------------------------------------------------------

const COLORS: &[&str] = &[
    "merah", "biru", "hijau", "kuning", "hitam", "putih", "abu-abu", "abu abu",
    "cokelat", "ungu", "oranye", "jingga", "pink", "merah muda", "gold", "emas",
    "silver", "perak", "bening", "transparan", "navy", "maroon", "beige", "krem",
    "tosca", "olive", "magenta", "cyan", "bronze", "tembaga",
];

const MATERIALS: &[&str] = &[
    "plastik", "kaca", "stainless", "stainless steel", "kayu", "besi", "baja",
    "kain", "katun", "linen", "kertas", "keramik", "silikon", "kulit", "karet",
    "aluminium", "tembaga", "akrilik", "poliester", "nylon", "wol",
];

const STOP_WORDS: &[&str] = &[
    "dan", "atau", "yang", "untuk", "dengan", "dari", "di", "ke", "pada", "isi",
    "warna", "ukuran", "berat", "kapasitas", "daya", "merek", "model", "tipe",
];

fn title_case(value: &str) -> String {
    value
        .split_whitespace()
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str().to_lowercase()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn value_after(text: &str, cue: &str, max_words: usize) -> Option<String> {
    let lower = text.to_lowercase();
    let positions = phrase_positions(&lower, cue);
    let start = *positions.first()? + cue.len();
    let rest = text.get(start..)?;
    let tokens = tokenize(rest);
    let mut first = None;
    let mut last = None;
    let mut count = 0;
    for token in &tokens {
        let gap = match last {
            Some(previous_end) => rest.get(previous_end..token.start).unwrap_or(""),
            None => "",
        };
        // A new clause ends the value, and so does a list separator.
        if gap.contains(',') || gap.contains(';') || gap.contains('\n') {
            break;
        }
        if STOP_WORDS.contains(&token.lower.as_str()) {
            if count == 0 {
                continue;
            }
            break;
        }
        if first.is_none() {
            first = Some(token.start);
        }
        last = Some(token.end);
        count += 1;
        if count >= max_words {
            break;
        }
    }
    match (first, last) {
        (Some(from), Some(to)) => {
            let value = rest.get(from..to)?.trim();
            if value.is_empty() {
                None
            } else if value.chars().all(|c| c.is_alphabetic() || c.is_whitespace()) {
                Some(title_case(value))
            } else {
                Some(value.to_string())
            }
        }
        _ => None,
    }
}

fn find_color(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    first_phrase(&lower, COLORS).map(title_case)
}

fn find_material(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    first_phrase(&lower, MATERIALS).map(title_case)
}

/// Hardware and packaging details that deserve their own fields but are not
/// part of the core schema. Keys are stable Indonesian labels.
pub fn attributes(text: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();

    if let Some(value) = find_color(text) {
        out.insert("Warna".into(), value);
    }
    if let Some(value) = find_material(text) {
        out.insert("Bahan".into(), value);
    }
    for (label, cues) in [
        ("Merek", &["merek", "brand"][..]),
        ("Model", &["model", "tipe", "type"][..]),
        ("Nomor seri", &["nomor seri", "no. seri", "no seri", "serial number", "sn"][..]),
        ("Ukuran", &["ukuran", "size"][..]),
        ("Berat", &["berat", "weight"][..]),
        ("Kapasitas", &["kapasitas", "capacity"][..]),
        ("Daya", &["daya", "power"][..]),
        ("Dosis", &["dosis", "dosage"][..]),
        ("Rasa", &["rasa", "flavor", "flavour"][..]),
        ("Varian", &["varian", "variant"][..]),
    ] {
        if let Some(value) = cues
            .iter()
            .find_map(|cue| value_after(text, cue, if label == "Nomor seri" { 3 } else { 2 }))
        {
            out.insert(label.into(), value);
        }
    }

    // Dimensions and electrical ratings are common enough to detect without a
    // cue word: `20x30 cm`, `450 watt`, `10.000 mAh`.
    for token in tokenize(text) {
        let lower_token = token.lower.as_str();
        if !out.contains_key("Ukuran") && (lower_token == "cm" || lower_token == "mm") {
            if let Some(previous) = previous_dimension(text, token.start) {
                out.insert("Ukuran".into(), previous);
            }
        }
        if !out.contains_key("Daya") && (lower_token == "watt" || lower_token == "w") {
            if let Some(previous) = previous_number(text, token.start) {
                out.insert("Daya".into(), format!("{} watt", crate::text::format_number(previous)));
            }
        }
        if !out.contains_key("Kapasitas") && lower_token == "mah" {
            if let Some(previous) = previous_number(text, token.start) {
                out.insert(
                    "Kapasitas".into(),
                    format!("{} mAh", crate::text::format_number(previous)),
                );
            }
        }
    }

    out.retain(|_, value| !value.trim().is_empty());
    out
}

fn previous_number(text: &str, before: usize) -> Option<f64> {
    let prefix = text.get(..before)?.trim_end();
    let chunk = prefix.split_whitespace().next_back()?;
    crate::text::parse_number(chunk)
}

fn previous_dimension(text: &str, before: usize) -> Option<String> {
    let prefix = text.get(..before)?.trim_end();
    let token = prefix.split_whitespace().next_back()?;
    let clean = token.trim_matches(|c: char| !c.is_ascii_digit() && c != 'x' && c != '×' && c != '.');
    if clean.contains('x') || clean.contains('×') {
        let unit = text.get(before..)?.split_whitespace().next().unwrap_or("");
        return Some(format!("{} {}", clean.replace('×', "x"), unit));
    }
    if clean.chars().all(|c| c.is_ascii_digit() || c == '.') {
        let unit = text.get(before..)?.split_whitespace().next().unwrap_or("");
        return Some(format!("{clean} {unit}"));
    }
    None
}

/// A compact `N x M unit` package pattern, kept as an attribute so the main
/// quantity stays easy to read.
pub fn package_pattern(text: &str) -> Option<String> {
    let tokens = tokenize(text);
    for window in tokens.windows(4) {
        let Some(first) = crate::text::parse_number(window[0].raw) else { continue };
        if !(window[1].lower == "x" || window[1].lower == "×") {
            continue;
        }
        let Some(second) = crate::text::parse_number(window[2].raw) else { continue };
        let Some(unit) = canonical_unit(window[3].raw) else { continue };
        return Some(format!(
            "{} x {} {}",
            crate::text::format_number(first),
            crate::text::format_number(second),
            unit
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn units_are_canonical() {
        assert_eq!(canonical_unit("liter"), Some("liter"));
        assert_eq!(canonical_unit("L"), Some("liter"));
        assert_eq!(canonical_unit("buah"), Some("pcs"));
        assert_eq!(canonical_unit("dus"), Some("box"));
        assert_eq!(canonical_unit("program"), None);
    }

    #[test]
    fn categories_are_scored_not_guessed() {
        assert_eq!(category("Susu UHT", "2 liter di kulkas").as_deref(), Some("Makanan"));
        assert_eq!(category("Kabel HDMI", "2 meter").as_deref(), Some("Elektronik"));
        assert_eq!(category("Vitamin C", "isi 30 tablet").as_deref(), Some("Obat & Kesehatan"));
        assert_eq!(category("Benda aneh", "tidak jelas"), None);
    }

    #[test]
    fn locations_prefer_specific_places() {
        assert_eq!(storage_location("disimpan di lemari obat").as_deref(), Some("Kotak obat"));
        assert_eq!(storage_location("di kulkas").as_deref(), Some("Kulkas"));
        assert_eq!(storage_location("di laci meja kerja").as_deref(), Some("Ruang kerja"));
        assert_eq!(storage_location("entah di mana"), None);
    }

    #[test]
    fn conditions_are_ordered_by_strength() {
        assert_eq!(condition("kemasan tersegel").as_deref(), Some("Tersegel"));
        assert_eq!(condition("sudah dibuka").as_deref(), Some("Sudah dibuka"));
        assert_eq!(condition("barang bekas").as_deref(), Some("Bekas"));
        assert_eq!(condition("kondisi mulus").as_deref(), Some("Mulus"));
    }

    #[test]
    fn attributes_extract_hardware_details() {
        let out = attributes("Kabel HDMI warna hitam, panjang 2 meter, model HDM-20");
        assert_eq!(out.get("Warna").map(String::as_str), Some("Hitam"));
        assert_eq!(out.get("Model").map(String::as_str), Some("HDM-20"));
        let out = attributes("Power bank 10.000 mAh, daya 22 watt, bahan plastik");
        assert_eq!(out.get("Kapasitas").map(String::as_str), Some("10.000 mAh"));
        assert_eq!(out.get("Daya").map(String::as_str), Some("22 watt"));
        assert_eq!(out.get("Bahan").map(String::as_str), Some("Plastik"));
    }

    #[test]
    fn packaging_pattern_is_not_the_main_quantity() {
        assert_eq!(package_pattern("2 x 500 ml").as_deref(), Some("2 x 500 ml"));
    }
}
