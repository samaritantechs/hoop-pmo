import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fakeDb } from './fake-db.mjs';
import { deviceApi, commandFor } from '../api/_lib/device-core.js';
import { _FNS } from '../api/portal.js';

const ADMIN = { code: 'X', name: 'Peter', role: 'ADMIN', teams: null, tabs: ['upload', 'settings'], readOnly: false };
const NOW = Date.parse('2026-08-24T12:00:00Z');

function fleet(rows, settings = []) {
  return fakeDb({ devices: rows, device_events: [], settings });
}

test('the command a phone is given is derived from the office\'s decision, never queued', () => {
  assert.equal(commandFor('locked'), 'lock');
  assert.equal(commandFor('enrolled'), 'unlock', 'on the registry is not the same as locked');
  assert.equal(commandFor('released'), 'unlock');
  // A phone we have written off is exactly the one that must not come back to life.
  assert.equal(commandFor('lost'), 'lock');
  assert.equal(commandFor(''), 'unlock', 'an unknown state never locks a phone by accident');
});

test('a heartbeat records what the phone says and returns what the office decided', async () => {
  const d = fleet([{ imei: 'D1', state: 'locked', state_reason: 'Stock unaccounted',
    enrol_token: 'tok1', reported: null, last_seen: null }],
    [{ key: 'DEVICE_HELP_PHONE', value: '0700000000' }]);

  const r = await deviceApi(d, 'dev_beat',
    [{ token: 'tok1', locked: true, battery: 84, android: '13', appVersion: '1.0.2' }], NOW);

  assert.equal(r.command, 'lock');
  assert.equal(r.reason, 'Stock unaccounted', 'the phone is told WHY, so the lock screen can say it');
  assert.equal(r.helpPhone, '0700000000');
  assert.match(r.message, /HOOP LIMITED/);
  assert.equal(r.imei, 'D1', 'the lock screen shows the REGISTER\'s imei, not the modem\'s');

  const row = d._dump('devices')[0];
  assert.equal(row.reported, 'locked');
  assert.equal(row.battery, 84);
  assert.equal(row.android, '13');
  assert.equal(row.app_version, '1.0.2');
  assert.equal(row.last_seen, new Date(NOW).toISOString());
  assert.equal(row.state, 'locked', 'a handset can never write the office\'s decision');

  // The registry now reads this as a CONFIRMED lock rather than a pending one.
  const list = await _FNS.deviceList(d, ADMIN, {});
  assert.equal(list.rows[0].lockState, 'confirmed');
  assert.equal(list.counts.lockPending, 0);
});

/* ---------------------------------------------------------------------------------------
   THE FOUR LINES ON A LOCKED PHONE. Every word of this screen comes down the wire, and
   these are the cases that decide whether a stranded customer can act on what they read.
   --------------------------------------------------------------------------------------- */
test('the lock screen names the company and the number, both from settings', async () => {
  const d = fleet([{ imei: '351388334583295', state: 'locked', state_reason: 'stock, unsold',
    enrol_token: 'tok1' }], [
      { key: 'DEVICE_LOCK_BRAND', value: 'HOOP LIMITED' },
      { key: 'DEVICE_HELP_PHONE', value: '0700123456' },
    ]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: true }], NOW);

  assert.equal(r.brand, 'HOOP LIMITED');
  assert.equal(r.message, 'Simu hii imefungwa na HOOP LIMITED. Wasiliana nasi kwa namba 0700123456.');
  assert.equal(r.imei, '351388334583295');
  assert.equal(r.reason, 'stock, unsold');
});

test('a rename is one settings row, not a new APK', async () => {
  const d = fleet([{ imei: 'D1', state: 'locked', state_reason: 'r', enrol_token: 'tok1' }], [
    { key: 'DEVICE_LOCK_BRAND', value: 'HOOP TANZANIA' },
    { key: 'DEVICE_HELP_PHONE', value: '0755000111' },
  ]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: true }], NOW);
  assert.equal(r.brand, 'HOOP TANZANIA');
  assert.match(r.message, /HOOP TANZANIA/, '{brand} follows the setting into the sentence');
  assert.doesNotMatch(r.message, /HOOP LIMITED/);
});

test('a custom message may place the brand and the number wherever it likes', async () => {
  const d = fleet([{ imei: 'D1', state: 'locked', state_reason: 'r', enrol_token: 'tok1' }], [
    { key: 'DEVICE_LOCK_BRAND', value: 'HOOP LIMITED' },
    { key: 'DEVICE_HELP_PHONE', value: '0700123456' },
    { key: 'DEVICE_LOCK_MESSAGE', value: 'Piga {namba} — {brand}. / Call {namba}.' },
  ]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: true }], NOW);
  assert.equal(r.message, 'Piga 0700123456 — HOOP LIMITED. / Call 0700123456.');
});

/* A sentence that promises a number and then does not give one is worse than no sentence,
   and an unset DEVICE_HELP_PHONE is the ordinary state of a fresh deployment. */
test('with no number set, the default message stops promising one', async () => {
  const d = fleet([{ imei: 'D1', state: 'locked', state_reason: 'r', enrol_token: 'tok1' }]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: true }], NOW);
  assert.equal(r.helpPhone, null);
  assert.doesNotMatch(r.message, /namba\s*\.?$/, 'no dangling "kwa namba ."');
  assert.match(r.message, /HOOP LIMITED/, 'the company still says who it is');
});

/* THE SELF-LOCK CASE, which is the reason the words go down on every beat rather than only
   alongside a lock order. A phone that locks itself on the offline grace was never told
   anything by anybody; whatever it last stored IS its lock screen.

   DEVICE_LOCK_REASON, the fallback line this case used to show, is gone --
   "DROP THE REASON FILLING AND ITS DATA SINCE THE MESSAGE IS ENOUGH". A self-lock's REASON
   line is simply blank now: the message above it already says whose phone this is. */
test('an unlocked phone is still given the words it will need if it self-locks', async () => {
  const d = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1',
    customer: 'Asha', sold_ref: 'S-1' }], [
      { key: 'DEVICE_HELP_PHONE', value: '0700123456' },
    ]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: false }], NOW);

  assert.equal(r.command, 'unlock', 'nobody has ordered anything');
  assert.match(r.message, /0700123456/, 'but the words are already on the handset');
  assert.equal(r.reason, null, 'a self-lock has no ordered reason, and there is no fallback to supply one');
});

test('an ordered reason is exactly what comes back, unaffected by settings', async () => {
  const d = fleet([{ imei: 'D1', state: 'locked', state_reason: 'Wizi — wakala Juma',
    enrol_token: 'tok1' }]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: true }], NOW);
  assert.equal(r.reason, 'Wizi — wakala Juma');
});

test('history keeps the transition, not the heartbeat', async () => {
  const d = fleet([{ imei: 'D1', state: 'locked', enrol_token: 'tok1', reported: null }]);
  const beat = locked => deviceApi(d, 'dev_beat', [{ imei: 'D1', token: 'tok1', locked }], NOW);

  await beat(false);
  assert.equal(d._dump('device_events').length, 1, 'first word from a phone is a transition');
  await beat(false);
  await beat(false);
  assert.equal(d._dump('device_events').length, 1, 'beating the same status writes no history');

  await beat(true);
  const ev = d._dump('device_events');
  assert.equal(ev.length, 2, 'the moment it actually changed IS kept');
  assert.equal(ev[1].event, 'heartbeat');
  assert.equal(ev[1].from_state, 'unlocked');
  assert.equal(ev[1].to_state, 'locked');
  assert.equal(ev[1].actor, 'device');
});

test('a phone can only ever speak for itself, and cannot talk its way free', async () => {
  const d = fleet([
    { imei: 'D1', state: 'locked', state_reason: 'unpaid', enrol_token: 'tok1' },
    { imei: 'D2', state: 'enrolled', enrol_token: 'tok2' },
  ]);

  // An unknown token and a missing one give the SAME answer -- otherwise this endpoint
  // becomes an oracle for probing which tokens are real.
  await assert.rejects(() => deviceApi(d, 'dev_beat', [{ token: 'nope' }], NOW), /Not enrolled/);
  await assert.rejects(() => deviceApi(d, 'dev_beat', [{ token: '' }], NOW), /required/);
  // A row that never got a token cannot be spoken for at all.
  const bare = fleet([{ imei: 'D9', state: 'locked', enrol_token: null }]);
  await assert.rejects(() => deviceApi(bare, 'dev_beat', [{ token: 'anything' }], NOW), /Not enrolled/);

  // A token answers for its OWN row and no other: tok2 cannot touch D1's state.
  await deviceApi(d, 'dev_beat', [{ token: 'tok2', locked: false }], NOW);
  assert.equal(d._dump('devices').find(x => x.imei === 'D1').reported, undefined,
    'D2\'s token left D1 completely untouched');

  // A phone claiming to be unlocked is still told to lock: state is the office's, not its.
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: false }], NOW);
  assert.equal(r.command, 'lock');
  assert.equal(d._dump('devices').find(x => x.imei === 'D1').state, 'locked');

  // ...and the registry surfaces the disagreement rather than believing either side.
  const list = await _FNS.deviceList(d, ADMIN, {});
  assert.equal(list.rows.find(x => x.imei === 'D1').lockState, 'pending',
    'ordered locked, reporting unlocked -- that is pending, and someone must look at it');
});

test('the handset\'s idea of its own IMEI is recorded, never acted on', async () => {
  // Dual-SIM phones have two IMEIs and getImei() differs by Android version -- so a
  // mismatch is a thing for a person to look at, not grounds to refuse the beat.
  const d = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1' }]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: false, imei: 'OTHER' }], NOW);
  assert.equal(r.command, 'unlock', 'the beat is served regardless');
  const row = d._dump('devices')[0];
  assert.equal(row.reported_imei, 'OTHER', 'kept, so somebody can see it');
  assert.equal(row.imei, 'D1', 'the registry\'s own key is never overwritten by the phone');
  assert.equal(d._dump('device_events').filter(e => /imei/i.test(e.event || '')).length, 0,
    'and it raises no event of its own -- that would cry wolf on ordinary hardware');
});

test('stock never self-locks in the dark; a phone with a customer does', async () => {
  // A shelf of boxed handsets is offline for weeks by design. Locking themselves there would
  // be a self-inflicted wound with no upside, so stock is told "never".
  const stock = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1' }]);
  const s = await deviceApi(stock, 'dev_beat', [{ token: 'tok1', locked: false }], NOW);
  assert.equal(s.graceHours, -1, 'still stock -- never self-lock');

  // Once it has gone out to somebody, silence has to mean something or airplane mode wins.
  const sold = fleet([{ imei: 'D2', state: 'enrolled', enrol_token: 'tok2', customer: 'Yuda' }]);
  const r = await deviceApi(sold, 'dev_beat', [{ token: 'tok2', locked: false }], NOW);
  assert.equal(r.graceHours, 24 * 7, 'a week by default -- generous, but not forever');

  // ...and the office can change that without shipping a new APK to every handset.
  const tuned = fakeDb({
    devices: [{ imei: 'D3', state: 'enrolled', enrol_token: 'tok3', sold_ref: 'R99' }],
    device_events: [], settings: [{ key: 'DEVICE_OFFLINE_GRACE_HOURS', value: '72' }],
  });
  const t = await deviceApi(tuned, 'dev_beat', [{ token: 'tok3', locked: false }], NOW);
  assert.equal(t.graceHours, 72);
});

test('a released phone is told to stop calling home', async () => {
  const d = fleet([{ imei: 'D1', state: 'released', enrol_token: 'tok1' }]);
  const r = await deviceApi(d, 'dev_beat', [{ imei: 'D1', token: 'tok1', locked: false }], NOW);
  assert.equal(r.command, 'unlock');
  assert.equal(r.retire, true, 'the loan cleared -- this phone is ours no longer');
  assert.equal(r.message, null, 'no lock screen words for a phone that is free');
});

test('a nonsense battery reading is dropped rather than stored', async () => {
  const d = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1', battery: 50 }]);
  await deviceApi(d, 'dev_beat', [{ imei: 'D1', token: 'tok1', locked: false, battery: 6000 }], NOW);
  assert.equal(d._dump('devices')[0].battery, 50, 'an impossible reading is a handset bug, not a fact');
  await deviceApi(d, 'dev_beat', [{ imei: 'D1', token: 'tok1', locked: false, battery: 12 }], NOW);
  assert.equal(d._dump('devices')[0].battery, 12);
});

test('dev_hello identifies the handset at provisioning without it reporting status', async () => {
  const d = fleet([{ imei: 'D1', item: 'A07', state: 'enrolled', enrol_token: 'tok1' }]);
  const r = await deviceApi(d, 'dev_hello', [{ imei: 'D1', token: 'tok1' }], NOW);
  assert.equal(r.imei, 'D1');
  assert.equal(r.item, 'A07');
  assert.equal(r.command, 'unlock');
  assert.equal(d._dump('devices')[0].last_seen, new Date(NOW).toISOString());
  assert.equal(d._dump('devices')[0].reported, undefined, 'a handshake is not a status report');
  assert.equal(d._dump('device_events').length, 0);
  await assert.rejects(() => deviceApi(d, 'nonsense', [{}], NOW), /Unknown function/);
});

/* ---------- what a failure is, and what it is not ---------- */

test('a person typing something wrong is a 400, not a server failure', async () => {
  // These were all bare throws, which withApi stamps 500. An officer forgetting a field was
  // being logged and charted as the server falling over -- which is how a deployment reports
  // a 9.5% failure rate while behaving exactly as designed.
  const d = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1' }]);
  const status = async fn => { try { await fn(); return 0; } catch (e) { return e.status || 500; } };

  assert.equal(await status(() => _FNS.deviceEnrol(d, ADMIN, { imeis: '' })), 400);
  // No reason is required to lock any more -- see the note on deviceSetState -- so this is
  // simply a valid order and returns 0 (no error), not a 400.
  assert.equal(await status(() => _FNS.deviceSetState(d, ADMIN, { imeis: ['D1'], state: 'locked' })), 0,
    'a lock with no reason is a normal order now');
  assert.equal(await status(() => _FNS.deviceToken(d, ADMIN, { imei: '' })), 400);
  assert.equal(await status(() => _FNS.deviceToken(d, ADMIN, { imei: 'GHOST' })), 400);

  // A view-only code being refused is still 403 -- nothing about that changed.
  const VIEWER = { code: 'V', name: 'Auditor', role: 'AUDITOR', teams: null, tabs: [], readOnly: true };
  assert.equal(await status(() => _FNS.deviceEnrol(d, VIEWER, { imeis: 'D1' })), 403);
});

test('the Devices pane reads as empty before the migration, instead of throwing a 500', async () => {
  // This was DOCUMENTED as degrading to "no devices yet" and did not: PostgREST answers a
  // missing table with a relation-not-found, which became a 500 for anybody who opened the
  // pane before the SQL had been run. Every one of those was a logged server failure.
  const d = {
    from() {
      return { select() { return this; }, eq() { return this; }, order() { return this; },
        limit() { return this; }, range() { return this; },
        then(res) { return Promise.resolve({ data: null,
          error: { code: '42P01', message: 'relation "public.devices" does not exist' } }).then(res); } };
    },
    _dump: () => [],
  };
  const r = await _FNS.deviceList(d, ADMIN, {});
  assert.equal(r.ok, true, 'it answers rather than throwing');
  assert.deepEqual(r.rows, []);
  assert.equal(r.total, 0);
  // Empty and not-there-yet are still different facts, so the screen can say which it is.
  assert.equal(r.notReady, true);
});

/* ---------- the token: minted once, never shown on a list ---------- */

test('enrolment mints one token per phone and hands it back only to the station', async () => {
  const d = fakeDb({ hoop_aged_stock: [], devices: [], device_events: [] });
  const r = await _FNS.deviceEnrol(d, ADMIN, { imeis: 'D1, D2' });
  assert.equal(r.provision.length, 2);
  const toks = r.provision.map(p => p.token);
  assert.ok(toks.every(t => t && t.length >= 24), 'a guessable token is not a credential');
  assert.notEqual(toks[0], toks[1], 'one token opens exactly one phone');

  // The minted token is the one the handset must present.
  const tok = r.provision.find(p => p.imei === 'D1').token;
  const beat = await deviceApi(d, 'dev_beat', [{ token: tok, locked: false }], NOW);
  assert.equal(beat.command, 'unlock');

  // It must NOT come back on the screen most likely to be open across a counter.
  const hist = await _FNS.deviceHistory(d, ADMIN, { imei: 'D1' });
  assert.equal(hist.device.enrol_token, undefined, 'the credential is not history');
  assert.equal(hist.device.imei, 'D1', '...but the rest of the row still is');

  // Re-provisioning a wiped phone reads it back deliberately, through an audited door.
  const back = await _FNS.deviceToken(d, ADMIN, { imei: 'D1' });
  assert.equal(back.token, tok);
  await assert.rejects(() => _FNS.deviceToken(d, ADMIN, { imei: 'GHOST' }), /not on the registry/);
});

test('enrolment still works against a registry created before the phone half existed', async () => {
  // PostgREST refuses the whole insert for one unknown column; enrol must not die of it.
  const d = fakeDb({ hoop_aged_stock: [], devices: [], device_events: [] },
    { missingColumns: { devices: ['enrol_token'] } });
  const r = await _FNS.deviceEnrol(d, ADMIN, { imeis: 'D1' });
  assert.equal(r.enrolled, 1, 'the phone is on the registry');
  assert.deepEqual(r.provision, [], 'and the station is told plainly that it has no token to write');
});

/* =========================================================================================
   FUTA -- taking a phone off the register entirely.
     "i need delete button after token and historia for now b/se i want to start afresh"

   An eraser for a row that should not have existed: a wrong IMEI, a test handset, a batch
   enrolled twice. Deliberately not the same thing as Achia, which is a decision about a
   customer's loan and is meant to leave a trail.
   ========================================================================================= */
