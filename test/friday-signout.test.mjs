/* THE WEEKLY SIGN-OUT.

     "I think we should lock them out every friday llike we do withg hope" -- the owner

   Every kept sign-in (the portal, the calls app, the upload page) lapses at Friday 00:00 East
   Africa time and the code is typed again. What can go wrong quietly: a page's own copy of the
   clock drifting from the others, the deploy throwing everybody out mid-week, or an officer
   with no network being signed out of the only copy of the list they can still work. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { lastFridayKey } from '../api/_lib/time.js';

const read = f => fs.readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
const CALL = read('call.html'), PORTAL = read('portal.html'), UPLOAD = read('upload.html');

/** A top-level function of a page, as source text. */
function fnSource(src, name) {
  const at = src.indexOf('function ' + name + '(');
  assert.ok(at > 0, name + ' is missing');
  const oneLine = src.slice(at, src.indexOf('\n', at));
  if (/\}\s*(\/\/.*)?$/.test(oneLine)) return oneLine;
  return src.slice(at, src.indexOf('\n}', at) + 2);
}

/** Build the named page functions against a world of fakes, with the clock pinned. */
function page(src, names, world) {
  const keys = Object.keys(world);
  const body = 'var Date = class extends globalThis.Date { static now(){ return world.now; } };\n'
    + keys.map(k => `var ${k} = world.${k};`).join('\n') + '\n'
    + names.map(n => fnSource(src, n)).join('\n') + '\n'
    + `return { ${names.join(', ')} };`;
  return new Function('world', body)(world);
}

const storage = (seed = {}) => {
  const kept = { ...seed };
  return { kept, getItem: k => (k in kept ? kept[k] : null),
    setItem: (k, v) => { kept[k] = String(v); }, removeItem: k => { delete kept[k]; } };
};
const at = iso => Date.parse(iso);
const THU = at('2027-01-07T23:59:00+03:00');     // last week's key: 2027-01-01
const FRI = at('2027-01-08T00:00:00+03:00');     // the turn
const BEFORE_FIRST = at('2026-12-31T23:59:00+03:00');
const FIRST = at('2027-01-01T00:00:00+03:00');

test('the key turns once a week, at Friday 00:00 East Africa time', () => {
  assert.equal(lastFridayKey(THU), '2027-01-01');
  assert.equal(lastFridayKey(FRI), '2027-01-08');
  assert.equal(lastFridayKey(at('2027-01-07T20:59:00Z')), '2027-01-01');    // the same instant, told in UTC
  assert.equal(lastFridayKey(at('2027-01-07T21:00:00Z')), '2027-01-08');
  assert.equal(lastFridayKey(at('2027-01-10T12:00:00+03:00')), '2027-01-08');   // Sunday
  assert.equal(lastFridayKey(at('2027-01-11T08:00:00+03:00')), '2027-01-08');   // Monday
});

test('all three pages count the week the way the server helper does', () => {
  for (const [name, src] of [['call.html', CALL], ['portal.html', PORTAL], ['upload.html', UPLOAD]]) {
    for (let h = 0; h < 24 * 15; h += 1) {
      const now = at('2026-12-24T00:00:00+03:00') + h * 3600e3;
      const world = { now };
      assert.equal(page(src, ['lastFridayKey_'], world).lastFridayKey_(), lastFridayKey(now),
        `${name} at ${new Date(now).toISOString()}`);
    }
  }
});

/* ---------- the calls app ---------- */

const RULE_FROM = CALL.match(/var WEEK_RULE_FROM = '([0-9-]+)'/)[1];

function callApp({ now, store = storage(), server = 'ok', calls = [], sheet = 'none', showing = 'app' }) {
  const log = [];
  const regErr = { innerHTML: '' };
  const els = { '#regErr': regErr, '#sheet': { style: { display: sheet } },
    '#scrRegister': { classList: { contains: () => showing !== 'register' } } };
  const world = {
    now, localStorage: store, WEEK_RULE_FROM: RULE_FROM, DEV: 'dev-1', S: { reqId: 4 },
    weekSigned_: '', weekLeaving_: false,
    nativeBridge: () => ({ hasCallLogPermission: () => '1', getCalls: () => JSON.stringify(calls) }),
    startOfWeekMs_: () => 0,
    srv: (fn, dev, sent) => {
      log.push(['srv', fn, dev, sent]);
      const p = server === 'ok' ? Promise.resolve({ ok: true })
        : server === 'gone' ? Promise.resolve({ ok: false, error: 'DEVICE_NOT_REGISTERED' })
        : Promise.reject('Mfumo haujajibu.');
      return p;
    },
    doLogout: () => { log.push(['logout']); store.setItem('hcLoggedOut', '1'); showing = 'register'; },
    setSyncStatus: k => { world.pill = k; },
    $: s => els[s],
  };
  const fns = page(CALL, ['lastFridayKey_', 'weekStamp_', 'weekStillOk_', 'weekSignedOut_', 'weekCalls_', 'weekLeave_'], world);
  return { ...fns, log, store, regErr, world };
}
const settled = () => new Promise(r => setImmediate(r));

