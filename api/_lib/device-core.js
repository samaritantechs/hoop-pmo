/* =======================================================================================
   THE PHONE'S END OF THE REGISTRY -- what a locked handset is allowed to say and ask.
   =======================================================================================
     "lets solve by building an app to install in those phones then"
     "and in our hoopcalls system we can get stats of those devices too"

   The registry in portal.js is the OFFICE's half: who is enrolled, what state each phone
   is meant to be in. This is the HANDSET's half, and it exists because those two fields --
   `state` and `reported` -- are worthless until something on the phone actually writes one
   of them. A lock order that nothing ever confirms is a row in a table, not a locked phone.

   WHY THIS IS NOT BEHIND THE PORTAL DOOR. A phone in a customer's hand has no access code
   and never will; asking it to sign in the way a portal user does would mean shipping a
   staff credential inside an APK that we are handing to the very people we may need to
   lock out. So the credential is per-device instead: enrolment mints one random token,
   it goes into that one phone at provisioning, and it authorises exactly one IMEI.

   WHAT A STOLEN TOKEN BUYS AN ATTACKER, stated plainly rather than assumed away: they can
   report false status for their own phone -- claim "unlocked" while locked, or the reverse
   -- and they can flatten its battery reading. They CANNOT read the register, cannot reach
   another IMEI, cannot change what the office decided, and cannot unlock anything: the
   command always flows office -> phone, and `state` is never writable from here. That
   asymmetry is the whole security model, and it is why a phone can never talk itself free.

   THE COMMAND IS DERIVED, NEVER QUEUED. There is no pending-commands table to drift out of
   step with the register; the answer to "what should I be doing" is computed from `state`
   on every beat. A phone that misses a week of heartbeats gets the CURRENT truth the
   moment it comes back, not a stale backlog replayed at it.
   ======================================================================================= */
import { fetchAll } from './supabase.js';

/* A beat is cheap and constant; an event row is not. Writing history on every heartbeat
   would bury the state changes that matter under thousands of "still locked, still 84%"
   rows, so the trail records TRANSITIONS only -- the moment a phone's own story changed. */
// sold_ref and customer are here for one reason: together they answer "has this phone left
// our hands", which is what decides whether silence may ever lock it. See graceFor().
const BEAT_COLS_LEGACY = 'imei, item, state, state_reason, reported, enrol_token, customer, holder, sold_ref';
const BEAT_COLS_SHIFT = ', shift_server, shift_batch';
// fcm_token is read only so the beat can tell whether the handset's address has CHANGED --
// two hundred phones beating every minute would otherwise be two hundred needless writes a
// minute. See byToken for what happens where the migration has not run yet. frp likewise:
// read so the handset's word on its reset protection is written only when it changes.
const BEAT_COLS = BEAT_COLS_LEGACY + ', fcm_token';
const BEAT_COLS_FRP = ', frp';

const S = v => String(v == null ? '' : v).trim();

/* What the office's decision means as an instruction to the handset.
     enrolled  on the registry, no lock ordered -- run, stay quiet, keep reporting
     locked    lock now
     released  the loan cleared; this phone has been set free for good
     lost      written off. It stays locked: a phone we have given up on is exactly the
               one that must not quietly come back to life if somebody reinstates it. */
export function commandFor(state) {
  switch (S(state)) {
    case 'locked': return 'lock';
    case 'lost':   return 'lock';
    case 'released':
    case 'enrolled':
    default:       return 'unlock';
  }
}

/* HAS A RELEASED PHONE BEEN TOLD?
   =========================================================================================
     "Please check 351555818189936. On ground they say its on network and still locked"

   Achia writes the office's decision and nothing else. The handset only acts when a check-in
   of its own is answered with `retire` -- so between the button and that check-in the phone
   is exactly as it was: still managed, and still locked if it was locked. The register went
   green ("imeachiwa") the moment the button was pressed. That phone had been released two and
   a half hours earlier and was still showing our lock screen in a shop, because the network
   it sat on had no working internet; the office saw a freed handset, the shop saw a locked
   one, and nothing on any screen said both were true.

   The row already holds the two moments that settle it, both stamped by this server's clock:
   when the release was written, and when the phone last checked in.

     pending   it has checked in before, but not since the release: it has not been told.
     heard     a check-in arrived after the release, so it was answered `retire`. heardAt is
               that check-in -- the LATEST one, which is all a row keeps.

   WHAT THIS DOES NOT SAY, AND MUST NOT BE MADE TO. A first cut also called a phone "quiet"
   after a quarter of an hour's silence and drew that as "freed, nothing to do". Review took
   it apart: a handset whose step-down the system REFUSED keeps checking in, but once its
   lock screen is down it can doze, and Android then defers its jobs past any such window --
   so the silence proved nothing, and the same row flipped back at its next beat. Nor can a
   row tell a phone that heard a minute ago from one that has been hearing, and refusing,
   for two hours: both read "heard, a minute ago". Telling those apart needs the FIRST
   check-in after the release, which nothing stores. So this stops at the two facts it has.
   What a screen may honestly add is that a phone that let go never speaks again, so a time
   that keeps moving means it did not.

   NO READING AT ALL (null) for: a row that is not released; a phone that SHIFTED to the other
   office (it told us it left, shifted() below, and beats there now); a release with no moment
   on record; and a phone that has NEVER checked in -- there is nothing on that handset for a
   release to reach, and the register already says "hajawahi" about it.

   AND A PENDING THAT NEVER ENDS IS POSSIBLE, by design of the cable: ReleaseReceiver frees a
   handset without a word to this server, so a phone released over adb stays `pending` here
   for good. The screen's note says so rather than claiming nothing has changed.

   ONE TEST for "has it checked in since it was released", used by this and by the two
   guards in portal.js that already compared the same two moments in their own words (Funga
   on a released phone; Futa within 36 hours of such a check-in). `released_at` where the
   read has it, `state_at` where it does not: on a released row the two are the same instant,
   written together by every writer (deviceSetState, shifted). */
function releasedMs(r) {
  const t = Date.parse((r && (r.released_at || r.state_at)) || '');
  return Number.isFinite(t) ? t : 0;
}
export function spokeSinceRelease(r) {
  const spoke = r && r.last_seen ? Date.parse(r.last_seen) : 0;
  const freed = releasedMs(r);
  return !!(spoke && freed && spoke > freed);
}
export function releaseHearing(r) {
  if (S(r && r.state) !== 'released' || S(r.state_by) === 'shift') return null;
  // Released with no moment on record: say nothing rather than guess which side of it a beat fell.
  if (!releasedMs(r)) return null;
  const spoke = r.last_seen ? Date.parse(r.last_seen) : NaN;
  // Never once checked in: nothing on the handset to tell. Not "waiting to hear".
  if (!Number.isFinite(spoke)) return null;
  return spokeSinceRelease(r) ? { state: 'heard', heardAt: spoke } : { state: 'pending', heardAt: null };
}