test('deviceDelete removes the row and its history', async () => {
  const d = fakeDb({
    devices: [{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1' },
              { imei: 'D2', state: 'enrolled', enrol_token: 'tok2' }],
    device_events: [{ imei: 'D1', event: 'lock' }, { imei: 'D2', event: 'lock' }],
    settings: [],
  });
  const r = await _FNS.deviceDelete(d, ADMIN, { imei: 'D1' });
  assert.equal(r.ok, true);
  assert.deepEqual(d._dump('devices').map(x => x.imei), ['D2'], 'only that phone goes');
  assert.deepEqual(d._dump('device_events').map(x => x.imei), ['D2'],
    'its history goes with it -- an event row whose device is gone is unreadable');
});

/* THE ONE IT MUST REFUSE. Deleting a locked phone's row strands the handset: locked for
   good, with nothing left on the register to unlock it from. */
test('deviceDelete refuses a locked phone rather than stranding it', async () => {
  const d = fakeDb({
    devices: [{ imei: 'D1', state: 'locked', reported: 'locked', enrol_token: 'tok1' }],
    device_events: [], settings: [],
  });
  await assert.rejects(() => _FNS.deviceDelete(d, ADMIN, { imei: 'D1' }), /imefungwa|locked/i);
  assert.equal(d._dump('devices').length, 1, 'and the row is still there');

  // Reported locked is enough on its own: the office may have unlocked it a second ago and
  // the handset may not have heard yet, which is exactly when this would strand it.
  const e = fakeDb({
    devices: [{ imei: 'D2', state: 'enrolled', reported: 'locked', enrol_token: 'tok2' }],
    device_events: [], settings: [],
  });
  await assert.rejects(() => _FNS.deviceDelete(e, ADMIN, { imei: 'D2' }), /imefungwa|locked/i);
});

/* THE BUG THIS GUARD EXISTS FOR, found on the first day the button shipped:

     "I used futa and removed all.. phone is on wifi still can't restore"

   Deleting the row of a phone that is still provisioned leaves it hardened with no office.
   Lock, unlock and release all travel through a row that no longer exists, and the handset
   refuses the factory reset that would fix it. One click, one brick. */
test('deviceDelete refuses to orphan a handset that is still under management', async () => {
  const live = fakeDb({
    devices: [{ imei: 'D1', state: 'enrolled', reported: 'unlocked',
      last_seen: '2026-08-27T09:00:00Z', enrol_token: 'tok1' }],
    device_events: [], settings: [],
  });
  await assert.rejects(() => _FNS.deviceDelete(live, ADMIN, { imei: 'D1' }), /Achia|release/i);
  assert.equal(live._dump('devices').length, 1);

  // RELEASED is the door, because that is the state that tells the handset to hand itself
  // back. Not yet heard is fine -- the order stands and the phone applies it when it can.
  const freed = fakeDb({
    devices: [{ imei: 'D2', state: 'released', reported: 'unlocked',
      last_seen: '2026-08-27T09:00:00Z', enrol_token: 'tok2' }],
    device_events: [], settings: [],
  });
  assert.equal((await _FNS.deviceDelete(freed, ADMIN, { imei: 'D2' })).ok, true);
  assert.equal(freed._dump('devices').length, 0);

  // A phone that never once spoke has nothing on it to strand: provisioning did not take,
  // so the row is the only thing that exists and deleting it is exactly right.
  const ghost = fakeDb({
    devices: [{ imei: 'D3', state: 'enrolled', enrol_token: 'tok3' }],
    device_events: [], settings: [],
  });
  assert.equal((await _FNS.deviceDelete(ghost, ADMIN, { imei: 'D3' })).ok, true);
  assert.equal(ghost._dump('devices').length, 0);
});

test('deviceDelete is audited and needs write access', async () => {
  const d = fakeDb({ devices: [{ imei: 'D1', state: 'enrolled' }], device_events: [], settings: [] });
  /* A read-only code is decided by its ROLE, not by a readOnly flag on the object --
     see isReadOnly in auth.js. Spreading ADMIN and setting readOnly:true looks like a
     view-only user and is not one, which is the wrong way for a permission test to pass. */
  const VIEWER = { code: 'V', name: 'Auditor', role: 'AUDITOR', teams: null, tabs: ['devices'] };
  await assert.rejects(() => _FNS.deviceDelete(d, VIEWER, { imei: 'D1' }));
  assert.equal(d._dump('devices').length, 1, 'a view-only code cannot erase a phone');
  // Once it runs, the audit entry is the only record that phone was ever on the register.
  const { AUDITED } = await import('../api/_lib/audit.js');
  assert.ok(AUDITED.has('deviceDelete'), 'an eraser that leaves no trace at all is not acceptable');
});


/* =========================================================================================
   THE SEARCH BOX MUST FIND A HANDSET BY ITS IMEI.

     "search should also find imei from devices too"

   The register was the one place an IMEI lives that the search could not reach -- so the
   single question the box exists for, "what is going on with this handset", was the one it
   could not answer. It matters most for NEW stock: a phone joins the register the moment it
   is enrolled, which is often before it appears on any stock report and long before it has a
   customer, so for those handsets this is the only leg that finds them at all.
   ========================================================================================= */
test('globalSearch finds a phone by IMEI, and never hands back its token', async () => {
  const d = fakeDb({
    devices: [{ imei: '351388334583295', item: 'A07', holder: 'Sipho', state: 'locked',
      state_reason: 'stock, unsold', reported: 'unlocked', enrol_token: 'SECRET-TOKEN',
      last_seen: new Date(NOW - 3600000).toISOString() }],
    device_events: [], settings: [], watu_loans: [], hoop_agents: [], hoop_aged_stock: [],
  });
  const r = await _FNS.globalSearch(d, ADMIN, { q: '351388334583295' });
  assert.equal(r.ok, true);
  assert.equal((r.devices || []).length, 1, 'an enrolled handset must be findable by its IMEI');

  const hit = r.devices[0];
  assert.equal(hit.imei, '351388334583295');
  // Ordered is not confirmed, and the result has to say which -- the same distinction the
  // Devices tab draws with "imeagizwa · bado".
  assert.equal(hit.lockState, 'pending', 'state locked + reported unlocked is ORDERED, not confirmed');
  assert.equal(hit.item, 'A07');

  /* THE TOKEN IS A CREDENTIAL AND THIS IS A SEARCH RESULT -- the screen most likely to be
     open with a stranger at the counter. deviceHistory names its columns rather than using
     `*` for exactly this reason, and this leg has to hold the same line. */
  assert.ok(!JSON.stringify(r).includes('SECRET-TOKEN'),
    'globalSearch leaked enrol_token into its results');
});

test('a partial IMEI still finds the phone, and a missing devices table does not 500 the search', async () => {
  const d = fakeDb({
    devices: [{ imei: '351388334583295', item: 'A07', state: 'enrolled', enrol_token: 't' }],
    device_events: [], settings: [], watu_loans: [], hoop_agents: [], hoop_aged_stock: [],
  });
  // Nobody types fifteen digits off a report without fumbling one; a tail has to work.
  const part = await _FNS.globalSearch(d, ADMIN, { q: '583295' });
  assert.equal((part.devices || []).length, 1, 'a partial IMEI must still find the handset');

  /* A deployment that has not run the devices migration must still get customers, office and
     stock. One missing leg breaking all four is how a search stops being trusted. */
  const noTable = fakeDb({ watu_loans: [], hoop_agents: [], hoop_aged_stock: [] });
  const r = await _FNS.globalSearch(noTable, ADMIN, { q: '351388334583295' });
  assert.equal(r.ok, true, 'a missing devices table must not take the whole search down');
  assert.deepEqual(r.devices, []);
});

/* =========================================================================================
   HOW LONG UNTIL THE PHONE COMES BACK -- decided by the server, because only it knows
   whether an order is still outstanding.

     "funga and fungua and release should not take even a minute they should all be
      immediate effect whenever online and phone pings"

   A fixed quarter-hour beat is right for a fleet at rest and far too slow the moment somebody
   presses a button. But polling every half-minute all day spends a CUSTOMER's data bundle to
   say "still locked, still locked" -- and they pay that airtime, not HOOP. So the fast pace
   applies only while the register and the handset disagree, which is a window seconds long.

   Both halves are load-bearing, and a later reader tidying this into one constant would drop
   whichever half they did not have in mind -- so both are asserted.
   ========================================================================================= */
test('a phone with an order outstanding is told to come back in seconds, not a quarter hour', async () => {
  // Ordered to lock, and the handset still says unlocked: the office is waiting.
  const d = fleet([{ imei: 'D1', state: 'locked', reported: 'unlocked', enrol_token: 'tok1' }]);
  const pending = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: false }], NOW);
  assert.equal(pending.command, 'lock');
  assert.ok(pending.nextBeatSeconds > 0 && pending.nextBeatSeconds <= 60,
    'an outstanding order must bring the phone back within a minute, not fifteen');

  // And once it has done as it was told, straight back to the cheap pace.
  const done = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: true }], NOW);
  /* The RELATIONSHIP, not the number. The ordinary pace is a business judgement about data
     cost that is meant to be changed on the server without a release -- it has already gone
     from fifteen minutes to one -- so pinning the literal here would break this test every
     time somebody exercises that freedom, and teach them to edit the test rather than think.
     What must never change is that a settled phone is CHEAPER than a waiting one. */
  assert.ok(done.nextBeatSeconds > pending.nextBeatSeconds,
    'a settled phone must beat less often than one with an order outstanding -- polling fast '
    + "forever spends the customer's own data bundle to repeat what the register already knows");
});

test('an unlock order is just as urgent as a lock, and a released phone is not hurried', async () => {
  // The customer paid; nobody should stare at a lock screen for fifteen minutes.
  const un = fleet([{ imei: 'D2', state: 'enrolled', reported: 'locked', enrol_token: 'tok2' }]);
  const r = await deviceApi(un, 'dev_beat', [{ token: 'tok2', locked: true }], NOW);
  assert.equal(r.command, 'unlock');
  assert.ok(r.nextBeatSeconds <= 60, 'an unlock the phone has not applied yet is outstanding too');

  /* A retiring phone is on its way out and hurrying it changes nothing -- and if the
     step-down keeps being refused, a fast pace would have it beating every few seconds for
     ever. */
  const rel = fleet([{ imei: 'D3', state: 'released', reported: 'locked', enrol_token: 'tok3' }]);
  const q = await deviceApi(rel, 'dev_beat', [{ token: 'tok3', locked: true }], NOW);
  assert.equal(q.retire, true);
  assert.ok(q.nextBeatSeconds > r.nextBeatSeconds,
    'a retiring phone is never put on the fast pace -- a step-down the platform keeps refusing '
    + 'would then beat every few seconds for ever');
});

/* =========================================================================================
   THE DOORBELL, AND WHY IT CARRIES NO KEY.

     "build the FCM push"
     "wont taking this to google bring bans?"

   Push is the only way an order given in the office reaches a handset in Dar in about a
   second: polling cannot beat its own interval, and Doze pushes an idle phone past even the
   sixty seconds we ask for. But it puts a third party -- Google -- on the path of a message
   about somebody's phone, so the shape of that message is the whole security question.

   IT SAYS "BEAT" AND NOTHING ELSE. The handset then asks /api/device the same question it
   always asks, with its own enrolment token, and gets the same answer it always gets. So the
   most a forged or replayed push can do is cause one extra heartbeat -- it cannot lock a
   phone, unlock one, or free one, because none of those decisions travels in it.

   These tests hold that line from the server side. The Android half is held by Push.java's
   own header and by the fact that it never reads the payload.
   ========================================================================================= */
