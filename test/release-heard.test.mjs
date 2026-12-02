import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fakeDb } from './fake-db.mjs';
import { releaseHearing, spokeSinceRelease, RELEASE_QUIET_MS } from '../api/_lib/device-core.js';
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
   release, `heard` from then on, and `quiet` once it has been silent a quarter of an hour,
   which is what a freed handset does and a refused one does not.

   The times below are that phone's own, off the production row.
   ========================================================================================= */
const ADMIN = { code: 'X', name: 'Peter', role: 'ADMIN', teams: null, tabs: ['upload', 'settings'], readOnly: false };
const iso = ms => new Date(ms).toISOString();
const ACHIA = Date.parse('2026-12-02T07:21:59.971Z');           // TEKLA pressed Achia
const BEFORE = Date.parse('2026-12-01T15:45:56.581Z');          // its last check-in: the evening before
const HEARD = Date.parse('2026-12-02T09:59:24.674Z');           // the check-in that finally got through
const shopPhone = last => ({ imei: '351555818189936', state: 'released', state_by: 'TEKLA',
  state_at: iso(ACHIA), released_at: iso(ACHIA), reported: 'locked', last_seen: last == null ? null : iso(last) });

test('a released phone that has not checked in since has NOT heard it, however long ago that was', () => {
  // 08:52 UTC, an hour and a half after the release: the moment the office asked what was wrong.
  const at = Date.parse('2026-12-02T08:52:24Z');
  assert.deepEqual(releaseHearing(shopPhone(BEFORE), at), { state: 'pending', heardAt: null, quiet: false });
  assert.equal(spokeSinceRelease(shopPhone(BEFORE)), false);
  // A phone that has never spoken at all has not heard either.
  assert.deepEqual(releaseHearing(shopPhone(null), at), { state: 'pending', heardAt: null, quiet: false });
  // The same instant is not "after": a beat that carried the old order must not read as heard.
  assert.equal(releaseHearing(shopPhone(ACHIA), at).state, 'pending');
  assert.equal(releaseHearing(shopPhone(ACHIA + 1), at).state, 'heard');
});

test('the first check-in after the release is "heard", with its own time; silence after it is "quiet"', () => {
  const row = shopPhone(HEARD);
  assert.equal(spokeSinceRelease(row), true);
  // One minute later: heard, but too soon to say it went quiet.
  assert.deepEqual(releaseHearing(row, HEARD + 60_000), { state: 'heard', heardAt: HEARD, quiet: false });
  // The boundary is the constant, not a number repeated here.
  assert.equal(releaseHearing(row, HEARD + RELEASE_QUIET_MS - 1).quiet, false);
  assert.equal(releaseHearing(row, HEARD + RELEASE_QUIET_MS).quiet, true);
  // 16:53 UTC, the second look: seven hours of silence -- what a freed handset looks like.
  assert.deepEqual(releaseHearing(row, Date.parse('2026-12-02T16:53:48Z')),
    { state: 'heard', heardAt: HEARD, quiet: true });
  assert.equal(RELEASE_QUIET_MS, 15 * 60 * 1000, 'a quarter of an hour: longer than any pace a live phone checks in at');
});

test('only a plain release gets a reading: not another state, not a phone that shifted office, not a row with no moment', () => {
  const now = HEARD + 60_000;
  for (const state of ['enrolled', 'locked', 'lost', '', undefined]) {
    assert.equal(releaseHearing({ ...shopPhone(HEARD), state }, now), null, 'state ' + state);
  }
  // Shifted to the other office: it said so itself and beats there now. Not ours to describe.
  assert.equal(releaseHearing({ ...shopPhone(HEARD), state_by: 'shift' }, now), null);
  // Released, but nothing on the row says when: no reading rather than a guess.
  assert.equal(releaseHearing({ state: 'released', last_seen: iso(HEARD) }, now), null);
  assert.equal(releaseHearing({ state: 'released', released_at: 'not a date', last_seen: iso(HEARD) }, now), null);
  assert.equal(releaseHearing(null, now), null);
  assert.equal(releaseHearing(undefined, now), null);
  assert.equal(spokeSinceRelease(null), false);
  assert.equal(spokeSinceRelease({}), false);
  // A last_seen that will not parse is not a check-in.
  assert.equal(releaseHearing({ ...shopPhone(HEARD), last_seen: 'garbage' }, now).state, 'pending');
});

test('released_at where the read has it, state_at where it does not: the same instant either way', () => {
  const now = HEARD + 60_000;
  // The Devices list reads state_at and not released_at; the two guards read released_at only.
  const listRow = { state: 'released', state_by: 'TEKLA', state_at: iso(ACHIA), last_seen: iso(HEARD) };
  const guardRow = { state: 'released', state_by: 'TEKLA', released_at: iso(ACHIA), last_seen: iso(HEARD) };
  assert.deepEqual(releaseHearing(listRow, now), releaseHearing(guardRow, now));
  assert.equal(spokeSinceRelease(listRow), true);
  assert.equal(spokeSinceRelease(guardRow), true);
  assert.equal(spokeSinceRelease({ ...guardRow, last_seen: iso(BEFORE) }), false);
});

