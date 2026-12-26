import { readProviderFailure } from "@paperclipai/shared";

/** An exhausted account with no reported reset needs an account/billing repair. */
export function isProviderQuotaActionRequired(run: { resultJson?: unknown } | null | undefined, observedAt = new Date()): boolean {
  const result = run?.resultJson;
  const failure = readProviderFailure(result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>).providerFailure : undefined);
  return failure?.category === "quota_exhausted" && !failure.retryAt
    && !parseProviderQuotaClockReset(failure.message, observedAt);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_NAMES = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const MAX_DATED_RESET_AHEAD_MS = 45 * 24 * 60 * 60_000;
const RESET_PATTERN = new RegExp(
  "(?:try again at|resets?(?:\\s+(?:at|on))?)\\s+" +
    // Optional calendar date, as in "resets Nov 12, 6pm (UTC)" for a weekly limit.
    `(?:(${MONTH_NAMES})\\b\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?,?\\s+(?:at\\s+)?)?` +
    "(\\d{1,2})(?::(\\d{2}))?\\s*(?:([ap])\\.?\\s*m\\.?)?(?![\\d:])(?:\\s*\\(([^)]+)\\)|\\s+([A-Z]{2,5}))?",
  "i",
);

/**
 * Reads a provider's "try again at 4:30 PM (America/Chicago)", "resets 2am
 * (UTC)" or "resets Nov 12, 6pm (UTC)" wording. A clock alone is the next
 * matching wall-clock instant after `now`; a calendar date is its occurrence
 * nearest `now`, which is in the past when the reset already passed. A clock
 * without a time zone is read as UTC.
 */
export function parseProviderQuotaClockReset(error: string, now: Date) {
  const match = error.match(RESET_PATTERN);
  if (!match) return null;

  const monthIndex = match[1] ? MONTHS.indexOf(match[1].slice(0, 3).toLowerCase()) : null;
  const dayOfMonth = match[2] ? Number.parseInt(match[2], 10) : null;
  const statedYear = match[3] ? Number.parseInt(match[3], 10) : null;
  if (monthIndex !== null && (monthIndex < 0 || !dayOfMonth || dayOfMonth < 1 || dayOfMonth > 31)) return null;
  const hourValue = Number.parseInt(match[4] ?? "", 10);
  const minute = Number.parseInt(match[5] ?? "0", 10);
  const meridiem = (match[6] ?? "").toLowerCase();
  if (!Number.isInteger(hourValue)) return null;
  if (
    meridiem ? hourValue < 1 || hourValue > 12 : hourValue < 0 || hourValue > 23
  )
    return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let hour = meridiem ? hourValue % 12 : hourValue;
  if (meridiem === "p") hour += 12;
  const timeZone = (match[7] ?? match[8])?.trim() || "UTC";

  try {
    const wallClock = (date: Date) =>
      Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
          timeZone,
          hourCycle: "h23",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        })
          .formatToParts(date)
          .map((part) => [part.type, part.value]),
      );
    const nowParts = wallClock(now);
    // The instant whose wall clock in `timeZone` reads this date and time.
    const instant = (year: number, month: number, day: number) => {
      const target = new Date(Date.UTC(year, month, day, hour, minute));
      // Reject dates that overflow, such as Nov 31.
      if (monthIndex !== null && target.getUTCDate() !== day) return null;
      let candidate = target;
      const targetMs = target.getTime();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const actual = wallClock(candidate);
        const actualMs = Date.UTC(
          Number(actual.year),
          Number(actual.month) - 1,
          Number(actual.day),
          Number(actual.hour),
          Number(actual.minute),
        );
        const adjustment = targetMs - actualMs;
        if (adjustment === 0) break;
        candidate = new Date(candidate.getTime() + adjustment);
      }
      return candidate;
    };
    const year = Number(nowParts.year);
    if (monthIndex !== null && dayOfMonth !== null) {
      // The occurrence of that date nearest `now`: "resets Jan 2" read on
      // Dec 30 is next year's. A date read after it passed stays in the past,
      // so a caller reading an old message sees an expired reset rather than
      // one a year away.
      const candidates = (statedYear === null ? [year - 1, year, year + 1] : [statedYear])
        .map((candidateYear) => instant(candidateYear, monthIndex, dayOfMonth))
        .filter((candidate): candidate is Date => candidate !== null);
      if (!candidates.length) return null;
      const nearest = candidates.reduce((nearest, candidate) =>
        Math.abs(candidate.getTime() - now.getTime()) < Math.abs(nearest.getTime() - now.getTime()) ? candidate : nearest);
      return nearest.getTime() > now.getTime() + MAX_DATED_RESET_AHEAD_MS ? null : nearest;
    }
    const month = Number(nowParts.month) - 1;
    const day = Number(nowParts.day);
    const sameDay = instant(year, month, day)!;
    return sameDay.getTime() > now.getTime() ? sameDay : instant(year, month, day + 1);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Fork: scoped reset-clock reading for recovery (kept across the 2026-12-24
// upstream sync). Recovery only trusts a clock that comes from the run's own
// error (or, on the ACP path, the error and stop reason) and, for `resets`,
// sits right after the quota statement. Every candidate is validated before
// one is chosen, and a clock-only reset is read relative to when the run
// failed so an elapsed reset is due now rather than tomorrow.
// ---------------------------------------------------------------------------

/** A reset this long before the failure still counts as that failure's reset. */
export const PROVIDER_QUOTA_RESET_ELAPSED_GRACE_MS = 30 * 60 * 1000;
/** On the ACP path a reset clock only counts when it sits right next to the quota statement. */
export const PROVIDER_QUOTA_RESET_WINDOW_CHARS = 120;
/**
 * `scope` is the span right after the quota statement. On the ACP path every clock must start
 * inside it; elsewhere `try again at` is read anywhere and only `resets` is tied to the span.
 */
export type ProviderQuotaResetScope = { start: number; end: number; acp: boolean };

/**
 * A timezone written after the clock without parentheses ("resets 21:30 UTC"). The pattern is
 * case-insensitive, so ordinary prose after a clock ("try again at 10:40pm or upgrade your plan")
 * is captured too; only a token written entirely in capitals is a timezone candidate. Whether it
 * is a real zone is decided later, and an unknown one makes the candidate unusable.
 */
function readBareZone(match: RegExpMatchArray): string | undefined {
  const token = match[6];
  return token !== undefined && /^[A-Z]{2,5}$/.test(token) ? token : undefined;
}

export function parseScopedProviderQuotaClockReset(
  error: string,
  now: Date,
  scope?: ProviderQuotaResetScope,
  failedAt?: Date | null,
) {
  const matches = error.matchAll(
    /\b(?:try again at|resets(?: at)?)\s+(\d{1,2})(?::(\d{2}))?(?![\d:])(?:\s*([ap])\.?\s*m\.?)?(?=(:?\d)?)(?:\s*\(([^)]+)\)|\s+([A-Z]{2,5}))?/gi,
  );
  const inScope = (candidate: RegExpMatchArray) =>
    scope !== undefined && candidate.index! >= scope.start && candidate.index! <= scope.end;
  // A bare `resets N` is ordinary prose ("cache resets 7 days ago"); as a quota clock it needs
  // minutes, a meridiem or a timezone.
  const clockLike = (candidate: RegExpMatchArray) =>
    candidate[2] !== undefined || candidate[3] !== undefined || candidate[5] !== undefined || readBareZone(candidate) !== undefined;
  const accepts = (candidate: RegExpMatchArray) => {
    if (scope?.acp) return inScope(candidate) && (/^try again at/i.test(candidate[0]) || clockLike(candidate));
    if (/^try again at/i.test(candidate[0])) return true;
    return inScope(candidate) && clockLike(candidate);
  };
  // Every accepted candidate is validated before one is chosen: an impossible clock ("resets 25:99")
  // or an unknown timezone must not hide a later, valid reset in the same text.
  for (const match of matches) {
    if (!accepts(match)) continue;
    const resolved = resolveProviderQuotaClock(match, now, failedAt);
    if (resolved) return resolved;
  }
  return null;
}