/* THE FOUR LINES ON A LOCKED PHONE, and why every one of them comes from here.
   =========================================================================================
   The shape was specified by the person who has to answer the calls:

       HOOP LIMITED
       SIMU HII IMEFUNGWA NA HOOP LIMITED. WASILIANA NASI KWA NAMBA 0700000000
       IMEI: 351388334583295
       REASON: STOCK, UNSOLD

   Not one of those four lines is baked into the APK, and that is the whole point. The
   company name changes (this repo has already lived through one rename), the number a
   stranded customer is told to call changes on a Tuesday, and the reason changes per phone.
   A handset in a customer's pocket for eighteen months cannot be waiting on an app release
   for any of them, so the APK holds only the LAYOUT and the server holds every word in it.

   {brand} and {namba} are filled here rather than on the handset for the same reason: one
   substitution, on a machine we can fix, instead of the same little parser in every build
   of the app that is out there. */
const LOCK_SETTINGS = ['DEVICE_LOCK_BRAND', 'DEVICE_LOCK_MESSAGE', 'DEVICE_HELP_PHONE'];

const DEFAULT_BRAND = 'HOOP LIMITED';

function fill(text, brand, phone) {
  return S(text)
    .replace(/\{\s*(brand|kampuni)\s*\}/gi, brand)
    .replace(/\{\s*(namba|phone|simu)\s*\}/gi, phone)
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/* THE SETTINGS A BEAT LEANS ON, AND WHY A FAILURE HERE MUST NOT REACH THE HANDSET.
   =============================================================================================
     "remember some phones locked with previous apk have gone to field already
      so whenever we update keep in mind they should be able to be unlocked and everything"

   FOUR separate reads of `settings` used to hang off every beat -- the lock screen's words, the
   offline grace, the boot window, and the FRP account list added after this note was first
   written (see THE HEARTBEAT below for where they are now merged into one). Every one of them
   decorates the answer; NONE of them decides whether a phone locks or unlocks, which is the
   only thing the beat exists to carry.

   They were unguarded, so a settings table that was slow, migrating or briefly unreachable threw
   straight out of the beat. That is a 500 to the handset, and a handset that gets a 500 does
   nothing at all: the phone in a customer's pocket stays exactly as it was. For a LOCKED phone
   whose owner has just paid, "stays as it was" means stays locked -- and the whole fleet with it,
   for as long as the wobble lasts, over a brand name and two numbers.

   So the reads fail soft. A settings outage now costs the lock screen its custom wording and
   turns the boot window off; it can no longer cost anybody their unlock.

   NULL FOR "COULD NOT ASK", EMPTY FOR "ASKED, NOTHING SET" -- the same three-state care the
   rest of this system takes. Collapsing them was a bug the moment it was written: an unset
   DEVICE_BOOT_GRACE_MINUTES has to fall through to the default, and a settings table that is
   unreachable must not, or a wobble would silently hand every handset a window.

   ONE READ FOR ALL FOUR, NOT ONE EACH (fixed 2026-09-21 in the postgres war). This used to be
   four separate trips per beat -- lockWords, graceFor, bootGraceFor, frpFor each asking
   `settings` on their own -- because each was written and reviewed alone, on top of whatever
   the beat already cost, and nobody added the four up. beat() now asks ONCE for the union of
   every key any of them might want (BEAT_SETTINGS_KEYS below) and hands the same rows to all
   four; each still knows how to fetch its OWN slice when called on its own (hello() does,
   for lockWords and frpFor), so nothing outside beat() has to change. The null/empty split
   above is preserved exactly: a shared fetch that fails hands every helper `null`, the same
   "could not ask" it would have gotten asking alone. */
async function readSettings(db, keys) {
  try {
    return await fetchAll(() => db.from('settings').select('key, value').in('key', keys));
  } catch (e) {
    return null;
  }
}

/** WHAT THE LOCKED PHONE WILL SAY, from a settings read -- the one definition, used by the beat
    (lockWords) and by the Settings pane, which shows the same sentence for editing. `raw` is the
    template actually in force, placeholders and all: with no DEVICE_LOCK_MESSAGE row it is the
    built-in sentence, and that is what the pane puts in the box -- "i dont see the editable
    'SIMU HII IMEFUNGWA NA .....' at settings": a blank box for a sentence that is plainly on the
    phone is a setting nobody can find. */
export function composeLockWords(rows) {
  const get = k => { const r = (rows || []).find(x => S(x.key) === k); return r ? S(r.value) : ''; };
  const brand = get('DEVICE_LOCK_BRAND') || DEFAULT_BRAND;
  const phone = get('DEVICE_HELP_PHONE');
  /* Two defaults, not one, because "Wasiliana nasi kwa namba ." is what a single default
     with an unset number produces -- a sentence promising a number that is not there, on
     the one screen where that is worst. No number, no promise of one. */
  const raw = get('DEVICE_LOCK_MESSAGE')
    || (phone ? 'Simu hii imefungwa na {brand}. Wasiliana nasi kwa namba {namba}.'
              : 'Simu hii imefungwa na {brand}. Wasiliana nasi kumaliza malipo.');
  return {
    brand,
    message: fill(raw, brand, phone),
    helpPhone: phone || null,
    raw,
    brandSet: !!get('DEVICE_LOCK_BRAND'),
    messageSet: !!get('DEVICE_LOCK_MESSAGE'),
  };
}

/** `given`, when passed, is a settings read the caller already made (beat()'s one shared trip)
    -- `null` for "could not ask", an array (possibly not carrying this key at all) for "asked".
    Omitted (`undefined`) means this call is on its own and must fetch its own slice, exactly
    as it always has -- see hello(), which has no shared read to hand in. */
async function lockWords(db, given) {
  // Unreadable settings read the same as unset ones here: the lock screen falls back to the
  // default brand and drops the help number rather than promising one it does not have.
  const rows = given !== undefined ? (given || []) : ((await readSettings(db, LOCK_SETTINGS)) || []);
  const w = composeLockWords(rows);
  return { brand: w.brand, message: w.message, helpPhone: w.helpPhone };
}

/* HOW LONG A PHONE MAY GO UNHEARD-FROM BEFORE IT LOCKS ITSELF.
   =========================================================================================
   This is the hardest honest call in the whole feature, and it belongs on the server rather
   than in the APK so it can be changed without shipping a build to every handset.

   A phone that cannot reach us cannot be told to lock. Do nothing about that and "keep it in
   airplane mode" defeats the entire system -- which is exactly what somebody who has decided
   not to pay will do. Lock on every missed beat and we strand a paying customer who spent an
   afternoon somewhere with one bar.

   The split that resolves it is whether the phone has left our hands:

     still stock   null -- NEVER self-lock. Boxed phones at the station are offline for weeks
                   by design, and a shelf full of handsets that locked themselves in the dark
                   would be a self-inflicted wound with no upside at all.
     with a customer  a real number, generously set. Counted from the last beat that actually
                   SUCCEEDED, not from the last attempt.

   A self-lock is never this phone judging the customer. It is the handset saying "I have not
   heard from the office in far too long", and the moment it reaches us again the office's
   real answer wins -- including unlocking it straight back. */
/* THE PACE, SET HERE AND NOWHERE ELSE.
   ===========================================================================================
     "app should always ping within every one minute to update state"

   Both numbers live on the server rather than in the APK, which is what makes this a decision
   rather than a release: change them and the whole fleet follows on its next beat, including
   handsets already in customers' pockets. That is deliberate -- the right pace is a business
   judgement about data cost, and it should never need an APK to revisit.

   WHAT A MINUTE COSTS, so the judgement is made with the number rather than around it. A beat
   is roughly 6 KB once the TLS handshake is counted (the connection cannot be kept alive
   across a gap this long). At sixty seconds that is ~260 MB a month per handset, against
   ~17 MB at a quarter of an hour -- and on a sold phone it is the CUSTOMER's bundle paying.
   Asked for explicitly, with that number stated; raise it again if the airtime bills argue
   back.

   AND A MINUTE IS A CEILING, NOT A PROMISE. Android's Doze defers jobs on an idle handset to
   its own maintenance windows, so a phone asleep in a drawer will drift past sixty seconds
   whatever is set here. The thing that genuinely breaks through Doze is a high-priority FCM
   message -- see push.js. Polling is the floor; push is the guarantee. */
const BEAT_SECONDS = 60;
const PENDING_BEAT_SECONDS = 25;

const DEFAULT_GRACE_HOURS = 24 * 7;
async function graceFor(db, dev, given) {
  if (!S(dev.customer) && !S(dev.sold_ref)) return null;      // still stock: never
  // Same again: no answer means the standing default, which is what an unset key already gave.
  const rows = given !== undefined ? (given || []) : ((await readSettings(db, ['DEVICE_OFFLINE_GRACE_HOURS'])) || []);
  // Matched BY KEY, not by position: `rows` may be beat()'s shared read, carrying every key
  // a beat might need rather than only this one.
  const hit = rows.find(r => S(r.key) === 'DEVICE_OFFLINE_GRACE_HOURS');
  const raw = hit ? Number(S(hit.value)) : NaN;
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : DEFAULT_GRACE_HOURS;
}

/* THE WINDOW A LOCKED PHONE GETS WHEN IT IS SWITCHED ON AGAIN.
   =========================================================================================
     "if a locked phone is restarted give grace period of 5 minutes so that one can connect
      data or wifi -- dont leave any loophole of unlocking a phone thats already locked and
      awake and got the grace period already"

   A locked handset draws a pinned screen the moment it boots, and that screen is the reason a
   phone can be stuck for good: a customer who has PAID cannot reach Settings to turn wifi on,
   so the handset cannot call home, so it never hears it has been released. The office freed it
   hours ago and the phone will never find out. Until now the only way back was a cable.

   So a reboot buys a few minutes of ordinary use -- long enough to pull the shade down and
   turn the radio on, and no longer.

   THREE FENCES, because a window like this is exactly where a loophole would live.

     1. ONLY EVER AT BOOT. Never from a beat, never from an unlock that failed, never while
        the phone is awake. A locked handset in somebody's hand cannot talk itself into a
        window; the only way to ask for one is to power-cycle, and that is fence 2's problem.
     2. RATE-LIMITED, AND THE CLOCK SURVIVES THE REBOOT THAT WOULD RESET IT. Switching the
        phone off and on again is the first thing anybody tries, and it buys nothing: the
        second boot finds the stamp left by the first and locks immediately. This is the fence
        the ask is really about.
     3. (GONE, APK 1.13.4.) It used to end the instant the phone reached us -- and a phone
        that already had a network reached us in the first second, so its window was one beat
        long. "both grace period and buttons should work": the window now runs its minutes on
        the handset's own clock, on every locked phone; the lock this beat restates is
        remembered and put on the screen when they are up. Fences 1 and 2 are what bound it.

   BOTH NUMBERS LIVE HERE RATHER THAN IN THE APK, like the beat pace and the offline grace
   above: how long a customer needs to find the wifi toggle is a business judgement that must
   never need a release to revisit, and must reach handsets already in pockets. */
const DEFAULT_BOOT_GRACE_MINUTES = 5;
const DEFAULT_BOOT_GRACE_EVERY_HOURS = 24;
async function bootGraceFor(db, given) {
  /* AND HERE THE FAILURE IS NOT THE DEFAULT. Every other read above degrades towards the
     phone staying exactly as locked as it already is; this one would degrade towards OPENING
     a door, so a settings table we could not reach means no window at all. An unset key is a
     different matter and still falls through to five minutes. */
  const rows = given !== undefined ? given
    : await readSettings(db, ['DEVICE_BOOT_GRACE_MINUTES', 'DEVICE_BOOT_GRACE_EVERY_HOURS']);
  if (rows === null) return { minutes: 0, everyHours: 24 };
  const pick = (key, dflt) => {
    const hit = rows.find(r => S(r.key) === key);
    const raw = hit ? Number(S(hit.value)) : NaN;
    /* ZERO IS A REAL ANSWER and means "no window at all". Turning this off for a fleet is a
       decision the office must be able to make, so it cannot fall through to the default the
       way a blank or a typo does. Negative is a typo and is treated as one. */
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : dflt;
  };
  return {
    minutes: pick('DEVICE_BOOT_GRACE_MINUTES', DEFAULT_BOOT_GRACE_MINUTES),
    everyHours: pick('DEVICE_BOOT_GRACE_EVERY_HOURS', DEFAULT_BOOT_GRACE_EVERY_HOURS),
  };
}

/* WHO MAY SET A WIPED HANDSET UP AGAIN -- Factory Reset Protection, named by the office.
   =========================================================================================
     "does our lock persist through OS rebootings of (Flashing ROMs / Fastboot flashing,
      Odin (Samsung), SP Flash Tool, Fastboot/ADB commands)"

   It does not, and no app can: a full reflash replaces the partition this app lives in. What
   DOES outlive a wipe is the FRP record in the persistent partition, which Odin and fastboot
   leave alone. A Device Owner may write that record without any Google account being signed
   in on the phone (setFactoryResetProtectionPolicy, Android 11+, Google services present):
   after ANY wipe -- recovery, Odin with CSC, fastboot -w -- the setup wizard then demands one
   of the accounts named here before the phone is usable. It does not survive a MediaTek
   "Format all", which erases that partition too; said plainly in DEVICE-LOCKING.md.

   ACCOUNT IDS, NOT ADDRESSES. The policy takes each Google account's numeric ID (what the
   People API returns as people/<id>), not its e-mail; the Settings pane says how to read one
   off the account. Digits only, so a pasted address cannot reach the handset as a policy that
   names nobody.

   THREE STATES, AND THE DIFFERENCE IS THE WHOLE SAFETY OF IT: an UNREADABLE settings table
   sends NO field, so the handset keeps the policy it has (a wobble must not strip the fleet's
   protection); a key that is SET BUT BLANK sends an empty list, which clears the policy on
   every phone -- the office's decision, carried out; a retiring handset is sent an empty list
   too, because a paid-off phone is nobody's to fence, and the customer's own account then
   protects it the ordinary way. What each handset made of it comes back on the beat as `frp`
   (set / cleared / unsupported / error), kept on the row so the register can say which phones
   are actually protected rather than assume all of them are. */
async function frpFor(db, given) {
  const rows = given !== undefined ? given : await readSettings(db, ['DEVICE_FRP_ACCOUNT_IDS']);
  if (rows === null) return undefined;                          // could not ask: say nothing
  // Matched BY KEY: `rows` may be beat()'s shared read, carrying keys beyond this one.
  const hit = rows.find(r => S(r.key) === 'DEVICE_FRP_ACCOUNT_IDS');
  const raw = hit ? S(hit.value) : '';
  const ids = raw.split(/[\s,;]+/).map(x => x.replace(/\D/g, '')).filter(x => x.length >= 6);
  return [...new Set(ids)].slice(0, 10);
}

/* THE TOKEN IS THE IDENTITY, and the handset's claim about itself is not.

   An earlier cut of this asked the phone for its IMEI and matched the pair. That put the
   app in the position of having to know which of a dual-SIM phone's TWO IMEIs we wrote
   down, on an API that changed shape three times across the Android versions this stock
   spans -- so the common case, an honest phone reading the wrong slot, looked exactly like
   the attack. Resolving by token instead means the app never has to be right about that:
   the token was minted against one row, so it can only ever answer for that one row.

   Every failure -- no token, unknown token, a row with no token at all -- gives the SAME
   answer, because saying which turns this endpoint into an oracle for probing the fleet. */
async function byToken(db, p) {
  const token = S(p && p.token);
  if (!token) { const e = new Error('Token required'); e.status = 400; throw e; }
  /* PRE-MIGRATION TOLERANCE, and this one is not a nicety. PostgREST refuses the WHOLE select
     for one unknown column, so naming fcm_token here on a deployment that has not run
     RUN-ME-2026-08-28-push.sql would fail every beat from every handset -- the entire fleet
     dark, at the exact moment somebody is deploying. The beat matters more than the address,
     so it falls back to the columns that have always existed and simply forgoes the "only
     write when it changed" saving until the migration lands. */
  let rows;
  try {
    rows = await fetchAll(() => db.from('devices')
      .select(BEAT_COLS + BEAT_COLS_SHIFT + BEAT_COLS_FRP).eq('enrol_token', token));
  } catch (e) {
    /* One optional column at a time has been added to this read, and each migration may or
       may not have been run: the frp column (2026-09-18), the shift pair (2026-09-15), the
       push address (2026-08-28). Rather than a ladder of every combination, drop whichever
       column the refusal NAMES and ask again, down to the columns that have always existed. */
    const optional = [
      { cols: BEAT_COLS_FRP, rx: /\bfrp\b/ },
      { cols: BEAT_COLS_SHIFT, rx: /shift_server|shift_batch/ },
      { cols: ', fcm_token', rx: /fcm_token/ },
    ];
    let keep = optional.slice();
    let err = e;
    for (;;) {
      const msg = String(err && err.message || '');
      const hit = keep.find(o => o.rx.test(msg));
      if (!hit) throw err;
      keep = keep.filter(o => o !== hit);
      try {
        rows = await fetchAll(() => db.from('devices')
          .select(BEAT_COLS_LEGACY + keep.map(o => o.cols).join('')).eq('enrol_token', token));
        break;
      } catch (e2) { err = e2; }
    }
  }
  const dev = rows.find(r => S(r.enrol_token) === token) || null;
  if (!dev) { const e = new Error('Not enrolled'); e.status = 403; throw e; }
  return dev;
}

/* THE UNION OF EVERY KEY A BEAT MIGHT ASK FOR, so lockWords, graceFor, bootGraceFor and
   frpFor can share ONE trip instead of paying for one each -- see the note above
   readSettings. Whichever of these a given beat does not end up needing (a retiring phone
   skips the lock words and the boot window; a still-in-stock phone skips the offline grace)
   simply goes unused from the same rows; asking for the union up front is still cheaper
   than a second trip for the one row that turns out to matter. */
const BEAT_SETTINGS_KEYS = [...LOCK_SETTINGS, 'DEVICE_OFFLINE_GRACE_HOURS',
  'DEVICE_BOOT_GRACE_MINUTES', 'DEVICE_BOOT_GRACE_EVERY_HOURS', 'DEVICE_FRP_ACCOUNT_IDS'];

/* THREE HUNDRED HANDSETS, THE SAME SEVEN ROWS, FOR AS LONG AS THIS PROCESS STAYS WARM.
   =========================================================================================
   The note above (postgres war, 2026-09-21) merged FOUR settings reads into ONE -- but that
   one trip was still paid by EVERY beat, from EVERY handset, with no memory between one
   phone's beat and the next through the SAME warm process. Measured empirically: three
   successive beats from three different handsets on the same warm `db` cost 3, 6, 9
   cumulative trips -- perfectly linear, no warm discount at all, because nothing remembered
   that the settings table had just been asked the same seven keys a moment earlier.

   So the one shared read is memoised too, in the same shape isSystemOpen (system-gate.js)
   already uses for the same reason: a WeakMap keyed on the DATABASE CLIENT -- not one module
   variable, because a test builds a fresh fake db per case and a shared variable would hand
   one test's settings to the next, the same trap system-gate.js's own note warns about -- a
   short TTL, and the read held IN FLIGHT as well as the answer, so a burst of beats landing
   on a cold cache together share the one request already under way rather than each starting
   its own.

   NOT memoByDataVersion (memo.js), on purpose. That helper goes stale only when DATA_VERSION
   moves, and DATA_VERSION is bumped by api/upload.js on a file upload -- settingSet
   (portal.js) does a plain upsert with no such bump for a DEVICE_* key. Keying this cache on
   DATA_VERSION would mean an admin's DEVICE_LOCK_BRAND edit sits invisible on every handset
   until somebody next uploads a file: a real correctness bug wearing an optimization's
   clothes, not merely a missed one. So this cache is busted EXPLICITLY the moment settingSet
   writes -- see noteDeviceSettingsWritten below, called from api/portal.js -- with the short
   TTL only as a backstop for whatever reaches `settings` some other way.

   THE TTL IS SHORTER THAN isSystemOpen's 30s because this table is asked far more often here
   -- every beat, from every handset, not once per portal screen load -- so keeping the window
   tight costs nothing against a fleet that does not poll faster than once a minute, and the
   explicit bust means an admin's own edit never has to wait it out at all.

   A FAILED READ IS CACHED TOO, for the same TTL. readSettings above already turns "the table
   would not answer" into `null` rather than a throw, and every helper below already treats
   `null` as "could not ask" and degrades exactly as it always did -- caching the `null` too
   just means a struggling settings table gets asked once per window, not once per handset. */
const BEAT_SETTINGS_TTL_MS = 15000;
const beatSettingsCache = new WeakMap();          // db -> { at, rows } | { at, pending }

/** Dropped the moment an admin write could have touched any key in BEAT_SETTINGS_KEYS --
    called from settingSet in api/portal.js, the one place a DEVICE_* setting is ever written,
    so an admin's edit reaches the very next beat rather than waiting out the TTL above. Cheap
    to call unconditionally on every settingSet write (a WeakMap delete costs nothing), so
    nothing here has to track which of the editable keys are device-related and which are not. */
export function noteDeviceSettingsWritten(db) { beatSettingsCache.delete(db); }

async function readBeatSettings(db, nowMs) {
  const at = nowMs == null ? Date.now() : nowMs;
  const hit = beatSettingsCache.get(db);
  if (hit && Object.prototype.hasOwnProperty.call(hit, 'rows') && (at - hit.at) < BEAT_SETTINGS_TTL_MS) {
    return hit.rows;
  }
  if (hit && hit.pending && (at - hit.at) < BEAT_SETTINGS_TTL_MS) return hit.pending;
  // readSettings() never throws -- it already turns a failure into null -- so there is no
  // in-flight entry left dangling on a rejection a later call would need to guard against.
  const pending = readSettings(db, BEAT_SETTINGS_KEYS).then(rows => {
    // Land the answer only if THIS read is still the one the cache is waiting on. A bust
    // (noteDeviceSettingsWritten, called mid-flight by an admin's edit) deletes the entry;
    // without this check the slower answer that started BEFORE the edit would land AFTER
    // it and silently resurrect the pre-edit value for another whole TTL window -- the one
    // case the explicit bust exists to avoid.
    if (beatSettingsCache.get(db)?.pending === pending) beatSettingsCache.set(db, { at, rows });
    return rows;
  });
  beatSettingsCache.set(db, { at, pending });
  return pending;
}

/* ---------------------------------------------------------------------------------------
   THE HEARTBEAT. One call does both directions: the phone says what it is, and is told
   what it should be. Deliberately one round trip FROM THE HANDSET -- these run on cellular
   data in places with one bar, and every extra request is another chance to not arrive.

   WHAT IT COSTS THE DATABASE. The FIRST beat through a warm process: 2 reads (the device row
   by token, and the one settings row for everything lockWords/graceFor/bootGraceFor/frpFor
   might want) + 1 write (the devices update). A phone whose reported state just changed pays
   one more write, for the transition history row -- see BEAT_COLS. Before the first fix this
   was 6 trips: the same 2 reads plus 4, because each of those four helpers asked `settings`
   on its own (fixed 2026-09-21). EVERY BEAT AFTER THE FIRST, on the same warm process, now
   pays only 1: byToken, with the settings row served from readBeatSettings' memo -- the
   second handset through, and the two-hundredth, cost nothing for settings at all (fixed
   2026-09-22, see the note above readBeatSettings). */
async function beat(db, [payload], nowMs, live) {
  const p = payload || {};
  // Read together: neither depends on the other. The settings side is the trip that used to
  // be paid four separate times over, then once per beat forever -- now once per warm window.
  const [dev, settingsRows] = await Promise.all([
    byToken(db, p),
    readBeatSettings(db, nowMs),
  ]);
  const imei = S(dev.imei);

  /* A CHECK-IN THAT IS ANSWERED `RETIRE` IS STAMPED WHEN ITS ROW READ RETURNED.
     -----------------------------------------------------------------------------------------
     `nowMs` is taken at the door (deviceApi), before the row is read. Everything this beat
     answers is decided by that read -- so an order written by the office while the read was
     in flight is the order the phone is GIVEN, on a check-in stamped BEFORE the order. For a
     lock that only delays "confirmed" by one beat. For a release it is permanent: the phone
     is answered `retire`, steps down and never speaks again, and the row keeps a last_seen
     older than its own release for good -- "not heard yet", about a handset that is free.
     Found by review of the reading above (releaseHearing), with a read held open across an
     Achia; it needs the two to cross inside one row read, and it never heals.

     So when THIS read saw the release, the clock is read again here: a row that reads
     released was written before it was read, so this moment is after the release's own.

     ONLY THEN, and that matters as much. A second review held the read the other way round:
     the database answers `locked`, Achia lands while that answer is on the wire, and a late
     stamp on EVERY beat would put this check-in after a release the phone was never told
     about -- a green "imesikia" for a handset still showing the lock screen, the very lie
     this was built to remove, and on a far wider window than the one it closed. A beat that
     did not read `released` keeps the door's time, exactly as it always has: nothing about
     any other check-in changes, and that misreading stays as narrow as it was and heals at
     the next beat.

     No trip is added either way: it is the same write, carrying a later time. Only on the
     live path -- a caller that hands in its own `nowMs` (every test, with a fixed moment)
     gets exactly that moment, as before. */
  const at = new Date(live && S(dev.state) === 'released' ? Date.now() : nowMs).toISOString();
  const reported = p.locked === true ? 'locked' : p.locked === false ? 'unlocked' : null;
  const patch = { last_seen: at, updated_at: at };
  if (reported) patch.reported = reported;
  if (S(p.appVersion)) patch.app_version = S(p.appVersion).slice(0, 40);
  if (S(p.android)) patch.android = S(p.android).slice(0, 40);
  /* WHAT THE HANDSET THINKS ITS OWN IMEI IS, kept beside the registry's rather than checked
     against it. A dual-SIM phone HAS two IMEIs and getImei() is not consistent across
     Android versions, so treating a difference as proof the token walked would cry wolf on
     ordinary hardware. Recorded, surfaced on the device's own screen, and left for a person
     to judge -- which is the honest handling of a signal this noisy. */
  if (S(p.imei)) patch.reported_imei = S(p.imei).slice(0, 32);
  /* WHERE TO REACH THIS PHONE QUICKLY. Firebase rotates a registration token whenever it
     likes and a stale one fails silently, so the handset re-reports the current address on
     every beat and this simply keeps the newest. Only written when it CHANGES: two hundred
     phones beating every minute would otherwise be two hundred pointless writes a minute
     against a column nobody read. */
  if (S(p.fcmToken) && S(p.fcmToken) !== S(dev.fcm_token)) {
    patch.fcm_token = S(p.fcmToken).slice(0, 512);
  }
  // A battery reading is only ever 0-100; anything else is a bug on the handset, not a fact.
  const bat = Number(p.battery);
  if (Number.isFinite(bat) && bat >= 0 && bat <= 100) patch.battery = Math.round(bat);
  /* WHAT THE HANDSET MADE OF THE RESET-PROTECTION POLICY -- see frpFor. A short word
     (set:2, cleared, unsupported:android<11, unsupported:no-gms, error:...), written only
     when it changes, so the register can count the phones that are actually fenced. */
  if (S(p.frp) && S(p.frp) !== S(dev.frp)) patch.frp = S(p.frp).slice(0, 80);
  /* WHERE THE HANDSET WAS WHEN IT LAST SPOKE, with the age of the fix beside it.
     -----------------------------------------------------------------------------------------
       "am asked if the app could trap last sync with location coordinates"

     The phone reports its LAST KNOWN position rather than waking the GPS every minute, so the
     fix can be much older than the beat carrying it. `last_loc_at` is what keeps those two
     facts apart; collapse them and the register starts claiming a phone is somewhere it left
     on Tuesday, which is worse than having no position at all, because somebody drives there.

     Range-checked rather than trusted, and dropped WHOLE when it fails -- half a coordinate
     is a point in the sea. */
  const lat = Number(p.lat), lng = Number(p.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng)
      && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
      && !(lat === 0 && lng === 0)) {        // 0,0 is the Gulf of Guinea, i.e. "no fix"
    patch.last_lat = lat;
    patch.last_lng = lng;
    const acc = Number(p.locAcc);
    patch.last_loc_acc = Number.isFinite(acc) && acc >= 0 ? Math.round(acc) : null;
    /* Trust the handset's clock only where it produces a plausible past moment. A fix stamped
       in the future, or at the epoch, tells us the phone's clock is wrong -- not where it is
       -- so the beat's own time stands in and the age shown is honest about what we know. */
    const when = Number(p.locAt);
    patch.last_loc_at = Number.isFinite(when) && when > 946684800000 && when <= nowMs + 86400000
      ? new Date(when).toISOString() : at;
  }

  let { error } = await db.from('devices').update(patch).eq('imei', imei);
  /* Pre-migration: reported_imei, fcm_token or the location columns may not be there yet, and
     PostgREST refuses the whole update for one unknown column. The beat itself matters more
     than any of them -- a phone that cannot report its state is a phone the office has lost,
     while a phone that cannot report its battery, its push address or where it was is merely
     one the office cannot hurry or cannot find. */
  if (error && /reported_imei|fcm_token|last_lat|last_lng|last_loc_acc|last_loc_at|\bfrp\b/
        .test(String(error.message || ''))) {
    const { reported_imei, fcm_token, last_lat, last_lng, last_loc_acc, last_loc_at, frp,
            ...rest } = patch;
    ({ error } = await db.from('devices').update(rest).eq('imei', imei));
  }
  if (error) throw new Error(error.message);

  // History gets the transition, never the heartbeat -- see the note on BEAT_COLS.
  if (reported && reported !== S(dev.reported)) {
    await db.from('device_events').insert([{
      imei, event: 'heartbeat', from_state: dev.reported || null, to_state: reported,
      reason: 'reported by handset', actor: 'device', at }]);
  }

  const command = commandFor(dev.state);
  /* THE WORDS GO DOWN ON EVERY BEAT, not only when the answer is "lock", and the reason is
     the offline grace. A phone that self-locks in a dead spot draws its screen from whatever
     it last stored -- so if we only ever sent the words alongside a lock order, the one
     handset that locks with nobody around to explain it would be the one showing a blank
     screen. Sending them while it is unlocked costs a few dozen bytes on a beat that was
     already happening. */
  const retire = S(dev.state) === 'released';
  /* WITH ONE EXCEPTION: a phone being handed back for good gets no words at all. It is
     about to unharden, drop Device Owner and stop calling home, and leaving our lock
     message sitting in a former customer's storage is the opposite of releasing it. */
  const words = retire ? { brand: null, message: null, helpPhone: null }
                       : await lockWords(db, settingsRows);
  const grace = await graceFor(db, dev, settingsRows);
  /* A retiring handset gets no boot window, and needs none: it is about to unharden and stop
     calling home, so there is no lock screen for a window to be a window INTO. Sending one
     would only leave a stale number in a former customer's storage. */
  const boot = retire ? { minutes: 0, everyHours: 0 } : await bootGraceFor(db, settingsRows);
  /* THE RESET-PROTECTION ACCOUNTS ride on every beat like the words do, so a phone that was
     out before the office named them is fenced on its next beat -- no re-enrol, no cable. A
     retiring phone is sent an empty list: the fence comes off with the rest of ownership. */
  const frpAccounts = retire ? [] : await frpFor(db, settingsRows);
  /* HAS THIS PHONE DONE WHAT IT WAS TOLD? Compare the order against what the handset just
     said it is doing -- `reported` from this very beat when it spoke, the stored value when
     it did not. A phone that has never reported at all counts as unlocked, which is true:
     it is not showing a lock screen. A retiring phone is never "unsettled" -- it is on its
     way out, and hurrying it changes nothing. */
  const nowLocked = S(reported || dev.reported) === 'locked';
  const settled = retire || command === (nowLocked ? 'lock' : 'unlock');
  return {
    ok: true,
    command,                                   // lock | unlock
    state: dev.state,
    /* DROPPED: DEVICE_LOCK_REASON, the fallback line a self-lock used to show. There is no
       fallback any more -- see LockActivity.java, which no longer draws a REASON line at
       all, ordered lock or self-lock alike. state_reason is still returned, for whatever
       else on the wire might one day want it; the phone simply stopped reading it. */
    reason: retire ? null : (S(dev.state_reason) || null),
    // The register's IMEI, not the handset's guess at it -- see Imei.java. This is the
    // number on Sipho's report and the one a caller will read out, and it is the only one
    // an Android 10+ phone can put on its own lock screen at all.
    imei,
    brand: words.brand,
    message: words.message,
    helpPhone: words.helpPhone,
    // -1 rather than null: the handset parses this into an int, and "never" has to survive
    // that trip as a value it can act on rather than as a missing field it has to guess at.
    graceHours: grace == null ? -1 : grace,
    /* THE BOOT WINDOW, in the same shape as graceHours above: plain integers the handset can
       parse and act on rather than fields it has to guess at. Stored on the phone so a
       handset that boots with no network still knows the rule it was last told -- which is
       the whole case this exists for. */
    bootGraceMinutes: boot.minutes,
    bootGraceEveryHours: boot.everyHours,
    // So a released phone can stop calling home for good rather than beating forever.
    retire,
    /* Who may set this handset up after a wipe. ABSENT when settings could not be read, so
       the phone keeps what it has; [] when the office cleared it or the phone is retiring. */
    frpAccounts,
    /* WHEN TO COME BACK -- decided here, because only the server knows whether an order is
       still outstanding.
       =====================================================================================
         "funga and fungua and release should not take even a minute they should all be
          immediate effect whenever online and phone pings"

       A fixed quarter-hour beat is right for a fleet at rest and far too slow the moment
       somebody presses a button. But a phone polling every thirty seconds all day would
       spend a customer's own data bundle on saying "still locked, still locked" -- roughly
       fifteen times what the fifteen-minute beat costs, on a handset the customer pays the
       airtime for.

       So the phone asks how long to wait, and the answer is short ONLY while the register
       and the handset disagree: an order given and not yet carried out. That window is
       seconds long in practice, and it closes the moment the phone confirms. Steady state --
       which is almost always -- stays at a quarter of an hour and costs what it always did.

       WHAT THIS STILL CANNOT DO, said plainly: it cannot wake a sleeping phone. The office
       presses Funga and the handset finds out at its next beat, up to fifteen minutes later;
       everything from that moment on is now seconds. Beating that first wait needs a push
       channel (FCM), which is a genuinely different piece of work. */
    nextBeatSeconds: settled ? BEAT_SECONDS : PENDING_BEAT_SECONDS,
    /* THE SHIFT ORDER, if deviceShift placed one on this row -- see the mirror of this note
       in hope-pmo-v2's device-core.js, and Shift.java in android/lock, which is the SAME
       class serving both companies. Read straight off the row; nothing the phone does or is
       told from anywhere else can produce this field. */
    shift: (dev.shift_server && dev.shift_batch)
      ? { server: S(dev.shift_server), batch: S(dev.shift_batch) } : undefined,
  };
}

