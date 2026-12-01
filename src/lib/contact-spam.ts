import type { NextRequest } from "next/server";

const RATE_LIMIT_MAX = 8;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

type RateBucket = number[];

const rateBuckets = new Map<string, RateBucket>();

export type ContactSpamInput = {
  name: string;
  email?: string | null;
  phone?: string | null;
  message: string;
  requestType?: "contact" | "callback";
  /** Honeypot — must stay empty. Avoid common autofill names like website/company. */
  hs_hp_field?: string | null;
  website?: string | null;
  company?: string | null;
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

/** Only flag clear random blobs like "GzcWTyIpsDGdpnFiAcROBy". */
function looksLikeRandomToken(token: string): boolean {
  const cleaned = token.replace(/[^a-z]/gi, "");
  if (cleaned.length < 12) return false;

  const hasMixedCase = /[a-z]/.test(token) && /[A-Z]/.test(token);
  if (hasMixedCase && !/\s/.test(token) && cleaned.length >= 14) {
    return true;
  }

  if (cleaned.length >= 14 && vowelRatio(cleaned) < 0.18) {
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

  // Only block when every substantial part looks like a random blob.
  const substantial = parts.filter((part) => part.length >= 6);
  if (!substantial.length) return false;

  return substantial.every((part) => looksLikeRandomToken(part) || vowelRatio(part) < 0.12);
}

function messageLooksGibberish(
  message: string,
  requestType: "contact" | "callback",
): boolean {
  const trimmed = message.trim();
  if (!trimmed) return true;

  // Callback messages are composed templates; skip deep checks.
  if (requestType === "callback") return false;

  // Single long random token with no spaces (classic bot payload).
  if (!/\s/.test(trimmed) && looksLikeRandomToken(trimmed)) {
    return true;
  }

  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 3) {
    const randomWords = words.filter((w) => looksLikeRandomToken(w));
    if (randomWords.length >= words.length * 0.75) {
      return true;
    }
  }

  return false;
}

function phoneLooksInvalid(phone: string | null | undefined): boolean {
  if (!phone?.trim()) return false;
  const value = phone.trim();
  const digits = value.replace(/\D/g, "");

  // Letters-only junk phones like "CdRzIsqokPwBTPvo"
  if (/[a-z]/i.test(value) && digits.length < 7) {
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

  if (
    input.hs_hp_field?.trim() ||
    input.website?.trim() ||
    input.company?.trim()
  ) {
    return { spam: true, reason: "honeypot" };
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
