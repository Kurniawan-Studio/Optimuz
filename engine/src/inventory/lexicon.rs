//! Domain lexicon for universal inventory items.
//!
//! These tables are intentionally explicit instead of statistical: a
//! deterministic engine must be able to explain why `susu` became `Makanan`
//! and why `laci dapur` became `Dapur`. Keywords are matched as whole words or
//! phrases, so `program` never becomes `gram`. Category scores reward longer,
//! more specific phrases so `sabun wajah` beats the generic `sabun`.

use crate::text::{
    best_phrase, contains_phrase, format_number, parse_number, phrase_positions,
    split_compact_package, split_number_unit, tokenize,
};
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
        "ton" | "tonne" | "tonnes" => "ton",
        "kuintal" | "kwintal" | "quintal" => "kuintal",
        "ons" | "ounce" | "ounces" => "ons",
        "pcs" | "pc" | "piece" | "pieces" | "buah" | "unit" | "units" | "biji" => "pcs",
        "butir" | "butirnya" => "butir",
        "helai" | "lembaran" => "helai",
        "potong" | "potongan" => "potong",
        "ekor" => "ekor",
        "botol" | "bottle" | "bottles" => "botol",
        "box" | "dus" | "dos" | "karton" | "carton" => "box",
        "pak" | "pack" | "packs" | "paket" => "pak",
        "gelas" | "glass" | "glasses" => "gelas",
        "mangkuk" | "mangkok" | "bowl" => "mangkuk",
        "cangkir" | "cup" | "cups" => "cangkir",
        "krat" | "crate" => "krat",
        "bal" | "bale" => "bal",
        "vial" => "vial",
        "sdm" => "sdm",
        "sdt" => "sdt",
        "sendok" => "sendok",
        "porsi" | "serving" | "servings" => "porsi",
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
        "inci" | "inch" | "inches" => "inci",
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
            | "menit" | "minute" | "minutes" | "detik" | "second" | "seconds"
    )
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

