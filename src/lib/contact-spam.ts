import type { NextRequest } from "next/server";

const MIN_SUBMIT_MS = 3_000;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

type RateBucket = number[];

const rateBuckets = new Map<string, RateBucket>();

export type ContactSpamInput = {
  name: string;
  email?: string | null;
  phone?: string | null;
  message: string;
  requestType?: "contact" | "callback";
  website?: string | null;
  company?: string | null;
  formStartedAt?: number | null;
};

export type SpamCheckResult =
  | { spam: false }
  | { spam: true; reason: string };

function vowelRatio(word: string): number {
  const letters = word.replace(/[^a-z]/gi, "");
  if (!letters.length) return 0;
  const vowels = (letters.match(/[aeiou]/gi) ?? []).length;
  return vowels / letters.length;
}

function looksLikeRandomToken(token: string): boolean {
  const cleaned = token.replace(/[^a-z]/gi, "");
  if (cleaned.length < 8) return false;

  // Long mixed-case runs without spaces are typical of bots.
  const hasMixedCase = /[a-z]/.test(token) && /[A-Z]/.test(token);
  if (hasMixedCase && !/\s/.test(token) && cleaned.length >= 12) {
    return true;
  }

  // Very low vowel density on longer tokens (e.g. "GzcWTyIpsDGdpnFiAcROBy").
  if (cleaned.length >= 10 && vowelRatio(cleaned) < 0.2) {
    return true;
  }

  // Long consonant clusters without a vowel break.
  if (/[bcdfghjklmnpqrstvwxyz]{5,}/i.test(cleaned)) {
    return true;
  }

  return false;
}

function nameLooksGibberish(name: string): boolean {
  const parts = name
    .trim()
    .split(/\s+/)
    .map((p) => p.replace(/[^a-z]/gi, ""))
    .filter(Boolean);

  if (!parts.length) return true;

  const suspicious = parts.filter((part) => {
    if (part.length < 3) return false;
    if (looksLikeRandomToken(part)) return true;
    // Short "words" with almost no vowels: "Xlevxhx", "Qvwqq"
    if (part.length >= 5 && vowelRatio(part) < 0.25) return true;
    return false;
  });

  return suspicious.length >= Math.ceil(parts.length / 2);
}

function messageLooksGibberish(
  message: string,
  requestType: "contact" | "callback",
): boolean {
  const trimmed = message.trim();
  if (!trimmed) return true;

  // Callback messages are server-composed templates; skip deep checks.
  if (requestType === "callback") return false;

  const words = trimmed.split(/\s+/).filter(Boolean);

  if (words.length < 2 && trimmed.length < 40) {
    return true;
  }

  if (words.length === 1 && looksLikeRandomToken(words[0]!)) {
    return true;
  }

  // Mostly random tokens with no real phrasing.
  const randomWords = words.filter((w) => looksLikeRandomToken(w));
  if (words.length >= 2 && randomWords.length >= words.length * 0.6) {
    return true;
  }

  // No spaces and long alphanumeric blob.
  if (!/\s/.test(trimmed) && trimmed.length >= 16 && /[a-z]/i.test(trimmed)) {
    return true;
  }

  return false;
}

function phoneLooksInvalid(phone: string | null | undefined): boolean {
  if (!phone?.trim()) return false;
  const value = phone.trim();
  const digits = value.replace(/\D/g, "");

  // Letters-only "phones" like "CdRzIsqokPwBTPvo"
  if (/[a-z]/i.test(value) && digits.length < 7) {
    return true;
  }

  if (digits.length > 0 && digits.length < 7) {
    return true;
  }

  return false;
}

function pruneBucket(timestamps: number[], now: number): number[] {
  return timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
}

export function getClientIp(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }

  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  return "unknown";
}

export function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const existing = pruneBucket(rateBuckets.get(ip) ?? [], now);

  if (existing.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(ip, existing);
    return true;
  }

  existing.push(now);
  rateBuckets.set(ip, existing);
  return false;
}

export function checkContactSpam(input: ContactSpamInput): SpamCheckResult {
  const requestType = input.requestType ?? "contact";

  if (input.website?.trim() || input.company?.trim()) {
    return { spam: true, reason: "honeypot" };
  }

  if (
    typeof input.formStartedAt !== "number" ||
    !Number.isFinite(input.formStartedAt) ||
    Date.now() - input.formStartedAt < MIN_SUBMIT_MS
  ) {
    return { spam: true, reason: "too_fast_or_missing_timing" };
  }

  if (nameLooksGibberish(input.name)) {
    return { spam: true, reason: "gibberish_name" };
  }

  if (messageLooksGibberish(input.message, requestType)) {
    return { spam: true, reason: "gibberish_message" };
  }

  if (phoneLooksInvalid(input.phone)) {
    return { spam: true, reason: "invalid_phone" };
  }

  return { spam: false };
}
