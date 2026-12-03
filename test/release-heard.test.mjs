import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fakeDb } from './fake-db.mjs';
import { deviceApi, releaseHearing, spokeSinceRelease } from '../api/_lib/device-core.js';
import { _FNS } from '../api/portal.js';

/* =========================================================================================
   ACHIA ORDERED IS NOT ACHIA HEARD.

     "Please check 351555818189936. On ground they say its on network and still locked"

   That phone had been released by the office at 10:21 and was still showing our lock screen
   in a shop at noon. Nothing was broken: the network it sat on had no working internet, so it
   had not checked in since the evening before, so it had never been told. The register showed
   a green "imeachiwa" from the second the button was pressed. Two true things, on two
   screens, and neither screen said the other.

   The row always held the answer -- when the release was written, when the phone last spoke --
   and these tests hold the reading of it: `pending` until a check-in arrives after the
   release, `heard` from then on, with that check-in's time.

   AND THEY HOLD WHAT IT MUST NOT SAY. The first cut of this also called a phone "quiet" after
   fifteen minutes' silence and drew that as freed. Review showed a phone that REFUSED to let
   go and then dozed reads exactly the same, and that a row cannot tell a phone that heard a
   minute ago from one that has been refusing for hours. So there is no such verdict, and a
   test below fails if one comes back.

   The times are that phone's own, off the production row.
   ========================================================================================= */
const ADMIN = { code: 'X', name: 'Peter', role: 'ADMIN', teams: null, tabs: ['upload', 'settings'], readOnly: false };
const iso = ms => new Date(ms).toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ACHIA = Date.parse('2026-12-02T07:21:59.971Z');           // TEKLA pressed Achia
const BEFORE = Date.parse('2026-12-01T15:45:56.581Z');          // its last check-in: the evening before
const HEARD = Date.parse('2026-12-02T09:59:24.674Z');           // the check-in that finally got through
const shopPhone = last => ({ imei: '351555818189936', state: 'released', state_by: 'TEKLA',
  state_at: iso(ACHIA), released_at: iso(ACHIA), reported: 'locked', last_seen: last == null ? null : iso(last) });

test('a released phone that has not checked in since has NOT been told, however long ago that was', () => {
  assert.deepEqual(releaseHearing(shopPhone(BEFORE)), { state: 'pending', heardAt: null });
  assert.equal(spokeSinceRelease(shopPhone(BEFORE)), false);
  // The same instant is not "after": the strict test the two older guards have always used.
  assert.equal(releaseHearing(shopPhone(ACHIA)).state, 'pending');
  assert.equal(releaseHearing(shopPhone(ACHIA + 1)).state, 'heard');
});

test('a check-in after the release is "heard", and carries that check-in\'s own time', () => {
  const row = shopPhone(HEARD);
  assert.equal(spokeSinceRelease(row), true);
  assert.deepEqual(releaseHearing(row), { state: 'heard', heardAt: HEARD });
});

test('the reading stops at those two facts: no "quiet", no verdict that the phone let go', () => {
  // The same row a week later reads exactly the same. Silence is not evidence the register has.
  const r = releaseHearing(shopPhone(HEARD));
  assert.deepEqual(Object.keys(r).sort(), ['heardAt', 'state']);
  assert.equal(releaseHearing.length, 1, 'no clock goes in: nothing about this reading depends on how long ago it was');
  const core = fs.readFileSync(new URL('../api/_lib/device-core.js', import.meta.url), 'utf8');
  const fn = core.slice(core.indexOf('export function releaseHearing'), core.indexOf('/* THE FOUR LINES ON A LOCKED PHONE'));
  assert.ok(fn.length > 0 && !/quiet|QUIET|nowMs|Date\.now/.test(fn), 'a time-based verdict is back in releaseHearing');
  for (const f of ['../api/portal.js', '../public/portal.html']) {
    const code = fs.readFileSync(new URL(f, import.meta.url), 'utf8')
      .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.ok(!/releaseQuiet|kimya tangu hapo|RELEASE_QUIET/.test(code), f + ' draws silence as a verdict again');
  }
});

