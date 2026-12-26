import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { field, stringField } from "./generation.ts";

const MAX_TIMESTAMP_MS = 8.64e15;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

const USAGE_LIMIT_CODE_RE =
  /^(?:usage[_-]?limit(?:_reached|exceeded)?|rate[_-]?limit(?:_exceeded|_error)?|too_many_requests|quota_exceeded)$/i;
const USAGE_LIMIT_MESSAGE_RE =
  /\b(?:usage[_\s-]limit(?:_reached| exceeded)?|rate[_\s-]limit(?:_exceeded|_error| reached)?|too many requests|quota exceeded|out of (?:its|your) allowance|retry-after-ms=\d+)\b/i;
const HTTP_429_RE = /(?:^429\b|(?:status|http|code|error)\s*[:=(]?\s*429\b)/i;
const PERMANENT_BILLING_RE =
  /\b(?:credit balance is too low|insufficient[_\s-]credits|billing[_\s-]hard[_\s-]limit|add credits|payment required)\b/i;

const RETRY_AFTER_MS_RE = /\bretry[-_\s]?after[-_\s]?ms\s*[=:]\s*(\d+)\b/i;
const RELATIVE_DURATION_RE =
  /(?:\b(?:reset|retry)\s+(?:after|in)|\btry again in|\bavailable in|\bwait)\s+(?:(\d+)\s*(?:d|day|days)\s*)?(?:(\d+)\s*(?:h|hr|hrs|hour|hours)\s*)?(?:(\d+)\s*(?:m|min|mins|minute|minutes)\s*)?(?:(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b)?/i;
const RETRY_AFTER_SEC_RE = /\bretry-after\s*[:=]\s*(\d+)\b/i;
const ISO_RESET_RE =
  /(?:resets?(?:\s+at|\s*[:=])|available(?:\s+at)?|not asked again before|before|until|try again at|retry at)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i;
const OFFSET_CLOCK_RE =
  /(?:resets?(?:\s+at|\s*[:=])|available(?:\s+at)?|not asked again before|before|until|try again at|retry at)\s+(?:(\d{4})-(\d{2})-(\d{2})[T\s]+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(UTC|GMT)([+-]\d{1,2}(?::?\d{2})?)?\b/i;
const OFFSET_RE = /^([+-])(\d{1,2})(?::?(\d{2}))?$/;
const CODEX_RESET_TEXT_RE =
  /[Tt]ry again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) ([AP]M)\./;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function validFutureIso(ms: number, nowMs: number): string | null {
  return Number.isFinite(ms) && ms > nowMs && ms < MAX_TIMESTAMP_MS
    ? DateTime.formatIso(DateTime.makeUnsafe(ms))
    : null;
}

function parseUtcOffsetMinutes(raw: string | undefined): number | null {
  if (raw === undefined) return 0;
  const match = OFFSET_RE.exec(raw);
  if (!match) return null;
  const [, sign, hourText, minuteText] = match;
  const hours = Number(hourText);
  const minutes = Number(minuteText ?? 0);
  if (minutes >= 60) return null;
  const total = hours * 60 + minutes;
  const signed = sign === "-" ? -total : total;
  return signed >= -720 && signed <= 840 ? signed : null;
}

function parseOffsetClockReset(message: string, nowMs: number): string | null {
  const match = OFFSET_CLOCK_RE.exec(message);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, meridiem, , offsetText] =
    match;
  const offsetMinutes = parseUtcOffsetMinutes(offsetText);
  if (offsetMinutes === null) return null;
  let hour = Number(hourText);
  const minute = Number(minuteText);
  const second = secondText === undefined ? 0 : Number(secondText);
  if (minute > 59 || second > 59) return null;
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem.toUpperCase() === "PM" ? 12 : 0);
  } else if (hour > 23) {
    return null;
  }
  const hasExplicitDate =
    yearText !== undefined && monthText !== undefined && dayText !== undefined;
  const shiftedNow = DateTime.toPartsUtc(DateTime.makeUnsafe(nowMs + offsetMinutes * MINUTE_MS));
  const year = hasExplicitDate ? Number(yearText) : shiftedNow.year;
  const month = hasExplicitDate ? Number(monthText) : shiftedNow.month;
  const day = hasExplicitDate ? Number(dayText) : shiftedNow.day;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  let candidateMs =
    Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * MINUTE_MS;
  if (hasExplicitDate) {
    const check = DateTime.toPartsUtc(DateTime.makeUnsafe(candidateMs + offsetMinutes * MINUTE_MS));
    if (check.year !== year || check.month !== month || check.day !== day) {
      return null;
    }
  }
  // When seconds are omitted, wait until the next minute so auto-resume never fires early.
  if (secondText === undefined) candidateMs += MINUTE_MS;
  if (!hasExplicitDate && candidateMs <= nowMs) candidateMs += DAY_MS;
  return validFutureIso(candidateMs, nowMs);
}

