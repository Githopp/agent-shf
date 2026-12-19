/**
 * How long ago something happened, as a menu row shows it: "just now",
 * "5 min ago", "3 h ago", "yesterday", then the date ("Dec 12", with the
 * year when it is not this one). Pure — no I/O, easy to unit-test.
 */

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

/** The start of `date`'s calendar day, in local time. */
function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * `when` relative to `now`, for a list row. Under a minute "just now"
 * (a future time, from a clock's skew, counts as now too), then minutes
 * and hours, "yesterday" for the calendar day before, and after that the
 * date — with the year when it differs from `now`'s.
 */
export function relativeTime(when: number, now: number): string {
  const diff = now - when;
  if (diff < MINUTE) return "just now";
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} min ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} h ago`;
  const date = new Date(when);
  const today = new Date(now);
  // Calendar days apart, rounded so a DST-short or -long day still counts.
  const days = Math.round((startOfDay(today) - startOfDay(date)) / DAY);
  if (days === 1) return "yesterday";
  const day = `${MONTHS[date.getMonth()]} ${date.getDate()}`;
  return date.getFullYear() === today.getFullYear() ? day : `${day}, ${date.getFullYear()}`;
}
