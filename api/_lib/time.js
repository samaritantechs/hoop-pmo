/** ONE home for every "what day is it" decision, replacing the per-file copies that used
    to live in dashboard.js and defaulters.js.

    Vercel's serverless runtime runs in UTC; HOPE runs in Africa/Dar_es_Salaam (UTC+3, no DST
    anywhere in East Africa, so a fixed offset is correct here and does not drift). Reading the
    date or the weekday straight off `new Date()` therefore returns the WRONG DAY for the first
    three hours of every Tanzanian day: at 01:00 EAT on a Monday the server is still on Sunday,
    so today's Received Payments came back empty and the defaulter weekday resolved to SUN.

    Every function takes an optional epoch-ms `nowMs` so tests can pin the clock to any instant
    (including the midnight-EAT edge) without monkey-patching Date. */

export const TZ_OFFSET_MS = 3 * 60 * 60 * 1000;   // Africa/Dar_es_Salaam

export function localNow(nowMs = Date.now()) { return new Date(nowMs + TZ_OFFSET_MS); }

/** yyyy-mm-dd of "today" on the EAT clock. */
export function todayKey(nowMs) { return localNow(nowMs).toISOString().slice(0, 10); }

const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/** 'MON'..'SUN' on the EAT clock -- getUTCDay on the shifted clock = the local weekday. */
export function currentWeekday(nowMs) { return DAYS[localNow(nowMs).getUTCDay()]; }

/** ISO weekday on the EAT clock: Mon=1 .. Sun=7. This is what the recovery-basis rule keys
    off, same convention as isoWeekdayToday in the live system's app.html. */
export function isoWeekday(nowMs) {
  const d = localNow(nowMs).getUTCDay();
  return d === 0 ? 7 : d;
}

/** Pure date-key arithmetic: 'yyyy-mm-dd' plus n days, no timezone involved. */
export function addDaysKey(key, n) {
  const d = new Date(key + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday of the current EAT week -- the anchor for every 'week' aggregate (weekend
    dashboard, week-bounded sales, the Sat/Sun recovery denominator). */
export function weekMondayKey(nowMs) { return addDaysKey(todayKey(nowMs), 1 - isoWeekday(nowMs)); }

/** The most recent Friday at or before now, on the EAT clock, as a date key. It changes once a
    week, at Friday 00:00 EAT: the WEEKLY SIGN-OUT ("lock them out every friday like we do with
    hope"). A phone or browser that last signed in under an earlier key types its code again.

    It is a sign-out, not a ban, and it is decided on the device: no cron, no settings row, no
    migration. The three pages that keep a sign-in (public/call.html, portal.html, upload.html)
    each carry their own copy, since a <script> tag cannot import this;
    test/friday-signout.test.mjs holds the copies equal to this one. */
export function lastFridayKey(nowMs) {
  const iso = isoWeekday(nowMs);                       // Mon=1 .. Sun=7
  return addDaysKey(todayKey(nowMs), -(iso >= 5 ? iso - 5 : iso + 2));
}
