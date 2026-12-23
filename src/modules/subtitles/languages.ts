import type { ExistingSubtitle, SubtitleWish } from "./types";

export interface SubtitleLanguage {
  readonly code: string;
  readonly name: string;
}

/** ISO 639-1 code, ISO 639-2 codes (terminology/bibliographic) and English name. */
const ISO_639 = [
  "aa aar Afar",
  "ab abk Abkhazian",
  "ae ave Avestan",
  "af afr Afrikaans",
  "ak aka Akan",
  "am amh Amharic",
  "an arg Aragonese",
  "ar ara Arabic",
  "as asm Assamese",
  "av ava Avaric",
  "ay aym Aymara",
  "az aze Azerbaijani",
  "ba bak Bashkir",
  "be bel Belarusian",
  "bg bul Bulgarian",
  "bh bih Bihari",
  "bi bis Bislama",
  "bm bam Bambara",
  "bn ben Bengali",
  "bo bod/tib Tibetan",
  "br bre Breton",
  "bs bos Bosnian",
  "ca cat Catalan",
  "ce che Chechen",
  "ch cha Chamorro",
  "co cos Corsican",
  "cr cre Cree",
  "cs ces/cze Czech",
  "cu chu Church Slavic",
  "cv chv Chuvash",
  "cy cym/wel Welsh",
  "da dan Danish",
  "de deu/ger German",
  "dv div Divehi",
  "dz dzo Dzongkha",
  "ee ewe Ewe",
  "el ell/gre Greek",
  "en eng English",
  "eo epo Esperanto",
  "es spa Spanish",
  "et est Estonian",
  "eu eus/baq Basque",
  "fa fas/per Persian",
  "ff ful Fulah",
  "fi fin Finnish",
  "fj fij Fijian",
  "fo fao Faroese",
  "fr fra/fre French",
  "fy fry Western Frisian",
  "ga gle Irish",
  "gd gla Scottish Gaelic",
  "gl glg Galician",
  "gn grn Guarani",
  "gu guj Gujarati",
  "gv glv Manx",
  "ha hau Hausa",
  "he heb Hebrew",
  "hi hin Hindi",
  "ho hmo Hiri Motu",
  "hr hrv Croatian",
  "ht hat Haitian Creole",
  "hu hun Hungarian",
  "hy hye/arm Armenian",
  "hz her Herero",
  "ia ina Interlingua",
  "id ind Indonesian",
  "ie ile Interlingue",
  "ig ibo Igbo",
  "ii iii Sichuan Yi",
  "ik ipk Inupiaq",
  "io ido Ido",
  "is isl/ice Icelandic",
  "it ita Italian",
  "iu iku Inuktitut",
  "ja jpn Japanese",
  "jv jav Javanese",
  "ka kat/geo Georgian",
  "kg kon Kongo",
  "ki kik Kikuyu",
  "kj kua Kuanyama",
  "kk kaz Kazakh",
  "kl kal Kalaallisut",
  "km khm Khmer",
  "kn kan Kannada",
  "ko kor Korean",
  "kr kau Kanuri",
  "ks kas Kashmiri",
  "ku kur Kurdish",
  "kv kom Komi",
  "kw cor Cornish",
  "ky kir Kyrgyz",
  "la lat Latin",
  "lb ltz Luxembourgish",
  "lg lug Ganda",
  "li lim Limburgish",
  "ln lin Lingala",
  "lo lao Lao",
  "lt lit Lithuanian",
  "lu lub Luba-Katanga",
  "lv lav Latvian",
  "mg mlg Malagasy",
  "mh mah Marshallese",
  "mi mri/mao Maori",
  "mk mkd/mac Macedonian",
  "ml mal Malayalam",
  "mn mon Mongolian",
  "mr mar Marathi",
  "ms msa/may Malay",
  "mt mlt Maltese",
  "my mya/bur Burmese",
  "na nau Nauru",
  "nb nob Norwegian Bokmal",
  "nd nde North Ndebele",
  "ne nep Nepali",
  "ng ndo Ndonga",
  "nl nld/dut Dutch",
  "nn nno Norwegian Nynorsk",
  "no nor Norwegian",
  "nr nbl South Ndebele",
  "nv nav Navajo",
  "ny nya Chichewa",
  "oc oci Occitan",
  "oj oji Ojibwa",
  "om orm Oromo",
  "or ori Odia",
  "os oss Ossetian",
  "pa pan Punjabi",
  "pi pli Pali",
  "pl pol Polish",
  "ps pus Pashto",
  "pt por Portuguese",
  "qu que Quechua",
  "rm roh Romansh",
  "rn run Rundi",
  "ro ron/rum Romanian",
  "ru rus Russian",
  "rw kin Kinyarwanda",
  "sa san Sanskrit",
  "sc srd Sardinian",
  "sd snd Sindhi",
  "se sme Northern Sami",
  "sg sag Sango",
  "si sin Sinhala",
  "sk slk/slo Slovak",
  "sl slv Slovenian",
  "sm smo Samoan",
  "sn sna Shona",
  "so som Somali",
  "sq sqi/alb Albanian",
  "sr srp Serbian",
  "ss ssw Swati",
  "st sot Southern Sotho",
  "su sun Sundanese",
  "sv swe Swedish",
  "sw swa Swahili",
  "ta tam Tamil",
  "te tel Telugu",
  "tg tgk Tajik",
  "th tha Thai",
  "ti tir Tigrinya",
  "tk tuk Turkmen",
  "tl tgl Tagalog",
  "tn tsn Tswana",
  "to ton Tonga",
  "tr tur Turkish",
  "ts tso Tsonga",
  "tt tat Tatar",
  "tw twi Twi",
  "ty tah Tahitian",
  "ug uig Uyghur",
  "uk ukr Ukrainian",
  "ur urd Urdu",
  "uz uzb Uzbek",
  "ve ven Venda",
  "vi vie Vietnamese",
  "vo vol Volapuk",
  "wa wln Walloon",
  "wo wol Wolof",
  "xh xho Xhosa",
  "yi yid Yiddish",
  "yo yor Yoruba",
  "za zha Zhuang",
  "zh zho/chi Chinese",
  "zu zul Zulu",
];