function resolveProviderQuotaClock(match: RegExpMatchArray, now: Date, failedAt?: Date | null): Date | null {
  // The clock is read relative to when the run failed (never later than now), so a failure
  // examined hours after its reset sees that reset as already due instead of tomorrow's.
  // A clock within the grace window before that moment still counts as that moment's reset.
  const anchorMs = failedAt && !Number.isNaN(failedAt.getTime()) ? Math.min(failedAt.getTime(), now.getTime()) : now.getTime();
  const base = new Date(anchorMs - PROVIDER_QUOTA_RESET_ELAPSED_GRACE_MS);
  const settle = (candidate: Date, next: () => Date) => {
    const occurrence = candidate.getTime() >= base.getTime() ? candidate : next();
    return occurrence.getTime() > now.getTime() ? occurrence : new Date(now);
  };

  // A digit or ":digit" right after the clock ("9:00pm:30") means the token is not a clock.
  if (match[4] !== undefined) return null;
  const hourValue = Number.parseInt(match[1] ?? "", 10);
  const minute = Number.parseInt(match[2] ?? "0", 10);
  const meridiem = (match[3] ?? "").toLowerCase();
  if (!Number.isInteger(hourValue)) return null;
  if (meridiem ? hourValue < 1 || hourValue > 12 : hourValue < 0 || hourValue > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let hour = meridiem ? hourValue % 12 : hourValue;
  if (meridiem === "p") hour += 12;
  const timeZone = (match[5] ?? readBareZone(match))?.trim();
  if (!timeZone) {
    const retryAt = new Date(base);
    retryAt.setUTCHours(hour, minute, 0, 0);
    return settle(retryAt, () => {
      retryAt.setUTCDate(retryAt.getUTCDate() + 1);
      return retryAt;
    });
  }

  try {
    const wallClock = (date: Date) => Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).formatToParts(date).map((part) => [part.type, part.value]),
    );
    const nowParts = wallClock(base);
    const buildRetryAt = (dayOffset: number) => {
      const targetDay = new Date(Date.UTC(
        Number(nowParts.year),
        Number(nowParts.month) - 1,
        Number(nowParts.day) + dayOffset,
        hour,
        minute,
      ));
      let candidate = targetDay;
      const targetMs = targetDay.getTime();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const actual = wallClock(candidate);
        const actualMs = Date.UTC(
          Number(actual.year),
          Number(actual.month) - 1,
          Number(actual.day),
          Number(actual.hour),
          Number(actual.minute),
        );
        const adjustment = targetMs - actualMs;
        if (adjustment === 0) break;
        candidate = new Date(candidate.getTime() + adjustment);
      }
      return candidate;
    };
    const sameDay = buildRetryAt(0);
    return settle(sameDay, () => buildRetryAt(1));
  } catch {
    return null;
  }
}