test('a handset registered before the rule is left alone until the first Friday', () => {
  assert.equal(RULE_FROM, '2026-12-25');
  assert.equal(callApp({ now: at('2026-12-29T10:00:00+03:00') }).weekStillOk_(), true);
  assert.equal(callApp({ now: BEFORE_FIRST }).weekStillOk_(), true);
  assert.equal(callApp({ now: FIRST }).weekStillOk_(), false);
});

test('a registration is good until the next Friday, and no longer', () => {
  const store = storage();
  callApp({ now: at('2027-01-04T09:00:00+03:00'), store }).weekStamp_();
  assert.equal(store.kept.hcWeek, '2027-01-01');
  assert.equal(callApp({ now: THU, store }).weekStillOk_(), true);
  assert.equal(callApp({ now: FRI, store }).weekStillOk_(), false);
});

test('a handset whose storage cannot be written is not signed out again straight after registering', () => {
  const store = storage();
  store.setItem = () => { throw new Error('full'); };
  const app = callApp({ now: at('2027-01-04T09:00:00+03:00'), store });
  app.weekStamp_();
  assert.equal(app.weekStillOk_(), true);
});

test('the turn of the week signs the handset out once the server answers, sending the calls first', async () => {
  const calls = [{ ts: 1, dur: 30, dir: 'out', num: '0711000000' }];
  const app = callApp({ now: FRI, calls });
  app.weekLeave_(() => app.log.push(['kept']));
  await settled();
  assert.deepEqual(app.log, [['srv', 'api_callSync', 'dev-1', calls], ['logout']]);
  assert.match(app.regErr.innerHTML, /new week/);
});

test('with no answer from the server nothing is dropped, and it asks again later', async () => {
  const app = callApp({ now: FRI, server: 'down' });
  app.weekLeave_(() => app.log.push(['kept']));
  await settled();
  assert.deepEqual(app.log.map(l => l[0]), ['srv', 'kept']);
  app.weekLeave_();
  await settled();
  assert.equal(app.log.filter(l => l[0] === 'srv').length, 2);
});

test('a handset already signed out is not asked, and not wiped under somebody typing', async () => {
  const app = callApp({ now: FRI, store: storage({ hcLoggedOut: '1' }), showing: 'register' });
  app.weekLeave_();
  await settled();
  assert.deepEqual(app.log, []);
});

test('signed out in another tab: a tab still showing the app follows it', async () => {
  const app = callApp({ now: FRI, store: storage({ hcLoggedOut: '1' }) });
  app.weekLeave_();
  await settled();
  assert.deepEqual(app.log, [['logout']]);
});

test('a follow-up being typed is not thrown away; the next tick asks again', async () => {
  const app = callApp({ now: FRI, sheet: 'flex' });
  app.weekLeave_(() => app.log.push(['kept']));
  await settled();
  assert.deepEqual(app.log.map(l => l[0]), ['srv', 'kept']);
});

test('pressing the logout button while the question is in the air does not sign out twice', async () => {
  const app = callApp({ now: FRI });
  app.weekLeave_();
  app.store.setItem('hcLoggedOut', '1');
  await settled();
  assert.deepEqual(app.log.map(l => l[0]), ['srv']);
});

test('a failed question does not walk back in somebody who logged out while it was in the air', async () => {
  const app = callApp({ now: FRI, server: 'down' });
  app.weekLeave_(() => app.log.push(['kept']));
  app.store.setItem('hcLoggedOut', '1');
  await settled();
  assert.deepEqual(app.log.map(l => l[0]), ['srv']);
  assert.equal(app.world.pill, 'err', 'a sync that did not get through does not stay green');
});

test('the calls app checks the week at the start, on the tick, on return, and stamps a registration', () => {
  assert.match(CALL, /var turned = !loggedOut && !weekStillOk_\(\);/);
  assert.match(CALL, /if \(turned\) return weekLeave_\(function\(\)\{ enterApp\(d\); \}\);/);
  assert.equal((CALL.match(/if \(weekStillOk_\(\)\) doSync\(\); else weekLeave_\(\);/g) || []).length, 2);
  assert.match(CALL, /weekStamp_\(\);[\s\S]{0,200}localStorage\.removeItem\('hcLoggedOut'\)/);
});

/* ---------- the portal ---------- */

function door({ now, store, session = storage() }) {
  const els = { '#inCode': { value: '' }, '#inErr': { textContent: '', style: {} },
    '#inBtn': { clicked: 0, onclick() { this.clicked++; } } };
  const world = { now, localStorage: store, sessionStorage: session, $: s => els[s] };
  page(PORTAL, ['lastFridayKey_', 'weekStillOk_', 'weekSay_', 'autoSignIn_'], world).autoSignIn_();
  return { els, store, session };
}

