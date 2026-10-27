const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days left in a trial, rounded up; 0 once it has ended. */
export function trialDaysLeft(trialEndsAt: string, now: number = Date.now()): number {
  return Math.max(0, Math.ceil((Date.parse(trialEndsAt) - now) / DAY_MS));
}