const CATEGORIES: &[(&str, &[&str])] = &[
    (
        "Obat & Kesehatan",
        &[
            "obat", "vitamin", "suplemen", "tablet", "kapsul", "sirup obat", "salep",
            "plester", "perban", "antiseptik", "alkohol", "masker", "termometer",
            "tensimeter", "p3k", "redoxon", "paracetamol", "ibuprofen", "amoxicillin",
            "sirup batuk", "tetes mata", "tetes hidung", "krim obat", "gel obat",
            "suplement", "madu obat", "minyak angin", "minyak kayu putih",
            "minyak telon", "balsem", "betadine", "oralit",
        ],
    ),
    (
        "Makanan",
        &[
            "susu", "roti", "beras", "telur", "daging", "ayam", "ikan", "udang", "buah",
            "sayur", "sayuran", "snack", "camilan", "biskuit", "gula", "tepung",
            "minyak goreng", "minyak", "bumbu", "mie", "mi", "pasta", "sereal", "madu",
            "selai", "cokelat", "keju", "yogurt", "makanan", "lauk", "frozen", "nugget",
            "sosis", "kornet", "sarden", "kacang", "keripik", "es krim", "mentega",
            "margarin", "kecap", "saus", "mayones", "oat", "havermout", "bawang",
            "cabai", "tomat", "kentang", "wortel", "jeruk", "apel", "pisang", "mangga",
            "anggur", "bumbu dapur", "kaldu", "santan", "garam", "merica",
        ],
    ),
    (
        "Minuman",
        &[
            "air mineral", "air", "jus", "juice", "soda", "sirup", "minuman", "kopi",
            "kopi sachet", "teh", "teh celup", "teh botol", "energi", "isotonik", "boba",
            "susu cair", "susu kotak", "minuman serbuk", "matcha",
        ],
    ),
    (
        "Kebersihan",
        &[
            "sabun", "sampo", "pasta gigi", "sikat gigi", "deterjen", "detergen",
            "pembersih", "tisu", "tissue", "pewangi", "pembalut", "popok", "diaper",
            "hand sanitizer", "sanitizer", "pembersih lantai", "pembersih kaca",
            "pembersih wajah", "masker wajah", "sabun cuci", "pel", "sapu", "karbol",
            "pemutih", "pelembut", "pengharum", "kapas", "cotton bud", "sabun mandi",
            "sabun tangan", "pembersih piring", "spons cuci",
        ],
    ),
    (
        "Elektronik",
        &[
            "kabel", "charger", "adaptor", "baterai", "battery", "lampu", "ponsel",
            "handphone", "hp", "laptop", "komputer", "headphone", "headset", "earphone",
            "speaker", "mouse", "keyboard", "monitor", "tv", "televisi", "kipas",
            "rice cooker", "blender", "setrika", "power bank", "powerbank", "hardisk",
            "hard disk", "flashdisk", "flash disk", "kamera", "printer", "router",
            "modem", "proyektor", "konsol", "gamepad", "remote", "sensor", "lampu led",
            "ssd", "ram", "vga", "processor", "ups", "stabilizer", "tripod",
            "microphone", "webcam", "smartwatch", "tablet elektronik",
        ],
    ),
    (
        "Alat Rumah Tangga",
        &[
            "piring", "gelas", "sendok", "garpu", "pisau", "panci", "wajan", "teflon",
            "taleman", "talenan", "sapu", "pel", "ember", "jemuran", "selimut", "bantal",
            "guling", "handuk", "kasur", "sprei", "sarung bantal", "keset", "tempat sampah",
            "toples", "wadah", "kotak makan", "termos", "dispenser", "kompor", "gas",
            "regulator", "selang", "keran", "lampu tidur", "jam dinding", "vas", "pot",
            "air fryer", "microwave", "oven", "toaster", "mixer", "vacuum cleaner",
            "penyaring air", "pompa air", "rak piring", "penggorengan",
        ],
    ),
    (
        "Alat Tulis",
        &[
            "pulpen", "pena", "pensil", "buku", "buku tulis", "kertas", "map", "lem",
            "gunting", "penghapus", "penggaris", "spidol", "tinta", "stapler", "staples",
            "clip", "binder", "amplop", "sticky note", "post it", "kalkulator", "rautan",
            "papan tulis", "spidol papan", "printer ink", "toner", "kertas hvs",
            "buku gambar", "notebook", "krayon", "cat air", "kuas lukis",
        ],
    ),
    (
        "Pakaian & Aksesori",
        &[
            "baju", "kaos", "kemeja", "celana", "jaket", "sepatu", "sandal", "topi",
            "kaus kaki", "kaos kaki", "tas", "ransel", "dompet", "ikat pinggang",
            "sabuk", "jam tangan", "kacamata", "perhiasan", "gelang", "kalung", "cincin",
            "seragam", "piyama", "hoodie", "sweater", "rok", "dress", "jilbab", "hijab",
            "kemeja kerja", "sepatu kerja", "sarung tangan",
        ],
    ),
    (
        "Kosmetik",
        &[
            "parfum", "lotion", "sunscreen", "bedak", "lipstik", "skincare", "serum",
            "toner", "cleanser", "pelembap", "masker rambut", "cat kuku", "eyeliner",
            "mascara", "foundation", "blush", "sabun wajah", "deodorant", "shampoo",
            "hair dryer", "sisir", "lip balm", "makeup",
        ],
    ),
    (
        "Bayi & Anak",
        &[
            "popok bayi", "susu formula", "botol bayi", "dot", "mainan", "stroller",
            "baby oil", "bedak bayi", "cebok", "selimut bayi", "baju bayi", "mpasi",
            "susu bayi", "tisu bayi",
        ],
    ),
    (
        "Hewan Peliharaan",
        &[
            "pakan", "makanan kucing", "makanan anjing", "pasir kucing", "cat litter",
            "vitamin hewan", "obat kucing", "obat anjing", "kalung kucing", "mainan kucing",
            "susu kucing", "shampo kucing",
        ],
    ),
    (
        "Kendaraan",
        &[
            "oli", "ban", "helm", "jok", "lampu motor", "lampu mobil", "aki", "busi",
            "filter udara", "kampas rem", "rantai motor", "kunci motor",
            "sarung tangan motor", "helm sepeda", "pelumas", "cairan radiator",
            "wax mobil",
        ],
    ),
    (
        "Perkakas",
        &[
            "obeng", "tang", "palu", "bor", "gergaji", "sekrup", "paku", "meteran",
            "kunci inggris", "kunci pas", "lem tembak", "gerinda", "mesin", "kompresor",
            "selotip", "lakban", "isolasi", "kawat", "tali", "baut", "mur", "mata bor",
            "batu gerinda",
        ],
    ),
    (
        "Dokumen",
        &[
            "sertifikat", "paspor", "sim", "stnk", "bpkb", "garansi", "kwitansi",
            "dokumen", "surat", "kontrak", "ijazah", "akta", "faktur", "nota", "polis",
            "voucher", "tiket",
        ],
    ),
    (
        "Olahraga & Outdoor",
        &[
            "bola", "raket", "treadmill", "matras", "dumbbell", "barbel", "tenda",
            "sleeping bag", "carrier", "sepeda", "pancing", "pelampung", "dayung",
            "sepatu olahraga", "jersey", "gym", "yoga",
        ],
    ),
    (
        "Mainan & Hobi",
        &[
            "mainan", "lego", "puzzle", "boneka", "action figure", "board game",
            "kartu remi", "gitar", "ukulele", "biola", "drum", "alat musik", "origami",
            "model kit", "remote control",
        ],
    ),
    (
        "Stok Usaha",
        &[
            "stok", "stok usaha", "grosir", "reseller", "jual", "dagangan", "etalase",
            "bahan baku", "kemasan", "label", "stiker", "bubble wrap", "kardus",
        ],
    ),
];