test('the wake-up carries no command -- only an instruction to ask', async () => {
  const src = fs.readFileSync(new URL('../api/_lib/push.js', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('export async function wake'));

  // Data-only, and the ONLY datum is "beat". A payload naming a state would be a command
  // travelling outside the authenticated channel -- exactly what must never happen.
  assert.match(body, /data:\s*\{\s*beat:\s*'1'\s*\}/,
    'the push payload must carry nothing but "beat"');
  for (const forbidden of ['lock', 'unlock', 'release', 'state', 'imei', 'command']) {
    assert.ok(!new RegExp('data:[^}]*\\b' + forbidden + '\\b').test(body),
      'the push payload must never carry ' + forbidden + ': a message Google relays is not '
      + 'an authenticated channel, and a command in it would be one anybody could forge');
  }

  /* And it must never draw anything on the customer's screen. A notification payload would
     be wrong twice: there is nothing for them to read, and on a locked handset the shade is
     not reachable anyway. */
  assert.ok(!/notification\s*:/.test(body), 'data-only, never a notification');
});

test('push is optional everywhere, and never fails an operator action', async () => {
  const src = fs.readFileSync(new URL('../api/_lib/push.js', import.meta.url), 'utf8');

  /* WITH NO CREDENTIALS THE FLEET BEHAVES EXACTLY AS BEFORE. Push is a shortcut on top of a
     timer that already works; a deployment without Firebase must lose the second, not the
     lock. */
  const saved = { ...process.env };
  delete process.env.FIREBASE_PROJECT_ID;
  delete process.env.FIREBASE_CLIENT_EMAIL;
  delete process.env.FIREBASE_PRIVATE_KEY;
  const { nudge, pushConfigured, wake } = await import('../api/_lib/push.js?nocreds');
  assert.equal(pushConfigured(), false, 'no credentials must read as "push is off"');
  assert.deepEqual(await wake(['whatever'], 1), { sent: 0, failed: 0, stale: [] },
    'wake must return quietly rather than throwing when push is not configured');

  // And a broken database must not take Funga down with it: the lock is already recorded.
  const exploding = { from() { throw new Error('database is on fire'); } };
  assert.deepEqual(await nudge(exploding, ['351388334583295'], 1), { sent: 0, failed: 0, stale: [] },
    'nudge must swallow everything -- it runs inside an operator pressing Funga, and a lock '
    + 'is not less ordered because a doorbell failed');
  Object.assign(process.env, saved);

  // The swallow is deliberate and local to this file; it must be visible as such.
  assert.match(src, /catch \(e\) \{\s*return \{ sent: 0, failed: 0, stale: \[\] \};/,
    'nudge stopped swallowing its failures, which is the one place in this system that must');
});

test('a beat carries the handset push address, and the register keeps only the newest', async () => {
  const d = fleet([{ imei: 'D9', state: 'enrolled', enrol_token: 'tok9', fcm_token: 'OLD' }]);
  await deviceApi(d, 'dev_beat', [{ token: 'tok9', locked: false, fcmToken: 'NEW' }], NOW);
  const after = (await _FNS.deviceHistory(d, ADMIN, { imei: 'D9' }));
  assert.equal(after.ok, true);
  /* Firebase rotates a registration token whenever it likes and a stale one fails silently,
     so the handset re-reports its address on every beat. What must NOT happen is a write per
     beat: two hundred phones every minute is two hundred needless writes a minute. */
  const core = fs.readFileSync(new URL('../api/_lib/device-core.js', import.meta.url), 'utf8');
  assert.match(core, /S\(p\.fcmToken\) !== S\(dev\.fcm_token\)/,
    'the push address must be written only when it has actually changed');

  /* AND A DEPLOYMENT THAT HAS NOT RUN THE MIGRATION MUST STILL BEAT. PostgREST refuses the
     whole select for one unknown column, so naming fcm_token without the fallback would take
     every handset dark at the moment somebody deploys. */
  assert.match(core, /BEAT_COLS_LEGACY/, 'the pre-migration column list was removed');
  assert.match(core, /reported_imei\|fcm_token/,
    'the update must tolerate a missing fcm_token column, as it already does reported_imei');
});

/* =========================================================================================
   FUNGA ON A PHONE ALREADY RELEASED.

     "funga for already achia should refuse and say you cant funga achia, proceed anyway if
      you will install app"

   Achia tells a handset to unlock, drop its restrictions, step down as Device Owner and STOP
   CALLING HOME. A phone that did all four has no reason to ask us anything ever again, so a
   lock ordered against that row is a decision nobody will collect: the register reads
   "imeagizwa · bado" for ever and the office waits on a phone that stopped listening days
   ago.

   BUT A BLANKET REFUSAL WOULD BE WRONG, and wrong in the case that matters most. Where the
   step-down was REFUSED -- Knox, a vendor build -- the handset keeps beating precisely so the
   office can still reach it. Refusing those would send somebody driving to a phone they could
   have locked from their desk.

   The register can separate them with no help from anybody: has this handset spoken SINCE it
   was released? Both halves are asserted, because a later reader tidying this into "refuse if
   released" would delete the half that keeps the reachable ones reachable.
   ========================================================================================= */
test('locking a released phone that went quiet is refused, and says which ones', async () => {
  const freed = new Date(NOW - 3 * 3600000).toISOString();
  const d = fleet([{ imei: 'GONE1', state: 'released', enrol_token: 't1',
    released_at: freed, last_seen: new Date(NOW - 5 * 3600000).toISOString() }]);

  await assert.rejects(
    () => _FNS.deviceSetState(d, ADMIN, { imeis: ['GONE1'], state: 'locked', reason: 'x' }),
    err => {
      /* The WHY used to be "it is not listening". But a last check-in that predates the
         release means the phone has not been TOLD yet -- if our app is still on it, the lock
         would simply replace the release at its next check-in; it is only deaf if it was
         freed by cable or the app is gone. The row cannot tell which, so the question now
         names both. The decision is the same: ask first. See release-heard.test.mjs. */
      assert.match(String(err.message), /haijaongea na ofisi tangu hapo/,
        'the refusal must say WHY, not just refuse');
      assert.match(String(err.message), /has not checked in since/);
      assert.equal(err.code, 'RELEASED_NOT_LISTENING');
      /* It must name the rows. Without them the client can only offer "retry everything",
         which on a bulk action is a second lock order for the phones that already worked. */
      assert.deepEqual(err.imeis, ['GONE1']);
      return true;
    });

  // And the override goes through, because re-provisioning by cable is a real reason to
  // leave an order standing for a phone that is not listening yet.
  const forced = await _FNS.deviceSetState(d, ADMIN,
    { imeis: ['GONE1'], state: 'locked', reason: 'x', force: true });
  assert.equal(forced.changed, 1, 'force must be able to leave the order waiting');
});

test('a released phone still beating is NOT refused -- it is the one you can reach', async () => {
  /* The step-down was refused, so the handset kept calling home on purpose. This is the case
     the whole refusal must not catch: locking it from the office works, and sending somebody
     to it with a cable would be a wasted trip. */
  const freed = new Date(NOW - 3 * 3600000).toISOString();
  const d = fleet([{ imei: 'ALIVE1', state: 'released', enrol_token: 't2',
    released_at: freed, last_seen: new Date(NOW - 60000).toISOString() }]);
  const r = await _FNS.deviceSetState(d, ADMIN, { imeis: ['ALIVE1'], state: 'locked', reason: 'x' });
  assert.equal(r.changed, 1, 'a released phone that has spoken SINCE the release is listening');
});

test('the refusal is only about locking, and only about released phones', async () => {
  const freed = new Date(NOW - 3 * 3600000).toISOString();
  const quiet = { state: 'released', enrol_token: 't3', released_at: freed,
    last_seen: new Date(NOW - 9 * 3600000).toISOString() };

  // Unlocking or re-releasing a silent phone is harmless: neither leaves anybody waiting on
  // a lock that will not arrive, and refusing them would only be in the way.
  const a = fleet([{ imei: 'Q1', ...quiet }]);
  assert.equal((await _FNS.deviceSetState(a, ADMIN, { imeis: ['Q1'], state: 'enrolled' })).changed, 1);

  // And an ordinary enrolled phone that has never spoken is not affected -- it has not been
  // released, so nothing has told it to stop listening.
  const b = fleet([{ imei: 'NEW1', state: 'enrolled', enrol_token: 't4' }]);
  assert.equal((await _FNS.deviceSetState(b, ADMIN,
    { imeis: ['NEW1'], state: 'locked', reason: 'stock' })).changed, 1,
    'a never-seen STOCK phone must still be lockable -- that is the normal bench flow');
});

/* =========================================================================================
   ONE COMMAND, EVERY PHONE ON THE HUB.

     "and thats my intention of pasting multiple imei and copyng signle cmd to run and get
      many phones registered at once"

   The command carries a BATCH -- the same string for every handset, which is what makes it
   safe to broadcast to all of them at once -- and each phone sends back the IMEI it reads off
   itself to collect the token minted for IT. Plug-in order stops meaning anything.

   The property that makes this safe rather than merely convenient is that it FAILS CLOSED:
   every way of getting it wrong ends in no token, never in the wrong one. A handset that is
   absent from the register is a problem somebody can see; a handset quietly carrying its
   neighbour's identity is one nobody can, and the way back is a factory reset.
   ========================================================================================= */
const BATCH = '11112222-3333-4444-5555-666677778888';
const batchFleet = (over = {}) => fleet([
  { imei: '111111111111111', enrol_token: 'tok-one', state: 'enrolled',
    enrol_batch: BATCH, enrol_batch_at: '2026-08-24T11:50:00Z', ...over },
  { imei: '222222222222222', enrol_token: 'tok-two', state: 'enrolled',
    enrol_batch: BATCH, enrol_batch_at: '2026-08-24T11:50:00Z' },
  { imei: '999999999999999', enrol_token: 'tok-other', state: 'enrolled',
    enrol_batch: 'a-different-batch', enrol_batch_at: '2026-08-24T11:50:00Z' },
]);

test('a phone in the batch claims its OWN token, whatever order it was plugged in', async () => {
  const d = batchFleet();
  assert.deepEqual(
    await deviceApi(d, 'dev_claim', [{ batch: BATCH, imeis: ['111111111111111'] }], NOW),
    { ok: true, token: 'tok-one' });
  // The other phone gets the other token. Same command, same batch, different answer.
  assert.deepEqual(
    await deviceApi(d, 'dev_claim', [{ batch: BATCH, imeis: ['222222222222222'] }], NOW),
    { ok: true, token: 'tok-two' });

  /* A DUAL-SIM HANDSET OFFERS BOTH, because which IMEI the stock report wrote down is a coin
     toss -- Imei.java has said so since the beginning. Either one matching is a match. */
  assert.deepEqual(
    await deviceApi(d, 'dev_claim',
      [{ batch: BATCH, imeis: ['888888888888888', '222222222222222'] }], NOW),
    { ok: true, token: 'tok-two' });

  // Claiming twice is the same answer: a retry after a dropped reply must not be a failure.
  assert.deepEqual(
    await deviceApi(d, 'dev_claim', [{ batch: BATCH, imeis: ['111111111111111'] }], NOW),
    { ok: true, token: 'tok-one' });
});

test('every way of getting a claim wrong ends in no token, never the wrong one', async () => {
  const d = batchFleet();
  const refused = async (args, why) => {
    await assert.rejects(() => deviceApi(d, 'dev_claim', [args], NOW),
      e => e.status === 403 || e.status === 400, why);
  };
  await refused({ batch: BATCH, imeis: ['777777777777777'] },
    'an IMEI that is not in this batch gets nothing -- not the nearest row, not the first row');
  await refused({ batch: BATCH, imeis: ['999999999999999'] },
    'a phone from ANOTHER batch is not in this one');
  await refused({ batch: BATCH, imeis: [] }, 'a handset that could not read its IMEI');
  await refused({ batch: BATCH }, 'no IMEI field at all');
  await refused({ batch: 'not-a-batch-anybody-issued', imeis: ['111111111111111'] },
    'a guessed batch');
  await refused({ imeis: ['111111111111111'] }, 'no batch');

  /* THE BATCH IS A BEARER SECRET FOR THE LENGTH OF A BENCH SESSION. Whoever holds it plus an
     IMEI in it can obtain that device's token -- exactly the power the bench needs, and
     exactly the power nobody should still hold next week. */
  const later = NOW + 25 * 60 * 60 * 1000;
  await assert.rejects(
    () => deviceApi(d, 'dev_claim', [{ batch: BATCH, imeis: ['111111111111111'] }], later),
    e => e.status === 403, 'a batch older than a day is refused');

  // A row carrying no token cannot hand one out.
  const noTok = fleet([{ imei: '111111111111111', enrol_token: null, state: 'enrolled',
    enrol_batch: BATCH, enrol_batch_at: '2026-08-24T11:50:00Z' }]);
  await assert.rejects(
    () => deviceApi(noTok, 'dev_claim', [{ batch: BATCH, imeis: ['111111111111111'] }], NOW),
    e => e.status === 403);
});

test('the claim never becomes an oracle for what the office is holding', async () => {
  /* Every refusal is the same refusal. Distinguishing "not in this batch" from "no such batch"
     from "expired" would let anybody with the endpoint ask which IMEIs the office has. */
  const d = batchFleet();
  const msgs = [];
  for (const args of [
    { batch: BATCH, imeis: ['777777777777777'] },
    { batch: 'nobody-issued-this', imeis: ['111111111111111'] },
    { batch: BATCH, imeis: ['999999999999999'] },
  ]) {
    try { await deviceApi(d, 'dev_claim', [args], NOW); assert.fail('should refuse'); }
    catch (e) { msgs.push(e.message + '|' + e.status); }
  }
  assert.equal(new Set(msgs).size, 1, 'every refusal must read identically: ' + msgs.join(' / '));
});

test('the handsets\' door answers to its own functions and nothing inherited', async () => {
  /* Same hole as the portal dispatcher had, and it matters more here: this is the one door
     that is not behind an access code at all. */
  const d = batchFleet();
  for (const probe of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    await assert.rejects(() => deviceApi(d, probe, [{}], NOW),
      e => e.status === 400 && /Unknown function/.test(e.message),
      probe + ' is inherited and must not resolve to a handler');
  }
});

test('enrolling puts every phone in the call into one claimable batch', async () => {
  /* A handset the register already knew keeps its own token -- deliberately -- so its row is
     not re-inserted. Without an explicit update it would still carry a batch from some earlier
     session, and the hub command would refuse it: on the bench that reads as a broken phone
     rather than as one that was never in the batch. */
  const d = fleet([
    { imei: '111111111111111', enrol_token: 'kept', state: 'enrolled',
      enrol_batch: 'last-week', enrol_batch_at: '2026-08-01T09:00:00Z' },
  ]);
  const r = await _FNS.deviceEnrol(d, ADMIN, { imeis: '111111111111111 222222222222222' });
  assert.ok(r.batch, 'the enrol hands back the batch the command will carry');
  assert.equal(r.batchReady, true);

  const rows = d._dump('devices');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(String(row.enrol_batch), String(r.batch),
      'every phone in the call joins this batch, new or already known');
    assert.ok(row.enrol_batch_at, 'and is stamped with when, so the batch can expire');
  }
  assert.equal(rows.find(x => x.imei === '111111111111111').enrol_token, 'kept',
    'a known handset keeps the token it already holds');

  // And the phones can now claim against it.
  const got = await deviceApi(d, 'dev_claim',
    [{ batch: r.batch, imeis: ['111111111111111'] }], Date.now());
  assert.equal(got.token, 'kept');
});

/* =========================================================================================
   THE SECOND SWEEP OF THE DEVICES PANE, ahead of the presentation.

     "please re-inspect all the devices pane functions are good and effecient: am going to
      presentation and more shocks like the directors meeting is unbearable"

   None of what follows is a crash. Every one of them is the pane stating something with
   confidence that is not true -- a clock three hours out, a table quietly shorter than the
   tiles above it, a count beside an irreversible button that stopped being the number of
   phones it is about to act on. In a room, those are worse than an error, because an error
   is at least visibly an error.
   ========================================================================================= */

test('history times go out as numbers, on the same clock as the row above them', async () => {
  /* device_events.at is a timestamptz and PostgREST hands it back as UTC text. The panel used
     to print that text, while the register row directly above it renders last_seen through
     clock(), which is fed milliseconds and is therefore local. Dar es Salaam is UTC+3, so the
     one panel you open to prove WHEN a lock was ordered disagreed with the row above it by
     three hours -- on the same screen, at the same moment. */
  const d = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 't' }]);
  d._dump('device_events').push({
    id: 'e1', imei: 'D1', event: 'enrolled', from_state: null, to_state: 'enrolled',
    reason: 'x', actor: 'Peter', at: '2026-08-24T09:30:00Z' });

  const hist = await _FNS.deviceHistory(d, ADMIN, { imei: 'D1' });
  const ev = hist.events[0];
  assert.equal(typeof ev.atMs, 'number', 'the panel is fed a number it cannot misread');
  assert.equal(ev.atMs, Date.parse('2026-08-24T09:30:00Z'));
  assert.equal(ev.at, '2026-08-24T09:30:00Z',
    'and the original text stays on the row -- removing a field to fix a rendering bug breaks '
    + 'callers to save nothing');
});

test('a truncated history says how much of it you are looking at', async () => {
  /* .limit(100) never worked here: fetchAll pages with .range(), which overwrites the Range
     header limit() had set. So the cap was imaginary AND unstated. It is now applied where it
     actually applies, and the count of what was left out goes with it. */
  const d = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 't' }]);
  const evs = d._dump('device_events');
  for (let i = 0; i < 130; i++) {
    evs.push({ id: 'e' + i, imei: 'D1', event: 'lock', at: '2026-08-24T09:00:00Z' });
  }
  const hist = await _FNS.deviceHistory(d, ADMIN, { imei: 'D1' });
  assert.equal(hist.events.length, 100, 'the newest hundred');
  assert.equal(hist.total, 130, 'and the pane is told there were more, so it can say so');
});

test('reading the register does not ask for a column the table does not have', () => {
  /* devices is keyed by IMEI and has NO id column. pageKeyFor defaults to `id` for any table
     not named in PAGE_KEY, so every read of the register asked PostgREST to order by a column
     that does not exist -- a certain 400, absorbed by fetchAll's fallback and then re-issued
     unordered. Nothing broke, which is why it survived: it only ever cost a wasted round trip
     per read, on the busiest pane in the system and on every heartbeat that looks a phone up. */
  const sql = fs.readFileSync(
    new URL('../db/migrations/RUN-ME-2026-08-24-devices.sql', import.meta.url), 'utf8');
  const table = sql.slice(sql.indexOf('create table if not exists devices'));
  const body = table.slice(0, table.indexOf(');'));
  assert.ok(/imei\s+text primary key/.test(body), 'the key is the IMEI');
  assert.ok(!/^\s*id\s/m.test(body), 'and there is no id column for the default to have found');

  const supa = fs.readFileSync(new URL('../api/_lib/supabase.js', import.meta.url), 'utf8');
  const map = supa.slice(supa.indexOf('const PAGE_KEY'), supa.indexOf('/** The table a built'));
  assert.match(map, /devices:\s*'imei'/,
    'so the real key is named, and the first attempt is the only attempt');
});

test('one unreachable phone does not cancel the lock on the nineteen beside it', async () => {
  /* THE WORST BUG THIS PANE HAD, and it hid behind a refusal that looks careful.

     The released-and-silent check threw BEFORE touching anything, so one such handset among
     twenty ticked ones refused the whole order and locked NONE of them. The client then did
     the right thing with the wrong facts: it offered its confirmation and retried only the
     phone the server had named. The other nineteen were never locked at all, and the toast
     that followed read "Zimebadilishwa: 1" -- which an operator reads as the job being done.

     Twenty customers' phones left open while the office believes they are shut. Three
     separate comments -- on the client, on the server, and on the test above -- already
     described the intended behaviour in the words "they were locked the first time". */
  const freed = new Date(NOW - 3 * 3600000).toISOString();
  const rows = [{ imei: 'GONE1', state: 'released', enrol_token: 't0',
    released_at: freed, last_seen: new Date(NOW - 5 * 3600000).toISOString() }];
  for (let i = 1; i <= 19; i++) {
    rows.push({ imei: 'OK' + i, state: 'enrolled', enrol_token: 't' + i,
      last_seen: new Date(NOW).toISOString() });
  }
  const d = fleet(rows);

  await assert.rejects(
    () => _FNS.deviceSetState(d, ADMIN,
      { imeis: rows.map(r => r.imei), state: 'locked', reason: 'stock' }),
    err => {
      assert.equal(err.code, 'RELEASED_NOT_LISTENING');
      assert.deepEqual(err.imeis, ['GONE1'], 'the question is about the phone it cannot reach');
      assert.equal(err.changed, 19,
        'and it carries what the click already did, so the dialog cannot imply nothing happened');
      return true;
    });

  const after = d._dump('devices');
  assert.equal(after.filter(r => r.state === 'locked').length, 19,
    'every reachable phone is locked BEFORE the question about the one that is not');
  assert.equal(after.find(r => r.imei === 'GONE1').state, 'released',
    'and the one it asked about is untouched until the operator answers');
});

test('every unreachable phone is named, not the first twenty', async () => {
  /* The client retries exactly the list it is handed, so a truncated one is a set of phones
     the override silently leaves unlocked -- after the operator has said yes to locking them. */
  const freed = new Date(NOW - 3 * 3600000).toISOString();
  const rows = [];
  for (let i = 1; i <= 25; i++) {
    rows.push({ imei: 'GONE' + i, state: 'released', enrol_token: 't' + i,
      released_at: freed, last_seen: new Date(NOW - 5 * 3600000).toISOString() });
  }
  const d = fleet(rows);
  await assert.rejects(
    () => _FNS.deviceSetState(d, ADMIN,
      { imeis: rows.map(r => r.imei), state: 'locked', reason: 'x' }),
    err => {
      assert.equal(err.imeis.length, 25, 'all of them, or the override cannot cover them');
      assert.equal(err.changed, 0, 'and nothing was reachable to lock');
      return true;
    });
});