function parseCodexClockReset(
  message: string,
  now: DateTime.Utc,
  zone: DateTime.TimeZone,
): string | null {
  const match = CODEX_RESET_TEXT_RE.exec(message);
  if (!match) return null;
  const [, month, day, year, hourText, minuteText, meridiem] = match;
  const monthIndex = month === undefined ? undefined : MONTHS.indexOf(month);
  if (monthIndex === -1) return null;
  const hourNum = Number(hourText);
  const minuteNum = Number(minuteText);
  if (hourNum < 1 || hourNum > 12 || minuteNum > 59) return null;
  const hour = (hourNum % 12) + (meridiem === "PM" ? 12 : 0);
  const today = DateTime.toParts(DateTime.setZone(now, zone));
  const resolveDay = (dayOffset: number) =>
    DateTime.makeZoned(
      {
        year: monthIndex === undefined ? today.year : Number(year),
        month: monthIndex === undefined ? today.month : monthIndex + 1,
        day: (monthIndex === undefined ? today.day : Number(day)) + dayOffset,
        hour,
        minute: minuteNum,
      },
      // Pick the later instant across DST fall-back so resume never fires early.
      { timeZone: zone, adjustForTimeZone: true, disambiguation: "later" },
    );
  const first = resolveDay(0);
  if (Option.isNone(first)) return null;
  const nowMs = DateTime.toEpochMillis(now);
  let candidateMs = DateTime.toEpochMillis(DateTime.add(first.value, { minutes: 1 }));
  if (monthIndex === undefined && candidateMs <= nowMs) {
    const nextDay = resolveDay(1);
    if (Option.isSome(nextDay)) {
      candidateMs = DateTime.toEpochMillis(DateTime.add(nextDay.value, { minutes: 1 }));
    }
  }
  return validFutureIso(candidateMs, nowMs);
}

export function isOmpUsageLimitFailure(input: {
  readonly error: unknown;
  readonly message: string;
  readonly hasResetAt?: boolean;
}): boolean {
  const code = stringField(input.error, "code");
  if (code === "cost_cap") return false;
  if (PERMANENT_BILLING_RE.test(input.message) && input.hasResetAt !== true) return false;
  if (field(input.error, "httpStatus") === 429) return true;
  if (code !== undefined && USAGE_LIMIT_CODE_RE.test(code)) return true;
  return USAGE_LIMIT_MESSAGE_RE.test(input.message) || HTTP_429_RE.test(input.message);
}