test('no reading at all for a row there is nothing true to say about', () => {
  for (const state of ['enrolled', 'locked', 'lost', '', undefined]) {
    assert.equal(releaseHearing({ ...shopPhone(HEARD), state }), null, 'state ' + state);
  }
  // Shifted to the other office: it said so itself and beats there now. Not ours to describe.
  assert.equal(releaseHearing({ ...shopPhone(HEARD), state_by: 'shift' }), null);
  // Released, but nothing on the row says when: no reading rather than a guess.
  assert.equal(releaseHearing({ state: 'released', last_seen: iso(HEARD) }), null);
  assert.equal(releaseHearing({ state: 'released', released_at: 'not a date', last_seen: iso(HEARD) }), null);
  /* NEVER ONCE CHECKED IN. There is nothing on that handset for a release to reach, and
     "waiting to hear -- needs working internet" would be a lie about it; the row already says
     "hajawahi". It must not sit in the count of phones waiting, either. */
  assert.equal(releaseHearing(shopPhone(null)), null);
  assert.equal(releaseHearing({ ...shopPhone(HEARD), last_seen: 'garbage' }), null);
  assert.equal(releaseHearing(null), null);
  assert.equal(releaseHearing(undefined), null);
  assert.equal(spokeSinceRelease(null), false);
  assert.equal(spokeSinceRelease({}), false);
});

test('released_at where the read has it, state_at where it does not: the same instant either way', () => {
  // The Devices list reads state_at and not released_at; the two guards read released_at only.
  const listRow = { state: 'released', state_by: 'TEKLA', state_at: iso(ACHIA), last_seen: iso(HEARD) };
  const guardRow = { state: 'released', state_by: 'TEKLA', released_at: iso(ACHIA), last_seen: iso(HEARD) };
  assert.deepEqual(releaseHearing(listRow), releaseHearing(guardRow));
  assert.equal(spokeSinceRelease(listRow), true);
  assert.equal(spokeSinceRelease(guardRow), true);
  assert.equal(spokeSinceRelease({ ...guardRow, last_seen: iso(BEFORE) }), false);
  // PostgREST's own spelling of a timestamptz.
  assert.equal(spokeSinceRelease({ released_at: '2026-12-02T07:21:59.971+00:00', last_seen: '2026-12-02T09:59:24.674+00:00' }), true);
});