/* THE OLD OFFICE LEARNS A SHIFT LANDED -- see the HOPE mirror of this function for the full
   note. Authenticated exactly like every other dev_* call (byToken), so only a phone that IS
   this device can report it. The row becomes `released` here for the same reason it always
   has: not ours to track any more, and correctly not beating here. */
async function shifted(db, [payload], nowMs) {
  const dev = await byToken(db, payload);
  const at = new Date(nowMs).toISOString();
  const reason = 'imehamishwa kwenda ofisi nyingine (shift) / shifted to another office';
  /* ONE UPDATE, NOT TWO. Clearing the shift order used to be a second, separate write after
     this one -- best-effort, inside a try/catch, because a devices table pre-migration for
     shift_server/shift_batch has neither column to clear and this call must not fail on that
     account. Folding it into the SAME patch costs one round trip instead of two on every
     migrated database, with the pre-migration case handled exactly the way byToken/beat's own
     fallback above is: a column-not-found error NAMES the columns PostgREST refused the whole
     write over, and the retry drops exactly those rather than guessing at a ladder of them. */
  const patch = {
    state: 'released', state_reason: reason, state_by: 'shift', state_at: at,
    released_at: at, updated_at: at, shift_server: null, shift_batch: null,
  };
  let { error } = await db.from('devices').update(patch).eq('imei', dev.imei);
  if (error && /shift_server|shift_batch/.test(String(error.message || ''))) {
    const { shift_server, shift_batch, ...rest } = patch;
    ({ error } = await db.from('devices').update(rest).eq('imei', dev.imei));
  }
  if (error) throw new Error(error.message);
  await db.from('device_events').insert([{ imei: dev.imei, event: 'shifted',
    from_state: dev.state, to_state: 'released', reason, actor: 'device', at }]);
  return { ok: true };
}