test('the portal lets this week\'s code straight in and asks for last week\'s again', () => {
  const same = door({ now: THU, store: storage({ hpCode: 'abc', hpWeek: '2027-01-01' }) });
  assert.equal(same.els['#inBtn'].clicked, 1);
  assert.equal(same.els['#inErr'].textContent, '');

  const turned = door({ now: FRI, store: storage({ hpCode: 'abc', hpWeek: '2027-01-01' }) });
  assert.equal(turned.els['#inBtn'].clicked, 0);
  assert.equal(turned.els['#inCode'].value, '', 'the old code is not put back in the box');
  assert.equal(turned.store.kept.hpCode, undefined);
  assert.match(turned.els['#inErr'].textContent, /new week/);
});

test('a portal sign-in kept from before the rule lasts until the first Friday', () => {
  assert.equal(door({ now: BEFORE_FIRST, store: storage({ hpCode: 'abc' }) }).els['#inBtn'].clicked, 1);
  assert.equal(door({ now: FIRST, store: storage({ hpCode: 'abc' }) }).els['#inBtn'].clicked, 0);
});

test('a portal tab left open over Friday reloads to the sign-in box, but not while offline', () => {
  const run = ({ now, boot = {}, onLine = true, hidden = false, signedIn = '2027-01-01', store }) => {
    store = store || storage({ hpCode: 'abc', hpWeek: '2027-01-01' });
    const session = storage();
    let reloads = 0;
    const world = { now, localStorage: store, sessionStorage: session, BOOT: boot, WEEK_IN: signedIn,
      document: { hidden }, navigator: { onLine }, location: { reload: () => { reloads++; } } };
    page(PORTAL, ['lastFridayKey_', 'weekStillOk_', 'weekWatch_'], world).weekWatch_();
    return { reloads, store, session };
  };
  // Another tab signed in on Friday: this one still reloads, and that person's code is left alone.
  const other = run({ now: FRI, store: storage({ hpCode: 'theirs', hpWeek: '2027-01-08' }) });
  assert.equal(other.reloads, 1);
  assert.equal(other.store.kept.hpCode, 'theirs');
  // A browser that stores nothing is not thrown out straight after signing in.
  const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => {}, removeItem: () => {} };
  assert.equal(run({ now: FRI, signedIn: '2027-01-08', store: blocked }).reloads, 0);
  assert.equal(run({ now: THU }).reloads, 0);
  assert.equal(run({ now: FRI, onLine: false }).reloads, 0);
  assert.equal(run({ now: FRI, onLine: false }).store.kept.hpCode, 'abc');
  assert.equal(run({ now: FRI, hidden: true }).reloads, 0);
  assert.equal(run({ now: FRI, boot: null }).reloads, 0);
  const out = run({ now: FRI });
  assert.equal(out.reloads, 1);
  assert.equal(out.store.kept.hpCode, undefined);
  // ...and the page that comes back says why.
  const back = door({ now: FRI, store: out.store, session: out.session });
  assert.match(back.els['#inErr'].textContent, /new week/);
});

test('the portal stamps the week on a sign-in that the server accepted, and on nothing else', () => {
  assert.equal((PORTAL.match(/localStorage\.setItem\('hpWeek'/g) || []).length, 1);
  assert.match(PORTAL, /srv\('boot'\)\.then\(function\(d\)\{\s*BOOT=d;\s*WEEK_IN=lastFridayKey_\(\);/);
});

/* ---------- the upload page ---------- */

test('the upload page forgets its remembered code every Friday', () => {
  const src = UPLOAD.slice(UPLOAD.indexOf('(function init(){'), UPLOAD.indexOf('\n})();', UPLOAD.indexOf('(function init(){')) + 6);
  const open = (now, seed) => {
    const store = storage(seed), said = [];
    const els = { '#date': { value: '' }, '#code': { value: '', addEventListener() {} } };
    const world = { now, localStorage: store, $: s => els[s], show: t => said.push(t) };
    const body = 'var Date = class extends globalThis.Date { static now(){ return world.now; } };\n'
      + "var localStorage = world.localStorage, $ = world.$, show = world.show, codeWeek_ = '';\n"
      + fnSource(UPLOAD, 'lastFridayKey_') + '\n' + fnSource(UPLOAD, 'codeStale_') + '\n' + src
      + '\nreturn codeStale_;';
    const codeStale_ = new Function('world', body)(world);
    return { get code() { return els['#code'].value; }, store, said, world, codeStale_ };
  };
  assert.equal(open(THU, { huCode: 'abc', huWeek: '2027-01-01' }).code, 'abc');
  const turned = open(FRI, { huCode: 'abc', huWeek: '2027-01-01' });
  assert.equal(turned.code, '');
  assert.equal(turned.store.kept.huCode, undefined);
  assert.equal(open(BEFORE_FIRST, { huCode: 'abc' }).code, 'abc');

  // Left open over Friday: the next press asks for the code before anything is sent.
  const tab = open(THU, { huCode: 'abc', huWeek: '2027-01-01' });
  assert.equal(tab.codeStale_(), false);
  tab.world.now = FRI;
  assert.equal(tab.codeStale_(), true);
  assert.equal(tab.code, '');
  assert.equal(tab.store.kept.huCode, undefined);
  assert.match(tab.said[0], /new week/);
  assert.equal((UPLOAD.match(/if \(codeStale_\(\)\) return;/g) || []).length, 2, 'Upload and Delete both ask');
});