test('the Devices list says which released phones have been told, and counts the ones that have not', async () => {
  const now = Date.now();
  const d = fakeDb({
    devices: [
      // Released an hour ago; last spoke yesterday. Somebody may be standing in a shop with it.
      { imei: 'R1', state: 'released', state_by: 'TEKLA', state_at: iso(now - 3600_000),
        released_at: iso(now - 3600_000), reported: 'locked', last_seen: iso(now - 20 * 3600_000) },
      // Released an hour ago; checked in two minutes ago.
      { imei: 'R2', state: 'released', state_by: 'TEKLA', state_at: iso(now - 3600_000),
        released_at: iso(now - 3600_000), reported: 'locked', last_seen: iso(now - 120_000) },
      // Released yesterday; one check-in after it, then nothing.
      { imei: 'R3', state: 'released', state_by: 'TEKLA', state_at: iso(now - 30 * 3600_000),
        released_at: iso(now - 30 * 3600_000), reported: 'locked', last_seen: iso(now - 29 * 3600_000) },
      // Released and never once spoke: nothing on the handset to tell.
      { imei: 'R4', state: 'released', state_by: 'TEKLA', state_at: iso(now - 3600_000),
        released_at: iso(now - 3600_000), reported: null, last_seen: null },
      { imei: 'L1', state: 'locked', reported: 'locked', last_seen: iso(now - 60_000) },
      { imei: 'E1', state: 'enrolled', reported: 'unlocked', last_seen: iso(now - 60_000) },
    ],
    device_events: [], settings: [],
  });
  const r = await _FNS.deviceList(d, ADMIN, {});
  const by = Object.fromEntries(r.rows.map(x => [x.imei, x]));

  assert.equal(by.R1.releaseState, 'pending');
  assert.equal(by.R1.releaseHeardAt, null);

  assert.equal(by.R2.releaseState, 'heard');
  assert.equal(by.R2.releaseHeardAt, by.R2.seenAt, 'the moment it heard IS its last check-in, on the same clock');
  assert.equal(by.R2.releaseHeardAt, now - 120_000);

  assert.equal(by.R3.releaseState, 'heard');
  assert.equal(by.R3.releaseHeardAt, now - 29 * 3600_000, 'a day of silence changes nothing about what the row knows');

  assert.equal(by.R4.releaseState, null, 'a phone that never spoke gets no reading');
  assert.equal(by.R4.neverSeen, true, 'the row already says so in its own column');

  assert.equal(by.L1.releaseState, null, 'a phone nobody released has no release reading');
  assert.equal(by.E1.releaseState, null);
  assert.ok(!('releaseQuiet' in by.R3), 'no verdict rides on the wire');

  assert.equal(r.counts.released, 4, 'all four are released as far as the OFFICE is concerned');
  assert.equal(r.counts.releasePending, 1, 'one of them has spoken before and has not been told; the never-spoke row is not "waiting"');
});

test('a phone that shifted to the other office gets no release reading, even when a search finds it', async () => {
  const now = Date.now();
  const d = fakeDb({
    devices: [{ imei: '350000000000001', state: 'released', state_by: 'shift', state_at: iso(now - 3600_000),
      released_at: iso(now - 3600_000), reported: 'unlocked', last_seen: iso(now - 7200_000) }],
    device_events: [], settings: [],
  });
  const r = await _FNS.deviceList(d, ADMIN, { q: '350000000000001' });
  assert.equal(r.rows.length, 1, 'an IMEI search still finds a phone that has gone');
  assert.equal(r.rows[0].shiftedAway, true);
  assert.equal(r.rows[0].releaseState, null, 'it is the other office\'s phone now; "not heard yet" would be a lie about it');
  assert.equal(r.counts.releasePending, 0);
});

test('the search box gives a released phone the same reading, with the exact moment, and never its token', async () => {
  const now = Date.now();
  const heardAt = now - 9 * 3600_000;                            // hours ago, not "just now"
  const d = fakeDb({
    devices: [
      { imei: '351555818189936', item: 'A07', holder: 'SIMON MWANGASA', state: 'released', state_by: 'TEKLA',
        state_at: iso(now - 12 * 3600_000), released_at: iso(now - 12 * 3600_000), reported: 'locked',
        enrol_token: 'SECRET-TOKEN', last_seen: iso(now - 29 * 3600_000) },
      { imei: '351555818189937', item: 'A07', holder: 'SIMON MWANGASA', state: 'released', state_by: 'TEKLA',
        state_at: iso(now - 12 * 3600_000), released_at: iso(now - 12 * 3600_000), reported: 'locked',
        enrol_token: 'SECRET-TOKEN-2', last_seen: iso(heardAt) },
    ],
    device_events: [], settings: [], watu_loans: [], hoop_agents: [], hoop_aged_stock: [],
  });
  const r = await _FNS.globalSearch(d, ADMIN, { q: '35155581818993' });
  const by = Object.fromEntries((r.devices || []).map(x => [x.imei, x]));
  assert.equal(by['351555818189936'].releaseState, 'pending');
  assert.equal(by['351555818189936'].releaseHeardAt, null);
  assert.equal(by['351555818189937'].releaseState, 'heard');
  assert.equal(by['351555818189937'].releaseHeardAt, heardAt, 'the time it heard is the row\'s check-in, not the moment of the search');
  assert.ok(!JSON.stringify(r).includes('SECRET-TOKEN'), 'globalSearch leaked enrol_token into its results');
});