/* ---------------------------------------------------------------------------------------
   PROVISIONING. The freshly-flashed phone's first words: "here is the token that was put
   in me -- who am I?" It carries no status yet, so it is not a beat; it is the handshake
   that tells the station the token reached the handset before the box is closed again.
   --------------------------------------------------------------------------------------- */
async function hello(db, [payload], nowMs) {
  const p = payload || {};
  const dev = await byToken(db, p);
  const at = new Date(nowMs).toISOString();
  await db.from('devices').update({ last_seen: at, updated_at: at }).eq('imei', dev.imei);
  const words = await lockWords(db);
  /* The reset-protection accounts go down with the handshake too, so a phone is fenced while
     it is still on the bench with the box open -- before it can leave in anybody's pocket. */
  const frpAccounts = await frpFor(db);
  return { ok: true, imei: dev.imei, item: dev.item || null, state: dev.state,
    command: commandFor(dev.state), reason: S(dev.state_reason) || null,
    brand: words.brand, message: words.message, helpPhone: words.helpPhone, frpAccounts };
}

/* ---------------------------------------------------------------------------------------
   THE CLAIM: a phone asks which of the batch it is, instead of being told.

     "and thats my intention of pasting multiple imei and copyng signle cmd to run and get
      many phones registered at once"

   The enrol command used to carry a token minted for ONE IMEI, so the person at the bench was
   the thing pairing handset to identity -- one cable, one phone, one line. Looping that across
   a hub is the dangerous shape: plug-in ORDER would decide who got what, and nothing catches a
   swap, because beat() resolves a handset BY ITS TOKEN and files what it says under the row
   that token belongs to. A phone handed its neighbour's token simply becomes its neighbour.

   So the command now carries a BATCH token -- the same string for every handset, which is what
   makes it safe to broadcast to all of them at once -- and the phone sends back the IMEI it
   reads off itself to collect the token minted for it.

   THE IMEI IS A SELECTOR HERE, NEVER A CREDENTIAL, and that distinction is the whole reason
   this is allowed when device-core's own rule says the handset's claim about itself is not its
   identity. It cannot be used to obtain a token on its own: it only picks between the handful
   of rows the office deliberately put in one batch, minutes earlier, and every other outcome is
   a refusal. Getting it wrong loses you a phone from the batch; it can never win you another
   phone's identity.

   BOTH SLOTS, because a dual-SIM handset has two IMEIs and which one Sipho's stock report wrote
   down is a coin toss (see Imei.java, which has said so all along). Matching on either closes
   that gap; matching on neither means this handset is simply not in this batch.

   IT FAILS CLOSED. No batch, an expired batch, an unreadable IMEI, an IMEI that is not in the
   batch, a row with no token -- every one of them is the same refusal, and the handset stays
   un-enrolled and visibly missing from the register rather than quietly becoming somebody else.
   The refusals are deliberately identical: distinguishing them would turn this into an oracle
   for asking the office which IMEIs it is holding. */
const BATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

async function claim(db, [payload], nowMs) {
  const p = payload || {};
  const batch = S(p && p.batch);
  const refuse = () => { const e = new Error('Not in this batch'); e.status = 403; throw e; };
  if (!batch) { const e = new Error('Batch required'); e.status = 400; throw e; }

  /* Whatever the handset managed to read. One entry on a single-SIM phone, two on a dual, and
     none at all on a build that refuses -- which is a refusal here, not a guess. */
  const said = (Array.isArray(p.imeis) ? p.imeis : [p.imei])
    .map(S).map(x => x.trim()).filter(Boolean);
  if (!said.length) refuse();

  let rows = [];
  try {
    rows = await fetchAll(() => db.from('devices')
      .select('imei, enrol_token, enrol_batch_at, state').eq('enrol_batch', batch));
  } catch (e) {
    // Before RUN-ME-2026-08-31-enrol-batch.sql there is no such column, so there is no batch
    // to be in. Same refusal: this endpoint never explains itself to a handset.
    if (/enrol_batch_at/i.test(String(e && e.message || ''))) refuse();
    throw e;
  }
  if (!rows.length) refuse();

  /* The batch is a bearer secret for the length of a bench session. Whoever holds it, plus an
     IMEI that is in it, can obtain that device's token -- exactly the power the bench needs and
     exactly the power nobody should still hold next week. */
  const issued = rows.map(r => Date.parse(r.enrol_batch_at || '')).filter(t => !isNaN(t));
  if (!issued.length || nowMs - Math.max(...issued) > BATCH_MAX_AGE_MS) refuse();

  const dev = rows.find(r => said.includes(S(r.imei).trim()));
  if (!dev || !S(dev.enrol_token)) refuse();
  /* THE HANDSET ARRIVES WITH THE STATE IT LEFT WITH, WHEN THAT STATE MATTERS.
     -------------------------------------------------------------------------------------
       "when we shift it goes with current state" -- ported from hope-pmo-v2, where the
     mirror of this function carries the same note in full.

     A shift order is a beat response from the OTHER office, carrying its OWN devices.state
     alongside the server + batch that sends the phone here. The phone only relays it -- it
     never invents one -- but it is still self-reported, with none of the office-side
     authority a real deviceSetState carries. So only the SAFE direction is trusted: LOCKED
     or LOST only ever adds restriction, never removes it, so an unverified claim carrying
     either can be used to smuggle a phone INTO more caution, never out of it.

     APPLIED ONLY TO A ROW STILL AT ITS OWN DEFAULT. `state: 'enrolled'` is exactly what
     deviceEnrol wrote when this row was minted moments ago for this batch. If this office
     had already formed its own opinion about the phone before the claim landed, that
     opinion is never overwritten: the shift is a hint about a device this office has not
     looked at yet, not an order from one office to another. */
  const carried = S((p && p.state) || '');
  if ((carried === 'locked' || carried === 'lost') && S(dev.state) === 'enrolled') {
    const at = new Date(nowMs).toISOString();
    // The ORIGINAL reason travels too, when the phone had one to relay -- see the HOPE mirror.
    const theirs = S((p && p.reason) || '').trim();
    const reason = theirs
      ? 'kutoka ofisi nyingine (shift): ' + theirs + ' / from the other office (shift): ' + theirs
      : 'ilipokelewa ikiwa imefungwa (shift) / arrived already ' + carried + ' from a shift';
    const { error } = await db.from('devices').update({
      state: carried, state_reason: reason, state_by: 'shift', state_at: at, updated_at: at,
    }).eq('imei', S(dev.imei));
    if (!error) {
      await db.from('device_events').insert([{ imei: S(dev.imei), event: carried,
        from_state: 'enrolled', to_state: carried, reason, actor: 'shift', at }]);
    }
    // A failed write here must not fail the claim -- see the note in the HOPE mirror.
  }
  return { ok: true, token: S(dev.enrol_token) };
}

const FNS = { dev_hello: hello, dev_beat: beat, dev_claim: claim, dev_shifted: shifted };

/** Same transport shape as callApi: one route, a named fn, positional args. */
export async function deviceApi(db, fn, args, nowMs) {
  // No clock handed in means the live one, and the handlers are told which -- see beat().
  const live = nowMs == null;
  if (live) nowMs = Date.now();
  /* OWN PROPERTIES ONLY. FNS is an object literal, so `FNS['constructor']` and friends are
     truthy and would be CALLED with (db, args, nowMs) -- past every guard each real handler
     begins with. The same hole was found and closed on the portal's dispatcher; this door is
     the one that is not behind an access code at all, so it matters more here. */
  const f = Object.prototype.hasOwnProperty.call(FNS, S(fn)) ? FNS[S(fn)] : null;
  if (typeof f !== 'function') { const e = new Error('Unknown function: ' + S(fn)); e.status = 400; throw e; }
  return f(db, Array.isArray(args) ? args : [args], nowMs, live);
}