fn keyword_words(keyword: &str) -> usize {
    keyword.split_whitespace().count().max(1)
}

/// Scores categories by keyword hits in the name (weight 4 per word) and
/// description (weight 1 per word). Longer phrases win ties, so a specific
/// `sabun wajah` is not swallowed by the generic `sabun`.
pub fn category(name: &str, description: &str) -> Option<String> {
    let name_lower = name.to_lowercase();
    let desc_lower = description.to_lowercase();
    let mut best: Option<(&str, i64, usize)> = None;

    for (label, keywords) in CATEGORIES {
        let mut score = 0_i64;
        let mut specificity = 0_usize;
        for keyword in *keywords {
            let words = keyword_words(keyword);
            if contains_phrase(&name_lower, keyword) {
                score += 4 * words as i64;
                specificity = specificity.max(words * 100 + keyword.len());
            }
            if contains_phrase(&desc_lower, keyword) {
                score += words as i64;
                specificity = specificity.max(words * 100 + keyword.len());
            }
        }
        if score == 0 {
            continue;
        }
        let better = match best {
            None => true,
            Some((_, best_score, best_specificity)) => {
                score > best_score
                    || (score == best_score && specificity > best_specificity)
            }
        };
        if better {
            best = Some((label, score, specificity));
        }
    }

    best.map(|(label, _, _)| (*label).to_string())
}

// ---------------------------------------------------------------------------
// Storage locations
// ---------------------------------------------------------------------------