/* ------------------------------------------------------------------------------------------
   THE CHECK-IN IS STAMPED WHEN ITS ROW READ RETURNED.

   Found by review of the reading above. beat() used to stamp last_seen with the moment the
   request ARRIVED, before its row was read. Press Achia while that read is in flight and the
   phone is answered `retire` on a check-in stamped BEFORE the release -- and because a freed
   phone never speaks again, the row would say "not heard yet" for good, about a handset that
   is free. The reviewer held a read open across an Achia to show it; that is this test.
   ------------------------------------------------------------------------------------------ */
function holdTheTokenRead(d) {
  let open; const gate = new Promise(r => { open = r; });
  const realFrom = d.from.bind(d);
  let armed = true;
  d.from = (t) => {
    const q = realFrom(t);
    if (t === 'devices' && armed) {
      const realEq = q.eq.bind(q);
      q.eq = (col, v) => {
        const r = realEq(col, v);
        if (col === 'enrol_token' && armed) {
          armed = false;
          const realThen = r.then.bind(r);
          r.then = (ok, no) => gate.then(() => realThen(ok, no));
        }
        return r;
      };
    }
    return q;
  };
  return open;
}

test('a check-in whose read crossed an Achia is stamped after it: the phone was told, and the row says so', async () => {
  const now = Date.now();
  const d = fakeDb({ devices: [{ imei: 'A1', state: 'locked', state_by: 'TEKLA', state_at: iso(now - 86400_000),
    reported: 'locked', enrol_token: 'tokA', last_seen: iso(now - 60_000) }], device_events: [], settings: [] });
  const open = holdTheTokenRead(d);

  const beat = deviceApi(d, 'dev_beat', [{ token: 'tokA', locked: true }]);   // the request arrives...
  await sleep(5);
  const set = await _FNS.deviceSetState(d, ADMIN, { imeis: ['A1'], state: 'released', reason: 'loan cleared' });
  assert.equal(set.changed, 1);                                                // ...the office presses Achia...
  await sleep(5);                                                              // (the wire: a read is never instant)
  open();                                                                      // ...and only now does the read land.
  const reply = await beat;

  assert.equal(reply.retire, true, 'the phone was answered with the release');
  const row = d._dump('devices')[0];
  assert.ok(Date.parse(row.last_seen) > Date.parse(row.state_at),
    'the check-in that carried the release is stamped after it: ' + row.last_seen + ' vs ' + row.state_at);
  const list = await _FNS.deviceList(d, ADMIN, {});
  assert.equal(list.rows[0].releaseState, 'heard', 'a freed phone never speaks again -- this row had one chance to be right');
  assert.equal(list.counts.releasePending, 0);
});

/* AND THE OTHER WAY ROUND, found by the review of that fix. The database answers the read with
   `locked`; Achia lands while that answer is on the wire back. The phone is told to LOCK. A
   late stamp on every beat would put that check-in after a release the phone never heard of
   and paint it green -- the lie this whole reading exists to remove, on a wider window than
   the one the fix closed. So only a beat whose own read saw the release is stamped late. */
function snapshotThenHold(d) {
  let open; const gate = new Promise(r => { open = r; });
  const realFrom = d.from.bind(d);
  let armed = true;
  d.from = (t) => {
    const q = realFrom(t);
    if (t === 'devices' && armed) {
      const realEq = q.eq.bind(q);
      q.eq = (col, v) => {
        const r = realEq(col, v);
        if (col === 'enrol_token' && armed) {
          armed = false;
          const realThen = r.then.bind(r);
          r.then = (ok, no) => {
            const snap = new Promise((res, rej) => realThen(res, rej));   // the database answers now...
            return gate.then(() => snap).then(ok, no);                    // ...and the answer arrives later
          };
        }
        return r;
      };
    }
    return q;
  };
  return open;
}