export function ompUsageLimitResetAt(input: {
  readonly state: unknown;
  readonly error: unknown;
  readonly message: string;
  readonly now: DateTime.Utc;
  readonly zone?: DateTime.TimeZone | undefined;
}): string | null {
  const nowMs = DateTime.toEpochMillis(input.now);

  // 1. Structured OMP RPC state (`get_state.usageLimit.resetsAtSec`).
  const resetsAtSec = positiveNumber(field(field(input.state, "usageLimit"), "resetsAtSec"));
  if (resetsAtSec !== undefined) {
    const iso = validFutureIso(Math.trunc(resetsAtSec * 1_000), nowMs);
    if (iso !== null) return iso;
  }

  // 2. Structured error fields (future-proofing).
  const rawResetAt = field(input.error, "resetAt");
  if (typeof rawResetAt === "string") {
    const iso = validFutureIso(Date.parse(rawResetAt), nowMs);
    if (iso !== null) return iso;
  } else {
    const numericResetAt = positiveNumber(rawResetAt);
    if (numericResetAt !== undefined) {
      const ms = numericResetAt < 1e12 ? Math.trunc(numericResetAt * 1_000) : numericResetAt;
      const iso = validFutureIso(ms, nowMs);
      if (iso !== null) return iso;
    }
  }
  const retryAfterMsField = positiveNumber(field(input.error, "retryAfterMs"));
  if (retryAfterMsField !== undefined) {
    const iso = validFutureIso(nowMs + retryAfterMsField, nowMs);
    if (iso !== null) return iso;
  }
  const retryAfterSecField =
    positiveNumber(field(input.error, "retryAfterSec")) ??
    positiveNumber(field(input.error, "retryAfter"));
  if (retryAfterSecField !== undefined) {
    const iso = validFutureIso(nowMs + retryAfterSecField * 1_000, nowMs);
    if (iso !== null) return iso;
  }

  // 3. Relative durations in the error text (timezone-independent).
  const retryMsMatch = RETRY_AFTER_MS_RE.exec(input.message);
  if (retryMsMatch) {
    const iso = validFutureIso(nowMs + Number(retryMsMatch[1]), nowMs);
    if (iso !== null) return iso;
  }
  const relativeMatch = RELATIVE_DURATION_RE.exec(input.message);
  if (relativeMatch) {
    const [, days, hours, minutes, seconds] = relativeMatch;
    if (
      days !== undefined ||
      hours !== undefined ||
      minutes !== undefined ||
      seconds !== undefined
    ) {
      const deltaMs =
        Number(days ?? 0) * DAY_MS +
        Number(hours ?? 0) * 3_600_000 +
        Number(minutes ?? 0) * MINUTE_MS +
        Math.round(Number(seconds ?? 0) * 1_000);
      if (deltaMs > 0) {
        const iso = validFutureIso(nowMs + deltaMs, nowMs);
        if (iso !== null) return iso;
      }
    }
  }
  const retrySecMatch = RETRY_AFTER_SEC_RE.exec(input.message);
  if (retrySecMatch) {
    const iso = validFutureIso(nowMs + Number(retrySecMatch[1]) * 1_000, nowMs);
    if (iso !== null) return iso;
  }

  // 4. Explicit ISO-8601 timestamp with timezone.
  const isoMatch = ISO_RESET_RE.exec(input.message);
  if (isoMatch) {
    const iso = validFutureIso(Date.parse(isoMatch[1]!), nowMs);
    if (iso !== null) return iso;
  }

  // 5. Clock time with explicit UTC/GMT offset (e.g. `not asked again before 03:19 UTC+8`).
  const offsetClockIso = parseOffsetClockReset(input.message, nowMs);
  if (offsetClockIso !== null) return offsetClockIso;

  // 6. Codex-style local clock time (`Try again at 3:37 PM.`).
  return parseCodexClockReset(input.message, input.now, input.zone ?? DateTime.zoneMakeLocal());
}

export function ompTurnFailure(input: {
  readonly state: unknown;
  readonly error: unknown;
  readonly message: string;
  readonly now: DateTime.Utc;
  readonly zone?: DateTime.TimeZone | undefined;
}) {
  const resetAt = ompUsageLimitResetAt(input);
  const usageLimit = isOmpUsageLimitFailure({
    error: input.error,
    message: input.message,
    hasResetAt: resetAt !== null,
  });
  return makeProviderFailure({
    message: input.message,
    code: stringField(input.error, "code") ?? null,
    class: usageLimit ? "usage_limit" : "provider_error",
    retryable: field(input.error, "retryable") === true || usageLimit,
    resetAt: usageLimit ? resetAt : null,
  });
}