test('the Devices list says which released phones have heard, and counts the ones that have not', async () => {
  const now = Date.now();
  const d = fakeDb({
    devices: [
      // Released an hour ago; last spoke yesterday. Somebody may be standing in a shop with it.
      { imei: 'R1', state: 'released', state_by: 'TEKLA', state_at: iso(now - 3600_000),
        released_at: iso(now - 3600_000), reported: 'locked', last_seen: iso(now - 20 * 3600_000) },
      // Released an hour ago; checked in two minutes ago. Heard -- too soon to call it quiet.
      { imei: 'R2', state: 'released', state_by: 'TEKLA', state_at: iso(now - 3600_000),
        released_at: iso(now - 3600_000), reported: 'locked', last_seen: iso(now - 120_000) },
      // Released yesterday; one check-in after it, then nothing. Heard, and quiet since.
      { imei: 'R3', state: 'released', state_by: 'TEKLA', state_at: iso(now - 30 * 3600_000),
        released_at: iso(now - 30 * 3600_000), reported: 'locked', last_seen: iso(now - 29 * 3600_000) },
      // Released and never once spoke.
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
  assert.equal(by.R1.releaseQuiet, false);

  assert.equal(by.R2.releaseState, 'heard');
  assert.equal(by.R2.releaseHeardAt, by.R2.seenAt, 'the moment it heard IS its last check-in, on the same clock');
  assert.equal(by.R2.releaseQuiet, false, 'two minutes is too soon to say it went quiet');

  assert.equal(by.R3.releaseState, 'heard');
  assert.equal(by.R3.releaseQuiet, true, 'silent for a day after hearing: what a freed handset does');

  assert.equal(by.R4.releaseState, 'pending', 'never spoke is not heard');

  assert.equal(by.L1.releaseState, null, 'a phone nobody released has no release reading');
  assert.equal(by.E1.releaseState, null);
  assert.equal(by.L1.releaseQuiet, false);

  assert.equal(r.counts.released, 4, 'all four are released as far as the OFFICE is concerned');
  assert.equal(r.counts.releasePending, 2, 'and two of them have not been told');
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

test('the search box gives a released phone the same reading, and still never its token', async () => {
  const now = Date.now();
  const d = fakeDb({
    devices: [
      { imei: '351555818189936', item: 'A07', holder: 'SIMON MWANGASA', state: 'released', state_by: 'TEKLA',
        state_at: iso(now - 5400_000), released_at: iso(now - 5400_000), reported: 'locked',
        enrol_token: 'SECRET-TOKEN', last_seen: iso(now - 17 * 3600_000) },
      { imei: '351555818189937', item: 'A07', holder: 'SIMON MWANGASA', state: 'released', state_by: 'TEKLA',
        state_at: iso(now - 5400_000), released_at: iso(now - 5400_000), reported: 'locked',
        enrol_token: 'SECRET-TOKEN-2', last_seen: iso(now - 60_000) },
    ],
    device_events: [], settings: [], watu_loans: [], hoop_agents: [], hoop_aged_stock: [],
  });
  const r = await _FNS.globalSearch(d, ADMIN, { q: '35155581818993' });
  const by = Object.fromEntries((r.devices || []).map(x => [x.imei, x]));
  assert.equal(by['351555818189936'].releaseState, 'pending');
  assert.equal(by['351555818189937'].releaseState, 'heard');
  assert.ok(by['351555818189937'].releaseHeardAt > now - 120_000);
  assert.equal(by['351555818189937'].releaseQuiet, false);
  assert.ok(!JSON.stringify(r).includes('SECRET-TOKEN'), 'globalSearch leaked enrol_token into its results');
});

test('"has it checked in since it was released" is asked in ONE place', () => {
  const portal = fs.readFileSync(new URL('../api/portal.js', import.meta.url), 'utf8');
  const code = portal.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  // The two guards that used to compare the timestamps in their own words now ask the rule.
  assert.ok(!/spoke\s*>\s*freed|spokeAt\s*>\s*freedAt/.test(code),
    'a second, hand-written "spoke after release" comparison is back in portal.js');
  assert.equal((code.match(/spokeSinceRelease\(/g) || []).length, 2,
    'the Funga-on-released guard and the Futa guard both ask the one rule');
  assert.equal((code.match(/releaseHearing\(/g) || []).length, 2,
    'the Devices list and the search box both ask the one rule');
  // The list reads nothing more for it: state_at was already in hand, and no query was added.
  assert.match(portal, /const CORE = 'imei, item, holder, state, state_reason, state_at, state_by, reported, '/);
  // And nothing in the handset's check-in path reads or writes for it: the rule is pure.
  const core = fs.readFileSync(new URL('../api/_lib/device-core.js', import.meta.url), 'utf8');
  const fn = core.slice(core.indexOf('export function releaseHearing'), core.indexOf('/* THE FOUR LINES ON A LOCKED PHONE'));
  assert.ok(fn.length > 0 && !/\bdb\b|await/.test(fn), 'releaseHearing must stay a pure reading of a row');
  const beat = core.slice(core.indexOf('async function beat('), core.indexOf('async function shifted(') > 0
    ? core.indexOf('async function shifted(') : core.length);
  assert.ok(!/releaseHearing|spokeSinceRelease/.test(beat), 'the heartbeat does not pay for this');
});

/* ------------------------------------------------------------------------------------------
   THE SCREEN. One wording, used by the table, the search box and the drawer -- lifted out of
   the page and run, so what is asserted is what an operator reads.
   ------------------------------------------------------------------------------------------ */
const page = fs.readFileSync(new URL('../public/portal.html', import.meta.url), 'utf8');
function fnSrc(name) {
  const at = page.indexOf('function ' + name + '(');
  assert.ok(at > 0, name + ' is not defined in portal.html any more');
  return page.slice(at, page.indexOf('\n}', at) + 2) + '\n';
}
const ui = new Function(['esc', 'clock', 'devReleasedWords_', 'devReleasedNote_', 'devReleasedChip_'].map(fnSrc).join('')
  + 'return { clock: clock, words: devReleasedWords_, note: devReleasedNote_, chip: devReleasedChip_ };')();

test('the chip is amber and says "not heard yet" until the phone checks in, then green with the time', () => {
  const pending = { state: 'released', releaseState: 'pending', releaseHeardAt: null, releaseQuiet: false };
  assert.equal(ui.words(pending), 'imeachiwa · bado haijasikia');
  assert.match(ui.chip(pending), /^<span class="chip warn" title="[^"]+">imeachiwa · bado haijasikia<\/span>$/,
    'amber, one chip, no second line: there is no moment to show yet');
  assert.match(ui.note(pending), /has not checked in since: nothing has changed on it yet/);
  assert.match(ui.note(pending), /working internet/);

  const heard = { state: 'released', releaseState: 'heard', releaseHeardAt: HEARD, releaseQuiet: false };
  assert.equal(ui.words(heard), 'imeachiwa · imesikia ' + ui.clock(HEARD));
  assert.ok(ui.clock(HEARD).length > 0, 'the time it heard is a real clock, not an empty string');
  const chip = ui.chip(heard);
  assert.match(chip, /^<span class="chip ok" title="[^"]+">imeachiwa · imesikia [0-9/: ]+<\/span><div class="mut"[^>]*>angalia tena baada ya dk 15<\/div>$/,
    'green with the time; under it, too soon to call it quiet');
  assert.match(ui.chip({ ...heard, releaseQuiet: true }), />kimya tangu hapo<\/div>$/,
    'and once it has been silent a quarter of an hour, the line says so');
  assert.match(ui.note(heard), /still checking in more than 15 minutes later it did not/,
    'the note says what "heard" does not prove, and what to do about it');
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
  // releaseHeardAt is a number on the wire; a string there must not become markup.
  const evil = { releaseState: 'heard', releaseHeardAt: '"><img src=x onerror=alert(1)>', releaseQuiet: false };
  assert.ok(!/<img/.test(ui.chip(evil)), 'the time goes through clock(), which only ever prints digits');
  assert.equal(ui.words(evil), 'imeachiwa · imesikia ', 'a moment that is not a number shows as no time at all');
});

test('the table, the search box and the drawer all use the one wording', () => {
  // The literal green chip exists once -- inside the helper -- so no renderer can go back to
  // showing a bare "imeachiwa" for a release the phone has not heard.
  assert.equal(page.split('<span class="chip ok">imeachiwa</span>').length - 1, 1);
  assert.match(page, /:x\.state==='released'\?devReleasedChip_\(x\)/, 'the search result asks the helper');
  assert.match(page, /:r\.state==='released'\?devReleasedChip_\(r\)/, 'the Devices table asks the helper');
  assert.match(page, /:r\.state==='released'\?devReleasedWords_\(r\):r\.state==='lost'/, 'the drawer says it in the same words');
  assert.match(page, /var relNote=r\.state==='released'\?devReleasedNote_\(r\):'';/, 'and the drawer spells the note out rather than hiding it in a tooltip');
  // A shifted phone keeps its own chip: the helper is only reached after that branch.
  const row = page.slice(page.indexOf("var st=r.state==='locked'?(r.lockState==='pending'?'<span class=\"chip warn\">imeagizwa"),
    page.indexOf(":r.state==='released'?devReleasedChip_(r)"));
  assert.match(row, /:r\.shiftedAway\?/, 'shifted-away is decided before released');
  // Escaped on the way into the markup even though clock() can only print digits: the helper
  // must stay safe if the words ever carry anything else off the row.
  assert.match(page, /var w=esc\(devReleasedWords_\(r\)\), note=esc\(devReleasedNote_\(r\)\);/);
  // The tile says how many are waiting, in the same shape as the lock tile's unconfirmed count.
  assert.match(page, /\(\(c\.releasePending\|\|0\)\?money\(c\.releasePending\)\+' bado hazijasikia':'mkopo umeisha'\)/);
});