test('a check-in answered `lock` just before an Achia landed does NOT read as told', async () => {
  const now = Date.now();
  const d = fakeDb({ devices: [{ imei: 'A2', state: 'locked', state_by: 'TEKLA', state_at: iso(now - 86400_000),
    reported: 'locked', enrol_token: 'tokA2', last_seen: iso(now - 20 * 3600_000) }], device_events: [], settings: [] });
  const open = snapshotThenHold(d);

  const beat = deviceApi(d, 'dev_beat', [{ token: 'tokA2', locked: true }]);  // read answered with LOCKED...
  await sleep(5);
  await _FNS.deviceSetState(d, ADMIN, { imeis: ['A2'], state: 'released', reason: 'loan cleared' });
  await sleep(5);
  open();                                                                      // ...and delivered after the Achia
  const reply = await beat;

  assert.equal(reply.retire, false, 'this phone was not told');
  assert.equal(reply.command, 'lock');
  const row = d._dump('devices')[0];
  assert.ok(Date.parse(row.last_seen) < Date.parse(row.state_at),
    'a check-in that carried the OLD order keeps the time it arrived: ' + row.last_seen + ' vs ' + row.state_at);
  const list = await _FNS.deviceList(d, ADMIN, {});
  assert.equal(list.rows[0].releaseState, 'pending', 'still showing the lock screen: the row must not go green');
  assert.equal(list.counts.releasePending, 1);
});

test('a caller that hands in its own clock still gets exactly that moment', async () => {
  // Every other test in this suite fixes the time; the live clock is read only when none is given.
  const NOW = Date.parse('2026-08-24T12:00:00Z');
  const d = fakeDb({ devices: [{ imei: 'B1', state: 'enrolled', enrol_token: 'tokB', reported: null, last_seen: null }],
    device_events: [], settings: [] });
  await deviceApi(d, 'dev_beat', [{ token: 'tokB', locked: false }], NOW);
  assert.equal(d._dump('devices')[0].last_seen, iso(NOW));
  // And with no clock handed in, the stamp is the live one -- never earlier than the call.
  const before = Date.now();
  await deviceApi(d, 'dev_beat', [{ token: 'tokB', locked: false }]);
  assert.ok(Date.parse(d._dump('devices')[0].last_seen) >= before);
  // An injected clock wins even on a released row: the late stamp is for the live path only.
  const r = fakeDb({ devices: [{ imei: 'B2', state: 'released', state_by: 'TEKLA', state_at: iso(NOW - 3600_000),
    released_at: iso(NOW - 3600_000), enrol_token: 'tokB2', reported: 'locked', last_seen: iso(NOW - 7200_000) }],
    device_events: [], settings: [] });
  assert.equal((await deviceApi(r, 'dev_beat', [{ token: 'tokB2', locked: true }], NOW)).retire, true);
  assert.equal(r._dump('devices')[0].last_seen, iso(NOW));
  const core = fs.readFileSync(new URL('../api/_lib/device-core.js', import.meta.url), 'utf8');
  assert.match(core, /const at = new Date\(live && S\(dev\.state\) === 'released' \? Date\.now\(\) : nowMs\)\.toISOString\(\);/,
    'beat() reads the clock again only on the live path, and only when its own read saw the release');
  assert.match(core, /const live = nowMs == null;\s*\n\s*if \(live\) nowMs = Date\.now\(\);/);
});

/* ------------------------------------------------------------------------------------------
   THE TWO OLDER GUARDS. They compare the same two moments and decide exactly as they did;
   what changed is that they ask the one rule, and that their words are now true of a phone
   that let go as it should.
   ------------------------------------------------------------------------------------------ */
const released = (o = {}) => ({ imei: o.imei || 'G1', state: 'released', state_by: 'TEKLA',
  state_at: iso(o.freed), released_at: iso(o.freed), reported: 'unlocked', enrol_token: 'tokG',
  last_seen: o.seen == null ? null : iso(o.seen) });