const LOCATIONS: &[(&str, &[&str])] = &[
    (
        "Kotak obat",
        &["kotak obat", "kotak p3k", "first aid", "p3k", "lemari obat"],
    ),
    ("Luar kulkas", &["luar kulkas", "di luar kulkas", "outside fridge"]),
    (
        "Kulkas",
        &["kulkas", "refrigerator", "fridge", "chiller", "lemari es", "lemari pendingin"],
    ),
    ("Freezer", &["freezer", "pembeku", "freezer box", "cool box", "kotak pendingin"]),
    ("Kamar mandi", &["kamar mandi", "bathroom", "rak kamar mandi"]),
    (
        "Ruang tamu",
        &["ruang tamu", "kamar tamu", "living room", "lounge"],
    ),
    ("Kamar tidur", &["kamar tidur", "kamar", "bedroom"]),
    ("Teras", &["teras", "balkon", "porch", "balcony"]),
    (
        "Ruang kerja",
        &["ruang kerja", "meja kerja", "meja kantor", "office", "kantor"],
    ),
    ("Dapur", &["dapur", "kitchen", "rak dapur", "meja makan"]),
    ("Gudang", &["gudang", "warehouse", "storage room", "ruang penyimpanan"]),
    ("Garasi", &["garasi", "garage"]),
    ("Pantry", &["pantry", "sembako", "lemari sembako"]),
    ("Etalase", &["etalase", "etalase toko", "display toko"]),
    ("Toko", &["toko", "warung", "kios"]),
    ("Lemari", &["lemari", "cupboard", "wardrobe", "cabinet"]),
    ("Laci", &["laci", "drawer"]),
    ("Rak", &["rak", "shelf", "rak buku", "rak sepatu"]),
    ("Meja", &["meja", "desk"]),
    ("Tas", &["tas", "ransel", "backpack", "tote bag"]),
    ("Saku", &["saku", "kantong", "pocket"]),
    ("Dompet", &["dompet", "wallet"]),
    ("Mobil", &["mobil", "bagasi", "dashboard mobil", "car"]),
    (
        "Bawah tempat tidur",
        &["bawah tempat tidur", "kolong tempat tidur", "under bed"],
    ),
    ("Lantai", &["lantai", "floor"]),
];

fn negated_before(lower: &str, position: usize) -> bool {
    let prefix = lower.get(..position).unwrap_or("");
    let words = tokenize(prefix);
    words.iter().rev().take(3).any(|token| {
        matches!(
            token.lower.as_str(),
            "bukan" | "tidak" | "tanpa" | "belum" | "jangan" | "anti"
        )
    })
}

fn first_unnegated(lower: &str, keywords: &[&str]) -> bool {
    keywords.iter().any(|keyword| {
        phrase_positions(lower, keyword)
            .into_iter()
            .any(|position| !negated_before(lower, position))
    })
}