test('a refusal can carry the count of what already succeeded', () => {
  /* withApi forwards a deliberately narrow set of fields off a throw. `changed` is the third,
     and without it the dialog on the client cannot say "19 already locked" -- it would ask
     about one handset on a click that changed nineteen. */
  const src = fs.readFileSync(new URL('../api/_lib/auth.js', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf('const extra = {}'), src.indexOf('res.status(status).json'));
  assert.match(block, /typeof e\.changed === 'number'/);
  assert.match(block, /extra\.imeis = e\.imeis/, 'and the rows it is about still travel too');
});

/* =========================================================================================
   ACHIA, ENROL IT AGAIN, FUNGA. The whole bench round trip, in one test.

     "all i need is to connect phone(s), copy cmd and lock, and unlock should work as long as
      i have not achia.. if i achia and re-enloll the same phone pick its old imei so that
      funga works"

   The identity half was already solved by a migration: device_tokens remembers the string, so
   a handset that comes back gets the token it is still carrying rather than a second one.

   The STATE half was not. Achia leaves the row reading `released` and re-enrolling only
   updated its batch -- so Funga afterwards hit the released-and-silent refusal and made the
   operator dismiss a warning about re-provisioning a phone they had just re-provisioned.
   ========================================================================================= */
test('a released phone that is enrolled again comes back locked-able, with its own token', async () => {
  const d = fleet([{ imei: 'P1', state: 'enrolled', enrol_token: 'tok-p1',
    last_seen: new Date(NOW - 60000).toISOString() }]);

  // Achia.
  await _FNS.deviceSetState(d, ADMIN, { imeis: ['P1'], state: 'released' });
  let row = d._dump('devices')[0];
  assert.equal(row.state, 'released');
  assert.ok(row.released_at, 'and it is stamped with when, which is what the stale check reads');

  // Funga now is refused, and rightly: it dropped Device Owner and stopped calling home.
  await assert.rejects(
    () => _FNS.deviceSetState(d, ADMIN, { imeis: ['P1'], state: 'locked', reason: 'x' }),
    e => e.code === 'RELEASED_NOT_LISTENING');

  // Enrol it again -- the cable job the override exists for.
  const en = await _FNS.deviceEnrol(d, ADMIN, { imeis: 'P1' });
  assert.equal(en.enrolled, 0, 'not a new phone');
  assert.equal(en.alreadyOn, 1);
  assert.equal(en.revived, 1, 'and the screen is told the row came back from "imeachiwa"');
  assert.equal(en.provision[0].token, 'tok-p1',
    'the handset keeps the credential it is still carrying');
  assert.equal(en.provision[0].fresh, false, 'and is shown as known, not as a new phone');

  row = d._dump('devices')[0];
  assert.equal(row.state, 'enrolled', 'enrolling IS the statement that it is ours again');
  assert.equal(row.released_at, null, 'nothing left behind for the stale check to read');
  assert.equal(row.enrol_token, 'tok-p1', 'and its identity is untouched');

  // Which is the whole point: Funga now just works, with no override to argue with.
  const lock = await _FNS.deviceSetState(d, ADMIN, { imeis: ['P1'], state: 'locked', reason: 'arrears' });
  assert.equal(lock.changed, 1);
  assert.equal(d._dump('devices')[0].state, 'locked');

  // And it is in the history as a state change, not as a silent edit.
  const hist = await _FNS.deviceHistory(d, ADMIN, { imei: 'P1' });
  assert.ok(hist.events.some(e => e.from_state === 'released' && e.to_state === 'enrolled'),
    '"why is this enrolled when I released it in March" is answered by a row');
});

test('enrolling a LOCKED phone again does not unlock it', async () => {
  /* The limit that makes the above safe. If enrolment reset state generally, then plugging a
     defaulter's dark handset into the bench and running the same command anyone can copy off
     the screen would quietly free it -- a lock bypass with no decision behind it and nothing
     in the register to show one was made. `lost` is held for the same reason: writing a
     handset off is a judgement, and a cable is not an appeal. */
  const d = fleet([
    { imei: 'L1', state: 'locked', enrol_token: 'tl', state_reason: 'arrears' },
    { imei: 'X1', state: 'lost', enrol_token: 'tx', state_reason: 'stolen' },
  ]);
  const r = await _FNS.deviceEnrol(d, ADMIN, { imeis: 'L1 X1' });
  assert.equal(r.revived, 0, 'neither of these is a release coming back');

  const rows = d._dump('devices');
  assert.equal(rows.find(x => x.imei === 'L1').state, 'locked', 'a cable is not an unlock');
  assert.equal(rows.find(x => x.imei === 'L1').state_reason, 'arrears',
    'and the reason it was locked survives');
  assert.equal(rows.find(x => x.imei === 'X1').state, 'lost');
});

/* =========================================================================================
   THE TOKEN MEMORY, ACTUALLY EXERCISED.

     "Means we never lose record of an imei token even if futa"

   True, and it now has a round-trip test rather than a grep of the source. Two holes were
   found under it while checking that claim, and both are closed here.
   ========================================================================================= */

test('futa remembers the token, and re-enrolling that IMEI hands the same one back', async () => {
  const d = fleet([{ imei: 'F1', state: 'enrolled', enrol_token: 'keep-me' }]);
  d._dump('device_events').push({ id: 'e1', imei: 'F1', event: 'enrolled', at: '2026-08-01T00:00:00Z' });

  await _FNS.deviceDelete(d, ADMIN, { imei: 'F1' });
  assert.equal(d._dump('devices').length, 0, 'the row is gone');
  assert.equal(d._dump('device_events').length, 0, 'and its history with it');
  assert.equal(d._dump('device_tokens')[0].enrol_token, 'keep-me', 'but never the identity');

  const back = await _FNS.deviceEnrol(d, ADMIN, { imeis: 'F1' });
  assert.equal(back.provision[0].token, 'keep-me',
    'the handset is still carrying this string, so the register must hand back the same one');
  assert.equal(back.provision[0].fresh, false, 'and it is not a new phone');
});

test('a futa that cannot remember the token does not happen', async () => {
  /* The write was `await db.from(...).upsert(...)` with the result discarded, inside a
     try/catch. The Supabase client does not throw on a database error unless .throwOnError()
     is called -- which this codebase never does -- it RESOLVES with { error }. So the catch
     could only fire on a network throw, and every database error passed silently into the
     delete: row gone, memory never written, and a handset left carrying a credential the
     register can no longer name. It cannot beat, cannot be released, and refuses a factory
     reset because it is still Device Owner. That phone is scrap and nothing would have said so. */
  const d = fleet([{ imei: 'F2', state: 'enrolled', enrol_token: 'precious' }]);
  const real = d.from.bind(d);
  d.from = name => (name !== 'device_tokens' ? real(name) : {
    upsert: async () => ({ data: null, error: { message: 'timeout', code: '57014' } }),
  });

  await assert.rejects(() => _FNS.deviceDelete(d, ADMIN, { imei: 'F2' }),
    e => e.status === 503 && /token|remember/i.test(e.message));

  d.from = real;
  assert.equal(d._dump('devices').length, 1, 'nothing was deleted');
  assert.equal(d._dump('devices')[0].enrol_token, 'precious');
});

test('a deployment without the memory table can still delete', async () => {
  /* The deliberate tolerance, and the only one: "a delete that WORKS without remembering is
     far better than a delete that fails." Narrowing the catch must not take this with it. */
  const d = fleet([{ imei: 'F3', state: 'enrolled', enrol_token: 't3' }]);
  const real = d.from.bind(d);
  d.from = name => (name !== 'device_tokens' ? real(name) : {
    upsert: async () => ({ data: null, error: { message: 'relation "device_tokens" does not exist', code: '42P01' } }),
  });
  await _FNS.deviceDelete(d, ADMIN, { imei: 'F3' });
  d.from = real;
  assert.equal(d._dump('devices').length, 0, 'the register keeps working');
});

test('the Token button can still answer for a handset that was deleted', async () => {
  /* The case that needs it most: the phone is still Device Owner and still carrying its
     token, so it can be neither released nor factory reset without that string -- and
     docs/DEVICE-LOCKING.md sends the operator to this button to fetch it. deviceToken read
     the devices table only, so once the row was gone the memory was write-only and the
     recovery it exists for could not be done through any screen. */
  const d = fleet([{ imei: 'F4', state: 'enrolled', enrol_token: 'still-on-the-phone' }]);
  await _FNS.deviceDelete(d, ADMIN, { imei: 'F4' });

  const t = await _FNS.deviceToken(d, ADMIN, { imei: 'F4' });
  assert.equal(t.token, 'still-on-the-phone');
  assert.equal(t.retired, true, 'and the drawer is told this is a phone the register dropped');
  assert.ok(t.retiredBy, 'with who dropped it');

  // An IMEI nobody has ever heard of is still refused, exactly as before.
  await assert.rejects(() => _FNS.deviceToken(d, ADMIN, { imei: 'NEVER' }),
    e => /hakijasajiliwa|not on the registry/i.test(e.message));
});

/* =========================================================================================
   THE BOOT WINDOW.

     "then if a locked phone is restarted give grace period of 5 minutes so that one can
      connect data or wifi -- dont leave any loophole of unlocking a phone thats already
      locked and awake and got the grace period already"

   A locked handset draws a pinned screen the moment it boots, and that screen is why a phone
   can be stuck for good: a customer who has PAID cannot reach Settings to turn wifi on, so the
   handset cannot call home, so it never hears it was released.

   The server half is tested here. The three fences live in the APK and are asserted against
   its source below, the same way the enrol receiver's ordering already is.
   ========================================================================================= */

test('the beat carries the boot window, and its two numbers come from settings', async () => {
  const sold = [{ imei: 'B1', state: 'locked', enrol_token: 'tb', customer: 'Asha',
    state_reason: 'arrears', last_seen: new Date(NOW).toISOString() }];

  const dflt = await deviceApi(fleet(sold), 'dev_beat', [{ token: 'tb', locked: true }], NOW);
  assert.equal(dflt.bootGraceMinutes, 5, 'five minutes unless the office says otherwise');
  assert.equal(dflt.bootGraceEveryHours, 24);

  const tuned = await deviceApi(fleet(sold, [
    { key: 'DEVICE_BOOT_GRACE_MINUTES', value: '3' },
    { key: 'DEVICE_BOOT_GRACE_EVERY_HOURS', value: '12' },
  ]), 'dev_beat', [{ token: 'tb', locked: true }], NOW);
  assert.equal(tuned.bootGraceMinutes, 3, 'the number lives on the server, not in the APK');
  assert.equal(tuned.bootGraceEveryHours, 12);
});

test('zero minutes switches the window off, and a typo does not', async () => {
  /* Turning this off for a fleet is a decision the office must be able to make, so 0 cannot
     fall through to the default the way a blank or a misplaced letter does. */
  const sold = [{ imei: 'B2', state: 'locked', enrol_token: 'tb2', customer: 'Juma' }];
  const off = await deviceApi(fleet(sold, [{ key: 'DEVICE_BOOT_GRACE_MINUTES', value: '0' }]),
    'dev_beat', [{ token: 'tb2', locked: true }], NOW);
  assert.equal(off.bootGraceMinutes, 0, 'nought means nought');

  const typo = await deviceApi(fleet(sold, [{ key: 'DEVICE_BOOT_GRACE_MINUTES', value: 'tano' }]),
    'dev_beat', [{ token: 'tb2', locked: true }], NOW);
  assert.equal(typo.bootGraceMinutes, 5, 'a typo falls back rather than disarming the window');

  const neg = await deviceApi(fleet(sold, [{ key: 'DEVICE_BOOT_GRACE_MINUTES', value: '-5' }]),
    'dev_beat', [{ token: 'tb2', locked: true }], NOW);
  assert.equal(neg.bootGraceMinutes, 5, 'and so does a negative');
});

test('a retiring phone is offered no window, because it has no lock screen to open', async () => {
  const d = fleet([{ imei: 'B3', state: 'released', enrol_token: 'tb3', customer: 'Neema',
    released_at: new Date(NOW - 1000).toISOString() }]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tb3', locked: false }], NOW);
  assert.equal(r.retire, true);
  assert.equal(r.bootGraceMinutes, 0,
    'it is about to unharden and stop calling home; a window would only leave a stale number '
    + 'in a former customer\'s storage');
});

test('the boot window has all three of its fences, in the APK', () => {
  const src = f => fs.readFileSync(
    new URL('../android/lock/src/main/java/com/samaritantechs/hooploanlock/' + f, import.meta.url), 'utf8');
  const guard = src('Guard.java');

  /* FENCE 1 -- only ever opened at boot. If any other caller could open a window, a locked
     handset sitting awake in somebody's hand would have a path to one. */
  const openers = (guard.match(/openWindow\(/g) || []).length;
  assert.equal(openers, 2, 'exactly one call site and one declaration -- nothing else opens a window');
  const restore = guard.slice(guard.indexOf('static void restore('), guard.indexOf('mayOpenWindow(Context'));
  assert.match(restore, /realBoot && mayOpenWindow\(c\)/,
    'and it is gated on a real power cycle, not on MY_PACKAGE_REPLACED');
  assert.match(src('BootReceiver.java'), /ACTION_BOOT_COMPLETED\.equals\(action\)/,
    'which the receiver decides from the intent it actually got');

  /* FENCE 2 -- the rate limit, and the stamp that survives the reboot meant to reset it. */
  const may = guard.slice(guard.indexOf('private static boolean mayOpenWindow'),
                          guard.indexOf('private static void openWindow'));
  assert.match(may, /GRACE_LAST/, 'the limit is read from a stored stamp');
  assert.match(may, /since >= everyHours \* 3600000L/);
  assert.match(may, /if \(since < 0\) return false/,
    'and a clock wound backwards reads as "not yet", never as "long enough" -- on a locked '
    + 'phone the customer holds the clock');
  const open = guard.slice(guard.indexOf('private static void openWindow'), guard.indexOf('static void enforce('));
  const stampAt = open.indexOf('GRACE_LAST');
  const untilAt = open.indexOf('GRACE_UNTIL');
  assert.ok(stampAt > 0 && untilAt > stampAt,
    'the window is stamped as spent BEFORE it is opened, so a process killed mid-window '
    + 'cannot claim another on the reboot that follows');

  /* THERE IS NO FENCE 3 ANY MORE. It ended the window the moment the phone reached the office,
     and a phone that already had a network reached it in the first second -- so its window was
     one beat long, which is no window at all. "We need to return the grace period since a locked
     stock with our lock needs to give time no matter the buttons" / "both grace period and
     buttons should work": the window runs its minutes on its own clock on every locked phone;
     the beat does not serve it, a lock order leaves it standing and shows no screen, and
     enforce() locks when the minutes are up. Fences 1 and 2 are what bound it. */
  const beat = src('Beat.java');
  assert.ok(!/Guard\.windowServed\(/.test(beat), 'no beat closes the window');
  assert.ok(!/static void windowServed\(/.test(guard), 'nothing does but the clock');
  const lock = guard.slice(guard.indexOf('static void lock(Context c)'), guard.indexOf('ACTION_RELEASE'));
  assert.match(lock, /boolean keep = inWindow\(c\);\s*\n\s*if \(!keep\) Prefs\.put\(c, Prefs\.GRACE_UNTIL, 0L\)/,
    'a lock order leaves an open window standing');
  assert.match(lock, /if \(!keep && !doorOpen\(c\)\) show\(c\)/, 'and shows no screen while it stands');
  assert.match(lock, /if \(!was\) Prefs\.put\(c, Prefs\.GRACE_LAST, 0L\)/,
    'and only a NEW lock begins an episode that deserves its own window');
  assert.match(guard, /static void enforce\(Context c\)[\s\S]{0,700}show\(c\)/,
    'enforce closes it when the minutes are up -- on its timer, every beat and every job run');
  const job = src('BeatJob.java');
  assert.match(job, /Guard\.enforce\(c\)/, 'and the job run is the backstop for a dead timer');
});

test('the offline self-lock stands down while a boot window is open', () => {
  /* Without this the window is dead on arrival for the phones that need it most. It opens at
     boot, the first beat fails because having no network is the whole reason it opened, and
     that failure reaches enforceGrace -- which would self-lock the handset that has been
     silent longest, which is exactly the paid-up customer who cannot be told they were
     released. Deferred by five minutes, never skipped: Guard.enforce still locks. */
  const beat = fs.readFileSync(new URL(
    '../android/lock/src/main/java/com/samaritantechs/hooploanlock/Beat.java', import.meta.url), 'utf8');
  const fn = beat.slice(beat.indexOf('static void enforceGrace(Context c)'), beat.indexOf('private static int battery'));
  assert.match(fn, /if \(Guard\.inWindow\(c\)\) return;/);
  assert.ok(fn.indexOf('Guard.inWindow') < fn.indexOf('Guard.lock(c)'),
    'and it stands down before it can reach the self-lock');
});

test('the boot-window build actually reaches handsets in the field', () => {
  /* SelfUpdate skips any build whose versionCode is not HIGHER than the installed one, so a
     change shipped without raising it reaches nobody. CI has caught this before. */
  const v = JSON.parse(fs.readFileSync(new URL('../lock-version.json', import.meta.url), 'utf8'));
  assert.ok(v.versionCode >= 13, 'raised for the boot window');
  assert.match(String(v.versionName), /^\d+\.\d+/);
});

test('a failed batch claim says WHICH of the three things went wrong', () => {
  /* It returned a bare String and null stood for every failure there is, so three completely
     different bench problems arrived as one sentence: the phone cannot read its own IMEI (a
     permission or vendor problem on THAT handset), the office said no (wrong IMEIs pasted, or a
     batch gone stale), or the office could not be reached at all (no wifi on the phone -- USB
     does not give it one). The next move differs for each and the message named none of them.

     Two handsets on a hub read "NOT IN THIS BATCH" when the batch was not the problem. */
  const src = fs.readFileSync(new URL(
    '../android/lock/src/main/java/com/samaritantechs/hooploanlock/EnrolReceiver.java',
    import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('private static Claim claim(Context c, String batch)'),
                       src.indexOf('private static boolean contains('));
  assert.ok(fn.length > 500, 'the claim helper is where the three are told apart');
  assert.match(fn, /CANNOT READ THIS PHONE'S IMEI/, 'the handset cannot name itself');
  assert.match(fn, /THE OFFICE REFUSED THIS PHONE \(HTTP/, 'the office answered and said no');
  assert.match(fn, /CANNOT REACH THE OFFICE/, 'the office was never reached');
  assert.match(fn, /a USB cable does not give it a network/,
    'and it names the cause an operator at a bench will actually hit');

  // The caller must report the reason it was handed, not a sentence of its own.
  const use = src.slice(src.indexOf('Claim c2 = claim(c, theBatch);'), src.indexOf('ALREADY ENROLLED'));
  assert.match(use, /msg = c2\.why/);
  assert.ok(!/NOT IN THIS BATCH/.test(use), 'the one-size-fits-all sentence is gone');
});

test('the enrol-message build reaches handsets in the field', () => {
  const v = JSON.parse(fs.readFileSync(new URL('../lock-version.json', import.meta.url), 'utf8'));
  assert.ok(v.versionCode >= 14, 'raised, or SelfUpdate skips it and no handset ever sees it');
});

/* =========================================================================================
   PHONES ALREADY IN THE FIELD, ON AN OLDER APK.

     "remember some phones locked with previous apk have gone to field already
      so whenever we update keep in mind they should be able to be unlocked and everything"

   A handset in a customer's pocket cannot be updated on demand. It updates when it feels like
   it, and a phone that is LOCKED and offline may not update for weeks -- so every version of
   this server has to keep talking to every version of the app that has ever shipped, and above
   all has to keep being able to UNLOCK one.

   The beat is the whole contract, and it is a contract in one direction only: the app reads
   the fields it knows by NAME and ignores everything else. So new fields are always safe, and
   renaming or dropping an old one is never safe -- it would not fail loudly, it would just
   stop unlocking phones, and nobody would find out until a paid-up customer complained.

   These names are read by builds that are out there right now. Changing one is not a
   refactor, it is a decision to strand every handset older than the change.
   ========================================================================================= */

const FIELD_APK_READS = ['ok', 'command', 'nextBeatSeconds', 'graceHours', 'message',
  'helpPhone', 'reason', 'brand', 'imei', 'retire'];

test('an old APK in the field can still be unlocked', async () => {
  /* The oldest beat there is: token and a state, none of the fields later versions send --
     no fcmToken, no reported imei, no location. It must still be told to unlock. */
  const d = fleet([{ imei: 'FIELD1', state: 'locked', enrol_token: 'oldtok',
    customer: 'Asha', reported: 'locked', last_seen: new Date(NOW - 60000).toISOString() }]);

  let r = await deviceApi(d, 'dev_beat', [{ token: 'oldtok', locked: true }], NOW);
  assert.equal(r.command, 'lock', 'still locked, so it is told to stay locked');

  // The office frees it. The very next beat from that same old handset must say unlock.
  await _FNS.deviceSetState(d, ADMIN, { imeis: ['FIELD1'], state: 'enrolled' });
  r = await deviceApi(d, 'dev_beat', [{ token: 'oldtok', locked: true }], NOW + 1000);
  assert.equal(r.command, 'unlock', 'a phone in the field must always be reachable to unlock');

  // And releasing it for good still retires it, which is the other one-way door.
  await _FNS.deviceSetState(d, ADMIN, { imeis: ['FIELD1'], state: 'released' });
  r = await deviceApi(d, 'dev_beat', [{ token: 'oldtok', locked: false }], NOW + 2000);
  assert.equal(r.command, 'unlock');
  assert.equal(r.retire, true, 'and it can still be handed back');
});

test('every field name an APK in the field reads is still sent', async () => {
  /* Pinned by NAME, because that is the whole contract. A rename would not fail loudly -- it
     would quietly stop unlocking every handset older than the change. */
  const d = fleet([{ imei: 'FIELD2', state: 'locked', enrol_token: 't2', customer: 'Juma',
    state_reason: 'arrears' }], [{ key: 'DEVICE_HELP_PHONE', value: '0700000000' }]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 't2', locked: true }], NOW);
  for (const k of FIELD_APK_READS) {
    assert.ok(Object.prototype.hasOwnProperty.call(r, k),
      'the beat must still carry "' + k + '" -- an APK in the field reads it by that name');
  }
  // The two the boot window added are extra, and old builds simply never look for them.
  assert.equal(typeof r.bootGraceMinutes, 'number', 'new fields are additive');
});

test('a settings hiccup cannot take the fleet dark for the sake of the boot window', async () => {
  /* The boot window is a convenience. Reading its two numbers must never be able to fail a
     BEAT -- that would leave every locked phone in the field unreachable, including the ones
     whose customers have paid, for the sake of a feature about turning wifi on. */
  const d = fleet([{ imei: 'FIELD3', state: 'locked', enrol_token: 't3', customer: 'Neema' }]);
  const real = d.from.bind(d);
  d.from = name => {
    if (name !== 'settings') return real(name);
    throw new Error('settings unavailable');
  };
  const r = await deviceApi(d, 'dev_beat', [{ token: 't3', locked: true }], NOW);
  assert.equal(r.command, 'lock', 'the beat still answers, which is what keeps the fleet reachable');
  assert.equal(r.bootGraceMinutes, 0, 'and the window simply does not open');
});

test('the phones you just added come first, and the fleet keeps its own order below', async () => {
  /* "all recent added imeis should be on top so that i dont hustle finding them"

     The ordering below the band is deliberate and stays: written off, then a lock nobody has
     confirmed, then silence -- problems before routine, so the register opens on what needs
     somebody. Right for a fleet at rest, useless at the bench, where the phones that matter
     are the ones plugged in five minutes ago. */
  /* deviceList reads the wall clock (`Date.now()`), not the fixed NOW these tests usually
     pin, so the fixtures are relative to the real one -- otherwise every row would be a month
     stale and nothing would be in the band at all. */
  const t = Date.now();
  const old = new Date(t - 30 * 24 * 3600000).toISOString();
  const d = fleet([
    // Settled fleet, deliberately in the wrong order to prove the rank still decides below.
    { imei: 'OLD-OK', state: 'enrolled', enrol_token: 'a', enrolled_at: old,
      last_seen: new Date(t).toISOString(), reported: 'unlocked' },
    { imei: 'OLD-LOST', state: 'lost', enrol_token: 'b', enrolled_at: old,
      last_seen: new Date(t).toISOString() },
    // Two enrolled at the bench, an hour apart.
    { imei: 'BENCH-1', state: 'enrolled', enrol_token: 'c',
      enrolled_at: new Date(t - 2 * 3600000).toISOString() },
    { imei: 'BENCH-2', state: 'enrolled', enrol_token: 'd',
      enrolled_at: new Date(t - 60000).toISOString() },
  ]);
  const r = await _FNS.deviceList(d, ADMIN, {});
  const order = r.rows.map(x => x.imei);
  assert.deepEqual(order.slice(0, 2), ['BENCH-2', 'BENCH-1'],
    'both of today\'s phones on top, newest first');
  assert.deepEqual(order.slice(2), ['OLD-LOST', 'OLD-OK'],
    'and below them the fleet keeps problems-first, untouched');
  assert.equal(typeof r.rows[0].enrolledAt, 'number', 'sent as epoch ms, like every other time');
});

test('the just-enrolled band empties itself by the next morning', async () => {
  /* A band rather than a new sort, and it expires on its own -- nothing to switch off and
     nothing to remember. A day, because that is a bench session and the life of a batch. */
  const t = Date.now();
  const d = fleet([
    { imei: 'YESTERDAY', state: 'enrolled', enrol_token: 'a',
      enrolled_at: new Date(t - 25 * 3600000).toISOString(),
      last_seen: new Date(t).toISOString(), reported: 'unlocked' },
    { imei: 'PROBLEM', state: 'lost', enrol_token: 'b',
      enrolled_at: new Date(t - 40 * 24 * 3600000).toISOString(),
      last_seen: new Date(t).toISOString() },
  ]);
  const r = await _FNS.deviceList(d, ADMIN, {});
  assert.deepEqual(r.rows.map(x => x.imei), ['PROBLEM', 'YESTERDAY'],
    'past a day it is just a phone again, and the fleet\'s priorities take over');
});

test('a brand-new phone enrols on the FIRST run of the hub command', () => {
  /* THE BENCH BUG THAT LOOKED LIKE A WRONG BATCH.

     The hub command is one line: install, set-device-owner, broadcast. The last two are
     milliseconds apart, and the claim used to read the handset's IMEI before anything had
     granted READ_PHONE_STATE -- harden() ran only inside adopt(), which is AFTER a successful
     claim. So a phone being provisioned for the first time could not name itself, the claim
     failed, and the operator was told "NOT IN THIS BATCH" about a batch that was fine.

     Running the same command again worked, because by then the handset was already Device
     Owner and onEnabled had hardened it. Twice in one morning that read as a bad paste:

       Success: Device owner set ...          -> result=5 NOT IN THIS BATCH
       ... device owner is already set        -> result=1 ENROLLED

     Same phones, same batch, same APK, minutes apart. A documented one-liner that fails on
     every new phone and succeeds on the retry is not a flow anybody can trust. */
  const src = fs.readFileSync(new URL(
    '../android/lock/src/main/java/com/samaritantechs/hooploanlock/EnrolReceiver.java',
    import.meta.url), 'utf8');

  const thread = src.slice(src.indexOf('final PendingResult pending = goAsync();'),
                           src.indexOf('ALREADY ENROLLED'));
  const harden = thread.indexOf('LockAdmin.harden(c);');
  const claim = thread.indexOf('Claim c2 = claim(c, theBatch);');
  assert.ok(harden > 0, 'the claim path grants the permission itself');
  assert.ok(harden < claim, 'and does it BEFORE asking the phone which handset it is');

  /* The grant is applied by the system, not by us, so the first read can still be refused on a
     phone that has been Device Owner for a few hundred milliseconds. */
  const reads = src.slice(src.indexOf('private static JSONArray readImeis(Context c)'),
                          src.indexOf('private static boolean contains('));
  assert.match(reads, /tries < 2/, 'the read is retried while the grant lands');
  assert.match(reads, /Thread\.sleep\(/, 'which is free -- this already runs off the main thread');
  // And it still refuses rather than guessing when the phone genuinely cannot say.
  const fn = src.slice(src.indexOf('private static Claim claim(Context c, String batch)'),
                       src.indexOf('/** One attempt.'));
  assert.match(fn, /CANNOT READ THIS PHONE'S IMEI/);
});

test('the first-run enrol fix actually reaches handsets', () => {
  const v = JSON.parse(fs.readFileSync(new URL('../lock-version.json', import.meta.url), 'utf8'));
  assert.ok(v.versionCode >= 15, 'raised, or SelfUpdate skips it and no bench ever sees it');
});

test('a bench command is not run twice just because the wifi was not up yet', () => {
  /* THE SECOND RUN WAS NEVER FIXING ANYTHING -- IT WAS JUST HAPPENING A MINUTE LATER.
     =====================================================================================
       "the cmd always fail on 1st attempt (return=5) and work on second only"

       Success: Device owner set ...
       result=5  "CANNOT REACH THE OFFICE ...
                  [java.net.UnknownHostException: Unable to resolve host ...]"
       (the identical command again)
       result=1  "ENROLLED"

     UnknownHostException is DNS, and DNS is not ready the instant `adb install` finishes on a
     handset whose wifi was joined moments earlier: it is still associating and being
     validated. The broadcast fires inside that window and we quit on the very first miss, so
     every bulk bench was run twice. The retry was never fixing state -- it was buying seconds.
     So the app buys them itself. */
  const src = fs.readFileSync(new URL(
    '../android/lock/src/main/java/com/samaritantechs/hooploanlock/EnrolReceiver.java',
    import.meta.url), 'utf8');

  const fn = src.slice(src.indexOf('private static Claim claim(Context c, String batch)'),
                       src.indexOf('/** One attempt.'));
  assert.match(fn, /return post\(c, batch, imeis\);/, 'one pass of the loop is one attempt');
  assert.match(fn, /SystemClock\.elapsedRealtime\(\) - start >= NET_WAIT_MS\) break;/,
    'bounded by the wall clock, not by a count of attempts');
  assert.match(fn, /Thread\.sleep\(NET_RETRY_MS\)/, 'with a pause between them');

  /* AND ONLY FOR A FAILURE THAT MEANS THE OFFICE NEVER SPOKE. A refusal is an answer: asking
     again cannot turn a stale batch or a wrong IMEI into a right one, and hammering it would
     turn a clear message into a 30-second hang before the same message. */
  const post = src.slice(src.indexOf('private static Claim post('),
                         src.indexOf('private static JSONArray readImeis('));
  assert.ok(!/NET_WAIT_MS|NET_RETRY_MS|Thread\.sleep/.test(post),
    'post makes exactly one attempt and leaves the waiting to its caller');
  assert.match(post, /if \(http != 200\) \{[\s\S]{0,700}?return new Claim\(null,/,
    'the office refusing is returned at once, never retried');
  assert.match(post, /if \(t\.isEmpty\(\)\) \{[\s\S]{0,400}?return new Claim\(null,/,
    'so is a reply that carried no token');

  /* THE BUDGET, and it is not a style point. A background broadcast is killed at 60 seconds,
     and a killed receiver prints "result=0" with no data -- which reads exactly like success
     and is strictly worse than the failure this fixes. Worst case is the last attempt starting
     just under the deadline and then spending its full connect + read timeouts. */
  const wait = Number(/NET_WAIT_MS = (\d+)/.exec(src)[1]);
  const connect = Number(/setConnectTimeout\((\d+)\)/.exec(src)[1]);
  const readMs = Number(/setReadTimeout\((\d+)\)/.exec(src)[1]);
  assert.ok(wait >= 20000, 'long enough for a fresh handset to associate and validate');
  assert.ok(wait + connect + readMs < 60000,
    'and short enough that the broadcast is never killed mid-claim');

  // The operator is told it waited, so "this one has no wifi" is a finding and not a guess.
  assert.match(fn, /after waiting "\s*\+ waited \+ "s/,
    'the message reports how long it actually waited');

  // And the fix only counts if a bench can install it.
  const v = JSON.parse(fs.readFileSync(new URL('../lock-version.json', import.meta.url), 'utf8'));
  assert.ok(v.versionCode >= 17, 'raised, or SelfUpdate skips the build that carries this');
});

test('a handset refuses a token that the register could not have minted', () => {
  /* THE ONE THAT COST A HANDSET, MADE IMPOSSIBLE RATHER THAN DOCUMENTED.
     =========================================================================================
     EnrolReceiver accepted ANY non-empty string as a token. docs/DEVICE-LOCKING.md published
     the enrol line in a COPYABLE block reading `-e token PASTE_THE_TOKEN_HERE`, under the
     words "one line, pasted once". Pasted whole, that does not error -- it runs:

       adb install -r ...                     Success
       dpm set-device-owner ...               Success        <- harden() blocks factory reset
       am broadcast ... -e token PASTE_...    result=1 "ENROLLED"

     and result=1 ENROLLED is the exact line the manual trains the operator to read. The
     handset is then Device Owner holding a credential the register never minted: every beat
     403s, so it can never be locked, unlocked or released, and DISALLOW_FACTORY_RESET means
     it cannot be wiped. No remote way back. This fleet has already lost one to a placeholder
     called NEW.

     Angle brackets used to be the defence -- cmd reads < and > as redirection, so `<token>`
     errors instead of running -- and an earlier edit REMOVED them, reading the error as the
     problem rather than as the safety net. Prose cannot be the guard: one page that forgets
     costs a phone. So the phone checks for itself, and this test is what keeps it checking. */
  const src = fs.readFileSync(new URL(
    '../android/lock/src/main/java/com/samaritantechs/hooploanlock/EnrolReceiver.java',
    import.meta.url), 'utf8');

  // The shape is exactly what api/portal.js mints, and that is asserted against the real mint.
  const api = fs.readFileSync(new URL('../api/portal.js', import.meta.url), 'utf8');
  assert.match(api, /const token = \(\) => randomUUID\(\)\.replace\(\/-\/g, ''\)/,
    'the register mints 32 hex characters -- if this changes, the handset check must change too');

  const guard = src.slice(src.indexOf('private static boolean looksMinted('),
                          src.indexOf('private static String shorten('));
  assert.match(guard, /t\.length\(\) != 32/, 'exactly 32 characters, the length of a UUID undashed');
  assert.match(guard, /ch >= '0' && ch <= '9'/, 'digits');
  assert.match(guard, /ch >= 'a' && ch <= 'f'/, 'and hex letters -- nothing else may pass');

  /* IT REFUSES BEFORE IT WRITES. The order is the whole point: a check that ran after
     Prefs.put would document the problem instead of preventing it. */
  const onRecv = src.slice(src.indexOf('String token = intent.getStringExtra("token");'),
                           src.indexOf('private static String adopt('));
  const refuse = onRecv.indexOf('if (!looksMinted(token))');
  const adopt = onRecv.indexOf('say(1, adopt(');
  assert.ok(refuse > 0, 'the guard is on the operator-supplied path');
  assert.ok(refuse < adopt, 'and it refuses BEFORE anything is written to the phone');
  assert.match(onRecv, /THAT IS NOT A TOKEN[\s\S]{0,120}nothing was written/,
    'and says plainly that the handset is unchanged');
  assert.match(onRecv, /looks like a placeholder/,
    'naming the actual mistake, which is the one an operator can act on');

  /* SCOPE. `current` is proof against what this phone ALREADY holds -- a handset in the field
     carrying an odd token must still be able to move off it -- and the batch token comes from
     the register itself. Guarding those would break real phones to no benefit. */
  assert.ok(!/looksMinted\(proof/.test(src), 'the proof of the old token is not shape-checked');
  const claim = src.slice(src.indexOf('private static Claim claim(Context c, String batch)'),
                          src.indexOf('private static JSONArray readImeis('));
  assert.ok(!/looksMinted/.test(claim), 'nor is the token the register hands back on a batch');

  const v = JSON.parse(fs.readFileSync(new URL('../lock-version.json', import.meta.url), 'utf8'));
  assert.ok(v.versionCode >= 18, 'raised, or no bench ever gets the handset-side guard');
});

test('nothing an operator can copy carries a bare-word placeholder in the token slot', () => {
  /* The handset-side guard above is the real fix, and this is the other half: a placeholder
     that gets as far as being pasted has already wasted a bench cycle even when it is refused.

     WHAT COUNTS AS RUNNABLE, and why this is not a plain grep over the file. The manual has to
     be able to DESCRIBE the old mistake -- naming `-e token PASTE_THE_TOKEN_HERE` in prose is
     how a reader learns what nearly cost a handset, and a blunt search forbids the explanation
     along with the defect. My first version of this test did exactly that and failed on the
     paragraph warning about it. So it looks only where a person can copy from:

       .md    inside ``` fences
       .ps1   lines outside # comments and <# ... #> blocks
       .sh    lines outside # comments and heredoc prose is caught too, being unquoted lines
       .html  inside the copy boxes -- <div class="code"> and <textarea> */
  const BARE = /-e token (?:PASTE_THE_TOKEN_HERE|THAT_PHONES_TOKEN|THE_TOKEN_ON_ITS_REGISTER_ROW)/;

  const runnable = (name, text) => {
    if (name.endsWith('.md')) {
      return [...text.matchAll(/```[\s\S]*?```/g)].map(m => m[0]).join('\n');
    }
    if (name.endsWith('.html')) {
      return [...text.matchAll(/<div class="code"[^>]*>([\s\S]*?)<\/div>/g)].map(m => m[1])
        .concat([...text.matchAll(/<textarea[^>]*>([\s\S]*?)<\/textarea>/g)].map(m => m[1]))
        .join('\n');
    }
    // Shell and PowerShell: drop block comments, then every line that is a # comment.
    return text.replace(/<#[\s\S]*?#>/g, '')
      .split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  };

  for (const f of ['../docs/DEVICE-LOCKING.md', '../scripts/lock-bench.ps1',
                   '../scripts/lock-bench.sh', '../public/portal.html']) {
    const text = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!BARE.test(runnable(f, text)),
      f + ': a copyable command carries a bare-word placeholder in the token slot. A bare word '
      + 'does not error in cmd -- it RUNS, and the handset adopts it. Send them to '
      + 'Devices > Token instead, which emits the line with the real token in it.');
  }

  /* And the extractor is not vacuous: the manual really does describe the defect in prose, so
     a whole-file search still finds it. That difference is the entire point of this test. */
  const doc = fs.readFileSync(new URL('../docs/DEVICE-LOCKING.md', import.meta.url), 'utf8');
  assert.ok(/PASTE_THE_TOKEN_HERE/.test(doc),
    'the manual must keep explaining the placeholder that nearly cost a handset');
  assert.ok(!BARE.test(runnable('../docs/DEVICE-LOCKING.md', doc)),
    'while never publishing it anywhere a person can copy from');
});

test('no live device token is committed anywhere in the repo', () => {
  /* Two real IMEIs were published in the bench scripts paired with what look exactly like the
     tokens minted for them, and one of those tokens appeared again in a worked RELEASE
     transcript in the manual. A token is the phone's whole credential -- it is what Achia
     takes -- so a live one in a file anybody can read is a phone anybody can unlock.

     Checked by SHAPE rather than by a list of known-bad strings, because a list only catches
     the ones somebody remembered to add.

     AND THE RULE IS ABSOLUTE: no 32-hex string at all, not even a specimen. The first fix here
     swapped the live tokens for 0123456789abcdef0123456789abcdef -- which is the right length
     AND valid hex, so it passes the handset's own looksMinted() check. It sat in lock-bench.ps1's
     usage text on a complete, runnable command line: pasted, the phone would have ADOPTED it and
     stranded itself exactly as a real placeholder does. A specimen has to be the right shape to
     read as a token and the wrong content to ever be one, so they are 32 x's and 32 y's. */
  const SPECIMEN = new Set([]);
  const files = ['../docs/DEVICE-LOCKING.md', '../scripts/lock-bench.ps1',
                 '../scripts/lock-bench.sh', '../scripts/lock-bench.bat',
                 '../scripts/lock-hub-auto.bat',
                 '../public/portal.html', '../README.md'];
  const leaks = [];
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(new URL(f, import.meta.url), 'utf8'); }
    catch { continue; }                       // an optional file is not a failure
    for (const m of text.matchAll(/\b[0-9a-f]{32}\b/g)) {
      if (!SPECIMEN.has(m[0])) leaks.push(`${f}: ${m[0].slice(0, 8)}...`);
    }
  }
  assert.deepEqual(leaks, [],
    'a 32-hex string in an operator-facing file is either a live device token or a specimen the '
    + 'handset would accept as one. Neither belongs here: re-mint that phone\'s token, and write '
    + 'specimens as 32 x\'s so looksMinted() refuses them');

  // And the specimens really are refused by the same rule the handset applies.
  const hex32 = s => /^[0-9a-fA-F]{32}$/.test(s);
  assert.ok(!hex32('x'.repeat(32)) && !hex32('y'.repeat(32)),
    'the specimens must fail the check, or a pasted usage line strands a handset');
  assert.ok(hex32('0123456789abcdef0123456789abcdef'),
    'and the rule is genuinely about hex -- this is what made the old specimen dangerous');
});

test('the ownership refusal names why set-device-owner fails', () => {
  /* "run this first, then broadcast again: adb shell dpm set-device-owner ..." is useless
     advice to the operator who just ran exactly that and watched it throw:

       Not allowed to set the device owner because there are already some accounts on the device.

     Android refuses Device Owner while ANY account is signed in, and on the handsets this fleet
     is built from there are usually two -- a Google account and the vendor's own -- so removing
     the obvious one still fails.

     This matters more than wording: a phone that never takes ownership CANNOT BE LOCKED, and if
     it ships in that state there is no way back without the handset in your hands. One already
     has. The message is the last chance to catch it at the bench. */
  const src = fs.readFileSync(new URL(
    '../android/lock/src/main/java/com/samaritantechs/hooploanlock/EnrolReceiver.java',
    import.meta.url), 'utf8');
  const at = src.indexOf('NOT DEVICE OWNER');
  assert.ok(at > 0);
  const msg = src.slice(at, at + 900);
  assert.match(msg, /account is signed in/, 'it names the reason Android refuses');
  assert.match(msg, /factory reset and SKIP the sign-in/, 'and the way through');
  assert.match(msg, /cannot be locked until it is/, 'and what is actually at stake');
  assert.match(msg, /do not ship this handset/,
    'and the one instruction that would have saved a phone already in the field');
  assert.match(msg, /dpm set-device-owner/, 'the command is still there');
});

test('a phone ordered locked that has NEVER spoken is counted as an alarm, not as pending', async () => {
  /* THE STATE THAT COST A HANDSET.

     A pending lock means "told, waiting for it to confirm" -- a phone that will report in
     within the quarter hour. This is not that. This handset has never contacted us at all, in
     its whole life on the register, and the lock ordered against it was never heard by
     anything. It happens when provisioning half-succeeded: the register minted a token and the
     broadcast that would have written it INTO the phone bailed out, usually because
     set-device-owner was refused for an account signed in on the handset.

     The office is then looking at a row that says `locked` about a phone running YouTube. One
     in that state was shipped to a customer before anybody noticed. */
  const d = fleet([
    // Ordered locked, never once spoke. The alarm.
    { imei: 'GHOST', state: 'locked', enrol_token: 'tok-g', state_reason: 'NEW', last_seen: null },
    // Ordered locked moments ago and simply has not confirmed yet. Ordinary, not an alarm.
    { imei: 'PENDING', state: 'locked', enrol_token: 'tok-p', reported: 'unlocked',
      last_seen: new Date(Date.now() - 60000).toISOString() },
    // Locked and confirmed.
    { imei: 'REALLY', state: 'locked', enrol_token: 'tok-r', reported: 'locked',
      last_seen: new Date(Date.now() - 60000).toISOString() },
  ]);
  const r = await _FNS.deviceList(d, ADMIN, {});
  assert.equal(r.counts.lockedNeverSpoke, 1, 'only the one that has never spoken');

  const by = Object.fromEntries(r.rows.map(x => [x.imei, x]));
  assert.equal(by.GHOST.lockedNeverSpoke, true);
  assert.equal(by.PENDING.lockedNeverSpoke, false,
    'a lock waiting on its next beat is NOT this -- conflating them is what hid it');
  assert.equal(by.REALLY.lockedNeverSpoke, false);

  /* And the trap that made it invisible: the server holding a token proves the REGISTER has an
     identity for this IMEI, never that the phone received it. */
  assert.ok(d._dump('devices').find(x => x.imei === 'GHOST').enrol_token,
    'it has a token server-side and is still not under control');
});

test('the alarm is not shown when every locked phone has spoken', async () => {
  const d = fleet([{ imei: 'OK1', state: 'locked', enrol_token: 't', reported: 'locked',
    last_seen: new Date(Date.now() - 60000).toISOString() }]);
  const r = await _FNS.deviceList(d, ADMIN, {});
  assert.equal(r.counts.lockedNeverSpoke, 0);
});

/* THE HUB SCRIPT'S CODE, LINE FOR LINE (comments and blank lines left out).
   ---------------------------------------------------------------------------------------------
   Every pin below says WHY a piece of lock-hub-auto.bat is the way it is, and each review pass
   found mutations of the script that the regexes let through: a gate `REM`'d out, a trailing
   space after `echo %%a` (which makes every serial fail an exact-line match), a redirect typed
   `>` for `>>`, an `exit /b 2` turned into `exit /b 0` that a lazy pattern borrowed from the
   next block. The script decides whether phones were enrolled and is the one place a
   success-shaped failure is cheapest, so its code is also pinned whole: ANY edit to a code line
   fails here until this list is changed on purpose, in the same diff, with the reason. The
   pins below remain the explanation; this list is the net under them. */
const LOCK_HUB_AUTO_CODE = [
  "@echo off",
  "setlocal EnableExtensions DisableDelayedExpansion",
  "set \"PKG=com.samaritantechs.hooploanlock\"",
  "set \"ADMIN=%PKG%/.LockAdmin\"",
  "set \"SERVER=https://hoop-pmo.vercel.app\"",
  "set \"RUN=%RANDOM%%RANDOM%%RANDOM%\"",
  "set \"APK=%TEMP%\\HOOPLOAN-Lock-run%RUN%.apk\"",
  "set \"DEVS=%TEMP%\\hoop-hub-run%RUN%-devices.txt\"",
  "set \"BATCH=%~1\"",
  "set \"MAXROUNDS=5\"",
  "set /a ROUND=0",
  "set \"OUT=\"",
  "set \"NEWCLR=\"",
  "set \"MISSING=\"",
  "set \"SAWSEEN=\"",
  "set \"TOUCHED=0\"",
  "set \"RC=1\"",
  "set \"SEENF=%TEMP%\\hoop-hub-run%RUN%-seen.txt\"",
  "set \"OKF=%TEMP%\\hoop-hub-run%RUN%-ok.txt\"",
  "set \"CLRF=%TEMP%\\hoop-hub-run%RUN%-cleared.txt\"",
  "set \"PF=%TEMP%\\hoop-hub-run%RUN%-phone.txt\"",
  "if \"%BATCH%\"==\"\" (",
  "  echo usage: lock-hub-auto BATCH",
  "  echo   BATCH is the batch id from the hub command in Portal -^> Devices -^> Sajili simu.",
  "  exit /b 2",
  ")",
  "echo Fetching the current lock app from %SERVER% ...",
  "curl -fsSL --connect-timeout 20 --speed-time 30 --speed-limit 1000 --retry 2 -o \"%APK%.part\" \"%SERVER%/HOOPLOAN-Lock.apk\"",
  "if errorlevel 1 (",
  "  del /f \"%APK%.part\" >nul 2>&1",
  "  echo Could not fetch %SERVER%/HOOPLOAN-Lock.apk -- check this laptop's internet, then run again.",
  "  echo Nothing was done to any phone.",
  "  exit /b 2",
  ")",
  "move /y \"%APK%.part\" \"%APK%\" >nul",
  "if errorlevel 1 (",
  "  del /f \"%APK%.part\" >nul 2>&1",
  "  echo The download could not be put in place as \"%APK%\" -- run again.",
  "  echo Nothing was done to any phone.",
  "  exit /b 2",
  ")",
  "if not exist \"%APK%\" (",
  "  del /f \"%APK%.part\" >nul 2>&1",
  "  echo The download did not land as \"%APK%\" -- run again.",
  "  echo Nothing was done to any phone.",
  "  exit /b 2",
  ")",
  ">\"%SEENF%\" echo -",
  ">\"%OKF%\" echo -",
  ">\"%CLRF%\" echo -",
  "adb start-server >nul",
  ":round",
  "set /a ROUND+=1",
  "if %ROUND% GTR %MAXROUNDS% (",
  "  echo.",
  "  echo Stopped after %MAXROUNDS% rounds. Read the output above for whichever phone is still",
  "  echo not on result=1 and act on it by hand -- see docs/DEVICE-LOCKING.md.",
  "  set \"RC=1\"",
  "  goto finish",
  ")",
  "adb devices > \"%DEVS%\"",
  "findstr /e /c:\"device\" \"%DEVS%\" >nul",
  "if errorlevel 1 (",
  "  echo No phones ready. Check the cable and \"Allow USB debugging\" on each screen.",
  "  set \"RC=2\"",
  "  if \"%TOUCHED%\"==\"1\" call :earlier",
  "  goto finish",
  ")",
  "echo.",
  "echo === round %ROUND% of %MAXROUNDS% ===",
  "set \"OUT=%TEMP%\\hoop-hub-run%RUN%-round%ROUND%.txt\"",
  "if exist \"%OUT%\" del \"%OUT%\"",
  "set \"WALKED=0\"",
  "set \"ENROLLED=0\"",
  "set \"FAILED=0\"",
  "set \"NOTREADY=0\"",
  "for /f \"usebackq tokens=1,*\" %%a in (\"%DEVS%\") do (",
  "  if \"%%b\"==\"device\" (",
  "    set /a WALKED+=1",
  "    set \"TOUCHED=1\"",
  "    >>\"%SEENF%\" echo %%a",
  "    echo --- %%a --- > \"%PF%\"",
  "    adb -s %%a shell settings put global verifier_verify_adb_installs 0 >> \"%PF%\" 2>&1",
  "    adb -s %%a install -r \"%APK%\" >> \"%PF%\" 2>&1",
  "    if errorlevel 1 >>\"%PF%\" echo failed to install: adb install exited non-zero",
  "    if not errorlevel 0 >>\"%PF%\" echo failed to install: adb install exited non-zero",
  "    adb -s %%a shell dpm set-device-owner %ADMIN% >> \"%PF%\" 2>&1",
  "    adb -s %%a shell am broadcast --include-stopped-packages -a %PKG%.ENROL -n %PKG%/.EnrolReceiver -e server %SERVER% -e batch %BATCH% >> \"%PF%\" 2>&1",
  "    type \"%PF%\" >> \"%OUT%\"",
  "    findstr /c:\"result=1,\" \"%PF%\" >nul",
  "    if errorlevel 1 (",
  "      set /a FAILED+=1",
  "    ) else (",
  "      findstr /c:\"INSTALL_\" /c:\"failed to install\" \"%PF%\" >nul",
  "      if errorlevel 2 (",
  "        set /a FAILED+=1",
  "        echo %%a: its own output could not be read, so its install cannot be vouched for. NOT counted as enrolled.",
  "      ) else if errorlevel 1 (",
  "        set /a ENROLLED+=1",
  "        >>\"%OKF%\" echo %%a",
  "      ) else (",
  "        findstr /c:\"INSTALL_FAILED_VERSION_DOWNGRADE\" \"%PF%\" >nul",
  "        if errorlevel 1 (",
  "          set /a FAILED+=1",
  "          echo %%a: the install failed, so the app that answered result=1 is an OLDER one. NOT counted as enrolled.",
  "        ) else (",
  "          set /a ENROLLED+=1",
  "          >>\"%OKF%\" echo %%a",
  "        )",
  "      )",
  "    )",
  "  ) else if not \"%%a\"==\"*\" if not \"%%a\"==\"List\" if not \"%%a\"==\"adb\" (",
  "    set /a NOTREADY+=1",
  "    >>\"%SEENF%\" echo %%a",
  "    echo NOT READY, skipped: %%a %%b",
  "  )",
  ")",
  "if %WALKED% EQU 0 (",
  "  echo No phone was ready when the walk started -- nothing was enrolled this round. Check the",
  "  echo cable and \"Allow USB debugging\" on each screen, then run this again.",
  "  set \"RC=2\"",
  "  if \"%TOUCHED%\"==\"1\" call :earlier",
  "  goto finish",
  ")",
  "type \"%OUT%\"",
  "findstr /c:\"VERSION_DOWNGRADE\" \"%OUT%\" >nul",
  "if not errorlevel 1 (",
  "  echo.",
  "  echo Note: at least one phone already has a NEWER app than the build the server is serving",
  "  echo right now. That phone keeps its newer app and this still works. It means a lock release",
  "  echo is mid-way -- the version file has landed and the APK build has not -- and the next run",
  "  echo in a few minutes will fetch the newer one.",
  ")",
  "findstr /c:\"result=2,\" \"%OUT%\" >nul",
  "if not errorlevel 1 (",
  "  echo.",
  "  echo At least one phone answered TOKEN MISMATCH. Retrying will not fix this: that handset",
  "  echo already holds a DIFFERENT token. Enrol it on its own with -e current -- see",
  "  echo docs/DEVICE-LOCKING.md, \"When the register and the handset hold different tokens\".",
  "  del \"%OUT%\" >nul 2>&1",
  "  set \"RC=1\"",
  "  goto finish",
  ")",
  "findstr /c:\"result=3,\" \"%OUT%\" >nul",
  "if not errorlevel 1 (",
  "  set \"NEWCLR=\"",
  "  for /f \"usebackq tokens=1,*\" %%a in (\"%DEVS%\") do if \"%%b\"==\"device\" (",
  "    findstr /x /l /c:\"%%a\" \"%CLRF%\" >nul 2>&1",
  "    if errorlevel 1 set \"NEWCLR=1\"",
  "  )",
  "  if not defined NEWCLR (",
  "    echo.",
  "    echo Still NOT DEVICE OWNER on at least one phone after clearing the usual accounts on every",
  "    echo phone that is here. A real signed-in Google account needs Settings on that handset, or a",
  "    echo factory reset with the sign-in skipped -- no adb command does either. Unplug it, deal",
  "    echo with the rest, then run this again for that one on its own.",
  "    del \"%OUT%\" >nul 2>&1",
  "    set \"RC=1\"",
  "    goto finish",
  "  )",
  "  echo.",
  "  echo Clearing the accounts that usually block set-device-owner, on every phone still here...",
  "  for /f \"usebackq tokens=1,*\" %%a in (\"%DEVS%\") do if \"%%b\"==\"device\" (",
  "    adb -s %%a get-state 2>nul | findstr /b /c:\"device\" >nul",
  "    if not errorlevel 1 (",
  "      adb -s %%a shell pm uninstall --user 0 com.google.android.apps.tachyon >nul 2>&1",
  "      adb -s %%a shell pm uninstall --user 0 com.microsoft.office.outlook >nul 2>&1",
  "      adb -s %%a shell pm uninstall --user 0 com.microsoft.skydrive >nul 2>&1",
  "      >>\"%CLRF%\" echo %%a",
  "    )",
  "  )",
  "  del \"%OUT%\" >nul 2>&1",
  "  goto round",
  ")",
  "findstr /c:\"result=5,\" \"%OUT%\" >nul",
  "if not errorlevel 1 (",
  "  echo.",
  "  echo At least one phone could not enrol yet -- no wifi, a stale batch, or it could not read",
  "  echo its own IMEI; the line above names which. Waiting a moment, then trying the whole hub",
  "  echo again...",
  "  del \"%OUT%\" >nul 2>&1",
  "  ping -n 6 127.0.0.1 >nul",
  "  goto round",
  ")",
  "set \"BAD=0\"",
  "if %FAILED% GTR 0 (",
  "  echo.",
  "  echo %FAILED% of %WALKED% phones did not answer result=1 ENROLLED. Read the lines above for",
  "  echo each of them: an install that failed, a bare result=0 which means the enrol never ran, a",
  "  echo cable that dropped, or a phone that never answered all end here.",
  "  set \"BAD=1\"",
  ")",
  "if %NOTREADY% GTR 0 (",
  "  echo.",
  "  echo Phones not ready and skipped: %NOTREADY%, listed above as NOT READY. They are NOT enrolled.",
  "  echo Accept Allow USB debugging on their screens, or replug them, and run this again.",
  "  set \"BAD=1\"",
  ")",
  "set \"MISSING=\"",
  "set \"SAWSEEN=\"",
  "for /f \"usebackq delims=\" %%s in (\"%SEENF%\") do (",
  "  set \"SAWSEEN=1\"",
  "  findstr /x /l /c:\"%%s\" \"%OKF%\" >nul 2>&1",
  "  if errorlevel 1 (",
  "    if not defined MISSING (",
  "      echo.",
  "      echo These phones were on the hub during this run and never answered result=1 ENROLLED, so",
  "      echo they did not finish -- plug each back in, or enrol it on its own, and run this again:",
  "    )",
  "    set \"MISSING=1\"",
  "    echo   %%s",
  "  )",
  ")",
  "if not defined SAWSEEN (",
  "  echo.",
  "  echo Could not read which phones were seen -- treating the run as not finished.",
  "  set \"MISSING=1\"",
  ")",
  "if defined MISSING set \"BAD=1\"",
  "if \"%BAD%\"==\"1\" (",
  "  set \"RC=1\"",
  "  goto finish",
  ")",
  "echo.",
  "echo All %WALKED% phones answered result=1 ENROLLED. Confirm each phone on Devices before boxing",
  "echo it; that is the confirmation that counts, not this terminal.",
  "set \"RC=0\"",
  "goto finish",
  ":finish",
  "del /f \"%APK%\" \"%APK%.part\" \"%DEVS%\" \"%SEENF%\" \"%OKF%\" \"%CLRF%\" \"%PF%\" >nul 2>&1",
  "if defined OUT del /f \"%OUT%\" >nul 2>&1",
  "exit /b %RC%",
  ":earlier",
  "echo.",
  "echo Earlier rounds of THIS run did reach phones, so some may already be enrolled. Confirm each",
  "echo on Devices before boxing it.",
  "set \"RC=1\"",
  "exit /b 0",
];

test('lock-hub-auto.bat only handles the result codes the batch path can actually produce', () => {
  /* THE OPERATOR ASKED FOR THIS EXACT LOOP.
     =========================================================================================
       "cant cmd always check if result 3 run the clearing and return to inserting lock ,
        if result 5 retry the cmd"

     Built as a script rather than a paste-and-repeat because every earlier attempt to talk
     someone through this by hand this evening produced a fresh cmd/PowerShell mistake -- the
     handset never causes the failure here, the shell does. A script removes the retyping.

     Only FOUR result codes are reachable on the batch path, confirmed against EnrolReceiver.java
     rather than assumed: 1 ENROLLED, 2 TOKEN MISMATCH, 3 NOT DEVICE OWNER, 5 the claim failed
     (network, refusal, or an unreadable IMEI, told apart by message text, not by the number).
     Code 4 -- a malformed token -- belongs only to the DIRECT -e token path; the batch path is
     never handed anything a person typed, so a script that checked for it would be defending
     against a state that cannot occur, exactly the kind of feature that looks like it does
     something and does nothing. */
  const enrol = fs.readFileSync(new URL(
    '../android/lock/src/main/java/com/samaritantechs/hooploanlock/EnrolReceiver.java',
    import.meta.url), 'utf8');
  const claimBody = enrol.slice(enrol.indexOf('String batch = intent.getStringExtra("batch");'),
                                enrol.indexOf('say(1, adopt(c, token, existing, fresh));') + 40);
  assert.ok(!/code = 4/.test(claimBody),
    'the batch/claim path must not be able to set code 4 -- if it ever can, this script needs '
    + 'a fourth branch and this assumption is wrong');
  assert.match(claimBody, /code = 5;/, 'a failed claim really does answer 5');
  assert.match(claimBody, /code = 2;/, 'a mismatch really does answer 2');

  const bat = fs.readFileSync(new URL('../scripts/lock-hub-auto.bat', import.meta.url), 'utf8');

  /* THE APK IS FETCHED BY THE SCRIPT, NEVER TAKEN FROM DOWNLOADS. The pasted hub line left that
     path for a reason the guide spells out -- a fixed Downloads name goes on installing the
     oldest build on the laptop -- and this script was still reading it. Same shape as the
     portal line: curl to .part, rename only when curl finished, and the script stops before
     touching any phone if the fetch failed. */
  const batCode = bat.split('\n').filter(l => !/^\s*REM\b/i.test(l)).join('\n');   // the comments may name the mistake
  assert.ok(!/Downloads/.test(batCode), 'nothing in Downloads may ever be what gets installed');
  /* EVERY FILE THIS RUN WRITES CARRIES A NAME OF ITS OWN, REMOVED ON THE WAY OUT. The first cut
     used one fixed %TEMP% name and the review found holes in a row: a leftover from the last run
     satisfied "if not exist" even when the rename had failed (so LAST run's build was
     installed); then, with a delete-first guard, a second window deleted the file out from
     under the first between its installs; then the device list and each round's output were
     found to be fixed names too, so one window's delete made the other's findstr read nothing,
     and every findstr failing falls through to a green "no phone answered 2, 3 or 5" exit on a
     run with no result lines at all. One token, all the names derived from it. */
  assert.match(bat, /set "RUN=%RANDOM%%RANDOM%%RANDOM%"/, 'one token per run');
  assert.match(bat, /set "APK=%TEMP%\\HOOPLOAN-Lock-run%RUN%\.apk"/,
    'the download lives in %TEMP% under a name no other run shares');
  assert.match(bat, /set "DEVS=%TEMP%\\hoop-hub-run%RUN%-devices\.txt"/, 'and so does the device list');
  assert.match(bat, /set "OUT=%TEMP%\\hoop-hub-run%RUN%-round%ROUND%\.txt"/, 'and each round\'s output');
  assert.ok(!/hoop-devices\.txt|hoop-hub-round/.test(batCode),
    'no fixed temp name is left anywhere in the code');
  // The token is set before any of the names that use it, or they would all be empty.
  assert.ok(bat.indexOf('set "RUN=') < bat.indexOf('set "APK=') && bat.indexOf('set "RUN=') < bat.indexOf('set "DEVS='));
  assert.match(bat, /curl -fsSL --connect-timeout 20 --speed-time 30 --speed-limit 1000 --retry 2 -o "%APK%\.part" "%SERVER%\/HOOPLOAN-Lock\.apk"/,
    'fetched from the server with the same bounded curl as the pasted line');
  const fetchBlock = bat.slice(bat.indexOf('echo Fetching the current lock app'), bat.indexOf(':round'));
  assert.ok(!/del \/?f? ?"%APK%"/.test(fetchBlock), 'nothing deletes an APK before the fetch: no name is shared, so there is nothing to clear');
  assert.match(fetchBlock, /if errorlevel 1 \(\s*\r?\n\s*del \/f "%APK%\.part" >nul 2>&1\s*\r?\n[\s\S]{0,300}?exit \/b 2/,
    'a failed fetch deletes the half file and stops before any phone is touched');
  assert.match(fetchBlock, /move \/y "%APK%\.part" "%APK%" >nul\s*\r?\nif errorlevel 1 \(\s*\r?\n\s*del \/f "%APK%\.part" >nul 2>&1\s*\r?\n[\s\S]{0,300}?exit \/b 2\s*\r?\n\)/,
    'a failed rename deletes the half file and stops; nothing falls through to a name that does not exist');
  assert.ok(fetchBlock.indexOf('if errorlevel 1') < fetchBlock.indexOf('if not exist "%APK%"'),
    'the rename check comes before the existence check');
  assert.ok(bat.indexOf('curl -fsSL') < bat.indexOf(':round'), 'fetched once, before the first round');
  // The path is quoted wherever it is echoed: a ) or & in the Windows user name, which %TEMP%
  // carries, would otherwise end the enclosing block early.
  assert.ok(!/echo [^\r\n"]*[^"\r\n]%APK%/.test(batCode), 'every echo of the path quotes it');
  // Every way out of the rounds runs through :finish, which removes this run's files.
  const afterFetch = bat.slice(bat.indexOf(':round'));
  assert.match(afterFetch, /:finish\s*\r?\ndel \/f "%APK%" "%APK%\.part" "%DEVS%" "%SEENF%" "%OKF%" "%CLRF%" "%PF%" >nul 2>&1\s*\r?\nif defined OUT del \/f "%OUT%" >nul 2>&1\s*\r?\nexit \/b %RC%/,
    'the download, its half file, the device list, the four tracking files and the round file are removed when the run ends');
  assert.equal((afterFetch.match(/exit \/b/g) || []).length, 2,
    'after the fetch there are two: the one at :finish, and the return of the :earlier subroutine');
  assert.match(afterFetch, /:earlier\s*\r?\n[\s\S]*?set "RC=1"\s*\r?\nexit \/b 0\s*$/,
    ':earlier is the last thing in the file, says earlier rounds reached phones, and returns red');
  assert.ok((afterFetch.match(/set "RC=\d"\s*\r?\n\s*goto finish/g) || []).length >= 4,
    'each outcome sets its code and goes to :finish');
  // The fetch block's last exit also cleans up after itself and says nothing was done.
  assert.match(fetchBlock, /if not exist "%APK%" \(\s*\r?\n\s*del \/f "%APK%\.part" >nul 2>&1\s*\r?\n[\s\S]{0,200}?Nothing was done to any phone\.[\s\S]{0,60}?exit \/b 2/,
    'even the unreachable exit leaves nothing behind and says nothing was done');

  /* NOTHING WALKED. The readiness check passed, but by the time the walk read the snapshot no row
     was `device`, or none survived. Nothing was attempted; it used to fall through to "every
     result line above should read result=1" and exit 0. */
  const walk = afterFetch.slice(afterFetch.indexOf('for /f'), afterFetch.indexOf('type "%OUT%"'));
  assert.match(walk, /if %WALKED% EQU 0 \(\s*\r?\n[\s\S]{0,300}?nothing was enrolled[\s\S]{0,200}?set "RC=2"\s*\r?\n\s*if "%TOUCHED%"=="1" call :earlier\s*\r?\n\s*goto finish\s*\r?\n\)/,
    'a round in which no phone was walked is reported as such and exits non-zero; red, not "nothing done", once an earlier round reached a phone');

  // The file is committed with the CRLF endings cmd expects, like lock-bench.bat.
  assert.ok(!/(^|[^\r])\n/.test(bat), 'every line of lock-hub-auto.bat ends CRLF');
  // Play Protect's USB-install check is switched off on each phone first, as the pasted line does.
  assert.match(bat, /adb -s %%a shell settings put global verifier_verify_adb_installs 0 >> "%PF%" 2>&1\s*\r?\n\s*adb -s %%a install -r "%APK%"/);

  // The three commands are the real ones, targeted at THAT phone -- never the bare command,
  // which on a hub full of phones would hit whichever one adb picks.
  assert.match(bat, /adb -s %%a install -r "%APK%"/);
  assert.match(bat, /adb -s %%a shell dpm set-device-owner %ADMIN%/);
  assert.match(bat, /adb -s %%a shell am broadcast --include-stopped-packages/);
  assert.match(bat, /-a %PKG%\.ENROL -n %PKG%\/\.EnrolReceiver/);
  assert.match(bat, /-e batch %BATCH%/, 'the batch flag, not a token -- this drives many phones');

  // Component and action names must match what the manifest actually declares.
  const manifest = fs.readFileSync(new URL(
    '../android/lock/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.match(manifest, /android:name="\.EnrolReceiver"/);
  assert.match(manifest, /android:name="com\.samaritantechs\.hooploanlock\.ENROL"/);

  /* THE THREE BRANCHES, IN ORDER, AND WHAT EACH ONE MUST NEVER DO. */
  const two = bat.slice(bat.indexOf('findstr /c:"result=2,"'), bat.indexOf('findstr /c:"result=3,"'));
  const three = bat.slice(bat.indexOf('findstr /c:"result=3,"'), bat.indexOf('findstr /c:"result=5,"'));
  const five = bat.slice(bat.indexOf('findstr /c:"result=5,"'));

  // result=2: stops. A retry cannot turn a wrong token into the right one.
  assert.match(two, /set "RC=1"\s*\r?\n\s*goto finish/, 'a mismatch must stop the script (through :finish, which removes the download)');
  assert.ok(!/goto round/.test(two), 'and never loop back on its own');

  // result=3: clears the same three packages the portal and the manual now agree on, once,
  // then retries; a second refusal after clearing must stop rather than loop forever against
  // a real Google account no adb command can remove.
  assert.match(three, /pm uninstall --user 0 com\.google\.android\.apps\.tachyon/);
  assert.match(three, /pm uninstall --user 0 com\.microsoft\.office\.outlook/);
  assert.match(three, /pm uninstall --user 0 com\.microsoft\.skydrive/);
  assert.match(three, /findstr \/x \/l \/c:"%%a" "%CLRF%" >nul 2>&1\s*\r?\n\s*if errorlevel 1 set "NEWCLR=1"/,
    'a phone is cleared once, tracked by SERIAL: one never cleared (still waiting on its USB dialog, or plugged in later) is cleared, not blamed');
  assert.match(three, /if not defined NEWCLR \(\s*\r?\n[\s\S]{0,700}?Still NOT DEVICE OWNER/,
    'the stop is taken only when every phone here has already been cleared');
  assert.ok(!/%NEWCLR%/.test(three.split('\n').filter(l => !/^\s*REM\b/i.test(l)).join('\n')), 'NEWCLR is tested with `if defined`: a %NEWCLR% inside this block is read before the loop that sets it');
  assert.match(three, /adb -s %%a get-state 2>nul \| findstr \/b \/c:"device" >nul\s*\r?\n\s*if not errorlevel 1 \(\s*\r?\n(\s*adb -s %%a shell pm uninstall [^\n]*\n){3}\s*>>"%CLRF%" echo %%a\s*\r?\n\s*\)/,
    'a phone is recorded as cleared only if get-state PRINTED device at the moment of clearing (it exits 0 for an offline phone, so the text is what counts): a dropped phone is cleared on the next round, not blamed for "still not owner"');
  assert.ok(!/^\s*REM\b/im.test(three), 'no comment sits inside the result=3 block: cmd reads a block whole before running any of it, and a bracket in a comment there is a trap');
  assert.ok(!/CLEARED/.test(batCode), 'no global "cleared once" flag is left to blame a phone that was never cleared');
  assert.match(three, /goto round/, 'and it does retry after clearing');

  // result=5: nothing local to fix, so it only waits and retries -- no uninstall, no exit.
  assert.ok(!/pm uninstall/.test(five), 'nothing is uninstalled on a network failure');
  assert.match(five, /goto round/, 'it retries rather than giving up on the first miss');

  // The loop is bounded. An operator who leaves this running must not come back to a script
  // still hammering a phone that was never going to answer.
  assert.match(bat, /set "MAXROUNDS=\d+"/);
  assert.match(bat, /if %ROUND% GTR %MAXROUNDS%/);

  // And re-checked every round, not just once at the top -- a hub that goes empty mid-loop
  // must not fall through to "no failures seen" and report success on zero phones.
  const rounds = bat.split(':round');
  assert.ok(rounds.length > 1, 'the round label exists');
  assert.match(rounds[1], /findstr \/e \/c:"device"/,
    'the device check runs inside the loop body, not only before it');

  /* SUCCESS IS PROVEN PHONE BY PHONE, AND EVERY EXIT CODE IS PINNED BY VALUE.
     =========================================================================================
     The script only ever recognised NAMED failures (result=2, 3, 5); anything else fell through
     to "every result line above should read result=1" and exit 0. A first fix made the gates
     global ("some result=1 exists", "no result=0 anywhere") and a review showed one answering
     phone then vouched for every other. The per-phone cut kept a COUNT of phones seen, and two
     reviewers found the same hole in it independently: a failed phone pulled out and replaced
     by a new one leaves the count where it was, and the run went green with the failed phone
     never named. So the run now tracks WHO: every serial any round listed, and every serial that
     answered result=1 on a clean install, and the gate is the difference between the two. A
     decision-table model of this logic (27 scenarios, each of those holes among them) was run
     before the script was changed. */
  const rcAfter = (src, marker, rc, why) => {
    const at = src.indexOf(marker);
    assert.ok(at >= 0, 'missing: ' + marker);
    const block = src.slice(at, at + 900);
    assert.match(block, new RegExp('set "RC=' + rc + '"\\s*\\r?\\n\\s*goto finish'), why);
  };
  const rcAfterTouched = (src, marker, why) => {
    const at = src.indexOf(marker);
    assert.ok(at >= 0, 'missing: ' + marker);
    assert.match(src.slice(at, at + 900),
      /set "RC=2"\s*\r?\n\s*if "%TOUCHED%"=="1" call :earlier\s*\r?\n\s*goto finish/, why);
  };
  const body = bat.slice(bat.indexOf(':round'));
  const loop = body.slice(body.indexOf('for /f "usebackq'), body.indexOf('type "%OUT%"'));

  // The run's tracking files: four names from the one token, never from a serial.
  for (const [v, n] of [['SEENF', 'seen'], ['OKF', 'ok'], ['CLRF', 'cleared'], ['PF', 'phone']]) {
    assert.match(bat, new RegExp('set "' + v + '=%TEMP%\\\\hoop-hub-run%RUN%-' + n + '\\.txt"'), v + ' carries the run token');
  }
  assert.ok(!/hoop-hub-run%RUN%-%%/.test(batCode),
    'no serial becomes part of a file name: a wifi-adb serial is ip:port and a colon in a name makes an NTFS stream');
  assert.match(bat, />"%SEENF%" echo -\s*\r?\n>"%OKF%" echo -\s*\r?\n>"%CLRF%" echo -/, 'each tracking file exists, with a line no serial can be, before findstr first reads it');
  assert.ok(bat.indexOf('>"%OKF%" echo -') > bat.indexOf('if not exist "%APK%"'),
    'they are created only after every exit that comes before the rounds, so none of those leaves a file behind');
  // Nothing inherited may stand in for the run's own values; RC defaults to red.
  const head = bat.slice(0, bat.indexOf(':round'));
  assert.match(head, /set "OUT="\s*\r?\n/, 'an OUT inherited from the environment is never handed to del at :finish');
  assert.match(head, /set "RC=1"\s*\r?\n/, 'a route into :finish that forgot to set a code is red, not green');
  assert.match(head, /set "TOUCHED=0"/);
  // adb's start-up chatter is spent before the first snapshot is read.
  assert.match(head, /adb start-server >nul\s*\r?\n\s*$/, 'the server is started once, right before the first round');
  assert.ok(head.indexOf('adb start-server') > head.indexOf('curl -fsSL'), 'and only after the fetch decided the run is going ahead');

  // One enumeration per round, and the walk reads that same snapshot rather than asking again.
  assert.equal((body.match(/adb devices > "%DEVS%"/g) || []).length, 1, 'one snapshot per round');
  assert.match(loop, /^for \/f "usebackq tokens=1,\*" %%a in \("%DEVS%"\) do \(/,
    'the walk reads the snapshot the readiness check read; a second adb devices could disagree');
  assert.ok(!/skip=1/.test(loop), 'no row is skipped by position: the header and any stdout daemon lines are recognised by name');
  assert.ok(body.indexOf('del "%DEVS%"') < 0, 'the snapshot is not deleted before the walk has read it');

  // Every row is accounted for BY SERIAL: walked and not-ready rows both enter the seen file.
  assert.equal((loop.match(/>>"%SEENF%" echo %%a/g) || []).length, 2, 'a walked row and a not-ready row each enter the seen file');
  assert.ok(!/echo %%a>>?/.test(batCode), 'a serial is never put directly before a > : a numeric one would be read as a handle number');
  assert.match(loop, /\) else if not "%%a"=="\*" if not "%%a"=="List" if not "%%a"=="adb" \(\s*\r?\n\s*set \/a NOTREADY\+=1\s*\r?\n\s*>>"%SEENF%" echo %%a\s*\r?\n\s*echo NOT READY, skipped: %%a %%b/,
    'unauthorized, offline, authorizing, recovery -- anything but device -- is named and remembered; adb\'s own chatter lines are not phones');

  // Each phone is judged on its own output.
  assert.match(loop, /echo --- %%a --- > "%PF%"/, 'the phone file is emptied for every phone');
  assert.match(loop, /type "%PF%" >> "%OUT%"/, 'its output still reaches the round file the retry branches read');
  assert.match(loop, /findstr \/c:"result=1," "%PF%" >nul\s*\r?\n\s*if errorlevel 1 \(\s*\r?\n\s*set \/a FAILED\+=1\s*\r?\n\s*\) else \(/,
    'a phone is enrolled only if ITS OWN broadcast printed result=1');
  assert.ok(!/findstr \/c:"result=0"|SKIPPED/.test(batCode), 'no global result scan stands in for a per-phone check');
  // ... on a clean install. A failed install can leave an OLDER app whose receiver says result=1.
  // adb's own exit code is evidence too: some failures print neither INSTALL_ nor "failed to install"
  // (the apk gone from %TEMP% -- "failed to stat" -- or a cable that flaps for one command).
  assert.match(loop, /install -r "%APK%" >> "%PF%" 2>&1\s*\r?\n\s*if errorlevel 1 >>"%PF%" echo failed to install: adb install exited non-zero\s*\r?\n\s*if not errorlevel 0 >>"%PF%" echo failed to install: adb install exited non-zero\s*\r?\n\s*adb -s %%a shell dpm set-device-owner/,
    'the install\'s exit code is read straight after it, before anything else can change it, and written where the text check looks; `if errorlevel 1` cannot see a negative code, adb\'s push-install path exits -1, so the negative codes have a line of their own');
  assert.match(loop, /findstr \/c:"INSTALL_" \/c:"failed to install" "%PF%" >nul\s*\r?\n\s*if errorlevel 2 \(\s*\r?\n\s*set \/a FAILED\+=1\s*\r?\n[^\n]*NOT counted as enrolled\.\r?\n\s*\) else if errorlevel 1 \(\s*\r?\n\s*set \/a ENROLLED\+=1\s*\r?\n\s*>>"%OKF%" echo %%a\s*\r?\n\s*\) else \(/,
    'a clean install plus result=1 is the only ordinary way into the ok file, and a findstr that could not read the file (errorlevel 2) is not a clean install');
  assert.match(loop, /findstr \/c:"INSTALL_FAILED_VERSION_DOWNGRADE" "%PF%" >nul\s*\r?\n\s*if errorlevel 1 \(\s*\r?\n\s*set \/a FAILED\+=1\s*\r?\n[^\n]*OLDER one[^\n]*\r?\n\s*\) else \(\s*\r?\n\s*set \/a ENROLLED\+=1\s*\r?\n\s*>>"%OKF%" echo %%a/,
    'a failed install is red, except a NEWER app already on the phone (a downgrade refused), which is fine');
  assert.equal((loop.match(/>>"%OKF%" echo %%a/g) || []).length, 2, 'exactly two ways into the ok file, both of them result=1 on an acceptable install');

  // Counters are reset every round; the seen/ok/cleared files are not.
  assert.match(body, /set "WALKED=0"\s*\r?\nset "ENROLLED=0"\s*\r?\nset "FAILED=0"\s*\r?\nset "NOTREADY=0"/);
  assert.ok(!/PEAK|set \/a SEEN=/.test(batCode), 'the count-based gone-phone check is gone: a count cannot tell a swapped phone from a steady one');
  assert.ok(!/(^|[^>])>"%(SEENF|OKF|CLRF)%"/m.test(body), 'the tracking files are created once, before the first round, and only appended to after');

  // Exit codes, by value.
  rcAfter(body, 'if %ROUND% GTR %MAXROUNDS% (', 1, 'running out of rounds exits 1');
  rcAfterTouched(body, 'echo No phones ready.', 'no phone ready at the start of a round exits 2 -- or 1 once an earlier round reached one');
  rcAfterTouched(body, 'if %WALKED% EQU 0 (', 'nothing walked exits 2 -- or 1 once an earlier round reached a phone');
  rcAfter(body, 'Still NOT DEVICE OWNER', 1, 'still not Device Owner after clearing exits 1');
  rcAfter(body, 'if "%BAD%"=="1" (', 1, 'any reason for red exits 1');

  // The tail: every reason is evaluated and printed, THEN the gate, THEN the one green path.
  const iFailed = body.indexOf('if %FAILED% GTR 0 (');
  const iNotReady = body.indexOf('if %NOTREADY% GTR 0 (');
  const iMissing = body.indexOf('set "MISSING="');
  const iGate = body.indexOf('if "%BAD%"=="1" (');
  const iGreenText = body.indexOf('answered result=1 ENROLLED. Confirm each phone');
  const iGreen = body.indexOf('set "RC=0"');
  assert.ok(body.indexOf('findstr /c:"result=5,"') < iFailed && iFailed < iNotReady && iNotReady < iMissing && iMissing < iGate,
    'after the retry branches: failed, not ready, missing -- each prints its reason -- and then the gate');
  assert.match(body.slice(iMissing, iGate),
    /^set "MISSING="\r?\nset "SAWSEEN="\r?\nfor \/f "usebackq delims=" %%s in \("%SEENF%"\) do \(\s*\r?\n\s*set "SAWSEEN=1"\s*\r?\n\s*findstr \/x \/l \/c:"%%s" "%OKF%" >nul 2>&1\s*\r?\n\s*if errorlevel 1 \([\s\S]*?set "MISSING=1"\s*\r?\n\s*echo   %%s\s*\r?\n\s*\)\s*\r?\n\)\s*\r?\nif not defined SAWSEEN \([\s\S]*?set "MISSING=1"\s*\r?\n\)\s*\r?\nif defined MISSING set "BAD=1"\s*\r?\n/,
    'every serial seen is tested one at a time against the ok file and named when absent; any findstr failure (errorlevel 2 is not 0) counts as absent; and a loop that read nothing (the seen file always has its first line) is red too, so no answer is never an all-clear');
  assert.ok(!/\/g:/.test(batCode), 'no findstr /g set-difference anywhere: its multi-string quirks cannot be tested without Windows');
  assert.ok(iGate < iGreenText && iGreenText < iGreen, 'the green text is printed only after the gate, on the one green path');
  assert.equal((body.match(/set "RC=0"/g) || []).length, 1, 'there is exactly one way to exit 0');
  assert.equal((body.match(/set "BAD=1"/g) || []).length, 3, 'three independent reasons feed the gate');

  // The whole code, line for line. Trailing whitespace is kept: it is part of what cmd runs.
  const codeNow = bat.replace(/\r/g, '').split('\n').filter(l => l.trim() !== '' && !/^\s*REM\b/i.test(l));
  assert.deepEqual(codeNow, LOCK_HUB_AUTO_CODE,
    'a code line of lock-hub-auto.bat changed: update LOCK_HUB_AUTO_CODE in the same diff, and say why the change is safe');

  // Extensions on and delayed expansion off, whatever the caller\'s cmd was started with: a ! in
  // a Windows user name would otherwise be eaten out of %TEMP% and every path below would break.
  assert.match(bat, /^setlocal EnableExtensions DisableDelayedExpansion\r?$/m);
});

/* SHIFTING A HANDSET TO THE OTHER COMPANY, WITHOUT A FACTORY RESET.
   -----------------------------------------------------------------------------------
     "another button for shift so that hoop can shift a device to hope and viceversa
      saving re-enlorrment energy"

   Achia gives up Device Owner, and taking it back is refused while any account is signed
   in -- so on a phone that has been in use, achia-then-enrol means a factory reset. Shift
   writes an ORDER onto the row instead: the next beat hands the phone a server + batch,
   exactly like a lock order, and the phone does the rest without ever letting go of
   ownership -- see Shift.java in android/lock, and hope-pmo-v2's mirror of this test. */
test('a shift order rides the next beat, exactly like a lock order does', async () => {
  const d = fleet([{ imei: 'S1', state: 'enrolled', enrol_token: 'tokS1' }]);

  assert.equal(await (async () => { try {
    await _FNS.deviceShift(d, ADMIN, { imeis: 'S1', server: 'http://other.example', batch: 'a'.repeat(32) });
    return 200;
  } catch (e) { return e.status; } })(), 400, 'http, not https, is refused');
  assert.equal(await (async () => { try {
    await _FNS.deviceShift(d, ADMIN, { imeis: 'S1', server: 'https://other.example', batch: 'not-a-batch' });
    return 200;
  } catch (e) { return e.status; } })(), 400, 'a batch that is not 32 hex characters is refused');

  const ordered = await _FNS.deviceShift(d, ADMIN,
    { imeis: 'S1', server: 'https://other.example/', batch: 'b'.repeat(32) });
  assert.equal(ordered.ordered, 1);
  assert.equal(ordered.server, 'https://other.example', 'a trailing slash is trimmed');

  const beat = await deviceApi(d, 'dev_beat', [{ token: 'tokS1' }], NOW);
  assert.deepEqual(beat.shift, { server: 'https://other.example', batch: 'b'.repeat(32) });
});

test('the departing phone tells this office it left, and the row reads released', async () => {
  const d = fleet([{ imei: 'S2', state: 'enrolled', enrol_token: 'tokS2' }]);
  await _FNS.deviceShift(d, ADMIN, { imeis: 'S2', server: 'https://other.example', batch: 'd'.repeat(32) });

  const said = await deviceApi(d, 'dev_shifted', [{ token: 'tokS2' }], NOW);
  assert.equal(said.ok, true);

  const row = d._dump('devices').find(r => r.imei === 'S2');
  assert.equal(row.state, 'released');
  assert.equal(row.shift_server, null, 'the order is cleared once it is confirmed');
  const ev = d._dump('device_events').find(x => x.event === 'shifted');
  assert.ok(ev, 'the transition is in the trail');
});

test('a released phone is not shiftable, and an unknown IMEI is refused up front', async () => {
  const d = fleet([{ imei: 'S3', state: 'released', enrol_token: 'tokS3' }]);
  const r = await _FNS.deviceShift(d, ADMIN, { imeis: 'S3', server: 'https://other.example', batch: 'e'.repeat(32) });
  assert.equal(r.ordered, 0);
  assert.equal(r.alreadyReleased, 1, 'a released phone is not beating here to receive it');

  assert.equal(await (async () => { try {
    await _FNS.deviceShift(fleet([]), ADMIN,
      { imeis: 'GHOST', server: 'https://other.example', batch: 'f'.repeat(32) });
    return 200;
  } catch (e) { return e.status; } })(), 400, 'nothing on the register to order at all');
});

test('the state and reason a shift carries are trusted only in the safe direction', async () => {
  const d = fleet([{ imei: 'S4', state: 'enrolled', enrol_token: 'tokS4',
    enrol_batch: 'g'.repeat(32), enrol_batch_at: new Date(NOW).toISOString() }]);
  const got = await deviceApi(d, 'dev_claim',
    [{ batch: 'g'.repeat(32), imeis: ['S4'], state: 'locked', reason: 'ameacha kazi na simu' }], NOW);
  assert.ok(got.token);
  const row = d._dump('devices').find(r => r.imei === 'S4');
  assert.equal(row.state, 'locked');
  assert.match(row.state_reason, /ameacha kazi na simu/);

  // A row this office already decided about is never overwritten by an incoming claim.
  const d2 = fleet([{ imei: 'S5', state: 'locked', state_reason: 'ofisi hii iliamua',
    enrol_token: 'tokS5', enrol_batch: 'h'.repeat(32), enrol_batch_at: new Date(NOW).toISOString() }]);
  await deviceApi(d2, 'dev_claim',
    [{ batch: 'h'.repeat(32), imeis: ['S5'], state: 'lost', reason: 'x' }], NOW);
  const row2 = d2._dump('devices').find(r => r.imei === 'S5');
  assert.equal(row2.state, 'locked', 'this office\'s own lock stands');
  assert.equal(row2.state_reason, 'ofisi hii iliamua');
});

/* NO VERIFICATION, AND SEEN IN ONE PLACE ONLY -- see hope-pmo-v2's mirror of these.
     "hope><hoop needs no verification" / "and should be seen in only hoop/hope" */
test('deviceShift with no batch: no secret says need-batch; with the secret it asks the other office itself', async () => {
  const d = fleet([{ imei: 'S10', state: 'enrolled', enrol_token: 'tokS10' }]);
  const saved = process.env.DEVICE_SHIFT_SECRET;
  delete process.env.DEVICE_SHIFT_SECRET;
  await assert.rejects(() => _FNS.deviceShift(d, ADMIN, { imeis: 'S10', server: 'https://hope-pmo-v2.vercel.app' }),
    x => x.status === 400 && x.code === 'need-batch');
  process.env.DEVICE_SHIFT_SECRET = 'shared-secret-xyz';
  const realFetch = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, batch: 'f'.repeat(32) }) }; };
  try {
    const r = await _FNS.deviceShift(d, ADMIN, { imeis: 'S10', server: 'https://hope-pmo-v2.vercel.app/' });
    assert.equal(r.ordered, 1);
    assert.equal(calls[0].url, 'https://hope-pmo-v2.vercel.app/api/shift-batch');
    assert.equal(calls[0].body.secret, 'shared-secret-xyz');
    assert.deepEqual(calls[0].body.imeis, ['S10']);
    const beat = await deviceApi(d, 'dev_beat', [{ token: 'tokS10' }], NOW);
    assert.deepEqual(beat.shift, { server: 'https://hope-pmo-v2.vercel.app', batch: 'f'.repeat(32) });
    globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({ ok: false, error: 'Shift secret refused.' }) });
    const d2 = fleet([{ imei: 'S11', state: 'enrolled', enrol_token: 'tokS11' }]);
    await assert.rejects(() => _FNS.deviceShift(d2, ADMIN, { imeis: 'S11', server: 'https://hope-pmo-v2.vercel.app' }),
      x => x.status === 400 && /refused/i.test(x.message));
    assert.ok(!d2._dump('devices').find(r => r.imei === 'S11').shift_server, 'no order written');
  } finally {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.DEVICE_SHIFT_SECRET; else process.env.DEVICE_SHIFT_SECRET = saved;
  }
});

test('the receiving side mints a batch only for the shared secret', async () => {
  const { shiftBatch } = await import('../api/shift-batch.js');
  const saved = process.env.DEVICE_SHIFT_SECRET;
  try {
    delete process.env.DEVICE_SHIFT_SECRET;
    await assert.rejects(() => shiftBatch(fleet([]), { secret: 'x', imeis: ['S20'] }), x => x.status === 403);
    process.env.DEVICE_SHIFT_SECRET = 'shared-secret-xyz';
    await assert.rejects(() => shiftBatch(fleet([]), { secret: 'wrong-length', imeis: ['S20'] }), x => x.status === 403);
    await assert.rejects(() => shiftBatch(fleet([]), { secret: 'shared-secret-xyx', imeis: ['S20'] }), x => x.status === 403);
    const d = fleet([]);
    const r = await shiftBatch(d, { secret: 'shared-secret-xyz', imeis: ['S20'], from: 'HOPE' });
    assert.match(r.batch, /^[0-9a-f-]{32,36}$/);
    const row = d._dump('devices').find(x => x.imei === 'S20');
    assert.ok(row, 'enrolled here, ready to be claimed');
    assert.match(String(row.enrolled_by || ''), /SHIFT:HOPE/);
  } finally {
    if (saved === undefined) delete process.env.DEVICE_SHIFT_SECRET; else process.env.DEVICE_SHIFT_SECRET = saved;
  }
});

test('a phone that has shifted away is off the panes and counts, but a search still finds it', async () => {
  const d = fleet([
    { imei: '303030303030330', state: 'released', state_by: 'shift', enrol_token: 'tokA' },
    { imei: '303030303030331', state: 'enrolled', enrol_token: 'tokB' },
  ]);
  const list = await _FNS.deviceList(d, ADMIN, {});
  assert.deepEqual(list.rows.map(r => r.imei), ['303030303030331']);
  assert.equal(list.counts.released, 0);
  const rel = await _FNS.deviceList(d, ADMIN, { state: 'released' });
  assert.equal(rel.rows.length, 0, 'not even on the released filter -- it is the other office\'s now');
  const found = await _FNS.deviceList(d, ADMIN, { q: '303030303030330' });
  assert.equal(found.rows.length, 1);
});

test('"[object PointerEvent]" is not two phones: a token with brackets, quotes or spaces is refused', async () => {
  const d = fleet([]);
  await assert.rejects(() => _FNS.deviceEnrol(d, ADMIN, { imeis: '[object PointerEvent]' }),
    x => x.status === 400 && /Not an IMEI/.test(x.message));
  await assert.rejects(() => _FNS.deviceShift(d, ADMIN, { imeis: ['[object', 'PointerEvent]'], server: 'https://x.example', batch: 'a'.repeat(32) }),
    x => x.status === 400 && /Not an IMEI/.test(x.message));
  assert.equal(d._dump('devices').length, 0, 'nothing reached the table');
});

/* =========================================================================================
   AFTER A WIPE -- Factory Reset Protection, named by the office (2026-09-18).
     "does our lock persist through OS rebootings of (Flashing ROMs / Fastboot flashing, Odin
      (Samsung), SP Flash Tool, Fastboot/ADB commands)"
   It does not; what outlives a wipe is the FRP record, and the office names who may pass
   setup afterwards. The beat carries the accounts down and the handset's verdict back up.
   ========================================================================================= */
test('the beat and the handshake carry the FRP account IDs: digits only, de-duplicated, capped', async () => {
  const d = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1' }],
    [{ key: 'DEVICE_FRP_ACCOUNT_IDS', value: ' 123456789012345678901, hope.pmo24@gmail.com ; 123456789012345678901\n 99887766 ' }]);
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: false }], NOW);
  assert.deepEqual(r.frpAccounts, ['123456789012345678901', '99887766'],
    'an address pasted by mistake never reaches a handset as a policy naming nobody; a repeat is one');
  const h = await deviceApi(d, 'dev_hello', [{ token: 'tok1' }], NOW);
  assert.deepEqual(h.frpAccounts, ['123456789012345678901', '99887766'], 'fenced on the bench, before it leaves');
});

test('FRP: blank clears, unreadable says nothing, and a retiring phone is sent an empty list', async () => {
  const blank = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1' }], [{ key: 'DEVICE_FRP_ACCOUNT_IDS', value: '' }]);
  assert.deepEqual((await deviceApi(blank, 'dev_beat', [{ token: 'tok1', locked: false }], NOW)).frpAccounts, [],
    'the office blanked it: every phone drops the fence on its next beat');
  const unset = fleet([{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1' }], []);
  assert.deepEqual((await deviceApi(unset, 'dev_beat', [{ token: 'tok1', locked: false }], NOW)).frpAccounts, [],
    'never set is the same as blank: no fence');
  // A settings table that cannot be read: the field is ABSENT, so the handset keeps what it has.
  const wobble = fakeDb({ devices: [{ imei: 'D1', state: 'enrolled', enrol_token: 'tok1' }], device_events: [], settings: [] },
    { missingColumns: { settings: ['value'] } });
  const w = await deviceApi(wobble, 'dev_beat', [{ token: 'tok1', locked: false }], NOW);
  assert.equal(w.ok, true, 'the beat itself never fails over settings');
  assert.ok(!('frpAccounts' in w) || w.frpAccounts === undefined, 'a wobble must not strip the fleet: ' + JSON.stringify(w.frpAccounts));
  const rel = fleet([{ imei: 'D1', state: 'released', enrol_token: 'tok1' }], [{ key: 'DEVICE_FRP_ACCOUNT_IDS', value: '123456789' }]);
  const q = await deviceApi(rel, 'dev_beat', [{ token: 'tok1', locked: false }], NOW);
  assert.equal(q.retire, true);
  assert.deepEqual(q.frpAccounts, [], 'a paid-off phone is nobody\'s to fence');
});

test('FRP: what the handset made of it is kept on the row, only when it changes, and the register counts it', async () => {
  const d = fleet([
    { imei: 'D1', state: 'enrolled', enrol_token: 'tok1' },
    { imei: 'D2', state: 'enrolled', enrol_token: 'tok2' },
    { imei: 'D3', state: 'enrolled', enrol_token: 'tok3' },
  ]);
  await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: false, frp: 'set:1' }], NOW);
  await deviceApi(d, 'dev_beat', [{ token: 'tok2', locked: false, frp: 'unsupported:android<11' }], NOW);
  await deviceApi(d, 'dev_beat', [{ token: 'tok3', locked: false }], NOW);
  const rows = Object.fromEntries(d._dump('devices').map(r => [r.imei, r]));
  assert.equal(rows.D1.frp, 'set:1'); assert.equal(rows.D2.frp, 'unsupported:android<11');
  assert.ok(!rows.D3.frp, 'an older APK that never said leaves the column alone');
  const list = await _FNS.deviceList(d, ADMIN, {});
  const by = Object.fromEntries(list.rows.map(r => [r.imei, r]));
  assert.equal(by.D1.frpState, 'set'); assert.equal(by.D2.frpState, 'not'); assert.equal(by.D3.frpState, '',
    'never said is neither fenced nor not -- the screen must not read silence as "no"');
  assert.equal(list.counts.frpSet, 1); assert.equal(list.counts.frpNot, 1);
  // A long or odd report is capped, never refused: the beat is the contract.
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok3', locked: false, frp: 'error:' + 'x'.repeat(200) }], NOW);
  assert.equal(r.ok, true);
  assert.equal(d._dump('devices').find(x => x.imei === 'D3').frp.length, 80);
});

test('FRP: before RUN-ME-2026-09-18-device-frp.sql the beat still lands and the pane still opens', async () => {
  const d = fakeDb({ devices: [{ imei: 'D1', state: 'locked', enrol_token: 'tok1', reported: null }], device_events: [],
    settings: [{ key: 'DEVICE_FRP_ACCOUNT_IDS', value: '123456789' }] },
    { missingColumns: { devices: ['frp'] } });
  const r = await deviceApi(d, 'dev_beat', [{ token: 'tok1', locked: true, frp: 'set:1' }], NOW);
  assert.equal(r.ok, true); assert.equal(r.command, 'lock');
  assert.deepEqual(r.frpAccounts, ['123456789'], 'the accounts still go down: the column is only the report');
  const row = d._dump('devices')[0];
  assert.equal(row.reported, 'locked', 'the beat wrote everything else');
  assert.ok(!('frp' in row) || row.frp == null, 'and dropped the one column the database lacks');
  const list = await _FNS.deviceList(d, ADMIN, {});
  assert.equal(list.rows.length, 1); assert.equal(list.rows[0].frpState, '');
  assert.equal(list.counts.frpSet, 0);
});
