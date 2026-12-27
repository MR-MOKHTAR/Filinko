import { GB, MB } from "./config.ts";

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const trim = (value: number, digits: number): string => String(Number(value.toFixed(digits)));

export function formatSize(bytes: number): string {
  if (bytes >= GB) return `${trim(bytes / GB, 2)} گیگابایت`;
  if (bytes >= MB) return `${trim(bytes / MB, 1)} مگابایت`;
  return `${Math.ceil(bytes / 1024)} کیلوبایت`;
}

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;

export function formatDuration(secs: number): string {
  const parts: string[] = [];
  const days = Math.floor(secs / DAY);
  const hours = Math.floor((secs % DAY) / HOUR);
  const minutes = Math.round((secs % HOUR) / MINUTE);
  if (days) parts.push(`${days} روز`);
  if (hours) parts.push(`${hours} ساعت`);
  if (minutes) parts.push(`${minutes} دقیقه`);
  return parts.join(" و ") || "کمتر از یک دقیقه";
}

const UNITS: [RegExp, number][] = [
  [/^(m|min|mins|minutes?|دقیقه)$/, MINUTE],
  [/^(h|hours?|ساعت)$/, HOUR],
  [/^(d|days?|روز)$/, DAY],
  [/^(w|weeks?|هفته)$/, 7 * DAY],
];

export function toLatinDigits(text: string): string {
  return text
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660));
}

/** One spelling for what people type in several ways, so that a search finds it. */
export function foldText(text: string): string {
  return toLatinDigits(text)
    .toLowerCase()
    .replace(/[يى]/g, "ی")
    .replaceAll("ك", "ک")
    .replace(/[أإآ]/g, "ا")
    .replaceAll("ة", "ه")
    .replace(/[\u064b-\u0652\u0640\u200e\u200f]/g, "")
    .replace(/[\s\u200c_.-]+/g, " ")
    .trim();
}

const PLAYABLE = /^(video\/(mp4|webm|ogg)|audio\/(mpeg|mp4|ogg|aac|flac|wav|webm))$/;
const OTHER_NAMES: Record<string, string> = {
  "audio/mp3": "audio/mpeg",
  "audio/m4a": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/x-flac": "audio/flac",
  "audio/x-wav": "audio/wav",
  "video/quicktime": "video/mp4",
};
const BY_EXTENSION: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm",
  mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", aac: "audio/aac", flac: "audio/flac", wav: "audio/wav",
};

/** The type to play a file as in the browser, or null when browsers can't be expected to play it. */
export function playableType(name: string, mime: string): string | null {
  const type = mime === "application/octet-stream" ? BY_EXTENSION[name.split(".").at(-1)!.toLowerCase()] : (OTHER_NAMES[mime] ?? mime);
  return type && PLAYABLE.test(type) ? type : null;
}

/** "3h", "90 دقیقه", "۲ روز و ۶ ساعت". A bare number means hours. Null when not understood. */
export function parseDuration(input: string): number | null {
  const text = toLatinDigits(input).toLowerCase().replaceAll("ي", "ی").replace(/[\u200c\u200f\u200e]/g, "").trim();
  if (/^\d+(\.\d+)?$/.test(text)) return check(Number(text) * HOUR);
  let total = 0;
  const rest = text.replace(/(\d+(?:\.\d+)?)\s*([a-zآ-ی]+)/g, (whole, amount: string, unit: string) => {
    const size = UNITS.find(([pattern]) => pattern.test(unit))?.[1];
    if (!size) return whole;
    total += Number(amount) * size;
    return "";
  });
  return /^[\s,،]*(و[\s,،]*)*$/.test(rest) ? check(total) : null;
}

function check(secs: number): number | null {
  const rounded = Math.round(secs);
  return rounded >= MINUTE && rounded <= 365 * DAY ? rounded : null;
}

/** Keeps a name usable in a header and on every system the file is saved to. */
export function cleanFileName(name: string | undefined, fallback: string): string {
  const cleaned = (name ?? "")
    .toWellFormed()
    // control characters, path separators, and invisible marks that can disguise an extension
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[/\\:*?"<>|]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!cleaned) return fallback;
  if (cleaned.length <= 150) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const extension = dot > 0 && cleaned.length - dot <= 12 ? cleaned.slice(dot) : "";
  return cleaned.slice(0, 150 - extension.length).toWellFormed() + extension;
}