test('Futa: a released row is held for 36 hours after a check-in that followed the release, and says why truthfully', async () => {
  const now = Date.now();
  // One check-in a minute after the release, an hour ago: every correctly freed phone looks like this.
  const d = fakeDb({ devices: [released({ freed: now - 3660_000, seen: now - 3600_000 })], device_events: [], settings: [] });
  let err = null;
  try { await _FNS.deviceDelete(d, ADMIN, { imei: 'G1' }); } catch (e) { err = e; }
  assert.ok(err, 'the row must not be deletable yet');
  assert.equal(d._dump('devices').length, 1, 'and nothing was deleted');
  const msg = String(err.message);
  assert.match(msg, /checked in AFTER it was released/);
  assert.match(msg, /baada ya kuachiwa/);
  assert.match(msg, /If it is still checking in/, 'the refusal is conditional: the row cannot tell a freed phone from a refused one');
  assert.match(msg, /36/);
  assert.ok(!/This handset was told to release but is STILL Device Owner/.test(msg),
    'it must not assert that the step-down was refused: that was shown about every phone that let go properly');
});

test('Futa: the hold lapses, and a release the phone never heard is not held by it', async () => {
  const now = Date.now();
  // The same phone 37 hours after its last check-in: gone quiet for good.
  const old = fakeDb({ devices: [released({ freed: now - 38 * 3600_000, seen: now - 37 * 3600_000 })], device_events: [], settings: [] });
  assert.equal((await _FNS.deviceDelete(old, ADMIN, { imei: 'G1' })).ok, true);
  assert.equal(old._dump('devices').length, 0);
  // Last spoke BEFORE the release: this guard has nothing to say about it.
  const unheard = fakeDb({ devices: [released({ freed: now - 3600_000, seen: now - 7200_000 })], device_events: [], settings: [] });
  assert.equal((await _FNS.deviceDelete(unheard, ADMIN, { imei: 'G1' })).ok, true);
});

test('Funga on a released phone that has not checked in since still asks -- and no longer says it "is not listening"', async () => {
  const now = Date.now();
  const d = fakeDb({ devices: [released({ freed: now - 3600_000, seen: now - 7200_000 })], device_events: [], settings: [] });
  let err = null;
  try { await _FNS.deviceSetState(d, ADMIN, { imeis: ['G1'], state: 'locked', reason: 'x' }); } catch (e) { err = e; }
  assert.ok(err && err.status === 409 && err.code === 'RELEASED_NOT_LISTENING', 'the question is still asked');
  assert.deepEqual(err.imeis, ['G1']);
  const msg = String(err.message);
  assert.match(msg, /has not checked in since/);
  assert.match(msg, /haijaongea na ofisi tangu hapo/);
  assert.match(msg, /the lock will replace the release at its next check-in/,
    'a phone that has not been told is still managed: the lock would be collected');
  assert.ok(!/no longer listening|haisikii tena/.test(msg), 'the old verdict is gone');
  assert.equal(d._dump('devices')[0].state, 'released', 'and nothing was written without the confirmation');
  // Confirmed, it goes through as it always did.
  const forced = await _FNS.deviceSetState(d, ADMIN, { imeis: ['G1'], state: 'locked', reason: 'x', force: true });
  assert.equal(forced.changed, 1);
});

test('Funga on a released phone that HAS checked in since goes through without asking, as before', async () => {
  // Unchanged behaviour, pinned because the manual now says in so many words that it is unchanged.
  const now = Date.now();
  const d = fakeDb({ devices: [released({ freed: now - 3660_000, seen: now - 3600_000 })], device_events: [], settings: [] });
  const r = await _FNS.deviceSetState(d, ADMIN, { imeis: ['G1'], state: 'locked', reason: 'x' });
  assert.equal(r.changed, 1);
});