/** Languages with regional codes of their own. */
const REGIONAL: readonly SubtitleLanguage[] = [
  { code: "pt-br", name: "Portuguese (Brazil)" },
  { code: "pt-pt", name: "Portuguese (Portugal)" },
  { code: "zh-cn", name: "Chinese (simplified)" },
  { code: "zh-tw", name: "Chinese (traditional)" },
];

const aliases = new Map<string, string>();
const names = new Map<string, string>();
for (const entry of ISO_639) {
  const [code = "", threeLetter = "", ...name] = entry.split(" ");
  names.set(code, name.join(" "));
  for (const alias of [code, ...threeLetter.split("/")]) {
    aliases.set(alias, code);
  }
}
for (const { code, name } of REGIONAL) {
  names.set(code, name);
}

/** The provider takes these only with a region; untagged files still use them. */
const REGION_REQUIRED = new Set(["pt", "zh"]);

/** The languages that can be wanted. */
export const SUBTITLE_LANGUAGES: readonly SubtitleLanguage[] = [...names]
  .filter(([code]) => !REGION_REQUIRED.has(code))
  .map(([code, name]) => ({ code, name }))
  .toSorted((left, right) => left.name.localeCompare(right.name, "en"));

export function isSubtitleLanguage(code: string): boolean {
  return names.has(code) && !REGION_REQUIRED.has(code);
}

/** English names as written in file names: lower case, words apart by one space. */
const byName = new Map<string, string>([["brazilian portuguese", "pt-br"]]);
for (const [code, name] of names) {
  byName.set(name.toLowerCase().replaceAll(/[()]/gu, "").replaceAll("-", " "), code);
}

export function toLanguageCodeByName(name: string): string | null {
  return byName.get(name.toLowerCase()) ?? null;
}

const CHINESE_SCRIPTS: Readonly<Record<string, string>> = { hans: "zh-cn", hant: "zh-tw" };

export function languageName(code: string): string | null {
  return names.get(code) ?? null;
}

/**
 * Reads an ISO 639 code or a BCP 47 tag; null when it names no known language.
 * The region is kept for Portuguese and Chinese only, including regions that
 * are not supported codes, so they never count as one that is.
 */
export function toLanguageCode(tag: string): string | null {
  const [primary = "", ...subtags] = tag.trim().toLowerCase().split("-");
  const base = aliases.get(primary);
  if (base === undefined || !subtags.every((part) => /^(?:[a-z]{2}|[a-z]{4}|\d{3})$/u.test(part))) {
    return null;
  }
  if (base === "zh") {
    const script = subtags.find((part) => part.length === 4);
    const code = script === undefined ? undefined : CHINESE_SCRIPTS[script];
    if (code !== undefined) {
      return code;
    }
  }
  const region = subtags.find((part) => part.length !== 4);
  return region !== undefined && (base === "pt" || base === "zh") ? `${base}-${region}` : base;
}

/** A regional wish accepts its region or the untagged language; a base wish accepts any region. */
export function languageMeets(language: string, wanted: string): boolean {
  if (language === wanted) {
    return true;
  }
  return wanted.includes("-")
    ? language === wanted.split("-")[0]
    : language.split("-")[0] === wanted;
}

export function meetsWish(existing: ExistingSubtitle, wish: SubtitleWish): boolean {
  if (existing.language === null || !languageMeets(existing.language, wish.language)) {
    return false;
  }
  return wish.variant === "normal"
    ? existing.variant !== "forced"
    : existing.variant === wish.variant;
}