/// Storage location, preferring the most specific phrase. A blank answer is
/// better than a location the text never mentioned. Clear negation such as
/// `bukan di kulkas` and `jangan taruh di lemari` is respected.
pub fn storage_location(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    for (label, keywords) in LOCATIONS {
        if first_unnegated(&lower, keywords) {
            return Some((*label).to_string());
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Condition
// ---------------------------------------------------------------------------

const CONDITIONS: &[(&str, &[&str])] = &[
    // `segel sudah dibuka` contains both words; the opened state is stronger.
    (
        "Sudah dibuka",
        &["sudah dibuka", "baru dibuka", "terbuka", "opened", "open"],
    ),
    (
        "Tersegel",
        &["tersegel", "segel", "belum dibuka", "unopened", "sealed"],
    ),
    (
        "Hampir habis",
        &["hampir habis", "sisa sedikit", "almost empty", "low stock"],
    ),
    (
        "Berjamur",
        &["berjamur", "jamuran", "moldy", "mouldy"],
    ),
    ("Busuk", &["busuk", "basi", "rotten", "spoiled"]),
    ("Berkarat", &["berkarat", "karat", "rusty", "rust"]),
    ("Penyok", &["penyok", "dented", "dent"]),
    ("Sobek", &["sobek", "robek", "torn"]),
    ("Bocor", &["bocor", "leaking", "leaky"]),
    ("Pecah", &["pecah", "broken glass", "shattered"]),
    ("Retak", &["retak", "cracked"]),
    (
        "Rusak",
        &["rusak", "damaged", "broken", "tidak berfungsi", "mati"],
    ),
    ("Bekas", &["bekas", "used", "second hand", "second-hand", "preloved"]),
    ("Mulus", &["mulus", "mint condition", "like new"]),
    ("Baru", &["baru", "new", "brand new"]),
    (
        "Setengah isi",
        &["setengah isi", "isi setengah", "sisa setengah", "half empty", "half full"],
    ),
    ("Penuh", &["penuh", "full"]),
];

/// Reports a condition only when the text states one. Generic words such as
/// `setengah` are deliberately excluded so `satu setengah liter` is not a
/// condition.
pub fn condition(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    for (label, keywords) in CONDITIONS {
        let found = keywords.iter().any(|keyword| {
            phrase_positions(&lower, keyword).into_iter().any(|position| {
                let contains_negation = keyword.starts_with("tidak ")
                    || keyword.starts_with("belum ")
                    || keyword.starts_with("bukan ");
                contains_negation || !negated_before(&lower, position)
            })
        });
        if found {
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
    "tanggal", "tgl", "exp", "expired", "kedaluwarsa", "kadaluarsa", "garansi",
    "bergaransi", "warranty", "dibeli", "beli", "purchase", "kondisi", "condition",
    "simpan", "disimpan", "lokasi", "masa", "berlaku", "sejak",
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
        if gap.contains(',')
            || gap.contains(';')
            || gap.contains('\n')
            || gap.contains(". ")
        {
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
    best_phrase(&lower, COLORS).map(title_case)
}

fn find_material(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    best_phrase(&lower, MATERIALS).map(title_case)
}

fn previous_number(text: &str, before: usize) -> Option<f64> {
    let prefix = text.get(..before)?.trim_end();
    let chunk = prefix.split_whitespace().next_back()?;
    parse_number(chunk)
}

fn previous_dimension(text: &str, before: usize, unit: &str) -> Option<String> {
    let prefix = text.get(..before)?.trim_end();
    let mut parts = prefix.split_whitespace().rev();
    let last = parts.next()?;

    if last.contains('x') || last.contains('×') {
        let clean = last.replace('×', "x");
        if clean.chars().all(|c| c.is_ascii_digit() || c == 'x' || c == '.') {
            let parts: Vec<&str> = clean.split('x').collect();
            if parts.len() > 1 {
                if let Some(formatted) = parts
                    .iter()
                    .map(|part| parse_number(part).map(format_number))
                    .collect::<Option<Vec<_>>>()
                {
                    return Some(format!("{} {unit}", formatted.join(" x ")));
                }
            }
            return Some(format!("{clean} {unit}"));
        }
    }
    if let Some(value) = parse_number(last) {
        if let Some(separator) = parts.next() {
            if separator == "x" || separator == "×" {
                if let Some(first) = parts.next().and_then(parse_number) {
                    return Some(format!(
                        "{} x {} {unit}",
                        format_number(first),
                        format_number(value)
                    ));
                }
            }
        }
        return Some(format!("{} {unit}", format_number(value)));
    }
    None
}

fn set_if_absent(map: &mut BTreeMap<String, String>, key: &str, value: String) {
    if !map.contains_key(key) && !value.trim().is_empty() {
        map.insert(key.to_string(), value);
    }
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

    for (label, cues, max_words) in [
        ("Merek", &["merek", "brand"][..], 2),
        ("Model", &["model", "tipe", "type"][..], 2),
        (
            "Nomor seri",
            &["nomor seri", "no. seri", "no seri", "serial number"][..],
            4,
        ),
        ("Ukuran", &["ukuran", "size"][..], 5),
        ("Berat", &["berat", "weight"][..], 2),
        ("Kapasitas", &["kapasitas", "capacity"][..], 2),
        ("Daya", &["daya"][..], 2),
        ("Tegangan", &["tegangan", "voltage"][..], 2),
        ("Arus", &["arus", "current"][..], 2),
        ("Dosis", &["dosis", "dosage"][..], 4),
        ("Rasa", &["rasa", "flavor", "flavour"][..], 2),
        ("Varian", &["varian", "variant"][..], 2),
        (
            "Kode produksi",
            &["kode produksi", "kode batch", "batch", "nomor lot", "no lot"][..],
            3,
        ),
        (
            "Nomor polisi",
            &["nomor polisi", "nopol", "plat nomor"][..],
            3,
        ),
        (
            "Nomor rangka",
            &["nomor rangka", "no rangka", "no. rangka"][..],
            3,
        ),
    ] {
        if let Some(value) = cues
            .iter()
            .find_map(|cue| value_after(text, cue, max_words))
        {
            out.insert(label.into(), value);
        }
    }

    // Dimensions and electrical ratings are common enough to detect without a
    // cue word: `20x30 cm`, `450 watt`, `10.000 mAh`, `220 volt`.
    for token in tokenize(text) {
        let lower_token = token.lower.as_str();
        if lower_token == "cm" || lower_token == "mm" {
            if !out.contains_key("Ukuran") {
                if let Some(value) = previous_dimension(text, token.start, lower_token) {
                    out.insert("Ukuran".into(), value);
                }
            }
        }
        if lower_token == "watt" || lower_token == "w" {
            if let Some(previous) = previous_number(text, token.start) {
                set_if_absent(
                    &mut out,
                    "Daya",
                    format!("{} watt", format_number(previous)),
                );
            }
        }
        if lower_token == "mah" {
            if let Some(previous) = previous_number(text, token.start) {
                set_if_absent(
                    &mut out,
                    "Kapasitas",
                    format!("{} mAh", format_number(previous)),
                );
            }
        }
        if lower_token == "volt" || lower_token == "v" {
            if let Some(previous) = previous_number(text, token.start) {
                set_if_absent(
                    &mut out,
                    "Tegangan",
                    format!("{} volt", format_number(previous)),
                );
            }
        }

        if let Some((value, unit)) = split_number_unit(token.raw) {
            match unit.to_lowercase().as_str() {
                "mah" => set_if_absent(
                    &mut out,
                    "Kapasitas",
                    format!("{} mAh", format_number(value)),
                ),
                "w" | "watt" => set_if_absent(
                    &mut out,
                    "Daya",
                    format!("{} watt", format_number(value)),
                ),
                "v" | "volt" => set_if_absent(
                    &mut out,
                    "Tegangan",
                    format!("{} volt", format_number(value)),
                ),
                _ => {}
            }
        }
    }

    out.retain(|_, value| !value.trim().is_empty());
    out
}

/// A compact `N x M unit` package pattern, kept as an attribute so the main
/// quantity stays easy to read. Supports `2 x 500 ml`, `2x500ml` and
/// `3 × 1 liter`.
pub fn package_pattern(text: &str) -> Option<String> {
    let tokens = tokenize(text);

    for token in &tokens {
        if let Some((packages, contents, unit)) = split_compact_package(token.raw) {
            return Some(format!(
                "{} x {} {}",
                format_number(packages),
                format_number(contents),
                unit.to_lowercase()
            ));
        }
    }

    for (index, token) in tokens.iter().enumerate() {
        // `3 × 1 liter` and `3×1liter` split the separator into punctuation or
        // lose it, so also inspect the raw gap between two number tokens.
        if index > 0 {
            let previous = &tokens[index - 1];
            let gap = text
                .get(previous.end..token.start)
                .unwrap_or("")
                .trim();
            if gap == "x" || gap == "X" || gap == "×" {
                if let Some(packages) = parse_number(previous.raw) {
                    if let Some((contents, unit)) = split_number_unit(token.raw) {
                        return Some(format!(
                            "{} x {} {}",
                            format_number(packages),
                            format_number(contents),
                            unit.to_lowercase()
                        ));
                    }
                    if let Some(contents) = parse_number(token.raw) {
                        if let Some(unit) = tokens
                            .get(index + 1)
                            .and_then(|next| canonical_unit(next.raw))
                        {
                            return Some(format!(
                                "{} x {} {unit}",
                                format_number(packages),
                                format_number(contents)
                            ));
                        }
                    }
                }
            }
        }

        if !(token.lower == "x" || token.lower == "×") || index == 0 {
            continue;
        }
        let Some(packages) = parse_number(tokens[index - 1].raw) else {
            continue;
        };
        let Some(next) = tokens.get(index + 1) else {
            continue;
        };
        if let Some((contents, unit)) = split_number_unit(next.raw) {
            return Some(format!(
                "{} x {} {}",
                format_number(packages),
                format_number(contents),
                unit.to_lowercase()
            ));
        }
        let Some(contents) = parse_number(next.raw) else {
            continue;
        };
        let Some(unit_token) = tokens.get(index + 2) else {
            continue;
        };
        let Some(unit) = canonical_unit(unit_token.raw) else {
            continue;
        };
        return Some(format!(
            "{} x {} {}",
            format_number(packages),
            format_number(contents),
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
        assert_eq!(canonical_unit("sdm"), Some("sdm"));
        assert_eq!(canonical_unit("helai"), Some("helai"));
        assert_eq!(canonical_unit("program"), None);
    }

    #[test]
    fn categories_are_scored_not_guessed() {
        assert_eq!(
            category("Susu UHT", "2 liter di kulkas").as_deref(),
            Some("Makanan")
        );
        assert_eq!(
            category("Kabel HDMI", "2 meter").as_deref(),
            Some("Elektronik")
        );
        assert_eq!(
            category("Vitamin C", "isi 30 tablet").as_deref(),
            Some("Obat & Kesehatan")
        );
        assert_eq!(category("Benda aneh", "tidak jelas"), None);
    }

    #[test]
    fn specific_category_phrases_beat_generic_ones() {
        assert_eq!(category("Sabun wajah", "").as_deref(), Some("Kosmetik"));
        assert_eq!(category("Masker wajah", "").as_deref(), Some("Kebersihan"));
        assert_eq!(
            category("Makanan kucing", "").as_deref(),
            Some("Hewan Peliharaan")
        );
        assert_eq!(
            category("Air fryer", "").as_deref(),
            Some("Alat Rumah Tangga")
        );
        assert_eq!(
            category("Air mineral", "").as_deref(),
            Some("Minuman")
        );
    }

    #[test]
    fn locations_prefer_specific_places() {
        assert_eq!(
            storage_location("disimpan di lemari obat").as_deref(),
            Some("Kotak obat")
        );
        assert_eq!(storage_location("di kulkas").as_deref(), Some("Kulkas"));
        assert_eq!(
            storage_location("di laci meja kerja").as_deref(),
            Some("Ruang kerja")
        );
        assert_eq!(storage_location("di meja").as_deref(), Some("Meja"));
        assert_eq!(storage_location("entah di mana"), None);
    }

    #[test]
    fn location_negation_is_respected() {
        assert_eq!(storage_location("bukan di kulkas"), None);
        assert_eq!(storage_location("jangan taruh di lemari"), None);
        assert_eq!(
            storage_location("di luar kulkas").as_deref(),
            Some("Luar kulkas")
        );
    }

    #[test]
    fn conditions_are_ordered_by_strength() {
        assert_eq!(condition("kemasan tersegel").as_deref(), Some("Tersegel"));
        assert_eq!(condition("sudah dibuka").as_deref(), Some("Sudah dibuka"));
        assert_eq!(condition("barang bekas").as_deref(), Some("Bekas"));
        assert_eq!(condition("kondisi mulus").as_deref(), Some("Mulus"));
        assert_eq!(condition("baru dibuka").as_deref(), Some("Sudah dibuka"));
        assert_eq!(condition("segel sudah dibuka").as_deref(), Some("Sudah dibuka"));
        assert_eq!(condition("kemasan belum dibuka").as_deref(), Some("Tersegel"));
    }

    #[test]
    fn condition_ignores_quantities_and_negation() {
        assert_eq!(condition("satu setengah liter"), None);
        assert_eq!(condition("tidak rusak"), None);
        assert_eq!(condition("tidak berfungsi").as_deref(), Some("Rusak"));
        assert_eq!(condition("kemasan setengah isi").as_deref(), Some("Setengah isi"));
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
    fn attributes_extract_compact_ratings_and_dimensions() {
        let out = attributes("Power bank 10000mAh, adaptor 65w, baterai 12v");
        assert_eq!(out.get("Kapasitas").map(String::as_str), Some("10.000 mAh"));
        assert_eq!(out.get("Daya").map(String::as_str), Some("65 watt"));
        assert_eq!(out.get("Tegangan").map(String::as_str), Some("12 volt"));
        let out = attributes("Kotak 20 x 30 cm, tebal 5 mm");
        assert_eq!(out.get("Ukuran").map(String::as_str), Some("20 x 30 cm"));
    }

    #[test]
    fn packaging_pattern_is_not_the_main_quantity() {
        assert_eq!(package_pattern("2 x 500 ml").as_deref(), Some("2 x 500 ml"));
        assert_eq!(package_pattern("2x500ml").as_deref(), Some("2 x 500 ml"));
        assert_eq!(
            package_pattern("3 × 1 liter").as_deref(),
            Some("3 x 1 liter")
        );
    }
    #[test]
    fn categories_cover_common_household_ambiguities() {
        assert_eq!(category("Sarung tangan", "").as_deref(), Some("Pakaian & Aksesori"));
        assert_eq!(
            category("Minyak kayu putih", "").as_deref(),
            Some("Obat & Kesehatan")
        );
        assert_eq!(category("Laptop bekas", "").as_deref(), Some("Elektronik"));
        assert_eq!(category("Beras pandan", "").as_deref(), Some("Makanan"));
    }

    #[test]
    fn locations_cover_rooms_and_containers() {
        assert_eq!(storage_location("di kamar tidur").as_deref(), Some("Kamar tidur"));
        assert_eq!(storage_location("di cool box").as_deref(), Some("Freezer"));
        assert_eq!(storage_location("di saku").as_deref(), Some("Saku"));
        assert_eq!(storage_location("di ruang tamu").as_deref(), Some("Ruang tamu"));
    }

    #[test]
    fn condition_understands_damage_and_refuses_claims_of_absence() {
        assert_eq!(condition("besi berkarat").as_deref(), Some("Berkarat"));
        assert_eq!(condition("bodi penyok").as_deref(), Some("Penyok"));
        assert_eq!(condition("kemasan bocor").as_deref(), Some("Bocor"));
        assert_eq!(condition("kabel sobek").as_deref(), Some("Sobek"));
        assert_eq!(condition("anti karat"), None);
        assert_eq!(condition("tidak bocor"), None);
        assert_eq!(condition("tidak berfungsi").as_deref(), Some("Rusak"));
    }

    #[test]
    fn colors_and_materials_prefer_compound_names() {
        let out = attributes("warna merah muda, bahan stainless steel");
        assert_eq!(out.get("Warna").map(String::as_str), Some("Merah Muda"));
        assert_eq!(out.get("Bahan").map(String::as_str), Some("Stainless Steel"));
    }

    #[test]
    fn dimensions_are_normalized_and_serial_numbers_kept() {
        let out = attributes("kotak 20x30 cm, nomor seri ABC-123");
        assert_eq!(out.get("Ukuran").map(String::as_str), Some("20 x 30 cm"));
        assert_eq!(out.get("Nomor seri").map(String::as_str), Some("ABC-123"));
        let out = attributes("ukuran 20 x 30 cm");
        assert_eq!(out.get("Ukuran").map(String::as_str), Some("20 x 30 cm"));
    }

    #[test]
    fn attribute_values_stop_before_other_fields() {
        let out = attributes("batch A123 kedaluwarsa 12 Desember 2026");
        assert_eq!(out.get("Kode produksi").map(String::as_str), Some("A123"));
        let out = attributes("merek Samsung garansi 12 Desember 2027");
        assert_eq!(out.get("Merek").map(String::as_str), Some("Samsung"));
    }

}