test('"has it checked in since it was released" is asked in ONE place', () => {
  const portal = fs.readFileSync(new URL('../api/portal.js', import.meta.url), 'utf8');
  const code = portal.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.ok(!/spoke\s*>\s*freed|spokeAt\s*>\s*freedAt/.test(code),
    'a second, hand-written "spoke after release" comparison is back in portal.js');
  assert.equal((code.match(/spokeSinceRelease\(/g) || []).length, 2,
    'the Funga-on-released guard and the Futa guard both ask the one rule');
  assert.equal((code.match(/releaseHearing\(/g) || []).length, 3,
    'the Devices list, the search box and the New Stock pane all ask the one rule');
  // No query was added for it: the lists read columns they already had.
  assert.match(portal, /const CORE = 'imei, item, holder, state, state_reason, state_at, state_by, reported, '/);
  assert.match(portal, /const DEV_CORE = 'imei, item, holder, state, state_by, state_at, last_seen, /);
  // The rule is a pure reading of a row.
  const core = fs.readFileSync(new URL('../api/_lib/device-core.js', import.meta.url), 'utf8');
  const fn = core.slice(core.indexOf('function releasedMs'), core.indexOf('/* THE FOUR LINES ON A LOCKED PHONE'));
  assert.ok(fn.length > 0 && !/\bdb\b|await/.test(fn), 'the release reading must stay pure');
});

/* ------------------------------------------------------------------------------------------
   THE SCREEN. One wording, used wherever a released phone is drawn -- lifted out of the page
   and run, so what is asserted is what an operator reads.
   ------------------------------------------------------------------------------------------ */
const page = fs.readFileSync(new URL('../public/portal.html', import.meta.url), 'utf8');
const pageCode = page.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
function fnSrc(name) {
  const at = page.indexOf('function ' + name + '(');
  assert.ok(at > 0, name + ' is not defined in portal.html any more');
  return page.slice(at, page.indexOf('\n}', at) + 2) + '\n';
}
const ui = new Function(['esc', 'clock', 'devReleasedWords_', 'devReleasedNote_', 'devReleasedChip_'].map(fnSrc).join('')
  + 'return { clock: clock, words: devReleasedWords_, note: devReleasedNote_, chip: devReleasedChip_ };')();

test('the chip is amber and says "not heard yet" until the phone checks in, then green with the time', () => {
  const pending = { state: 'released', releaseState: 'pending', releaseHeardAt: null };
  assert.equal(ui.words(pending), 'imeachiwa · bado haijasikia');
  assert.match(ui.chip(pending), /^<span class="chip warn" title="[^"]+">imeachiwa · bado haijasikia<\/span>$/);

  const heard = { state: 'released', releaseState: 'heard', releaseHeardAt: HEARD };
  assert.equal(ui.words(heard), 'imeachiwa · imesikia ' + ui.clock(HEARD));
  assert.ok(ui.clock(HEARD).length > 0, 'the time it heard is a real clock, not an empty string');
  assert.match(ui.chip(heard), /^<span class="chip ok" title="[^"]+">imeachiwa · imesikia [0-9/: ]+<\/span>$/,
    'green with the time, and nothing under it: no line that reads silence as a verdict');
});

test('the notes say what is known and what is not, in both languages', () => {
  const pending = ui.note({ releaseState: 'pending' });
  // The half the desk reads first.
  assert.match(pending, /Simu haijaongea na ofisi tangu iachiwe, kwa hiyo haijapewa agizo hili/);
  assert.match(pending, /Simu iliyotolewa kwa kebo haiongei tena: hiyo iko huru ingawa mstari huu unabaki/);
  assert.match(pending, /has not checked in since it was released, so it has not been given this order/);
  assert.match(pending, /working internet/);
  assert.match(pending, /freed by cable never checks in again: it is free although this line stays/);
  assert.ok(!/nothing has changed on it|hakuna kilichobadilika/.test(pending),
    'it must not assert nothing has changed: a phone freed by cable looks exactly like this');

  const heard = ui.note({ releaseState: 'heard' });
  assert.match(heard, /Simu iliyojiachia haiongei tena, kwa hiyo saa hii husimama/);
  assert.match(heard, /Ukiangalia tena na saa imesogea, simu haikujiachia: itoe kwa kebo/);
  assert.match(heard, /If you look again and it has moved, the phone did not let go: release it by cable/);
  assert.match(heard, /The register cannot see more than that/);
  assert.ok(!/dakika 15|15 minutes|imejiachia —|usifanye kitu/.test(heard), 'no window, and no instruction to do nothing');
});

test('a row the server gave no reading for keeps the plain chip, exactly as before', () => {
  const plain = '<span class="chip ok">imeachiwa</span>';
  for (const r of [{ state: 'released' }, { state: 'released', releaseState: null }, {}, null, undefined]) {
    assert.equal(ui.chip(r), plain);
    assert.equal(ui.words(r), 'imeachiwa');
    assert.equal(ui.note(r), '');
  }
});

test('nothing the server sends can break out of the chip', () => {
  const evil = { releaseState: 'heard', releaseHeardAt: '"><img src=x onerror=alert(1)>' };
  assert.ok(!/<img/.test(ui.chip(evil)), 'the time goes through clock(), which only ever prints digits');
  assert.equal(ui.words(evil), 'imeachiwa · imesikia ', 'a moment that is not a number shows as no time at all');
  assert.match(page, /var w=esc\(devReleasedWords_\(r\)\), note=esc\(devReleasedNote_\(r\)\);/,
    'and both go through esc() on the way into the markup regardless');
});

test('every place a released phone is drawn uses the one wording', () => {
  // The literal green chip exists once -- inside the helper.
  assert.equal(page.split('<span class="chip ok">imeachiwa</span>').length - 1, 1);
  assert.match(page, /:x\.state==='released'\?devReleasedChip_\(x\)/, 'the search result asks the helper');
  assert.match(page, /:r\.state==='released'\?devReleasedChip_\(r\)/, 'the Devices table asks the helper');
  assert.match(page, /:r\.state==='released'\?devReleasedWords_\(r\):r\.state==='lost'/, 'the drawer says it in the same words');
  // The drawer spells the note out, and actually DRAWS it -- not just computes it.
  assert.match(page, /var relNote=r\.state==='released'\?devReleasedNote_\(r\):'';/);
  assert.match(page, /\+\(relNote\?'<div class="mut"[^']*'\+esc\(relNote\)\+'<\/div>':''\)/,
    'the note reaches the drawer markup');
  // New Stock: "Achia" there is the order; a reading, where there is one, is drawn in the same words.
  assert.match(page, /: \(r\.status==='achia'&&r\.releaseState\) \? devReleasedChip_\(r\)\s*\n\s*: '<span class="chip '\+\(NS_CLS\[r\.status\]\|\|''\)/);
  // A shifted phone keeps its own chip: the helper is only reached after that branch.
  const row = page.slice(page.indexOf("var st=r.state==='locked'?(r.lockState==='pending'?'<span class=\"chip warn\">imeagizwa"),
    page.indexOf(":r.state==='released'?devReleasedChip_(r)"));
  assert.match(row, /:r\.shiftedAway\?/, 'shifted-away is decided before released');
  // The tile says how many are waiting, in the same shape as the lock tile's unconfirmed count.
  assert.match(page, /\(\(c\.releasePending\|\|0\)\?money\(c\.releasePending\)\+' bado hazijasikia':'mkopo umeisha'\)/);
  // And the Funga question on the page no longer tells the operator the phone has left.
  assert.ok(!/ilishaacha kuwa chini ya udhibiti|so they are not listening|haitasikia agizo hili/.test(pageCode),
    'the dialog still says a released phone that has not checked in "is not listening"');
  assert.match(pageCode, /These were released and have not checked in since\. If our app is still on the phone/);
});
