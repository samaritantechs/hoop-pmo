import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { supabase, fetchAll } from './_lib/supabase.js';
import { withApi, gatedUser, isReadOnly, suspendedOn, isAdminRole, USER_TABS, EXTRA_TABS,
  clearRolesCache } from './_lib/auth.js';
import { clearSystemOpenCache } from './_lib/system-gate.js';
import { noteDeviceSettingsWritten, composeLockWords, releaseHearing, spokeSinceRelease } from './_lib/device-core.js';
import { audited, AUDITED, auditList } from './_lib/audit.js';
import { todayKey, addDaysKey, weekMondayKey, TZ_OFFSET_MS } from './_lib/time.js';
import { sendMail, noticeHtml } from './_lib/mail.js';
import { nudge } from './_lib/push.js';
import { noteSignin, outcomeOf, ipOf, uaOf, SIGNIN_ALARMING } from './_lib/signin.js';
import { summaryFor, reportCore, lifeDayOf, fuStatusConfig, pnorm, rosterFull,
  agentIndex, nameKey, dealMap, WINDOW_DAYS, FU_STATUSES, fuBucketOf, FU_BUCKETS, teamList,
  TARGET_TIERS, roleKey, tierOf, managerIndex, salesTree,
  clearRosterCache, clearAgentIndex, seatRoster, CREDIT_ROLES } from './_lib/call-core.js';
import { memoByDataVersion } from './_lib/memo.js';
import { getOldStockAux, getAgingAux, memoStock, clearStockIndex } from './_lib/stock-index.js';
import { handoverConfig, noteHandoverSettingsWritten, partnerSalesIn, queueHandover,
  completeHandovers, shiftBatchFromPartner, soldToPartner, shiftAppTooOld, shiftStalled,
  latestSaleBy, saleBeforeArrival, MIGRATION_NOTE, DEFAULT_BUYER } from './_lib/handover.js';

/* WHO MAY WRITE A SHIFT ORDER, in one place: deviceShift's own gate (a code that can write and
   holds the lock bench), or ADMIN. The Devices panes and NEW STOCK complete queued handovers
   as a piggyback on their reads, and only for a viewer who could have pressed Hamisha. */
const mayShift_ = user => !isReadOnly(user) && (isAdminRole(user) || (user.tabs || []).includes('devlock'));

/* =====================================================================================
   POST /api/portal   { code, fn, args }

   The HOOP portal backend: tiles, Teams & codes, Ripoti, Recovery, staff, settings.
   Every write passes through audited() -- who did what lands in audit_log, never the
   payload. A read-only code (AUDITOR) sees everything and changes nothing.

   THE POSTGRES BUDGET, warm, per fn:
     door       every fn below sits behind gatedUser(code): 1 access_codes read (exact match,
                THE DOOR part 1 in auth.js), the roles read memoised 30s (roleTabsOf), the
                system-open read memoised 30s (system-gate.js) -- so a request arriving inside
                both windows costs this pane exactly the one access_codes trip, not three.
     boot       auth+gate (cached) + summary (2-min cache; miss = 3 scoped reads)
                + 1 teams read
     report     3 reads, date-bounded + team-scoped at the database (call-core's own)
     recovery   2 tiny indexed date lookups + 2 day-bounded scoped reads of watu_snapshots
     customers  2 tiny indexed date lookups + 1 deck read + 1 prev-day snapshot read
                + 1 register read (imei,agent,team only) + 1 keyed settings read; all scoped
     portalAddComment  1 stub upsert + 1 comment insert + 1 keyed status update (3 writes)
     customerComments  1 read, keyed by IMEI, newest 100
     teams      1 read;   saveTeam / newTeamCode: 1 read + 1 write
     officers   1 read;   officerActive: 1 write
     codes      3 parallel reads (codes, roles, 1 keyed setting);
                saveAccessCode / deleteAccessCode: 1 write
                deleteRole: 1 bounded codes read + 1 keyed delete + 1 keyed read + 1 write
     settings   1 `in` read; settingSet: 1 write
     salesAudit / agentScore   3 parallel bounded reads each (sales by date range,
                register imei+agent columns / scoped register, agents ~1k) -- see the
                fns' own headers; both are reads, nothing audited
     staffDirectory  1 bounded register read + the loan-book branch list (memoised against
                DATA_VERSION, 15-min TTL -- see loanBranches);  stockView  2 parallel bounded reads
     navsFor / requireNav  ZERO reads -- pure functions over the already-resolved tabs
                (the permanent postgres rule: a permission check must never buy a trip)
   Row bounds: recovery reads two DAYS of snapshots, team-scoped; nothing reads the whole
   history; the audit list is capped at 200 newest.
   ===================================================================================== */

AUDITED.add('newTeamCode');
AUDITED.add('officerActive');
/* An eraser, like deviceDelete: a login row and every call it logged. The audit entry (with
   its AUDIT_DIFF before-read, see audit.js) is the only record afterwards of whose login it was. */
AUDITED.add('officerDelete');
AUDITED.add('renameAccessCode');
AUDITED.add('portalAddComment');
AUDITED.add('deleteRole');
/* Locking somebody's phone is the most consequential write this system has. */
AUDITED.add('deviceEnrol');
AUDITED.add('deviceSetState');
AUDITED.add('deviceHandover');
AUDITED.add('deviceShift');
/* A read, audited: it hands out a handset credential, so who asked for which one is kept. */
AUDITED.add('deviceToken');
/* An eraser. Once this runs the audit entry is the only record that phone was ever here. */
AUDITED.add('deviceDelete');
/* IMPREST AND LEAVE -- money and absence, so both ends of each are logged, the same way the
   advance is: who asked, who decided, who filed the retirement, who changed a rate. As with
   advances, KEEP in audit.js drops every amount and every free-text field on the way in, so the
   log names the request (`id`) and the role (`role`) and never becomes a second copy of the
   costing or of somebody's reason for leave. */
AUDITED.add('impRequest');
AUDITED.add('impDecide');
AUDITED.add('impRetire');
AUDITED.add('impRoleSave');
AUDITED.add('impRoleDelete');
AUDITED.add('leaveRequest');
AUDITED.add('leaveDecide');
/* ISSUES -- who raised what, and who moved it. `id` and `department` ride along (KEEP carries
   id; the department is not a payload). The text of the issue never reaches the log. */
AUDITED.add('issueRaise');
AUDITED.add('issueUpdate');
/* The follow-up report LEAVING the building (Credit SOP A.6 "Send the report to the General
   Manager"). The report itself is a read; sending a copy of the department's day to somebody
   outside the pane is an act, so who sent which period is kept. */
AUDITED.add('fuOutcomesSend');
/* STOCK: who asked for stock, who released it, and who overrode the aging gate to do so.
   KEEP drops the free text on the way in, so the log names the request and never becomes a
   second copy of somebody's reason. */
AUDITED.add('stockRequest');
AUDITED.add('stockDecide');
AUDITED.add('stockIssue');
/* TARGETS: who set what a person is expected to sell, and who moved an agent to another RSM.
   The numbers themselves stay out of the log; KEEP carries the name and the scope. */
AUDITED.add('targetSave');
AUDITED.add('targetDelete');
AUDITED.add('staffManager');
/* THE STAFF PANE'S TWO ACTS. Who is in whose channel decides whose sales roll up to whom, and
   deactivating somebody shuts a door they were signing in through this morning -- both are
   decisions a person makes about another person, which is what this log is for. */
AUDITED.add('staffChannelSave');
AUDITED.add('staffActive');
AUDITED.add('staffBranchSave');
/* COMMISSION: money leaving the company. Who built a cycle, who signed it off, who paid it,
   and who changed a rate -- all four, because A.6 exists to stop a second payment and the log
   is how anybody proves which of them happened first. */
AUDITED.add('commBuild');
AUDITED.add('commDecide');
AUDITED.add('commPay');
AUDITED.add('commRateSave');
AUDITED.add('commRateDelete');
/* THE ADVANCE RULES (Finance SOP G.6): the money going out and payroll taking it back are two
   acts on two days, so both are logged. A salary is what the 40% cap is computed from, so who
   set one is kept too -- KEEP drops the figure itself. */
AUDITED.add('advPay');
AUDITED.add('advDeduct');
AUDITED.add('salarySave');
AUDITED.add('salaryDelete');
/* LOSS AND DAMAGE: opening a case names somebody as liable for the price of a phone, and every
   move after it decides what they owe. KEEP carries the id and the name; the money does not. */
AUDITED.add('lossRaise');
AUDITED.add('lossUpdate');
AUDITED.add('priceSave');
AUDITED.add('priceDelete');
/* TOP-UPS: money out and a customer's phone unlocked. SOP B.5 says the payment must never be
   delayed, so who did which step and when is the record that proves it was not. */
AUDITED.add('topupRequest');
AUDITED.add('topupUpdate');
/* THE DOOR (IT SOP D): who decided a run of refusals had been dealt with, and who sent the
   window out of the building. KEEP drops the note itself -- what was done is on the row. */
/* ENROLMENT: who entered somebody's details, and who ACTIVATED the account. A.3 makes the
   second one the consequential act on this desk, so it is the one that must be traceable. */
AUDITED.add('enrolSave');
AUDITED.add('enrolUpdate');
/* SOP E's verb is SUBMIT, so who sent which week out of the building is kept. */
AUDITED.add('itWeeklySend');
AUDITED.add('signinReview');
AUDITED.add('signinSend');
/* TRANSFERS: opening one moves stock on paper before it moves in anyone's hand, and signing
   one is the consequential act -- see audit.js's TRANSFER_DIFF for what it records (never
   the signature image itself). */
AUDITED.add('transferCreate');
AUDITED.add('transferSign');
AUDITED.add('transferAccept');
AUDITED.add('transferDecline');
AUDITED.add('transferCreateBulk');
AUDITED.add('transferReverseSignature');

const K = s => String(s == null ? '' : s).trim().toUpperCase();
const num = v => (typeof v === 'number' ? v : Number(v) || 0);
/* A whole-shilling figure with thousands separators, for the subject line of an email -- the
   one place in this file a number is turned into words for a reader rather than sent as a
   number for a screen to format. */
const money0 = n => Math.round(num(n)).toLocaleString('en-US');

/* IS THIS LOAN STILL ON THE BOOK, ON A GIVEN DAY. The 45-day window (WINDOW_DAYS carries the
   owner's 2 days of calendar grace on top), measured against the day being ASKED ABOUT rather
   than against today -- so a week re-read next month keeps the bars it had at the time, and
   every locked-7 figure on every screen answers with the same arithmetic. */
const inWinOn = (r, day) => {
  const l = lifeDayOf(r.disbursed_date, day);
  return l != null && l <= WINDOW_DAYS;
};

/* WHAT SETTINGS ARE, AND WHY THIS IS ONE LIST RATHER THAN TWO.
   =======================================================================================
   `settings` decides what the pane SHOWS and `settingSet` decides what it may SAVE, and
   for a while those were two hand-kept copies of nearly the same array. They drifted, in
   the way two copies always do: the five DEVICE_* keys below were written up in
   docs/DEVICE-LOCKING.md as "these live in settings rather than in the APK", read by
   device-core.js on every heartbeat -- and were in neither list, so the pane never showed
   them and settingSet refused to write them. The number a stranded customer is told to
   call could not be set by anybody, from anywhere, and the doc said it could.

   The keys are also the pane's ORDER, top to bottom, so device settings sit together.

   CALL_SCRIPT is what the officer READS to the customer (Credit SOP A.3 "using the company
   script", E.5 "Use the company script when calling clients"); it appears on the customer card
   in the app, and blank means the card shows no script panel at all. KPI_DEFAULT_RATE is the
   department's ceiling in percent (SOP D: "must not exceed 5%"), which the Recovery pane
   measures its locked-7 share against. */
const EDITABLE_SETTINGS = [
  'SYSTEM_OPEN', 'CALL_BRAND', 'CALL_LOGO_URL', 'FU_STATUSES',
  'CALL_SCRIPT', 'KPI_DEFAULT_RATE',
  'CALL_SYNC_SECONDS', 'CALL_MIN_SECS', 'OFFLINE_PACK', 'SALES_DAILY_TARGET',
  // The locked handset's three lines, plus how long silence is forgiven. See device-core.js.
  'DEVICE_LOCK_BRAND', 'DEVICE_LOCK_MESSAGE', 'DEVICE_HELP_PHONE',
  'DEVICE_OFFLINE_GRACE_HOURS', 'DEVICE_FRP_ACCOUNT_IDS',   // the last: see frpFor()
  /* WHO IS TOLD, by email, when somebody asks or something is decided. Blank means nobody --
     the panes are the record and work without these; see api/_lib/mail.js. EMAIL_FROM is the
     sender, and needs a domain verified with the provider before mail stops landing in spam. */
  'IMPREST_ADMIN_EMAIL', 'IMPREST_CEO_EMAIL', 'HR_EMAIL', 'EMAIL_FROM',
  /* ISSUES_EMAIL is several lines of DEPARTMENT=address so each department hears about its
     own issues; GM_EMAIL hears about escalations. See the issues migration. */
  'ISSUES_EMAIL', 'GM_EMAIL', 'STOCK_EMAIL', 'STOCK_AGING_DAYS', 'STOCK_LOW_ALERT', 'COMMISSION_EMAIL',
  'ADVANCE_DEADLINE_DAY', 'ADVANCE_MAX_PCT', 'LOSS_EMAIL', 'TOPUP_EMAIL',
  /* THE DOOR (IT SOP D). SIGNIN_ALERT_FAILS is how many refusals against one code in the
     window stop being a typo and start being somebody working at it; SECURITY_EMAIL is
     who hears about it. Both blank-safe: 5, and nobody. */
  'SIGNIN_ALERT_FAILS', 'SECURITY_EMAIL',
  /* How many days a LOCKED handset may stay silent before the sync tracker calls it a case
     to chase. Blank means seven; see syncAging. */
  'SYNC_ALERT_DAYS',
  /* ENROLMENT (IT SOP A.4, "notify the RSM/General Manager"). Either plain addresses or one
     BRANCH=address per line, so each region's RSM hears about their own people; a branch with
     no line falls back to any plain address here and then to GM_EMAIL. */
  'ENROL_EMAIL',
  /* THE WEEKLY IT REPORT (IT SOP E, "to the General Manager"). Blank falls back to
     GM_EMAIL; this key exists for an office that wants the CEO or the auditor copied. */
  'IT_REPORT_EMAIL',
  /* THE HANDOVER TO HOPE ON SALE (api/_lib/handover.js): the other office's address -- which
     the Hamisha drawer also reads from here now -- and the buyer name(s) in hoop_sales that
     mean "this phone is theirs": HOPE MICROCREDIT unless told otherwise, `none` to switch off. */
  'DEVICE_SHIFT_PARTNER', 'DEVICE_HANDOVER_BUYER',
];

/* =======================================================================================
   A PERSON TYPING SOMETHING WRONG IS NOT A SERVER FAILURE.

   Every `throw new Error(...)` in this file lands in withApi, which stamps anything without
   its own `.status` as a 500. Most of the throws here are validation -- "Weka IMEI", "Sababu
   inahitajika", "IMEI nyingi mno" -- so an officer forgetting a field was being recorded,
   and charted, as the server falling over. That is how a deployment ends up reporting a 9.5%
   failure rate while working exactly as designed, and it buries the failures that ARE real
   under a pile of the ones that are not.

   `bad()` is what a validation throw should have been all along: 400, the client's problem,
   with the same bilingual message the screen already shows. */
/* IMEIs AS PEOPLE PASTE THEM, AND NOTHING THAT IS NOT ONE. Split on whitespace, commas and
   semicolons, deduplicated -- and DIGITS ONLY. This register once enrolled "[object" and
   "PointerEvent]" as two phones, because a client bug sent a stringified event as the list
   and nothing here asked whether that was an IMEI. A row that cannot be a phone must never
   reach the table. */
function imeisOnly_(raw) {
  const parts = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,;]+/);
  const bad = [];
  const list = [...new Set(parts.map(x => String(x || '').trim()).filter(Boolean).filter(x => {
    /* Letters and digits only. A real IMEI is fifteen digits; the looser rule is what lets
       the test fixtures' short names through, and it still refuses anything carrying
       brackets, quotes or spaces -- which is exactly what a stringified object looks like. */
    if (/^[A-Za-z0-9]+$/.test(x)) return true;
    bad.push(x); return false;
  }))];
  if (bad.length) {
    const e = new Error('Si IMEI: ' + bad.slice(0, 3).join(', ') + (bad.length > 3 ? ' …' : '')
      + ' / Not an IMEI (letters and digits only): ' + bad.slice(0, 3).join(', '));
    e.status = 400; throw e;
  }
  return list;
}

/* THE OTHER OFFICE, ASKED SERVER-TO-SERVER -- one definition, in _lib/handover.js, because the
   automatic handover on a sale and the Hamisha drawer must ask the same question the same way
   (with the same timeout and the same three named failures). Kept under this name so the
   drawer's path below reads as it always did. */
const shiftBatchFromPartner_ = shiftBatchFromPartner;

function bad(msg) {
  const e = new Error(msg); e.status = 400; throw e;
}

/* A table that has not been created yet. PostgREST says so in a few different ways depending
   on version, so this matches on what they all share rather than on one code. Used to let a
   pane whose migration has not been run read as EMPTY instead of throwing a 500 at somebody
   who has done nothing wrong except open it early.

   PGRST204 -- "Could not find the 'x' column of 'y' in the schema cache" -- is on this list
   because of what it means HERE. Migrations in this repository are run by hand, so every
   deployment spends time between the deploy and somebody pasting the SQL; in that window a
   write names a column the schema has not got, and PostgREST answers 204 rather than 42P01.
   That is the same fact as a missing table from the caller's point of view -- run the
   migration -- and the callers that pass this to bad() name the file to run. Without it the
   read path said "run the migration" and the write path 500'd on the identical cause. */
function tableMissing(err) {
  const s = String((err && (err.message || err.code)) || err || '');
  return /does not exist|Could not find the table|42P01|PGRST205/i.test(s)
    || (/PGRST204/i.test(s) || /Could not find the '.*' column of/i.test(s));
}

function requireWrite(user) {
  if (isReadOnly(user)) {
    const e = new Error('Msimbo huu ni wa kuangalia tu. / This is a view-only code.'); e.status = 403; throw e;
  }
}
/* ADMIN sees all -- the same rule auth.js's resolveTabs and can() apply, repeated here so
   the portal's own gates can never drift from the enforcement (the owner's word, and the
   bug Hope once had when UI and gate read different rules). */
function requireSettings(user) {
  if (isAdminRole(user)) return;
  if (!(user.tabs || []).includes('settings')) {
    const e = new Error('Settings permission is required.'); e.status = 403; throw e;
  }
}
const scopeQ = (user, q) => (user.teams && user.teams.length) ? q.in('team', user.teams.map(K)) : q;

/* ---------- PER-ROLE NAVIGATION -- the owner decides every pane ----------
   ONE list is the source of truth for which panes exist. A future nav is added HERE
   and nowhere else: the roles editor renders its checkbox from this list via
   accessCodes.navTabs, boot hands each user their allowed set, and requireNav
   enforces it -- UI and enforcement read the same rule.
   ADMIN holds everything; a read-only code (AUDITOR) SEES everything and changes
   nothing; a role whose tabs never chose any nav keeps the old defaults so existing
   codes do not go dark the day this shipped. */
/* No 'teams' pane: Hoop has no teams model. Fraud audit, Agent scorecards and Stock are
   THREE first-class panes (the owner's call), each grantable on its own; the retired
   'sales' key remains a stored alias that grants all three, so roles saved under it
   keep every door they had. */
/* THE PHONE REGISTRY IS TWO PANES, BECAUSE IT IS TWO DEPARTMENTS.
   ---------------------------------------------------------------------------------------------
     "we now want storekeeper to always lock and general duty will be unlocking at customer
      screening-pos ... all see the devices but no unlocking button in locking .. but the
      lockers will be able to relock the devices"

   devlock     the store keeper's bench: enrol, lock, RE-lock, write off, mint a token
   devunlock   general duty at the POS: unlock, and release a finished loan

   BOTH SEE EVERY PHONE. Splitting the READING would leave the store keeper unable to tell
   whether the handset they are about to ship is locked, which is the one thing they must
   know. What is split is what each may DO.

   THE GATE IS ON THE TRANSITION, NOT ON THE PANE. deviceSetState is one door for all four
   state changes, and a pane that merely hides its unlock button is a suggestion -- curl does
   not read HTML. So the server asks which nav the ASKED-FOR state requires, and the two panes
   only stop offering what would be refused.

   NOTHING A HANDSET OBSERVES CHANGES. A phone learns what to do from commandFor(state) in
   device-core.js, over /api/device, with its own per-device token; it has never known what a
   nav is. Over two hundred locked handsets are in the field, kilometers away -- this is a
   permission change and must stay one.

   `devices` REMAINS AS A LEGACY GRANT, expanded in navsFor to both. Every code and role that
   holds it today keeps exactly what it had; the owner re-ticks at leisure, and only then does
   anybody lose the half they should not have had. ADMIN and AUDITOR see every pane, as
   everywhere. */
/* THE THREE SALARY-ADVANCE PANES, granted the ordinary way and to nobody by default.
   -------------------------------------------------------------------------------------
     "i'll grant navs to who performs what so the navs are the roles"   "not roles"

   Asking for an advance, deciding on one, and paying it are three different powers held by
   three different people, so they are three panes rather than one pane with hidden buttons.

   NOTHING IN THIS CODE EVER ASKS WHAT SOMEBODY'S ROLE IS. There is no `role === 'HR'` and no
   LEADER role; the gate is only ever "do you hold this nav". The owner makes an HR role and
   ticks advrep on it, and that IS the permission -- the role name is a container for the
   grant, never a rule the server reads.

   Adding them here grants them to no existing code: navsFor returns `chosen` for any role
   that has deliberately picked panes, so a role saved yesterday keeps exactly what it had
   until somebody ticks a new box. ADMIN and AUDITOR see every pane, as everywhere. */
/* IMPREST AND LEAVE follow the advance rule exactly: six panes, six navs, nobody by default.
     "since am using tabs as roles so request tab, approval tab and imprest reports tab"
     "All staff can request leaves / HR can grant leave / REPORTS are seen by CEO, Admin, HR and
      Finance ... so for leaves we should have requests, approval and reports"
   impreq asks, impappr decides (and keeps the per-role accommodation rates), imprep is the
   CEO's review copy -- logs, retirements, widgets. leavereq asks, leaveappr is HR's desk,
   leaverep is the report the CEO, HR and Finance read. */
/* ISSUES: raise, work, report -- the same three-nav shape. issuereq is anybody who may raise
   one (an RSM, an officer); issues is the DESK, one nav for whoever works them, with the
   department as a filter rather than a nav each; issuerep is the log book the CEO reads.
     "Log every issue raised by an agent or team leader using the designated complaint
      link/tool, which routes the issue to the appropriate department" (RSM SOP C.1) */
/* WHICH NAV EACH DEVICE TRANSITION NEEDS (the owner's split: "storekeeper to always lock and
   general duty will be unlocking at customer screening-pos").

     locked    devlock     the order that shuts a handset -- and re-shuts a released one
     lost      devlock     a write-off is the bench's own stock accountability
     enrolled  devunlock   FUNGUA: the customer paid, open the phone
     released  devunlock   ACHIA: the loan is finished, let it go for good

   Written as data rather than as branches inside the handler, because a fifth state added
   later with no entry here is refused outright by the hasOwnProperty check above -- which is
   the safe direction. A missing case that defaulted to "allowed" is how a nav split quietly
   stops splitting anything. */
const DEVICE_STATE_NAV = { locked: 'devlock', lost: 'devlock', enrolled: 'devunlock', released: 'devunlock' };

/* THE LOCK BUILD THE PUBLISHED APK ACTUALLY IS -- for the bench command's file name.
   =============================================================================================
   The bench one-liner keeps the downloaded APK in %TEMP% under its build number and skips the
   download when that file is already there (devApkFetch_ in portal.html). That cache is only
   safe if the number names the binary at /HOOPLOAN-Lock.apk, and lock-version.json does NOT:
   it is committed by the pull request that bumps it, while the APK is built and committed by
   the workflow a minute or two later, in a second commit and a second deploy. In that window
   /api/lock-version already says N+1 while the file still serves N -- and a command built then
   would cache the OLD binary under the NEW name, for good. public/lock-provisioning.json is
   written by the same workflow step that builds the APK and committed IN THE SAME COMMIT as
   the binary, so its versionCode is the one number that cannot disagree with the file.

   Read once per instance (a deploy is new instances, and the APK commit is a deploy). Empty
   when the file has no versionCode yet -- a manifest from before this was written -- and the
   page then builds the old always-download line: slower, never wrong. */
let lockBuildCached = null;
function lockBuild() {
  if (lockBuildCached === null) {
    try {
      const j = JSON.parse(fs.readFileSync(new URL('../public/lock-provisioning.json', import.meta.url), 'utf8'));
      const v = parseInt(j && j.versionCode, 10);
      lockBuildCached = v > 0 ? String(v) : '';
    } catch (e) { lockBuildCached = ''; }
  }
  return lockBuildCached;
}
const NAV_TABS = ['dashboard', 'customers', 'reports', 'furep', 'recovery', 'fraud', 'scorecards', 'stock', 'movement', 'transfers', 'stockreq', 'stockappr', 'stockrep', 'newstock', 'oldstock', 'targets', 'commission', 'commappr', 'lossreq', 'loss', 'topupreq', 'topups', 'devlock', 'devunlock', 'advreq', 'advappr', 'advrep', 'impreq', 'impappr', 'imprep', 'leavereq', 'leaveappr', 'leaverep', 'issuereq', 'issues', 'issuerep', 'enrol', 'security', 'itrep', 'audit', 'staff', 'codes', 'settings'];
const LEGACY_NAVS = ['dashboard', 'customers', 'reports', 'recovery', 'staff'];
/* ADMIN IS FULL ACCESS EVERYWHERE WE DEVELOP -- the owner's standing rule, stated once here
   and used by every rule that follows. A read-only AUDITOR code rides along: it is supervision,
   it sees the whole system, and requireWrite stops it changing any of it. */
const advSeesEveryRole = user => isAdminRole(user) || isReadOnly(user);

/* THE APPROVAL NAV IS THE WHOLE GRANT, like every other nav.
   ---------------------------------------------------------------------------------------------
     "Hoop doesnt need the deprt leader approval for salary advance they want just requests and
      approval or rejection with comments: so people will only request then then approval nav
      is done by a single person and we stay with reports, so kill the kiongozi column and its
      working scheme just a approval nav will be granted to approver"

   There WAS a second switch here -- Kiongozi, on the access code -- and a same-department
   filter on the queue, both from a time when each department's leader was to approve their own
   people. One approver for the company makes both of them ceremony: the owner ticks advappr on
   that one person, and the tick is the permission. The is_leader column stays in the database,
   because a column that exists harms nothing and a migration that drops one can; nothing reads
   it any more. */
/* A WORD FROM BEFORE PANES WERE CHOOSABLE. The roles editor can only ever tick a NAV_TABS
   key, and the two stored ALIASES are expanded above -- so anything else on a row (followup,
   par, present, weekly, upload, audit) is a word this system can no longer hand out, and can
   only have been saved back when the vocabulary was different.

   Derived from the live lists rather than written out, so it cannot fall out of step with
   them: a nav added tomorrow stops counting as legacy the moment it is grantable. */
const isLegacyWord = k => !NAV_TABS.includes(k) && k !== 'sales' && k !== 'devices';

/* WORDS THAT MEAN BOTH THINGS. A handful of nav keys were ALSO in the old vocabulary, so
   finding one on a row proves nothing about whether anybody ticked it: dashboard, reports,
   commission and settings all arrive by themselves on a code saved years ago.

   This list used to be written out as `k !== 'dashboard' && k !== 'settings'` -- correct when
   it was written, and quietly wrong from the day `commission` was added to NAV_TABS. Nobody
   revisits a hand-written exclusion list, so the consequence sat there: a code whose role had
   never been configured resolved to the old vocabulary, `reports` made the guard read it as a
   deliberate choice, and `commission` came along with it. Somebody nobody had ticked anything
   for could build a commission sheet and pay agents.

   Derived from the two live lists now, so it cannot go stale again. */
const AMBIGUOUS_NAVS = new Set(NAV_TABS.filter(k => USER_TABS.includes(k) || EXTRA_TABS.includes(k)));

function navsFor(user) {
  if (advSeesEveryRole(user)) return NAV_TABS.slice();
  const t = (user.tabs || []).map(x => String(x).toLowerCase());
  if (t.includes('sales')) t.push('fraud', 'scorecards', 'stock', 'movement');
  /* THE LEGACY DEVICE GRANT. A code or role ticked `devices` before the split gets both
     halves, so nobody's bench went dark the morning this shipped. Re-ticking is what
     separates them, and that is the owner's act rather than a deploy's. */
  if (t.includes('devices')) t.push('devlock', 'devunlock');
  const chosen = NAV_TABS.filter(k => t.includes(k));
  // A nav that is NOT also an old-vocabulary word can only have been ticked on purpose, so
  // the moment one appears the list is a deliberate choice and is honoured whole.
  if (chosen.some(k => !AMBIGUOUS_NAVS.has(k))) return chosen;
  /* THE TICKS ARE THE GRANT, AND THE OLD VOCABULARY IS HOW WE KNOW THERE WERE NO TICKS.
     -------------------------------------------------------------------------------------
       "their navs by ticking and not the whole dept"

     The legacy defaults below exist for one reason: a code saved BEFORE panes were choosable
     carries the old vocabulary -- followup, par, present, weekly -- and would go dark if that
     were read as "nothing ticked". LEGACY_VOCAB is exactly those words: in USER_TABS, and not
     a nav anybody can tick today. So a row carrying one of them is a row from back then.

     Anything else is a deliberate choice and is honoured EXACTLY, including a choice of one
     pane and including a choice of none. Ticking only Dashboard used to fall through here and
     quietly hand over Customers, Call reports, Recovery and Staff as well -- which is the
     "whole dept" the owner is asking us to stop doing. */
  if (t.some(isLegacyWord)) {
    const base = LEGACY_NAVS.slice();
    if (t.includes('settings')) base.push('codes', 'settings');
    if (t.includes('settings') || t.includes('upload')) base.push('fraud', 'scorecards', 'stock', 'movement');
    return base;
  }
  return chosen;
}
/* ---------- SALARY ADVANCE: the shape all three panes agree on ---------- */
/* THE ONLY AMOUNTS THERE ARE. The owner named four and the request is a dropdown, so this is
   the whole vocabulary -- and it is enforced on the SERVER as well as drawn on the screen,
   because a dropdown is only a suggestion to anything that is not a browser. The approver
   picks from the same four, which is what makes "give this 200k request just 100k" a click
   rather than a typed figure nobody can check. */
const ADV_AMOUNTS = [50000, 100000, 150000, 200000];
const ADV_COLS = 'id, requested_at, staff_code, staff_name, staff_role, apply_date, amount, '
  + 'status, approved_amount, comment, decided_by, decided_at, bank_name, account_no';
/* THE SAME COLUMNS PLUS THE THREE SOP G RULES. Kept as a separate string, and every read that
   uses it falls back to the plain one, because these columns arrive with a migration that is
   run by hand: between the deploy and the paste, a pane that insisted on them would be down. */
const ADV_COLS_RULES = ADV_COLS + ', late, salary_at_request, cap_amount, paid_at, paid_by, '
  + 'payment_ref, deducted_at, deducted_by, deduct_period';
const ADV_QUEUE_COLS_RULES = 'id, requested_at, staff_code, staff_name, staff_role, apply_date, '
  + 'amount, status, approved_amount, comment, decided_by, decided_at, late, salary_at_request, cap_amount';
const ADV_RULES_NOT_READY = 'Kanuni za advance hazijawekwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-09-advance-rules.sql kwenye Supabase. '
  + '/ The advance rule columns do not exist yet — run that migration first.';
/* A read that wants the rule columns and settles for the row without them. Returns the rows
   and whether the rules were actually there, so a caller can say so on screen. */
async function advSelect(db, build, wide, narrow) {
  try {
    return { rows: await fetchAll(() => build(wide)), rules: true };
  } catch (e) {
    if (!/late|salary_at_request|cap_amount|paid_at|deducted_at|deduct_period|payment_ref/i.test(String(e && e.message))) throw e;
    return { rows: await fetchAll(() => build(narrow)), rules: false };
  }
}
/* THE NUMBERS SOP G FIXES, as settings with the SOP's own values as the fallback, so an unset
   key is never a disabled rule. */
async function advPolicy(db) {
  const out = { deadlineDay: 15, maxPct: 40, maxPerMonth: ADV_PER_MONTH_DEFAULT };
  try {
    const rows = await fetchAll(() => db.from('settings').select('key, value')
      .in('key', ['ADVANCE_DEADLINE_DAY', 'ADVANCE_MAX_PCT', 'ADVANCE_MAX_PER_MONTH']));
    for (const r of rows) {
      const v = parseInt(String(r.value == null ? '' : r.value).replace(/[^0-9]/g, ''), 10);
      if (!Number.isFinite(v)) continue;
      if (r.key === 'ADVANCE_DEADLINE_DAY' && v >= 1 && v <= 31) out.deadlineDay = v;
      if (r.key === 'ADVANCE_MAX_PCT' && v >= 1 && v <= 100) out.maxPct = v;
      if (r.key === 'ADVANCE_MAX_PER_MONTH' && v >= 1 && v <= 31) out.maxPerMonth = v;
    }
  } catch (e) { /* the SOP's own numbers stand */ }
  return out;
}
/* ONE ADVANCE A MONTH.
   =========================================================================================
     "One shouldn't be able to request advance more than once in a single month from now on.
      One had been there and second real one already, so I rejected the 1st one with comment
      trial -- that's why we don't need to treat the old one but treat the future, from now on."

   A DECLINED REQUEST DOES NOT COUNT, and that is the whole shape of this rule rather than a
   detail. The owner's own fix for the duplicate was to DECLINE the trial so the real one could
   stand; if a decline still blocked, that fix would not have worked and the person would be
   locked out of a month by a mistake somebody else made. So a decline is the eraser, and
   pending or approved is what occupies the month.

   MEASURED ON THE MONTH THE ADVANCE IS *FOR*, not the day the button was pressed. The whole
   point is one advance against one payroll month -- SOP G.5's ceiling is a percentage of that
   month's salary -- and requested_at would let two requests for September be filed either side
   of the 1st of October and both stand.

   "FROM NOW ON" means the rule governs new requests; it does not go back and change, flag or
   delete anything already filed. A month that already holds two live requests keeps them and
   simply cannot take a third. */
const ADV_PER_MONTH_DEFAULT = 1;
const monthOf = d => String(d || '').slice(0, 7);
/** The live requests this person already has for the month `applyDate` falls in. Declined rows
    are not live. Returns [] where the question cannot be asked -- no code, or no table yet --
    because a rule that cannot be checked must not become a refusal. */
async function advSameMonth(db, code, applyDate) {
  const month = monthOf(applyDate);
  if (!code || month.length !== 7) return [];
  try {
    const rows = await fetchAll(() => db.from('staff_advances')
      .select('id, apply_date, amount, status, requested_at')
      .eq('staff_code', code).neq('status', 'declined'));
    return rows.filter(r => monthOf(r.apply_date) === month);
  } catch (e) { return []; }
}
/** The staff register, with `manager` where the column exists. One reader for every pane that
    needs the hierarchy, so the directory, the channel editor and the save can never be looking
    at three different shapes of the same table. */
async function staffAgents(db) {
  const WIDE = 'name, phone, role, branch, manager, active, joined_date';
  const NARROW = 'name, phone, role, branch, active, joined_date';
  try {
    return await fetchAll(() => db.from('hoop_agents').select(WIDE));
  } catch (e) {
    if (!/manager/i.test(String(e && e.message))) throw e;
    return await fetchAll(() => db.from('hoop_agents').select(NARROW));
  }
}
/** The monthly salary on file for one access code, or null when HR has not entered one. */
async function salaryOf(db, code) {
  if (!code) return null;
  try {
    const { data } = await db.from('staff_salaries').select('monthly_salary').eq('staff_code', code).maybeSingle();
    return data && data.monthly_salary != null ? num(data.monthly_salary) : null;
  } catch (e) { return null; }
}
/* THE APPROVER'S QUEUE ASKS FOR LESS, because it is answering a smaller question.
   ---------------------------------------------------------------------------------------------
   Deciding an advance needs to know who asked, for how much, and against which date. It does
   not need to know where the money will be sent -- that is HR's job, behind the advrep nav, and
   the panes were split three ways precisely so that holding one power does not hand over the
   others. Selecting the bank columns for a pane that never displays them made advappr quietly
   include a power nobody granted it: every approver could read every colleague's bank name and
   full account number straight off the API response.

   Narrowed at the SELECT rather than dropped on the way out, so the details never leave
   Postgres for a request that has no business seeing them. */
const ADV_QUEUE_COLS = 'id, requested_at, staff_code, staff_name, staff_role, apply_date, '
  + 'amount, status, approved_amount, comment, decided_by, decided_at';
const ADV_NOT_READY = 'Jedwali la advance halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-08-29-salary-advance.sql kwenye Supabase. '
  + '/ The salary advance table has not been created yet — run that migration first.';
/* How long a phone counts as "just enrolled" and rides at the top of the register. A day,
   because that is the length of a bench session and the life of an enrol batch -- so the band
   empties itself by the next morning with nothing to switch off. */
const FRESH_ENROL_MS = 24 * 60 * 60 * 1000;

/* ---------- IMPREST AND LEAVE: the shapes all five panes agree on ---------- */
const IMP_NOT_READY = 'Jedwali la imprest halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-07-imprest-leave.sql kwenye Supabase. '
  + '/ The imprest tables have not been created yet — run that migration first.';
const LEAVE_NOT_READY = 'Jedwali la likizo halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-07-imprest-leave.sql kwenye Supabase. '
  + '/ The leave table has not been created yet — run that migration first.';
/* THE MOST A RECEIPT MAY WEIGH. The phone shrinks each photo before sending (long side 1024px,
   JPEG ~0.6, usually 60-120KB); this is the ceiling the server holds regardless of what the
   client did, because a client is not entitled to fill a table with 8MB originals. */
const IMP_PHOTO_MAX_BYTES = 200 * 1024;
const IMP_PHOTO_MAX = 3;
/* AND THE LEAST. A receipt the phone shrank to 480px is still a few kilobytes; a data URL of
   one padding character passed the old shape check with a size of minus one. Below this it is
   not a picture of anything. */
const IMP_PHOTO_MIN_BYTES = 1024;
/* How old a retirement CLAIM must be before it is wreckage rather than a filing in progress:
   longer than any serverless function is allowed to live. See impRetire. */
const RETIRE_CLAIM_MS = 2 * 60 * 1000;
const IMP_COLS = 'id, requested_at, staff_code, staff_name, staff_role, full_name, mobile, '
  + 'recipient_name, email, imprest_role, pay_mode, account_no, travel_date, destination, '
  + 'fare_trips, fare_per_trip, fare_amount, accom_days, accom_rate, accom_amount, '
  + 'other1_desc, other1_amount, other2_desc, other2_amount, other3_desc, other3_amount, '
  + 'total_amount, purpose, status, approved_amount, comment, decided_by, decided_at, '
  + 'retired_at, retire_total, retire_balance';
const IMP_RET_COLS = 'request_id, filed_at, filed_by_name, fare_actual, accom_actual, '
  + 'other1_actual, other2_actual, other3_actual, total_actual, notes, photo_count';
const LEAVE_COLS = 'id, requested_at, staff_code, staff_name, staff_role, employee_id, department, '
  + 'supervisor, leave_type, other_type, from_date, to_date, working_days, resume_date, reason, '
  + 'contact, handed_to, declared, short_notice, status, comment, decided_by, decided_at';
const LEAVE_TYPES = ['annual', 'sick', 'maternity', 'paternity', 'compassionate', 'other'];
/* The form: "submitted at least ONE (1) WEEK before intended leave date (except emergency,
   sudden illness, or bereavement)". These two are the exceptions; everything else filed under
   a week ahead is marked, not refused -- HR weighs it. */
const LEAVE_NO_NOTICE_TYPES = ['sick', 'compassionate'];

const isUuid = s => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || ''));
/* SHAPE AND THEN CALENDAR -- the same two-step check advRequest uses, for the same reason: a
   regex says it looks like a date, and only a Date round-trip says it is one. */
const isDay = s => {
  const v = String(s || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
/* A NON-NEGATIVE WHOLE NUMBER, or nothing. Money and counts here are integers -- a fare is
   never 12,500.75 -- and a value that is not one is refused rather than rounded, because a
   silently rounded figure on a cash form is the argument the form exists to prevent. */
const intNN = v => {
  if (v === '' || v == null) return 0;
  /* A number, or the digits of one. Booleans, arrays and hex strings all coerce under Number()
     -- true is 1, [7] is 7, "0x10" is 16 -- and none of them is a shilling amount anybody typed. */
  if (typeof v !== 'number' && (typeof v !== 'string' || !/^\s*\d+(?:\.0+)?\s*$/.test(v))) return null;
  const n = Number(v);
  // Above this the integer column itself would refuse the row, as a 500 with Postgres's
  // words in it; two billion shillings is not a figure this form will ever carry honestly.
  return Number.isInteger(n) && n >= 0 && n <= MONEY_MAX ? n : null;
};
const MONEY_MAX = 2000000000;
/* A leave longer than this is not a leave request, and a span of years typed by mistake
   would otherwise be walked day by day below. */
const LEAVE_MAX_DAYS = 366;
/* MONDAY TO FRIDAY, INCLUSIVE, on the calendar the dates are written in. */
function workingDaysBetween(from, to) {
  let n = 0;
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z'); t += 86400000) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}
/* THE FIRST WORKING DAY AFTER THE LEAVE ENDS. */
function resumeDayAfter(to) {
  let d = addDaysKey(to, 1);
  for (let i = 0; i < 7; i++) {
    const wd = new Date(Date.parse(d + 'T00:00:00Z')).getUTCDay();
    if (wd !== 0 && wd !== 6) return d;
    d = addDaysKey(d, 1);
  }
  return d;
}
/* A DATA URL THAT IS A SMALL IMAGE, AND ITS WEIGHT IN BYTES. Refuses anything that is not an
   image data URL outright; the caller compares bytes to the ceiling. */
function photoBytes(s) {
  const v = String(s || '');
  // Base64 as the canvas writes it: whole quartets, padding only at the end.
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/.exec(v);
  if (!m || !m[2]) return null;
  const b64 = m[2];
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor(b64.length * 3 / 4) - pad;
}

/* ONE SHAPE ON THE WIRE, and the access code never on it -- same rule as advRow. */
const impRow = (r, me) => ({
  id: String(r.id),
  at: r.requested_at ? Date.parse(r.requested_at) : null,
  mine: !!(me && r.staff_code && String(r.staff_code) === String(me)),
  staffName: r.staff_name || '',
  staffRole: r.staff_role || '',
  fullName: r.full_name || '',
  mobile: r.mobile || '',
  recipientName: r.recipient_name || '',
  email: r.email || '',
  imprestRole: r.imprest_role || '',
  payMode: r.pay_mode || '',
  accountNo: r.account_no || '',
  travelDate: r.travel_date ? String(r.travel_date).slice(0, 10) : '',
  destination: r.destination || '',
  fareTrips: num(r.fare_trips), farePerTrip: num(r.fare_per_trip), fareAmount: num(r.fare_amount),
  accomDays: num(r.accom_days), accomRate: num(r.accom_rate), accomAmount: num(r.accom_amount),
  other1Desc: r.other1_desc || '', other1Amount: num(r.other1_amount),
  other2Desc: r.other2_desc || '', other2Amount: num(r.other2_amount),
  other3Desc: r.other3_desc || '', other3Amount: num(r.other3_amount),
  total: num(r.total_amount),
  purpose: r.purpose || '',
  status: r.status || 'pending',
  approved: r.approved_amount == null ? null : Number(r.approved_amount),
  comment: r.comment || '',
  decidedBy: r.decided_by || '',
  decidedAt: r.decided_at ? Date.parse(r.decided_at) : null,
  /* FINISHED, not merely claimed: retired_at is stamped first as the lock a filing takes, and
     retire_total last when the receipts are in. Only the second makes a trip "retired" anywhere
     this row is read -- the queue, the report, the Retire button -- so a filing that died
     half-way shows as not retired everywhere at once. See impRetire. */
  retiredAt: (r.retired_at && r.retire_total != null) ? Date.parse(r.retired_at) : null,
  retireTotal: r.retire_total == null ? null : Number(r.retire_total),
  retireBalance: r.retire_balance == null ? null : Number(r.retire_balance),
});
const leaveRow = (r, me) => ({
  id: String(r.id),
  at: r.requested_at ? Date.parse(r.requested_at) : null,
  mine: !!(me && r.staff_code && String(r.staff_code) === String(me)),
  staffName: r.staff_name || '',
  staffRole: r.staff_role || '',
  employeeId: r.employee_id || '',
  department: r.department || '',
  supervisor: r.supervisor || '',
  type: r.leave_type || '',
  otherType: r.other_type || '',
  from: r.from_date ? String(r.from_date).slice(0, 10) : '',
  to: r.to_date ? String(r.to_date).slice(0, 10) : '',
  workingDays: num(r.working_days),
  resume: r.resume_date ? String(r.resume_date).slice(0, 10) : '',
  reason: r.reason || '',
  contact: r.contact || '',
  handedTo: r.handed_to || '',
  declared: !!r.declared,
  shortNotice: !!r.short_notice,
  status: r.status || 'pending',
  comment: r.comment || '',
  decidedBy: r.decided_by || '',
  decidedAt: r.decided_at ? Date.parse(r.decided_at) : null,
});
/* Pending first (a queue is a worklist), then newest. Shared by every queue and log here. */
const pendingFirst = (x, y) => (x.status === 'pending' ? 0 : 1) - (y.status === 'pending' ? 0 : 1)
  || (y.at || 0) - (x.at || 0);

/* ---------- ISSUES: the shapes the three panes agree on ---------- */
const ISSUE_ROUTE_NOT_READY = 'Uelekezaji bado haujawashwa. Endesha '
  + 'db/migrations/RUN-ME-2026-09-10-issue-routing.sql kwenye Supabase ili masuala '
  + 'yaelekezwe kwa wadhifa na mtu. / Routing is not switched on yet — run that migration.';
const ISSUE_NOT_READY = 'Jedwali la masuala halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-08-issues.sql kwenye Supabase. '
  + '/ The issues table has not been created yet — run that migration first.';
/* The departments the SOPs name, as labels a desk filters on. ADMIN is for the things only
   the owner decides. Held here and mirrored in the migration's CHECK, so a label the server
   would refuse is never offered on the form. */
const ISSUE_DEPTS = ['STORE', 'FINANCE', 'IT', 'HR', 'CREDIT', 'SALES', 'GENERAL_DUTY', 'ADMIN'];
const ISSUE_KINDS = ['issue', 'complaint', 'document', 'performance', 'system'];
const ISSUE_SUBJECTS = ['imei', 'agent', 'receipt', 'system', 'other'];
const ISSUE_STATES = ['open', 'waiting', 'escalated', 'resolved'];
const ISSUE_COLS_BASE = 'id, raised_at, staff_code, staff_name, staff_role, department, kind, subject_type, '
  + 'subject, title, details, contact, verified, referred_to, external_ref, status, assigned_to, '
  + 'resolution, escalated_by, escalated_at, resolved_by, resolved_at, updated_by, updated_at';
/* WHOSE DESK IT IS ON. These arrive with a hand-run migration, so every read asks for them
   and settles for the row without them -- between a deploy and somebody pasting the SQL the
   log must keep working, unrouted, rather than going dark. */
const ISSUE_COLS = ISSUE_COLS_BASE + ', to_role, to_name';
const ISSUE_ROUTE_COLS = /to_role|to_name/i;
const issueRow = (r, me, nowMs) => {
  const at = r.raised_at ? Date.parse(r.raised_at) : null;
  const closed = r.resolved_at ? Date.parse(r.resolved_at) : null;
  return {
    id: String(r.id),
    at,
    mine: !!(me && r.staff_code && String(r.staff_code) === String(me)),
    staffName: r.staff_name || '', staffRole: r.staff_role || '',
    department: r.department || '', kind: r.kind || 'issue',
    subjectType: r.subject_type || '', subject: r.subject || '',
    title: r.title || '', details: r.details || '', contact: r.contact || '',
    verified: !!r.verified, referredTo: r.referred_to || '', externalRef: r.external_ref || '',
    status: r.status || 'open', assignedTo: r.assigned_to || '', resolution: r.resolution || '',
    /* WHOSE DESK. A blank toName is not a missing value: it is the raiser saying "anybody in
       this role". The desk reads both, and so does the person looking for their own work. */
    toRole: r.to_role || '', toName: r.to_name || '',
    directed: !!String(r.to_name || '').trim(),
    escalatedBy: r.escalated_by || '', escalatedAt: r.escalated_at ? Date.parse(r.escalated_at) : null,
    resolvedBy: r.resolved_by || '', resolvedAt: closed,
    updatedBy: r.updated_by || '', updatedAt: r.updated_at ? Date.parse(r.updated_at) : null,
    // How long it has been open, or was open: the number a desk sorts by.
    ageDays: at ? Math.max(0, Math.round(((closed || nowMs || Date.now()) - at) / 86400000)) : 0,
  };
};
/** Every issue, asking for the routing columns and settling for the row without them.
    Returns the rows and whether the routing was actually there, so a pane can say so. */
async function issueSelect(db, build) {
  try {
    return { rows: await fetchAll(() => build(ISSUE_COLS)), routed: true };
  } catch (e) {
    if (!ISSUE_ROUTE_COLS.test(String((e && (e.message || e.details)) || ''))) throw e;
    return { rows: await fetchAll(() => build(ISSUE_COLS_BASE)), routed: false };
  }
}
/** IS THIS ON MY DESK? Two ways, and the blank one is the point.

      to_name set     one person's, and only theirs
      to_name blank   everybody holding to_role -- whoever gets to it first

    AN ISSUE WITH NO ROLE ON IT IS ON EVERYBODY'S DESK. It was filed when the desk WAS one
    queue, and that is what it was addressed to -- so it stays addressed to it. Matching the
    department against somebody's role instead would have been a guess, and a wrong guess here
    means an old issue quietly falling off every desk in the company on deploy day. Routing
    applies to the rows that carry it; the rest are unchanged. */
function issueOnMyDesk(r, user) {
  if (!r.toRole) return true;
  if (K(r.toRole) !== K(user && user.role)) return false;
  return !r.toName || K(r.toName) === K(user && user.name);
}

/* ISSUES_EMAIL is lines (or semicolons) of DEPARTMENT=address,address. Anything that does not
   parse is ignored rather than refused: this is a courtesy setting, and a typo in it must
   never stop an issue being filed. */
function issueDeptEmails(value, dept) {
  const want = K(dept);
  for (const line of String(value || '').split(/[\n;]/)) {
    const m = /^\s*([A-Za-z_ ]+)\s*[=:]\s*(.+)$/.exec(line);
    if (m && K(m[1]).replace(/ /g, '_') === want) return m[2].trim();
  }
  return '';
}
const issueOpenFirst = (x, y) => (x.status === 'resolved' ? 1 : 0) - (y.status === 'resolved' ? 1 : 0)
  || (y.at || 0) - (x.at || 0);

/* ---------- THE CREDIT DEPARTMENT'S DAY, in the words the SOP asks for ----------
     Credit SOP A.5 "Generate a report covering: stolen devices, maintenance, not available,
                     paid, unpaid, and unresponded calls"
     Credit SOP A.6 "Send the report to the General Manager"

   SIX BUCKETS THAT PARTITION THE CUSTOMER, not the call -- so the numbers add up and a GM can
   read them as shares of the book. A customer counted twice is worse than a customer missed:
   the follow-up that was logged decides the bucket, and only where nothing was logged does the
   dialling decide it. In order:

     something logged  -> paid / unpaid / notAvailable / stolen / maintenance, by the WORDS of
                          the status (fuBucketOf), because FU_STATUSES is editable and a report
                          keyed to exact strings stops counting the day somebody adds a word
     nothing logged, dialled     -> unresponded   ("we rang, nothing came back")
     nothing logged, never dialled -> notCalled   (not one of the six; the honest denominator,
                          the number that says how much of the book was never touched)

   A promise is NOT money: AMETOA AHADI is unpaid until the deck says otherwise. */
const FU_BUCKET_LABEL = {
  paid: 'Wamelipa / Paid',
  unpaid: 'Hawajalipa / Unpaid',
  notAvailable: 'Hawapatikani / Not available',
  stolen: 'Simu zimeibiwa au zimepotea / Stolen or lost',
  maintenance: 'Matengenezo / Maintenance',
  unresponded: 'Hawakujibu / Unresponded calls',
  notCalled: 'Hawajapigiwa / Not called in this period',
};
const FU_REPORT_KINDS = FU_BUCKETS.concat(['unresponded', 'notCalled']);
/* The EAT day a timestamp falls on. followup_comments stamps `created_at` as a timestamptz, so
   the day it belongs to is the day in Dar es Salaam, not the day in UTC -- otherwise every
   follow-up logged before 03:00 lands in yesterday's report. */
const eatDayOf = ts => {
  const ms = Date.parse(String(ts || ''));
  return Number.isFinite(ms) ? new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10) : '';
};

/* ---------- STOCK REQUESTS AND THE AGING GATE (Store SOP B and E) ---------- */
const STOCK_NOT_READY = 'Jedwali la maombi ya stoo halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-09-stock-requests.sql kwenye Supabase. '
  + '/ The stock request tables have not been created yet — run that migration first.';
const STOCK_STATES = ['pending', 'approved', 'rejected', 'issued', 'cancelled'];
const STOCK_COLS = 'id, requested_at, staff_code, staff_name, staff_role, holder, destination, '
  + 'item, qty, reason, aging_count, aging_oldest_days, aging_as_of, status, approved_qty, comment, '
  + 'decided_by, decided_at, aging_override, aging_override_reason, issued_at, issued_by, updated_by, updated_at';
const stockRow = (r, me) => ({
  id: String(r.id),
  at: r.requested_at ? Date.parse(r.requested_at) : null,
  mine: !!(me && r.staff_code && String(r.staff_code) === String(me)),
  staffName: r.staff_name || '', staffRole: r.staff_role || '',
  holder: r.holder || '', destination: r.destination || '',
  item: r.item || '', qty: num(r.qty), reason: r.reason || '',
  agingCount: r.aging_count == null ? null : num(r.aging_count),
  agingOldestDays: r.aging_oldest_days == null ? null : num(r.aging_oldest_days),
  agingAsOf: r.aging_as_of ? String(r.aging_as_of).slice(0, 10) : '',
  status: r.status || 'pending',
  approvedQty: r.approved_qty == null ? null : num(r.approved_qty),
  comment: r.comment || '',
  decidedBy: r.decided_by || '', decidedAt: r.decided_at ? Date.parse(r.decided_at) : null,
  agingOverride: !!r.aging_override, agingOverrideReason: r.aging_override_reason || '',
  issuedAt: r.issued_at ? Date.parse(r.issued_at) : null, issuedBy: r.issued_by || '',
  updatedAt: r.updated_at ? Date.parse(r.updated_at) : null,
});
/* PENDING FIRST, then whatever is still going to move, then the settled. A store desk's list
   is a worklist: an issued note from Tuesday is history, a request from Tuesday is not. */
const STOCK_RANK = { pending: 0, approved: 1, issued: 2, rejected: 3, cancelled: 4 };
const stockWorkFirst = (x, y) => (STOCK_RANK[x.status] - STOCK_RANK[y.status]) || (y.at || 0) - (x.at || 0);

/** How many days old is "aging" here, and how few pieces is "low". Settings, per SOP E and G,
    with the SOP's own numbers as the fallback so an unset key is never a disabled policy. */
async function stockPolicy(db) {
  const out = { agingDays: 5, lowAlert: 1500 };
  try {
    const rows = await fetchAll(() => db.from('settings').select('key, value')
      .in('key', ['STOCK_AGING_DAYS', 'STOCK_LOW_ALERT']));
    for (const r of rows) {
      const v = parseInt(String(r.value == null ? '' : r.value).replace(/[^0-9]/g, ''), 10);
      if (!Number.isFinite(v) || v < 0) continue;
      if (r.key === 'STOCK_AGING_DAYS') out.agingDays = v;
      if (r.key === 'STOCK_LOW_ALERT') out.lowAlert = v;
    }
  } catch (e) { /* the SOP's own numbers stand */ }
  return out;
}

/* OLD STOCK -- what we hold and have never locked, and how old it is TODAY.
   =========================================================================================
     "For an OLD STOCK new nav pane for all those stock that imei no does not exist in our new
      enrolled phones. So we have NEW STOCK and OLD STOCK (never enrolled)."

     "They start reading with those aging days off, so everyday that goes they've not yet been
      enrolled they continue to count aging."

   THE AGE IS ARITHMETIC, NEVER A STORED NUMBER. `age_days` was true on `as_of`; today's age is
   that number plus the days since. Re-saving an age every night would need a job somebody has
   to keep alive, and the morning it did not run the whole list would quietly understate itself.

   A ROW LEAVES THIS LIST BY BEING FOUND SOMEWHERE ELSE -- in `devices` because we locked it on
   a ground visit, or in the deck because it sold. Both are asked here, at read time. A `moved`
   column would be a second opinion about a question the data already answers, and the day the
   two disagreed a handset would be on both lists or on neither. */
const OLDSTOCK_NOT_READY = 'Jedwali la OLD STOCK halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-12-old-stock.sql kwenye Supabase, kisha pakia orodha ya Sipho. '
  + '/ The old_stock table has not been created yet — run that migration, then load the list.';
/* Whole days between two ISO days. NOT daysBetween() -- that one returns the LIST of days in a
   range, which added to a number gives NaN and would have put "NaN" in the age column of every
   row. Parsed at UTC midnight so a timezone can never move an age by a day. */
const daysApart = (fromK, toK) => {
  const a = Date.parse(String(fromK || '') + 'T00:00:00Z');
  const b = Date.parse(String(toK || '') + 'T00:00:00Z');
  return (isNaN(a) || isNaN(b)) ? 0 : Math.round((b - a) / 86400000);
};
const ageToday = (r, todayK) => (r.age_days == null ? null
  : num(r.age_days) + Math.max(0, daysApart(String(r.as_of || '').slice(0, 10), todayK)));

/** Every un-enrolled handset, aged to today. One reader, so the pane, the stock report and any
    later caller cannot each hold a different idea of what is still outstanding.
    Budget: 1 fresh old_stock read (never memoised -- see stock-index.js's header) + the
    shared aux memo (devices/watu_loans/hoop_agents/hoop_sales/stock_audit -- 5 trips on a
    miss, 0 on a hit within the 20-30s TTL). `opts.agents`, when a caller has already read
    hoop_agents this request with a wider column set (oldStock/newStock, FIX 2 of the
    postgres-war audit), is used instead of the memo's own narrower fetch; `opts.fresh`
    forces the whole aux memo to re-read (stockAgingIndex passes this through for
    stockDecide's live SOP-E gate). */
async function oldStockIndex(db, opts) {
  const todayK = todayKey();
  let rows = [];
  let notReady = false;
  /* THE LOCATION COLUMN IS ASKED FOR SEPARATELY, and its absence is not the table's absence.
     tableMissing() matches a missing COLUMN as well as a missing table, so a database that has
     old_stock but has not run the location migration would otherwise read as "OLD STOCK does
     not exist" -- a false alarm about the wrong thing, on the pane somebody opens to plan a
     visit. The narrower question is asked first, exactly as the devices pane asks it. */
  const OS_CORE = 'imei, item, agent, agent_phone, rsm, rsm_phone, age_days, as_of';
  const OS_LOC = ', location, location_from';
  let hasLoc = true;
  try {
    rows = await fetchAll(() => db.from('old_stock').select(OS_CORE + OS_LOC));
  } catch (e) {
    if (/location/.test(String(e && e.message || ''))) {
      hasLoc = false;
      try {
        rows = await fetchAll(() => db.from('old_stock').select(OS_CORE));
      } catch (e2) {
        if (!tableMissing(e2)) throw e2;
        notReady = true;
      }
    } else if (tableMissing(e)) notReady = true;
    else throw e;
  }
  /* WHAT HAS SINCE BEEN FOUND -- devices (locked), watu_loans, hoop_agents, hoop_sales and
     stock_audit, all read through the shared per-db memo (api/_lib/stock-index.js) instead
     of fetched fresh here: this used to be five trips at every one of nine call sites, and
     one "submit a stock request" click built it twice. Every read inside the memo is still
     best-effort -- a missing devices table means we have locked nothing, which is the honest
     reading, not a reason to refuse the list -- see the memo's own header for why. */
  const aux = await getOldStockAux(db, opts);
  const locked = aux.locked;
  const sold = new Set();

  /* SOLD MEANS SOLD, WHICHEVER BOOK SAYS SO -- and it stays sold after the book forgets.
     -------------------------------------------------------------------------------------
     Three reads (now three memoised feeds), and the third is the one that makes the
     hand-off permanent:

       watu_loans   the Watu deck
       hoop_sales   our own shop's export -- a different upload, the same event. A handset
                    written in one and not the other used to sit in OLD STOCK with a receipt
                    against it, because only the deck was asked.
       stock_audit  what we STAMPED when it moved. The decks are re-uploaded over themselves
                    with rows gone; a phone that moved in September must not walk back into the
                    un-enrolled list in October because Watu trimmed its export. Once the sale
                    is stamped, the move is done with.

     Membership in stock_audit is not itself evidence -- that table also holds handsets merged
     off the stock report alone -- so it counts only where a sale was actually captured. */
  /* WHERE A HOLDER WORKS, built from the same read that answers "has it sold".
     -------------------------------------------------------------------------------------
       "the location we used as in PCOs calling not the kinondoni default"

     `branch` and never `team`. teamFromShop turns "Hoop Limited, Kinondoni" into KINONDONI for
     every row this dealer has -- it is the shop's own address, so pivoting by it gives exactly
     one bar. `branch` rides in on the offline queue, which is the PCOs' own portfolio sheet
     and the place the office already talks in.

     THE COMMONEST ONE WINS, not the first seen. An agent who moved branches, or one row typed
     into the wrong one, must not decide where a van is sent -- and a single stray row is
     exactly what a first-wins rule would promote. */
  const branchTally = new Map();
  const noteBranch = (name, branch) => {
    const k = nameKey(name || '');
    const b = String(branch == null ? '' : branch).trim();
    if (!k || !b) return;
    let t = branchTally.get(k);
    if (!t) { t = new Map(); branchTally.set(k, t); }
    t.set(b, (t.get(b) || 0) + 1);
  };
  /* The widen-then-narrow fallback (a database that predates the offline-queue migration)
     now lives inside getOldStockAux -- see stock-index.js. */
  for (const l of aux.loans) { sold.add(String(l.imei)); noteBranch(l.agent, l.branch); }
  /* The staff register answers first where it has been filled in: somebody typed that on
     purpose, and a deck is a pile of receipts. A caller that already read hoop_agents this
     request with the wider column set every stock fn needs (oldStock/newStock, FIX 2) hands
     it here instead of a second fetch; anybody else gets the memoised standalone read. */
  const staffBranch = new Map();
  for (const a of (opts && opts.agents) || aux.agents) {
    const k = nameKey(a.name || '');
    const b = String(a.branch == null ? '' : a.branch).trim();
    if (k && b && !staffBranch.has(k)) staffBranch.set(k, b);
  }
  const commonest = t => {
    let best = null, n = 0;
    for (const [b, c] of t) if (c > n || (c === n && best !== null && b < best)) { best = b; n = c; }
    return best;
  };
  /** Where this handset is, and how confidently we know. `stated` means somebody wrote it on
      the row; the rest is worked out and says so, because a derived place and a declared one
      are different kinds of answer and a van is sent on both. */
  const whereOf = (r) => {
    /* ALREADY WRITTEN DOWN? Then that is the answer, and it is not worked out again.
       -----------------------------------------------------------------------------------
         "if such data is permanent stamp it permanent rather always fetching yet watu
          deletes the data per time"

       This is the whole point of the column. The loan book underneath is re-uploaded over
       itself with rows GONE, so re-deriving on every read means an agent whose sales have
       since been trimmed out of the deck loses their location -- the pane goes from naming a
       town to a dash, with nothing on screen to say why, on the list a van is dispatched
       from. Worked out once, stamped, and never overwritten.

       `location_from` rides with it so a stamped guess does not start reading as a declared
       fact the moment it lands. */
    const stated = String((r && r.location) || '').trim();
    if (stated) return { location: stated, locFrom: String((r && r.location_from) || 'stated'), locNew: false };
    const k = nameKey((r && r.agent) || '');
    if (!k) return { location: '', locFrom: '', locNew: false };
    /* `locNew` is what stops the stamp firing twice. Without it a row read back from the
       column looks exactly like one derived this second, so every open would re-write every
       row -- two thousand pointless writes a morning, and a `placed` count that never falls
       to zero and therefore never means anything. */
    if (staffBranch.has(k)) return { location: staffBranch.get(k), locFrom: 'staff', locNew: true };
    const t = branchTally.get(k);
    const b = t ? commonest(t) : null;
    return b ? { location: b, locFrom: 'sales', locNew: true } : { location: '', locFrom: '', locNew: false };
  };
  for (const s of aux.sales) sold.add(String(s.imei));
  for (const r of aux.audit) {
    if (stampedSale(r)) sold.add(String(r.imei));
  }

  const out = rows.map(r => ({
    imei: String(r.imei), item: r.item || '',
    agent: r.agent || '', agentPhone: r.agent_phone || '',
    rsm: r.rsm || '', rsmPhone: r.rsm_phone || '',
    ...whereOf(r),
    asOf: String(r.as_of || '').slice(0, 10),
    ageStart: r.age_days == null ? null : num(r.age_days),
    age: ageToday(r, todayK),
    lockedNow: locked.has(String(r.imei)),
    soldNow: sold.has(String(r.imei)),
  }));
  return { notReady, todayK, hasLoc, rows: out,
    /* STILL OUTSTANDING is the list this pane is for; the other two are counted so the pane can
       say how the ground visits are going rather than just shrinking silently. */
    open: out.filter(r => !r.lockedNow && !r.soldNow),
    gone: out.filter(r => r.lockedNow || r.soldNow) };
}

/* THE AGING STOCK TRACKER (SOP E.3), read off the shop's OWN daily upload.
   hoop_aged_stock already carries age_days per serial per agent, so the gate and the tracker
   are the same file -- never a second private idea of what "old" means. The newest as_of is
   the tracker: an aging report from last week is not evidence about this morning.
   Budget: the shared aux memo's hoop_aged_stock + policy reads (0 trips on a hit) plus
   oldStockIndex's own cost (see there). `opts.fresh` bypasses BOTH -- stockDecide passes it
   so the SOP-E release decision is never made against a memo a deviceEnrol just outran. */
async function stockAgingIndex(db, opts) {
  const fresh = !!(opts && opts.fresh);
  /* THE AGEING NOW COMES FROM THE TWO STOCK PANES, not from a daily upload.
     -------------------------------------------------------------------------------------
       "So use these two navs to update data of aging stock in stock reports -- not uploading
        aged stock for now."

     OLD STOCK is the answer to the question this index asks: what is a holder still sitting
     on, and how old is it. It ages itself from the day its list was made, so it is right every
     morning without anybody uploading anything -- which is exactly why the upload is off.

     hoop_aged_stock is still read, and read FIRST where it has a newer day, because a file
     somebody does paste is more current than a list from last month. Dropping it outright
     would throw away the one feed that can still correct this, and neither list is a superset
     of the other. Where both name a serial, the newer as_of wins. */
  const { aged: uploaded, policy } = await getAgingAux(db, { fresh }, stockPolicy);
  const todayK = todayKey();
  let asOf = null;
  for (const r of uploaded) if (r.as_of && (!asOf || String(r.as_of) > String(asOf))) asOf = String(r.as_of).slice(0, 10);
  const fromUpload = uploaded.filter(r => String(r.as_of).slice(0, 10) === asOf);

  /* The un-enrolled list, aged to TODAY rather than to the day it was written -- that is the
     whole reason it can stand in for a daily file. */
  let fromOld = [];
  try {
    const idx = await oldStockIndex(db, { fresh });
    fromOld = idx.open.map(r => ({ serial: r.imei, agent: r.agent, item: r.item,
      age_days: r.age, as_of: todayK }));
  } catch (ignored) { fromOld = []; }

  const bySerial = new Map();
  for (const r of fromOld) bySerial.set(String(r.serial), r);
  for (const r of fromUpload) {
    const k = String(r.serial);
    const had = bySerial.get(k);
    // The newer day wins; a pasted file from this morning outranks a list from last month.
    if (!had || String(r.as_of || '') >= String(had.as_of || '')) bySerial.set(k, r);
  }
  const today = [...bySerial.values()];
  if (fromOld.length) asOf = asOf && asOf > todayK ? asOf : todayK;
  const by = new Map();
  let pieces = 0;
  for (const r of today) {
    pieces++;
    const k = nameKey(r.agent) || '?';
    let g = by.get(k);
    if (!g) { g = { holder: r.agent || '—', pieces: 0, aging: 0, oldest: 0, items: new Map() }; by.set(k, g); }
    g.pieces++;
    const age = r.age_days == null ? null : num(r.age_days);
    if (age != null) {
      if (age > g.oldest) g.oldest = age;
      // "Beyond the threshold" -- five days means the sixth day is late, not the fifth.
      if (age > policy.agingDays) g.aging++;
    }
    const it = String(r.item || '—');
    g.items.set(it, (g.items.get(it) || 0) + 1);
  }
  return {
    asOf, policy, pieces,
    /** What the gate says about one holder, by name, case- and spacing-insensitively. */
    for(holder) {
      const g = by.get(nameKey(holder) || '?');
      return { holder: (g && g.holder) || String(holder || ''), asOf,
        pieces: g ? g.pieces : 0, aging: g ? g.aging : 0, oldest: g ? g.oldest : 0,
        agingDays: policy.agingDays, blocked: !!(g && g.aging > 0) };
    },
    holders: [...by.values()].map(g => ({ holder: g.holder, pieces: g.pieces, aging: g.aging, oldest: g.oldest,
      items: [...g.items.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4).map(e => e[0] + ' ×' + e[1]).join(', ') }))
      .sort((x, y) => y.aging - x.aging || y.oldest - x.oldest || y.pieces - x.pieces),
  };
}

/* ---------- TOP-UPS / CREDIT SALES (Finance SOP B) ---------- */
const TOPUP_NOT_READY = 'Jedwali la top-up halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-09-topups.sql kwenye Supabase. '
  + '/ The top-up table has not been created yet — run that migration first.';
const TOPUP_STATES = ['requested', 'verified', 'paid', 'unlocked', 'rejected'];
/* STILL MOVING THROUGH THE PIPELINE -- the whole vocabulary minus the two finished states.
   This is exactly what the desk's default view has always SHOWN (see topupQueue's own
   `shown` filter, unchanged below), so scoping the default READ to the same three statuses
   costs nothing the screen was not already throwing away. */
const TOPUP_LIVE = ['requested', 'verified', 'paid'];
const TOPUP_COLS = 'id, requested_at, staff_code, staff_name, staff_role, imei, customer, '
  + 'customer_phone, payer_name, paid_amount, proof_ref, price, balance, status, comment, '
  + 'verified_by, verified_at, paid_by, paid_at, payment_ref, unlocked_by, unlocked_at, '
  + 'chk_request, chk_paid_to, chk_watu, chk_auditor, updated_by, updated_at';
/* The Top-Up Audit Checklist, in one place the pane and the gate both read. */
const TOPUP_CHECKS = [
  ['chkRequest', 'chk_request', 'Ombi la top-up kutoka kwa ajenti / Top-up request from agent'],
  ['chkPaidTo', 'chk_paid_to', 'Malipo yamekwenda kwenye namba iliyoombwa / Payment paid to the requested number'],
  ['chkWatu', 'chk_watu', 'Uthibitisho wa mauzo kutoka WATU / Approved sales verification from WATU'],
  ['chkAuditor', 'chk_auditor', 'Saini ya mkaguzi / Auditor sign-off'],
];
const topupRow = (r, me, nowMs) => {
  const at = r.requested_at ? Date.parse(r.requested_at) : null;
  const paidAt = r.paid_at ? Date.parse(r.paid_at) : null;
  /* B.5: "this step must never be delayed". The number that makes a delay visible is how long
     the customer has been waiting, and it stops counting the moment the money goes -- not when
     somebody finally ticks the row closed. */
  const waitedTo = paidAt || (nowMs || Date.now());
  return {
    id: String(r.id),
    at,
    mine: !!(me && r.staff_code && String(r.staff_code) === String(me)),
    staffName: r.staff_name || '', staffRole: r.staff_role || '',
    imei: r.imei || '', customer: r.customer || '', customerPhone: r.customer_phone || '',
    payerName: r.payer_name || '', paidAmount: num(r.paid_amount), proofRef: r.proof_ref || '',
    price: r.price == null ? null : num(r.price),
    balance: r.balance == null ? null : num(r.balance),
    status: r.status || 'requested', comment: r.comment || '',
    verifiedBy: r.verified_by || '', verifiedAt: r.verified_at ? Date.parse(r.verified_at) : null,
    paidBy: r.paid_by || '', paidAt, paymentRef: r.payment_ref || '',
    unlockedBy: r.unlocked_by || '', unlockedAt: r.unlocked_at ? Date.parse(r.unlocked_at) : null,
    checks: TOPUP_CHECKS.reduce((o, [js, col]) => { o[js] = !!r[col]; return o; }, {}),
    // Minutes from the request to the payment, or to now while it is still waiting.
    waitedMins: at ? Math.max(0, Math.round((waitedTo - at) / 60000)) : null,
    updatedAt: r.updated_at ? Date.parse(r.updated_at) : null,
  };
};
/* Waiting first, and among those the one who has waited longest -- which is the only sort order
   a rule that says "must never be delayed" can be served by. */
const TOPUP_RANK = { requested: 0, verified: 1, paid: 2, unlocked: 3, rejected: 4 };
const topupWaitFirst = (x, y) => (TOPUP_RANK[x.status] - TOPUP_RANK[y.status]) || (x.at || 0) - (y.at || 0);

/** ONE READ, TWO READERS: the security pane and the weekly IT report both need the window,
    and two copies of "which rows count" is how two screens come to report different numbers
    for the same week. Never throws for a missing table -- that is a migration, not a fault. */
async function signinWindow(db, from, to) {
  try {
    const raw = await fetchAll(() => db.from('signin_attempts').select(SIGNIN_COLS)
      .gte('day', from).lte('day', to).order('at', { ascending: false }).limit(4000));
    return { rows: raw.map(signinRow), notReady: false };
  } catch (e) {
    if (!tableMissing(e)) throw e;
    return { rows: [], notReady: true };
  }
}
/** How many refusals against one code stop being a typo. A setting, because the SOP names no
    number; an unreadable or nonsense value falls back to the judgement in code. */
async function signinAlertFails(db) {
  try {
    const { data } = await db.from('settings').select('value').eq('key', 'SIGNIN_ALERT_FAILS').maybeSingle();
    const n = parseInt(String((data && data.value) || '').replace(/[^0-9]/g, ''), 10);
    return (Number.isFinite(n) && n >= 1 && n <= 500) ? n : SIGNIN_ALERT_DEFAULT;
  } catch (e) { return SIGNIN_ALERT_DEFAULT; }
}

/* ---------- ENROLMENT (IT SOP A; asked for again by RSM SOP E.1 and CSM SOP H.1) ---------- */
const ENROL_NOT_READY = 'Safu za usajili hazipo bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-10-enrolment.sql kwenye Supabase. '
  + '/ The enrolment columns do not exist yet — run that migration first.';
/* SOP A.1's LIST, in one place the form, the gate and the report all read.

   It is a list here rather than a set of NOT NULLs in the schema for one reason: the register
   is ALSO filled by uploading Sipho's SyscoPos page, and a constraint would make that upload
   fail on somebody else's missing field rather than showing it as a gap. A required field with
   nowhere to show the gap is a required field that stops the day's work.

   EMAIL IS NOT ON THE LIST. "Contact information" is satisfied by the phone number, which is
   the register's own key and therefore always present; insisting on an address as well would
   mark half the field officers incomplete for a thing the SOP does not ask for. It is on the
   form, where somebody can fill it in. */
const ENROL_FIELDS = [
  ['name', 'name', 'Jina kamili / Full name'],
  ['nationalId', 'national_id', 'Namba ya kitambulisho / ID number'],
  ['phone', 'phone', 'Namba ya simu / Contact number'],
  ['role', 'role', 'Wadhifa / Role'],
  ['branch', 'branch', 'Tawi / Branch'],
  ['kinName', 'kin_name', 'Mdhamini wa kwanza / First referee'],
  ['kinPhone', 'kin_phone', 'Namba ya mdhamini / First referee’s number'],
  /* "REFEREES", PLURAL, in the SOP. The register had one slot. */
  ['kin2Name', 'kin2_name', 'Mdhamini wa pili / Second referee'],
  ['kin2Phone', 'kin2_phone', 'Namba ya mdhamini wa pili / Second referee’s number'],
];
const ENROL_COLS_WIDE = 'phone, name, national_id, email, role, branch, manager, active, '
  + 'joined_date, kin_name, kin_phone, kin_relationship, kin2_name, kin2_phone, '
  + 'kin2_relationship, enrolled_by, enrolled_at, verified_by, verified_at, notified_at, '
  + 'notified_to, enrol_note, updated_at';
/* The register as it is BEFORE either hand-run migration. `manager` arrives with the targets
   file and the rest with this one, so a desk opened between a deploy and a paste still lists
   everybody -- it simply cannot verify anybody yet, and says so. */
const ENROL_COLS_NARROW = 'phone, name, national_id, email, role, branch, active, joined_date, '
  + 'kin_name, kin_phone, kin_relationship, updated_at';
const ENROL_NEW_COLS = /kin2_|enrolled_by|enrolled_at|verified_by|verified_at|notified_at|notified_to|enrol_note|manager/i;

/** THE REGISTER'S OWN PHONE FORMAT: 0-leading, as SyscoPos writes it, because `phone` is the
    primary key and two spellings of one number are two people. Returns '' for anything that is
    not a Tanzanian mobile number, so the caller can refuse rather than create a second row for
    somebody who already exists. */
function phone0(v) {
  const d = pnorm(v);                       // the last nine digits, however it was typed
  return d.length === 9 ? '0' + d : '';
}
/* AN ID THAT IS PRESENT BUT LOOKS WRONG. A.2 asks for the details "accurately", and the
   national ID is the one field where a slip is invisible -- every other field is a name a
   person would notice. Tanzanian NIDA numbers are twenty digits; the register holds a few of
   nineteen and a few written with dashes, all of them real. So this FLAGS and never refuses:
   a rule that threw out real rows in the name of accuracy would cost more than it found. */
const idLooksOdd = v => {
  const d = String(v == null ? '' : v).replace(/\D/g, '');
  return !!d && (d.length < 19 || d.length > 21);
};
/** SOP A.1's fields that are not filled in, by key. The one function the form, the gate and
    the report all ask -- three copies of a completeness rule is how two screens come to
    disagree about whether somebody is enrolled. */
function enrolGaps(row) {
  const out = [];
  for (const [key, col] of ENROL_FIELDS) {
    if (!String((row && row[col]) == null ? '' : row[col]).trim()) out.push(key);
  }
  return out;
}
const enrolRow = (r, inApp) => {
  const gaps = enrolGaps(r);
  return {
    phone: r.phone || '', name: r.name || '', nationalId: r.national_id || '',
    email: r.email || '', role: r.role || '', branch: r.branch || '',
    manager: r.manager || '', active: r.active !== false,
    joined: r.joined_date ? String(r.joined_date).slice(0, 10) : '',
    kinName: r.kin_name || '', kinPhone: r.kin_phone || '', kinRel: r.kin_relationship || '',
    kin2Name: r.kin2_name || '', kin2Phone: r.kin2_phone || '', kin2Rel: r.kin2_relationship || '',
    enrolledBy: r.enrolled_by || '', enrolledAt: r.enrolled_at ? Date.parse(r.enrolled_at) : null,
    verifiedBy: r.verified_by || '', verifiedAt: r.verified_at ? Date.parse(r.verified_at) : null,
    notifiedAt: r.notified_at ? Date.parse(r.notified_at) : null, notifiedTo: r.notified_to || '',
    note: r.enrol_note || '',
    gaps, complete: gaps.length === 0,
    idOdd: idLooksOdd(r.national_id),
    /* ON THE REGISTER IS NOT THE SAME AS USING THE SYSTEM. RSM SOP E.1 asks whether agents are
       "enrolled", and the honest answer has two halves: their row exists, and they have
       actually signed a handset on. Only the second one proves the details reached them. */
    inApp: !!inApp,
  };
};
/* WORST FIRST, so the desk opens on the work rather than on the alphabet: missing fields, then
   never checked, then checked but nobody told, then everybody else. */
function enrolWorstFirst(x, y) {
  const rank = r => (r.gaps.length ? 0 : (!r.verifiedAt ? 1 : (!r.notifiedAt ? 2 : 3)));
  return (rank(x) - rank(y)) || (x.name < y.name ? -1 : 1);
}

/* ---------- THE WEEKLY IT REPORT (IT SOP E; made of IT SOP C.2's daily check) ---------- */
const ITREP_NOT_READY = 'Jedwali la ripoti za IT halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-10-it-report.sql kwenye Supabase. '
  + '/ The IT report table has not been created yet — run that migration first.';
/* THE THREE MODULES SOP C.2 NAMES, and the file that feeds each. "Monitor system uptime and
   performance across INVENTORY, SALES and FINANCE modules, on a daily basis" -- in this
   deployment a module is up on a given day if its file arrived that day, because everything
   downstream reads yesterday's upload. The date column is the day the file is FOR, not the day
   somebody pressed upload, which is the honest reading: a Tuesday deck pasted on Wednesday
   still leaves Tuesday's phones working from Monday. */
const ITREP_FEEDS = [
  ['finance', 'watu_snapshots', 'snapshot_date', 'Deki ya Watu / The Watu loan book'],
  ['sales', 'hoop_sales', 'sale_date', 'Mauzo / The sales file'],
  ['inventory', 'hoop_aged_stock', 'as_of', 'Stoo iliyokaa / The aged stock report'],
];
const ITREP_ISSUE_COLS = 'id, raised_at, department, kind, title, status, assigned_to, '
  + 'resolved_by, resolved_at';
/** Every EAT day from `from` to `to`, inclusive. The report is a week, so this is seven. */
function daysBetween(from, to) {
  const out = [];
  for (let d = from; d <= to && out.length < 62; d = dayShift(d, 1)) out.push(d);
  return out;
}
/** "Did that file arrive for that day", asked the cheapest way there is: a HEAD request that
    returns a count and no rows at all. Three files x seven days = 21 tiny indexed lookups,
    which is the price of an honest answer; reading the rows themselves would be tens of
    thousands of rows to learn twenty-one yes-or-nos. Never throws: a table that is not there
    is reported as "no file", which is what it is. */
async function feedDay(db, table, col, day) {
  try {
    const { count, error } = await db.from(table)
      .select(col, { count: 'exact', head: true }).eq(col, day);
    if (error) return 0;
    return num(count);
  } catch (e) { return 0; }
}

/* ---------- AGING BY SYNCHRONISATION: the locked phones we are not pinging ---------- */
/* HOW MANY DAYS OF SILENCE STOP BEING A FLAT BATTERY. Seven is a judgement rather than a rule
   -- long enough that a weekend, a journey and a dead charger have all had their chance, short
   enough that a month has not gone by -- and it is a setting so the office can move it without
   a deploy. Blank falls back to seven. */
const SYNC_ALERT_DEFAULT = 7;
async function syncAlertDays(db) {
  try {
    const { data } = await db.from('settings').select('value').eq('key', 'SYNC_ALERT_DAYS').maybeSingle();
    const n = parseInt(String((data && data.value) || '').replace(/[^0-9]/g, ''), 10);
    return (Number.isFinite(n) && n >= 1 && n <= 365) ? n : SYNC_ALERT_DEFAULT;
  } catch (e) { return SYNC_ALERT_DEFAULT; }
}

/* ---------- THE DOOR'S OWN LOG (IT SOP D "monitor for unauthorized access") ---------- */
const SIGNIN_NOT_READY = 'Kumbukumbu ya kuingia haijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-10-signin-watch.sql kwenye Supabase. '
  + '/ The sign-in log has not been created yet — run that migration first.';
const SIGNIN_COLS = 'id, at, day, door, ok, outcome, code_key, code_masked, phone_masked, '
  + 'device, who_name, who_role, detail, ip, ua, reviewed_by, reviewed_at, review_note';
/* HOW MANY TRIES IN THE WINDOW STOP BEING A TYPO. The SOP names no number, so five is a
   judgement, and it is a setting so the office can move it without a deploy. */
const SIGNIN_ALERT_DEFAULT = 5;
const signinRow = r => ({
  id: String(r.id),
  at: r.at ? Date.parse(r.at) : null,
  day: r.day || '', door: r.door || '', ok: !!r.ok, outcome: r.outcome || '',
  codeKey: r.code_key || '', codeMasked: r.code_masked || '', phoneMasked: r.phone_masked || '',
  device: r.device || '', whoName: r.who_name || '', whoRole: r.who_role || '',
  detail: r.detail || '', ip: r.ip || '', ua: r.ua || '',
  reviewedBy: r.reviewed_by || '',
  reviewedAt: r.reviewed_at ? Date.parse(r.reviewed_at) : null,
  reviewNote: r.review_note || '',
});
/* ONE LINE PER SECRET TRIED, which is the shape the question actually has: nobody asks "how
   many refusals were there", they ask "is somebody working on one code". Rows without a key
   (an empty box submitted) group under their own bucket rather than merging into each other. */
function signinGroups(rows) {
  const by = new Map();
  for (const r of rows) {
    if (r.ok) continue;
    const k = r.codeKey || ('~blank~' + r.door);
    let g = by.get(k);
    if (!g) {
      g = { key: r.codeKey || '', door: r.door, masked: r.codeMasked || '', phoneMasked: r.phoneMasked || '',
        whoName: r.whoName || '', tries: 0, first: r.at, last: r.at, outcomes: {}, doors: {}, ips: [],
        reviewed: true, reviewedBy: '', reviewNote: '' };
      by.set(k, g);
    }
    g.tries++;
    if (r.at != null) {
      if (g.first == null || r.at < g.first) g.first = r.at;
      if (g.last == null || r.at > g.last) g.last = r.at;
    }
    g.outcomes[r.outcome] = (g.outcomes[r.outcome] || 0) + 1;
    g.doors[r.door] = (g.doors[r.door] || 0) + 1;
    if (!g.masked && r.codeMasked) g.masked = r.codeMasked;
    if (!g.phoneMasked && r.phoneMasked) g.phoneMasked = r.phoneMasked;
    if (!g.whoName && r.whoName) g.whoName = r.whoName;
    if (r.ip && g.ips.indexOf(r.ip) < 0 && g.ips.length < 6) g.ips.push(r.ip);
    /* A GROUP IS ONLY DEALT WITH WHEN EVERY ATTEMPT IN IT IS. One new try after somebody
       wrote "spoke to her, she had the old code" puts the line back on the desk, which is
       the whole difference between a note and an acknowledgement. */
    if (!r.reviewedAt) g.reviewed = false;
    else if (!g.reviewedBy) { g.reviewedBy = r.reviewedBy; g.reviewNote = r.reviewNote; }
  }
  return [...by.values()].sort((a, b) => (b.tries - a.tries) || ((b.last || 0) - (a.last || 0)));
}

/* ---------- LOSS AND DAMAGE (Finance SOP H; opened by Store SOP C.7) ---------- */
const LOSS_NOT_READY = 'Jedwali la upotevu halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-09-loss-damage.sql kwenye Supabase. '
  + '/ The loss and damage tables have not been created yet — run that migration first.';
/* SOP H.1's four root causes. THEFT is the one that needs a police report, and the server
   refuses the case without one -- that is the whole reason the SOP names it separately. */
const LOSS_CAUSES = ['negligence', 'unresolved_sale', 'incident', 'theft'];
const LOSS_METHODS = ['lump_sum', 'salary_deduction', 'commission_deduction'];
const LOSS_STATES = ['open', 'valued', 'acknowledged', 'recovering', 'settled', 'written_off'];
const LOSS_COLS = 'id, opened_at, staff_code, staff_name, staff_role, custodian, imei, item, '
  + 'cause, police_ref, details, value_amount, value_source, recovery_method, recovery_note, '
  + 'approved_by, approved_at, acknowledged_by, acknowledged_at, status, recovered, settled_at, '
  + 'updated_by, updated_at';
const lossRow = (r, me) => {
  const value = r.value_amount == null ? null : num(r.value_amount);
  const recovered = num(r.recovered);
  return {
    id: String(r.id),
    at: r.opened_at ? Date.parse(r.opened_at) : null,
    mine: !!(me && r.staff_code && String(r.staff_code) === String(me)),
    staffName: r.staff_name || '', staffRole: r.staff_role || '',
    custodian: r.custodian || '', imei: r.imei || '', item: r.item || '',
    cause: r.cause || '', policeRef: r.police_ref || '', details: r.details || '',
    value, valueSource: r.value_source || '',
    recoveryMethod: r.recovery_method || '', recoveryNote: r.recovery_note || '',
    approvedBy: r.approved_by || '', approvedAt: r.approved_at ? Date.parse(r.approved_at) : null,
    acknowledgedBy: r.acknowledged_by || '', acknowledgedAt: r.acknowledged_at ? Date.parse(r.acknowledged_at) : null,
    status: r.status || 'open', recovered,
    // What the custodian still owes. Null while nobody has valued it -- not zero, which would
    // read as "nothing outstanding" on the one screen that exists to chase it.
    outstanding: value == null ? null : Math.max(0, value - recovered),
    settledAt: r.settled_at ? Date.parse(r.settled_at) : null,
    updatedAt: r.updated_at ? Date.parse(r.updated_at) : null,
  };
};
/* Work first: what nobody has valued, then what nobody has signed for, then what is being
   recovered, and only then what is finished. */
const LOSS_RANK = { open: 0, valued: 1, acknowledged: 2, recovering: 3, written_off: 4, settled: 5 };
const lossWorkFirst = (x, y) => (LOSS_RANK[x.status] - LOSS_RANK[y.status]) || (y.at || 0) - (x.at || 0);

/* ---------- COMMISSION (Finance SOP A) ---------- */
const COMM_NOT_READY = 'Jedwali la kamisheni halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-09-commission.sql kwenye Supabase. '
  + '/ The commission tables have not been created yet — run that migration first.';
const COMM_COLS = 'id, period, kind, status, created_at, created_by, built_at, approved_by, approved_at, '
  + 'comment, paid_by, paid_at, payment_ref, cleared_at, chk_unpaid_list, chk_watu_verified, '
  + 'chk_advance_topups, chk_voucher, chk_bank_statement, total_qty, total_amount, disqualified, updated_at';
/* The five ticks Finance SOP A's Commission Audit Checklist demands against every cycle. Held
   here so the pane, the gate and the tests all read one list. */
const COMM_CHECKS = [
  ['chkUnpaidList', 'chk_unpaid_list', 'Orodha ya kamisheni ambazo hazijalipwa (mfumo wa Hoop) / Unpaid commission list'],
  ['chkWatuVerified', 'chk_watu_verified', 'Imehakikiwa dhidi ya data ya WATU / Verified against WATU system data'],
  ['chkAdvanceTopups', 'chk_advance_topups', 'Imekaguliwa advance yoyote iliyolipwa kwenye top-up / Checked for paid advance on top-ups'],
  ['chkVoucher', 'chk_voucher', 'Voucher ya malipo imeidhinishwa na ipo / Approved payment voucher on file'],
  ['chkBankStatement', 'chk_bank_statement', 'Imelinganishwa na statement ya benki/Yas / Compared against bank/Yas statement'],
];
const commRow = r => ({
  id: String(r.id), period: r.period || '', kind: r.kind || 'monthly', status: r.status || 'draft',
  createdAt: r.created_at ? Date.parse(r.created_at) : null, createdBy: r.created_by || '',
  builtAt: r.built_at ? Date.parse(r.built_at) : null,
  approvedBy: r.approved_by || '', approvedAt: r.approved_at ? Date.parse(r.approved_at) : null,
  comment: r.comment || '',
  paidBy: r.paid_by || '', paidAt: r.paid_at ? Date.parse(r.paid_at) : null,
  paymentRef: r.payment_ref || '', clearedAt: r.cleared_at ? Date.parse(r.cleared_at) : null,
  checks: COMM_CHECKS.reduce((o, [js, col]) => { o[js] = !!r[col]; return o; }, {}),
  totalQty: num(r.total_qty), totalAmount: num(r.total_amount), disqualified: num(r.disqualified),
});
/* A period is a DAY for the 9:00 AM schedule and a MONTH for the 1st-of-the-month one
   (SOP A.1), so the shape of the string says which run this is. */
function commRange(period, kind) {
  if (kind === 'daily') {
    if (!isDay(period)) bad('Chagua tarehe (YYYY-MM-DD). / Choose a date.');
    return { from: period, to: period };
  }
  if (!isMonth(period)) bad('Chagua mwezi (YYYY-MM). / Choose a month.');
  return monthDays(period);
}
/* WHAT ONE PHONE EARNS. The most specific row wins: this role and this model, then this role
   for anything, then anyone for this model, then the catch-all. A model nobody priced earns
   nothing and is REPORTED as unpriced rather than quietly paid at zero. */
function commRateOf(rates, role, item) {
  const r = K(role).replace(/\s+/g, '_') || 'ANY';
  const i = K(item) || 'ANY';
  for (const [rk, ik] of [[r, i], [r, 'ANY'], ['ANY', i], ['ANY', 'ANY']]) {
    const hit = rates.get(rk + '|' + ik);
    if (hit) return num(hit.amount);
  }
  return null;
}

/* ---------- SALES TARGETS (CSM SOP B.3, RSM SOP B.1/B.3) ---------- */
const TARGET_NOT_READY = 'Jedwali la malengo halijatengenezwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-09-09-targets.sql kwenye Supabase. '
  + '/ The targets table has not been created yet — run that migration first.';
/* `role` is the scope the owner asked for: one row that every holder of that role inherits,
   rather than one row per person. It is listed last because it is not a place on the board --
   nothing is measured against a role directly; it is a SOURCE the people under it draw from. */
const TARGET_SCOPES = ['agent', 'rsm', 'branch', 'company', 'role'];
/* The scopes that are actually MEASURED. A role has no sales of its own. */
const TARGET_BOARD_SCOPES = ['agent', 'rsm', 'branch', 'company'];
/* A REAL MONTH, not merely something month-shaped. '2026-13' passes a bare \d{2} and there is
   no date column to catch it afterwards -- period is stored as TEXT in sales_targets, in the
   commission runs and on a deducted advance -- so a nonsense month would sit in a table for
   ever and quietly match nothing. Checked here once, for all three. */
const isMonth = s => {
  const m = /^(\d{4})-(\d{2})$/.exec(String(s || ''));
  return !!m && Number(m[2]) >= 1 && Number(m[2]) <= 12;
};
/** First and last day of a 'YYYY-MM'. Pure string arithmetic; no timezone is involved in a month. */
function monthDays(period) {
  const from = period + '-01';
  const [y, m] = period.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();   // day 0 of next month = last of this
  return { from, to: period + '-' + String(last).padStart(2, '0') };
}
/* ---------- THE SALES HIERARCHY, and how one target becomes everybody's ----------
     "Sales target is set per rsm like hope sets for team, so it increases to the higher
      leadership tiers, but decrease when going down to team leaders and agents -- like it's
      2 halves if only 2 team leaders are under the rsm. With that hierarchy down at agents
      contributive auto target from that of rsm. And target will be set by role not a single
      staff."

   TWO SENTENCES, ONE ARITHMETIC. "Increases going up" and "decreases going down" are the same
   rule read from either end: a number set at one level is DIVIDED among the people under it,
   and the sum of those shares is the number you started with. Set thirty on an RSM with two
   team leaders and each is expected to find fifteen; add the two back up and you have thirty.

   SET BY ROLE, NOT BY A SINGLE STAFF. The scope 'role' means "every Regional_Manager is
   expected to sell this much" -- one row instead of one row per person, which is the
   difference between a target somebody keeps up and a target nobody sets after the first
   month.

   NOTHING DERIVED IS EVER STORED. A share written into a row is a lie the moment somebody
   moves team, gains an agent or leaves -- and it would be a lie nobody could see, because it
   would look exactly like a number a person typed. So the tree is walked on every read and
   the row says WHERE its number came from. */

/* The register's own ladder, TARGET_TIERS/roleKey/tierOf/managerIndex/salesTree -- moved
   (2026-09-18) to call-core.js and imported above, so the calls app can walk the SAME
   hierarchy this file already used for the targets roll-up, NEW STOCK's RSM column and
   stockAllow. One definition of "who reports to whom", read by both entry points. */

/* ---------- NEW STOCK: what gets stamped, and which feed is asked first ----------
   The owner named the order, and it is an order of TRUSTWORTHINESS about a sale rather than
   of convenience: the deck financed the handset, the offline queue is the only place a
   guarantor was ever written down, the shop book knows who was paid, the staff register knows
   who they are, and the stock report knows only who was holding it. */
const NEWSTOCK_NOT_READY = 'Jedwali la NEW STOCK halijatengenezwa bado — unaona takwimu lakini '
  + 'hazihifadhiwi. Endesha db/migrations/RUN-ME-2026-09-11-new-stock.sql kwenye Supabase. '
  + '/ The stock_audit table has not been created yet: the rows below are computed live but '
  + 'nothing is being STAMPED, so a feed that goes blank will take its columns with it.';
const NEWSTOCK_COLS = 'imei, rsm, rsm_phone, agent, agent_phone, customer, customer_phone, '
  + 'price, guarantor, guarantor_phone, branch, model, sale_date, src, first_at, stamped_at';
const NEWSTOCK_FIELDS = ['rsm', 'rsm_phone', 'agent', 'agent_phone', 'customer', 'customer_phone',
  'price', 'guarantor', 'guarantor_phone', 'branch', 'model', 'sale_date'];
/* The owner's three words for what a handset is doing, plus the fourth this register also has.
   Written as data so the pane, the tiles and the filter cannot each invent their own. */
const NEWSTOCK_STATE = { locked: 'locked', enrolled: 'unlocked', released: 'achia', lost: 'lost' };
const RSM_TIER = TARGET_TIERS.indexOf('REGIONAL_MANAGER');
/** Nothing has been captured for this column yet. An empty string is not a value somebody
    stamped -- it is the absence of one, and treating it as filled would close the column
    against the upload that could finally answer it. */
const unanswered = v => v == null || String(v).trim() === '';

/** DOES A STAMPED ROW ACTUALLY CARRY A SALE? stock_audit holds a row for every handset this
    audit has ever merged -- including ones stamped off the stock report alone, which says who
    was holding a phone and nothing about it being sold. So membership is not the test; a date,
    a buyer or a price is. This is what lets the hand-off between the two stock lists be
    PERMANENT without a `moved` column: the stamp is the receipt. */
const stampedSale = r => !!r && (!unanswered(r.sale_date) || !unanswered(r.customer)
  || (r.price != null && num(r.price) > 0));

/** WHO THE RSM WAS. Not on any sale feed -- Watu does not know our hierarchy -- so it is read
    off the staff register by walking up from the agent until a Regional_Manager is reached.
    A manager who sold a phone themselves is their own RSM, which is the honest answer.

    `seen` because a register that names a loop must cost a row, never the request. */
function rsmAbove(name, tree) {
  let k = nameKey(name || '');
  const seen = new Set();
  while (k && !seen.has(k)) {
    seen.add(k);
    const p = tree.of(k);
    if (p && tierOf(p.role) === RSM_TIER) return p;
    k = tree.parentOf(k);
  }
  return null;
}

/** AND WHERE NO SALE CAN SAY WHO THE RSM IS -- WHOSE HANDS THE HANDSET IS IN.
    ==========================================================================================
      "Currently exporting new stock and sorting those with new rsm, sipho sends the imeis the
       rsms are receiving and they receive so that we dont have a list of new stock with no rsm
       column filled"

    The stamped `rsm` is read off the SALE: walk up from the agent whose name is on it. Stock
    that has not sold has no agent to walk up from, so that column stays blank however many
    times this pane is re-read -- and the hand-over the owner is describing does not reach it
    either, because accepting a transfer writes the REGISTER (`devices.holder`) and the old
    list, and never this audit's stamp. Send the stock, say nothing else, and the column is
    exactly as empty as it was.

    So the blank is answered the only way stock in hand can answer it: from the holder. A
    handset in an RSM's hands answers to that RSM; one in an agent's hands answers to whoever
    the register says they report to -- rsmAbove starts at the name itself, so both are the one
    walk. THE WAREHOUSE IS NOT A PERSON (isJunkName, the same list everywhere else): stock at
    the desk answers to nobody in the field and keeps its blank, which is the honest reading of
    "not issued yet".

    DERIVED, NEVER STAMPED, and that is the whole of the difference. Who sold a handset is a
    fact about a day in the past and is captured for good; whose hands it is in changes with the
    next transfer, and a stamped holder would be a lie the morning after one. The row says which
    it got -- `src.rsm` reads `holder` rather than `hierarchy`, and the cell says so on hover. */
function rsmOfHolder(holder, ctx) {
  const who = String(holder || '').trim();
  if (!who || isJunkName(who)) return null;
  return rsmAbove(who, ctx.tree);
}

/** THE RSM A ROW SHOWS, and where it came from. One answer for both of the pane's loops,
    because two would be two answers that can disagree: the stamp first, then whatever the old
    list had already paired this holder with, then the holder's own place in the register. */
function newStockRsm(f, holder, ctx, hadRsm, hadPhone) {
  const rsm = f.row.rsm || hadRsm || '';
  const phone = f.row.rsm_phone || hadPhone || '';
  if (!unanswered(rsm)) return { rsm, phone, src: f.src };
  const boss = rsmOfHolder(holder, ctx);
  if (!boss) return { rsm: '', phone: '', src: f.src };
  const bp = phone0(boss.phone) || '';
  const src = Object.assign({}, f.src, { rsm: 'holder' });
  if (bp) src.rsm_phone = 'holder';
  return { rsm: boss.name, phone: bp, src };
}

/** EVERY FEED'S ANSWER FOR ONE IMEI, richest first. Each entry is [source, {field: value}] and
    a field a feed cannot speak to is simply absent -- never null, which would read as "this
    feed says there isn't one" and is a different claim entirely.

    THE DECK AND THE OFFLINE QUEUE ARE THE SAME TABLE and are still listed separately, because
    they are different UPLOADS that happen to have been merged into one row: the daily deck
    carries the sale, the offline-queue sheet is the only place a guarantor has ever been
    written down. Naming them apart is what lets a stamped guarantor say where it came from. */
function newStockOffers(imei, ctx) {
  const out = [];
  const w = ctx.watu.get(imei);
  if (w) {
    out.push(['watu_loans', {
      agent: w.agent, customer: w.client_name, customer_phone: phone0(w.client_mobile),
      /* A PRICE OF ZERO IS A MISSING PRICE, not a free handset. Stamping it would close the
         column for good against the upload that finally carries the number. */
      price: num(w.price) > 0 ? num(w.price) : undefined,
      model: w.model_details || w.model, sale_date: w.disbursed_date,
      branch: w.team || w.shop,
    }]);
    out.push(['offline_queue', {
      guarantor: w.guarantor_name, guarantor_phone: phone0(w.guarantor_phone),
      branch: w.branch,
    }]);
  }
  const s = ctx.sales.get(imei);
  if (s) {
    out.push(['hoop_sales', {
      customer: s.client_name, customer_phone: phone0(s.client_phone),
      /* commission_agent is who is OWED for the sale -- the seller. `agent` on this table is
         the record holder, which is a different person on a team leader's receipt. */
      agent: s.commission_agent || s.agent, agent_phone: phone0(s.commission_phone),
      price: num(s.price) > 0 ? num(s.price) : undefined,
      model: s.model, sale_date: s.sale_date, branch: s.branch,
    }]);
  }
  const st = ctx.aged.get(imei);
  // The stock report knows who was HOLDING it, which is the weakest claim to having sold it --
  // hence last, and only where nothing better ever turned up.
  if (st) out.push(['hoop_aged_stock', { agent: st.agent, model: st.item }]);
  return out;
}

/** ONE IMEI'S ROW, merged. Starts from what is already stamped and fills only what is still
    unanswered, so a column captured in July survives a deck that has since dropped it.
    Returns the merged values, the provenance, and how many columns were newly filled --
    which is what decides whether this row is written back at all. */
function newStockFill(imei, was, ctx) {
  const row = {};
  const src = Object.assign({}, (was && was.src) || {});
  let hits = 0;
  for (const f of NEWSTOCK_FIELDS) row[f] = was ? was[f] : null;
  const put = (field, value, from) => {
    if (!unanswered(row[field])) return;             // FIRST CATCH WINS, for good
    const v = typeof value === 'string' ? value.trim() : value;
    if (unanswered(v)) return;
    row[field] = v; src[field] = from; hits++;
  };
  for (const [from, offer] of newStockOffers(imei, ctx)) {
    for (const f of NEWSTOCK_FIELDS) if (offer[f] !== undefined) put(f, offer[f], from);
  }
  /* THE STAFF REGISTER ANSWERS LAST, and only about the person -- because it can only be asked
     once the earlier feeds have said whose name is on the sale. */
  const who = ctx.byName.get(nameKey(row.agent || ''))
    || (row.agent_phone ? ctx.byPhone.get(pnorm(row.agent_phone)) : null);
  if (who) {
    put('agent_phone', phone0(who.phone), 'hoop_agents');
    put('branch', who.branch, 'hoop_agents');
  }
  const boss = rsmAbove(row.agent || (who && who.name) || '', ctx.tree);
  if (boss) {
    put('rsm', boss.name, 'hierarchy');
    put('rsm_phone', phone0(boss.phone), 'hierarchy');
  }
  return { row, src, hits };
}

/* NEW SALES -- the week and the month, off the audit's own stamped rows.
   =========================================================================================
     "Add NEW SALES widgets at top of weekly and monthly progress showing 3: 1-no of agents,
      2-no of customers, 3-price. And another card showing top and bottom agent at once as
      weekly progress 3x2: 1-agent name, 2-no of sales, 3-price."

   COUNTED FROM THIS PANE'S OWN ROWS, not from a fresh read of the deck, and that is the point
   rather than a shortcut: these are sales OF HANDSETS WE LOCKED, stamped and kept. A widget
   reading watu_loans directly would count phones this audit has never heard of and quietly
   disagree with the table underneath it.

   A CUSTOMER IS A PHONE NUMBER WHERE THERE IS ONE. Two receipts spelling a name differently
   are one buyer; two buyers can share a name. Falling back to the name is right for a row the
   feeds never gave a number, and counting it as its own customer is the honest reading of
   "we do not know who this was".

   THE BOTTOM AGENT IS THE LOWEST WHO SOLD, never the highest who did not. Nobody who sold
   nothing is on these rows at all, so the card cannot and does not claim to rank them -- it
   says how many agents it is ranking, and the screen says the same. */
function newStockPeriod(rows, from, to) {
  const inIt = rows.filter(r => r.saleDate && r.saleDate >= from && r.saleDate <= to);
  const agents = new Set(), customers = new Set();
  let amount = 0;
  for (const r of inIt) {
    if (r.agent) agents.add(K(r.agent));
    const who = r.customerPhone || r.customer;
    if (who) customers.add(K(who));
    amount += num(r.price);
  }
  return { from, to, sales: inIt.length, agents: agents.size, customers: customers.size, amount };
}
/** Per-agent totals for one window, best first. Used for the top-and-bottom card. */
function newStockAgents(rows, from, to) {
  const by = new Map();
  for (const r of rows) {
    if (!r.saleDate || r.saleDate < from || r.saleDate > to) continue;
    if (!r.agent) continue;                 // an unattributed sale ranks nobody
    const k = K(r.agent);
    const g = by.get(k) || { name: r.agent, sales: 0, amount: 0 };
    g.sales++; g.amount += num(r.price);
    by.set(k, g);
  }
  return [...by.values()].sort((x, y) => (y.sales - x.sales) || (y.amount - x.amount)
    || String(x.name).localeCompare(String(y.name)));
}
function newStockSales(rows, nowMs, roster, weekOff) {
  const today = todayKey(nowMs);
  const week = weekMondayKey(nowMs);
  const month = today.slice(0, 7) + '-01';
  /* THE BOARD'S OWN WEEK, WHICH SLIDES WHILE THE REST OF THE PANE STANDS STILL.
     -------------------------------------------------------------------------------------
       "back and forward buttons for previous and forward week preview/excel download on the
        single widget, not changing the other widgets nor the page's data"

     `week` and `month` above are "this week" and "this month" BY DEFINITION -- the two cards
     that carry them are progress figures, and a progress figure that has quietly moved to a
     window nobody chose is worse than no figure at all. So the offset reaches exactly one
     card: its own from and to, its own ranking, its own idle list, and the rows behind them.

     FORWARD STOPS AT THIS WEEK. Nothing has been sold next week, and a card that could be
     scrolled into an empty future would read as a collapse in sales rather than as a date
     nobody has reached yet. Back is bounded too, at two years, so a stuck key cannot ask the
     server for the week of 1970. */
  const asked = Math.round(num(weekOff));
  const off = Math.max(-104, Math.min(0, isNaN(asked) ? 0 : asked));
  const from = addDaysKey(week, off * 7);
  /* THIS week runs to TODAY -- it is progress so far, not a promise about Sunday -- and every
     week behind it is whole. Using Monday+6 for the current week would date the card's own
     heading into the future. */
  const to = off === 0 ? today : addDaysKey(from, 6);
  const ranked = newStockAgents(rows, from, to);
  /* AND THE ONES WHO SOLD NOTHING, which is who "bottom" is really about.
     -------------------------------------------------------------------------------------
     These rows are sales, so an agent with none of them is not in them -- and a card ranking
     only sellers can name somebody with one sale as the week's bottom while three people sold
     nothing at all. That is the opposite of what the card is read for.

     They are COUNTED rather than named. Picking one of several zeros as "the bottom" would be
     arbitrary -- they are all equally bottom -- and naming an arbitrary person as the worst
     performer of the week is a thing a screen should not do. So the two named rows stay
     definite, and the number beside them says how many are below both. */
  const sold = new Set(ranked.map(a => K(a.name)));
  const idle = (roster || [])
    .filter(a => a && a.name && a.active !== false && tierOf(a.role) === TARGET_TIERS.length - 1)
    .filter(a => !sold.has(K(a.name)));
  return {
    /* THESE TWO NEVER MOVE. They are "this week" and "this month", whatever the board beside
       them has been slid to. */
    week: newStockPeriod(rows, week, today),
    month: newStockPeriod(rows, month, today),
    /* Top and bottom of the BOARD'S week. With one seller they are the same person, and the
       screen says so rather than printing one row twice as if it were two facts. */
    top: ranked[0] || null,
    bottom: ranked.length > 1 ? ranked[ranked.length - 1] : null,
    ranked: ranked.length,
    idle: idle.length,
    // A few names, so "12 sold nothing" is a list somebody can act on rather than a number.
    idleNames: idle.slice(0, 8).map(a => a.name),
    /* THE BOARD'S OWN WINDOW, and the sales inside it.
       -----------------------------------------------------------------------------------
       `totals` is the same three figures the "this week" card shows, worked out for whichever
       week is on the board -- so sliding back a week answers the question that card answers,
       for that week, rather than leaving the arrows with nothing but two names to change.

       `sales` is the export. It is built here rather than on the page because the page holds
       at most 2000 rows and only the ones that passed its filter and its search: exporting
       from the screen would hand somebody a file that silently omits whatever the pane
       happened to be narrowed to, under a heading naming the whole week. */
    board: {
      off, from, to,
      atWeek: off === 0,
      totals: newStockPeriod(rows, from, to),
      sales: rows
        .filter(r => r.saleDate && r.saleDate >= from && r.saleDate <= to)
        .sort((x, y) => String(x.saleDate).localeCompare(String(y.saleDate))
          || String(x.agent || '').localeCompare(String(y.agent || ''))
          || String(x.imei).localeCompare(String(y.imei)))
        .map(r => ({
          saleDate: r.saleDate, imei: r.imei,
          rsm: r.rsm || '', rsmPhone: r.rsmPhone || '',
          agent: r.agent || '', agentPhone: r.agentPhone || '',
          customer: r.customer || '', customerPhone: r.customerPhone || '',
          guarantor: r.guarantor || '', guarantorPhone: r.guarantorPhone || '',
          price: r.price == null ? null : num(r.price),
          branch: r.branch || '', model: r.model || '',
          /* Whether we hold the lock on it. A week's sales sheet that does not say which
             handsets we never controlled is the sheet that makes the ground visits look
             unnecessary. */
          status: r.status, neverLocked: r.neverLocked === true,
        })),
    },
  };
}

/** The row as the table takes it. first_at is carried from the existing stamp rather than
    re-derived: it says when this handset first appeared in the audit, and a row that gains a
    column today did not appear today. Both timestamps are written explicitly because a column
    default cannot be relied on through an upsert that names the column. */
function newStockRow(imei, f, was, at) {
  const out = { imei, src: f.src, first_at: (was && was.first_at) || at, stamped_at: at };
  for (const k of NEWSTOCK_FIELDS) out[k] = unanswered(f.row[k]) ? null : f.row[k];
  return out;
}

/** ONE PERSON'S TARGET, and where it came from. Three answers in order of authority:

      own    somebody typed a number against this person's name
      role   somebody typed a number against their role -- every RSM is expected to sell this
      share  their manager's target, divided by how many people report to that manager

    The manager's own target is resolved the same way, so a single number set on the country
    manager reaches a field officer through however many rungs lie between. `seen` is what
    stops a register that names a loop from taking the server with it. */
function resolveTarget(key, tree, tBy, seen) {
  if (!key) return null;
  seen = seen || new Set();
  if (seen.has(key)) return null;               // a loop in `manager`: refuse rather than hang
  seen.add(key);
  const person = tree.of(key);
  const own = tBy.get('agent|' + key) || tBy.get('rsm|' + key) || null;
  if (own) {
    return { qty: own.target_qty == null ? null : num(own.target_qty),
      amount: own.target_amount == null ? null : num(own.target_amount),
      source: 'own', from: (person && person.name) || '' };
  }
  const byRole = person ? tBy.get('role|' + roleKey(person.role)) : null;
  if (byRole) {
    return { qty: byRole.target_qty == null ? null : num(byRole.target_qty),
      amount: byRole.target_amount == null ? null : num(byRole.target_amount),
      source: 'role', from: roleKey(person.role) };
  }
  const p = tree.parentOf(key);
  if (!p) return null;
  const up = resolveTarget(p, tree, tBy, seen);
  if (!up) return null;
  /* THE SHARE. Divided by how many people report to that manager -- "2 halves if only 2 team
     leaders are under the rsm". Rounded UP, because three people splitting ten phones who each
     aim at three will finish the month one short of what was asked for. */
  const n = Math.max(1, tree.childrenOf(p).length);
  const boss = tree.of(p);
  return {
    qty: up.qty == null ? null : Math.ceil(num(up.qty) / n),
    amount: up.amount == null ? null : Math.ceil(num(up.amount) / n),
    source: 'share',
    from: (boss && boss.name) || p,
    of: n,
  };
}

/* =============================================================================================
   WHO SEES WHICH STOCK, AND WHO CAN HAND IT TO WHOM.
   =============================================================================================
     "So RSM only see stock in old and new that's theirs already only, same for agents, Sipho
      sees all. So at access codes I have roles RSM STORE and AGENT"
     "role store = superagent"

   The role on the ACCESS CODE decides the fence, by name -- the same honest weakness the credit
   roster's suspension matching already lives with (call-core.js, suspendedNamesOn): an access
   code and a stock row share nothing but a person's name, so the name, token-sorted and
   case-folded by nameKey, is what they are matched on. A code named differently from the
   register sees an EMPTY pane, never somebody else's -- the fence fails closed, and the Access
   codes pane is where the spelling gets corrected. (syncStaffFromStock below is what keeps the
   two spellings the same in the first place: the code is minted FROM the stock row's name.)

   RSM = their region: handsets they hold themselves AND handsets held by the agents who report
   to them (managerIndex below, the same line the sales targets roll up). AGENT = their own
   possession only. Every other role (STORE, ADMIN, CSM, auditors...) is unfenced: "Sipho sees
   all". The Transfers Stock window is stricter than the panes -- it lists only what the person
   can SEND, which is what is in their own hands.

   THE STORE IS THE SUPER AGENT. The register has always written the warehouse's stock under the
   name "SUPER AGENT" (Sipho's list, RUN-ME-2026-09-12-sipho-september-load.sql), and the owner's
   word is "role store = superagent" -- so stock accepted by a STORE code is written to that
   holder, not to the clerk's own name, and the register keeps one name for the warehouse. */
const STOCK_SCOPED_ROLES = new Set(['RSM', 'AGENT', 'TEAM LEADER']);
const STORE_NODE = 'SUPER AGENT';
const roleWord = user => K(user && user.role).replace(/[\s_-]+/g, ' ');
const isStoreRole = role => role === 'STORE' || role === 'GHALA' || role === 'SUPER AGENT' || role === 'SUPERAGENT';
function stockScopeRole(user) {
  if (isAdminRole(user)) return '';
  const role = roleWord(user);
  return STOCK_SCOPED_ROLES.has(role) ? role : '';
}
/** null = everything; otherwise a test over (holder, sellingAgent, rsm) for one stock row.

    RSM AND TEAM LEADER SEE EVERYONE BENEATH THEM, AT ANY DEPTH -- not just their direct
    reports. This used to be a one-level managerIndex check ("does this agent's manager
    equal me"), which was already quietly wrong the day a TEAM LEADER row existed between
    an RSM and their agents: the agent's `manager` names the team leader, not the RSM, and
    the one-level check would miss them. salesTree.descendants walks the whole subtree, so
    an RSM sees their team leaders' agents too -- a superset of what the one-level check
    ever found, never a narrower one. */
/* Budget: 0 trips for STORE/ADMIN (returns null before any read); for RSM/TEAM LEADER, 1
   hoop_agents read -- or 0 when `opts.agents` (a caller that already read it this request
   with the wider column set, FIX 2 of the postgres-war audit) is handed in instead. */
async function stockAllow(db, user, opts) {
  const role = stockScopeRole(user);
  if (!role) return null;
  const me = nameKey(user.name);
  const mine = new Set(me ? [me] : []);
  if ((role === 'RSM' || role === 'TEAM LEADER') && me) {
    // A pre-fetched register (oldStock/newStock) skips this fetch entirely; anybody calling
    // without one (oldStockHolder, oldStockRound) keeps the standalone read, unchanged.
    let agents = opts && opts.agents;
    if (!agents) {
      try { agents = await fetchAll(() => db.from('hoop_agents').select('name, role, branch, manager')); }
      catch (ignored) { agents = []; }
    }
    for (const k of salesTree(agents).descendants(me)) mine.add(k);
  }
  const fn = (holder, agent, rsm) => {
    const h = nameKey(holder), g = nameKey(agent);
    if (h && mine.has(h)) return true;
    if (g && mine.has(g)) return true;
    return role === 'RSM' && !!me && nameKey(rsm) === me;
  };
  /* WHOSE STOCK THE PANE IS SHOWING, for the pane to say so: "each should only see their
     stock, not the whole company's". An RSM/TEAM LEADER with nobody on the register
     reporting to them sees their own hands and the rows naming them -- and is told that
     is why. */
  fn.info = { role, name: String(user.name || ''), agents: Math.max(0, mine.size - (me ? 1 : 0)) };
  return fn;
}
/** The store desk sees every document and every handset. ADMIN is full access. */
const isStoreDesk = user => isAdminRole(user) || isStoreRole(roleWord(user));
const sameName = (a, b) => !!nameKey(a) && nameKey(a) === nameKey(b);
const refuse403 = msg => { const e = new Error(msg); e.status = 403; throw e; };

/* =====================================================================================
   THE CREDIT FENCE -- the calls app's AGENT-only-their-data rule, widened and brought to
   the portal's own customer/credit panes.
   =====================================================================================
     "for team leader, agent and RSM roles, they only should ever see their data (pivoted
      of imeis they are assigned too -- as hope pmo does to its users) from the calls app
      to all system nav tabs."

   Exactly the same shape as stockAllow, and for the same reason -- one fence, everywhere
   a row can be attributed to a person: AGENT reads their own name; RSM and TEAM LEADER
   read their own name PLUS everyone beneath them in the staff register, at any depth
   (salesTree.descendants -- the SAME walk stockAllow, NEW STOCK's RSM column and the
   targets roll-up all use). Every other role -- STORE, ADMIN, HR, the credit desk's own
   OFFICER/CREDIT accounts -- reads null here, meaning "unchanged": the team scope (scopeQ)
   these panes have always had is the only fence they have ever needed.

   TWO PREDICATES OFF THE SAME 'mine' SET, because the rows this fence is applied to name
   the seller two different ways. watu_snapshots, followup_status and followup_comments
   carry only the IMEI -- `.imei()` resolves the seller off agentIndex.byImei, the shared
   index the calls app already builds and caches against DATA_VERSION, so this costs no
   extra read anywhere it is already warm. watu_loans and hoop_sales already carry the
   seller's own name on the row (`agent` / `commission_agent`) -- `.byName()` skips the
   lookup and reads that column directly.

   FAILS CLOSED, like every fence in this file: a name the register cannot place, or a
   register that cannot be read, gives an EMPTY 'mine' set and therefore an empty book --
   never somebody else's customers. */
const CREDIT_FENCE_ROLES = new Set(['AGENT', 'RSM', 'TEAM LEADER']);
async function creditAllow(db, user) {
  const role = roleWord(user);
  if (!CREDIT_FENCE_ROLES.has(role)) return null;
  const me = nameKey(user.name);
  const idx = await agentIndex(db, Date.now());
  const mine = me ? new Set([me, ...idx.tree.descendants(me)]) : new Set();
  const byName = name => mine.has(nameKey(name));
  const fn = imei => { const ag = idx.byImei[String(imei)]; return !!(ag && byName(ag.name)); };
  fn.byName = byName;
  /* WHOSE CUSTOMERS THE PANE IS SHOWING, same convention as stockAllow.info. */
  fn.info = { role, name: String(user.name || ''), reports: Math.max(0, mine.size - (me ? 1 : 0)) };
  return fn;
}

/* THE PEOPLE A HAND-OFF CAN NAME: everybody whose ACCESS CODE carries one of these roles. It is
   the login that accepts, so a name without a code cannot be a receiver -- which is why the
   stock panes mint one (syncStaffFromStock) the moment a name appears in stock. */
// Every spelling of the store desk isStoreRole accepts is a party too: "role store = superagent".
const TRANSFER_ROLES = new Set(['RSM', 'AGENT', 'STORE', 'ADMIN', 'SUPER AGENT', 'SUPERAGENT', 'GHALA']);
async function transferParties(db) {
  let rows = [];
  try { rows = await fetchAll(() => db.from('access_codes').select('name, role, suspend_from, suspend_to')); }
  catch (e) { rows = await fetchAll(() => db.from('access_codes').select('name, role')); }
  const day = todayKey();
  const seen = new Map();
  for (const r of rows) {
    const role = K(r.role).replace(/[\s_-]+/g, ' ');
    const k = nameKey(r.name);
    if (!k || !TRANSFER_ROLES.has(role) || seen.has(k)) continue;
    seen.set(k, { name: String(r.name).trim(), role, away: suspendedOn(r, day) });
  }
  return seen;
}
/** Every model the stock has ever named, for the Send form to offer -- "always prelist all
    existing models". Three lists, one set, best effort per list. */
async function stockModels(db) {
  const seen = new Map();
  const add = v => { const s = String(v == null ? '' : v).trim(); if (s && !seen.has(K(s))) seen.set(K(s), s); };
  const feed = async (t, col) => { try { (await fetchAll(() => db.from(t).select(col))).forEach(r => add(r[col])); } catch (ignored) {} };
  await feed('devices', 'item');
  await feed('old_stock', 'item');
  await feed('stock_audit', 'model');
  return [...seen.values()].sort((a, b) => a.localeCompare(b)).slice(0, 400);
}
/** Which RSM the stock lists name beside an agent: the rsm column on the handsets they hold,
    the commonest non-junk answer across both lists. For an agent the register does not carry
    (no phone on the sheet, so no row) it is the only word there is on whose agent they are.
    Two small reads, asked only on an agent-to-agent hand-off. */
async function stockRsmOf(db, name) {
  const who = nameKey(name);
  if (!who) return '';
  /* THE SAME NAME, THE SAME WAY AS EVERYWHERE ELSE ON THIS PATH: the database is asked for rows
     whose agent contains the longest word of the name (ilike folds case only), and what comes
     back is matched on nameKey -- words in any order, any spacing -- exactly as the code, the
     register and the possession check match. */
  const needle = who.split(' ').sort((a, b) => b.length - a.length)[0] || who;
  const tally = new Map();
  const feed = async t => {
    try {
      const { data, error } = await db.from(t).select('agent, rsm').ilike('agent', '%' + needle + '%').limit(1000);
      if (error) throw error;
      for (const r of data || []) {
        if (nameKey(r.agent) !== who || isJunkName(r.rsm)) continue;
        const k = nameKey(r.rsm);
        const had = tally.get(k) || { n: 0, name: String(r.rsm).trim() };
        had.n++; tally.set(k, had);
      }
    } catch (ignored) { /* no such list yet: no answer from it */ }
  };
  await feed('old_stock');
  await feed('stock_audit');
  /* A TIE IS NOT AN ANSWER. Two RSMs named equally often beside one agent (a move between
     regions with the old rows still on the sheet) would otherwise be settled by row order, and
     the same hand-off would pass one minute and be refused the next. Unknown, and said so. */
  const ranked = [...tally.values()].sort((x, y) => y.n - x.n);
  if (!ranked.length || (ranked.length > 1 && ranked[0].n === ranked[1].n)) return '';
  return ranked[0].name;
}
/** Where each serial lives today, and what NEW STOCK priced it at -- bulk reads per 200, never
    one per phone. A phone that has been enrolled is on the register, and that answer wins over
    the old-stock list. */
async function locateStock(db, imeis) {
  const out = new Map(imeis.map(i => [i, { source: 'unknown', holder: '', item: '', state: '', rsm: '', sold: false, price: null }]));
  for (let i = 0; i < imeis.length; i += 200) {
    const slice = imeis.slice(i, i + 200);
    let devs = [], olds = [], audit = [];
    try { olds = await fetchAll(() => db.from('old_stock').select('imei, item, agent, rsm').in('imei', slice)); }
    catch (ignored) { olds = []; }
    try { devs = await fetchAll(() => db.from('devices').select('imei, item, holder, state, customer, sold_ref').in('imei', slice)); }
    catch (ignored) { devs = []; }
    try { audit = await fetchAll(() => db.from('stock_audit').select('imei, price, model').in('imei', slice)); }
    catch (ignored) { audit = []; }
    for (const o of olds) out.set(String(o.imei), { source: 'old_stock', holder: o.agent || '', item: o.item || '', state: '', rsm: o.rsm || '', sold: false, price: null });
    for (const d of devs) out.set(String(d.imei), { source: 'devices', holder: d.holder || '', item: d.item || '', state: String(d.state || ''), rsm: '', sold: !!(d.customer || d.sold_ref), price: null });
    // "price should pull from new stock if there": the stamped audit price, when it has one.
    for (const s of audit) {
      const w = out.get(String(s.imei));
      if (!w) continue;
      const p = Number(s.price);
      if (Number.isFinite(p) && p > 0) w.price = p;
      if (!w.item && s.model) w.item = String(s.model);
    }
  }
  return out;
}

/** WHOSE HANDS A DOCUMENT'S RECEIVER RESOLVES TO -- the register's one name for the desk if
    the receiving role is a store role, else the receiver's own name ("role store =
    superagent"). Shared by trMoveStock (who a forward move goes TO) and
    transferReverseSignature's possession check (who a reversal expects to find the stock
    WITH, before it is safe to send back) -- one definition of the rule, read by both. */
function trHolderOf(toRole, toName, toRoleFallback) {
  const role = K(toRole || '').replace(/[\s_-]+/g, ' ') || toRoleFallback;
  return isStoreRole(role) ? STORE_NODE : String(toName);
}
/** THE WRITE THAT MOVES STOCK -- shared by transferAccept (the ordinary case: the receiver's
    signature is always the last one needed), transferSign (a three-way document, where the
    SOURCE RSM's own approval can be the signature that completes it, if the receiver already
    accepted first), and transferReverseSignature (sending it back, sender and receiver
    swapped). Extracted so there is exactly one place this ever happens, whichever caller.

    `toRoleFallback` exists only for a pre-flow-migration document with no to_role column at
    all -- transferAccept passes the accepting user's own role, exactly as it always guessed;
    transferSign's three-way completion can never hit this case (a three-way document cannot
    exist before the flow migration that gives it a to_role), so it passes ''.

    `opts.imeis`, given, is used INSTEAD OF reading transfer_items -- transferReverseSignature's
    own possession check (see there) has already worked out which serials are safe to move and
    which are not. `opts.expectHolder`, given, drops any serial whose CURRENT holder is not
    that name from the move entirely, returning it in `skipped` instead -- the guard a
    REVERSAL needs and a forward move never did: stock a document moved can have moved AGAIN
    since, on a separate, later, unrelated transfer, and an old document being corrected must
    never yank a handset away from whoever legitimately holds it now because of that.

    NOT a clearStockIndex(db) buster (checked against every table this writes, postgres-war
    FIX 1): it moves devices.holder and old_stock.agent/rsm, never inserting or deleting a
    row in either -- the memo's `devices` entry is a Set of which IMEIs EXIST, unaffected by
    a holder changing, and old_stock is never memoised at all (read fresh every time, see
    stock-index.js's header). Its own hoop_agents read (managerIndex, below) is a plain,
    unmemoised fetch, same as before. */
async function trMoveStock(db, t, actorName, toRoleFallback, opts) {
  const holder = trHolderOf(t.to_role, t.to_name, toRoleFallback);

  let imeis;
  if (opts && opts.imeis) {
    imeis = opts.imeis;
  } else {
    const items = await fetchAll(() => db.from('transfer_items').select('imei').eq('transfer_id', t.id));
    imeis = [...new Set(items.map(i => String(i.imei)))];
  }
  const at = new Date().toISOString();
  const where = await locateStock(db, imeis);
  let skipped = [];
  if (opts && opts.expectHolder) {
    const keep = [];
    for (const i of imeis) {
      const w = where.get(i);
      if (w && sameName(w.holder, opts.expectHolder)) keep.push(i); else skipped.push(i);
    }
    imeis = keep;
  }
  const toRole = K(t.to_role || '').replace(/[\s_-]+/g, ' ') || toRoleFallback;
  const devIm = imeis.filter(i => where.get(i).source === 'devices');
  const oldIm = imeis.filter(i => where.get(i).source === 'old_stock');

  for (let i = 0; i < devIm.length; i += 200) {
    const slice = devIm.slice(i, i + 200);
    const { error } = await db.from('devices').update({ holder, updated_at: at }).in('imei', slice);
    if (error) throw new Error(error.message);
  }
  if (devIm.length) {
    // History gets the hand-over, one line per handset, the same trail a lock or a shift leaves.
    await db.from('device_events').insert(devIm.map(imei => ({
      imei, event: 'transfer', from_state: null, to_state: null,
      reason: 'kutoka ' + t.from_name + ' kwenda ' + holder + ' / from ' + t.from_name
        + ' to ' + holder + ' (' + t.ref + ')',
      actor: actorName, at })));
  }
  if (oldIm.length) {
    /* The old list carries the RSM beside the holder. It follows the receiver: an RSM is
       their own, an agent's is whoever the register says they report to, and stock back at
       the desk answers to nobody in the field. Left alone where nothing can be said. */
    const patch = { agent: holder, updated_at: at };
    if (toRole === 'RSM') patch.rsm = t.to_name;
    else if (isStoreRole(toRole) || toRole === 'ADMIN') patch.rsm = null;
    else if (toRole === 'AGENT') {
      let agents = [];
      try { agents = await fetchAll(() => db.from('hoop_agents').select('name, role, branch, manager')); } catch (ignored) { agents = []; }
      const boss = managerIndex(agents).of(t.to_name);
      if (boss) patch.rsm = boss;
    }
    for (let i = 0; i < oldIm.length; i += 200) {
      const slice = oldIm.slice(i, i + 200);
      const { error } = await db.from('old_stock').update(patch).in('imei', slice);
      if (error) throw new Error(error.message);
    }
  }
  return { at, holder, moved: devIm.length + oldIm.length, devices: devIm.length, oldStock: oldIm.length,
    unknown: imeis.length - devIm.length - oldIm.length, skipped: skipped.length };
}

/* =============================================================================================
   THE STAFF TABLE AND THE ACCESS CODES, FILLED FROM STOCK.
   =============================================================================================
     "always pull them auto from new stock whenever they appear and auto insert them in access
      codes with autogenerated code ... autofill staff table by matching rsm and agents from new
      stock and old stock data.. when we match rsm and agent on the same imei then that's done"

   Every stock row already says who holds the handset and who that person answers to. So the
   moment a name appears on NEW STOCK or OLD STOCK it becomes a SYSTEM USER: a row in the staff
   register (hoop_agents -- keyed by phone, so only where the row carries one) and an access code
   with the RSM or AGENT role and a freshly minted secret, the same phone-safe alphabet a team
   code uses. That is what lets the Send form choose a receiver by role and name, and what lets
   the fence match a code to its stock: the code is spelled exactly as the stock spells the name.

   NOBODY IS DEMOTED, NOBODY IS DUPLICATED. A name that is an RSM on one row and an agent on
   another is an RSM. A name that already has a code -- in any role, any spelling nameKey can
   fold -- gets nothing. A staff row that exists by phone or by name is left exactly as it is
   (the enrolment desk owns it). "SUPER AGENT" is the warehouse, not a person; blank, numeric and
   two-letter names are noise off a spreadsheet, not people.

   BEST EFFORT, NEVER FATAL. A view-only code writes nothing; a database missing a table writes
   nothing; an insert that is refused is reported on the pane ("codes could not be minted") rather
   than thrown, because the stock list must open whatever happens to the register beside it. */
function isJunkName(name) {
  const s = String(name || '').trim();
  if (s.length < 3) return true;
  if (/^[\d\s\-.+()—–]+$/.test(s)) return true;
  if (/^(N\/?A|NONE|NULL|UNKNOWN|HAKUNA)$/i.test(s)) return true;
  // The warehouse, however it is spelled -- the SAME list RUN-ME-2026-09-18-staff-from-stock.sql keeps.
  return nameKey(s) === nameKey(STORE_NODE) || K(s).replace(/\s+/g, '') === 'SUPERAGENT';
}
/* A timestamp that never repeats inside one process: the clock to the millisecond, then a tick
   in the microsecond digits Postgres keeps and a string comparison orders. Two runs on two
   servers are ordered by their clocks, which is the truth of who minted first. */
let mintTick = 0;
function mintStamp() {
  mintTick = (mintTick + 1) % 1000;
  return new Date().toISOString().replace('Z', String(mintTick).padStart(3, '0') + 'Z');
}
/* opts.agents / opts.codes: a caller that has already read hoop_agents / access_codes this
   request (oldStock/newStock, FIX 2 of the postgres-war audit) hands them here instead of
   the two standalone reads below -- each still falls back to its own fetch when called
   without one. */
async function syncStaffFromStock(db, user, pairs, opts) {
  const out = { staffAdded: 0, codesAdded: 0, noPhone: 0, note: '', rolesCreated: [], rolesUnconfigured: [] };
  if (!user || isReadOnly(user)) return out;
  try {
    // 1. Who the stock names, and what it says they are.
    const people = new Map();   // nameKey -> { name, role: 'RSM'|'AGENT', phone, manager }
    const note = (name, role, phone, manager) => {
      if (isJunkName(name)) return;
      const k = nameKey(name);
      const had = people.get(k);
      if (!had) { people.set(k, { name: String(name).trim(), role, phone: pnorm(phone || '') || '', manager: manager || '' }); return; }
      if (role === 'RSM' && had.role !== 'RSM') { had.role = 'RSM'; had.manager = ''; }
      if (!had.phone && phone) had.phone = pnorm(phone) || '';
      if (had.role === 'AGENT' && !had.manager && manager) had.manager = manager;
    };
    for (const p of pairs || []) {
      if (p.rsm) note(p.rsm, 'RSM', p.rsmPhone, '');
      if (p.agent) note(p.agent, 'AGENT', p.agentPhone, isJunkName(p.rsm) ? '' : String(p.rsm || '').trim());
    }
    if (!people.size) return out;

    // 2. What the register and the codes already know.
    let staff = opts && opts.agents, codes = opts && opts.codes;
    if (!staff) {
      try { staff = await fetchAll(() => db.from('hoop_agents').select('phone, name, role')); }
      catch (e) { if (!tableMissing(e)) throw e; staff = null; }
    }
    if (!codes) {
      try { codes = await fetchAll(() => db.from('access_codes').select('code, name, role')); }
      catch (e) { if (!tableMissing(e)) throw e; codes = null; }
    }

    // 3. Staff rows: only for a person with a phone (the register's key) the register lacks.
    //    Stored the way the enrolment desk stores it (phone0: 0 + nine digits), matched the way
    //    everything else matches (pnorm: the nine digits) -- so a number typed as +255 7.. on the
    //    stock sheet and 07.. on the register is one person, not two.
    if (staff) {
      const byPhone = new Set(staff.map(s => pnorm(s.phone || '')).filter(Boolean));
      const byName = new Set(staff.map(s => nameKey(s.name)).filter(Boolean));
      const rows = [];
      for (const p of people.values()) {
        if (byName.has(nameKey(p.name))) continue;
        const stored = phone0(p.phone);
        if (!stored) { out.noPhone++; continue; }
        if (byPhone.has(p.phone)) continue;
        byPhone.add(p.phone);
        rows.push({ phone: stored, name: p.name, role: p.role === 'RSM' ? 'Regional_Manager' : 'Field_Officer',
          manager: p.role === 'AGENT' && p.manager ? p.manager : null, active: true });
      }
      for (let i = 0; i < rows.length; i += 200) {
        let slice = rows.slice(i, i + 200);
        let { error } = await db.from('hoop_agents').insert(slice);
        /* Before the targets migration the register has no `manager` column. Write the rows
           without it rather than none at all -- the enrolment desk does the same -- and the
           RSM roll-up derives the manager off the branch until the column exists. */
        if (error && /manager/i.test(String(error.message || '')) && /column|PGRST204|42703/i.test(String(error.message || '') + String(error.code || ''))) {
          slice = slice.map(({ manager, ...rest }) => rest);
          ({ error } = await db.from('hoop_agents').insert(slice));
        }
        /* TWO DESKS, ONE SECOND, on the register: the other run's rows landed first and the
           phone key refused ours. Not a failure to report in red -- the rows exist. Re-read,
           and write only what is still missing. */
        if (error && /duplicate key|23505/i.test(String(error.message || '') + String(error.code || ''))) {
          try {
            const there = new Set((await fetchAll(() => db.from('hoop_agents').select('phone'))).map(s => pnorm(s.phone || '')).filter(Boolean));
            slice = slice.filter(r => !there.has(pnorm(r.phone)));
            ({ error } = slice.length ? await db.from('hoop_agents').insert(slice) : { error: null });
          } catch (e2) { error = { message: String((e2 && e2.message) || e2) }; }
        }
        if (error) { out.note = 'Rejista ya wafanyakazi haikuandikwa: ' + error.message + ' / staff rows could not be written'; break; }
        out.staffAdded += slice.length;
      }
    }

    // 4. Codes: one per name that has none, minted like a team code, with the role the stock says.
    if (codes) {
      const named = new Set(codes.map(c => nameKey(c.name)).filter(Boolean));
      const existing = new Set(codes.map(c => K(c.code || '').replace(/[^0-9A-Z]/g, '')).filter(Boolean));
      const rows = [];
      for (const p of people.values()) {
        if (named.has(nameKey(p.name))) continue;
        const code = mintCode(existing);
        existing.add(code); named.add(nameKey(p.name));
        /* created_at is written rather than left to the column's default so that the order the
           codes were MINTED in is the order the dedupe below reads them back in -- to the
           microsecond, with a tick past the millisecond a clock hands out twice. */
        rows.push({ code, name: p.name, role: p.role, teams: null, tabs: [], created_at: mintStamp() });
      }
      /* A ROLE WITH NO ROW IS THE OLD DEFAULTS (resolveTabs): a code minted as RSM before anybody
         has ticked RSM on the Roles card would log in to the legacy panes. A row that ticks
         nothing is the answer "nothing yet", so the row is made to exist before the code does. */
      /* BUT NEVER BEHIND THE BACK OF A CODE THAT ALREADY HOLDS THE ROLE. docs/ROLE-GRANT.md
         promises that a never-configured role keeps the old defaults for every code it already
         has; making the row exist would silently take those panes off them the next morning.
         So the row is pinned only where NO existing code carries the role -- the minted ones are
         then the first, and see nothing until somebody ticks. Where codes exist with no row,
         nothing is written and the pane SAYS so (rolesUnconfigured): the minted codes get the
         old defaults too, and the Roles card is where that ends. */
      if (rows.length) {
        const want = [...new Set(rows.map(r => r.role))];
        const held = new Set(codes.map(c => K(c.role)));
        try {
          const { data, error } = await db.from('roles').select('role').in('role', want);
          if (error) throw error;
          const have = new Set((data || []).map(r => r.role));
          const missing = want.filter(r => !have.has(r));
          out.rolesUnconfigured = missing.filter(r => held.has(r));
          const pin = missing.filter(r => !held.has(r)).map(role => ({ role, tabs: [] }));
          if (pin.length) {
            const { error: pinErr } = await db.from('roles').insert(pin);
            if (!pinErr) out.rolesCreated = pin.map(r => r.role);
          }
        } catch (ignored) { /* no roles table: nothing to pin */ }
      }
      const mintedNow = new Set(rows.map(r => r.code));
      for (let i = 0; i < rows.length; i += 200) {
        const { error } = await db.from('access_codes').insert(rows.slice(i, i + 200));
        if (error) { out.note = (out.note ? out.note + ' · ' : '') + 'Misimbo haikutengenezwa: ' + error.message + ' / codes could not be minted'; break; }
        out.codesAdded += Math.min(200, rows.length - i);
      }
      /* TWO DESKS, ONE SECOND. Both opened a pane, both read a list without this name, both
         minted it a code; no unique index on a name refuses the second. So LOOK: re-read, and
         where a name now holds two codes and one is this run's, drop this run's -- the earlier
         row stays, and both runs agree which that is (created_at, then the code itself). */
      if (out.codesAdded) {
        try {
          const now = await fetchAll(() => db.from('access_codes').select('code, name, created_at'));
          const byName = new Map();
          for (const c of now) { const k = nameKey(c.name); if (k) (byName.get(k) || byName.set(k, []).get(k)).push(c); }
          const drop = [];
          for (const list of byName.values()) {
            if (list.length < 2) continue;
            list.sort((x, y) => String(x.created_at || '').localeCompare(String(y.created_at || '')) || String(x.code).localeCompare(String(y.code)));
            for (const c of list.slice(1)) if (mintedNow.has(c.code)) drop.push(c.code);
          }
          if (drop.length) {
            const { error } = await db.from('access_codes').delete().in('code', drop);
            if (!error) { out.codesAdded -= drop.length; out.duplicatesDropped = drop.length; }
            else out.note = (out.note ? out.note + ' · ' : '') + 'Msimbo wa pili kwa jina moja haukuweza kuondolewa: '
              + error.message + ' / a second code for one name could not be removed -- delete it on Access codes';
          }
          /* WHAT THIS CANNOT CLOSE, said here: a run whose insert is still in flight while the
             other has already re-read sees only its own code, and both can stay. Milliseconds
             wide; the Access codes pane then lists the name twice, and the older code is the
             one to keep. */
        } catch (ignored) { /* the list opens regardless */ }
      }
    }
  } catch (e) {
    out.note = 'Usawazishaji wa wafanyakazi haukufanyika: ' + String((e && e.message) || e).slice(0, 160) + ' / staff sync did not run';
  }
  return out;
}

const TR_COLS_BASE = 'id, ref, created_at, created_by, from_name, from_phone, to_name, to_phone, '
  + 'note, item_count, total_qty, total_amount, sender_signed_by, sender_signed_at, '
  + 'receiver_signed_by, receiver_signed_at';
const TR_COLS_FLOW = ', status, from_role, to_role, accepted_at, accepted_by, declined_at, declined_by, decline_reason, moved';
const TR_COLS_3WAY = ', three_way, desk_signed_by, desk_signed_at';
const TR_COLS_REVERSAL = ', reversed_role, reversed_by, reversed_at, reversal_reason, reversal_count';
const TR_FLOW_RX = /\bstatus\b|from_role|to_role|accepted_at|accepted_by|declined_at|declined_by|decline_reason|\bmoved\b/;
const TR_3WAY_RX = /three_way|desk_signature|desk_signed_by|desk_signed_at/;
const TR_REVERSAL_RX = /reversed_role|reversed_by|reversed_at|reversal_reason|reversal_count/;
const TR_FILE = 'db/migrations/RUN-ME-2026-09-16-transfers.sql';
const TR_FLOW_FILE = 'db/migrations/RUN-ME-2026-09-17-transfers-flow.sql';
const TR_3WAY_FILE = 'db/migrations/RUN-ME-2026-09-18-transfers-three-way.sql';
const TR_REVERSAL_FILE = 'db/migrations/RUN-ME-2026-09-23-transfer-reversal.sql';
/* The desk's own signature is excluded on purpose -- it is captured once, at filing, and
   there is no door for the desk to sign an EXISTING document again the way a sender or
   receiver can (transferCreate only ever makes a NEW row). Reversing it would strand a
   three-way document with no way to finish. See RUN-ME-2026-09-23-transfer-reversal.sql. */
const TR_SIG_ROLES = new Set(['sender', 'receiver']);
/** Every document, newest first. Tolerant of a database that has run none, some or all three
    transfer migrations: needsFlow means the list reads but Send/Receive need the second file.
    The third (three-way) file is never required to open the list or read/accept/decline an
    ordinary document -- only to FILE one between two named RSMs (transferCreate refuses that
    outright if it is missing; see there). */
async function trReadAll(db) {
  try {
    const rows = await fetchAll(() => db.from('transfers')
      .select(TR_COLS_BASE + TR_COLS_FLOW + TR_COLS_3WAY + TR_COLS_REVERSAL)
      .order('created_at', { ascending: false }));
    return { rows, notReady: false, needsFlow: false };
  } catch (e) {
    if (TR_REVERSAL_RX.test(String(e && e.message || ''))) {
      const rows = await fetchAll(() => db.from('transfers').select(TR_COLS_BASE + TR_COLS_FLOW + TR_COLS_3WAY)
        .order('created_at', { ascending: false }));
      return { rows, notReady: false, needsFlow: false };
    }
    if (TR_3WAY_RX.test(String(e && e.message || ''))) {
      const rows = await fetchAll(() => db.from('transfers').select(TR_COLS_BASE + TR_COLS_FLOW)
        .order('created_at', { ascending: false }));
      return { rows, notReady: false, needsFlow: false };
    }
    if (TR_FLOW_RX.test(String(e && e.message || ''))) {
      const rows = await fetchAll(() => db.from('transfers').select(TR_COLS_BASE)
        .order('created_at', { ascending: false }));
      return { rows, notReady: false, needsFlow: true };
    }
    if (tableMissing(e)) return { rows: [], notReady: true, needsFlow: false };
    throw e;
  }
}
/* A document opened before the flow migration has no status column: both signatures meant
   "done", so it reads as accepted; anything less is still waiting. */
const trStatusOf = r => r.status || (r.receiver_signed_by ? 'accepted' : 'sent');
function trRow(r) {
  return {
    id: r.id, ref: r.ref, at: Date.parse(r.created_at), createdBy: r.created_by || '',
    fromName: r.from_name, fromPhone: r.from_phone || '', fromRole: r.from_role || '',
    toName: r.to_name, toPhone: r.to_phone || '', toRole: r.to_role || '',
    note: r.note || '', itemCount: r.item_count, totalQty: r.total_qty, totalAmount: Number(r.total_amount) || 0,
    senderSignedBy: r.sender_signed_by || '', senderSignedAt: r.sender_signed_at ? Date.parse(r.sender_signed_at) : null,
    receiverSignedBy: r.receiver_signed_by || '', receiverSignedAt: r.receiver_signed_at ? Date.parse(r.receiver_signed_at) : null,
    status: trStatusOf(r),
    acceptedAt: r.accepted_at ? Date.parse(r.accepted_at) : null, acceptedBy: r.accepted_by || '',
    declinedAt: r.declined_at ? Date.parse(r.declined_at) : null, declinedBy: r.declined_by || '',
    declineReason: r.decline_reason || '',
    moved: r.moved == null ? null : Number(r.moved),
    /* THREE SIGNATORIES, ON A THREE-WAY DOCUMENT: the desk signs at filing (mandatory, see
       transferCreate), then the source RSM (sender) and the destination RSM (receiver) each
       sign in whichever order they get to it. An ordinary document never has a desk
       signature, so this is a no-op addition for every one of them. */
    threeWay: !!r.three_way,
    deskSignedBy: r.desk_signed_by || '', deskSignedAt: r.desk_signed_at ? Date.parse(r.desk_signed_at) : null,
    signed: (r.three_way ? (r.desk_signed_by ? 1 : 0) : 0) + (r.sender_signed_by ? 1 : 0) + (r.receiver_signed_by ? 1 : 0),
    signaturesNeeded: r.three_way ? 3 : 2,
    /* THE LATEST CORRECTION, if this document has ever had one -- see
       RUN-ME-2026-09-23-transfer-reversal.sql. reversalCount can be more than one even though
       only the most recent role/by/at/reason travel here; earlier ones are in audit_log. */
    reversedRole: r.reversed_role || '', reversedBy: r.reversed_by || '',
    reversedAt: r.reversed_at ? Date.parse(r.reversed_at) : null,
    reversalReason: r.reversal_reason || '', reversalCount: r.reversal_count || 0,
  };
}
async function trOne(db, id) {
  const { data, error } = await db.from('transfers').select('*').eq('id', id).maybeSingle();
  if (error) {
    if (tableMissing(error)) bad('Jedwali la uhamisho halijatengenezwa. Endesha <b>' + TR_FILE
      + '</b>. / The transfers table does not exist yet — run that migration first.');
    throw new Error(error.message);
  }
  if (!data) bad('Uhamisho huu haujulikani. / That transfer was not found.');
  return data;
}
/* A BULK LINE IS A SERIAL AND A NAME. Straight off a spreadsheet: the IMEI, then a tab, comma or
   semicolon (or just a space), then the receiver's name -- which may itself contain spaces, so
   it is everything after the serial. One line per phone; blank lines are nothing; anything
   else is named by its line number and stops the whole list. */
function trParseBulk(text) {
  const rows = [], bad = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    // A separator is REQUIRED after the serial and a name has letters -- otherwise a bare
    // '351000000000002' would read as serial 3510000000000 handed to somebody called '02'.
    const m = /^([0-9]{8,20})(?:\s*[,;]\s*|\s+)(.*)$/.exec(line.replace(/\s+/g, ' '));
    const name = m ? m[2].trim().replace(/^[,;]\s*/, '') : '';
    if (!m || !/[A-Za-z]/.test(name)) { bad.push({ line: i + 1, text: line.slice(0, 60) }); return; }
    rows.push({ imei: m[1], toName: name });
  });
  return { rows, bad };
}
/* A signature pad this small never legitimately produces a huge PNG; a data URL far past that
   is either a mistaken paste or something worth refusing rather than storing. */
function trCheckSig(sig) {
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(sig)) bad('Sahihi haikutambulika. / That signature was not recognised.');
  if (sig.length > 400000) bad('Sahihi ni kubwa mno. Jaribu tena. / That signature is too large. Please try again.');
}

/* managerIndex moved to call-core.js (imported above) -- one definition of "which RSM an
   agent belongs to", read by both entry points. */

/** The report both the pane and the email are built from, so the screen and the GM's copy can
    never disagree. Defaults to TODAY alone: this is a daily report. */
async function fuOutcomesCore(db, user, args, nowMs) {
  const a = args || {};
  const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
  const to = day(a.to) || todayKey(nowMs);
  const from = day(a.from) || to;
  /* The window is EAT days; the comment column is a timestamptz. Convert once, here, rather
     than reading a wider window and hoping -- an off-by-three-hours report is worse than none. */
  const fromTs = new Date(Date.parse(from + 'T00:00:00Z') - TZ_OFFSET_MS).toISOString();
  const toTs = new Date(Date.parse(to + 'T00:00:00Z') - TZ_OFFSET_MS + 86400000).toISOString();
  // A team may be narrowed WITHIN this code's own scope, exactly as Ripoti does it.
  const want = K(a.team);
  const inTeam = r => !want || K(r.team) === want;

  // creditAllow, ON TOP OF the team scope: AGENT/RSM/TEAM LEADER read only their own
  // pivot of the follow-up report -- notes, calls and the book behind the denominator.
  const allow = await creditAllow(db, user);
  let [notes, logs] = await Promise.all([
    fetchAll(() => scopeQ(user, db.from('followup_comments')
      .select('imei, team, client_name, fu_status, comment, created_at, created_by')
      .gte('created_at', fromTs).lt('created_at', toTs))),
    fetchAll(() => scopeQ(user, db.from('call_logs')
      .select('ref, outcome, portfolio, call_date, officer, team')
      .gte('call_date', from).lte('call_date', to))),
  ]);
  if (allow) { notes = notes.filter(n => allow(n.imei)); logs = logs.filter(r => allow(r.ref)); }

  /* THE BOOK, for the one number that needs a denominator. Quietly optional: a report that
     refuses to open because the deck has not been uploaded is not a better report. */
  let deck = [], deckDate = null;
  try {
    const one = await db.from('followup_status').select('deck_date').not('deck_date', 'is', null)
      .order('deck_date', { ascending: false }).limit(1);
    deckDate = one.data && one.data[0] ? String(one.data[0].deck_date).slice(0, 10) : null;
    if (deckDate) {
      deck = await fetchAll(() => scopeQ(user, db.from('followup_status')
        .select('imei, client_name, team, contact, days_offline').eq('deck_date', deckDate)));
      if (allow) deck = deck.filter(d => allow(d.imei));
    }
  } catch (e) { deck = []; deckDate = null; }

  /* THE LATEST WORD WINS. An officer who rings twice and logs twice has one outcome, and it is
     the last one -- "hapatikani" at nine and "analipa leo" at four is a customer who paid. */
  const latest = new Map();
  for (const n of notes) {
    if (!inTeam(n)) continue;
    const k = String(n.imei || '');
    if (!k) continue;
    const had = latest.get(k);
    if (!had || String(n.created_at || '') > String(had.created_at || '')) latest.set(k, n);
  }
  const dialled = new Map();
  let calls = 0;
  for (const r of logs) {
    if (!inTeam(r)) continue;
    calls++;
    const k = String(r.ref || '');
    if (!k) continue;                       // a call to somebody off the book is not a customer
    if (!dialled.has(k)) dialled.set(k, { officer: r.officer || '', n: 0 });
    dialled.get(k).n++;
  }

  const known = new Map();                  // imei -> a name and a team, from wherever we have one
  const remember = (imei, name, team, extra) => {
    const k = String(imei || '');
    if (!k) return;
    const had = known.get(k) || { imei: k, name: '', team: '', contact: '', daysOffline: null };
    if (!had.name && name) had.name = String(name);
    if (!had.team && team) had.team = String(team);
    if (extra && extra.contact && !had.contact) had.contact = String(extra.contact);
    if (extra && extra.daysOffline != null && had.daysOffline == null) had.daysOffline = num(extra.daysOffline);
    known.set(k, had);
  };
  for (const d of deck) if (inTeam(d)) remember(d.imei, d.client_name, d.team, { contact: d.contact, daysOffline: d.days_offline });
  for (const [k, n] of latest) remember(k, n.client_name, n.team);
  for (const k of dialled.keys()) remember(k, '', '');

  const rows = [];
  const totals = { customers: 0, logged: 0, calls, dialled: dialled.size };
  for (const k of FU_REPORT_KINDS) totals[k] = 0;
  const byOfficer = new Map();
  const officer = name => {
    const key = String(name || '—');
    if (!byOfficer.has(key)) {
      const o = { officer: key, logged: 0, dialled: 0 };
      for (const b of FU_BUCKETS) o[b] = 0;
      byOfficer.set(key, o);
    }
    return byOfficer.get(key);
  };
  for (const [k, who] of dialled) officer(who.officer).dialled++;

  for (const [imei, c] of known) {
    const n = latest.get(imei);
    /* A note with no status at all is contact that produced nothing -- an officer wrote a
       sentence and did not say what came of it. It counts as unpaid, never as paid. */
    const kind = n ? (fuBucketOf(n.fu_status) || 'unpaid')
      : (dialled.has(imei) ? 'unresponded' : 'notCalled');
    totals.customers++;
    totals[kind]++;
    if (n) {
      totals.logged++;
      const o = officer(n.created_by);
      o.logged++;
      if (o[kind] != null) o[kind]++;
    }
    rows.push({ imei, kind, name: c.name || '', team: c.team || '', contact: c.contact || '',
      daysOffline: c.daysOffline, status: n ? (n.fu_status || '') : '',
      comment: n ? String(n.comment || '').slice(0, 300) : '',
      by: n ? (n.created_by || '') : (dialled.get(imei) ? dialled.get(imei).officer : ''),
      at: n ? (Date.parse(n.created_at) || null) : null,
      day: n ? eatDayOf(n.created_at) : '',
      callsMade: dialled.has(imei) ? dialled.get(imei).n : 0 });
  }
  /* Worst first: the buckets somebody has to act on before the ones already settled. */
  const RANK = { stolen: 0, maintenance: 1, unresponded: 2, notCalled: 3, unpaid: 4, notAvailable: 5, paid: 6 };
  rows.sort((x, y) => (RANK[x.kind] - RANK[y.kind]) || (y.at || 0) - (x.at || 0)
    || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  const CAP = 800;
  return { ok: true, from, to, team: want || '', deckDate,
    kinds: FU_REPORT_KINDS, labels: FU_BUCKET_LABEL,
    totals,
    fence: allow ? allow.info : null,
    byOfficer: [...byOfficer.values()].sort((x, y) => y.logged - x.logged || (x.officer < y.officer ? -1 : 1)),
    notListed: Math.max(0, rows.length - CAP),
    rows: rows.slice(0, CAP) };
}

const SUSPEND_NOT_READY = 'Kusimamisha mtu hakujawekwa bado. Endesha '
  + 'db/migrations/RUN-ME-2026-08-31-access-suspend.sql kwenye Supabase, kisha rudi hapa. '
  + '/ The suspension window does not exist yet -- run that migration, then come back.';

/* The role a code holds, for the one question accessCodeSuspend has to ask before it writes:
   is this an ADMIN. Read on its own rather than trusted from the caller, because the caller is
   a browser and "which role is this code" is exactly the fact a suspension must not take on
   trust. A row that cannot be read answers {} -- and an unknown role is not ADMIN, so the guard
   fails towards refusing the write rather than towards allowing it. */
async function roleOfCode(db, code) {
  try {
    const rows = await fetchAll(() => db.from('access_codes').select('code, role').eq('code', code));
    return rows[0] || {};
  } catch (e) { return {}; }
}

/* ONE row shape, built once, so the requester's pane, the approver's queue and HR's report
   cannot drift into three slightly different opinions about the same request.

   Timestamps go out as epoch MILLISECONDS, never as text: a zone-less string is read as local
   by the browser and as UTC by this server, which is three hours of disagreement in Dar es
   Salaam on a payment record. apply_date stays a plain YYYY-MM-DD -- it is a calendar day the
   requester chose, not a moment, and giving it a time zone would be inventing precision. */
const advRow = (r, me) => ({
  id: String(r.id),
  at: r.requested_at ? Date.parse(r.requested_at) : null,
  staffName: r.staff_name || '',
  staffRole: r.staff_role || '',
  /* THE ACCESS CODE NEVER GOES OUT ON THE WIRE. staff_code is not an employee number in this
     system -- it IS the credential the person signs in with, the whole of it, and there is
     nothing else to know. Putting it on every row of the approval queue handed each approver a
     working login for every colleague who had ever asked for an advance.

     The screen only ever needed one bit of it -- "is this row mine" -- so the server answers
     that question here and sends the answer instead of the secret. */
  mine: !!(me && r.staff_code && String(r.staff_code) === String(me)),
  applyDate: r.apply_date ? String(r.apply_date).slice(0, 10) : '',
  amount: r.amount == null ? null : Number(r.amount),
  status: r.status || 'pending',
  approved: r.approved_amount == null ? null : Number(r.approved_amount),
  comment: r.comment || '',
  decidedBy: r.decided_by || '',
  decidedAt: r.decided_at ? Date.parse(r.decided_at) : null,
  bank: r.bank_name || '',
  account: r.account_no || '',
  /* THE THREE RULES (Finance SOP G.4-G.6), added 2026-09-09. Every one of these is null on a
     row filed before the migration, and every screen reads null as "not known" rather than as
     "no" -- an old request is not a late one just because nobody was stamping lateness yet. */
  late: r.late == null ? null : !!r.late,
  salaryAtRequest: r.salary_at_request == null ? null : Number(r.salary_at_request),
  capAmount: r.cap_amount == null ? null : Number(r.cap_amount),
  paidAt: r.paid_at ? Date.parse(r.paid_at) : null,
  paidBy: r.paid_by || '',
  paymentRef: r.payment_ref || '',
  deductedAt: r.deducted_at ? Date.parse(r.deducted_at) : null,
  deductedBy: r.deducted_by || '',
  deductPeriod: r.deduct_period || '',
});

function requireNav(user, k) {
  if (!navsFor(user).includes(k)) {
    const e = new Error('Your role has no access to the ' + k + ' pane.');
    e.status = 403; throw e;
  }
}
/* Same rule, any ONE of several panes -- for an answer that legitimately appears on more
   than one screen. recoveryWeek is the first: it draws the Recovery pane's own trend AND
   the credit chart that sits on the DASHBOARD, so gating it on 'recovery' alone put an
   error string on the dashboard of anyone who holds dashboard without recovery. The data
   is the same team-scoped data either way; what differs is only which screen asked. */
/* THE NAMES THE COMPANY OFFERS FOR A ROLE, IN ONE PLACE.
   =========================================================================================
   A SUGGESTION LIST, never a restriction: every role that already exists on a code or in the
   roles table is merged in ahead of this, so a code still carrying an old name keeps working
   and keeps appearing. Changing what is offered only changes what the NEXT one is called.

   It is a module constant because two panes read it now -- Access codes and the imprest rate
   table -- and the CEO's rename ("GENERAL DUTY into SALES COORDINATOR, CREDIT into PORTFOLIO
   AND COMPLIANCE OFFICER") is exactly the kind of edit that lands in one copy and not the
   other. A second list is a list that will eventually disagree with the first. */
const SUGGESTED_ROLES = ['ADMIN', 'MANAGER', 'FINANCE', 'RSM', 'TEAM LEADER',
  'PORTFOLIO AND COMPLIANCE OFFICER', 'SALES COORDINATOR', 'STORE', 'IT', 'AUDITOR'];

/** EVERY ROLE THAT EXISTS ANYWHERE, as plain names, derived exactly as the Access codes pane
    derives its own list: the roles table, then roles seen only on codes, then the suggested
    set minus any the owner has hidden.

    READS ONLY THE `role` COLUMN off access_codes. The table holds credentials; this needs the
    name of a job and nothing else, and a select that asked for more would be a wider door than
    the question requires.

    EVERY READ IS GUARDED SEPARATELY. This feeds a rate table an administrator uses to pay
    people; a registry that has not had a migration run must leave that pane working with a
    shorter list rather than taking it down. */
async function roleNames(db) {
  const seen = new Set();
  let hiddenSet = new Set();
  try {
    const row = await db.from('settings').select('value').eq('key', 'ROLES_HIDDEN').maybeSingle();
    const raw = JSON.parse((row && row.data && row.data.value) || '[]') || [];
    hiddenSet = new Set(raw.map(K));
  } catch (ignored) { /* no settings row, or not valid JSON: nothing is hidden */ }
  for (const table of ['roles', 'access_codes']) {
    try {
      for (const r of await fetchAll(() => db.from(table).select('role'))) {
        const k = K(r.role);
        if (k) seen.add(k);
      }
    } catch (ignored) { /* table not there yet; the suggested set still answers */ }
  }
  for (const k of SUGGESTED_ROLES) if (!hiddenSet.has(k)) seen.add(k);
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function requireAnyNav(user, keys) {
  const have = navsFor(user);
  if (!keys.some(k => have.includes(k))) {
    const e = new Error('Your role has no access to the ' + keys[0] + ' pane.');
    e.status = 403; throw e;
  }
}


const dayShift = (key, days) =>
  new Date(Date.parse(key + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);

/* Hope's phone-safe alphabet: no 0/O, no 1/I/L -- these get read out loud. */
const CODE_ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
function mintCode(existing) {
  for (let tries = 0; tries < 50; tries++) {
    let c = '';
    for (let i = 0; i < 6; i++) c += CODE_ALPHA[Math.floor(Math.random() * CODE_ALPHA.length)];
    if (!existing.has(c)) return c;
  }
  throw new Error('Could not mint a unique team code.');
}

/* A dashboard is opened in bursts (everyone at 8am); the trend is the same answer for
   all of them, so it is computed once every five minutes, not once per open. */
const trendCache = new Map();
export function _clearTrendCache() { trendCache.clear(); }

/* =========================================================================================
   THE MONDAY PROBLEM -- why every weekly chart went blank this morning.

     "Locked 7+ -- wiki hii and Credit -- 7+ recovery kwa wiki are no longer dropping their
      graphs at dashboard, sales too"

   All three charts show a FIXED Monday-to-Sunday week, which is the right call: a rolling
   seven days shifts its own start every morning, so two people comparing the chart on
   different days would be comparing different weeks. But it has one ugly consequence nobody
   sees until it happens -- at 09:00 on a Monday the current week contains nothing at all,
   and every one of these cards renders empty. Sunday evening they were full. Nothing broke;
   the week simply turned over, and a dashboard that goes blank every Monday morning until
   somebody remembers to upload is a dashboard people stop opening.

   So: when nobody asked for a particular week and the current one has no data yet, these
   fall back to the newest week that DOES -- and say which week they are showing rather than
   quietly pretending it is this one. `weekOf` is that decision, made once here so the three
   charts cannot drift into disagreeing about which week the dashboard is looking at.

   Costs one bounded read (newest row, one column, indexed) and only when the caller did not
   name a week. An explicitly requested week is never overridden -- sliding back to a genuinely
   empty week must still show it empty, or the arrows would lie. */
const mondayOf = d => dayShift(d, -((new Date(Date.parse(d + 'T00:00:00Z')).getUTCDay() + 6) % 7));

async function weekOf(db, user, args, table, col) {
  const asked = String((args && args.week) || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(asked)) {
    const from = mondayOf(asked);
    return { from, to: dayShift(from, 6), thisWeek: from === mondayOf(todayKey()), fellBack: false };
  }
  const thisMon = mondayOf(todayKey());
  let latest = null;
  try {
    const { data } = await scopeQ(user, db.from(table).select(col)
      .not(col, 'is', null).order(col, { ascending: false }).limit(1));
    latest = data && data[0] ? String(data[0][col]).slice(0, 10) : null;
  } catch (e) { latest = null; }        // never let the peek break the chart
  // Only ever slides BACKWARD. A stray future-dated row must not drag the dashboard
  // forward into a week that has not happened.
  const from = (latest && mondayOf(latest) < thisMon) ? mondayOf(latest) : thisMon;
  return { from, to: dayShift(from, 6), thisWeek: from === thisMon, fellBack: from !== thisMon };
}

/* THE COMMISSION FORM'S TWO DROPDOWNS -- every role a rate can be set against, every model
   a phone can be. Both are read off the whole staff register and the whole loan book, which
   the postgres-war audit measured at 4,073 rows to fill two <select>s that do not change
   between one open of the pane and the next. Memoised per database against DATA_VERSION
   (an upload moves it) with a 15-minute ceiling on top, exactly as call-core.js's own
   agentIndex is -- so the register and the loan book are scanned once per version or per
   quarter hour, not once per commission-pane open. */
const commRolesItemsMemo = memoByDataVersion(15 * 60000);
async function commRolesItems(db) {
  return commRolesItemsMemo(db, async () => {
    let roles = [], items = [];
    try {
      const agents = await fetchAll(() => db.from('hoop_agents').select('role'));
      roles = [...new Set(agents.map(a => K(a.role || '').replace(/\s+/g, '_')).filter(Boolean))].sort();
    } catch (e) { roles = []; }
    try {
      const models = await fetchAll(() => db.from('watu_loans').select('model'));
      items = [...new Set(models.map(m => K(m.model || '')).filter(Boolean))].sort();
    } catch (e) { items = []; }
    return { roles, items };
  });
}

/* WHO AN ISSUE CAN BE SENT TO -- every role, and the people holding it, off access_codes.
   The raise form and the desk BOTH read this, once per sub-tab switch, and access_codes is
   scanned whole to build it: the postgres-war audit measured 373 rows for a form that is
   the same list at 09:03 as it was at 09:00. Memoised per database against DATA_VERSION
   with a 5-minute ceiling -- shorter than commRolesItems' fifteen, because a person hired
   or given a new access code this morning should show up on the raise form within the same
   coffee break, not the same quarter hour. */
const issueTargetsMemo = memoByDataVersion(5 * 60000);
async function issueRoleIndex(db) {
  return issueTargetsMemo(db, async () => {
    let codes = [];
    try {
      codes = await fetchAll(() => db.from('access_codes').select('name, role'));
    } catch (e) { codes = []; }
    const by = new Map();
    for (const c of codes) {
      const role = K(c.role).replace(/[\s-]+/g, '_');
      const name = String(c.name || '').trim();
      if (!role) continue;
      if (!by.has(role)) by.set(role, new Set());
      if (name) by.get(role).add(name);
    }
    /* A role somebody holds but that no code names is still offerable -- and so are the
       departments this log was born with, so an office mid-way through moving from one
       vocabulary to the other can address an issue either way. */
    for (const d of ISSUE_DEPTS) if (!by.has(d)) by.set(d, new Set());
    return [...by.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))
      .map(([role, people]) => ({ role, people: [...people].sort() }));
  });
}

/* EVERY BRANCH SPELLING THE LOAN BOOK KNOWS, for the staff directory's "branches that already
   exist" list. The whole of watu_loans (3,000+ rows in the audit's fixture) used to be read
   down to one column on every open of a pane that is a staff list first and a place-name
   picker second. Memoised per database against DATA_VERSION -- an upload is exactly the event
   that can add a new branch spelling to the loan book -- with the same 15-minute ceiling as
   commRolesItems, for the same reason: this list changes only as fast as the deck does. */
const loanBranchesMemo = memoByDataVersion(15 * 60000);
async function loanBranches(db) {
  return loanBranchesMemo(db, async () => {
    const places = new Set();
    for (const l of await fetchAll(() => db.from('watu_loans').select('branch'))) {
      const b = String(l.branch == null ? '' : l.branch).trim();
      if (b) places.add(b);
    }
    return [...places];
  });
}

/** THE FEEDS BEHIND newStock's join, memoised 5 minutes (postgres-war FIX 3; trendCache-style,
    see stockAccount ~4046): watu_loans, hoop_sales, hoop_agents, hoop_aged_stock and old_stock
    are Sipho's and Watu's own books, and none of them holds a LIVE fact -- they change on an
    upload or an enrolment, not between one click and the next, so five reads become one per
    TTL window shared by every caller (no fence to key on: they are unscoped feeds, read whole,
    the same for everyone). Busted by clearStockIndex(db) -- deviceEnrol, deviceDelete, an
    upload's agents/aged-stock/sales imports.

    DEVICES AND stock_audit ARE DELIBERATELY NOT IN HERE. newStock's own header is explicit --
    "THE STATE CHANGES, SO IT IS NEVER STAMPED... read live from `devices` on every open" -- and
    it is also the table this very function WRITES to, so it has to see its own writes back on
    the very next call (the idempotent-stamp test) with nothing else in between. Caching either
    would mean an achia five minutes ago still reading as locked, or a stamp that keeps writing
    the same row every open because it never saw itself land. Both stay a fresh, per-call read;
    see newStockBuild. */
async function newStockFeeds(db, opts) {
  const feed = async (table, cols) => {
    try { return await fetchAll(() => db.from(table).select(cols)); } catch (ignored) { return []; }
  };
  const { value } = await memoStock(db, 'newstockFeeds', 5 * 60000, opts, async () => {
    const [watu, sales, agents, aged, olds] = await Promise.all([
      feed('watu_loans', 'imei, client_name, client_mobile, agent, team, shop, model, '
        + 'model_details, disbursed_date, price, guarantor_name, guarantor_phone, branch'),
      feed('hoop_sales', 'imei, sale_date, branch, agent, client_name, client_phone, model, '
        + 'commission_agent, commission_phone, price'),
      feed('hoop_agents', 'phone, name, role, branch, manager, active'),
      feed('hoop_aged_stock', 'serial, agent, item'),
      feed('old_stock', 'imei, item, agent, agent_phone, rsm, rsm_phone'),
    ]);
    return { watu, sales, agents, aged, olds };
  });
  return value;
}

/** newStock's own join. devices and stock_audit are read FRESH on every call (see
    newStockFeeds's header for why); the other five tables come from the shared 5-minute memo.
    Everything past that point is exactly what newStock used to do inline, in the same order,
    with the same fallbacks. */
async function newStockBuild(db, user) {
  const at = new Date().toISOString();
  const now = Date.now();

  let cur = [];
  let notReady = false;
  try {
    cur = await fetchAll(() => db.from('stock_audit').select(NEWSTOCK_COLS));
  } catch (e) {
    if (!tableMissing(e)) throw e;
    /* NOT AN EMPTY AUDIT -- an audit that cannot be saved yet. The pane still computes and
       still shows every row, because the joins underneath work perfectly well; what it
       cannot do is REMEMBER, which is the one thing worth saying out loud. */
    notReady = true;
  }
  const stampedBy = new Map(cur.map(r => [String(r.imei), r]));

  /* THE POPULATION IS THE REGISTER, not the sales books: "our existing imeis since we
     started locking on our own". A phone nobody locked is somebody else's audit. */
  /* WHERE IT WAS WHEN IT LAST SPOKE, on the same row as what it is doing.
     -----------------------------------------------------------------------------------
       "At hali/status column, below status, add the second in one [location coordinate
        link] so that we can click to view where the phone is, and always stamp the latest
        read coordinates whenever the phone pings the system. So even if achia we'll always
        find the latest ping coordinate location."

     NOTHING NEW IS STAMPED HERE, because the handset has been doing it since the location
     migration: every beat writes last_lat/last_lng and, separately, WHEN that fix was taken.
     The two timestamps are never collapsed -- a phone that beat a minute ago can be carrying
     a fix from Tuesday -- so the pane shows the fix's own age rather than the beat's.

     AND ACHIA DOES NOT ERASE IT. deviceSetState writes state, reason, who and when; it has
     never touched the position columns, so the last place a released handset was seen
     survives the release. That is the case the owner asked about and the one that matters
     most: a phone let go is a phone nobody is tracking any more, and its last fix is all
     that is left of it. */
  const DEV_CORE = 'imei, item, holder, state, state_by, state_at, last_seen, customer, app_version, enrolled_by, enrolled_at';
  const DEV_LOC = ', last_lat, last_lng, last_loc_acc, last_loc_at';
  // The shift order, so a phone sold to the other office can be shown on its way there, and
  // queued for the handover off this very read (newStock below) rather than a second one.
  const DEV_SHIFT = ', shift_server, shift_batch, shift_at';
  let devs = [];
  let noDevices = false;
  let hasLoc = true;
  let hasShift = true;
  /* THE COLUMN CHECK COMES FIRST, and the order is the whole of it. tableMissing() matches a
     missing COLUMN as well as a missing table -- deliberately, because for most callers both
     mean "run the migration" -- so asking it first would answer a missing `last_lat` with "the
     devices register does not exist". That is a false alarm about the wrong thing, on the pane
     somebody opens when stock has gone missing. The audit without a map (or without the shift
     order) is still the audit; the audit without itself is an outage. PostgREST refuses a whole
     select over one unknown column, so each optional group is dropped by name and the read
     retried rather than going dark. */
  for (;;) {
    try {
      devs = await fetchAll(() => db.from('devices').select(DEV_CORE + (hasLoc ? DEV_LOC : '') + (hasShift ? DEV_SHIFT : '')));
      break;
    } catch (e) {
      const msg = String(e && e.message || '');
      if (hasShift && /shift_server|shift_batch|shift_at/.test(msg)) { hasShift = false; continue; }
      if (hasLoc && /last_lat|last_lng|last_loc_acc|last_loc_at/.test(msg)) { hasLoc = false; continue; }
      if (tableMissing(e)) { noDevices = true; break; }
      throw e;
    }
  }

  const { watu, sales, agents, aged, olds } = await newStockFeeds(db);

  /* THE EARLIEST RECEIPT WINS where the shop wrote more than one for an IMEI. A later
     receipt against the same handset is a top-up or a correction; the ORIGINAL sale is the
     one this audit is about, and "first catch" has to mean the first sale, not the first row
     the database happened to return. */
  const salesBy = new Map();
  for (const s of sales) {
    const k = String(s.imei || '');
    if (!k) continue;
    const had = salesBy.get(k);
    if (!had || String(s.sale_date || '9999') < String(had.sale_date || '9999')) salesBy.set(k, s);
  }
  /* AND THE LATEST, for the one question the earliest cannot answer: whose is it NOW. A phone
     the partner handed back and the shop re-sold carries both receipts; the handover (newStock)
     must read the September customer, not the August partner. */
  const lastSale = latestSaleBy(sales);
  const ctx = {
    watu: new Map(watu.filter(r => r.imei).map(r => [String(r.imei), r])),
    sales: salesBy,
    aged: new Map(aged.filter(r => r.serial).map(r => [String(r.serial), r])),
    byName: new Map(agents.filter(r => r.name).map(r => [nameKey(r.name), r])),
    byPhone: new Map(agents.filter(r => r.phone).map(r => [pnorm(r.phone), r])),
    tree: salesTree(agents),
  };

  /* AND THE ONES THAT SOLD WITHOUT EVER BEING LOCKED.
     -----------------------------------------------------------------------------------
       "If a phone imei once reads in sales [in watu deck] and it was in old stock not in
        new stock, move its column data needed into NEW STOCK, so that we can always get the
        update of current activities no matter the stock age."

     The register was the whole population: we locked it, so it is ours to watch. But a
     handset off the old list that turns up SOLD is current activity by any reading -- the
     very thing this pane is opened for -- and leaving it in OLD STOCK would file a live sale
     under "never enrolled, gathering dust".

     So a sold handset joins on the strength of the sale, with no device row behind it. Its
     status reads `haijafungwa` rather than being dressed as one of the four states the
     register can hold: we do not control this phone, and the pane must not imply we do.

     ANY SALE BOOK MOVES IT, AND THE MOVE IS PERMANENT.
     -----------------------------------------------------------------------------------
     Both sale feeds are asked -- the Watu deck and our own shop's export are two uploads of
     the same event, and a handset written in one and not the other is still sold -- and so
     is the stamp we made last time. That third test is what makes this one-way: the decks
     are re-uploaded over themselves with rows deleted, and without it a phone that moved in
     September would reappear in OLD STOCK in October because Watu trimmed its export.

     oldStockIndex() asks the identical question, deliberately. The two lists are defined
     against each other, so the day they disagreed a handset would be on both or on neither
     -- and the whole point of having no `moved` column is that there is only one answer.
     `olds` comes off the memoised feed above; the FILTER against `have` still runs fresh
     every call, off the live devices list, so a handset locked seconds ago is excluded
     immediately rather than after the memo's own TTL. */
  const have = new Set(devs.map(d => String(d.imei)));
  const joined = olds.filter(o => {
    const k = String(o.imei);
    if (have.has(k)) return false;   // locked on a visit: it is in the register on its own
    return ctx.watu.has(k) || ctx.sales.has(k) || stampedSale(stampedBy.get(k));
  });

  let rows = [];
  const changed = [];
  for (const o of joined) {
      /* Stamped exactly like a locked one -- a sale is a sale -- then given the shape of a row
         with no device behind it. */
      const imei = String(o.imei);
      const was = stampedBy.get(imei) || null;
      const f = newStockFill(imei, was, ctx);
      if (f.hits) changed.push(newStockRow(imei, f, was, at));
      const R = newStockRsm(f, o.agent, ctx, o.rsm, o.rsm_phone);
      rows.push({
        imei,
        rsm: R.rsm, rsmPhone: R.phone,
        agent: f.row.agent || o.agent || '', agentPhone: f.row.agent_phone || o.agent_phone || '',
        holder: o.agent || '',
        customer: f.row.customer || '', customerPhone: f.row.customer_phone || '',
        price: f.row.price == null ? null : num(f.row.price),
        guarantor: f.row.guarantor || '', guarantorPhone: f.row.guarantor_phone || '',
        branch: f.row.branch || '', model: f.row.model || o.item || '',
        saleDate: f.row.sale_date || null,
        status: 'unlocked', neverLocked: true,
        by: '', atMs: null,
        seenAt: null, neverSeen: true, silentDays: null,
        lat: null, lng: null, locAcc: null, locAt: null,
        gaps: NEWSTOCK_FIELDS.filter(k => unanswered(f.row[k])).length,
        src: R.src,
      });
    }
    for (const d of devs) {
      const imei = String(d.imei);
      const was = stampedBy.get(imei) || null;
      const f = newStockFill(imei, was, ctx);
      if (f.hits) changed.push(newStockRow(imei, f, was, at));
      /* THE BLANK RSM, ANSWERED FROM THE HOLDER -- see rsmOfHolder. Shown, searched and fenced
         on exactly like a stamped one; written into stock_audit never. */
      const R = newStockRsm(f, d.holder, ctx);
      const seen = d.last_seen ? Date.parse(d.last_seen) : null;
      // Has a released phone been told? The one rule, off columns this read already holds.
      const rel = releaseHearing(d);
      rows.push({
        imei,
        rsm: R.rsm, rsmPhone: R.phone,
        agent: f.row.agent || '', agentPhone: f.row.agent_phone || '',
        holder: d.holder || '',                 // whose hands it is in -- what a transfer moves
        /* devices.customer is stamped at the till by whoever sold it, so it stands in where
           no sales feed has ever mentioned this handset. */
        customer: f.row.customer || d.customer || '', customerPhone: f.row.customer_phone || '',
        price: f.row.price == null ? null : num(f.row.price),
        guarantor: f.row.guarantor || '', guarantorPhone: f.row.guarantor_phone || '',
        branch: f.row.branch || '', model: f.row.model || d.item || '',
        saleDate: f.row.sale_date || null,
        /* THE THREE WORDS THE OWNER USES, and the fourth this register also has. `lost` is not
           in their list because it is rare -- but calling it "locked" because that is what the
           handset does would hide a written-off phone inside the locked count, which is the
           one number this audit is read for. */
        /* A PHONE THAT SHIFTED TO THE OTHER OFFICE IS NOT "ACHIA". Its row reads released, but
           nobody's loan ended -- it is HOPE's now, and calling it released would count it under
           "mkopo umeisha" and hide the one fact worth knowing about it. */
        status: (String(d.state) === 'released' && String(d.state_by || '') === 'shift') ? 'shifted'
          : (NEWSTOCK_STATE[String(d.state || '')] || String(d.state || '')),
        /* "Achia" here is the office's ORDER. Whether the handset has been told rides beside
           it, from columns this read already holds -- the same one rule the Devices tab uses
           (releaseHearing), so the pane stock is verified from cannot show a freed phone the
           register knows has not checked in since. */
        releaseState: rel ? rel.state : null,
        releaseHeardAt: rel ? rel.heardAt : null,
        shiftQueued: !!d.shift_server && !d.shift_batch,
        shiftPending: !!d.shift_server && !!d.shift_batch,
        shiftTo: d.shift_server || null,
        shiftStalled: shiftStalled(d, now),
        appVersion: d.app_version || '',
        /* For the handover decision only (newStock): the LAST sale's buyer, and where the row
           came from -- a phone that arrived from the partner after its partner sale is home. */
        lastCustomer: (lastSale.get(imei) || {}).client_name || '',
        lastSaleDate: (lastSale.get(imei) || {}).sale_date || null,
        enrolledBy: d.enrolled_by || '', enrolledAt: d.enrolled_at || null,
        neverLocked: false,
        by: d.state_by || '', atMs: d.state_at ? Date.parse(d.state_at) : null,
        /* The position rides under the status because they answer one question together --
           what is this handset doing, and where. `locAt` is the fix's OWN age, not the beat's:
           collapsing them would let the register claim a phone is somewhere it left days ago.
           `locAcc` travels too, because a 2,000m fix is a suburb and drawing it as a pin sends
           somebody to the wrong building. */
        lat: d.last_lat == null ? null : Number(d.last_lat),
        lng: d.last_lng == null ? null : Number(d.last_lng),
        locAcc: d.last_loc_acc == null ? null : Number(d.last_loc_acc),
        locAt: d.last_loc_at ? Date.parse(d.last_loc_at) : null,
        seenAt: seen, neverSeen: !seen,
        silentDays: seen ? Math.max(0, Math.floor((now - seen) / 86400000)) : null,
        /* THE GAP COUNT IS ABOUT THE STAMP, not the screen. A derived RSM does not close it:
           `gappy` asks how much of the SALE the feeds have never answered, and whose hands the
           handset is in today is not an answer to that question. */
        gaps: NEWSTOCK_FIELDS.filter(k => unanswered(f.row[k])).length,
        src: R.src,
      });
    }

  /* THE STAMP. Only rows that actually GAINED something are written -- on a steady morning
     that is none of them -- and each one carries the whole merged row, so a column filled
     last month survives a feed that has since gone blank. */
  let stamped = 0;
  if (!notReady && !isReadOnly(user) && changed.length) {
    for (let i = 0; i < changed.length; i += 200) {
      const slice = changed.slice(i, i + 200);
      const { error } = await db.from('stock_audit').upsert(slice, { onConflict: 'imei' });
      /* POSTGREST REFUSES BY RESOLVING, NOT BY THROWING. A stamp that reported success on a
         write the database rejected is the exact failure this table exists to prevent: the
         deck moves on, and the office believes the sale was captured. */
      if (error) {
        if (!tableMissing(error)) throw new Error(error.message);
        notReady = true; stamped = 0; break;
      }
      stamped += slice.length;
    }
  }

  /* WHO THE STOCK NAMES BECOMES A SYSTEM USER -- see syncStaffFromStock. Off the fenced rows
     would be wrong (an RSM's open must not be the only thing that minted their agents' codes
     -- it is the DESK's open that should), so it reads the whole register's rsm/agent columns
     before the fence; it writes only what is missing, and only for a code that can write.
     `agents` is the SAME hoop_agents feed the join above already paid for -- 0 further reads. */
  const staffSync = await syncStaffFromStock(db, user,
    rows.map(r => ({ rsm: r.rsm, rsmPhone: r.rsmPhone, agent: r.agent, agentPhone: r.agentPhone })),
    { agents });

  /* WORST FIRST: a handset that has never once spoken, then the longest silence. That is the
     order somebody chasing stock wants, and every column still sorts on its own click. */
  rows.sort((x, y) => (y.neverSeen ? 1 : 0) - (x.neverSeen ? 1 : 0)
    || (y.silentDays || 0) - (x.silentDays || 0)
    || String(x.imei).localeCompare(String(y.imei)));

  return { rows, agents, notReady, noDevices, hasLoc, hasShift, stamped, staffSync };
}

const FNS = {
  /* =====================================================================================
     TIPS. Short notes keyed to a tab, held in the `hints` table so they can be written by
     whoever is training people rather than by whoever edits this file.

     Both languages come back in ONE payload and the phone picks a side, because the tip
     shown is chosen client-side by tab and by language -- a round trip per tip, for text
     this short, would be a request every few minutes for nothing.

     Ungated on purpose: a hint is public help text, and the tab it belongs to is already
     the tab this person is looking at. Budget: one small read, and the client asks once
     per sign-in. */
  async hints(db, user) {
    const rows = await fetchAll(() => db.from('hints').select('tab, message, sw_message'));
    const tips = { sw: {}, en: {} };
    const push = (bag, tab, msg) => {
      const k = String(tab || 'all').trim() || 'all';
      if (!msg) return;
      (bag[k] = bag[k] || []).push(String(msg));
    };
    for (const r of rows) {
      push(tips.en, r.tab, r.message);
      // A hint with no Swahili still shows in Swahili rather than vanishing -- half the
      // office reads that side, and a blank tip teaches nobody anything.
      push(tips.sw, r.tab, r.sw_message || r.message);
    }
    const s = await fetchAll(() => db.from('settings').select('key, value')
      .in('key', ['HINT_EVERY_SEC', 'HINT_HOLD_SEC']));
    const num = k => { const r = s.find(x => String(x.key) === k); const n = Number(r && r.value); return Number.isFinite(n) && n > 0 ? n : null; };
    return { ok: true, tips, everySec: num('HINT_EVERY_SEC') || 240, holdSec: num('HINT_HOLD_SEC') || 7 };
  },

  /* =====================================================================================
     THE BELL. What an officer wrote down, surfaced to whoever supervises them without
     anybody having to go looking in the Ripoti tab for it.

     SCOPED, NOT GLOBAL: scopeQ narrows to this code's own teams exactly as every other
     read here does, so a branch supervisor sees their branch and nobody else's.

     "Unseen" is per person and kept in `settings` under a key made from their access code
     -- a last-read watermark, not a per-row read flag. That is the whole mechanism: cheap,
     needs no new table, and cannot drift out of step with the rows themselves.
     Budget: one bounded read of the newest comments plus one keyed settings read. */
  async notifications(db, user) {
    // creditAllow, ON TOP OF the team scope: AGENT/RSM/TEAM LEADER see only the bell for
    // their own pivot of customers, never the whole team's.
    const allow = await creditAllow(db, user);
    let rows = await fetchAll(() => scopeQ(user, db.from('followup_comments')
      .select('imei, team, client_name, comment, fu_status, created_by, created_at')
      .order('created_at', { ascending: false }).limit(40)));
    if (allow) rows = rows.filter(r => allow(r.imei));
    const seenKey = 'NOTIF_SEEN_' + String(user.code || user.name || '').toUpperCase();
    const { data } = await db.from('settings').select('value').eq('key', seenKey).maybeSingle();
    const since = data && data.value ? Date.parse(String(data.value)) : 0;
    const items = rows.slice(0, 40).map(r => ({
      imei: r.imei, who: r.client_name || r.imei, team: r.team || '',
      what: r.comment || '', status: r.fu_status || '',
      by: r.created_by || '', at: r.created_at,
      unseen: !since || Date.parse(r.created_at) > since,
    }));
    return { ok: true, items, unseen: items.filter(i => i.unseen).length };
  },

  /* The watermark moves to NOW, not to the newest row shown. A comment written while the
     drawer was open would otherwise be marked read without ever having been on screen. */
  async notifSeen(db, user) {
    const seenKey = 'NOTIF_SEEN_' + String(user.code || user.name || '').toUpperCase();
    const { error } = await db.from('settings')
      .upsert({ key: seenKey, value: new Date().toISOString() }, { onConflict: 'key' });
    if (error) throw new Error(error.message);
    return { ok: true };
  },

  async boot(db, user) {
    const [summary, teams] = await Promise.all([
      summaryFor(db, { name: user.name, role: user.role, teams: user.teams }, Date.now()),
      fetchAll(() => db.from('teams').select('team, team_code, rsm, rsm_no')),
    ]);
    const showCodes = (user.tabs || []).includes('settings') && !isReadOnly(user);
    return {
      name: user.name, role: user.role, tabs: user.tabs, readOnly: !!user.readOnly,
      navs: navsFor(user),
      teams: teams.filter(t => !user.teams || user.teams.some(x => K(x) === K(t.team)))
        .map(t => ({ team: t.team, code: showCodes ? (t.team_code || '') : (t.team_code ? '••••••' : ''),
          rsm: t.rsm || '', rsmNo: t.rsm_no || '' }))
        .sort((a, b) => a.team < b.team ? -1 : 1),
      summary,
      today: todayKey(),
    };
  },

  /** THE WEEK'S LOCKED 7+ TREND, for the dashboard graph: one point per upload day --
      how many customers were locked a week or more AND still inside Hoop's window that
      day. Deduped per (day, IMEI) so a same-day re-upload cannot double a bar; the
      window rule is applied per day, not per today, so history stays honest.
      Budget: ONE read, date-bounded at the database and narrowed to locked7 rows only,
      three columns; cached 5 minutes because a dashboard is opened in bursts. */
  async lockedTrend(db, user, args) {
    /* GATED, and it was not. This function had no requireNav of any kind, so any signed-in
       code could read the company's 7+ trend whatever its role -- not by design, just never
       written. Widened the same way recoveryWeek is rather than closed to 'recovery' alone,
       because the dashboard draws it too and gating it narrowly would put an error string on
       the dashboard of everyone who holds dashboard without recovery. */
    requireAnyNav(user, ['recovery', 'dashboard']);
    /* THE WEEK IS MONDAY TO SUNDAY, fixed -- not a rolling seven days that shifts its
       start every morning. Monday is always the first bar, so two people comparing the
       chart on different days are comparing the same week. Days not yet uploaded come
       back null and the chart draws them as gaps. */
    const wk = await weekOf(db, user, args, 'watu_snapshots', 'snapshot_date');
    const from = wk.from, to = wk.to, days = 7;
    // creditAllow, ON TOP OF the team scope: AGENT/RSM/TEAM LEADER see only their own
    // pivot of the trend. The cache key carries the fenced identity too -- two AGENTs
    // sharing the same (often blank) team scope must never share one cache entry.
    const allow = await creditAllow(db, user);
    const ck = 'trend:' + from + ':' + to + ':'
      + (allow ? 'ROLE:' + allow.info.role + ':' + nameKey(user.name) : (user.teams ? user.teams.join(',') : 'ALL'));
    const hit = trendCache.get(ck);
    if (hit && (Date.now() - hit.at) < 5 * 60000) return { ...hit.value, cached: true };
    let rows = await fetchAll(() => scopeQ(user, db.from('watu_snapshots')
      .select('imei, snapshot_date, disbursed_date')
      .eq('locked7', true).gte('snapshot_date', from).lte('snapshot_date', to)));
    if (allow) rows = rows.filter(r => allow(r.imei));
    /* BOTH HALVES, exactly as the tile above -- Watu's locked7 column (asked of the database
       directly) AND our 45-day window. The window is measured against EACH BAR'S OWN DAY, not
       against today, so Monday's bar is the book as it stood on Monday; re-reading a past week
       next month must not quietly shrink its bars as those customers age out. */
    const seen = new Map();
    for (const r of rows) {
      const d = String(r.snapshot_date).slice(0, 10);
      if (!inWinOn(r, d)) continue;
      if (!seen.has(d)) seen.set(d, new Set());
      seen.get(d).add(String(r.imei));
    }
    const points = [];
    for (let i = 0; i < days; i++) {
      const d = dayShift(from, i);
      points.push({ date: d, num: seen.has(d) ? seen.get(d).size : null });
    }
    const value = { ok: true, from, to, points, thisWeek: wk.thisWeek, fellBack: wk.fellBack };
    trendCache.set(ck, { at: Date.now(), value });
    return { ...value, cached: false };
  },

  /* =====================================================================================
     THE WEEK'S 7+ RECOVERY -- ONE READ, TWO PICTURES.

       "at recovery pane: how many 7+ reduced daily on week trend - graphical"
       "at dashboard add credit recovery - graphical ... like Monday someone recovered
        4 of 15 Tuesday 5 of 10 - to sunday"

     OFF JANA is the 7+ column read against YESTERDAY'S upload: whoever was 7-or-more days
     offline on the previous deck is the pool that had to be chased today. RECOVERED is that
     same IMEI's days_offline having FALLEN on today's deck. Both questions -- the daily
     count for the Recovery pane's chart, and the per-credit split for the dashboard -- come
     off the SAME rows, so this is ONE bounded read serving two charts rather than two reads
     answering nearly the same question.

     Budget: one read of watu_snapshots over Monday-minus-one .. Sunday, team-scoped, seven
     columns; plus rosterFull's single call_users read. Memoised five minutes per week and
     per scope, exactly like lockedTrend above. Adding the second chart costs nothing.

     The per-credit split runs dealMap -- the SAME stratified round-robin the handsets deal
     the book by -- cut on the PREVIOUS day's rows, because that is the book that was handed
     out that morning. So the assignment shown here is the assignment the officer actually
     had, not a fresh guess made at report time. */
  async recoveryWeek(db, user, args) {
    // Drawn on the Recovery pane AND on the dashboard -- see requireAnyNav.
    requireAnyNav(user, ['recovery', 'dashboard']);
    /* THE WEEK SLIDES, BACKWARD AND FORWARD -- the same rule Hope's dashboard settled on:
       any date is accepted and snapped to its own Monday, and a FUTURE week is not clamped
       back to this one -- it simply reads whatever has been uploaded for it and shows gaps
       where nothing has landed yet. The chosen Monday is echoed back (from/to/thisWeek) so
       the screen can label where it is standing and offer the way back.

       When NOBODY asked, weekOf falls back to the newest week with uploads -- see the note
       on the Monday problem above. An explicit week is always honoured as given. */
    const wk = await weekOf(db, user, args, 'watu_snapshots', 'snapshot_date');
    const from = wk.from, to = wk.to;
    /* THE BAR IS THE DAY THE WORK WAS DONE, NOT THE DAY THE RESULT LANDED.
         "since the reduced customers we saw today are of monday put them on monday, those we
          observe tomorrow will be of tuesday. its confusing to see yesterdays work on tuesday
          bar graph for credits"

       Exactly right, and it was backwards. Monday morning the officer is handed MONDAY's list
       and chases it all Monday; TUESDAY's upload is merely when the result becomes visible.
       Bucketing by the day the result arrived put Monday's work on Tuesday's bar.

       So a day's pool is taken from that day's OWN upload, and its result is read from the
       NEXT upload -- which means the window has to run PAST Sunday to see Sunday's result,
       where it used to run one day before Monday.

       HOW FAR PAST SUNDAY, and why it is not one day:
         "sometimes its a holiday like they worked in monday and didnt come to work on
          tuesday ... so to capture recovery we should look to the next day upload evenif
          there is a day skipped but the next one [but not the last one!]"

       Nobody uploads on Maulid, or on a Sunday, or the day the office is shut. The result of
       Friday's chasing then lands in MONDAY's deck, not Saturday's. With only one day of
       lookahead that result was invisible and the day sat PENDING for good -- work done,
       credited to nobody, because the calendar had a hole in it.

       So the read runs a further week past Sunday. What it does NOT do is jump to the newest
       deck: nextOf() below takes the EARLIEST upload after the day in question, which is the
       owner's "the next one, not the last one". Reading Monday's recovery off Friday's deck
       would fold four days of other people's work into Monday's number.

       Cost: the same single indexed read over a wider date bound. */
    const readTo = dayShift(from, 14);
    // creditAllow, ON TOP OF the team scope: an AGENT/RSM/TEAM LEADER's week is only
    // their own pivot's -- see lockedTrend for why the fenced identity has to ride in
    // the cache key too.
    const allow = await creditAllow(db, user);
    const ck = 'recweek2:' + from + ':'
      + (allow ? 'ROLE:' + allow.info.role + ':' + nameKey(user.name) : (user.teams ? user.teams.join(',') : 'ALL'));
    const hit = trendCache.get(ck);
    if (hit && (Date.now() - hit.at) < 5 * 60000) return { ...hit.value, cached: true };

    const COLS = 'imei, snapshot_date, days_offline, created_at, disbursed_date, locked7, locked4';
    let [rows, roster] = await Promise.all([
      fetchAll(() => scopeQ(user, db.from('watu_snapshots').select(COLS)
        .gte('snapshot_date', from).lte('snapshot_date', readTo))),
      rosterFull(db),
    ]);
    if (allow) rows = rows.filter(r => allow(r.imei));

    // A same-date re-upload appends; the newest row per IMEI within the day wins -- the same
    // rule recovery() applies, so the two screens cannot disagree about a re-uploaded day.
    const byDay = new Map();
    for (const r of rows) {
      const d = String(r.snapshot_date).slice(0, 10);
      if (!byDay.has(d)) byDay.set(d, new Map());
      const m = byDay.get(d), k = String(r.imei), had = m.get(k);
      if (!had || String(r.created_at) > String(had.created_at)) m.set(k, r);
    }
    const dates = [...byDay.keys()].sort();
    const nextOf = d => { for (const x of dates) if (x > d) return x; return null; };

    const points = [];
    const credits = new Map();
    for (const id of roster.ids) credits.set(String(id), { userId: String(id), name: roster.names[id] || '', days: {} });

    for (let i = 0; i < 7; i++) {
      const d = dayShift(from, i);                 // the day the list was WORKED
      // Nobody uploaded that day: a GAP, never a zero. "nobody uploaded" and "nobody
      // recovered" are different facts and must not look alike on a chart people act on.
      if (!byDay.has(d)) { points.push({ date: d, offJana: null, reduced: null, pending: false }); continue; }
      /* THE POOL IS THE COLUMN, INSIDE THE WINDOW. The `days_offline >= 7` half was a
         calculation of ours standing in for a fact Watu had already published, and it did not
         agree with it -- on the owner's deck Days Offline is filled on 899 rows while Locked
         7+ is filled on 2,385, so a customer Watu had flagged could be missing from this pool
         entirely just because their offline count was blank. The window half was never the
         problem and stays: a loan past day 45 is off the book, locked or not.

         Measured against THAT DAY, not today, so a past week keeps the bars it had.

         Recovery is still MEASURED by days_offline falling, further down -- that is how you
         see somebody come back. It is only "who was on the list" that the column answers. */
      const offJana = [...byDay.get(d).values()]
        .filter(r => r.locked7 === true && inWinOn(r, d));

      /* The result of that day's chasing shows up in the NEXT upload. Until it exists the day
         is PENDING, not a failure: today's officers have done the work and the answer simply
         is not in yet. Reporting that as 0 recovered would put a zero against people who are
         still waiting on tomorrow's file. */
      const n = nextOf(d);
      const nextRows = n ? byDay.get(n) : null;
      const recovered = new Set();
      if (nextRows) {
        for (const o of offJana) {
          const c = nextRows.get(String(o.imei));
          if (c && num(c.days_offline) < num(o.days_offline)) recovered.add(String(o.imei));
        }
      }
      points.push({ date: d, offJana: offJana.length,
        reduced: nextRows ? recovered.size : null, pending: !nextRows });

      // The deal that was in force THAT morning, cut on that morning's own book.
      const deal = dealMap(offJana, roster.ids, d);
      for (const o of offJana) {
        const uid = deal[String(o.imei)];
        const slot = uid && credits.get(String(uid));
        if (!slot) continue;
        if (!slot.days[d]) slot.days[d] = { assigned: 0, recovered: 0, pending: !nextRows };
        slot.days[d].assigned++;
        if (recovered.has(String(o.imei))) slot.days[d].recovered++;
      }
    }

    const value = { ok: true, from, to, points, credits: [...credits.values()], thisWeek: wk.thisWeek, fellBack: wk.fellBack };
    trendCache.set(ck, { at: Date.now(), value });
    return { ...value, cached: false };
  },

  /* THE EYE ON EACH DAY -- who exactly those customers were.
       "add an eye/view option ... to show which customers are those - listing them - so it
        should be placed on end of each dayname to view of each day independently"
       "i beleive that customer row info will show the credit name too"

     LAZY ON PURPOSE. The chart's own answer carries counts and nothing else; this list is
     fetched only when somebody actually opens a day. Folding every day's names into
     recoveryWeek would ship a few thousand rows to EVERY dashboard load to serve a panel
     that is opened occasionally -- counts are what a chart draws, names are what a question
     needs, and they should not travel together.

     Every row says who held it: the credit officer comes from the same dealMap cut on the
     same previous-day book the chart counted, so the name here and the bar there cannot
     disagree about who was chasing whom.

     Budget: two bounded, team-scoped reads (the day, and the upload before it), plus the
     already-cached roster and agent index. Nothing at all on the dashboard's own load. */
  async recoveryDayList(db, user, args) {
    requireNav(user, 'recovery');
    const day = String((args && args.date) || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('date is required');
    /* FORWARD, not back -- the eye has to show what its own bar counted. A day's pool is that
       day's OWN list (the one the officer worked), and the result is read from the NEXT
       upload. Looking backwards here would list a different set of customers than the bar
       above it was drawn from, which is worse than showing nothing. */
    const two = await db.from('watu_snapshots').select('snapshot_date')
      .gt('snapshot_date', day).order('snapshot_date', { ascending: true }).limit(1);
    if (two.error) throw new Error(two.error.message);
    const next = (two.data && two.data[0] && String(two.data[0].snapshot_date).slice(0, 10)) || null;

    const COLS = 'imei, client_name, team, days_offline, created_at, disbursed_date, locked7, locked4';
    let [old, cur, roster, idx, allow] = await Promise.all([
      fetchAll(() => scopeQ(user, db.from('watu_snapshots').select(COLS).eq('snapshot_date', day))),
      next ? fetchAll(() => scopeQ(user, db.from('watu_snapshots').select(COLS).eq('snapshot_date', next)))
           : Promise.resolve([]),
      rosterFull(db),
      agentIndex(db, Date.now()).catch(() => null),
      creditAllow(db, user),
    ]);
    // creditAllow, ON TOP OF the team scope: the eye on a day shows only the AGENT's
    // (or RSM's / TEAM LEADER's) own pivot of that day's pool.
    if (allow) { old = old.filter(r => allow(r.imei)); cur = cur.filter(r => allow(r.imei)); }
    // A same-date re-upload appends; newest row per IMEI wins -- the same rule everywhere else.
    const newest = list => {
      const m = new Map();
      for (const r of list) {
        const k = String(r.imei), had = m.get(k);
        if (!had || String(r.created_at) > String(had.created_at)) m.set(k, r);
      }
      return m;
    };
    const curM = newest(cur), oldM = newest(old);
    // The same pool the chart above counts, by the same rule: Watu's column AND our window,
    // measured against the day this list belongs to. If these two ever disagree, the chart
    // and the names under it are describing different books.
    const offJana = [...oldM.values()].filter(r => r.locked7 === true && inWinOn(r, day));
    const deal = dealMap(offJana, roster.ids, day);
    const out = offJana.map(o => {
      const c = next ? curM.get(String(o.imei)) : null;
      const was = num(o.days_offline);
      const now = c ? num(c.days_offline) : null;
      const uid = deal[String(o.imei)];
      const a = idx && idx.byImei && idx.byImei[String(o.imei)];
      return {
        imei: o.imei, name: o.client_name || '',
        branch: (a && a.branch) || o.team || '',
        credit: (uid && roster.names[String(uid)]) || '',
        was, now, recovered: now != null && now < was,
        // Not on the next upload at all. Only meaningful once that upload exists.
        gone: !!next && !c,
      };
    }).sort((x, y) => (y.recovered - x.recovered) || (y.was - x.was));
    return { ok: true, date: day, next, pending: !next, rows: out,
      counts: { offJana: out.length, recovered: out.filter(r => r.recovered).length } };
  },

  /* THE TIMU FILTER MUST OFFER REAL TEAMS, NOT reportCore's OWN `teams` field -- that one is
     grouped by the CUSTOMER's branch (Watu's zone/dealer label, display-only, never a fence:
     see RUN-ME-2026-08-17-offline-queue.sql), while a call log's `team` column is the OFFICER's
     real one. Offering branch names in this box and then filtering by team silently zeroed
     the whole report for anybody who picked exactly the option the box itself just offered --
     found by an audit, not by a complaint, because it asks nothing and shows nothing wrong: a
     dropdown that quietly returns 0/0 for a legitimate-looking choice.

     call.html's own leader report already does this correctly -- teamChoices, built from the
     real teams table, the same shape as here -- so this borrows that field name and that
     function (teamList) rather than inventing a second way to ask the same question. */
  /* RIPOTI IS CUT BY THE BRANCHES THE STAFF PANE SHOWS, AND SAYS WHO SOMEBODY IS TODAY.
     =====================================================================================
       "Sorting team at ripoti should use the branches I always say such as of navtab STAFF,
        not default KINONDONI"
       "Signed in roles even at ripoti should read the real ones as current in access code
        settings, not just stamp from ancient login"

     The Timu box used to offer the call app's teams -- a stamp the handset took at
     registration, which is how KINONDONI ended up the only choice -- and the line under an
     officer's name was the role that same registration wrote down, months ago. Both now come
     off the registers the office actually keeps: the box offers the STAFF register's branches,
     an officer is labelled with THEIR branch off that register (by phone, else by name), and
     the word under the name is the role on their ACCESS CODE today, then the register's, and
     only then the app's old stamp. Picking a branch narrows to the officers in it; the portal
     code's own team restriction still scopes the read at the database, as it always did. */
  async report(db, user, args) {
    requireNav(user, 'reports');
    const a = args || {};
    let staff = [], codes = [];
    try { staff = await fetchAll(() => db.from('hoop_agents').select('phone, name, branch, role')); }
    catch (e) { if (!tableMissing(e)) throw e; }
    try { codes = await fetchAll(() => db.from('access_codes').select('name, role')); }
    catch (e) { if (!tableMissing(e)) throw e; }
    const branches = [...new Set(staff.map(s => String(s.branch || '').trim()).filter(Boolean))]
      .filter((t, i, arr) => arr.findIndex(x => K(x) === K(t)) === i).sort();
    const want = String(a.team || '').trim();
    // Only a name the box actually offered can ever narrow the report -- typing or forging
    // an arbitrary string here must not silently pass through as a scope.
    const picked = want && branches.find(t => K(t) === K(want)) || '';
    const out = await reportCore(db, user.teams, a.from, a.to, null, Date.now());
    const byPhone = new Map(), byName = new Map(), codeRole = new Map();
    for (const s of staff) {
      const ph = pnorm(s.phone || ''); if (ph && !byPhone.has(ph)) byPhone.set(ph, s);
      const nk = nameKey(s.name); if (nk && !byName.has(nk)) byName.set(nk, s);
    }
    for (const c of codes) { const nk = nameKey(c.name); if (nk && !codeRole.has(nk)) codeRole.set(nk, String(c.role || '').trim()); }
    const staffOf = u => byPhone.get(pnorm(u.phone || '')) || byName.get(nameKey(u.name)) || null;
    const roleWordOf = r => { const s = String(r || '').replace(/_/g, ' ').trim(); return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : ''; };
    out.users = out.users.map(u => {
      const s = staffOf(u);
      const cr = codeRole.get(nameKey(u.name)) || '';
      return { ...u,
        team: (s && s.branch) ? String(s.branch).trim() : String(u.team || ''),
        position: cr || (s && s.role ? roleWordOf(s.role) : u.position),
        onRegister: !!s };
    });
    if (picked) {
      out.users = out.users.filter(u => K(u.team) === K(picked));
      const t = { calls: 0, duration: 0, portfolio: 0, nonPortfolio: 0 };
      for (const u of out.users) { t.calls += u.calls; t.duration += u.duration; t.portfolio += u.portfolio; t.nonPortfolio += u.nonPortfolio; }
      t.ratio = t.calls ? t.portfolio / t.calls : 0;
      out.totals = t;
    }
    out.scope = user.teams || 'ALL';
    out.teamChoices = branches;
    out.team = picked;
    out.byBranch = true;
    return out;
  },

  /* =====================================================================================
     THE FOLLOW-UP REPORT the credit department owes the GM every day.
     =====================================================================================
       Credit SOP A.4 "Log the outcome of every call."
       Credit SOP A.5 "Generate a report covering: stolen devices, maintenance, not
                       available, paid, unpaid, and unresponded calls."
       Credit SOP A.6 "Send the report to the General Manager."

     Ripoti (the `reports` nav) counts CALLS -- how many, how long, who made them. It cannot
     answer this, because a call is not an outcome: two hundred calls and no idea how many
     phones turned out to be stolen is exactly the report this SOP was written against.

     ONE ROW PER CUSTOMER, in six buckets that partition (see FU_BUCKET_LABEL above), so the
     numbers add to the book and a GM can read them as shares. Whoever holds `furep` reads
     it; sending the copy is the same grant plus write, and audited.

     Budget: 2 window reads, both date-bounded AND team-scoped at the database
     (followup_comments by its EAT-corrected timestamp, call_logs by call_date), plus the
     deck: 1 tiny indexed lookup for the newest deck_date and 1 scoped read of that day --
     the same pair `customers` does. The deck is allowed to fail quietly: without it the six
     buckets still stand and only "not called" is unknown. */
  async fuOutcomes(db, user, args) {
    requireNav(user, 'furep');
    return fuOutcomesCore(db, user, args, Date.now());
  },

  /** SOP A.6, as a button. The pane is the report; this is the copy that leaves the building,
      so it is a write in every sense that matters and lands in the audit log. */
  async fuOutcomesSend(db, user, args) {
    requireNav(user, 'furep');
    requireWrite(user);
    const out = await fuOutcomesCore(db, user, args, Date.now());
    const t = out.totals;
    const period = out.from === out.to ? out.from : (out.from + ' → ' + out.to);
    const pct = n => (t.customers ? Math.round((n / t.customers) * 100) + '%' : '—');
    const mail = await sendMail(db, { toKey: 'GM_EMAIL',
      subject: 'HOOPLOAN — ripoti ya ufuatiliaji / credit follow-up report ' + period
        + (out.team ? ' (' + out.team + ')' : ''),
      html: noticeHtml('Ripoti ya ufuatiliaji / Credit follow-up report — ' + period,
        FU_REPORT_KINDS.map(k => [FU_BUCKET_LABEL[k], String(out.totals[k]) + ' · ' + pct(out.totals[k])])
          .concat([
            ['Wateja kwenye ripoti / Customers in the report', String(t.customers)],
            ['Wamefuatiliwa / Followed up', String(t.logged)],
            ['Simu zilizopigwa / Calls placed', String(t.calls)],
          ]),
        'Imetumwa na ' + (user.name || '—') + '. Fungua Ripoti ya ufuatiliaji kwenye portal kwa orodha kamili. '
        + '/ Open the follow-up report in the portal for the customer list.') });
    return { ok: true, from: out.from, to: out.to, totals: out.totals,
      emailed: mail.sent, emailNote: mail.sent ? '' : mail.reason };
  },

  /* =====================================================================================
     DAILY SALES PERFORMANCE -- one week, pivoted four ways, against a target.
     =====================================================================================
       "Pivot for all: for General duty person, RSMs, Commission agents and company grand
        totals. i want to set up target in settings so we see sales performances over set
        target"

     One read of the week's hoop_sales rows answers all four pivots -- the whole point of
     a pivot is that it is the SAME rows counted by a different key, so this must never be
     four reads. Each pivot returns one row per name with a per-weekday count and amount
     (Mon-Sun, the same fixed week the credit charts use, so the two dashboards read alike)
     plus the week total; the company pivot is the same shape with one row.

     THE TARGET is SALES_DAILY_TARGET from settings (TZS/day, blank = none). It is a DAILY
     figure, so a week's target is target x (the number of days that actually had a sale is
     NOT how it works -- a target is a standing daily expectation), i.e. target x 7 for the
     week, and each day's bar is measured against the one daily target. Sent alongside so
     every screen draws the same line without re-reading the setting.

     Attribution, per the answer:
       general duty  recorded_by if the shop export ever carries it, else uploaded_by (who
                     LOADED the day's book) -- the honest general-duty signal there is today
       rsm           the AGENT column (the record-holding RSM / team leader)
       agent         commission_agent (the seller owed the commission)
       company       every sale, one row

     Roster follows the DATA, not a stored list -- a name appears the first day it sells and
     leaves when it stops, so "they will auto update by role assignements made" needs no
     wiring here: whoever the shop books credit is whoever shows up.

     Budget: one team-scoped, date-bounded read of hoop_sales (nine columns) + one settings
     read for the target. Memoised five minutes per week and scope, exactly like the trend. */
  /* =====================================================================================
     SALES ARE COUNTED FROM THE WATU DECK, NOT THE SALES UPLOAD.

       "Use disb date and price in watu deck as sales data: so ship/overwite the lifetime
        sales to read from dates by checking the watudeck for sales report, leave the sales
        upload as it is b/se there is info we need and will stay need from there, we just
        shifting where to read sales from"

     A phone leaving the shop and a phone appearing in Watu's book are the same event, and
     Watu's book is the one that decides what was actually financed. Disbursed Date is when
     it happened and Price is what it was worth, both already in the file the deck is built
     from. So the figures come from there and the sales upload stops being the source of any
     headline number.

     THE UPLOAD IS NOT RETIRED, and must not be. salesAudit compares the shop's book AGAINST
     Watu to find sales Watu never saw (HAKUNA_WATU) and agents who do not match (DRIFT);
     agentScore deliberately keeps a Watu side and a payout side unmerged. Point either at
     the Watu deck and it compares Watu with Watu, finds nothing by construction, and the
     fraud detection quietly stops working. Those two keep reading hoop_sales, which is also
     the only place commission_agent, commission_phone and the receipt live.

     ONE CONSEQUENCE WORTH KNOWING: a phone sold today reaches Watu's file tomorrow, so these
     figures follow the deck rather than the till. Yesterday is complete; today is partial
     until the next upload.

     THE PIVOTS HAD TO BE REMAPPED, not simply repointed. The sales upload carries three
     different people per sale (who recorded it, the agent, the commission earner); the Watu
     deck carries one, its own `agent`. So the four cuts are now: company, agent (Watu's own),
     branch, and shop/team -- each of which the deck can actually answer. */
  async salesWeek(db, user, args) {
    requireNav(user, 'scorecards');
    // Same Monday-problem fallback as the two recovery charts: a sales board that reads blank
    // every Monday morning until somebody uploads is one people stop opening.
    const wk = await weekOf(db, user, args, 'watu_loans', 'disbursed_date');
    const from = wk.from, to = wk.to;
    // creditAllow, ON TOP OF the team scope: an AGENT/RSM/TEAM LEADER's scorecard is only
    // their own pivot's. The cache key carries the fenced identity too -- see lockedTrend.
    const allow = await creditAllow(db, user);
    const ck = 'salesweek:watu:' + from + ':'
      + (allow ? 'ROLE:' + allow.info.role + ':' + nameKey(user.name) : (user.teams ? user.teams.join(',') : 'ALL'));
    const hit = trendCache.get(ck);
    if (hit && (Date.now() - hit.at) < 5 * 60000) return { ...hit.value, cached: true };

    // branch arrived with a later migration; a database without it refuses the whole select,
    // so fall back to the columns that were always there.
    const FULL = 'imei, disbursed_date, price, agent, agent_id, team, branch';
    const BARE = 'imei, disbursed_date, price, agent, agent_id, team';
    let raw;
    try {
      raw = await fetchAll(() => scopeQ(user, db.from('watu_loans').select(FULL)
        .gte('disbursed_date', from).lte('disbursed_date', to)));
    } catch (e) {
      if (!/branch/i.test(String(e && e.message))) throw e;
      raw = await fetchAll(() => scopeQ(user, db.from('watu_loans').select(BARE)
        .gte('disbursed_date', from).lte('disbursed_date', to)));
    }
    /* Named sale_date downstream so every pivot, the day map and the screen keep working off
       one shape -- the source moved, the vocabulary did not. */
    let rows = raw.filter(r => r.disbursed_date)
      .map(r => ({ ...r, sale_date: String(r.disbursed_date).slice(0, 10) }));
    // creditAllow reads the AGENT column straight off this same row -- no lookup needed.
    if (allow) rows = rows.filter(r => allow.byName(r.agent));

    const { data: sRows } = await db.from('settings').select('value').eq('key', 'SALES_DAILY_TARGET').maybeSingle();
    const dailyTarget = num((sRows && sRows.value) || 0) || null;

    const days = [];
    for (let i = 0; i < 7; i++) days.push(dayShift(from, i));
    const txt = v => { const s = String(v == null ? '' : v).trim(); return s || null; };
    const keyFns = {
      // Kept under their old names so the screen's pivot buttons need no rewiring; what each
      // one MEANS is now whatever the Watu deck can actually answer.
      general: r => txt(r.team) || '(haijulikani / unknown)',      // the shop location
      rsm:     r => txt(r.branch) || txt(r.team) || '(no branch)', // branch, where recorded
      agent:   r => txt(r.agent) || '(no agent)',                  // Watu's own agent
    };
    const pivot = keyFn => {
      const by = new Map();
      for (const r of rows) {
        const name = keyFn(r);
        const d = String(r.sale_date).slice(0, 10);
        if (!by.has(name)) by.set(name, { name, days: {}, count: 0, amount: 0 });
        const slot = by.get(name);
        if (!slot.days[d]) slot.days[d] = { count: 0, amount: 0 };
        slot.days[d].count++; slot.days[d].amount += num(r.price);
        slot.count++; slot.amount += num(r.price);
      }
      return [...by.values()].sort((a, b) => b.amount - a.amount);
    };
    // The company pivot: the same shape with one row, so the screen draws it identically.
    const companyDays = {};
    for (const r of rows) {
      const d = String(r.sale_date).slice(0, 10);
      if (!companyDays[d]) companyDays[d] = { count: 0, amount: 0 };
      companyDays[d].count++; companyDays[d].amount += num(r.price);
    }
    const value = {
      ok: true, from, to, days, thisWeek: wk.thisWeek, fellBack: wk.fellBack,
      dailyTarget, weekTarget: dailyTarget ? dailyTarget * 7 : null,
      general: pivot(keyFns.general),
      rsm: pivot(keyFns.rsm),
      agent: pivot(keyFns.agent),
      company: { days: companyDays,
        count: rows.length, amount: rows.reduce((s, r) => s + num(r.price), 0) },
    };
    trendCache.set(ck, { at: Date.now(), value });
    return { ...value, cached: false };
  },

  /* =====================================================================================
     ONE WEEK CHANGE, ONE TRIP -- the dashboard used to be four.

       landing fired lockedTrend + recoveryWeek + (salesWeek if scorecards) + (stockAccount
       if stock) as four separate POSTs, every one of them paying the door (auth + gate
       reads) before its own read even starts; the week arrows then refired all four; and
       recoveryWeek was fetched TWICE more, once each by drawCreditRecovery and
       drawRecoveryTrend, for the identical week.

     This does not recompute anything -- it calls the four existing FNS the way the client
     used to, under the SAME nav gates each one already enforces, and hands back whatever
     they returned. ONE DEFINITION of each figure stays true: lockedTrend, recoveryWeek,
     salesWeek and stockAccount are the only place any of these numbers is computed, this
     just stops asking for them four separate times. Each still rides its own five-minute
     trendCache entry, so a second dashboardWeek call in that window is nearly free.

     scorecards and stock are gated here rather than left to throw, because a code holding
     only `dashboard` is meant to see a card missing, not an error string where it should
     be -- the exact reason salesWeek/stockAccount are never called for a nav the code does
     not hold. Reads navsFor(user), the one list requireNav itself reads, so this can never
     drift into granting a pane requireNav would refuse.

     NOT folded into boot: boot's summary is a one-day snapshot and boot is also called from
     the team-code mint/rotate chain, which has nothing to do with a week of dashboard
     charts. */
  async dashboardWeek(db, user, args) {
    requireNav(user, 'dashboard');
    const have = navsFor(user);
    const week = String((args && args.week) || '').slice(0, 10);
    // The same arithmetic drawDashStock used to do on the client (mondayOf_ + addDays_(…,6))
    // -- "the book as it stood at the end of that week" -- so an explicit week asks
    // stockAccount for the same day it always did, and an empty one still means "latest".
    const stockArgs = /^\d{4}-\d{2}-\d{2}$/.test(week) ? { asOf: dayShift(mondayOf(week), 6) } : {};
    const [trend, recovery, sales, stock] = await Promise.all([
      FNS.lockedTrend(db, user, args),
      FNS.recoveryWeek(db, user, args),
      have.includes('scorecards') ? FNS.salesWeek(db, user, args) : Promise.resolve(null),
      have.includes('stock') ? FNS.stockAccount(db, user, stockArgs) : Promise.resolve(null),
    ]);
    return { ok: true, trend, recovery, sales, stock };
  },

  /* RECOVERY -- who came back after our calls. The newest two uploads, diffed per IMEI:
     paid for the first time, reconnected (days_offline fell), or sank deeper. */
  async recovery(db, user) {
    requireNav(user, 'recovery');
    const one = await db.from('watu_snapshots').select('snapshot_date')
      .order('snapshot_date', { ascending: false }).limit(1);
    if (one.error) throw new Error(one.error.message);
    const latest = one.data && one.data[0] && String(one.data[0].snapshot_date).slice(0, 10);
    if (!latest) return { ok: true, latest: null, prev: null, rows: [], counts: null, kpi: null };
    const two = await db.from('watu_snapshots').select('snapshot_date')
      .lt('snapshot_date', latest).order('snapshot_date', { ascending: false }).limit(1);
    const prev = two.data && two.data[0] && String(two.data[0].snapshot_date).slice(0, 10);
    // client_mobile, NOT contact -- snapshots carry the importer's own column names.
    // locked7 and disbursed_date ride along for the KPI below: two more columns on a read
    // that already happens, never a second read.
    const COLS = 'imei, client_name, client_mobile, team, days_offline, has_ever_paid, price, created_at, locked7, disbursed_date';
    /* =====================================================================================
       THE DEPARTMENT'S ONE KPI (Credit SOP D): "The credit department's default rate on the
       WATU system must not exceed 5%."

       Hoop does not hold Watu's own default figure, so this is stated as what this system CAN
       see and is labelled as such on the pane: of the loans still inside the 45-day window on
       today's deck, the share Watu marks 7+ days offline. That is the same locked-7 arithmetic
       every other screen here uses, so the KPI moves with the charts beside it rather than
       being a number of its own.

       KPI_DEFAULT_RATE is the ceiling in percent, 5 unless the owner sets otherwise. */
    const kpiOf = async rowsIn => {
      const seen = new Map();
      for (const r of rowsIn) {
        const k = String(r.imei);
        const had = seen.get(k);
        if (!had || String(r.created_at) > String(had.created_at)) seen.set(k, r);
      }
      let book = 0, bad = 0;
      for (const r of seen.values()) {
        if (!inWinOn(r, latest)) continue;
        book++;
        if (r.locked7 === true) bad++;
      }
      let target = 5;
      try {
        const { data: s } = await db.from('settings').select('value').eq('key', 'KPI_DEFAULT_RATE').maybeSingle();
        const v = parseFloat(String((s && s.value) || '').replace('%', '').trim());
        if (Number.isFinite(v) && v >= 0 && v <= 100) target = v;
      } catch (e) { target = 5; }
      return { book, locked: bad, pct: book ? (bad / book) * 100 : null, target, asOf: latest };
    };
    // creditAllow, ON TOP OF the team scope: AGENT/RSM/TEAM LEADER read only their own
    // pivot of the recovery board -- the KPI included, so a fenced code cannot infer the
    // company default rate from a number meant to be theirs alone.
    const allow = await creditAllow(db, user);
    if (!prev) {
      let cur1 = await fetchAll(() => scopeQ(user, db.from('watu_snapshots').select(COLS).eq('snapshot_date', latest)));
      if (allow) cur1 = cur1.filter(r => allow(r.imei));
      return { ok: true, latest, prev: null, rows: [], counts: null, kpi: await kpiOf(cur1),
        fence: allow ? allow.info : null,
        note: 'Upload mbili zinahitajika kupima recovery — hii ni ya kwanza. / Recovery needs two uploads; this is the first.' };
    }
    /* THE BRANCH IS THE LOCATION, HERE TOO. watu_snapshots carries only the shop-derived
       `team` -- teamFromShop() turns "Hoop Limited, Kinondoni" into KINONDONI, so every row
       of this table reads KINONDONI and the Recovery board looked like one branch owned the
       whole country. The offline-queue register knows the REAL branch per IMEI, and
       agentIndex already holds it keyed that way, cached against DATA_VERSION -- so this is
       the same overlay Wateja and the phone list already do, not a new read shape. Allowed
       to fail quietly: a missing index must cost the branch column, never the board. */
    let [cur, old, idx] = await Promise.all([
      fetchAll(() => scopeQ(user, db.from('watu_snapshots').select(COLS).eq('snapshot_date', latest))),
      fetchAll(() => scopeQ(user, db.from('watu_snapshots').select(COLS).eq('snapshot_date', prev))),
      agentIndex(db, Date.now()).catch(() => null),
    ]);
    if (allow) { cur = cur.filter(r => allow(r.imei)); old = old.filter(r => allow(r.imei)); }
    const branchOf = imei => {
      const a = idx && idx.byImei && idx.byImei[String(imei)];
      return (a && a.branch) || '';
    };
    // A same-date re-upload appends; the newest row per IMEI within the day wins.
    const byImei = rows => {
      const m = new Map();
      for (const r of rows) {
        const k = String(r.imei);
        const had = m.get(k);
        if (!had || String(r.created_at) > String(had.created_at)) m.set(k, r);
      }
      return m;
    };
    const curM = byImei(cur), oldM = byImei(old);
    /* EVERY TILE ON THIS PANE NOW HAS ITS ROWS, and three of them never did. `deeper` and
       `leftList` were counted and thrown away, so the two numbers that mean somebody has
       got WORSE were the two you could not act on -- a screen that names the people coming
       back and hides the ones sinking has it exactly the wrong way round.

       One `kind` per row and one list, filtered on the client, rather than four arrays:
       a customer is in exactly one of these buckets, and four arrays is four chances for
       the same IMEI to appear twice with different arithmetic behind it. */
    const rows = [];
    let paidNew = 0, reconnected = 0, deeper = 0, off = 0;
    const put = (kind, imei, r, was, now, paid) => rows.push({ kind, imei,
      name: r.client_name, team: r.team, branch: branchOf(imei),
      was, now, paid: paid === true, price: num(r.price) });
    for (const [imei, c] of curM) {
      const o = oldM.get(imei);
      if (!o) continue;
      const paid = o.has_ever_paid === false && c.has_ever_paid === true;
      const dOld = num(o.days_offline), dNew = num(c.days_offline);
      const better = dNew < dOld, worse = dNew > dOld;
      if (paid) paidNew++;
      if (better) reconnected++;
      if (worse) deeper++;
      // paid outranks better outranks worse: a customer who paid for the first time is
      // that, whatever their offline count did in the same week.
      if (paid) put('paid', imei, c, dOld, dNew, true);
      else if (better) put('better', imei, c, dOld, dNew, false);
      else if (worse) put('worse', imei, c, dOld, dNew, false);
    }
    for (const [imei, o] of oldM) {
      if (curM.has(imei)) continue;
      off++;
      // No `now` to report: they are not on today's deck at all, which is the whole fact.
      put('left', imei, o, num(o.days_offline), null, false);
    }
    /* Sorted so that whichever slice is on screen opens on its most urgent row: the ones
       who came back furthest, and the ones who sank deepest. */
    const RANK = { paid: 0, better: 1, worse: 2, left: 3 };
    rows.sort((a, b) => (RANK[a.kind] - RANK[b.kind])
      || Math.abs(num(b.was) - num(b.now)) - Math.abs(num(a.was) - num(a.now)));
    /* Capped, and the cap is REPORTED. A truncated list that says nothing reads as a short
       list, and on this pane that would mean "only nine people slipped" when it was ninety. */
    const CAP = 800;
    return { ok: true, latest, prev,
      counts: { compared: [...curM.keys()].filter(k => oldM.has(k)).length,
        paidNew, reconnected, deeper, leftList: off },
      kpi: await kpiOf(cur),
      fence: allow ? allow.info : null,
      notListed: Math.max(0, rows.length - CAP),
      rows: rows.slice(0, CAP) };
  },

  /** THE CUSTOMERS BOOK, split the way Hoop reads it: today's deck inside the 45-day
      window, today's deck beyond it (Hoop's burden has lapsed), and yesterday's (jana).
      The AGENT rides on every row -- who sold the phone is who to lean on, the same
      slot the guarantor held in Hope.
      Budget: 2 tiny indexed date lookups + 1 deck read + 1 prev-day snapshot read +
      1 register read (six columns, with a pre-migration fallback) + 1 bounded
      hoop_agents read (agent phones), all team-scoped; FU vocabulary is 1 keyed read. */
  async customers(db, user) {
    requireNav(user, 'customers');
    const today = todayKey();
    const d1 = await db.from('followup_status').select('deck_date').not('deck_date', 'is', null)
      .order('deck_date', { ascending: false }).limit(1);
    if (d1.error) throw new Error(d1.error.message);
    const deckDate = d1.data && d1.data[0] ? String(d1.data[0].deck_date).slice(0, 10) : null;
    let prevDate = null;
    if (deckDate) {
      const d2 = await db.from('watu_snapshots').select('snapshot_date').lt('snapshot_date', deckDate)
        .order('snapshot_date', { ascending: false }).limit(1);
      prevDate = d2.data && d2.data[0] ? String(d2.data[0].snapshot_date).slice(0, 10) : null;
    }
    let [deck, prev, agents, hoopAgents, fu, allow] = await Promise.all([
      // deck_date rides along so the deal's per-deck shuffle keys on the DECK's date --
      // Wateja must name the same holders the handsets show, stale deck included.
      deckDate ? fetchAll(() => scopeQ(user, db.from('followup_status')
        .select('imei, client_name, contact, team, model, price, disbursed_date, days_offline, locked4, locked7, has_ever_paid, fu_status, comment_by, deck_date')
        .eq('deck_date', deckDate))) : [],
      prevDate ? fetchAll(() => scopeQ(user, db.from('watu_snapshots')
        .select('imei, client_name, client_mobile, team, model, price, disbursed_date, days_offline, locked4, locked7, has_ever_paid, agent, created_at')
        .eq('snapshot_date', prevDate))) : [],
      // Guarantor + branch arrived with the offline queue; before the migration the
      // whole select is refused for them, so fall back to the old three columns.
      fetchAll(() => scopeQ(user, db.from('watu_loans')
        .select('imei, agent, team, branch, guarantor_name, guarantor_phone')))
        .catch(() => fetchAll(() => scopeQ(user, db.from('watu_loans').select('imei, agent, team')))),
      // The SHARED agent index: Sipho's register plus the sales report's payout
      // numbers, token-sorted names -- the same phones the app's card resolves.
      agentIndex(db, Date.now()),
      fuStatusConfig(db),
      creditAllow(db, user),
    ]);
    // creditAllow, ON TOP OF the team scope: AGENT/RSM/TEAM LEADER see leo45/leo45plus/jana
    // narrowed to their own pivot -- "each should only see their data", extended from stock
    // to the customer book this pane is built from.
    if (allow) { deck = deck.filter(r => allow(r.imei)); prev = prev.filter(r => allow(r.imei)); }
    const regOf = {};
    agents.forEach(r => { regOf[r.imei] = r; });
    const agPhone = hoopAgents.phoneByName || {};
    /* THE SAME STRATIFIED DEAL THE PHONES RUN, shown to the office -- so Wateja names
       who is chasing whom exactly as the handsets see it, tab-equal cuts included, and
       re-deals itself the moment a credit user is added or switched off. One extra
       bounded call_users read. */
    const rosterAll = await rosterFull(db);
    const dealt = dealMap(deck, rosterAll.ids, today);
    const holdsOf = {};
    for (const k of Object.keys(dealt)) holdsOf[k] = rosterAll.names[dealt[k]] || '';
    const mk = (r, contactKey, refDay) => {
      const reg = regOf[r.imei] || {};
      const agent = r.agent !== undefined ? (r.agent || '') : (reg.agent || '');
      return {
        imei: r.imei, name: r.client_name || '', phone: r[contactKey] || '',
        team: r.team || '', branch: reg.branch || '',
        model: r.model || '', price: num(r.price),
        agent, agentPhone: agent ? (agPhone[nameKey(agent)] || '') : '',
        gName: reg.guarantor_name || '', gPhone: reg.guarantor_phone || '',
        heldBy: holdsOf[String(r.imei)] || '',
        daysOff: r.days_offline == null ? null : num(r.days_offline),
        locked7: r.locked7 === true, locked4: r.locked4 === true, paid: r.has_ever_paid === true,
        fu: r.fu_status || '', lifeDay: lifeDayOf(r.disbursed_date, refDay),
        inWindow: (() => { const l = lifeDayOf(r.disbursed_date, refDay); return l != null && l <= WINDOW_DAYS; })(),
      };
    };
    // jana: a same-date re-upload appends, so the newest row per IMEI within the day wins.
    const seen = new Map();
    prev.forEach(r => {
      const had = seen.get(r.imei);
      if (!had || String(r.created_at) > String(had.created_at)) seen.set(r.imei, r);
    });
    const jana = [...seen.values()].map(r => mk(r, 'client_mobile', prevDate));
    const leo = deck.map(r => mk(r, 'contact', today));
    // WINDOW_DAYS, not 45: the 2-day calendar grace (months vary) keeps every customer
    // Watu still counts -- "i have 49 and they had 52" must never happen again.
    const inWindow = leo.filter(r => r.inWindow);
    const beyond = leo.filter(r => !r.inWindow);
    const bySunk = (a, b) => num(b.daysOff) - num(a.daysOff);
    inWindow.sort(bySunk); beyond.sort(bySunk); jana.sort(bySunk);
    return { ok: true, deckDate, prevDate, leo45: inWindow, leo45plus: beyond, jana,
      fence: allow ? allow.info : null, ...fu };
  },

  /** EVERYONE COMMENTS. Any signed-in portal user except a view-only code can log a
      follow-up on any customer inside their team scope -- same three writes as the
      phone's addComment, actor = the access code's name. */
  async portalAddComment(db, user, args) {
    requireWrite(user);
    const a = args || {};
    const ref = String(a.imei || '').trim();
    if (!ref) bad('IMEI is required.');
    if (user.teams && a.team && !user.teams.some(t => K(t) === K(a.team))) {
      // Not 400: nothing is wrong with what they typed -- they are simply not allowed it.
      const e = new Error('Mteja huyu yuko nje ya timu zako. / That customer is outside your teams.');
      e.status = 403; throw e;
    }
    if (!a.fu && !String(a.comment || '').trim()) bad('Chagua hali au andika maoni. / Pick a status or write a comment.');
    const now = new Date().toISOString();
    const { error: sErr } = await db.from('followup_status')
      .upsert({ imei: ref, team: a.team ? K(a.team) : null, client_name: a.name || null },
        { onConflict: 'imei', ignoreDuplicates: true });
    if (sErr) throw new Error(sErr.message);
    const { error: cErr } = await db.from('followup_comments').insert({
      imei: ref, team: a.team ? K(a.team) : null, client_name: a.name || null,
      comment: a.comment || null, fu_status: a.fu || null,
      promise_date: a.promiseDate || null, promise_amt: a.promiseAmt || null,
      created_by: user.name, created_at: now });
    if (cErr) throw new Error(cErr.message);
    const { error: uErr } = await db.from('followup_status').update({
      fu_status: a.fu || null, promise_date: a.promiseDate || null, promise_amt: a.promiseAmt || null,
      last_comment: a.comment || null, comment_by: user.name, comment_at: now, updated_at: now,
    }).eq('imei', ref);
    if (uErr) throw new Error(uErr.message);
    /* THE NEW ROW RIDES BACK ON THE WRITE. The drawer used to follow this with its own
       srv('customerComments') just to learn the one row it had itself just inserted --
       exactly the shape customerComments already returns per item, so the client can
       prepend it to the history it is already holding instead of asking the server to
       read the whole list back. */
    return { ok: true, imei: ref, savedAt: now,
      comment: a.comment || null, fu_status: a.fu || null, promise_date: a.promiseDate || null,
      created_by: user.name, created_at: now };
  },

  async customerComments(db, user, args) {
    const ref = String((args && args.imei) || '').trim();
    if (!ref) throw new Error('IMEI is required.');
    const { data, error } = await db.from('followup_comments')
      .select('comment, fu_status, promise_date, created_by, created_at')
      .eq('imei', ref).order('created_at', { ascending: false }).limit(100);
    if (error) throw new Error(error.message);
    return { ok: true, items: data || [] };
  },

  /* ============ MAUZO: the fraud audit and the agent scorecards (phase 2) ============
     The owner's loop: general duty's sales book diffed against Watu's records finds
     the sale nobody financed; Sipho's register names who answers for it; the daily
     follow-up files say how each agent's customers BEHAVE. */

  /** Every general-duty sale in the window, judged: OK (IMEI in the Watu register),
      DRIFT (in Watu but under a different agent than the commission claims), PENDING
      (not in Watu yet, but too fresh to accuse -- a loan can land a day late), BULK
      (not in Watu, and the buyer phone bought 3+ -- a cash/bulk sale to label, not
      accuse), HAKUNA WATU (not in Watu, old enough to answer for). Every flagged row
      resolves its seller against hoop_agents by payout phone.
      Budget: 3 parallel bounded reads -- sales by date range, the register
      (imei+agent+agent_id only, the whole portfolio, paged), agents (~1k rows). */
  async salesAudit(db, user, args) {
    requireNav(user, 'fraud');
    const a = args || {};
    const today = todayKey();
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(a.to || '')) ? a.to : today;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(a.from || '')) ? a.from : dayShift(today, -30);
    let [sales, reg, agents, allow] = await Promise.all([
      fetchAll(() => db.from('hoop_sales')
        .select('sale_key, sale_date, receipt_number, client_name, client_phone, imei, model, price, agent, commission_agent, commission_phone')
        .gte('sale_date', from).lte('sale_date', to)),
      fetchAll(() => db.from('watu_loans').select('imei, agent, agent_id')),
      fetchAll(() => db.from('hoop_agents').select('phone, name, national_id, kin_name, kin_phone, role, branch')),
      creditAllow(db, user),
    ]);
    // creditAllow: an AGENT/RSM/TEAM LEADER holding this desk audits their own pivot only.
    if (allow) sales = sales.filter(s => allow.byName(s.commission_agent || s.agent));
    const regBy = new Map(reg.map(r => [String(r.imei), r]));
    const agBy = new Map(agents.map(r => [pnorm(r.phone), r]));
    const freshLine = dayShift(today, -2);          // sale younger than this: too fresh to accuse
    const words = s => new Set(String(s || '').toUpperCase().split(/\s+/).filter(Boolean));
    const overlap = (x, y) => { for (const w of words(x)) if (words(y).has(w)) return true; return false; };
    const notInWatu = sales.filter(s => !regBy.has(String(s.imei)));
    const buyerCount = {};
    notInWatu.forEach(s => { const k = pnorm(s.client_phone); if (k) buyerCount[k] = (buyerCount[k] || 0) + 1; });
    const rows = sales.map(s => {
      const w = regBy.get(String(s.imei)) || null;
      let status;
      if (w) status = (s.commission_agent && w.agent && !overlap(s.commission_agent, w.agent)) ? 'DRIFT' : 'OK';
      else if ((buyerCount[pnorm(s.client_phone)] || 0) >= 3) status = 'BULK';
      else if (String(s.sale_date) >= freshLine) status = 'PENDING';
      else status = 'HAKUNA_WATU';
      const reg2 = agBy.get(pnorm(s.commission_phone)) || null;
      return { saleKey: s.sale_key, date: s.sale_date, receipt: s.receipt_number || '',
        client: s.client_name || '', phone: s.client_phone || '', imei: s.imei,
        model: s.model || '', price: num(s.price), seller: s.commission_agent || s.agent || '',
        sellerPhone: s.commission_phone || '', watuAgent: w ? (w.agent || '') : null,
        watuAgentId: w ? (w.agent_id || '') : null, status,
        reg: reg2 ? { name: reg2.name, nid: reg2.national_id || '', kin: reg2.kin_name || '',
          kinPhone: reg2.kin_phone || '', role: reg2.role || '', branch: reg2.branch || '' } : null };
    });
    const RANK = { HAKUNA_WATU: 0, DRIFT: 1, BULK: 2, PENDING: 3, OK: 4 };
    rows.sort((x, y) => (RANK[x.status] - RANK[y.status]) || (x.date < y.date ? 1 : -1));
    const count = k => rows.filter(r => r.status === k).length;
    return { ok: true, from, to,
      counts: { total: rows.length, ok: count('OK'), drift: count('DRIFT'),
        pending: count('PENDING'), bulk: count('BULK'), candidates: count('HAKUNA_WATU') },
      fence: allow ? allow.info : null,
      rows: rows.slice(0, 500) };
  },

  /** Two scoreboards, deliberately NOT merged -- the identities live in different
      systems and a fuzzy merge would lie. WATU side (keyed on Watu's own Agent ID):
      how each agent's customers behave -- % ever paid, % locked, days offline, past-45
      count. SALES side (keyed on normalized payout phone): sales counted per
      commission earner, with the hoop_agents identity attached.
      Budget: 3 parallel bounded reads -- register (scoped), sales by range, agents. */
  async agentScore(db, user, args) {
    requireNav(user, 'scorecards');
    const a = args || {};
    const today = todayKey();
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(a.to || '')) ? a.to : today;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(a.from || '')) ? a.from : dayShift(today, -90);
    let [reg, sales, agents, allow] = await Promise.all([
      // BRANCH, not the deck's shop-derived team: "Kinondoni" is a company location, and
      // the real branch rides the offline queue. Pre-migration databases fall back.
      /* `price` rides along because the deck is now what the SALES half counts too (see
         below): reading the loan book without it would have made every amount silently zero,
         which is the kind of nothing that looks like an answer. */
      fetchAll(() => scopeQ(user, db.from('watu_loans')
        .select('imei, agent, agent_id, team, branch, price, has_ever_paid, locked4, locked7, days_offline, disbursed_date')))
        .catch(() => fetchAll(() => scopeQ(user, db.from('watu_loans')
          .select('imei, agent, agent_id, team, price, has_ever_paid, locked4, locked7, days_offline, disbursed_date')))),
      fetchAll(() => db.from('hoop_sales')
        .select('commission_agent, commission_phone, sale_date, price')
        .gte('sale_date', from).lte('sale_date', to)),
      fetchAll(() => db.from('hoop_agents').select('phone, name, role, branch, kin_name, kin_phone')),
      creditAllow(db, user),
    ]);
    // creditAllow, ON TOP OF the team scope: an AGENT/RSM/TEAM LEADER's scorecard is
    // their own pivot's, on both the Watu side and the shop-sales side.
    if (allow) { reg = reg.filter(r => allow.byName(r.agent)); sales = sales.filter(s => allow.byName(s.commission_agent)); }
    // The agent's OWN location is what Sipho's register says (token-sorted match, so a
    // name written in either order still finds them); their customers' branches are the
    // fallback and the second line of the story.
    const regByName = new Map(agents.filter(a => a.name).map(a => [nameKey(a.name), a]));
    const byAgent = new Map();
    for (const r of reg) {
      const key = String(r.agent_id || K(r.agent) || '?');
      let g = byAgent.get(key);
      if (!g) { g = { agent: r.agent || '', agentId: r.agent_id || '', teams: new Set(),
        customers: 0, paid: 0, locked4: 0, locked7: 0, offSum: 0, offN: 0, over45: 0 }; byAgent.set(key, g); }
      g.customers++;
      if (r.branch || r.team) g.teams.add(r.branch || r.team);
      if (r.has_ever_paid === true) g.paid++;
      if (r.locked4 === true) g.locked4++;
      if (r.locked7 === true) g.locked7++;
      if (r.days_offline != null) { g.offSum += num(r.days_offline); g.offN++; }
      const l = lifeDayOf(r.disbursed_date, today);
      if (l != null && l > 45) g.over45++;
    }
    const watuAgents = [...byAgent.values()].map(g => {
      const rg = regByName.get(nameKey(g.agent)) || null;
      const areas = [...g.teams].sort();
      return {
      agent: g.agent, agentId: g.agentId, teams: areas,
      // Their location: the register's branch first, else where their customers are.
      branch: (rg && rg.branch) || areas[0] || '',
      role: rg ? (rg.role || '') : '', phone: rg ? (rg.phone || '') : '',
      customers: g.customers,
      paidPct: g.customers ? g.paid / g.customers : null,
      locked4: g.locked4, locked7: g.locked7,
      locked7Pct: g.customers ? g.locked7 / g.customers : null,
      avgOff: g.offN ? Math.round(g.offSum / g.offN) : null,
      over45: g.over45,
    }; }).sort((x, y) => (y.locked7Pct || 0) - (x.locked7Pct || 0) || y.customers - x.customers);
    /* WHO SOLD IT IS THE DECK'S ANSWER, NOT THE SHOP'S.
       -----------------------------------------------------------------------------------
         "I said we trace sales in the watu deck uploaded by credits"

       This scoreboard used to count SALES out of hoop_sales -- the shop's own book, keyed on
       the payout phone it wrote against each receipt. That is who the shop intended to PAY,
       which is a different fact from who the deck says financed the phone, and the two drift.
       Everywhere else that matters already drives off the deck: targetsView measures against
       watu_loans, commBuild builds the sheet from watu_loans and treats a shop disagreement as
       a DISPUTE. The scorecard was the odd one out, so an agent could look busy here on
       receipts the loan book has never heard of.

       So the deck is the count, and the shop book stays as a CROSS-CHECK beside it rather
       than being dropped: a gap between the two is the most interesting number on the row,
       and losing it would trade one blind spot for another. Nothing is silently reconciled.

       Both books are bucketed on the REGISTER'S name for the person, so a payout phone and a
       deck spelling reach the same row -- the same resolution commBuild uses. */
    const agByPhone = new Map(agents.map(r => [pnorm(r.phone), r]));
    const regByNm = new Map(agents.filter(x => x.name).map(x => [nameKey(x.name), x]));
    /* ONE KEY FOR ONE HUMAN. A register hit wins, because it is the only spelling both books
       can be pulled onto; otherwise the name each book carries has to stand for itself. */
    const sellerKey = (name, phone) => {
      const byPhone = phone ? agByPhone.get(pnorm(phone)) : null;
      if (byPhone && byPhone.name) return nameKey(byPhone.name);
      return nameKey(name) || K(name) || '?';
    };
    const seller = (map, key, name, phone) => {
      let g = map.get(key);
      if (!g) {
        g = { names: {}, phone: phone || '', sales: 0, amount: 0, shopSales: 0, shopAmount: 0 };
        map.set(key, g);
      }
      if (!g.phone && phone) g.phone = phone;
      const n = String(name || '').trim();
      if (n) g.names[n] = (g.names[n] || 0) + 1;
      return g;
    };
    const bySeller = new Map();
    // THE DECK, over the same window the shop book is read for -- one read, filtered here.
    for (const r of reg) {
      const day = String(r.disbursed_date || '').slice(0, 10);
      if (!day || day < from || day > to) continue;
      const who = String(r.agent || '').trim();
      const g = seller(bySeller, sellerKey(who, ''), who || '(hakuna ajenti / no agent)', '');
      g.sales++; g.amount += num(r.price);
      if (!g.agentId && r.agent_id) g.agentId = r.agent_id;
    }
    // THE SHOP'S BOOK, beside it. A seller the shop credits and the deck does not is still a
    // row here -- being paid for phones the loan book has never seen is the whole question.
    for (const s of sales) {
      const g = seller(bySeller, sellerKey(s.commission_agent, s.commission_phone),
        s.commission_agent, s.commission_phone);
      g.shopSales++; g.shopAmount += num(s.price);
    }
    const sellers = [...bySeller.entries()].map(([key, g]) => {
      const reg2 = regByNm.get(key) || agByPhone.get(pnorm(g.phone)) || null;
      const name = (reg2 && reg2.name)
        || Object.entries(g.names).sort((x, y) => y[1] - x[1]).map(e => e[0])[0] || '';
      return { name, phone: g.phone, agentId: g.agentId || '',
        sales: g.sales, amount: g.amount,
        shopSales: g.shopSales, shopAmount: g.shopAmount,
        // Positive: the deck credits them with more than the shop did. Negative: the reverse.
        drift: g.sales - g.shopSales,
        // The row worth opening: the shop is paying somebody the loan book cannot account for.
        shopOnly: g.shopSales > 0 && g.sales === 0,
        reg: reg2 ? { name: reg2.name, role: reg2.role || '', branch: reg2.branch || '',
          kin: reg2.kin_name || '', kinPhone: reg2.kin_phone || '' } : null };
    }).sort((x, y) => y.sales - x.sales || y.shopSales - x.shopSales);
    return { ok: true, from, to,
      watuAgents: watuAgents.slice(0, 300), sellers: sellers.slice(0, 300),
      /* Said out loud on the pane, because a column headed "sales" that quietly changed
         meaning is worse than one that says which book it came from. */
      salesSource: 'watu_loans',
      fence: allow ? allow.info : null,
      totals: {
        deckSales: sellers.reduce((n, r) => n + r.sales, 0),
        shopSales: sellers.reduce((n, r) => n + r.shopSales, 0),
        shopOnly: sellers.filter(r => r.shopOnly).length,
        drifting: sellers.filter(r => r.drift !== 0).length,
      } };
  },

  /** STOO BY HOLDER -- Sipho's aged-stock report grouped per RSM / agent: pieces held,
      how old, and who they are in the register. The rows are the AGED subset SyscoPos
      reports (past its age limit), stamped as_of the day the report was read.
      Budget: 2 parallel bounded reads -- the aged table and the agents register. */
  async stockView(db, user) {
    requireNav(user, 'stock');
    const [all, agents] = await Promise.all([
      fetchAll(() => db.from('hoop_aged_stock').select('serial, agent, item, received, age_days, as_of')),
      fetchAll(() => db.from('hoop_agents').select('name, role, branch')),
    ]);
    // History is kept per report date now -- holdings are the NEWEST report only.
    let asOf = null;
    for (const r of all) if (r.as_of && (!asOf || String(r.as_of) > String(asOf))) asOf = String(r.as_of).slice(0, 10);
    const rows = all.filter(r => String(r.as_of).slice(0, 10) === asOf);
    const regBy = new Map(agents.filter(a => a.name).map(a => [nameKey(a.name), a]));
    const by = new Map();
    for (const r of rows) {
      const k = nameKey(r.agent) || '?';
      let g = by.get(k);
      if (!g) { g = { agent: r.agent || '—', pieces: 0, ageSum: 0, ageN: 0, maxAge: 0, items: {} }; by.set(k, g); }
      g.pieces++;
      if (r.age_days != null) {
        g.ageSum += num(r.age_days); g.ageN++;
        if (num(r.age_days) > g.maxAge) g.maxAge = num(r.age_days);
      }
      const it = String(r.item || '—');
      g.items[it] = (g.items[it] || 0) + 1;
    }
    const holders = [...by.entries()].map(([k, g]) => {
      const reg = regBy.get(k) || null;
      return { agent: g.agent, role: reg ? (reg.role || '') : '', branch: reg ? (reg.branch || '') : '',
        pieces: g.pieces, avgAge: g.ageN ? Math.round(g.ageSum / g.ageN) : null, maxAge: g.maxAge,
        items: Object.entries(g.items).sort((x, y) => y[1] - x[1]).slice(0, 4)
          .map(e => e[0] + ' ×' + e[1]).join(', ') };
    }).sort((x, y) => y.maxAge - x.maxAge || y.pieces - x.pieces);
    const serials = rows.map(r => ({ serial: r.serial, agent: r.agent || '', item: r.item || '',
      received: r.received ? String(r.received).slice(0, 10) : '', age: r.age_days == null ? null : num(r.age_days) }))
      .sort((x, y) => (y.age || 0) - (x.age || 0));
    /* BY ITEM, IMEI NUMBERS INCLUSIVE (the owner's shape for this report): every model
       with its piece count and ages, carrying its own serial list -- grouped over ALL
       rows of the newest report, so the counts stay true past any display cap. */
    const byItem = new Map();
    for (const r of rows) {
      const it = String(r.item || '—');
      let g = byItem.get(it);
      if (!g) { g = { item: it, pieces: 0, ageSum: 0, ageN: 0, maxAge: 0, serials: [] }; byItem.set(it, g); }
      g.pieces++;
      if (r.age_days != null) {
        g.ageSum += num(r.age_days); g.ageN++;
        if (num(r.age_days) > g.maxAge) g.maxAge = num(r.age_days);
      }
      g.serials.push({ serial: r.serial, agent: r.agent || '',
        received: r.received ? String(r.received).slice(0, 10) : '',
        age: r.age_days == null ? null : num(r.age_days) });
    }
    const items = [...byItem.values()].map(g => ({ item: g.item, pieces: g.pieces,
      avgAge: g.ageN ? Math.round(g.ageSum / g.ageN) : null, maxAge: g.maxAge,
      serials: g.serials.sort((x, y) => (y.age || 0) - (x.age || 0)).slice(0, 300) }))
      .sort((x, y) => y.pieces - x.pieces);
    return { ok: true, asOf, total: rows.length, holders, items, serials: serials.slice(0, 500) };
  },

  /** STOCK MOVEMENT -- what got away after every upload, on BOTH books, checkable by
      date. HOOP side: serials in report A missing from report B = left the store.
      WATU side: IMEIs new on list B = financed into Watu; IMEIs gone from A = left
      Watu's book. Defaults are the newest two dates of each source.
      Budget: 2 tiny ordered date lookups per source + 4 date-keyed bounded reads;
      the aged table's own dates come from the read it already makes. */
  /* =====================================================================================
     STOCK ACCOUNTABILITY -- what each holder is answerable for, and what cannot be
     accounted for at all.
     =====================================================================================
       "the stock is too large and hoop agents are stealing stock"

     A phone that leaves Sipho's stock report has exactly three honest destinations:

       SOLD        its IMEI turns up in hoop_sales -- the shop booked it
       KWA WATU    its IMEI turns up in the Watu register but NOT in our sales book --
                   financed without a sale record (salesAudit's own WATU-ONLY case; named
                   here as a separate column rather than folded into theft, because it is
                   a paperwork failure, not a missing phone)
       HAIJULIKANI it is in neither. The phone left the building and nothing anywhere says
                   where it went. THIS is the shrinkage line, and it is attributed to the
                   LAST HOLDER the stock report showed it with.

     Deliberately NOT called theft in the UI. A serial can leave a report for dull reasons
     (a swap, a warranty return, a mis-keyed serial), and a report that accuses people by
     name had better be one the numbers can carry. It says "unaccounted", names the holder,
     and lets a human ask -- which is what actually recovers a phone.

     PIVOTED FOUR WAYS, per the owner: company grand total, the STORE (Sipho), the RSMs,
     and the agents -- classified from hoop_agents.role, so a person who changes role
     changes pivot on their next report with nothing to rewire here.

     BOUNDED ON PURPOSE. Only the newest stock report and the one before it are read whole
     (stock-sized, not history-sized); the departures between them are then looked up by
     IMEI in sales and in the register with an `in` filter, so those two reads carry the
     handful that actually left rather than the whole book. If a single day's departures
     ever exceed the cap the answer SAYS so rather than quietly under-reporting a theft.

     Budget: 2 stock reads (newest + previous report), 2 keyed `in` reads bounded by the
     departure list, 1 bounded hoop_agents read. Memoised five minutes per report pair. */
  async stockAccount(db, user, args) {
    requireNav(user, 'stock');
    const a = args || {};
    const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
    const latestOf = async (before, inclusive) => {
      let q = db.from('hoop_aged_stock').select('as_of').not('as_of', 'is', null)
        .order('as_of', { ascending: false }).limit(1);
      if (before) q = inclusive ? q.lte('as_of', before) : q.lt('as_of', before);
      const { data } = await q;
      return data && data[0] ? String(data[0].as_of).slice(0, 10) : null;
    };
    /* asOf MEANS "AS THE BOOK STOOD THEN", NOT "the report filed exactly that day".

       The dashboard's week control hands this the last day of whatever week is on screen,
       and stock is counted whenever somebody uploads Sipho's report -- not on Sundays. Read
       literally, an asOf of 2026-08-30 asks for a report filed on the 30th, finds none, and
       the card comes back empty on a week where the stock book is perfectly well known.

       So a date given here resolves BACKWARD to the newest report at or before it, which is
       what "how did stock stand that week" actually means. A date earlier than any report
       at all still yields nothing, and should: there is no book to show yet. */
    const asked = day(a.asOf);
    const nowDate = asked ? await latestOf(asked, true) : await latestOf(null);
    const prevDate = nowDate ? await latestOf(nowDate) : null;
    /* Declared HERE, above the cache key, because the key has to include it: staleDays is
       both an input to the `stale` counts and a field echoed back for the screen to print.
       Left out of the key, a 5-minute-cached answer computed for one staleDays would be
       served to a caller that asked for another, carrying the wrong number into their tile. */
    const STALE_DAYS = num(a.staleDays) || 45;
    const ck = 'stockacct:' + nowDate + ':' + prevDate + ':' + STALE_DAYS + ':' + (user.teams ? user.teams.join(',') : 'ALL');
    const hit = trendCache.get(ck);
    if (hit && (Date.now() - hit.at) < 5 * 60000) return { ...hit.value, cached: true };

    const COLS = 'serial, agent, item, age_days, received, as_of';
    const [now, prev, agents] = await Promise.all([
      nowDate ? fetchAll(() => db.from('hoop_aged_stock').select(COLS).eq('as_of', nowDate)) : [],
      prevDate ? fetchAll(() => db.from('hoop_aged_stock').select(COLS).eq('as_of', prevDate)) : [],
      fetchAll(() => db.from('hoop_agents').select('name, role, branch')),
    ]);

    /* WHO HOLDS EACH SERIAL NOW, not merely whether anybody does.
       ==========================================================================
         "in hazijulikani there is some transfers sipho says the imei nos are in
          possession of other owners"

       A serial that moved from one holder to another was invisible here: it is still
       somewhere on the current report, so it never counted as a departure at all, and the
       holder who passed it on simply had their `held` drop by one with nothing to show for
       it. A transfer is not a loss and it is not nothing -- it is a handover, and the
       person who made it is exactly who you ask about it later.

       BE CLEAR ABOUT WHAT THIS DOES NOT FIX. hoop_aged_stock lists only phones PAST the age
       limit, and SyscoPos resets a phone's age when it changes hands, so a transferred
       handset can drop off the aged report entirely -- and that one still lands in
       `unaccounted`, because from this table it is indistinguishable from a phone that
       walked. Naming the transfers we CAN see does not make the rest of them visible; it
       just stops the ones we can see from being counted as missing. */
    const holderNow = new Map(now.map(r => [String(r.serial), r.agent || '']));
    const nowSet = new Set(holderNow.keys());
    const gone = prev.filter(r => !nowSet.has(String(r.serial)));
    const moved = prev.filter(r => nowSet.has(String(r.serial))
      && nameKey(holderNow.get(String(r.serial)) || '') !== nameKey(r.agent || ''));
    // NO SILENT CAP: if the departures outrun one keyed read, the answer says how many it
    // could not judge rather than reporting a smaller theft than actually happened.
    const LOOKUP_CAP = 400;
    const checking = gone.slice(0, LOOKUP_CAP);
    const notChecked = gone.length - checking.length;
    const ids = checking.map(r => String(r.serial));
    /* THE THIRD PLACE TO LOOK, and it is the stock table itself.
       ==========================================================================
         "just find for transferers if the 1st hazijulikani happens to be in hands
          of another agent/rsm"

       Comparing two reports answers "is it on the newest one" and nothing else. A
       phone can be perfectly well accounted for and still fail that: reports arrive
       per holder on different days, and SyscoPos resets a handset's age when it
       changes hands, so a transfer can be absent from the newest report while
       sitting plainly in the table under somebody else's name. Both looked exactly
       like theft.

       So before a serial is called missing we ask the WHOLE table about it, and there
       are two different things worth knowing:

         seen AFTER the report it departed from -> it did not leave stock at all.
           (Fires on a same-day re-upload or a backfilled report; the ordinary
           holder-to-holder handover is caught earlier, by `moved`, because that one
           is still on the newest report.)
         held at some point by SOMEBODY ELSE -> not proof of anything, and it does
           NOT clear the phone. It is a LEAD: the chase starts with a name and a date
           instead of with nothing, which is the whole ask.

       AND THE LIMIT, because this is the case Sipho actually hit: hoop_aged_stock
       lists only phones PAST the age limit, and SyscoPos resets a handset's age when
       it changes hands. A transfer can therefore drop off the aged report entirely,
       leaving no sighting anywhere to find. Nothing in this table can distinguish
       that from a phone that walked. A real fix needs the transfer recorded at the
       moment it happens -- see docs/DEVICE-LOCKING.md. */
    const [soldRows, watuRows, seenRows] = ids.length ? await Promise.all([
      fetchAll(() => db.from('hoop_sales').select('imei, sale_date, commission_agent').in('imei', ids)),
      fetchAll(() => db.from('watu_loans').select('imei').in('imei', ids)),
      fetchAll(() => db.from('hoop_aged_stock').select('serial, agent, as_of').in('serial', ids)),
    ]) : [[], [], []];
    const soldBy = new Map(soldRows.map(r => [String(r.imei), r]));
    const inWatu = new Set(watuRows.map(r => String(r.imei)));
    // Newest sighting per serial, across every report we hold...
    const lastSeen = new Map();
    for (const r of seenRows) {
      const k = String(r.serial), had = lastSeen.get(k);
      if (!had || String(r.as_of) > String(had.as_of)) lastSeen.set(k, r);
    }
    // ...and the newest sighting under a DIFFERENT name, which is the lead.
    const otherHands = new Map();
    for (const r of seenRows) {
      const k = String(r.serial);
      const charged = checking.find(x => String(x.serial) === k);
      if (!charged || nameKey(r.agent || '') === nameKey(charged.agent || '')) continue;
      const had = otherHands.get(k);
      if (!had || String(r.as_of) > String(had.as_of)) otherHands.set(k, r);
    }

    // Role decides the pivot; hoop_agents is the roster, matched on the same token-sorted
    // name key the rest of the system uses so spelling drift cannot split a person in two.
    const regBy = new Map(agents.filter(x => x.name).map(x => [nameKey(x.name), x]));
    /* THE ROLES AS THE REGISTER SPELLS THEM. This matched the literal word RSM, and the register
       Sipho's page produces says Regional_Manager, Team_Leader, Field_Officer and
       Country_Sales_Manager -- so on live data every manager fell into the agents pivot and the
       RSM pivot was empty, while the tests passed on a fixture that spelt it RSM. Found by the
       SOP review of 2026-09-08. The store is a holder NAME before it is a role: Sipho is not on
       the agents register at all, so the name is what identifies the store. A Country Sales
       Manager holding stock is a manager's custody, which the SOP charges as an RSM's. */
    const kindOf = (holder) => {
      const reg = regBy.get(nameKey(holder || ''));
      const role = K((reg && reg.role) || '');
      if (/STORE|GHALA|SIPHO/.test(K(holder || '')) || /STORE|GHALA/.test(role)) return 'store';
      if (/RSM|REGIONAL|COUNTRY_SALES/.test(role)) return 'rsm';
      return 'agent';
    };

    const by = new Map();
    const slot = (holder) => {
      const k = nameKey(holder || '') || '?';
      let g = by.get(k);
      if (!g) {
        const reg = regBy.get(k);
        g = { holder: holder || '—', kind: kindOf(holder),
          role: (reg && reg.role) || '', branch: (reg && reg.branch) || '',
          held: 0, stale: 0, maxAge: 0, gone: 0, sold: 0, watu: 0, unaccounted: 0, unaccountedList: [],
          moved: 0, movedList: [] };
        by.set(k, g);
      }
      return g;
    };
    for (const r of now) {
      const g = slot(r.agent);
      g.held++;
      const age = num(r.age_days);
      if (age > g.maxAge) g.maxAge = age;
      if (age >= STALE_DAYS) g.stale++;
    }
    // Charged to whoever HAD it, naming whoever has it now -- that is the useful direction:
    // the question is always "you had this, where did it go", and now the row answers.
    for (const r of moved) {
      const g = slot(r.agent);
      g.moved++;
      if (g.movedList.length < 50) {
        g.movedList.push({ serial: String(r.serial), item: r.item || '',
          to: holderNow.get(String(r.serial)) || '—', asOf: nowDate, same: false });
      }
    }
    for (const r of checking) {
      const g = slot(r.agent);
      const id = String(r.serial);
      const seen = lastSeen.get(id);
      /* SEEN SOMEWHERE NEWER THAN THE REPORT IT LEFT means it did not leave stock at all
         -- so it is not a departure, and it must not be counted as one. Checked before
         sold/Watu because "it is on a later report" is the plainest fact of the three. */
      if (seen && String(seen.as_of) > String(prevDate)) {
        g.moved++;
        if (g.movedList.length < 50) {
          g.movedList.push({ serial: id, item: r.item || '',
            to: seen.agent || '—', asOf: String(seen.as_of).slice(0, 10),
            // Same name = never actually handed on; it simply missed the newest report.
            same: nameKey(seen.agent || '') === nameKey(r.agent || '') });
        }
        continue;
      }
      g.gone++;
      if (soldBy.has(id)) g.sold++;
      else if (inWatu.has(id)) g.watu++;
      else {
        g.unaccounted++;
        if (g.unaccountedList.length < 50) {
          const other = otherHands.get(id);
          g.unaccountedList.push({ serial: id, item: r.item || '',
            age: r.age_days == null ? null : num(r.age_days),
            // A LEAD, NOT AN ACCUSATION. This phone is still unaccounted for; somebody
            // else simply held it at some point, and that is who to ask first.
            alsoHeldBy: other ? (other.agent || '') : null,
            alsoHeldOn: other ? String(other.as_of).slice(0, 10) : null });
        }
      }
    }
    const rows = [...by.values()].sort((x, y) => y.unaccounted - x.unaccounted || y.stale - x.stale || y.held - x.held);
    const sum = (list, f) => list.reduce((s, x) => s + x[f], 0);
    const totalsOf = list => ({ holders: list.length, held: sum(list, 'held'), stale: sum(list, 'stale'),
      gone: sum(list, 'gone'), sold: sum(list, 'sold'), watu: sum(list, 'watu'),
      moved: sum(list, 'moved'), unaccounted: sum(list, 'unaccounted') });
    const pick = k => rows.filter(r => r.kind === k);
    const value = {
      ok: true, asOf: nowDate, prevAsOf: prevDate, staleDays: STALE_DAYS,
      notChecked,
      company: { rows, totals: totalsOf(rows) },
      store: { rows: pick('store'), totals: totalsOf(pick('store')) },
      rsm: { rows: pick('rsm'), totals: totalsOf(pick('rsm')) },
      agent: { rows: pick('agent'), totals: totalsOf(pick('agent')) },
    };
    trendCache.set(ck, { at: Date.now(), value });
    return { ...value, cached: false };
  },

  /* =====================================================================================
     THE DEVICE REGISTRY -- the server half of phone locking.
     =====================================================================================
       "lets solve by building an app to install in those phones then"
       "and in our hoopcalls system we can get stats of those devices too"

     One row per phone we have taken control of, keyed by IMEI -- the one identifier every
     other book here already shares (Sipho's stock serial, the Watu register, the sales
     book, the officers' deck), so a device joins to everything we know with no new
     plumbing. That is what lets the accountability report turn an unaccounted IMEI into a
     lock command rather than just a name on a list.

     TWO DIFFERENT FACTS, KEPT APART ON PURPOSE:
       state     what the OFFICE has decided this phone should be (enrolled/locked/
                 released/lost)
       reported  what the PHONE last said about itself, at last_seen

     A phone ordered to lock that has not checked in yet is neither locked nor a failure --
     it is PENDING, and a screen that blurs those two cannot be trusted to chase anything.
     deviceList counts them separately for exactly that reason.

     THE ANDROID APP DOES NOT EXIST YET, and nothing here assumes it does: with an empty
     table every screen reads "hakuna kifaa bado" and the enrolment path still works, so
     the registry can be filled from the stock report while the app is still being written.

     Budget: one bounded read of `devices` (the enrolled fleet, not the whole register),
     plus one keyed read per write. No caching -- a lock screen that shows a stale state
     is the one thing this must never do. */
  async deviceList(db, user, args) {
    /* BOTH PANES SEE EVERY PHONE. A store keeper who cannot tell whether the handset in
       their hand is locked cannot do the one job they have. */
    requireAnyNav(user, ['devlock', 'devunlock']);
    const a = args || {};
    const want = String(a.state || '').trim();
    /* FIND ONE HANDSET, FAST.
       =====================================================================================
         "Add a search at unlocking before the Achia kwa wingi button. General duty need to
          unlock phones by application and finding a single phone in fast speed is hard, so
          if they search imei there it remains itself on the below list."

       IT HAS TO BE THE SERVER'S SEARCH, not the browser's. This pane holds the newest 500
       rows; the register is bigger than that and getting bigger. A filter over what is
       already on screen would answer "no such phone" about a handset that is sitting in the
       operator's hand, which is the one answer this box must never give.

       DIGITS ONLY, because an IMEI is digits. That means a paste of "IMEI: 3513 8833 4583
       295" finds the phone -- somebody reading off a handset screen or a sticker types what
       they see -- and it also means `%` and `_` can never reach the LIKE pattern, so the
       escaping question does not arise at all. */
    const find = String(a.q == null ? '' : a.q).replace(/\D/g, '');
    const pane = String(a.pane || '').trim();
    const CORE = 'imei, item, holder, state, state_reason, state_at, state_by, reported, '
      + 'last_seen, app_version, battery, android, sold_ref, customer, enrolled_at';
    const LOC = ', last_lat, last_lng, last_loc_acc, last_loc_at';
    // What the handset said about its reset protection (RUN-ME-2026-09-18-device-frp.sql).
    const FRP = ', frp';
    /* The shift order on the row (RUN-ME-2026-09-15-device-shift.sql). Read here for two reasons:
       so the row can SAY it is on its way to the other office rather than looking like a phone
       that is merely slow, and so a handover queued by a sale can be given its batch off the rows
       this pane has already fetched -- 0 further reads (completeHandovers below). */
    const SHIFT = ', shift_server, shift_batch, shift_at';
    const build = (cols) => {
      const qy = db.from('devices').select(cols);
      /* A SEARCH OUTRANKS THE STATE CHIP. The desk is holding ONE phone and wants THAT row.
         If the pane happened to be filtered to "tayari" and the handset is locked, an
         obedient search would report nothing found about a phone the operator can see. */
      if (find) return qy.ilike('imei', '%' + find + '%');
      /* A PHONE THAT HAS SHIFTED AWAY IS THE OTHER OFFICE'S NOW -- "should be seen in only
         hoop/hope". Its row stays (token and trail survive a shift back, see device-core.js
         shifted()) but it is off both panes and every count. A search by IMEI still finds
         it. `state_by.is.null` because NULL <> 'shift' is not true in SQL, and most rows
         have no state_by at all. */
      if (['enrolled', 'locked', 'released', 'lost'].includes(want)) return qy.eq('state', want);
      return qy;
    };
    /* BEFORE THE MIGRATION IS RUN, this table does not exist, and PostgREST answers with a
       relation-not-found that fetchAll turns into a throw -- which withApi reports as a 500.
       So every time somebody opened this pane on a deployment where the SQL had not been run
       yet, the system logged a server failure. It was documented as "reads as empty rather
       than erroring"; it did not, and this is what makes that true.

       An empty register and a register that is not there yet are still DIFFERENT facts, so
       `notReady` rides along and the screen says which one it is looking at. */
    /* THREE OPTIONAL COLUMN GROUPS, EACH FROM A MIGRATION THAT IS RUN BY HAND, so on any given
       day any of them may not be there. PostgREST refuses an entire select for one unknown
       column, so naming last_lat on a deployment whose migration has not been run would take
       the WHOLE Devices pane dark -- every phone, every state, every lock button -- over a
       feature nobody had asked for yet. The register without a map (or without the fence
       column, or without the shift order) is the register; the register without itself is an
       outage. So each group is dropped by name and the read is retried without it.

       THE COLUMN CHECK COMES BEFORE tableMissing(), because tableMissing() matches a missing
       COLUMN as well as a missing table (deliberately: for most callers both mean "run the
       migration"). Asked the other way round, a database with the devices table but no
       last_lat answered "the devices table has not been created yet" and offered the wrong
       migration. */
    const optional = [
      { cols: SHIFT, rx: /shift_server|shift_batch|shift_at/ },
      { cols: FRP, rx: /\bfrp\b/ },
      { cols: LOC, rx: /last_lat|last_lng|last_loc_acc|last_loc_at/ },
    ];
    let rows;
    let keep = optional.slice();
    for (;;) {
      try { rows = await fetchAll(() => build(CORE + keep.map(o => o.cols).join(''))); break; }
      catch (e) {
        const drop = keep.find(o => o.rx.test(String(e && e.message || '')));
        if (drop) { keep = keep.filter(o => o !== drop); continue; }
        if (tableMissing(e)) {
          return { ok: true, rows: [], total: 0, notReady: true,
            counts: { enrolled: 0, locked: 0, lockPending: 0, released: 0, lost: 0, neverSeen: 0, stale: 0, frpSet: 0, frpNot: 0 } };
        }
        throw e;
      }
    }
    /* A PHONE THAT HAS SHIFTED AWAY IS THE OTHER OFFICE'S NOW -- "should be seen in only
       hoop/hope". Its row stays (token and trail survive a shift back, see device-core.js
       shifted()) but it is off both panes and every count. A search by IMEI still finds it,
       because "where did that phone go" deserves an answer. Filtered here rather than in the
       query so the pre-migration path (no state_by column at all) is untouched. */
    if (!find) rows = rows.filter(r => !(String(r.state) === 'released' && String(r.state_by || '') === 'shift'));
    /* A HANDOVER QUEUED BY A SALE GETS ITS BATCH HERE, off the rows just read -- 0 further
       reads, and per partner office 1 outbound call + 2 writes only while something is queued
       or an old order's batch has expired (handover.js). Throttled to once a minute per instance,
       so a partner that is down or a secret that is not set costs this pane one short, bounded
       wait and a sentence -- never a hang. Reported back so the screen can say what happened. */
    /* ONLY FOR A CODE THAT COULD ORDER A SHIFT ITSELF (deviceShift's own gate). A read-only code
       sees everything and changes nothing; the Unlocking desk's search must not write shift
       orders under its name either. Everyone else still sees the queue and what it is waiting
       for. The order is written as the system's ('auto'), with the opener named in the reason. */
    const hasShift = keep.some(o => o.cols === SHIFT);
    /* Before the shift migration no order can be written or shown. Said on the bench's own
       strip (the migration by name), so "nothing sold to HOPE" and "nothing can move yet" do
       not look the same; the Unlocking desk, which cannot run it, is not nagged. */
    const handover = !hasShift ? { pending: 0, ordered: 0, renewed: 0, note: pane === 'lock' ? MIGRATION_NOTE : undefined }
      : !mayShift_(user) ? { pending: rows.filter(r => r.shift_server && !r.shift_batch).length, ordered: 0, renewed: 0,
        server: rows.find(r => r.shift_server && !r.shift_batch)?.shift_server || null }
        : await completeHandovers(db, user.name, { rows, openedBy: user.name });
    /* The rows in hand were read BEFORE the batch was written; say on screen what is true now. */
    if (handover.imeis && handover.imeis.length) {
      const got = new Set(handover.imeis);
      for (const r of rows) if (got.has(String(r.imei))) { r.shift_batch = r.shift_batch || 'ordered'; r.shift_at = new Date().toISOString(); }
    }
    const now = Date.now();
    const HOURS = 36 * 3600 * 1000;      // silent longer than this and it is worth asking why
    const out = rows.map(r => {
      const seen = r.last_seen ? Date.parse(r.last_seen) : null;
      // Has a released phone heard it? One rule, in device-core.js -- see releaseHearing.
      const rel = releaseHearing(r);
      return { ...r,
        neverSeen: !seen,
        silentHours: seen ? Math.round((now - seen) / 3600000) : null,
        /* MINUTES, BECAUSE HOURS CANNOT ANSWER THE QUESTION ANY MORE.
           -------------------------------------------------------------------------------
           "0h" is a rounded hour: it means "sometime in the last half hour", which was fine
           when the beat was every fifteen minutes and is useless now that it is every
           minute. Asked to diagnose a phone that had been ordered to unlock four minutes
           ago, the register said "0h" -- and that is compatible with a handset beating
           seconds ago AND with one that has not spoken since before the order was given.
           Two completely different faults behind one number.

           So the age is carried in minutes and the screen picks the unit. */
        silentMins: seen ? Math.max(0, Math.round((now - seen) / 60000)) : null,
        /* AND THE MOMENT ITSELF, as epoch milliseconds.
             "you said you'll 00:00:00 for last pinged so as we see actual time"

           An age cannot put two events in order. A beat "4 dk" old beside an order "4 dk"
           old could have happened either way round, and which way round it was IS the
           diagnosis: a phone that spoke after the order and stayed locked is a fault; one
           that has not spoken since is simply asleep. The clock settles it in one glance.

           A NUMBER, deliberately, not the timestamp text. A zone-less string is read as
           local by the browser and as UTC by this server -- the same row would be three
           hours out in Dar es Salaam, on the one column whose whole job is to say when. */
        seenAt: seen || null,
        stale: !seen || (now - seen) > HOURS,
        // The honest three-way reading of a lock order, never collapsed into a boolean.
        lockState: r.state !== 'locked' ? null
          : (r.reported === 'locked' ? 'confirmed' : 'pending'),
        /* AND THE SAME HONESTY FOR A RELEASE. Achia ORDERED is not Achia HEARD: until a
           check-in of the phone's own arrives after the order, the handset has not been told,
           and a row that reads plain "imeachiwa" sends nobody to find out why a customer is
           still holding a locked phone. `pending` = it has checked in before, but not since
           the release; `heard` = a check-in arrived after it and was answered; null = no
           reading (not a release, shifted away, or a phone that has never spoken at all).
           releaseHeardAt is that check-in's moment -- the latest one -- epoch ms like seenAt.
           Nothing here says the phone then LET GO; a row cannot know that. See releaseHearing. */
        releaseState: rel ? rel.state : null,
        releaseHeardAt: rel ? rel.heardAt : null,
        /* WHAT WAS LAST ORDERED, AND HOW LONG AGO.
           ---------------------------------------------------------------------------------
             "simu inasema = locked but i just unlocked - maybe we add column for last action
              too that says wether lock, unlock or achia to know what i lastly commited"

           The table already held this and never said it out loud. `state` is the standing
           intent, so an unlock leaves it reading "tayari" -- true, and nothing like the
           sentence "I unlocked this two minutes ago". Beside a stale "Simu inasema: locked"
           that is genuinely unreadable: two columns, neither of them the action just taken.

           So the ORDER is named as an order. With the age beside it, because the whole
           question behind this is "has the phone had time to hear me yet" -- an unlock given
           ten seconds ago and one given yesterday mean completely different things about a
           handset still reporting locked. */
        lastOrder: r.state === 'locked' ? 'Funga' : r.state === 'released' ? 'Achia'
          : r.state === 'lost' ? 'Imepotea' : 'Fungua',
        orderAgeMins: r.state_at ? Math.max(0, Math.round((now - Date.parse(r.state_at)) / 60000)) : null,
        orderAt: r.state_at ? Date.parse(r.state_at) : null,     // same clock as seenAt, so the two compare
        orderBy: r.state_by || '',
        /* WHERE IT WAS, AND WHEN THAT WAS TRUE -- two facts, never one.
           ---------------------------------------------------------------------------------
             "am asked if the app could trap last sync with location coordinates"

           The handset reports the position the system already had rather than waking its GPS
           every minute, so the fix can be far older than the beat that carried it. Sending
           the coordinate without its age would let this column say a phone is somewhere it
           left days ago -- and somebody would drive there. locAt is what the screen shows
           beside the pin; locAcc is what stops a 2km cell-tower estimate reading as an
           address. */
        lat: r.last_lat == null ? null : Number(r.last_lat),
        lng: r.last_lng == null ? null : Number(r.last_lng),
        locAcc: r.last_loc_acc == null ? null : Number(r.last_loc_acc),
        locAt: r.last_loc_at ? Date.parse(r.last_loc_at) : null,
        // When this phone joined the register. Drives the "just enrolled" band below, and is
        // epoch ms like every other time on the wire -- never zone-less text.
        enrolledAt: r.enrolled_at ? Date.parse(r.enrolled_at) : null,
        /* ORDERED LOCKED, AND HAS NEVER ONCE SPOKEN.
           ---------------------------------------------------------------------------------
           This is the worst state a row can be in and it used to read as an ordinary pending
           lock. A pending lock means "told, waiting for it to confirm" -- a phone that will
           almost certainly report in within the quarter hour. THIS means the handset has
           never contacted us at all, in its entire life on the register, and a lock ordered
           against it was never heard by anything.

           It happens when provisioning half-succeeded: the register minted a token, and the
           broadcast that would have written that token INTO the phone bailed out -- most often
           because set-device-owner was refused for accounts on the handset. The office then
           has a row that says `locked` about a phone which is running YouTube.

           `enrol_token is not null` does NOT rule it out, and that is the trap: the token
           proves the SERVER has an identity for this IMEI, never that the phone received it. */
        lockedNeverSpoke: K(r.state) === 'LOCKED' && !r.last_seen,
        /* WHAT THE HANDSET SAID ABOUT ITS RESET PROTECTION -- see frpFor in device-core.js.
           Three answers the screen can act on: fenced (set:N), not fenced and it said why
           (unsupported / cleared / error), or it has never said (older APK, or the column is
           not there yet). Never collapsed to a boolean: "not fenced" and "unknown" send the
           bench to different places. */
        frp: String(r.frp || ''),
        frpState: /^set/.test(String(r.frp || '')) ? 'set' : String(r.frp || '') ? 'not' : '',
        /* ON ITS WAY TO THE OTHER OFFICE, said on the row. `shiftQueued` is a sale that has
           marked the phone HOPE's but no batch has been fetched yet; `shiftPending` is a full
           order the phone will act on at its next beat; `shiftedAway` is a phone that has gone
           (only ever seen under an IMEI search -- see the filter above). `shiftAppTooOld` is
           the one reason an order can sit for ever: a lock app that predates shift. */
        shiftQueued: !!r.shift_server && !r.shift_batch,
        shiftPending: !!r.shift_server && !!r.shift_batch,
        shiftTo: r.shift_server || null,
        shiftAt: r.shift_at ? Date.parse(r.shift_at) : null,
        shiftedAway: r.state === 'released' && String(r.state_by || '') === 'shift',
        shiftAppTooOld: !!r.shift_server && shiftAppTooOld(r.app_version),
        // Ordered, and it has beaten here well after the order without moving: a fault, not slowness.
        shiftStalled: shiftStalled(r, now),
      };
    }).sort((x, y) => {
      /* THE UNLOCKING DESK IS HOLDING A LOCKED PHONE THAT IS ALIVE, and wants THAT row.
         -----------------------------------------------------------------------------------
           "am not seeing that device at unlocking"

         The bench order below puts a written-off phone, then an unconfirmed lock, then
         SILENCE above a confirmed lock -- right for chasing problems, and exactly wrong for
         the desk, where a fleet of boxed stock (silent for weeks by design) outranks every
         live customer handset and the 500-row cut then drops the one phone the desk can
         actually act on. So the Unlocking pane asks for its own order: confirmed and beating
         first, newest beat first; then locks not yet confirmed; then the rest. */
      if (pane === 'unlock') {
        const live = d => (d.lockState === 'confirmed' && !d.stale) ? 0
          : d.state === 'locked' ? 1 : d.state === 'lost' ? 2 : 3;
        return live(x) - live(y) || (y.seenAt || 0) - (x.seenAt || 0)
          || String(x.imei).localeCompare(String(y.imei));
      }
      /* THE PHONES YOU JUST ADDED COME FIRST.
         -----------------------------------------------------------------------------------
           "all recent added imeis should be on top so that i dont hustle finding them"

         The ordering below is deliberate and stays: a written-off phone, then a lock nobody
         has confirmed, then silence -- problems before routine, so the register opens on what
         needs somebody. That is right for a fleet at rest and useless at the bench, where the
         phones that matter are the ones plugged in five minutes ago and the sort buries them
         among four hundred others by IMEI.

         So a band on top, and it is a BAND rather than a new sort: anything enrolled in the
         last day floats up, newest first, and everything else keeps the order it always had.
         A day because that is what a bench session is, and it matches the batch's own life --
         by tomorrow morning these are just phones and the fleet's own priorities take over
         again, with nothing to switch off and nothing to remember. */
      const justAdded = d => (d.enrolledAt && (now - d.enrolledAt) < FRESH_ENROL_MS) ? 0 : 1;
      const rank = d => (d.state === 'lost' ? 0 : d.state === 'locked' && d.lockState === 'pending' ? 1
        : d.stale ? 2 : d.state === 'locked' ? 3 : 4);
      const fx = justAdded(x), fy = justAdded(y);
      if (fx !== fy) return fx - fy;
      // Newest first WITHIN the fresh band; below it, the fleet's own order is untouched.
      if (fx === 0 && x.enrolledAt !== y.enrolledAt) return y.enrolledAt - x.enrolledAt;
      return rank(x) - rank(y) || String(x.imei).localeCompare(String(y.imei));
    });
    const count = f => out.filter(f).length;
    /* THE OTHER OFFICE'S ADDRESS, only for the pane that can order a shift -- the drawer used to
       carry it as a constant of its own, which is two definitions of one fact. Off the handover
       memo (60s), so it is not a trip on every open. */
    const shiftPartner = pane === 'lock' || a.shiftPartner ? ((await handoverConfig(db)).server || null) : null;
    return { ok: true, rows: out.slice(0, 500), total: out.length,
      shiftPartner, handover,
      // The lock build the published APK IS -- refreshed on every draw, so a tab left open
      // for days still names the file the bench command keeps correctly. See lockBuild().
      lockVer: lockBuild(),
      // False before RUN-ME-2026-09-15-device-shift.sql: no order can be written or shown yet.
      hasShift,
      /* WHAT WAS SEARCHED FOR, back on the wire. The box shows the digits the server actually
         used rather than what was typed, so "IMEI: 3513 8833" reads back as 35138833 and
         nobody wonders why the spaces stopped mattering. */
      q: find, searching: !!find,
      counts: {
        enrolled: count(r => r.state === 'enrolled'),
        locked: count(r => r.state === 'locked'),
        lockPending: count(r => r.lockState === 'pending'),
        released: count(r => r.state === 'released'),
        // Released by the office, and the phone has not checked in since to be told.
        releasePending: count(r => r.releaseState === 'pending'),
        lost: count(r => r.state === 'lost'),
        neverSeen: count(r => r.neverSeen),
        stale: count(r => r.stale && !r.neverSeen),
        // Fenced after a wipe, and told us so -- against the ones that said they are not.
        frpSet: count(r => r.frpState === 'set'),
        frpNot: count(r => r.frpState === 'not'),
        /* The alarm, counted separately from everything else because it is not a category of
           phone -- it is a category of MISTAKE, and one the office cannot see any other way. */
        lockedNeverSpoke: count(r => r.lockedNeverSpoke),
        // Sold to the other office and still here: waiting for a batch, or ordered and not yet gone.
        shiftQueued: count(r => r.shiftQueued),
        shiftPending: count(r => r.shiftPending),
      } };
  },

  /* THE HANDOVER, PRESSED RATHER THAN WAITED FOR.
     =====================================================================================
     The Devices panes and NEW STOCK already give every queued handover its batch on their
     own opens, throttled to once a minute; this is the same step without the throttle, for
     the person looking at "N zinasubiri" who does not want to wait for it. With `imeis` it
     also QUEUES those phones first -- checked against the sales book itself, never taken on
     the client's word, so a ticked row that was not sold to the partner is reported, not
     moved. Budget: 1 settings read (memoised) + (with imeis) 1 keyed hoop_sales read + the
     queue's update+insert + completeHandovers' own 1 bounded read, 1 outbound call and 2
     writes per partner office. */
  async deviceHandover(db, user, args) {
    requireWrite(user); requireNav(user, 'devlock');
    const a = args || {};
    const cfg = await handoverConfig(db);
    let queued = { queued: 0, imeis: [] };
    let notSold = 0;
    const list = a.imeis != null ? imeisOnly_(a.imeis) : [];
    if (list.length > 500) bad('IMEI nyingi mno kwa mara moja (kikomo 500). / Too many at once — 500 max.');
    let alreadyGone = 0, cameBack = 0;
    if (list.length) {
      if (!cfg.buyers.length) {
        bad('Uhamisho wa mauzo umezimwa (DEVICE_HANDOVER_BUYER = none). / Handover on sale is switched '
          + 'off (DEVICE_HANDOVER_BUYER is none); use Hamisha for a phone that should move anyway.');
      }
      /* The book and the register, both keyed: the LAST sale decides, a phone that already went
         is said to have gone, and one that came back from the partner after that sale stays. */
      const [sales, held] = await Promise.all([
        fetchAll(() => db.from('hoop_sales').select('imei, client_name, sale_date').in('imei', list)),
        fetchAll(() => db.from('devices').select('imei, state, state_by, enrolled_by, enrolled_at').in('imei', list)),
      ]);
      const rows = new Map(held.map(r => [String(r.imei), r]));
      const sold = partnerSalesIn(sales, cfg.buyers, rows);
      const soldAtAll = partnerSalesIn(sales, cfg.buyers);
      notSold = list.filter(i => !soldAtAll.has(i)).length;
      alreadyGone = list.filter(i => { const r = rows.get(i); return sold.has(i) && r && String(r.state) === 'released' && String(r.state_by || '') === 'shift'; }).length;
      cameBack = list.filter(i => soldAtAll.has(i) && !sold.has(i)).length;
      if (sold.size) queued = await queueHandover(db, sold, user.name, cfg, Date.now(), { arrivalsChecked: true });
    }
    const done = await completeHandovers(db, user.name, { force: true });
    const notes = [queued.note, done.note, cfg.note,
      alreadyGone ? alreadyGone + ' tayari zimehamishwa / already handed over' : '',
      cameBack ? cameBack + ' zilirudi kutoka ofisi nyingine baada ya mauzo hayo — tumia Hamisha ukitaka zirudi / came back from the other office after that sale; use Hamisha to send them again' : '',
    ].filter(Boolean);
    return { ok: true, server: cfg.server, buyers: cfg.buyers,
      queued: queued.queued, notSold, alreadyGone, cameBack, ordered: done.ordered, renewed: done.renewed,
      pending: done.pending, note: notes.join(' · ') || null };
  },

  /* ENROL -- take control of phones that are sitting in stock. Fed by IMEI, so the
     enrolment station can scan a box or paste a column straight out of Sipho's report;
     the stock report itself fills in model and holder where it knows them.
     Idempotent: re-enrolling a phone already on the registry is a no-op that reports
     itself, never a duplicate and never a silent state reset.
     Budget: 2 parallel bounded reads (devices, hoop_aged_stock, both .in()) + a bounded
     device_tokens read for IMEIs new to the register + up to 4 chunked writes (devices
     insert, device_events insert, a rejoin update, a revive update+insert) -- each only when
     that group of IMEIs is non-empty. Busts the stock-index memo (clearStockIndex) only when
     it actually inserted a device: a rejoin or revive touches no IMEI the memo did not
     already know existed. */
  async deviceEnrol(db, user, args) {
    /* PROVISIONING IS THE BENCH'S OWN WORK: the store keeper puts the app on the phone,
       so enrolling belongs with locking. */
    requireWrite(user); requireNav(user, 'devlock');
    const a = args || {};
    const list = imeisOnly_(a.imeis);
    if (!list.length) bad('Weka angalau IMEI moja. / At least one IMEI is required.');
    if (list.length > 500) bad('IMEI nyingi mno kwa mara moja (kikomo 500). / Too many at once — 500 max.');

    /* THE TOKEN OF AN IMEI WE ALREADY HOLD IS READ BACK, not replaced.
       -------------------------------------------------------------------------------------
         "achia and relock/re-enroll should repick same token used before if the imei exists"

       A handset keeps its credential through every state it can be in. Release does not
       touch it, and enrolling a known IMEI never minted a second one -- but it also handed
       the station NOTHING, so a phone being redone dropped out of the enrol flow and had to
       be chased through the Token drawer one at a time. On a bench doing twenty redos that
       is twenty detours, and the obvious shortcut is to delete the row and enrol it fresh,
       which mints a NEW token while the phone in your hand still holds the old one. That is
       precisely how a register and a handset stop agreeing.

       So a known IMEI comes back with the token it already has. Same phone, same identity,
       one command, nothing on the handset to change. */
    const [already, stock] = await Promise.all([
      fetchAll(() => db.from('devices').select('imei, enrol_token, state, enrolled_by, enrolled_at').in('imei', list))
        .catch(e => {
          // Pre-migration registries have no enrol_token; enrolling must still work.
          if (!/enrol_token/.test(String(e && e.message || ''))) throw e;
          return fetchAll(() => db.from('devices').select('imei, state, enrolled_by, enrolled_at').in('imei', list));
        }),
      fetchAll(() => db.from('hoop_aged_stock').select('serial, item, agent, as_of').in('serial', list)),
    ]);
    const have = new Set(already.map(r => String(r.imei)));
    const held = new Map(already.filter(r => r.enrol_token)
      .map(r => [String(r.imei), String(r.enrol_token)]));
    // Newest stock row per serial, so model/holder come from the latest count, not the first.
    const stockBy = new Map();
    for (const s of stock) {
      const k = String(s.serial), had = stockBy.get(k);
      if (!had || String(s.as_of) > String(had.as_of)) stockBy.set(k, s);
    }
    const fresh = list.filter(i => !have.has(i));
    /* AND AN IMEI THAT HAS BEEN HERE BEFORE GETS ITS OWN TOKEN BACK.
       -------------------------------------------------------------------------------------
         "then futa shouldnt lose token record"

       Deleting a row used to destroy the token with it, so re-enrolling the same handset
       minted a new identity while the phone in your hand still held the old one -- and that
       phone then answered every beat with a 403 and could be neither released nor reset.
       device_tokens remembers the string; this is where it comes back.

       Best effort: no table yet means no memory, and enrolment mints as it always did. */
    let remembered = new Map();
    if (fresh.length) {
      try {
        const past = await fetchAll(() => db.from('device_tokens')
          .select('imei, enrol_token').in('imei', fresh));
        remembered = new Map(past.filter(r => r.enrol_token)
          .map(r => [String(r.imei), String(r.enrol_token)]));
      } catch (ignored) { /* table not created yet */ }
    }
    const at = new Date().toISOString();
    /* 32 HEX, NO DASHES -- the one shape every register in this family mints, and the only one
       Shift.java's looksMinted() and both offices' deviceShift accept. This used to be the
       dashed form, which the column (uuid) takes just the same but a shift order coming the
       other way (HOPE -> HOOP, "and viceversa") was refused for as long as it stayed dashed. */
    const batch = randomUUID().replace(/-/g, '');
    /* Whether this batch can actually be claimed against. enrol_batch_at is what decides:
       without it the server cannot tell a batch issued minutes ago from one issued last month,
       and a bearer secret that never expires is not one worth handing out. */
    let batchReady = true;
    /* ONE TOKEN PER PHONE, minted here and nowhere else. This is the credential the handset
       will carry -- it has no access code and never will -- so it is generated at the only
       moment the phone is physically in our hands, and returned ONCE, to the station that
       is about to write it into that phone. It is never read back onto a list screen. */
    const token = () => randomUUID().replace(/-/g, '');
    // Its own token back if we have ever known one for this IMEI; a new one only for a phone
    // this register has genuinely never seen.
    const minted = new Map(fresh.map(imei => [imei, remembered.get(imei) || token()]));
    if (fresh.length) {
      const rows = fresh.map(imei => {
        const s = stockBy.get(imei);
        return { imei, enrolled_at: at, enrolled_by: user.name,
          enrol_batch: batch, enrol_batch_at: at,
          item: (s && s.item) || null, holder: (s && s.agent) || null,
          enrol_token: minted.get(imei),
          state: 'enrolled', state_by: user.name, state_at: at, updated_at: at };
      });
      // Pre-migration: a registry created before the phone half existed has no enrol_token,
      // and PostgREST refuses the whole insert for one unknown column. Enrol still works --
      // those phones simply cannot beat until the alter in RUN-ME-2026-08-24-devices.sql runs.
      let { error } = await db.from('devices').insert(rows);
      if (error && /enrol_batch_at/.test(String(error.message || ''))) {
        // Before RUN-ME-2026-08-31-enrol-batch.sql. Enrolling still works; only the
        // one-command hub claim is unavailable, and the drawer says so rather than offering a
        // command that would be refused by every handset.
        ({ error } = await db.from('devices').insert(
          rows.map(({ enrol_batch_at, ...rest }) => rest)));
        batchReady = false;
      }
      if (error && /enrol_token/.test(String(error.message || ''))) {
        minted.clear();
        ({ error } = await db.from('devices').insert(
          rows.map(({ enrol_token, enrol_batch_at, ...rest }) => rest)));
        batchReady = false;
      }
      if (error) throw new Error(error.message);
      const { error: eErr } = await db.from('device_events').insert(fresh.map(imei => ({
        imei, event: 'enrolled', from_state: null, to_state: 'enrolled', actor: user.name, at })));
      if (eErr) throw new Error(eErr.message);
    }
    /* A PHONE THE REGISTER ALREADY KNEW HAS TO JOIN THIS BATCH TOO. Its row is not
       re-inserted -- it keeps its own token, deliberately -- so without this it would still
       carry the enrol_batch of some previous session, and the hub command would refuse it.
       On the bench that reads as "this handset is broken" rather than "it was never in the
       batch you just made", which is the kind of confusion that sends somebody looking for a
       hardware fault. */
    const rejoin = list.filter(i => have.has(i));
    if (batchReady && rejoin.length) {
      const { error } = await db.from('devices')
        .update({ enrol_batch: batch, enrol_batch_at: at }).in('imei', rejoin);
      if (error && /enrol_batch_at/.test(String(error.message || ''))) batchReady = false;
      else if (error) throw new Error(error.message);
    }
    /* A PHONE COMING BACK FROM THE OTHER OFFICE (api/shift-batch.js enrols on their behalf as
       SHIFT:<office>) IS RECORDED AS ARRIVING NOW, and any order still on its row is wiped.
       Its enrolled_by/enrolled_at are what stop the sale that took it there from sending it
       straight back (handover.js, saleBeforeArrival); and a stale shift_server left over from
       a dev_shifted that never reached us would otherwise ride the phone's very first beat here
       and bounce it. One extra write, on the server-to-server path only -- never the bench. */
    const arriving = user.code === 'shift' ? rejoin : [];
    if (arriving.length) {
      const patch = { enrolled_by: user.name, enrolled_at: at, shift_server: null, shift_batch: null, shift_at: null, updated_at: at };
      let { error } = await db.from('devices').update(patch).in('imei', arriving);
      if (error && /shift_server|shift_batch|shift_at/.test(String(error.message || ''))) {
        const { shift_server, shift_batch, shift_at, ...rest } = patch;
        ({ error } = await db.from('devices').update(rest).in('imei', arriving));
      }
      if (error) throw new Error(error.message);
    }

    /* ACHIA, THEN ENROL IT AGAIN, AND FUNGA HAS TO JUST WORK.
       =====================================================================================
         "unlock should work as long as i have not achia.. if i achia and re-enloll the same
          phone pick its old imei so that funga works"

       The identity half of that was already solved, and by a migration: device_tokens
       remembers the string, so a handset that comes back gets the token it already carries
       instead of a second one. That part holds.

       What did not was the STATE. Achia leaves the row reading `released`, and re-enrolling
       only updated its batch -- so the row was still `released` afterwards, and Funga hit the
       released-and-silent refusal. The operator had just re-provisioned that phone by cable,
       which is the one honest reason the override exists, and was made to argue with a
       warning about it anyway. A confirmation you have to dismiss every single time is a
       confirmation nobody reads by the third phone.

       Enrolling a handset IS the statement that it is under our control again, so it is
       recorded as one.

       ONLY FROM `released`, AND THAT LIMIT IS THE WHOLE SAFETY OF THIS.
       -------------------------------------------------------------------------------------
       A LOCKED phone stays locked. Somebody's loan is in arrears and their handset is dark;
       if enrolment reset state generally, then plugging that phone in and running the same
       bench command anyone can copy would quietly free it -- a lock bypass with no decision
       behind it and nothing in the register to show one was made. `lost` stays `lost` for the
       same reason: writing a handset off is a judgement, and a cable is not an appeal.

       So: released -> enrolled, and nothing else moves. No migration -- every column here has
       existed since the register did. */
    const revive = already
      .filter(r => String(r.state) === 'released')
      .map(r => String(r.imei))
      .filter(i => list.includes(i));
    if (revive.length) {
      const { error } = await db.from('devices').update({
        state: 'enrolled', state_reason: null, state_by: user.name, state_at: at,
        // It is not released any more, and a released_at left behind on a row that is not
        // released is exactly what the stale check in deviceSetState reads.
        released_at: null, updated_at: at,
      }).in('imei', revive);
      if (error) throw new Error(error.message);
      /* It goes in the history like any other state change. "Why is this phone enrolled when
         I released it in March" is a real question, and the answer is a row, not a shrug. */
      const { error: eErr } = await db.from('device_events').insert(revive.map(imei => ({
        imei, event: 'enrolled', from_state: 'released', to_state: 'enrolled',
        reason: 'imesajiliwa upya / re-enrolled', actor: user.name, at })));
      if (eErr) throw new Error(eErr.message);
    }

    /* THE STOCK-INDEX MEMO'S `devices` READ IS A SET OF WHICH IMEIS EXIST -- and this is the
       one place that changes it (a `revive` is a state flip on a row already there, which the
       memo never cared about). Busted only when something was actually inserted: a rejoin- or
       revive-only call touches no imei the memo did not already know about. */
    if (fresh.length) clearStockIndex(db);

    /* SOLD TO THE OTHER OFFICE BEFORE IT WAS EVER ENROLLED HERE. The sales book can name a
       phone weeks before the bench gets to it (the owner's own example: sold 29 Aug, locked
       21 Sep). A sale that arrived first cannot queue a handover on a row that did not exist,
       so enrolment asks the book the other way round -- 1 keyed hoop_sales read -- and
       queues, then completes, so the phone's very first beat carries it to HOPE, locked if
       Funga was pressed first (the usual order at this bench). Never fails an enrolment: a
       handover that could not be written is a sentence in the answer, not a refused bench. */
    /* NEVER FOR THE OTHER OFFICE'S OWN CALL. api/shift-batch.js enrols here on HOPE's behalf when
       HOPE hands a phone BACK; the sales book still says HOPE bought it (that is how it got
       there), and running this block inside their request queued it, called HOPE from inside
       HOPE's call to us, and ordered the phone straight back -- it ended up released on both
       registers. The partner's synthetic user (code 'shift') gets an enrolment and nothing else. */
    let handover = null;
    if (user.code !== 'shift') {
      try {
        const cfg = await handoverConfig(db);
        if (cfg.buyers.length) {
          const sales = await fetchAll(() => db.from('hoop_sales').select('imei, client_name, sale_date').in('imei', list));
          const rowsBy = new Map(already.map(r => [String(r.imei), r]));
          const sold = partnerSalesIn(sales, cfg.buyers, rowsBy);
          if (sold.size) {
            const q = await queueHandover(db, sold, user.name, cfg, Date.now(), { arrivalsChecked: true });
            const done = q.queued ? await completeHandovers(db, user.name, { force: true }) : { ordered: 0, pending: 0 };
            handover = { sold: sold.size, queued: q.queued, ordered: done.ordered, pending: done.pending,
              server: cfg.server, note: q.note || done.note || null };
          } else if (cfg.note && partnerSalesIn(sales, cfg.buyers).size) {
            handover = { sold: 0, queued: 0, server: '', note: cfg.note };
          }
        }
      } catch (e) {
        handover = { error: String((e && e.message) || e) };
      }
    }

    return { ok: true, enrolled: fresh.length, alreadyOn: list.length - fresh.length, handover,
      unknownToStock: fresh.filter(i => !stockBy.has(i)).length,
      /* Said out loud on the screen, because it is a state change the operator did not
         explicitly ask for -- they asked to enrol. Silently un-releasing rows would be the
         right behaviour reported as nothing at all. */
      revived: revive.length,
      batch, batchReady,
      // The lock build the published APK IS, so the bench command can name the file it keeps.
      lockVer: lockBuild(),
      /* FOR THE PROVISIONING STATION ONLY, and in the order the operator typed the IMEIs so
         a paper list can be worked down without hunting. `fresh` says whether this is a new
         phone or one the register already knew: the command is identical either way, but an
         operator who sees "already on the register" and a token knows the handset kept its
         identity rather than quietly being given a new one. Empty when the token column is
         not there yet. */
      provision: list.map(imei => ({
        imei,
        token: minted.get(imei) || held.get(imei) || null,
        // "New" means a token this register has never issued for this IMEI. A row that was
        // deleted and re-enrolled is NOT new: it is the same phone, carrying the same
        // credential, and telling the operator otherwise is what sent them looking for a
        // problem that was not there.
        fresh: !have.has(imei) && !remembered.has(imei),
      })).filter(p => p.token) };
  },

  /* MOVING A HANDSET TO THE OTHER COMPANY, WITHOUT A FACTORY RESET.
     =====================================================================================
       "another button for shift so that hoop can shift a device to hope and viceversa
        saving re-enlorrment energy"

     One signed APK serves both companies. Achia calls clearDeviceOwnerApp, and Device Owner
     is refused while any account is signed in -- so a handset that has been in an agent's
     hand for months needs a FACTORY RESET just to change which office it answers to. Shift
     never lets go of ownership: the phone reads a server+batch on its own next beat, the
     same way a lock order already travels, and moves itself.

     THIS FUNCTION WRITES ONLY THE ORDER, not the move. beat() in device-core.js reads it
     back off the same row and hands it to the phone; Shift.java in the app does the rest,
     proving the handset to the new office with a batch rather than being handed a token
     directly -- see both files' own notes, and hope-pmo-v2's mirror of this function.

     WHY THE OPERATOR TYPES THE OTHER OFFICE'S ADDRESS AND A BATCH IT ALREADY MINTED, rather
     than this function reaching across automatically: these are two separate companies'
     deployments with no standing trust between their backends. The only channel this uses
     is the one that already exists and is already narrow -- the handset itself, proving its
     own IMEI against a batch, exactly like a bench enrolment.
     Budget: 1 bounded devices read (.in) + an optional cross-office HTTP call for the batch
     (no batch pasted) + up to 2 writes (devices update, device_events insert) when at least
     one IMEI is eligible. Not a stock-index buster: it writes shift_server/shift_batch/
     shift_at, never the row's existence. */
  async deviceShift(db, user, args) {
    requireWrite(user); requireNav(user, 'devlock');
    const a = args || {};
    const list = imeisOnly_(a.imeis);
    if (!list.length) bad('Weka angalau IMEI moja. / At least one IMEI is required.');
    if (list.length > 500) bad('IMEI nyingi mno kwa mara moja (kikomo 500). / Too many at once — 500 max.');

    let server = String(a.server || '').trim().replace(/\/+$/, '');
    if (!/^https:\/\/[^\s]+$/i.test(server)) {
      bad('Anwani ya ofisi nyingine lazima ianze na https:// . '
        + '/ The other office\'s address must start with https:// .');
    }
    let batch = String(a.batch || '').trim();
    /* NO BATCH PASTED: ASK THE OTHER OFFICE OURSELVES -- "hope><hoop needs no verification".
       With DEVICE_SHIFT_SECRET set to the SAME value on both deployments, HOPE's server hands
       back the batch its own Sajili simu would have minted, and nobody types a code. Not set:
       the client is told "need-batch" by name and falls back to the code-once path. */
    if (!batch) batch = await shiftBatchFromPartner_(server, list);
    if (!/^[0-9a-f]{32}$/i.test(batch)) {
      bad('Batch si sahihi — nakili moja kwa moja kutoka \'Sajili simu\' ya ofisi nyingine. '
        + '/ That batch does not look right — copy it straight from the other office\'s own '
        + '\'Sajili simu\' / Enrol drawer.');
    }

    const known = await fetchAll(() => db.from('devices').select('imei, state').in('imei', list));
    const have = new Map(known.map(r => [String(r.imei), r]));
    if (!have.size) bad('Simu hizi hazipo kwenye rejista. / None of those IMEIs are on the register.');
    /* A RELEASED PHONE HAS ALREADY LEFT -- BeatJob stops the moment achia takes, so nothing is
       listening to receive this order. Writing it anyway would sit unread for ever. */
    const released = [...have.values()].filter(r => String(r.state) === 'released').map(r => String(r.imei));
    const eligible = [...have.values()].filter(r => String(r.state) !== 'released').map(r => String(r.imei));

    const at = new Date().toISOString();
    if (eligible.length) {
      const { error } = await db.from('devices')
        .update({ shift_server: server, shift_batch: batch, shift_at: at, updated_at: at })
        .in('imei', eligible);
      if (error) throw new Error(error.message);
      await db.from('device_events').insert(eligible.map(imei => ({
        imei, event: 'shift-ordered',
        reason: 'kuhamishwa kwenda ' + server + ' / shift ordered to ' + server,
        actor: user.name, at })));
    }
    return { ok: true, ordered: eligible.length, alreadyReleased: released.length,
      unknown: list.filter(i => !have.has(i)).length, server };
  },

  /* SET STATE -- lock, unlock, release or write off. One door for every state change, so
     the event trail cannot be bypassed by whichever screen happens to call it.

     NO REASON IS REQUIRED to lock or write a phone off, on purpose. A typed-per-phone reason
     bought no more than the lock screen already says on its own: DEVICE_LOCK_MESSAGE names
     the company and a number to call, which is enough for the customer standing there.

     "DROP THE REASON FILLING AND ITS DATA SINCE THE MESSAGE IS ENOUGH" -- the second half of
     that took this further than a smaller fallback would have. There is no DEVICE_LOCK_REASON
     setting to fall back to any more, and no REASON line on the lock screen at all, ordered
     lock or write-off alike -- see LockActivity.java. A reason typed here still lands in
     state_reason and the portal's own history (deviceHistory), it just never travels onto
     glass a customer or an agent can read.
     Budget: 1 bounded devices read (.in) + up to 2 writes (devices update, device_events
     insert) when at least one IMEI actually changes state + nudge()'s own push, not a DB
     trip. Not a stock-index buster (postgres-war FIX 1): it changes devices.state on rows
     that already exist, never which IMEIs exist -- the memo's only fact about this table. */
  async deviceSetState(db, user, args) {
    requireWrite(user);
    const a = args || {};
    const to = String(a.state || '').trim();
    if (!Object.prototype.hasOwnProperty.call(DEVICE_STATE_NAV, to)) {
      throw new Error('Hali si sahihi. / Unknown device state: ' + to);
    }
    /* THE GATE IS ON THE TRANSITION, NOT ON THE PANE.
       -----------------------------------------------------------------------------------
       This is ONE door for all four state changes, so a pane that merely hides its unlock
       button is a suggestion rather than a rule -- curl does not read HTML, and the whole
       point of the split is that the store keeper cannot unlock somebody's handset. Which
       nav is required is decided by the state being ASKED FOR, which is also what makes
       re-locking work: a locker sending `locked` against a released phone is still asking
       to lock, and that is theirs to ask. */
    requireNav(user, DEVICE_STATE_NAV[to]);
    const reason = String(a.reason || '').trim();
    const list = [...new Set((Array.isArray(a.imeis) ? a.imeis : [a.imei || a.imeis])
      .map(x => String(x || '').trim()).filter(Boolean))];
    if (!list.length) bad('Weka IMEI. / An IMEI is required.');
    /* THE SAME CEILING ENROLMENT HAS, AND FOR THE SAME REASON.
       -----------------------------------------------------------------------------------
       Every IMEI in this list goes into an `in(...)` filter, which travels as a query string:
       past a few hundred the URL is refused by something between here and the database, and
       what comes back is a transport error rather than an answer about phones. A bulk release
       is now fed by a PASTE, so the list is no longer bounded by what fits on a screen -- a
       column dragged too far is a plausible accident, and the failure it causes should be a
       sentence about the limit rather than a stack trace about a URL.

       500 is deliberately the number deviceEnrol already uses: one ceiling to remember, and
       it is above the 500 rows deviceList can show, so tick-all on a full table still fits. */
    if (list.length > 500) {
      bad('IMEI nyingi mno kwa mara moja (kikomo 500). Gawa kwa makundi. '
        + '/ Too many at once — 500 max. Split the list into batches.');
    }

    const current = await fetchAll(() => db.from('devices')
      .select('imei, state, state_by, released_at, last_seen').in('imei', list));
    const known = new Map(current.map(r => [String(r.imei), r.state]));
    const missing = list.filter(i => !known.has(i));
    /* A PHONE THAT HAS GONE TO THE OTHER OFFICE IS NOT OURS TO ORDER ABOUT. Its row reads
       released with state_by 'shift' and the handset beats THERE now; writing a lock here would
       sit unread for ever and the bench would read the row as a phone being slow. Named in the
       answer, and refused outright when it is all that was asked for. */
    const shiftedAway = current.filter(r => String(r.state) === 'released' && String(r.state_by || '') === 'shift')
      .map(r => String(r.imei));
    const gone = new Set(shiftedAway);
    /* Refused outright only when EVERYTHING asked for has gone; a mix is answered with counts, so
       an unknown IMEI beside a shifted one is still reported as unknown rather than swallowed. */
    if (shiftedAway.length && shiftedAway.length === list.length) {
      bad('Simu hii imehamishwa kwenda ofisi nyingine — iagize kutoka kwenye rejista yao. '
        + '/ This phone was handed to the other office; lock, unlock or release it from that portal.');
    }

    /* FUNGA ON A PHONE ALREADY RELEASED IS USUALLY AN ORDER NOBODY WILL EVER HEAR.
       =====================================================================================
         "funga for already achia should refuse and say you cant funga achia, proceed anyway
          if you will install app"

       Achia tells the handset to unlock, drop the restrictions, step down as Device Owner
       and STOP CALLING HOME. A phone that did all four is gone: it has no reason to ask us
       anything ever again. Ordering Funga against that row writes a decision nobody will
       collect -- the register sits on "imeagizwa · bado" for ever and the office reads it as
       a phone that is being slow, rather than one that stopped listening days ago.

       BUT NOT EVERY RELEASED PHONE IS GONE, and a blanket refusal would be wrong in the case
       that matters most. Where the step-down was REFUSED -- Knox, a vendor build, anything
       -- the handset keeps beating precisely so the office can still reach it. Those are
       re-lockable from here with no cable at all, and refusing them would send somebody
       driving to a phone they could have locked from their desk.

       The register can tell the two apart without asking anybody: has this handset spoken
       SINCE it was released? If it has, it is still listening. If it has not, it is not.

       And the override exists because there is one honest reason to order a lock a phone
       cannot currently hear: you are about to put the app back on it by cable, and you want
       the standing order waiting when it wakes up. That is a deliberate act, so it takes a
       deliberate confirmation rather than being the default. */
    const stuck = to !== 'locked' || a.force === true ? [] : list.filter(i => {
      // A phone that shifted away is the other office's, not a released phone to re-lock by cable.
      if (known.get(i) !== 'released' || gone.has(i)) return false;
      const r = current.find(x => String(x.imei) === i);
      // Never heard from, or last heard from before we let it go: it is not listening.
      return !spokeSinceRelease(r);
    });
    /* THE REFUSAL IS ABOUT THE PHONES IT NAMES, AND ONLY THOSE.
       =====================================================================================
       This used to throw HERE, before touching anything -- so one released-and-silent
       handset among twenty ticked ones refused the whole order and locked NONE of them. The
       client then offered its confirmation and, correctly, retried only the phone the server
       had named. The other nineteen were never locked at all, and the toast that followed
       read "Zimebadilishwa: 1", which an operator reads as the job being done.

       Twenty customers' phones left open while the register says they are shut is the worst
       failure this pane has, and it hid behind a refusal that looks careful.

       Three separate comments in this codebase -- on the client, on this function, and on
       the test -- already describe the OTHER behaviour: "they were locked the first time".
       That is the design; this is it being implemented. The reachable phones go through, and
       the 409 that follows is a question about the ones that did not, carrying the count of
       what already happened so the operator is never told less than the truth. */
    const held = new Set(stuck);
    const changing = list.filter(i => !held.has(i) && !gone.has(i) && known.has(i) && known.get(i) !== to);
    const at = new Date().toISOString();
    let pushed = { sent: 0, failed: 0, stale: [] };
    if (changing.length) {
      const patch = { state: to, state_reason: reason || null, state_by: user.name,
        state_at: at, updated_at: at };
      if (to === 'released') patch.released_at = at;
      const { error } = await db.from('devices').update(patch).in('imei', changing);
      if (error) throw new Error(error.message);
      const { error: eErr } = await db.from('device_events').insert(changing.map(imei => ({
        imei, event: to === 'locked' ? 'lock' : to === 'released' ? 'release' : to === 'lost' ? 'lost' : 'unlock',
        from_state: known.get(imei), to_state: to, reason: reason || null, actor: user.name, at })));
      if (eErr) throw new Error(eErr.message);

      /* RING THE DOORBELL. The decision is already recorded above -- this only decides
         whether the handset finds out in a second or on its next beat.
         ---------------------------------------------------------------------------------
         Awaited rather than fired and forgotten, because the operator is watching the screen
         and a lock that is "sent" before it has actually been sent is the kind of half-truth
         this system keeps having to unlearn. It cannot fail the action: nudge() swallows
         everything, returns zeros when push is not configured, and the timed beat underneath
         is untouched either way. What it costs is a second on a bulk Funga; what it buys is
         the phones going dark while somebody is still looking at the tick boxes. */
      pushed = await nudge(db, changing);
    }

    /* NOW the question about the ones that were held back -- after the rest are done, so the
       confirmation the operator is about to answer is only ever about those. `changed` rides
       on the error because the screen must be able to say what already happened: a dialog
       that mentions one phone, on a click that just locked nineteen, is a dialog that
       misleads. Every stuck IMEI is named, not the first twenty: the client retries exactly
       what it is given, so a truncated list is a set of phones silently left unlocked. */
    if (stuck.length) {
      /* SAID AS WHAT THE ROW SHOWS, not as a verdict. This used to read "it is no longer
         listening" -- but a released phone that has not checked in since has not been TOLD
         yet: if our app is still on it, it is still managed and a lock would simply replace
         the release at its next check-in. It is only deaf if it was freed by cable, or the
         app is gone. The row cannot tell which, so the question names both. */
      const e = new Error('Simu hii iliachiwa na haijaongea na ofisi tangu hapo. Ikiwa bado ina '
        + 'app yetu, itafungwa itakapoongea tena; ikiwa ilitolewa kwa kebo au haina app, agizo '
        + 'halitasikika mpaka app irudishwe kwa kebo. Thibitisha ili agizo libaki likisubiri. '
        + '/ This phone was released and has not checked in since. If our app is still on it, '
        + 'the lock will replace the release at its next check-in; if it was freed by cable or '
        + 'the app is gone, the order sits unheard until it is re-provisioned by cable. Confirm '
        + 'to leave the order standing.');
      e.status = 409;
      e.code = 'RELEASED_NOT_LISTENING';
      e.imeis = stuck;
      e.changed = changing.length;
      throw e;
    }

    return { ok: true, changed: changing.length,
      alreadyThere: list.length - changing.length - missing.length - shiftedAway.length,
      shiftedAway: shiftedAway.length,
      notEnrolled: missing.length, notEnrolledList: missing.slice(0, 20),
      /* How many handsets were reached instantly, so the screen can say "3 zimeamshwa"
         rather than leaving somebody to guess whether the silence means anything. Zero is a
         perfectly ordinary answer: push may be unconfigured, or those phones may be off. */
      woken: pushed.sent };
  },

  /* ONE PHONE'S WHOLE STORY -- its current row and every state change ever ordered against
     it. This is what somebody opens when a customer is standing in front of them asking
     why their phone is locked.
     Budget: 2 parallel keyed reads (devices, device_events -- both .eq('imei', ...)). */
  async deviceHistory(db, user, args) {
    /* BOTH PANES SEE EVERY PHONE. A store keeper who cannot tell whether the handset in
       their hand is locked cannot do the one job they have. */
    requireAnyNav(user, ['devlock', 'devunlock']);
    const imei = String((args && args.imei) || '').trim();
    if (!imei) bad('IMEI inahitajika. / An IMEI is required.');
    /* Columns named rather than `*` for one reason: `*` would carry enrol_token onto this
       screen. The handset's credential is a secret and this is the screen most likely to be
       open with a stranger looking over the counter. */
    const [devRows, events] = await Promise.all([
      fetchAll(() => db.from('devices').select(
        'imei, item, holder, state, state_reason, state_by, state_at, reported, last_seen, '
        + 'app_version, battery, android, sold_ref, customer, released_at, reported_imei, '
        + 'enrolled_at, enrolled_by, enrol_batch, updated_at').eq('imei', imei)),
      fetchAll(() => db.from('device_events').select('*').eq('imei', imei).order('at', { ascending: false })),
    ]);
    /* THE CLOCK IN THIS PANEL MUST BE THE CLOCK IN THE ROW ABOVE IT.
       -------------------------------------------------------------------------------------
       `at` is a timestamptz and PostgREST hands it over as text in UTC. This panel used to
       print that text with the T knocked out, so every history line read three hours behind
       Dar es Salaam -- while the register row directly above it renders last_seen through
       clock(), which is fed epoch milliseconds and is therefore local. Two clocks, one
       screen, three hours apart, on the one panel you open to prove WHEN an order was given
       and when the handset confirmed it.

       So the number goes out instead of the text, exactly as seenAt and orderAt already do.
       `at` is left on the row untouched: it is what the audit-minded reader would quote, and
       removing a field to fix a rendering bug breaks callers to save nothing. */
    const out = events.slice(0, 100).map(e => ({ ...e, atMs: e.at ? Date.parse(e.at) : null }));
    return { ok: true, imei, device: devRows[0] || null, events: out, total: events.length };
  },

  /* THE TOKEN, HANDED BACK -- for one phone, on purpose, when it is re-flashed and has to
     be provisioned again. Enrolment shows a token once; a wiped handset needs it a second
     time, and the alternative (re-enrolling to mint a fresh one) would throw away that
     phone's whole history to solve a five-second problem.

     Treated as a WRITE even though it reads: it discloses a credential, so it takes the
     write permission and lands in the audit log with the IMEI attached. Nobody should be
     able to walk the fleet collecting tokens without that being visible afterwards.

     AND THERE IS NO "MINT A NEW ONE" BUTTON. THAT ABSENCE IS THE FEATURE.
     =====================================================================================
       "so the tokens should be autoupdated"
       "i fear to disturb tokens for unlocking and achia / we have stock at ground you know"

     He is right to be afraid, and the second instinct is the correct one. A token lives in
     TWO places -- this row, and the handset's own SharedPreferences -- and the phone's copy
     can only be changed with the phone in your hands. Re-mint here and the pair no longer
     match, which is not a small thing on a handset that is out with a customer:

       1. every beat 403s, so the office can no longer lock it, unlock it OR release it;
       2. if it is UNLOCKED, enforceGrace self-locks it once graceHours of silence have
          passed -- a week by default -- and nobody alive can open it, because unlocking
          travels through the token that no longer matches;
       3. it frees itself only after FOURTEEN CONTINUOUS DAYS of 403 (noteNotEnrolled).

     So one rotation is a paying customer's phone dead for a fortnight, and the register
     cannot take it back. Rotation is a BENCH operation -- the -e current recovery broadcast,
     cable attached -- and there must be no screen that offers it for a phone in the field.

     WHICH IS ALSO WHY A LEAKED TOKEN IS NOT WORTH THAT TRADE. It authorises exactly one
     thing: speaking as that handset on /api/device. It cannot lock, unlock or release
     anything -- those are decisions taken in this portal by a signed-in person and merely
     RELAYED to whoever presents the token. The worst it buys is a lie about one phone's
     battery, position or screen state. Stranding the handset to close that is the more
     expensive mistake, and it is the one that would be made in a hurry.
     Budget: 1 keyed devices read; a device the register no longer lists costs one more,
     keyed, against device_tokens. */
  async deviceToken(db, user, args) {
    /* A token is the credential that lets a handset be provisioned at all -- bench work. */
    requireWrite(user); requireNav(user, 'devlock');
    const imei = String((args && args.imei) || '').trim();
    if (!imei) bad('IMEI inahitajika. / An IMEI is required.');
    const lockVer = lockBuild();
    const rows = await fetchAll(() => db.from('devices').select('imei, enrol_token').eq('imei', imei));
    if (rows.length) return { ok: true, imei, token: rows[0].enrol_token || null, retired: false, lockVer };
    /* AND IF THE ROW IS GONE, ASK THE MEMORY. A deleted handset is the case that needs this
       MOST, not least: it is still Device Owner and still carrying its token, so it can be
       neither released nor factory reset without that string -- and docs/DEVICE-LOCKING.md
       sends the operator to this very button to fetch it for the `-e current` recovery
       broadcast. deviceDelete has been writing the token to device_tokens all along; nothing
       could read it back, so the memory was write-only and the recovery it exists for could
       not be performed through any screen.

       `retired: true` so the drawer can say what this is: the token of a phone the register
       no longer lists, which is the whole reason somebody is looking it up. */
    try {
      const past = await fetchAll(() => db.from('device_tokens')
        .select('imei, enrol_token, retired_at, retired_by').eq('imei', imei));
      if (past.length && past[0].enrol_token) {
        return { ok: true, imei, token: String(past[0].enrol_token), retired: true,
          retiredAt: past[0].retired_at ? Date.parse(past[0].retired_at) : null,
          retiredBy: past[0].retired_by || null, lockVer };
      }
    } catch (ignored) { /* migration not run: fall through to the same refusal as before */ }
    bad('Kifaa hakijasajiliwa. / That IMEI is not on the registry.');
  },

  /* TAKE A PHONE OFF THE REGISTER ENTIRELY -- for starting a handset over.
     =====================================================================================
       "i need delete button after token and historia for now b/se i want to start afresh"

     Deliberately separate from `released`. Achia is a decision about a customer's loan and
     leaves a trail; this is an eraser for a row that should not have existed -- a wrong
     IMEI, a test handset, a batch enrolled twice. So the row and its history both go, and
     the ONLY record left is the audit entry this fn is registered for.

     WHAT IT DOES NOT DO, and the screen says so before anybody presses it: the handset does
     not hear about this. It still holds its token and is still Device Owner, and its next
     beat gets a 403 -- which is NOT read as permission to unlock. A phone un-enrolled by
     somebody tampering with the database is the last one that should let itself go.

     But it does not stay that way for ever, and this is the half that used to be missing.
     Fourteen days of unbroken 403 and the handset releases itself: unlocks, drops the
     restrictions, steps down as Device Owner (see noteNotEnrolled in Beat.java). Long enough
     that a bad deploy cannot free the fleet, short enough that a deleted row is not a life
     sentence. And a phone needed back sooner than that is reachable at a bench with a cable
     -- ReleaseReceiver, docs/DEVICE-LOCKING.md -- rather than only by a factory reset the
     lock is still refusing.

     A LOCKED PHONE IS REFUSED. Deleting the row of a phone that is currently locked would
     strand it: locked forever, with nothing on the register to unlock it from. Unlock it
     first, watch it confirm, then delete.
     Budget: 1 keyed devices read + 1 device_tokens upsert (when the row carried a token) +
     2 keyed deletes (device_events, devices). Busts the stock-index memo: this removes an
     IMEI the memo's `devices` Set said existed. */
  async deviceDelete(db, user, args) {
    /* An eraser on the register the bench keeps. */
    requireWrite(user); requireNav(user, 'devlock');
    const imei = String((args && args.imei) || '').trim();
    if (!imei) bad('IMEI inahitajika. / An IMEI is required.');
    const rows = await fetchAll(() => db.from('devices')
      .select('imei, state, reported, last_seen, released_at, enrol_token').eq('imei', imei))
      .catch(e => {
        // Pre-migration registries have no enrol_token; deleting must still work.
        if (!/enrol_token/.test(String(e && e.message || ''))) throw e;
        return fetchAll(() => db.from('devices')
          .select('imei, state, reported, last_seen, released_at').eq('imei', imei));
      });
    const dev = rows.find(r => String(r.imei) === imei);
    if (!dev) bad('Kifaa hakijasajiliwa. / That IMEI is not on the registry.');
    if (String(dev.state) === 'locked' || String(dev.reported) === 'locked') {
      bad('Simu imefungwa. Ifungue kwanza, subiri ithibitishe, ndipo uifute. '
        + '/ This phone is locked. Unlock it and wait for it to confirm before deleting, or it stays locked with no way to reach it.');
    }
    /* AND IT MUST NOT ORPHAN A LIVE HANDSET, which is the bug this guard exists for.
       ------------------------------------------------------------------------------
       Deleting the row of a phone that is still provisioned leaves it hardened with no
       office: lock, unlock and release all travel through a row that no longer exists, and
       the handset refuses the factory reset that would fix it. That is a brick, and it was
       reachable in one click on the first day this button shipped.

       So the door is: a phone that has never once spoken (provisioning did not take, so
       there is nothing on the handset to strand), or one already RELEASED -- which is the
       state that tells the handset to hand itself back. Released-but-not-yet-heard is fine:
       the order is standing, and the phone applies it the moment it reaches us. */
    /* AND "RELEASED" IS NOT THE SAME AS "LET GO", which is the hole this closes.
       ------------------------------------------------------------------------------------
         "I used achia the phone was still owned by organization and I futa and reenrolled
          the device, now it's not locking after I funga"

       Achia asks the handset to unlock, drop its restrictions and step down as Device Owner.
       The step-down CAN be refused -- Knox does exactly that on organisation-owned stock --
       and when it is, the phone deliberately keeps beating so the office can still reach it.
       That is the design working. The register says `released`; the handset is still ours.

       Deleting that row is the trap. Futa never reaches the phone, so the handset goes on
       presenting a credential that no longer exists: every beat 403s, and both exits are
       shut at once -- it will not factory reset because it is still Device Owner, and a
       release cannot reach it through a token it does not recognise. Recovering it means
       guessing the old token or a cable. This has now cost three separate afternoons.

       THE REGISTER CAN SEE IT COMING: a phone that has spoken SINCE it was released did not
       let go. That is the same fact the lock refusal reads, inverted -- there it proves a
       released handset is still reachable and so a Funga is worth sending; here it proves
       the same handset is still ours and so the row is not ours to delete.

       Bounded by the stale window on purpose. A phone that beat after its release and then
       went silent for days is genuinely gone, and its row should not be undeletable for
       ever on the strength of one heartbeat from last week. */
    const spokeAt = dev.last_seen ? Date.parse(dev.last_seen) : 0;
    const STILL_ALIVE_MS = 36 * 3600 * 1000;
    if (String(dev.state) === 'released' && spokeSinceRelease(dev)
        && (Date.now() - spokeAt) < STILL_ALIVE_MS) {
      /* THE REFUSAL STANDS; WHAT IT ASSERTS DOES NOT. It used to say the phone "is STILL
         Device Owner ... the step-down was refused" -- about every row with a check-in after
         its release. But the check-in that TELLS a phone it is free is itself after the
         release, so that sentence was shown, for 36 hours, about every handset that let go
         exactly as it should. The row cannot tell that phone from one that refused: only a
         time that keeps moving can. So the words now say what is known, and why the row is
         held either way. */
      bad('Simu hii iliongea na ofisi <b>baada ya kuachiwa</b>, ndani ya saa 36 zilizopita. '
        + 'Simu iliyojiachia haiongei tena. Ikiwa bado inaongea (saa ya "Iliongea lini" '
        + 'inaendelea kusogea), haikujiachia na bado ni mali ya kampuni: ukiifuta sasa itabaki '
        + 'na token isiyokuwepo — haitafungwa, haitafunguliwa, na haitakubali factory reset. '
        + 'Hiyo itoe kwa waya kwanza (RELEASE kwa adb). Ikiwa imenyamaza, safu hii inafutika '
        + 'saa 36 baada ya mara ya mwisho ilipoongea. '
        + '/ This handset checked in AFTER it was released, within the last 36 hours. A phone '
        + 'that let go never checks in again. If it is still checking in (the "Iliongea lini" '
        + 'time keeps moving), the step-down was refused and it is still Device Owner: deleting '
        + 'the row now would leave it holding a token that no longer exists — it could not be '
        + 'locked, unlocked, released or factory reset. Release that one over the cable first. '
        + 'If it has gone quiet, this row can be deleted 36 hours after its last check-in. '
        + 'See docs/DEVICE-LOCKING.md.');
    }
    const spoke = !!String(dev.last_seen || '').trim();
    if (spoke && String(dev.state) !== 'released') {
      bad('Simu bado ipo chini ya udhibiti. Bonyeza <b>Achia</b> kwanza — ndipo simu ijiachie '
        + 'yenyewe — kisha uifute. / This handset is still under management. Release it first '
        + '(Achia), or deleting the row leaves it locked down with nothing able to reach it.');
    }
    /* THE TOKEN OUTLIVES THE ROW, and the history does not.
       -------------------------------------------------------------------------------------
         "then futa shouldnt lose token record"
         "I used futa at devices I expect non of its previous histories"

       Two asks that sound opposed and are not. The operator wants the phone's PAST gone --
       events, states, reasons -- and does NOT want its IDENTITY changed underneath them.
       Deleting both is what produced a phone and a register holding different tokens: the
       handset was never wiped, so it went on presenting a credential the register had just
       thrown away. Every beat 403s, and the way out is shut in both directions -- the phone
       is still Device Owner so it refuses a factory reset, and a release cannot reach it
       through a token it does not recognise.

       So one string per IMEI is remembered here and nothing else, and enrolling that IMEI
       again hands the handset back what it is still carrying. device_events is still deleted
       below, and stays deleted.

       Best effort on purpose: on a deployment that has not run the migration this table does
       not exist, and a delete that WORKS without remembering is far better than a delete
       that fails. The register is the thing that must keep working. */
    /* "BEST EFFORT" HAS TO MEAN THE MISSING TABLE AND NOTHING ELSE.
       -------------------------------------------------------------------------------------
       This read as a guarded write and was not one. The Supabase client does not throw on a
       database error unless .throwOnError() is called, which this codebase never does -- it
       RESOLVES with { data: null, error }. The result was discarded here, so the catch could
       only ever fire on a fetch-level network throw, and every database error -- a timeout, a
       permission change, a transient 503 -- passed silently into the delete below.

       That is the one failure this whole mechanism exists to prevent. The row goes, the
       memory was never written, and the handset walks away still carrying a credential the
       register can no longer name: every beat 403s, a release cannot reach it, and it refuses
       a factory reset because it is still Device Owner. A phone in that state is scrap, and
       nothing anywhere would have said so.

       So the error is now read. A table that does not exist is still waved through -- that is
       the deliberate tolerance for a deployment that has not run
       RUN-ME-2026-08-28-token-memory.sql, and a delete that works without remembering really
       is better than one that fails. Anything else stops the delete, because a Futa that
       cannot remember is a Futa that should not happen. */
    if (dev.enrol_token) {
      let remembered = null;
      try {
        remembered = await db.from('device_tokens').upsert(
          [{ imei, enrol_token: String(dev.enrol_token), retired_at: new Date().toISOString(),
             retired_by: user.name }], { onConflict: 'imei' });
      } catch (netErr) {
        remembered = { error: { message: String((netErr && netErr.message) || netErr) } };
      }
      const remErr = remembered && remembered.error;
      if (remErr && !tableMissing(remErr)) {
        const e = new Error(
          'Imeshindikana kuhifadhi kumbukumbu ya token, kwa hiyo hakijafutwa — jaribu tena. '
          + '/ The token could not be remembered, so nothing was deleted. Deleting anyway would '
          + 'strand this handset: it keeps a credential the register could no longer name, and '
          + 'a phone in that state can neither be released nor factory reset. Try again.');
        e.status = 503;
        throw e;
      }
    }
    // History first: a device_events row whose device is gone is a row nobody can read.
    await db.from('device_events').delete().eq('imei', imei);
    const { error } = await db.from('devices').delete().eq('imei', imei);
    if (error) throw new Error(error.message);
    // The memo's `devices` read is a Set of which IMEIs exist; this just removed one, so a
    // handset just futa'd must read as un-enrolled again immediately, not for up to 30s.
    clearStockIndex(db);
    return { ok: true, imei };
  },

  /* =====================================================================================
     SALARY ADVANCE -- ask, decide, pay.
     =====================================================================================
       "hoop users should get a nav pane and be able to make advance requests, their leaders
        will be assigned with another approval nav ... there is salary advance report nav
        that I'll grant to hr which hr will use for filing and bank payment report"

     Three panes over ONE table, gated by three navs and by nothing else. No role is ever
     named in this code: the owner grants advreq to whoever may ask, advappr to whoever may
     decide, and advrep to whoever pays. Moving the authority is moving a tick.

     WHO IS ASKING IS NOT A PARAMETER. The requester's name, role and code come off the
     signed-in access code on the server; the client cannot send them and cannot spoof them.
     They are then STAMPED on the row rather than joined later -- see the migration for why a
     payment record must not rewrite itself when the register changes. */
  async advRequest(db, user, args) {
    requireNav(user, 'advreq');
    requireWrite(user);
    const a = args || {};
    const amount = Number(a.amount);
    if (!ADV_AMOUNTS.includes(amount)) {
      bad('Chagua kiasi kutoka kwenye orodha. / Choose one of the listed amounts.');
    }
    /* THE DATE THE REQUESTER PICKS, which is not the date they pressed the button. Both are
       kept: requested_at is stamped by the database, this is the applicant's own calendar
       choice, and the report shows the two side by side. */
    const applyDate = String(a.applyDate || '').trim();
    /* SHAPE AND THEN CALENDAR. The regex only says it looks like a date: 2026-02-30 and
       2026-13-01 both pass it, and Postgres then refuses the insert with a range error that
       reaches the officer as a 500 and a raw database message. Round-tripping through Date is
       what separates "looks like a date" from "is one" -- an out-of-range field silently rolls
       over (Feb 30th becomes Mar 2nd), so a value that does not come back identical was never
       a real day. The browser's <input type="date"> cannot produce one of these, but the
       server is not entitled to assume its caller is a browser. */
    const asDay = new Date(applyDate + 'T00:00:00Z');
    /* isNaN FIRST. A month of 13 gives an Invalid Date, and calling toISOString on one THROWS
       a RangeError -- which would have escaped as the same 500 this check exists to prevent.
       Only once it is a real Date does the round-trip mean anything: an out-of-range day
       silently rolls over (Feb 30th becomes Mar 2nd), so a value that does not come back
       identical was never a real day. */
    if (!/^\d{4}-\d{2}-\d{2}$/.test(applyDate) || isNaN(asDay.getTime())
        || asDay.toISOString().slice(0, 10) !== applyDate) {
      bad('Weka tarehe ya maombi. / Pick an application date.');
    }
    const bank = String(a.bank || '').trim();
    const account = String(a.account || '').trim();
    /* THE BANK DETAILS ARE REQUIRED AT THE ASK, not chased afterwards. HR's pane is a payment
       instruction: a row that reaches it without somewhere to send the money is a row that
       stops the run while somebody makes a phone call. The requester is the only person who
       knows these, so this is the only moment to get them. */
    if (!bank) bad('Weka jina la benki au mtandao. / Enter the bank or mobile carrier.');
    if (!account) bad('Weka namba ya akaunti. / Enter the account number.');

    const at = new Date().toISOString();
    const row = {
      requested_at: at, updated_at: at,
      staff_code: user.code || null,
      staff_name: user.name || '',
      staff_role: user.role || '',
      apply_date: applyDate,
      amount,
      status: 'pending',
      bank_name: bank.slice(0, 120),
      account_no: account.slice(0, 60),
    };
    /* THE TWO RULES THAT ARE DECIDED AT THE ASK (Finance SOP G.4 and G.5).
       G.4 is a FLAG, never a refusal: a deadline that blocks the form leaves somebody with an
       emergency and nowhere to go, and the SOP gives the judgement to the approver. Measured
       against the applicant's OWN date, so a request for the 20th reads as late for ever.
       G.5's ceiling is frozen here from the salary as it stands today, so a raise next month
       cannot retroactively justify this approval. Both columns arrive with a hand-run
       migration, so a failed insert is retried without them rather than refusing the request:
       an office that cannot ask for an advance because a rule column is missing is worse off
       than one whose lateness is not yet being recorded. */
    /* ONE A MONTH, AND THIS ONE *IS* A REFUSAL -- unlike G.4's deadline, which only flags.
       The difference is who the rule is for: a late request is a judgement the approver is
       entitled to make, and a second advance against one month's salary is a thing the office
       has decided does not happen. A decline erases the month, so the way out of a mistake is
       the one the owner already used.
       THE POLICY AND THE MONTH ARE INDEPENDENT QUESTIONS -- neither reads the other -- so they
       are asked of the database AT THE SAME TIME rather than one after the other. A refusal
       here must still cost exactly these two round trips and nothing more: salaryOf is asked
       for ONLY after this check passes, never before, so a declined request never pays for a
       salary lookup nobody needed. */
    const [policy, live] = await Promise.all([advPolicy(db), advSameMonth(db, user.code, applyDate)]);
    if (live.length >= policy.maxPerMonth) {
      const other = live.sort((x, y) => String(x.apply_date || '').localeCompare(String(y.apply_date || '')))[0];
      const what = other
        ? ' (' + String(other.apply_date || '').slice(0, 10) + ', '
          + (other.status === 'approved' ? 'imekubaliwa / approved' : 'inasubiri / pending') + ')'
        : '';
      bad('Tayari una ombi la advance kwa mwezi huu' + what
        + '. Ombi moja kwa mwezi. Likikataliwa, unaweza kuomba tena. '
        + '/ You already have an advance request for this month' + what
        + '. One per month; if it is declined you may ask again.');
    }
    const salary = await salaryOf(db, user.code);
    row.late = Number(applyDate.slice(8, 10)) > policy.deadlineDay;
    row.salary_at_request = salary;
    row.cap_amount = salary == null ? null : Math.floor(salary * policy.maxPct / 100);
    let { error } = await db.from('staff_advances').insert([row]);
    if (error && /late|salary_at_request|cap_amount/i.test(String(error.message))) {
      // The rules migration has not been run yet. File the request anyway, unflagged.
      const bare = { ...row };
      delete bare.late; delete bare.salary_at_request; delete bare.cap_amount;
      ({ error } = await db.from('staff_advances').insert([bare]));
    }
    if (error) {
      if (tableMissing(error)) bad(ADV_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, amount, applyDate, late: !!row.late,
      salary: salary, cap: row.cap_amount == null ? null : num(row.cap_amount),
      deadlineDay: policy.deadlineDay, maxPct: policy.maxPct };
  },

  /** A requester's own history, and only their own: this pane grants the right to ASK, which
      is not the right to read what anybody else earns or owes. Keyed on the access code they
      signed in with rather than their name, because two people can share a name.
      THREE INDEPENDENT READS, FIRED TOGETHER. advPolicy, salaryOf and this person's own
      advances used to be awaited one after another though none of them reads the others'
      answer -- three round trips of latency for what is really the slowest of the three.
      Each is CALLED before any of them is awaited, so all three are in flight at once; policy
      is awaited on its own because the notReady branch below needs it even when the advances
      read is the one that fails. Budget: 3 round trips, unchanged -- concurrent instead of a
      waterfall. */
  async advMine(db, user) {
    requireNav(user, 'advreq');
    const policyP = advPolicy(db);
    const salaryP = salaryOf(db, user.code);
    const selectP = advSelect(db, cols => db.from('staff_advances').select(cols)
      .eq('staff_code', user.code || '~none~'), ADV_COLS_RULES, ADV_COLS);
    const policy = await policyP;
    let rows, salary;
    try {
      const got = await selectP;
      rows = got.rows;
      salary = await salaryP;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, amounts: ADV_AMOUNTS,
        deadlineDay: policy.deadlineDay, maxPct: policy.maxPct };
    }
    /* THE DEADLINE AND THE CEILING TRAVEL WITH THE FORM (Finance SOP G.4, G.5), so the page can
       say what will happen before somebody presses the button rather than after. The salary
       itself never goes out: the person is told their ceiling, not what anybody earns. */
    const out = rows.map(r => advRow(r, user.code)).sort((x, y) => (y.at || 0) - (x.at || 0));
    /* WHICH MONTHS ARE ALREADY SPOKEN FOR, so the form can say it before the button rather
       than after -- the same courtesy the G.4 deadline line already gets. Computed from the
       rows this pane is holding anyway, so it costs no extra read. A declined row is not on
       this list, because a decline frees the month. */
    const usedMonths = [...new Set(out.filter(r => r.status !== 'declined')
      .map(r => monthOf(r.applyDate)).filter(mm => mm.length === 7))];
    return { ok: true, amounts: ADV_AMOUNTS,
      deadlineDay: policy.deadlineDay, maxPct: policy.maxPct,
      maxPerMonth: policy.maxPerMonth, usedMonths,
      cap: salary == null ? null : Math.floor(salary * policy.maxPct / 100),
      rows: out };
  },

  /** THE APPROVER'S QUEUE. Pending first because that is the whole job; recently decided
      below it so somebody can see what they just did and catch a slip immediately. */
  async advQueue(db, user, args) {
    requireNav(user, 'advappr');
    const a = args || {};
    let rows;
    try {
      rows = (await advSelect(db, cols => db.from('staff_advances').select(cols),
        ADV_QUEUE_COLS_RULES, ADV_QUEUE_COLS)).rows;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, amounts: ADV_AMOUNTS, pending: 0 };
    }
    /* THE WHOLE COMPANY. One approver decides every advance, so the queue is every request --
       the same shape as the imprest queue, for the same reason. The department filter that
       used to sit here went with the Kiongozi switch; see navsFor. */
    const all = rows.map(r => advRow(r, user.code));
    const want = String(a.state || '').trim();
    const shown = want === 'decided' ? all.filter(r => r.status !== 'pending')
      : want === 'pending' ? all.filter(r => r.status === 'pending') : all;
    return { ok: true, amounts: ADV_AMOUNTS,
      pending: all.filter(r => r.status === 'pending').length,
      // Pending first, then newest -- the queue is a worklist, not a diary.
      rows: shown.sort((x, y) => (x.status === 'pending' ? 0 : 1) - (y.status === 'pending' ? 0 : 1)
        || (y.at || 0) - (x.at || 0)) };
  },

  /** APPROVE (possibly for less) OR DECLINE, with a comment either way.
      Budget: 1 keyed read (also serves as audited()'s before-state, via __auditCtx) + 1
      keyed update + 1 audit_log insert -- 3 trips, not 5: see audit.js's selfCtx. */
  async advDecide(db, user, args) {
    requireNav(user, 'advappr');
    requireWrite(user);
    const a = args || {};
    /* CHECKED AS A UUID, not merely as non-empty. `id` goes straight into .eq('id', id) against
       a uuid column, and Postgres answers a malformed one with "invalid input syntax for type
       uuid" -- which tableMissing does not match, so it escapes as a 500 carrying a raw database
       message instead of the plain 400 the next two lines were written to give. */
    const id = String(a.id || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      bad('Ombi halijachaguliwa. / No request chosen.');
    }
    const approve = a.approve === true;
    const comment = String(a.comment || '').trim();
    /* A REFUSAL MUST SAY WHY. An approval need not -- the money is the answer -- but "no" with
       no reason is the thing the requester brings back to the office to argue about, and the
       owner asked for the comment precisely so that conversation happens once, in writing. */
    if (!approve && !comment) {
      bad('Andika sababu ya kukataa. / A comment is required when declining.');
    }

    let rows;
    try {
      rows = (await advSelect(db, cols => db.from('staff_advances').select(cols).eq('id', id), ADV_COLS_RULES, ADV_COLS)).rows;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(ADV_NOT_READY);
    }
    const dev = rows.find(r => String(r.id) === id);
    if (!dev) bad('Ombi halipo. / That request no longer exists.');
    if (args.__auditCtx) args.__auditCtx.before = dev;
    if (String(dev.status) !== 'pending') {
      bad('Ombi hili tayari limeamuliwa. / That request has already been decided.');
    }
    /* THE ROW audited() WOULD OTHERWISE READ A SECOND TIME. `dev` above IS the before-state its
       diff needs; leaving it on args.__auditCtx saves the extra keyed read -- see audit.js. */
    /* DECIDING YOUR OWN REQUEST IS ALLOWED, AND THAT IS DELIBERATE. Do not "fix" this.

         "role is navigation based so i didnt expect (This is your own request — another
          approver must decide it) if someone has both navs can do both"

       This shipped once with a self-approval refusal, and it was wrong for this system. The
       whole permission model here is that the NAVS ARE THE ROLES -- "i'll grant navs to who
       performs what" -- so ticking both advreq and advappr on somebody is the owner saying, in
       the only way this system has of saying it, that this person may ask AND may decide. A
       server-side refusal on top of that is the code overruling the grant it was given, and it
       silently made a tick the owner had deliberately made mean less than it says.

       The control lives where the owner put it: in who gets advappr at all. What the code owes
       them instead is a RECORD, and it keeps one -- decided_by is stamped on the row, so a
       self-decision shows on HR's report as the same person in both columns, and advDecide is
       in AUDITED so who granted what is in the audit log either way. Visible after the fact
       beats blocked in front of it, when the person doing it was authorised to do it. */

    const asked = Number(dev.amount) || 0;
    let granted = null;
    if (approve) {
      granted = a.approvedAmount == null || a.approvedAmount === '' ? asked : Number(a.approvedAmount);
      /* LESS THAN ASKED IS THE POINT ("give this 200k request just 100k"); MORE THAN ASKED is
         somebody mis-clicking a dropdown, and an approver quietly handing out more than was
         requested is not a decision anybody asked them to be able to make. */
      if (!ADV_AMOUNTS.includes(granted)) {
        bad('Chagua kiasi kutoka kwenye orodha. / Choose one of the listed amounts.');
      }
      if (granted > asked) {
        bad('Huwezi kuidhinisha zaidi ya kilichoombwa. / You cannot approve more than was requested.');
      }
      /* FINANCE SOP G.5: "The approved advance amount must not exceed 40% of the employee's
         monthly salary." A LOCK, not a flag -- "must not exceed" is not a suggestion, and this
         is the one place a number can be checked against it.

         The cap is the one FROZEN on the request when it was filed, not one recomputed now: a
         raise between the ask and the decision must not quietly widen what was allowed. Where
         no salary was on file the cap is null and the approval goes through -- the rule cannot
         be applied to a figure nobody has entered, and refusing every advance until HR fills in
         a salary table would stop the office rather than protect it. The report says which
         approvals went through uncapped, so that is a prompt and not a silent pass. */
      const cap = dev.cap_amount == null ? null : num(dev.cap_amount);
      if (cap != null && granted > cap) {
        const policy = await advPolicy(db);
        bad('Kiasi kinazidi asilimia ' + policy.maxPct + ' ya mshahara (SOP G.5): kikomo ni TZS '
          + money0(cap) + '. / That exceeds the ' + policy.maxPct + '% salary cap; the ceiling is TZS '
          + money0(cap) + '.');
      }
    }

    const at = new Date().toISOString();
    const patch = {
      status: approve ? 'approved' : 'declined',
      approved_amount: approve ? granted : null,
      comment: comment || null,
      decided_by: user.name || '',
      decided_at: at,
      updated_at: at,
    };
    if (args.__auditCtx) args.__auditCtx.afterPatch = patch;
    /* Guarded on status so two approvers pressing at the same moment cannot both win: the
       second update matches no row, and that person is told it was already decided rather
       than silently overwriting the first decision. */
    const { data, error } = await db.from('staff_advances')
      .update(patch).eq('id', id).eq('status', 'pending').select('id');
    if (error) throw new Error(error.message);
    if (!data || !data.length) {
      bad('Ombi hili limeamuliwa na mtu mwingine sasa hivi. / Somebody else just decided this one.');
    }
    return { ok: true, id, status: patch.status, granted };
  },

  /** HR'S PANE: the filing copy and the bank payment run, in the owner's column order.
      FILTERED ON THE APPLICATION DATE, not on when the row was created. HR files and pays
      against the period the advance is FOR, and those two dates can fall either side of a
      month end -- which is exactly the row that goes missing from a payment run otherwise.
      THE BOUND IS THE QUERY NOW, not a JS re-filter of a full-table read: `apply_date` is a
      date column, so `.gte`/`.lte` on it is exactly what the old `r.applyDate >= from`/`<= to`
      meant, asked of Postgres instead of asked of every row after the whole table arrived.
      A default open (no from/to, HR's own first click) is unchanged -- still the whole table
      -- because there is no period yet to hand the database. Budget: 1 round trip either way;
      a bounded week reads that week, not the quarter behind it. */
  async advReport(db, user, args) {
    requireNav(user, 'advrep');
    const a = args || {};
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(a.from || '')) ? String(a.from) : null;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(a.to || '')) ? String(a.to) : null;
    const want = String(a.status || '').trim();
    let rows, hasRules = false;
    try {
      const build = cols => {
        let q = db.from('staff_advances').select(cols);
        if (from) q = q.gte('apply_date', from);
        if (to) q = q.lte('apply_date', to);
        return q;
      };
      const got = await advSelect(db, build, ADV_COLS_RULES, ADV_COLS);
      rows = got.rows; hasRules = got.rules;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, totals: { approved: 0, count: 0 } };
    }
    /* THE PERIOD IS THE QUERY. THE STATUS IS A LENS ON IT.
       Both filters used to be applied in JS before the totals were counted, so the tiles moved
       every time somebody narrowed the view -- and since the tiles ARE the status control,
       ticking "Za kulipa" made the tile beside it report the approved count under the words
       "kwenye kipindi hiki" (in this period). The period had not changed; only what was on
       screen had. So the totals are counted over the date-bounded read and stay put, and only
       the table below responds to the status lens. */
    const inPeriod = rows.map(r => advRow(r, user.code));
    const out = inPeriod
      .filter(r => !['pending', 'approved', 'declined'].includes(want) || r.status === want)
      .sort((x, y) => (y.at || 0) - (x.at || 0));
    /* THE THREE SOP G RULES, AS NUMBERS HR CAN CHASE (G.4, G.5, G.6). Each one counts only
       what it can honestly count: `late` is null on rows filed before the rules shipped, and an
       approval with no salary on file is `uncapped` rather than quietly compliant. */
    const approvedRows = inPeriod.filter(r => r.status === 'approved');
    return { ok: true, rows: out, hasRules,
      totals: {
        count: inPeriod.length,
        // What the bank run actually comes to. Declined and pending rows contribute nothing,
        // which is the only reading of this number that is safe to hand a cashier.
        approved: inPeriod.reduce((s, r) => s + (r.status === 'approved' ? (r.approved || 0) : 0), 0),
        late: inPeriod.filter(r => r.late === true).length,
        uncapped: approvedRows.filter(r => r.capAmount == null).length,
        // G.6: approved, but the money has not gone out yet.
        toPay: approvedRows.filter(r => !r.paidAt).length,
        toPayAmount: approvedRows.filter(r => !r.paidAt).reduce((s, r) => s + (r.approved || 0), 0),
        // G.6 again: paid, and payroll has not taken it back.
        toDeduct: approvedRows.filter(r => r.paidAt && !r.deductedAt).length,
        toDeductAmount: approvedRows.filter(r => r.paidAt && !r.deductedAt).reduce((s, r) => s + (r.approved || 0), 0),
        deducted: approvedRows.filter(r => r.deductedAt).length,
      } };
  },

  /** THE MONEY GOING OUT (Finance SOP G.6, first half). Separate from the approval because
      they happen on different days and by different hands, and a report that cannot tell
      "approved" from "paid" can chase neither.
      Budget: 1 keyed read (shared with audited() via __auditCtx) + 1 keyed update + 1
      audit_log insert -- 3 trips, not 5. */
  async advPay(db, user, args) {
    requireNav(user, 'advrep');
    requireWrite(user);
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    const ref = String(a.paymentRef == null ? '' : a.paymentRef).trim().slice(0, 120);
    if (!ref) bad('Andika kumbukumbu ya malipo. / Give the payment reference.');
    let rows;
    try {
      rows = (await advSelect(db, cols => db.from('staff_advances').select(cols).eq('id', id),
        ADV_COLS_RULES, ADV_COLS)).rows;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(ADV_NOT_READY);
    }
    const r = rows.find(x => String(x.id) === id);
    if (!r) bad('Ombi halipo. / That request no longer exists.');
    if (args.__auditCtx) args.__auditCtx.before = r;
    if (String(r.status) !== 'approved') bad('Ombi hili halijaidhinishwa. / That request is not approved.');
    if (r.paid_at) bad('Advance hii tayari imelipwa. / That advance has already been paid.');
    const at = new Date().toISOString();
    /* `status` itself never moves here -- paying an already-approved advance does not change
       its status column -- so AUDIT_DIFF's ['status'] never actually shows a diff for advPay,
       exactly as it did not before this change; the patch is still handed over so audited()
       need not read the row again to confirm that. */
    const patch = { paid_at: at, paid_by: user.name || '', payment_ref: ref, updated_at: at };
    if (args.__auditCtx) args.__auditCtx.afterPatch = patch;
    const { data, error } = await db.from('staff_advances')
      .update(patch).eq('id', id).eq('status', 'approved').is('paid_at', null).select('id');
    if (error) {
      if (/paid_at|payment_ref/i.test(String(error.message))) bad(ADV_RULES_NOT_READY);
      throw new Error(error.message);
    }
    if (!data || !data.length) bad('Advance hii imelipwa na mtu mwingine sasa hivi. / Somebody else just paid this one.');
    return { ok: true, id, paidAt: Date.parse(at), paymentRef: ref };
  },

  /** PAYROLL TAKING IT BACK (Finance SOP G.6, second half): "records it for deduction against
      the employee's next payroll". The month it came off is the fact worth keeping. */
  async advDeduct(db, user, args) {
    requireNav(user, 'advrep');
    requireWrite(user);
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    const period = isMonth(a.period) ? String(a.period) : '';
    if (!period) bad('Chagua mwezi wa mshahara (YYYY-MM). / Choose the payroll month.');
    let rows;
    try {
      rows = (await advSelect(db, cols => db.from('staff_advances').select(cols).eq('id', id),
        ADV_COLS_RULES, ADV_COLS)).rows;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(ADV_NOT_READY);
    }
    const r = rows.find(x => String(x.id) === id);
    if (!r) bad('Ombi halipo. / That request no longer exists.');
    if (!r.paid_at) bad('Haiwezi kukatwa kabla haijalipwa. / It cannot be deducted before it has been paid.');
    if (r.deducted_at) bad('Advance hii tayari imekatwa kwenye mshahara. / That advance has already been deducted.');
    const at = new Date().toISOString();
    const { data, error } = await db.from('staff_advances')
      .update({ deducted_at: at, deducted_by: user.name || '', deduct_period: period, updated_at: at })
      .eq('id', id).is('deducted_at', null).select('id');
    if (error) {
      if (/deducted_at|deduct_period/i.test(String(error.message))) bad(ADV_RULES_NOT_READY);
      throw new Error(error.message);
    }
    if (!data || !data.length) bad('Advance hii imekatwa na mtu mwingine sasa hivi. / Somebody else just deducted this one.');
    return { ok: true, id, deductPeriod: period, deductedAt: Date.parse(at) };
  },

  /** WHAT PEOPLE EARN, for the one rule that needs it (SOP G.5). Its own pane behind the staff
      nav, so holding any other pane never means seeing what a colleague is paid. */
  async salaryList(db, user) {
    requireNav(user, 'staff');
    const policy = await advPolicy(db);
    let rows = [];
    let notReady = false;
    try {
      rows = await fetchAll(() => db.from('staff_salaries')
        .select('staff_code, staff_name, monthly_salary, updated_by, updated_at'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      notReady = true;
    }
    return { ok: true, notReady, maxPct: policy.maxPct, deadlineDay: policy.deadlineDay,
      /* THE ACCESS CODE IS THE KEY AND NEVER THE ANSWER. It is the credential somebody signs in
         with, so the list is keyed by it on the way in and identified by NAME on the way out. */
      rows: rows.map(r => ({ code: String(r.staff_code || ''), name: r.staff_name || '',
        salary: num(r.monthly_salary), cap: Math.floor(num(r.monthly_salary) * policy.maxPct / 100),
        updatedBy: r.updated_by || '', updatedAt: r.updated_at ? Date.parse(r.updated_at) : null }))
        .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)) };
  },

  async salarySave(db, user, args) {
    requireNav(user, 'staff');
    requireWrite(user);
    const a = args || {};
    const code = String(a.code == null ? '' : a.code).trim();
    if (!code) bad('Chagua msimbo wa mfanyakazi. / Choose the staff access code.');
    if (a.salary == null || String(a.salary).trim() === '') bad('Weka mshahara wa mwezi. / Enter the monthly salary.');
    const salary = Math.round(num(a.salary));
    if (!(salary >= 0) || salary > 1e9) bad('Mshahara si sahihi. / That is not a salary.');
    const { error } = await db.from('staff_salaries').upsert([{ staff_code: code,
      staff_name: String(a.name == null ? '' : a.name).trim().slice(0, 120) || null,
      monthly_salary: salary, updated_by: user.name || '', updated_at: new Date().toISOString() }],
      { onConflict: 'staff_code' });
    if (error) {
      if (tableMissing(error)) bad(ADV_RULES_NOT_READY);
      throw new Error(error.message);
    }
    const policy = await advPolicy(db);
    return { ok: true, code, salary, cap: Math.floor(salary * policy.maxPct / 100) };
  },

  async salaryDelete(db, user, args) {
    requireNav(user, 'staff');
    requireWrite(user);
    const code = String((args && args.code) || '').trim();
    if (!code) bad('Chagua msimbo wa mfanyakazi. / Choose the staff access code.');
    const { error } = await db.from('staff_salaries').delete().eq('staff_code', code);
    if (error) {
      if (tableMissing(error)) bad(ADV_RULES_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, code };
  },

  /* =====================================================================================
     IMPREST -- ask, decide, retire, review.
     =====================================================================================
       "they need to make imprest requests that will be approved by their admnistrator and a
        copy stays for the gm review ... request tab, approval tab and imprest reports tab"

     Five functions over one request table, gated by three navs and nothing else. NOBODY'S
     ROLE IS EVER NAMED HERE: the owner ticks impreq on whoever may ask, impappr on whoever
     decides (the "administrator"), imprep on whoever reviews (the CEO). The approver sees EVERY
     request -- an administrator is an administrator for the company, not for a department --
     so there is no leader switch and no role scoping; the advance works the same way now.

     WHO ASKED comes off the signed-in code and is stamped on the row. WHAT IT COSTS is computed
     here from the parts the form sent, never taken as a total: fare = trips x per-trip,
     accommodation = nights x THE ROLE'S RATE from imprest_roles (the figure the form shows for
     that line is a preview, and ignored), others as given. The rate in force is stamped too. */

  /** The rate table, readable by anyone holding any of the three panes: the requester's form
      needs it to offer roles and preview the nightly rate; the other two panes show it. */
  async impRoles(db, user) {
    requireAnyNav(user, ['impreq', 'impappr', 'imprep']);
    let rows;
    try {
      rows = await fetchAll(() => db.from('imprest_roles').select('role, accommodation_per_day, updated_by, updated_at'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, roles: [], all: await roleNames(db), notReady: true };
    }
    return { ok: true, roles: rows.map(r => ({ role: K(r.role), rate: num(r.accommodation_per_day),
      by: r.updated_by || '', at: r.updated_at ? Date.parse(r.updated_at) : null }))
      .sort((a, b) => a.role < b.role ? -1 : a.role > b.role ? 1 : 0),
      /* THE ROLES THAT EXIST, so the rate table can be a CHOICE rather than a typed name.
         -----------------------------------------------------------------------------------
           "at Viwango vya malazi / Accommodation rates roles should be a drop down of all
            existing to make choice"

         A TYPED ROLE IS A ROLE THAT MATCHES NOBODY. The rate is looked up by name when a
         request is priced, so "SALES CORDINATOR" with one letter missing is not a small
         mistake -- it is a rate row that will never be found, and a traveller paid nothing
         for their nights with no error anywhere to say why.

         Sent even when the rate table itself is missing, above: the pane should still be
         able to show what the choices WOULD be while somebody goes and runs the migration. */
      all: await roleNames(db) };
  },

  /** "administrator can add roles and their accommodation per day". Held by the approval nav,
      because the person who decides the money is the person who owns the nightly figure. */
  async impRoleSave(db, user, args) {
    requireNav(user, 'impappr');
    requireWrite(user);
    const a = args || {};
    const role = K(a.role).slice(0, 60);
    if (!role) bad('Andika jina la wadhifa. / Enter a role name.');
    // Blank is not zero: a forgotten box must not become a role that sleeps for free.
    if (a.rate === '' || a.rate == null) bad('Andika kiwango cha malazi kwa siku (0 inaruhusiwa). / Enter the nightly rate (0 is allowed).');
    const rate = intNN(a.rate);
    if (rate === null) bad('Kiwango cha malazi lazima kiwe namba nzima. / The nightly rate must be a whole number.');
    const { error } = await db.from('imprest_roles')
      .upsert({ role, accommodation_per_day: rate, updated_at: new Date().toISOString(),
        updated_by: user.name || '' }, { onConflict: 'role' });
    if (error) {
      if (tableMissing(error)) bad(IMP_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, role, rate };
  },

  async impRoleDelete(db, user, args) {
    requireNav(user, 'impappr');
    requireWrite(user);
    const role = K(args && args.role);
    if (!role) bad('Chagua wadhifa. / Choose a role.');
    const { error } = await db.from('imprest_roles').delete().eq('role', role);
    if (error) {
      if (tableMissing(error)) bad(IMP_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, role };
  },

  async impRequest(db, user, args) {
    requireNav(user, 'impreq');
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const fullName = S(a.fullName, 120);
    if (!fullName) bad('Andika jina kamili. / Enter your full name.');
    const email = S(a.email, 160);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('Andika barua pepe sahihi. / Enter a valid email.');
    const imprestRole = K(a.imprestRole).slice(0, 60);
    if (!imprestRole) bad('Chagua wadhifa. / Choose a role.');
    const travelDate = S(a.travelDate, 10);
    if (!isDay(travelDate)) bad('Weka tarehe ya safari. / Pick a travel date.');
    const purpose = S(a.purpose, 2000);
    if (!purpose) bad('Andika madhumuni ya safari. / Describe the purpose of the trip.');

    /* THE RATE IS LOOKED UP, NOT TRUSTED. A form can send any number in the rate box; the
       server multiplies by the table's figure for the chosen role and stamps that figure. */
    let rateRows;
    try {
      rateRows = await fetchAll(() => db.from('imprest_roles').select('role, accommodation_per_day').eq('role', imprestRole));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(IMP_NOT_READY);
    }
    const rateRow = rateRows.find(r => K(r.role) === imprestRole);
    if (!rateRow) bad('Wadhifa huo hauna kiwango bado — mwidhinishaji aweke kwanza. / That role has no rate yet; ask the approver to add it.');
    const accomRate = num(rateRow.accommodation_per_day);

    const fareTrips = intNN(a.fareTrips), farePerTrip = intNN(a.farePerTrip), accomDays = intNN(a.accomDays);
    if (fareTrips === null || farePerTrip === null || accomDays === null) {
      bad('Idadi na gharama lazima ziwe namba nzima. / Trips, fares and nights must be whole numbers.');
    }
    const others = [1, 2, 3].map(i => {
      const desc = S(a['other' + i + 'Desc'], 120);
      const amt = intNN(a['other' + i + 'Amount']);
      if (amt === null) bad('Gharama nyingine lazima ziwe namba nzima. / Other amounts must be whole numbers.');
      // A figure with no name is a figure nobody can retire against.
      if (amt > 0 && !desc) bad('Eleza gharama nyingine ' + i + '. / Describe other expense ' + i + '.');
      return { desc, amt };
    });
    if (accomDays > 0 && accomRate === 0) {
      bad('Wadhifa huu una kiwango cha malazi 0 — mwidhinishaji aweke kiwango kwanza. / This role\'s nightly rate is 0; ask the approver to set it before claiming nights.');
    }
    const fareAmount = fareTrips * farePerTrip;
    const accomAmount = accomDays * accomRate;
    const total = fareAmount + accomAmount + others.reduce((s, o) => s + o.amt, 0);
    if (total <= 0) bad('Ombi halina gharama yoyote. / The request has no costs on it.');
    // The parts each fit; their products and sum must too, or the insert fails in Postgres's words.
    if ([fareAmount, accomAmount, total].some(v => v > MONEY_MAX)) {
      bad('Kiasi ni kikubwa kupita kiasi — angalia namba. / The amount is implausibly large; check the figures.');
    }

    const at = new Date().toISOString();
    const row = {
      requested_at: at, updated_at: at,
      staff_code: user.code || null, staff_name: user.name || '', staff_role: user.role || '',
      full_name: fullName, mobile: S(a.mobile, 40), recipient_name: S(a.recipientName, 120) || fullName,
      email, imprest_role: imprestRole, pay_mode: S(a.payMode, 40), account_no: S(a.accountNo, 80),
      travel_date: travelDate, destination: S(a.destination, 120),
      fare_trips: fareTrips, fare_per_trip: farePerTrip, fare_amount: fareAmount,
      accom_days: accomDays, accom_rate: accomRate, accom_amount: accomAmount,
      other1_desc: others[0].desc || null, other1_amount: others[0].amt,
      other2_desc: others[1].desc || null, other2_amount: others[1].amt,
      other3_desc: others[2].desc || null, other3_amount: others[2].amt,
      total_amount: total, purpose, status: 'pending',
    };
    const { error } = await db.from('imprest_requests').insert([row]);
    if (error) {
      if (tableMissing(error)) bad(IMP_NOT_READY);
      throw new Error(error.message);
    }
    /* THE NUDGE TO THE ADMINISTRATOR. Best effort and after the row exists -- a request is
       never lost to a mail provider. The pane says whether the nudge went. */
    const mail = await sendMail(db, { toKey: 'IMPREST_ADMIN_EMAIL',
      subject: 'HOOPLOAN — ombi la imprest / imprest request: ' + fullName + ' · ' + money0(total) + ' TZS',
      html: noticeHtml('Ombi jipya la imprest / New imprest request', [
        ['Jina / Name', fullName], ['Wadhifa / Role', imprestRole], ['Safari / Travel', travelDate],
        ['Mahali / Destination', row.destination || '—'], ['Jumla / Total', total],
        ['Madhumuni / Purpose', purpose.slice(0, 300)],
      ], 'Fungua Idhini ya imprest kuamua. / Open the imprest approval pane to decide.') });
    return { ok: true, total, accomRate, emailed: mail.sent, emailNote: mail.sent ? '' : mail.reason };
  },

  /** A requester's own history, and only their own -- with the rate table so the form can
      offer roles without a second trip. */
  async impMine(db, user) {
    requireNav(user, 'impreq');
    let rows;
    try {
      rows = await fetchAll(() => db.from('imprest_requests').select(IMP_COLS)
        .eq('staff_code', user.code || '~none~'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], roles: [], notReady: true };
    }
    const roles = await FNS.impRoles(db, user);
    return { ok: true, roles: roles.roles || [],
      rows: rows.map(r => impRow(r, user.code)).sort((x, y) => (y.at || 0) - (x.at || 0)) };
  },

  /** THE ADMINISTRATOR'S QUEUE. Every request, pending first; the widgets above it are counts
      over the whole table so the numbers do not move when the list is narrowed. */
  async impQueue(db, user, args) {
    requireNav(user, 'impappr');
    const a = args || {};
    let rows;
    try {
      rows = await fetchAll(() => db.from('imprest_requests').select(IMP_COLS));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, counts: { pending: 0, approved: 0, rejected: 0, toRetire: 0 } };
    }
    const all = rows.map(r => impRow(r, user.code));
    const want = String(a.state || '').trim();
    const shown = want === 'pending' ? all.filter(r => r.status === 'pending')
      : want === 'decided' ? all.filter(r => r.status !== 'pending')
      : want === 'toRetire' ? all.filter(r => r.status === 'approved' && !r.retiredAt) : all;
    return { ok: true,
      counts: {
        pending: all.filter(r => r.status === 'pending').length,
        approved: all.filter(r => r.status === 'approved').length,
        rejected: all.filter(r => r.status === 'rejected').length,
        // Money out the door with no receipts back yet -- the number an administrator chases.
        toRetire: all.filter(r => r.status === 'approved' && !r.retiredAt).length,
      },
      rows: shown.sort(pendingFirst) };
  },

  /** APPROVE (possibly for less) OR REJECT, with a comment either way; a rejection must say why.
      Deciding your own request is allowed, and recorded, for the reason advDecide gives.
      Budget: 1 keyed read (shared with audited() via __auditCtx) + 1 keyed update + 1
      audit_log insert -- 3 trips for the decision itself, not 5; unchanged by this fix, the
      two best-effort mail sends afterwards are pre-existing and each may cost sendMail its
      own keyed settings read when a toKey recipient is used. */
  async impDecide(db, user, args) {
    requireNav(user, 'impappr');
    requireWrite(user);
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    const approve = a.approve === true;
    const comment = String(a.comment || '').trim().slice(0, 1000);
    if (!approve && !comment) bad('Andika sababu ya kukataa. / A comment is required when rejecting.');
    let rows;
    try {
      rows = await fetchAll(() => db.from('imprest_requests').select(IMP_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(IMP_NOT_READY);
    }
    const row = rows.find(r => String(r.id) === id);
    if (!row) bad('Ombi halipo. / That request no longer exists.');
    if (args.__auditCtx) args.__auditCtx.before = row;
    if (String(row.status) !== 'pending') bad('Ombi hili tayari limeamuliwa. / That request has already been decided.');
    const asked = num(row.total_amount);
    let granted = null;
    if (approve) {
      granted = a.approvedAmount == null ? asked : intNN(a.approvedAmount);
      if (granted === null || granted <= 0) bad('Kiasi cha kuidhinisha lazima kiwe namba nzima. / The approved amount must be a whole number.');
      // LESS THAN ASKED IS THE POINT; more than asked is not a decision anybody delegated.
      if (granted > asked) bad('Huwezi kuidhinisha zaidi ya kilichoombwa. / You cannot approve more than was requested.');
    }
    const at = new Date().toISOString();
    const patch = { status: approve ? 'approved' : 'rejected', approved_amount: approve ? granted : null,
      comment: comment || null, decided_by: user.name || '', decided_at: at, updated_at: at };
    if (args.__auditCtx) args.__auditCtx.afterPatch = patch;
    // Guarded on status so two approvers pressing at once cannot both win.
    const { data, error } = await db.from('imprest_requests')
      .update(patch).eq('id', id).eq('status', 'pending').select('id');
    if (error) throw new Error(error.message);
    if (!data || !data.length) bad('Ombi hili limeamuliwa na mtu mwingine sasa hivi. / Somebody else just decided this one.');

    /* THE COPIES. The CEO's inbox copy on approval -- "a copy stays for the gm review" -- and the
       requester told either way, at the address they wrote on the form. Both best effort. */
    const facts = [['Jina / Name', row.full_name || row.staff_name], ['Wadhifa / Role', row.imprest_role || ''],
      ['Safari / Travel', String(row.travel_date || '').slice(0, 10)], ['Mahali / Destination', row.destination || '—'],
      ['Kiliombwa / Requested', asked], ['Uamuzi / Decision', approve ? 'APPROVED · ' + money0(granted) + ' TZS' : 'REJECTED'],
      ['Maoni / Comment', comment || '—'], ['Aliyeamua / Decided by', user.name || '']];
    const ceo = approve ? await sendMail(db, { toKey: 'IMPREST_CEO_EMAIL',
      subject: 'HOOPLOAN — imprest imeidhinishwa / approved: ' + (row.full_name || row.staff_name) + ' · ' + money0(granted) + ' TZS',
      html: noticeHtml('Nakala ya CEO / CEO copy — imprest approved', facts,
        'Nakala hii ni ya kumbukumbu; fungua Ripoti ya imprest kuona kila kitu. / Filed for review; the imprest report pane has the full record.') })
      : { sent: false, reason: 'rejected: CEO not copied' };
    const requester = await sendMail(db, { to: row.email,
      subject: 'HOOPLOAN — ombi lako la imprest / your imprest request: ' + (approve ? 'imeidhinishwa / approved' : 'imekataliwa / rejected'),
      html: noticeHtml('Ombi lako la imprest / Your imprest request', facts,
        approve ? 'Ukifika, jaza retirement na picha 3 za risiti. / On arrival, file the retirement with 3 receipt photos.'
                : 'Wasiliana na mwidhinishaji ukihitaji maelezo. / Speak to the approver if you need more.') });
    return { ok: true, id, status: patch.status, granted,
      emailed: { ceo: ceo.sent, requester: requester.sent },
      emailNote: [ceo.sent ? "" : "CEO: " + ceo.reason, requester.sent ? '' : 'mwombaji / requester: ' + requester.reason].filter(Boolean).join(' · ') };
  },

  /** THE RETIREMENT. "when someone gets where he was destinated for their tasks they fill
      retirement with 3 pictures ... to keep reference of actual incurred costs". Own request,
      approved, not yet retired; once, ever. The photos are checked for size here regardless of
      what the phone did, and stored in their own table -- see the migration.
      Budget: 1 keyed read (shared with audited() via __auditCtx; AUDIT_DIFF's only tracked
      field, status, never actually moves here, so the diff is always empty either way) + the
      claim/finish writes the comment above already accounts for + 1 audit_log insert --
      audited()'s own before- and after-reads are both gone: two fewer trips than before this
      fix, for a diff that was never going to say anything regardless. */
  async impRetire(db, user, args) {
    requireNav(user, 'impreq');
    requireWrite(user);
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    let rows;
    try {
      rows = await fetchAll(() => db.from('imprest_requests').select(IMP_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(IMP_NOT_READY);
    }
    const row = rows.find(r => String(r.id) === id);
    /* NOT YOURS reads the same as NOT THERE, on purpose: the right to ask is not the right to
       learn which requests exist. */
    if (!row || String(row.staff_code || '') !== String(user.code || '')) bad('Ombi halipo. / That request no longer exists.');
    if (args.__auditCtx) args.__auditCtx.before = row;
    if (String(row.status) !== 'approved') bad('Retirement ni ya ombi lililoidhinishwa tu. / Only an approved request can be retired.');
    /* FINISHED is retire_total set -- see the write order below. A claim with no summary is a
       filing that died, or one that is going on right now; both are handled at the claim. */
    if (row.retire_total != null) bad('Ombi hili tayari lina retirement. / This request has already been retired.');

    const fare = intNN(a.fareActual), accom = intNN(a.accomActual);
    const o1 = intNN(a.other1Actual), o2 = intNN(a.other2Actual), o3 = intNN(a.other3Actual);
    if ([fare, accom, o1, o2, o3].some(v => v === null)) {
      bad('Gharama halisi lazima ziwe namba nzima. / Actual costs must be whole numbers.');
    }
    const photos = Array.isArray(a.photos) ? a.photos.filter(p => String(p || '').trim()) : [];
    if (!photos.length) bad('Weka angalau picha moja ya risiti (bora 3). / Attach at least one receipt photo (ideally 3).');
    if (photos.length > IMP_PHOTO_MAX) bad('Picha ni 3 zaidi. / At most 3 photos.');
    const sized = photos.map(p => ({ data: String(p), bytes: photoBytes(p) }));
    if (sized.some(p => p.bytes === null)) bad('Picha moja si picha halali (JPEG/PNG). / One photo is not a valid image.');
    if (sized.some(p => p.bytes > IMP_PHOTO_MAX_BYTES)) {
      bad('Picha moja ni kubwa mno (zaidi ya ' + Math.round(IMP_PHOTO_MAX_BYTES / 1024) + 'KB). Ipunguze kisha jaribu tena. '
        + '/ One photo is too large; shrink it and try again.');
    }
    if (sized.some(p => p.bytes < IMP_PHOTO_MIN_BYTES)) bad('Picha moja ni ndogo mno kuwa risiti. / One photo is too small to be a receipt.');
    const total = fare + accom + o1 + o2 + o3;
    if (total > MONEY_MAX) bad('Kiasi ni kikubwa kupita kiasi — angalia namba. / The amount is implausibly large; check the figures.');
    const approved = num(row.approved_amount);
    const balance = approved - total;
    const at = new Date().toISOString();

    /* ORDER OF WRITES -- THE REQUEST IS THE LOCK, AND IT IS TAKEN FIRST.
         1. CLAIM: stamp retired_at on the request, guarded on it being null. Of two overlapping
            presses exactly one matches the row; the other matches nothing and is told so.
            retire_total stays null, which is what "claimed, not finished" means everywhere.
         2. The retirement row, then the photos.
         3. FINISH: stamp retire_total and the balance, guarded on OUR claim stamp.
       A press that died between 1 and 3 leaves a claim with no summary. It is resumable ONLY
       once the claim is older than any serverless function can live (RETIRE_CLAIM_MS): the same
       requester re-claims -- guarded on the stale stamp, so two resumers cannot both win --
       clears the wreckage under it, and writes again. A young claim is "being filed, try again
       in a minute", never wreckage, and a finished retirement is refused before any of this. */
    const busy = () => bad('Retirement ya ombi hili inaendelea kuwasilishwa — jaribu tena baada ya dakika moja. '
      + '/ This retirement is being filed right now; try again in a minute.');
    let claim = await db.from('imprest_requests')
      .update({ retired_at: at, updated_at: at })
      .eq('id', id).eq('status', 'approved').is('retired_at', null).select('id');
    if (claim.error) throw new Error(claim.error.message);
    if (!claim.data || !claim.data.length) {
      const dead = row.retired_at && (Date.now() - Date.parse(row.retired_at)) > RETIRE_CLAIM_MS;
      if (!dead) busy();
      claim = await db.from('imprest_requests')
        .update({ retired_at: at, updated_at: at })
        .eq('id', id).eq('retired_at', row.retired_at).is('retire_total', null).select('id');
      if (claim.error) throw new Error(claim.error.message);
      if (!claim.data || !claim.data.length) busy();
      for (const t of ['imprest_photos', 'imprest_retirements']) {
        const { error } = await db.from(t).delete().eq('request_id', id);
        if (error) throw new Error(error.message);
      }
    }
    const dup = err => /duplicate|unique|23505/i.test(String((err && (err.message || err.code)) || ''));
    const { error: rErr } = await db.from('imprest_retirements').insert([{
      request_id: id, filed_at: at, filed_by_code: user.code || null, filed_by_name: user.name || '',
      fare_actual: fare, accom_actual: accom, other1_actual: o1, other2_actual: o2, other3_actual: o3,
      total_actual: total, notes: String(a.notes || '').trim().slice(0, 1000) || null, photo_count: sized.length }]);
    if (rErr) {
      if (tableMissing(rErr)) bad(IMP_NOT_READY);
      if (dup(rErr)) busy();
      throw new Error(rErr.message);
    }
    const { error: pErr } = await db.from('imprest_photos').insert(
      sized.map((p, i) => ({ request_id: id, seq: i + 1, data: p.data, bytes: p.bytes })));
    if (pErr) {
      if (dup(pErr)) busy();
      throw new Error(pErr.message);
    }
    /* `status` never appears in this write -- retiring an approved claim does not change its
       status column -- so AUDIT_DIFF's ['status'] shows no diff here either way; the patch is
       still handed over so audited() need not read the row a second time to learn that. */
    const finishPatch = { retire_total: total, retire_balance: balance, updated_at: at };
    if (args.__auditCtx) args.__auditCtx.afterPatch = finishPatch;
    const { data: done, error: uErr } = await db.from('imprest_requests')
      .update(finishPatch)
      .eq('id', id).eq('retired_at', at).select('id');
    if (uErr) throw new Error(uErr.message);
    // Cannot happen inside RETIRE_CLAIM_MS; kept so a stale re-claim can never finish over a live one.
    if (!done || !done.length) busy();
    return { ok: true, id, total, approved, balance, photos: sized.length };
  },

  /** The receipts for ONE request, on demand. A requester sees only their own; an approver or
      reviewer sees any. */
  async impPhotos(db, user, args) {
    requireAnyNav(user, ['impreq', 'impappr', 'imprep']);
    const id = String((args && args.id) || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    const navs = navsFor(user);
    const reviewer = navs.includes('impappr') || navs.includes('imprep');
    if (!reviewer) {
      let own;
      try {
        own = await fetchAll(() => db.from('imprest_requests').select('id, staff_code').eq('id', id));
      } catch (e) {
        if (!tableMissing(e)) throw e;
        return { ok: true, photos: [], notReady: true };
      }
      const r = own.find(x => String(x.id) === id);
      if (!r || String(r.staff_code || '') !== String(user.code || '')) bad('Ombi halipo. / That request no longer exists.');
    }
    let rows;
    try {
      rows = await fetchAll(() => db.from('imprest_photos').select('seq, data, bytes').eq('request_id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, photos: [] };
    }
    return { ok: true, photos: rows.map(p => ({ seq: num(p.seq), data: p.data, bytes: num(p.bytes) }))
      .sort((x, y) => x.seq - y.seq) };
  },

  /** THE CEO'S REVIEW COPY: every request in a period, with its retirement beside it, and the
      widgets -- what is waiting, what was paid, what is out with no receipts back, and the net
      balance the company is owed or owes. Filtered on TRAVEL DATE, like the advance is filtered
      on its application date: a review reads by the trip, not by the click.
      THE BOUND IS THE QUERY, not a JS re-filter of a full read: `travel_date` is a date column,
      so `.gte`/`.lte` on it asks Postgres for the trip, not the company's whole history of them.
      The retirements read stays whole -- it is keyed by request id, not by date, and a request
      that travelled inside the period may have been retired well after it, so there is no date
      column on THIS table to bound by that would not risk dropping a real match. Budget: 2
      round trips either way (unchanged), a bounded week reading that week's requests rather
      than the quarter behind it. */
  async impReport(db, user, args) {
    requireNav(user, 'imprep');
    const a = args || {};
    const from = isDay(a.from) ? String(a.from) : null;
    const to = isDay(a.to) ? String(a.to) : null;
    const want = String(a.status || '').trim();
    let rows, rets;
    try {
      [rows, rets] = await Promise.all([
        fetchAll(() => {
          let q = db.from('imprest_requests').select(IMP_COLS);
          if (from) q = q.gte('travel_date', from);
          if (to) q = q.lte('travel_date', to);
          return q;
        }),
        fetchAll(() => db.from('imprest_retirements').select(IMP_RET_COLS)),
      ]);
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, totals: {} };
    }
    const retBy = new Map(rets.map(r => [String(r.request_id), r]));
    const inPeriod = rows.map(r => impRow(r, user.code))
      .map(r => {
        // Only a FINISHED retirement is shown beside its trip -- retiredAt, see impRow.
        const t = r.retiredAt ? retBy.get(r.id) : null;
        return Object.assign(r, { retirement: t ? {
          at: t.filed_at ? Date.parse(t.filed_at) : null, by: t.filed_by_name || '',
          fare: num(t.fare_actual), accom: num(t.accom_actual),
          other1: num(t.other1_actual), other2: num(t.other2_actual), other3: num(t.other3_actual),
          total: num(t.total_actual), notes: t.notes || '', photos: num(t.photo_count) } : null });
      });
    const shown = inPeriod.filter(r => {
      if (want === 'retired') return !!r.retiredAt;
      if (want === 'toRetire') return r.status === 'approved' && !r.retiredAt;
      return !['pending', 'approved', 'rejected'].includes(want) || r.status === want;
    }).sort((x, y) => (y.at || 0) - (x.at || 0));
    const approvedRows = inPeriod.filter(r => r.status === 'approved');
    return { ok: true, rows: shown,
      totals: {
        count: inPeriod.length,
        pending: inPeriod.filter(r => r.status === 'pending').length,
        rejected: inPeriod.filter(r => r.status === 'rejected').length,
        approved: approvedRows.length,
        // What the cashier paid out: approved rows only.
        approvedAmount: approvedRows.reduce((s, r) => s + (r.approved || 0), 0),
        retired: approvedRows.filter(r => r.retiredAt).length,
        toRetire: approvedRows.filter(r => !r.retiredAt).length,
        spent: approvedRows.reduce((s, r) => s + (r.retiredAt ? (r.retireTotal || 0) : 0), 0),
        // Positive balances: travellers who owe the company change back.
        toRefund: approvedRows.reduce((s, r) => s + (r.retireBalance != null && r.retireBalance > 0 ? r.retireBalance : 0), 0),
        // Negative balances: trips that cost more than was advanced; the company owes.
        toReimburse: approvedRows.reduce((s, r) => s + (r.retireBalance != null && r.retireBalance < 0 ? -r.retireBalance : 0), 0),
      } };
  },

  /* =====================================================================================
     LEAVE -- the HR form, then HR's decision.
     =====================================================================================
       "they want to be asking for leaves in app (another nav), and hr approves or rejects
        there (another one), hr gave me a sample"

     Field for field from HOOP COMPANY LIMITED's Leave Request Form. The server counts the
     working days (Monday-Friday) and the resumption date rather than trusting typed figures,
     and marks -- never refuses -- a non-emergency request filed under a week ahead, because
     the form's own words make that HR's call, not the system's. */
  async leaveRequest(db, user, args) {
    requireNav(user, 'leavereq');
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const type = String(a.type || '').trim().toLowerCase();
    if (!LEAVE_TYPES.includes(type)) bad('Chagua aina ya likizo. / Choose a leave type.');
    const otherType = S(a.otherType, 120);
    if (type === 'other' && !otherType) bad('Eleza aina ya likizo. / Say what kind of leave "Other" is.');
    const from = S(a.from, 10), to = S(a.to, 10);
    if (!isDay(from)) bad('Weka tarehe ya kuanza likizo. / Pick the leave start date.');
    if (!isDay(to)) bad('Weka tarehe ya kumaliza likizo. / Pick the leave end date.');
    if (to < from) bad('Tarehe ya kumaliza haiwezi kutangulia ya kuanza. / The end date cannot be before the start.');
    if (addDaysKey(from, LEAVE_MAX_DAYS) < to) bad('Likizo haiwezi kuzidi mwaka mmoja. / A leave cannot run longer than a year.');
    const reason = S(a.reason, 2000);
    if (!reason) bad('Andika sababu. / Give a reason.');
    /* THE DECLARATION IS THE SIGNATURE. The paper form carries "I confirm ... I have arranged
       for my duties to be covered"; here it is a tick, and it is required, not decorative. */
    if (a.declared !== true) bad('Thibitisha tamko. / You must confirm the declaration.');
    const workingDays = workingDaysBetween(from, to);
    const resume = resumeDayAfter(to);
    const today = todayKey();
    const shortNotice = !LEAVE_NO_NOTICE_TYPES.includes(type) && from < addDaysKey(today, 7);
    const at = new Date().toISOString();
    const row = {
      requested_at: at, updated_at: at,
      staff_code: user.code || null, staff_name: user.name || '', staff_role: user.role || '',
      employee_id: S(a.employeeId, 40) || null, department: S(a.department, 120) || null,
      supervisor: S(a.supervisor, 120) || null,
      leave_type: type, other_type: type === 'other' ? otherType : null,
      from_date: from, to_date: to, working_days: workingDays, resume_date: resume,
      reason, contact: S(a.contact, 40) || null, handed_to: S(a.handedTo, 120) || null,
      declared: true, short_notice: shortNotice, status: 'pending',
    };
    const { error } = await db.from('leave_requests').insert([row]);
    if (error) {
      if (tableMissing(error)) bad(LEAVE_NOT_READY);
      throw new Error(error.message);
    }
    const mail = await sendMail(db, { toKey: 'HR_EMAIL',
      subject: 'HOOPLOAN — ombi la likizo / leave request: ' + (user.name || '') + ' · ' + from + ' → ' + to,
      html: noticeHtml('Ombi jipya la likizo / New leave request', [
        ['Jina / Name', user.name || ''], ['Idara / Department', row.department || '—'],
        ['Aina / Type', type + (otherType ? ' (' + otherType + ')' : '')],
        ['Kuanzia / From', from], ['Hadi / To', to], ['Siku za kazi / Working days', String(workingDays)],
        ['Kurudi / Resumes', resume], ['Taarifa fupi / Short notice', shortNotice ? 'NDIYO / YES' : 'hapana / no'],
        ['Sababu / Reason', reason.slice(0, 300)],
      ], 'Fungua Idhini ya likizo kuamua. / Open the leave approval pane to decide.') });
    return { ok: true, workingDays, resume, shortNotice, emailed: mail.sent, emailNote: mail.sent ? '' : mail.reason };
  },

  async leaveMine(db, user) {
    requireNav(user, 'leavereq');
    let rows;
    try {
      rows = await fetchAll(() => db.from('leave_requests').select(LEAVE_COLS).eq('staff_code', user.code || '~none~'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true };
    }
    return { ok: true, rows: rows.map(r => leaveRow(r, user.code)).sort((x, y) => (y.at || 0) - (x.at || 0)) };
  },

  /** HR'S DESK. Everybody's requests, pending first, with counts over the whole table. */
  async leaveQueue(db, user, args) {
    requireNav(user, 'leaveappr');
    const a = args || {};
    let rows;
    try {
      rows = await fetchAll(() => db.from('leave_requests').select(LEAVE_COLS));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, counts: { pending: 0, approved: 0, rejected: 0, shortNotice: 0, onLeaveToday: 0 } };
    }
    const all = rows.map(r => leaveRow(r, user.code));
    const today = todayKey();
    const want = String(a.state || '').trim();
    const shown = want === 'pending' ? all.filter(r => r.status === 'pending')
      : want === 'decided' ? all.filter(r => r.status !== 'pending')
      : want === 'today' ? all.filter(r => r.status === 'approved' && r.from <= today && r.to >= today) : all;
    return { ok: true,
      counts: {
        pending: all.filter(r => r.status === 'pending').length,
        approved: all.filter(r => r.status === 'approved').length,
        rejected: all.filter(r => r.status === 'rejected').length,
        shortNotice: all.filter(r => r.status === 'pending' && r.shortNotice).length,
        onLeaveToday: all.filter(r => r.status === 'approved' && r.from <= today && r.to >= today).length,
      },
      rows: shown.sort(pendingFirst) };
  },

  /** Budget: 1 keyed read (shared with audited() via __auditCtx) + 1 keyed update + 1
      audit_log insert -- 3 trips, not 5. */
  async leaveDecide(db, user, args) {
    requireNav(user, 'leaveappr');
    requireWrite(user);
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    const approve = a.approve === true;
    const comment = String(a.comment || '').trim().slice(0, 1000);
    if (!approve && !comment) bad('Andika sababu ya kukataa. / A comment is required when rejecting.');
    let rows;
    try {
      rows = await fetchAll(() => db.from('leave_requests').select(LEAVE_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(LEAVE_NOT_READY);
    }
    const row = rows.find(r => String(r.id) === id);
    if (!row) bad('Ombi halipo. / That request no longer exists.');
    if (args.__auditCtx) args.__auditCtx.before = row;
    if (String(row.status) !== 'pending') bad('Ombi hili tayari limeamuliwa. / That request has already been decided.');
    const at = new Date().toISOString();
    const patch = { status: approve ? 'approved' : 'rejected', comment: comment || null,
      decided_by: user.name || '', decided_at: at, updated_at: at };
    if (args.__auditCtx) args.__auditCtx.afterPatch = patch;
    const { data, error } = await db.from('leave_requests')
      .update(patch).eq('id', id).eq('status', 'pending').select('id');
    if (error) throw new Error(error.message);
    if (!data || !data.length) bad('Ombi hili limeamuliwa na mtu mwingine sasa hivi. / Somebody else just decided this one.');
    return { ok: true, id, status: patch.status };
  },

  /** THE LEAVE REPORT: every request in a period, company-wide, with the widgets the CEO, HR
      and Finance ask across a desk -- how many asked, how many working days were granted, what
      was filed late, who is away today. Read by the leave's START date, like the advance and
      imprest reports read by the thing they are about rather than by the click.
        "REPORTS are seen by CEO, Admin, HR and Finance ... so for leaves we should have
         requests, approval and reports"
      "Away today" is a DIFFERENT QUESTION FROM THE PERIOD and gets its OWN small read rather
      than riding on the bounded one: somebody whose leave began last month, or next month's
      request that starts today, is still away this morning regardless of what week HR typed
      into the report, so folding it into the period-bounded query would answer it wrong the
      moment the two ranges disagree. It is bounded on its own terms instead -- approved,
      and today falls inside it -- which is always a handful of rows, never the table.
      Budget: 2 round trips (the period read, the today read) where this used to be 1 that
      read the whole table; a bounded week now reads that week plus a few rows for "today"
      rather than the quarter behind it. */
  async leaveReport(db, user, args) {
    requireNav(user, 'leaverep');
    const a = args || {};
    const from = isDay(a.from) ? String(a.from) : null;
    const to = isDay(a.to) ? String(a.to) : null;
    const want = String(a.status || '').trim();
    const today = todayKey();
    let rows, todayRows;
    try {
      [rows, todayRows] = await Promise.all([
        fetchAll(() => {
          let q = db.from('leave_requests').select(LEAVE_COLS);
          if (from) q = q.gte('from_date', from);
          if (to) q = q.lte('from_date', to);
          return q;
        }),
        fetchAll(() => db.from('leave_requests').select(LEAVE_COLS)
          .eq('status', 'approved').lte('from_date', today).gte('to_date', today)),
      ]);
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, totals: {} };
    }
    const inPeriod = rows.map(r => leaveRow(r, user.code));
    const onLeave = todayRows.map(r => leaveRow(r, user.code));
    const shown = (want === 'today' ? onLeave
      : want === 'shortNotice' ? inPeriod.filter(r => r.shortNotice)
      : inPeriod.filter(r => !['pending', 'approved', 'rejected'].includes(want) || r.status === want))
      .sort((x, y) => (y.at || 0) - (x.at || 0));
    const approved = inPeriod.filter(r => r.status === 'approved');
    return { ok: true, rows: shown,
      totals: {
        count: inPeriod.length,
        pending: inPeriod.filter(r => r.status === 'pending').length,
        approved: approved.length,
        rejected: inPeriod.filter(r => r.status === 'rejected').length,
        // Working days actually granted -- the figure payroll and cover planning start from.
        approvedDays: approved.reduce((s, r) => s + (r.workingDays || 0), 0),
        shortNotice: inPeriod.filter(r => r.shortNotice).length,
        onLeaveToday: onLeave.length,
      } };
  },

  /* =====================================================================================
     ISSUES -- raise, work, report.
     =====================================================================================
       RSM SOP C  "Log every issue raised by an agent or team leader ... which routes the issue
                   to the appropriate department ... Escalate unresolved or complex issues to
                   the General Manager"
       Credit C   "Register the complaint on the complaints form ... refer the matter to the
                   WATU Credit Department where applicable"
       IT C       "log them with the WATU support system and Samsung shop ... Register the log
                   book of the resolved matter"
       GD B       "Maintain a log of all pending tasks, documents, and system entries ...
                   Record the resolution and closing date"

     One table, three navs. The DEPARTMENT is a label the desk filters on, never a nav of its
     own -- the owner's rule since the advance was simplified: one queue, one grant. */

  /** Anybody who may raise, or anybody who works the desk (a desk logs on a caller's behalf --
      that is what the complaints form is). */
  async issueRaise(db, user, args) {
    requireAnyNav(user, ['issuereq', 'issues']);
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    /* WHOSE DESK THIS LANDS ON.
       -----------------------------------------------------------------------------------
         "when someone reports an issue they choose who to report to by choosing role and
          next (option) user in the role"

       The ROLE is what the owner already maintains in Access codes -- the same list they tick
       navs on -- so routing needs no second vocabulary that would drift out of step with the
       first. The PERSON is optional, and the blank is the feature: blank means anybody
       holding that role, filled means one desk and only that one. */
    const toRole = K(a.toRole).replace(/[\s-]+/g, '_');
    /* The old department list is still accepted, so a screen that has not been reloaded yet
       keeps filing. One of the two is required -- an issue addressed to nobody is a note. */
    const department = K(a.department).replace(/ /g, '_');
    const deptOk = ISSUE_DEPTS.includes(department);
    if (!toRole && !deptOk) {
      bad('Chagua wadhifa wa kupeleka suala. / Choose the role (or department) to send it to.');
    }
    const toName = S(a.toName, 120);
    const kind = String(a.kind || 'issue').trim().toLowerCase();
    if (!ISSUE_KINDS.includes(kind)) bad('Aina ya suala si sahihi. / Unknown kind of issue.');
    const subjectType = String(a.subjectType || '').trim().toLowerCase();
    if (subjectType && !ISSUE_SUBJECTS.includes(subjectType)) bad('Aina ya kitu si sahihi. / Unknown subject type.');
    const subject = S(a.subject, 120);
    if (subjectType && subjectType !== 'other' && subjectType !== 'system' && !subject) {
      bad('Andika IMEI, jina la ajenti au namba ya risiti. / Give the IMEI, agent or receipt number.');
    }
    const title = S(a.title, 160);
    if (!title) bad('Andika kichwa cha suala. / Give the issue a title.');
    const at = new Date().toISOString();
    const row = {
      raised_at: at, updated_at: at,
      staff_code: user.code || null, staff_name: user.name || '', staff_role: user.role || '',
      /* The department stays where the role happens to be one of the eight it was born with,
         so the issues report keeps grouping the way it always did. Otherwise it is simply not
         set: refusing an issue because the owner's role vocabulary has moved on would stop the
         log rather than route it. */
      department: deptOk ? department : (ISSUE_DEPTS.includes(toRole) ? toRole : null),
      kind, subject_type: subjectType || null, subject: subject || null,
      title, details: S(a.details, 4000) || null, contact: S(a.contact, 60) || null,
      status: 'open', updated_by: user.name || '',
    };
    if (toRole) { row.to_role = toRole; row.to_name = toName || null; }
    let data;
    let error;
    ({ data, error } = await db.from('issues').insert([row]).select('id'));
    /* THE ROUTING COLUMNS ARRIVE BY HAND. Between a deploy and somebody pasting the SQL an
       issue must still be filable -- unrouted, and said so -- rather than refused. */
    if (error && ISSUE_ROUTE_COLS.test(String(error.message || ''))) {
      const bare = { ...row };
      delete bare.to_role; delete bare.to_name;
      if (!bare.department) bare.department = 'GENERAL_DUTY';
      ({ data, error } = await db.from('issues').insert([bare]).select('id'));
    }
    if (error) {
      if (tableMissing(error)) bad(ISSUE_NOT_READY);
      throw new Error(error.message);
    }
    const id = data && data[0] ? String(data[0].id) : null;
    /* THE NUDGE to the department, best effort, after the row exists. */
    /* WHO IS TOLD. ISSUES_EMAIL is still keyed by name, so it is asked for the ROLE first --
       that is the address now -- and for the old department name as a fallback, so a settings
       block written before routing keeps working without being retyped. */
    let to = '';
    try {
      const { data: s } = await db.from('settings').select('value').eq('key', 'ISSUES_EMAIL').maybeSingle();
      to = issueDeptEmails(s && s.value, toRole) || issueDeptEmails(s && s.value, row.department || '');
    } catch (e) { to = ''; }
    const mail = to ? await sendMail(db, { to,
      subject: 'HOOPLOAN — suala jipya / new issue (' + (toName || toRole || row.department || '') + '): ' + title,
      html: noticeHtml('Suala jipya / New issue — ' + (toRole || row.department || ''), [
        ['Kwa / To', toName ? (toName + ' (' + toRole + ')') : (toRole || row.department || '—')],
        ['Kichwa / Title', title], ['Aina / Kind', kind],
        ['Kuhusu / About', (subjectType ? subjectType + ' ' : '') + (subject || '—')],
        ['Ameleta / Raised by', user.name || ''], ['Maelezo / Details', String(row.details || '').slice(0, 400)],
      ], 'Fungua Dawati la masuala kulifanyia kazi. / Open the issues desk to work it.') })
      : { sent: false, reason: 'ISSUES_EMAIL haina ' + (toRole || row.department || '?')
          + ' / no address set for ' + (toRole || row.department || '?') };
    return { ok: true, id, department: row.department || '',
      /* Answered back so the toast can name WHO it went to rather than which of the eight old
         labels it happened to land under. */
      toRole, toName, emailed: mail.sent, emailNote: mail.sent ? '' : mail.reason };
  },

  /** The raiser's own issues, and only their own. */
  /** WHO AN ISSUE CAN BE SENT TO: every role the owner maintains, and the people holding it.

      THE ACCESS CODES NEVER TRAVEL. This is the only place outside Access codes that reads
      that table, and it reads a name and a role -- nothing that could sign anybody in. The
      raise form needs a person's NAME to address an issue to them, and that is all it gets.

      Behind either issue nav rather than behind Settings: the person filing an issue is the
      one who has to choose where it goes, and they will not hold the codes pane.
      MEMOISED -- see issueRoleIndex above. Every sub-tab (raise, desk, report) opens onto
      this same list, and used to re-scan access_codes to build it every single time.
      Budget: 1 round trip (the memo's own DATA_VERSION check), warm; a version change or
      5-minute lapse costs 1 more (the access_codes scan) -- unchanged from before, just paid
      once per window instead of once per sub-tab switch. */
  async issueTargets(db, user) {
    requireAnyNav(user, ['issuereq', 'issues']);
    return { ok: true, roles: await issueRoleIndex(db) };
  },

  async issueMine(db, user) {
    requireNav(user, 'issuereq');
    let rows;
    try {
      rows = (await issueSelect(db, cols => db.from('issues').select(cols)
        .eq('staff_code', user.code || '~none~'))).rows;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, departments: ISSUE_DEPTS, kinds: ISSUE_KINDS, subjects: ISSUE_SUBJECTS };
    }
    return { ok: true, departments: ISSUE_DEPTS, kinds: ISSUE_KINDS, subjects: ISSUE_SUBJECTS,
      rows: rows.map(r => issueRow(r, user.code)).sort(issueOpenFirst) };
  },

  /** THE DESK. Every issue, open first; counts over the whole table and per department so the
      chips say where the work is before the list is narrowed. */
  async issueQueue(db, user, args) {
    requireNav(user, 'issues');
    const a = args || {};
    let got;
    try {
      got = await issueSelect(db, cols => db.from('issues').select(cols));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, departments: ISSUE_DEPTS, kinds: ISSUE_KINDS, subjects: ISSUE_SUBJECTS,
        routed: false, myRole: K(user.role), roles: [], mine: 0,
        counts: { open: 0, waiting: 0, escalated: 0, resolved: 0, mine: 0, directed: 0, byDept: {}, byRole: {} } };
    }
    const all = got.rows.map(r => issueRow(r, user.code));
    const dept = K(a.department).replace(/ /g, '_');
    const role = K(a.toRole).replace(/[\s-]+/g, '_');
    const want = String(a.state || '').trim();
    /* MY DESK IS THE DEFAULT, because that is what the owner asked the desk to be: "on the
       desks every user sees what they have on desk". Both other defaults have a reason:

         ADMIN and AUDITOR see everything    the standing rule, and supervision that can only
                                             see its own desk is not supervision
         nothing routed yet, everybody       before the migration no row has a role on it, so
                                             "my desk" would read as the log having emptied

       Either way `view` is answered back, so the pane shows which one it is looking at rather
       than leaving somebody to wonder where the rest went. */
    const mineRows = all.filter(r => issueOnMyDesk(r, user));
    const wide = advSeesEveryRole(user) || !got.routed;
    const view = String(a.view || (wide ? 'all' : 'mine')).trim();
    const pool = view === 'all' ? all : mineRows;
    const shown = pool
      .filter(r => !dept || r.department === dept)
      .filter(r => !role || K(r.toRole) === role)
      .filter(r => want === 'all' ? true : want ? r.status === want : r.status !== 'resolved')
      .sort(issueOpenFirst);
    const byDept = {};
    for (const d of ISSUE_DEPTS) byDept[d] = all.filter(r => r.department === d && r.status !== 'resolved').length;
    const byRole = {};
    for (const r of all) {
      if (!r.toRole || r.status === 'resolved') continue;
      byRole[r.toRole] = (byRole[r.toRole] || 0) + 1;
    }
    return { ok: true, departments: ISSUE_DEPTS, kinds: ISSUE_KINDS, subjects: ISSUE_SUBJECTS,
      /* Said plainly rather than shown as an empty desk: before the migration nothing is
         routed, so every issue is on the old department footing and "my desk" would read as
         nobody having anything. */
      routed: got.routed,
      routeNote: got.routed ? '' : ISSUE_ROUTE_NOT_READY,
      view, myRole: K(user.role), myName: user.name || '',
      roles: Object.keys(byRole).sort(),
      counts: {
        open: all.filter(r => r.status === 'open').length,
        waiting: all.filter(r => r.status === 'waiting').length,
        escalated: all.filter(r => r.status === 'escalated').length,
        resolved: all.filter(r => r.status === 'resolved').length,
        // What is on THIS person's desk, unresolved -- the number the desk exists to drive down.
        mine: mineRows.filter(r => r.status !== 'resolved').length,
        // ...and how many of those were addressed to them by name rather than to the role.
        directed: mineRows.filter(r => r.status !== 'resolved' && r.directed
          && K(r.toName) === K(user.name)).length,
        byDept, byRole,
      },
      rows: shown };
  },

  /** The conversation on one issue. A raiser sees only their own; the desk and the report see any. */
  async issueNotes(db, user, args) {
    requireAnyNav(user, ['issuereq', 'issues', 'issuerep']);
    const id = String((args && args.id) || '').trim();
    if (!isUuid(id)) bad('Suala halijachaguliwa. / No issue chosen.');
    const navs = navsFor(user);
    if (!navs.includes('issues') && !navs.includes('issuerep')) {
      let own;
      try {
        own = await fetchAll(() => db.from('issues').select('id, staff_code').eq('id', id));
      } catch (e) {
        if (!tableMissing(e)) throw e;
        return { ok: true, notes: [], notReady: true };
      }
      const r = own.find(x => String(x.id) === id);
      if (!r || String(r.staff_code || '') !== String(user.code || '')) bad('Suala halipo. / That issue no longer exists.');
    }
    let rows;
    try {
      rows = await fetchAll(() => db.from('issue_notes').select('at, by_name, note, change').eq('issue_id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, notes: [] };
    }
    return { ok: true, notes: rows.map(n => ({ at: n.at ? Date.parse(n.at) : null, by: n.by_name || '',
      note: n.note || '', change: n.change || '' })).sort((x, y) => (x.at || 0) - (y.at || 0)) };
  },

  /** MOVE IT. The desk changes status, assignment, references and the verified tick, and
      writes the note that explains the move; a raiser may only add a note to their own issue
      ("here is the document"). Resolving needs a resolution; escalating tells the GM.
      Budget: 1 keyed read (shared with audited() via __auditCtx) + 1 keyed update + 1
      issue_notes insert when there is a note or a status change + 1 audit_log insert -- 4
      trips, not 6 (was the worst of the nine: two DIFFERENT bugs used to hide in this one --
      see AUDIT_DIFF.issueUpdate's to_name fix, without which the before/after read was
      refused outright on any migrated database and every diff here was silently dropped). */
  async issueUpdate(db, user, args) {
    requireAnyNav(user, ['issuereq', 'issues']);
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Suala halijachaguliwa. / No issue chosen.');
    let rows;
    try {
      rows = (await issueSelect(db, cols => db.from('issues').select(cols).eq('id', id))).rows;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(ISSUE_NOT_READY);
    }
    const row = rows.find(r => String(r.id) === id);
    const desk = navsFor(user).includes('issues');
    /* NOT YOURS reads as NOT THERE, and a raiser who is not the desk may only talk. */
    if (!row || (!desk && String(row.staff_code || '') !== String(user.code || ''))) bad('Suala halipo. / That issue no longer exists.');
    if (args.__auditCtx) args.__auditCtx.before = row;
    const note = S(a.note, 2000);
    const at = new Date().toISOString();
    const patch = { updated_by: user.name || '', updated_at: at };
    let change = null;
    if (desk) {
      if (a.status != null && a.status !== '') {
        const status = String(a.status).trim().toLowerCase();
        if (!ISSUE_STATES.includes(status)) bad('Hali si sahihi. / Unknown status.');
        if (status !== row.status) {
          change = row.status + '>' + status;
          patch.status = status;
          if (status === 'resolved') {
            const resolution = S(a.resolution, 2000) || String(row.resolution || '');
            if (!resolution) bad('Andika jinsi lilivyotatuliwa. / Say how it was resolved.');
            patch.resolution = resolution; patch.resolved_by = user.name || ''; patch.resolved_at = at;
          } else if (row.status === 'resolved') {
            // Reopened: the closing stamps go, the resolution text stays as history.
            patch.resolved_by = null; patch.resolved_at = null;
          }
          if (status === 'escalated') { patch.escalated_by = user.name || ''; patch.escalated_at = at; }
        }
      }
      if (a.resolution != null && !patch.resolution && S(a.resolution, 2000)) patch.resolution = S(a.resolution, 2000);
      if (a.assignedTo != null) patch.assigned_to = S(a.assignedTo, 80) || null;
      if (a.referredTo != null) patch.referred_to = S(a.referredTo, 60) || null;
      if (a.externalRef != null) patch.external_ref = S(a.externalRef, 80) || null;
      if (a.verified != null) patch.verified = a.verified === true;
    }
    if (!note && !change && Object.keys(patch).length === 2) bad('Hakuna kilichobadilika. / Nothing to save.');
    if (args.__auditCtx) args.__auditCtx.afterPatch = patch;
    /* GUARDED on what was read, so two desks cannot silently overwrite each other's move. */
    const { data, error } = await db.from('issues').update(patch).eq('id', id).eq('updated_at', row.updated_at).select('id');
    if (error) throw new Error(error.message);
    if (!data || !data.length) bad('Suala hili limebadilishwa na mtu mwingine sasa hivi — lifungue upya. / Somebody else just changed this issue; reopen it.');
    if (note || change) {
      const { error: nErr } = await db.from('issue_notes').insert([{ issue_id: id, at, by_code: user.code || null,
        by_name: user.name || '', note: note || (change ? change.replace('>', ' → ') : ''), change }]);
      if (nErr) throw new Error(nErr.message);
    }
    let mail = { sent: false, reason: '' };
    if (patch.status === 'escalated') {
      mail = await sendMail(db, { toKey: 'GM_EMAIL',
        subject: 'HOOPLOAN — suala limepandishwa / issue escalated (' + row.department + '): ' + (row.title || ''),
        html: noticeHtml('Suala limepandishwa / Issue escalated', [
          ['Kichwa / Title', row.title || ''], ['Idara / Department', row.department || ''],
          ['Kuhusu / About', (row.subject_type ? row.subject_type + ' ' : '') + (row.subject || '—')],
          ['Ameleta / Raised by', row.staff_name || ''], ['Amepandisha / Escalated by', user.name || ''],
          ['Maelezo / Note', note || '—'],
        ], 'Fungua Dawati la masuala. / Open the issues desk.') });
    }
    return { ok: true, id, status: patch.status || row.status, change, emailed: mail.sent, emailNote: mail.sent ? '' : mail.reason };
  },

  /** THE LOG BOOK. A period by the date raised, every department, with the widgets the CEO
      and a department head ask across a desk: how many, how many still open, how long they
      take, and where the oldest open one sits.
      THE PERIOD IS THE QUERY. `raised_at` is a timestamp, not a date, so the upper bound
      needs the end of that day the same way auditList (api/_lib/audit.js) already does it --
      `to + 'T23:59:59.999Z'` -- or a request raised at 14:00 on the last day of the period
      would compare as greater than the bare date and be dropped. Department and status stay
      as JS filters on the (now much smaller) result: they are lenses on the period, not the
      period itself, and pushing every combination into the query would be a filter per click
      for a saving the date bound already delivers. Budget: 1 round trip either way; a bounded
      week reads that week, not the quarter behind it. */
  async issueReport(db, user, args) {
    requireNav(user, 'issuerep');
    const a = args || {};
    const from = isDay(a.from) ? String(a.from) : null;
    const to = isDay(a.to) ? String(a.to) : null;
    const dept = K(a.department).replace(/ /g, '_');
    const want = String(a.status || '').trim();
    let rows;
    try {
      const build = cols => {
        let q = db.from('issues').select(cols);
        if (from) q = q.gte('raised_at', from);
        if (to) q = q.lte('raised_at', to + 'T23:59:59.999Z');
        return q;
      };
      rows = (await issueSelect(db, build)).rows;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, totals: {}, departments: ISSUE_DEPTS };
    }
    const all = rows.map(r => issueRow(r, user.code));
    const inPeriod = all.filter(r => !dept || r.department === dept);
    const shown = inPeriod.filter(r => !ISSUE_STATES.includes(want) || r.status === want)
      .sort((x, y) => (y.at || 0) - (x.at || 0));
    const resolved = inPeriod.filter(r => r.status === 'resolved');
    const open = inPeriod.filter(r => r.status !== 'resolved');
    const byDept = ISSUE_DEPTS.map(d => ({ department: d,
      count: inPeriod.filter(r => r.department === d).length,
      open: inPeriod.filter(r => r.department === d && r.status !== 'resolved').length,
      resolved: inPeriod.filter(r => r.department === d && r.status === 'resolved').length,
    })).filter(x => x.count);
    return { ok: true, rows: shown, departments: ISSUE_DEPTS,
      totals: {
        count: inPeriod.length,
        open: open.filter(r => r.status === 'open').length,
        waiting: open.filter(r => r.status === 'waiting').length,
        escalated: open.filter(r => r.status === 'escalated').length,
        resolved: resolved.length,
        // Mean days from raised to resolved, for what was resolved in the period.
        avgDays: resolved.length ? Math.round(resolved.reduce((s, r) => s + r.ageDays, 0) / resolved.length) : 0,
        oldestOpenDays: open.reduce((m, r) => Math.max(m, r.ageDays), 0),
        byDept,
      } };
  },

  /* =====================================================================================
     TOP-UPS / CREDIT SALES -- request, verify, pay, unlock.
     =====================================================================================
       Finance SOP B.1  the request WITH proof of the client's upfront payment
       Finance SOP B.2  "VERIFY THE IMEI NUMBER before processing the payment"
       Finance SOP B.3  verify the payer's name against bank/mobile-money records
       Finance SOP B.4  calculate the balance to complete the full phone price
       Finance SOP B.5  "Send the top-up payment IMMEDIATELY so the system can unlock the
                         device for the client -- THIS STEP MUST NEVER BE DELAYED"
       Finance SOP B.6  confirm with the agent/client that the device has been unlocked
       Finance SOP B    the Top-Up Audit Checklist, filed against every transaction

     B.5 IS THE ONLY STEP IN ANY OF THESE SOPs WITH THE WORDS "MUST NEVER BE DELAYED", and it
     is why this is a table rather than a WhatsApp thread. A customer whose phone stays locked
     after they have paid is the worst thing this company can do to somebody, and the only way
     to stop that happening quietly is to make the waiting visible and count the minutes.

     FOUR STAMPS, NOT ONE STATUS: requested, verified, paid, unlocked. The gap between any two
     of them is somebody's afternoon, and a single status column cannot show a gap.

     Two navs: `topupreq` asks and reads its own, `topups` is Finance's desk. */

  /** Anybody who may ask, and the desk (which files one when an agent phones it in). */
  async topupRequest(db, user, args) {
    requireAnyNav(user, ['topupreq', 'topups']);
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    /* B.2: the IMEI is the thing every later step is checked against, so it is the one field
       with no way round it. */
    const imei = String(a.imei == null ? '' : a.imei).replace(/\D/g, '');
    if (!imei) bad('Weka IMEI ya simu. / Give the phone IMEI (SOP B.2).');
    if (imei.length < 14 || imei.length > 17) bad('IMEI si sahihi. / That IMEI is not a valid length.');
    const paid = Math.round(num(a.paidAmount));
    if (!(paid > 0)) bad('Weka kiasi alicholipa mteja. / Enter what the client paid up front (SOP B.1).');
    if (paid > 1e9) bad('Kiasi si sahihi. / That amount is not a payment.');
    /* B.4: the balance is only a fact alongside the price it was worked out from, so the price
       is looked up from the loan book where it is known and both are stored. */
    let price = a.price == null || String(a.price).trim() === '' ? null : Math.round(num(a.price));
    if (price == null) {
      try {
        const { data } = await db.from('watu_loans').select('price, client_name').eq('imei', imei).maybeSingle();
        if (data && data.price != null) price = Math.round(num(data.price));
        if (data && data.client_name && !a.customer) a.customer = data.client_name;
      } catch (e) { price = null; }
    }
    const at = new Date().toISOString();
    const row = {
      requested_at: at, updated_at: at,
      staff_code: user.code || null, staff_name: user.name || '', staff_role: user.role || '',
      imei, customer: S(a.customer, 160) || null, customer_phone: S(a.customerPhone, 60) || null,
      payer_name: S(a.payerName, 160) || null, paid_amount: paid,
      proof_ref: S(a.proofRef, 200) || null,
      price, balance: price == null ? null : Math.max(0, price - paid),
      status: 'requested', updated_by: user.name || '',
    };
    const { data, error } = await db.from('topups').insert([row]).select('id');
    if (error) {
      if (tableMissing(error)) bad(TOPUP_NOT_READY);
      throw new Error(error.message);
    }
    const id = data && data[0] ? String(data[0].id) : null;
    const mail = await sendMail(db, { toKey: 'TOPUP_EMAIL',
      subject: 'HOOPLOAN — top-up inasubiri / top-up waiting: ' + imei,
      html: noticeHtml('Top-up inasubiri malipo / A top-up is waiting', [
        ['IMEI', imei], ['Mteja / Customer', row.customer || '—'],
        ['Amelipa / Client paid', 'TZS ' + money0(paid)],
        ['Bei / Price', price == null ? '—' : 'TZS ' + money0(price)],
        ['Salio / Balance', row.balance == null ? '—' : 'TZS ' + money0(row.balance)],
        ['Amelipa nani / Payer', row.payer_name || '—'], ['Uthibitisho / Proof', row.proof_ref || '—'],
        ['Ameomba / Requested by', user.name || ''],
      ], 'SOP B.5: malipo haya hayapaswi kucheleweshwa — simu ya mteja imefungwa. '
       + '/ SOP B.5: this payment must never be delayed; the customer’s phone is locked.') });
    return { ok: true, id, imei, price, balance: row.balance,
      emailed: mail.sent, emailNote: mail.sent ? '' : mail.reason };
  },

  /** The asker's own top-ups. */
  async topupMine(db, user) {
    requireNav(user, 'topupreq');
    let rows;
    try {
      rows = await fetchAll(() => db.from('topups').select(TOPUP_COLS).eq('staff_code', user.code || '~none~'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true };
    }
    const now = Date.now();
    return { ok: true, rows: rows.map(r => topupRow(r, user.code, now)).sort(topupWaitFirst) };
  },

  /** THE DESK. Waiting first, longest-waiting first among those, because that is the only
      order a rule that says "must never be delayed" can be served by.
      THE DEFAULT OPEN READS ONLY THE LIVE QUEUE. This is what three hundred officers'
      "Zinaendelea / Live" tab shows all day, and it used to cost the whole history of every
      top-up ever finished to answer it. `unlocked`/`rejected` are done business -- B.5's
      whole point is what is STILL waiting -- so the default read now asks Postgres for
      TOPUP_LIVE directly rather than the table. The one thing the default view still shows
      from outside that set is the "Zimefunguliwa" tile's running total (public/portal.html
      draws it on every open, not only when that tile is picked), so that ONE number is a
      HEAD count -- no rows, one indexed count -- rather than a second full read.
      `state: 'all'` keeps the old, unfiltered read: something that already asked for
      everything is not the case this fix is for. A single named state (a tile drill-down,
      e.g. 'unlocked') also keeps the old full read, because the tiles beside that list must
      keep showing an honest count of every OTHER status too, which only a full read can
      answer without a trip per status. Budget: 2 round trips for the default open (the live
      rows, the one head count) where this used to be 1 that read the whole table; unchanged
      for 'all' and for a single named state. */
  async topupQueue(db, user, args) {
    requireNav(user, 'topups');
    const a = args || {};
    const want = String(a.state || '').trim();
    let rows;
    try {
      if (!want) {
        rows = await fetchAll(() => db.from('topups').select(TOPUP_COLS).in('status', TOPUP_LIVE));
      } else {
        rows = await fetchAll(() => db.from('topups').select(TOPUP_COLS));
      }
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true,
        counts: { requested: 0, verified: 0, paid: 0, unlocked: 0, waiting: 0 },
        checks: TOPUP_CHECKS.map(([js, , label]) => ({ key: js, label })) };
    }
    const now = Date.now();
    const all = rows.map(r => topupRow(r, user.code, now));
    const shown = all
      .filter(r => want === 'all' ? true : want ? r.status === want
        : (r.status !== 'unlocked' && r.status !== 'rejected'))
      .sort(topupWaitFirst);
    const waiting = all.filter(r => r.status === 'requested' || r.status === 'verified');
    /* The default read never carries an unlocked row, so the tile beside "Live" that still
       shows how many have EVER been unlocked needs its own tiny count -- 0 rows, 1 trip. */
    let unlocked;
    if (!want) {
      const { count } = await db.from('topups').select('id', { count: 'exact', head: true }).eq('status', 'unlocked');
      unlocked = num(count);
    } else {
      unlocked = all.filter(r => r.status === 'unlocked').length;
    }
    return { ok: true, rows: shown,
      checks: TOPUP_CHECKS.map(([js, , label]) => ({ key: js, label })),
      counts: {
        requested: all.filter(r => r.status === 'requested').length,
        verified: all.filter(r => r.status === 'verified').length,
        paid: all.filter(r => r.status === 'paid').length,
        unlocked,
        waiting: waiting.length,
        // The number B.5 exists to keep at zero: the longest anybody is currently waiting.
        longestWaitMins: waiting.reduce((mx, r) => Math.max(mx, r.waitedMins || 0), 0),
      } };
  },

  /** MOVE ONE (SOP B.2-B.6). Verifying, paying and confirming the unlock are three different
      acts by possibly three different people, so each is its own step with its own stamp.
      Budget: 1 keyed read (shared with audited() via __auditCtx) + 1 keyed update + 1
      audit_log insert -- 3 trips, not 5 (the postgres-war audit's own measured example). */
  async topupUpdate(db, user, args) {
    requireNav(user, 'topups');
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Top-up haijachaguliwa. / No top-up chosen.');
    let rows;
    try {
      rows = await fetchAll(() => db.from('topups').select(TOPUP_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(TOPUP_NOT_READY);
    }
    const row = rows.find(r => String(r.id) === id);
    if (!row) bad('Top-up haipo. / That top-up no longer exists.');
    if (args.__auditCtx) args.__auditCtx.before = row;
    if (row.status === 'unlocked') bad('Top-up hii imekamilika. / That top-up is already complete.');
    const step = String(a.step || '').trim().toLowerCase();
    const at = new Date().toISOString();
    const patch = { updated_by: user.name || '', updated_at: at };
    const comment = S(a.comment, 2000);

    if (step === 'verify') {
      /* B.2 AND B.3 ARE ONE STEP AND BOTH ARE REQUIRED. Verifying "the IMEI" without checking
         who actually paid is how a top-up gets sent against somebody else's money. */
      if (a.imeiOk !== true) bad('Thibitisha IMEI kwanza (SOP B.2). / Confirm the IMEI first.');
      if (a.payerOk !== true) bad('Thibitisha jina la mlipaji dhidi ya benki (SOP B.3). / Confirm the payer against the bank record.');
      patch.status = 'verified'; patch.verified_by = user.name || ''; patch.verified_at = at;
      if (a.payerName != null && S(a.payerName, 160)) patch.payer_name = S(a.payerName, 160);
      if (a.price != null && String(a.price).trim() !== '') {
        const price = Math.round(num(a.price));
        if (!(price >= 0)) bad('Bei si sahihi. / That is not a price.');
        patch.price = price;
        patch.balance = Math.max(0, price - num(row.paid_amount));
      }
    } else if (step === 'pay') {
      if (row.status !== 'verified') bad('Thibitisha kwanza kabla ya kulipa (SOP B.2/B.3). / Verify it before paying.');
      const ref = S(a.paymentRef, 120);
      if (!ref) bad('Andika kumbukumbu ya malipo. / Give the payment reference.');
      patch.status = 'paid'; patch.paid_by = user.name || ''; patch.paid_at = at; patch.payment_ref = ref;
    } else if (step === 'unlock') {
      /* B.6: somebody actually rang the customer. Recording an unlock nobody confirmed is the
         one lie this table exists to prevent. */
      if (row.status !== 'paid') bad('Simu haiwezi kufunguliwa kabla ya malipo. / It cannot be unlocked before it is paid.');
      if (a.confirmed !== true) bad('Thibitisha na mteja au ajenti kuwa simu imefunguliwa (SOP B.6). / Confirm with the customer that the phone opened.');
      patch.status = 'unlocked'; patch.unlocked_by = user.name || ''; patch.unlocked_at = at;
    } else if (step === 'reject') {
      if (!comment) bad('Sababu inahitajika ukikataa. / A reason is required when rejecting.');
      patch.status = 'rejected';
    } else if (step !== 'note') {
      bad('Hatua si sahihi. / Unknown step.');
    }
    if (comment) patch.comment = comment;
    for (const [js, col] of TOPUP_CHECKS) if (a.checks && a.checks[js] === true) patch[col] = true;
    if (Object.keys(patch).length === 2) bad('Hakuna kilichobadilika. / Nothing to save.');
    if (args.__auditCtx) args.__auditCtx.afterPatch = patch;
    /* GUARDED on the status that was read, so two desks cannot both pay the same top-up. */
    const { data, error } = await db.from('topups').update(patch)
      .eq('id', id).eq('status', row.status).select('id');
    if (error) throw new Error(error.message);
    if (!data || !data.length) bad('Top-up hii imebadilishwa na mtu mwingine sasa hivi. / Somebody else just changed this top-up.');
    return { ok: true, id, status: patch.status || row.status };
  },

  /* =====================================================================================
     AGING BY SYNCHRONISATION -- the locked phones our server is not pinging.
     =====================================================================================
       "Issuing of stock at stock request, by using the devices synchronization we should get
        a report of never synced by days, so sortable columns of aging stock by synchronisation
        for locked phones -- here we easily trace the phones that our system is not pinging
        (could have been frauded / software booted to remove lock), so now way forward stock
        verification will require stock holders to always connect to the internet the stock
        they hold so that we analyze which phones are not syncing"

     THE AGING TRACKER ALREADY ASKS HOW LONG A PHONE HAS SAT ON A SHELF. This asks a different
     question about the same phones: how long since it last SPOKE TO US. A handset that is
     locked and has stopped beating is either off, or somewhere with no network, or no longer
     locked at all -- and the third case is the one this exists to find.

     IT DOES NOT ACCUSE. A boxed phone at the station is offline for weeks by design, and a
     region with no coverage is not a fraud. What the report does is make the silence VISIBLE
     and attach a NAME to it, so stock verification has something to ask about. The word used
     on screen is "hazipigi ripoti" -- not reporting -- and never "stolen".

     SILENCE IS MEASURED FROM TWO CLOCKS, because one of them lies. A phone locked five minutes
     ago has not had time to confirm anything, and counting it as silent would bury the real
     cases under every lock ordered today. So a row is only SUSPECT once the silence has
     outlasted the order that caused it. */

  /* Budget: 1 devices read (full operational columns: state, reported, last_seen, state_at,
     released_at) + 1 hoop_aged_stock read + syncAlertDays' own settings read.
     NOT MEMOISED (postgres-war FIX 6 -- considered and declined): its answer is not a pure
     function of what stock-index.js's memo holds. That memo's ONLY `devices` fact is a Set of
     which IMEIs exist (oldStockIndex's own need); this reads five live/operational columns
     off every row, so reusing the memo would mean widening it to carry those columns for the
     other eight callers that never asked for them, or maintaining two different `devices`
     shapes under one cache key. hoop_aged_stock's columns DO match getAgingAux's, but pairing
     a memoised hoop_aged_stock with a fresh devices read buys nothing here -- devices is the
     bigger of the two reads and stays live regardless. Already cheap (4 trips / 2,300 rows
     measured, ceiling 6 / 3,450): leave, and ask again if a real deployment measures it
     costing more than that. */
  async syncAging(db, user, args) {
    /* Three desks need this and it is a read: the store keeper who will chase the handset,
       the desk issuing stock against it, and whoever reads the tracker. */
    requireAnyNav(user, ['stockrep', 'stockappr', 'devlock']);
    const a = args || {};
    const now = Date.now();
    const alertDays = await syncAlertDays(db);

    let devs = [];
    let notReady = false;
    try {
      devs = await fetchAll(() => db.from('devices')
        .select('imei, item, holder, state, reported, last_seen, state_at, released_at'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      notReady = true;
    }
    /* WHO IS ANSWERABLE FOR IT. devices.holder is stamped once, at enrolment, from the stock
       report of that day; the aged-stock file is re-uploaded daily and is therefore the
       current answer. The newest as_of wins, and the enrolment stamp is the fallback. */
    let aged = [];
    try {
      aged = await fetchAll(() => db.from('hoop_aged_stock').select('serial, agent, item, age_days, as_of'));
    } catch (e) { aged = []; }
    const latestAsOf = aged.reduce((mx, r) => (r.as_of && String(r.as_of) > mx ? String(r.as_of) : mx), '');
    const agedBy = new Map();
    for (const r of aged) {
      if (latestAsOf && String(r.as_of || '') !== latestAsOf) continue;
      agedBy.set(String(r.serial), r);
    }

    const want = String(a.state || 'locked').trim();
    const dayOf = ms => Math.floor((now - ms) / 86400000);
    const rows = devs
      .filter(r => (want === 'all' ? true : String(r.state || '') === want))
      .map(r => {
        const seen = r.last_seen ? Date.parse(r.last_seen) : null;
        const ordered = r.state_at ? Date.parse(r.state_at) : null;
        const st = agedBy.get(String(r.imei)) || null;
        const days = seen ? Math.max(0, dayOf(seen)) : null;
        const sinceOrder = ordered ? Math.max(0, dayOf(ordered)) : null;
        /* NOT YET SUSPECT: the order is younger than the silence we would need to see. A phone
           locked this morning is not evidence of anything. */
        const ripe = sinceOrder == null || sinceOrder >= alertDays;
        return {
          imei: String(r.imei), item: r.item || (st && st.item) || '',
          holder: (st && st.agent) || r.holder || '',
          state: r.state || '', reported: r.reported || '',
          seenAt: seen, days,
          neverSeen: !seen,
          orderedAt: ordered, sinceOrderDays: sinceOrder,
          // The stock's OWN age, so one row answers both questions at once.
          agedDays: st && st.age_days != null ? num(st.age_days) : null,
          suspect: ripe && (days == null || days >= alertDays),
        };
      })
      /* WORST FIRST, and a phone that has never spoken is the worst there is: it is the one
         whose lock was possibly never applied at all. */
      .sort((x, y) => (y.neverSeen ? 1 : 0) - (x.neverSeen ? 1 : 0)
        || (y.days || 0) - (x.days || 0)
        || (y.agedDays || 0) - (x.agedDays || 0));

    const shown = String(a.holder || '').trim()
      ? rows.filter(r => K(r.holder) === K(a.holder)) : rows;

    /* PER HOLDER, because that is who stock verification actually sits down with. */
    const byHolder = {};
    for (const r of rows) {
      const k = r.holder || '(hakuna / unknown)';
      const g = byHolder[k] || (byHolder[k] = { holder: k, held: 0, quiet: 0, never: 0, worstDays: 0 });
      g.held++;
      if (r.suspect) g.quiet++;
      if (r.neverSeen) g.never++;
      if (r.days != null && r.days > g.worstDays) g.worstDays = r.days;
    }

    const band = (lo, hi) => rows.filter(r => r.days != null && r.days >= lo && (hi == null || r.days < hi)).length;
    return { ok: true, notReady, alertDays, asOf: now, state: want,
      holders: [...new Set(rows.map(r => r.holder).filter(Boolean))].sort(),
      rows: shown.slice(0, 2000),
      shown: shown.length,
      byHolder: Object.values(byHolder).sort((x, y) => (y.quiet - x.quiet) || (y.held - x.held)),
      counts: {
        total: rows.length,
        never: rows.filter(r => r.neverSeen).length,
        suspect: rows.filter(r => r.suspect).length,
        // The bands the table sorts into, so a distribution is readable without the rows.
        over30: band(30, null), d14: band(14, 30), d7: band(7, 14), d3: band(3, 7), fresh: band(0, 3),
        /* NEVER SPOKEN AND LONG SINCE ORDERED -- the sharpest line in the report. The lock was
           ordered, the handset has never once contacted us, and enough time has passed that
           "it has not got round to it" has stopped being an explanation. */
        neverAndRipe: rows.filter(r => r.neverSeen && r.suspect).length,
      } };
  },

  /* =====================================================================================
     OLD STOCK -- what we hold, have never locked, and are going out to find.
     =====================================================================================
       "We'll conduct ground visits to all our previous agents and lock all stock we find, and
        once a stock in OLD STOCK is enrolled into our lock then it moves to list of NEW STOCK."

     This is a worklist, so it is ordered like one: oldest first, and grouped by the person a
     visit is actually made to. The counts say how the visits are going -- how many have since
     been locked or sold -- because a list that only shrinks tells you nothing about whether it
     is shrinking for the right reason.
     ===================================================================================== */
  /* Budget: 1 hoop_agents read (union columns, shared with stockAllow and syncStaffFromStock
     below -- FIX 2 of the postgres-war audit, was 3) + the shared aux memo behind
     oldStockIndex (0 trips warm) + 1 fresh old_stock read + up to ~15 grouped location-stamp
     writes (self-heals once per place, not per handset) + syncStaffFromStock's own writes.
     Measured on the fixture: 56 trips -> see test/pgwar-stock.test.mjs for the new count. */
  async oldStock(db, user, args) {
    requireNav(user, 'oldstock');
    const a = args || {};
    /* ONE hoop_agents READ FOR THE WHOLE CLICK.
       -----------------------------------------------------------------------------------
       oldStockIndex's branch fallback, stockAllow's RSM/TEAM LEADER descendants walk and
       syncStaffFromStock's own-register check each used to fetch this register separately
       -- three trips for one open. The union of every column any of the three reads is
       asked for once, here, and handed to all three; each still falls back to its own
       standalone read when called without it (oldStockHolder, oldStockRound). */
    let agents = [];
    try { agents = await fetchAll(() => db.from('hoop_agents').select('phone, name, role, branch, manager')); }
    catch (e) {
      // Pre-targets-migration: no `manager` column. The other four are foundational and
      // always there, so narrow rather than losing the branch/role data every reader here
      // still needs -- a missing MANAGER must not read as a missing REGISTER.
      if (/manager/i.test(String((e && e.message) || ''))) {
        try { agents = await fetchAll(() => db.from('hoop_agents').select('phone, name, role, branch')); }
        catch (ignored) { agents = []; }
      } else { agents = []; }
    }
    const idx = await oldStockIndex(db, { agents });
    /* THE PLACE IS WRITTEN DOWN THE FIRST TIME IT IS WORKED OUT.
       -----------------------------------------------------------------------------------
         "we always fall to another alternative if that data is not somewhere, and if such
          data is permanent stamp it permanent rather always fetching yet watu deletes the
          data per time"

       Same axis as the NEW STOCK sale audit, and for the same reason: the feed underneath
       DELETES. A location derived from the loan book is true today and gone the morning Watu
       trims that agent's rows out of its export -- so it is captured here, once, and read off
       the row for ever after. Only rows that gained something are written; on a settled
       morning that is none of them.

       A VIEW-ONLY CODE STAMPS NOTHING, and neither does a database that has not run the
       migration. Both simply read what is there, which is the same rule the sale audit
       follows. */
    let placed = 0;
    let placeNote = '';
    if (idx.hasLoc && !idx.notReady && !isReadOnly(user)) {
      const fresh = idx.rows.filter(r => r.locNew && r.location);
      /* UPDATE, NOT UPSERT, AND THE DIFFERENCE COST A DAY.
         ---------------------------------------------------------------------------------
         This was an upsert carrying only {imei, location, location_from, updated_at}, which
         PostgREST turns into INSERT ... ON CONFLICT (imei) DO UPDATE. Postgres checks NOT
         NULL against the PROPOSED tuple before it ever looks for the conflict -- and
         `as_of` is `date not null` with no default -- so every batch was refused for a row
         that already existed and only needed one column changed. Nothing was ever stamped.

         Every row here exists by definition: it was read out of this table a moment ago.
         There is nothing to insert, so nothing should pretend there might be.

         GROUPED BY THE VALUE so this is fifteen writes and not two thousand. Every handset
         a holder has takes the same place, and there are only as many distinct places as
         the register knows about. */
      const byPlace = new Map();
      for (const r of fresh) {
        const k = r.location + '\u0000' + r.locFrom;
        if (!byPlace.has(k)) byPlace.set(k, []);
        byPlace.get(k).push(r.imei);
      }
      const at = new Date().toISOString();
      outer:
      for (const [k, imeis] of byPlace) {
        const cut = k.indexOf('\u0000');
        const patch = { location: k.slice(0, cut), location_from: k.slice(cut + 1), updated_at: at };
        for (let i = 0; i < imeis.length; i += 200) {
          const slice = imeis.slice(i, i + 200);
          const { error } = await db.from('old_stock').update(patch).in('imei', slice);
          /* POSTGREST REFUSES BY RESOLVING, NOT BY THROWING -- and a refusal that is
             swallowed is how this went unnoticed in the first place: the pane reported
             nothing stamped, which reads exactly like nothing NEEDED stamping. The list
             still opens either way, so the failure is carried on the answer rather than
             thrown, but it is never silent again. */
          if (error) {
            placed = 0;
            placeNote = 'Mahali hapakuhifadhiwa: ' + String(error.message || 'imekataliwa')
              + ' / Locations could not be saved — the list still reads, but nothing was '
              + 'written down.';
            break outer;
          }
          placed += slice.length;
        }
      }
    }
    /* THE FENCE: an RSM sees their region, an agent their own hands, the desk and ADMIN all
       -- see stockAllow. Applied before every count, so a fenced code's numbers are theirs. */
    const allow = await stockAllow(db, user, { agents });
    const open = allow ? idx.open.filter(r => allow(r.agent, r.agent, r.rsm)) : idx.open.slice();
    // Who the stock names becomes a system user -- off the WHOLE list, before the fence (see newStock).
    const staffSync = await syncStaffFromStock(db, user, idx.open.map(r => ({ rsm: r.rsm, rsmPhone: r.rsmPhone, agent: r.agent, agentPhone: r.agentPhone })), { agents });
    const q = String(a.q == null ? '' : a.q).replace(/\D/g, '');
    const who = K(a.agent || '');
    const boss = K(a.rsm || '');
    /* PIVOT BY WHERE IT IS, not only by whose it is. An RSM's round can cross three towns and
       a town's round can cross three RSMs -- which is the whole reason this was asked for. */
    const place = K(a.location || '');
    const shown = open.filter(r => {
      if (q && !String(r.imei).includes(q)) return false;
      if (who && K(r.agent) !== who) return false;
      if (boss && K(r.rsm) !== boss) return false;
      if (place && K(r.location) !== place) return false;
      return true;
    }).sort((x, y) => (y.age == null ? -1 : y.age) - (x.age == null ? -1 : x.age)
      || String(x.agent).localeCompare(String(y.agent))
      || String(x.imei).localeCompare(String(y.imei)));

    /* PER HOLDER, because that is who a ground visit is made to -- one row per journey, with
       the oldest piece on it so the worst trip is obvious before anybody sets off. */
    const byAgent = new Map();
    for (const r of open) {
      const k = nameKey(r.agent) || '?';
      let g = byAgent.get(k);
      if (!g) {
        /* `key` travels with the row so a number pressed on this board asks for the SAME group
           it was counted from. Sending the display name back instead would break on the one
           row that has no name -- "(hakuna jina)" is a label, not a holder, and looking it up
           would find nobody while the count beside it says three. */
        g = { key: k, agent: r.agent || '(hakuna jina / unnamed)', phone: r.agentPhone || '',
          rsm: r.rsm || '', rsmPhone: r.rsmPhone || '',
          /* A holder is in one place, so the group takes the first one that answers. Where
             nothing does it stays blank and the pane says so -- a van is sent on this. */
          location: r.location || '', locFrom: r.locFrom || '',
          pieces: 0, oldest: 0, over90: 0 };
        byAgent.set(k, g);
      }
      g.pieces++;
      if (r.age != null && r.age > g.oldest) g.oldest = r.age;
      if (r.age != null && r.age >= 90) g.over90++;
    }
    /* THE HOLDERS NOBODY CAN PLACE, which is a worklist of PEOPLE and not of handsets: the
       branch is set on a person, and one edit answers every phone they carry. Sorted by RSM
       and then by size, because it is worked down by ringing each RSM and asking where their
       people are -- so their names need to sit together. */
    const noPlace = [...byAgent.values()].filter(g => !g.location)
      .sort((x, y) => String(x.rsm || '').localeCompare(String(y.rsm || ''))
        || (y.pieces - x.pieces)
        || String(x.agent || '').localeCompare(String(y.agent || '')));
    /* AND THE PIVOT BY PLACE ITSELF, which is what the location column was asked for.
       -------------------------------------------------------------------------------------
         "add location column in old stock since this operation to visit it is better when we
          can pivot by not just RSM but location too"

       A COLUMN AND A FILTER ARE NOT A PIVOT. Both of those answer "where is THIS one", asked
       one row at a time. Planning a round asks the opposite question -- "how much is in this
       town, how many people, and whose are they" -- and the only way to get that out of a
       filter is to pick each place in turn and write the totals down on paper.

       COUNTED FROM THE HANDSETS, never from the holder board. A place is a bag of phones; the
       holder board takes ONE location per person, so a holder whose rows disagree (one handset
       with a place written on it, the rest worked out) would be counted whole into whichever
       one that board happened to see first.

       THE RSMs RIDE ALONG because a town's round crossing three RSMs is the exact thing this
       pivot exists to show -- they are who has to be rung before a van goes anywhere.

       AND THE UNPLACED PILE IS A ROW, kept last. Leaving it out would make a pivot whose bars
       do not add up to the total on the tile above it, which is how a board stops being
       believed. It sorts last wherever its size would have put it, because it is not a
       destination. */
    const placeTally = new Map();
    for (const r of open) {
      const k = r.location || '';
      let g = placeTally.get(k);
      if (!g) {
        g = { key: k, location: r.location || '', pieces: 0, oldest: 0, over90: 0,
          holderSet: new Set(), rsmSet: new Set() };
        placeTally.set(k, g);
      }
      g.pieces++;
      if (r.age != null && r.age > g.oldest) g.oldest = r.age;
      if (r.age != null && r.age >= 90) g.over90++;
      g.holderSet.add(nameKey(r.agent) || '?');
      if (r.rsm) g.rsmSet.add(r.rsm);
    }
    const placeRows = [...placeTally.values()].map(g => ({
      key: g.key, location: g.location, pieces: g.pieces, oldest: g.oldest, over90: g.over90,
      holders: g.holderSet.size, rsms: [...g.rsmSet].sort(),
    })).sort((x, y) => (x.location ? 0 : 1) - (y.location ? 0 : 1)   // the unplaced pile last
      || y.pieces - x.pieces                                          // then the biggest trip
      || y.oldest - x.oldest
      || String(x.location).localeCompare(String(y.location)));
    const band = (lo, hi) => open.filter(r => r.age != null && r.age >= lo && (hi == null || r.age < hi)).length;
    return { ok: true, notReady: idx.notReady,
      notReadyNote: idx.notReady ? OLDSTOCK_NOT_READY : '',
      asOf: Date.now(), q, agent: String(a.agent || ''), rsm: String(a.rsm || ''),
      location: String(a.location || ''), hasLoc: idx.hasLoc, placed, placeNote, staffSync,
      fence: allow ? allow.info : null,
      rows: shown.slice(0, 2000), shown: shown.length,
      agents: [...new Set(open.map(r => r.agent).filter(Boolean))].sort(),
      rsms: [...new Set(open.map(r => r.rsm).filter(Boolean))].sort(),
      locations: [...new Set(open.map(r => r.location).filter(Boolean))].sort(),
      byAgent: [...byAgent.values()].sort((x, y) => y.oldest - x.oldest || y.pieces - x.pieces),
      byPlace: placeRows,
      byNoPlace: noPlace,
      counts: {
        open: open.length,
        /* HOW THE VISITS ARE GOING. A list that only shrinks says nothing about WHY: these two
           are the reason, and the difference between them matters -- one is a handset we now
           control, the other is one that got away and sold first. */
        locked: idx.rows.filter(r => r.lockedNow).length,
        sold: idx.rows.filter(r => r.soldNow && !r.lockedNow).length,
        listed: idx.rows.length,
        over180: band(180, null), d90: band(90, 180), d30: band(30, 90), fresh: band(0, 30),
        noAge: open.filter(r => r.age == null).length,
        holders: byAgent.size,
        /* HOW MUCH OF THE MAP IS BLANK. A pivot by place is only as good as how many rows have
           one, and that number should be visible rather than discovered by adding the bars up
           and finding they fall short. */
        noPlace: open.filter(r => !r.location).length,
        /* HOW MANY PEOPLE, not how many phones. The fix is one edit per HOLDER, so that is
           the number that says how much work is left. */
        noPlaceHolders: noPlace.length,
        places: new Set(open.map(r => r.location).filter(Boolean)).size,
      } };
  },

  /* =====================================================================================
     ONE NUMBER ON THE ROUND, OPENED.
     =====================================================================================
       "pieces, oldest and 90+ numbers in Ziara / The round at old stock -- the nos should be
        clickable to open a list of that qty displayed in the specified cell"

     A count on a worklist is a promise that something is behind it, and until now the only way
     to see what was to go back to the filter bar, pick the holder, and read the handset table
     underneath -- which also threw away whatever the pane was already narrowed to.

     ONE FUNCTION FOR ALL THREE CELLS, because they are the same question with a different
     floor under it:

       pieces   every outstanding handset this holder has     no floor
       oldest   the handset that is that old                  floor = the number shown
       90+      the ones past ninety days                     floor = 90

     `oldest` needs no special case at all: it is the MAXIMUM age in the group, so asking for
     "aged at least that" returns exactly the piece (or pieces) the cell is naming. A separate
     path for it would be a second way to answer a question this one already answers.

     IT READS THE SAME INDEX THE BOARD WAS COUNTED FROM, so the list can never disagree with
     the number that opened it -- and it ignores the pane's own filter for the same reason:
     the board is not filtered either, and a drawer that quietly dropped rows would be a count
     of five opening a list of two.
     Budget: 1 fresh old_stock read + the shared aux memo behind oldStockIndex (0 trips warm
     within its 20-30s TTL, ~5 on a miss) + its own standalone hoop_agents read for stockAllow
     (no `agents` param threaded here -- only oldStock/newStock do that, FIX 2). Measured
     cold: 8 trips / 10,071 rows (ADMIN), 9 / 11,142 (RSM). */
  async oldStockHolder(db, user, args) {
    requireNav(user, 'oldstock');
    const a = args || {};
    const idx = await oldStockIndex(db);
    const allow = await stockAllow(db, user);          // the same fence the pane applies
    const pool = allow ? idx.open.filter(r => allow(r.agent, r.agent, r.rsm)) : idx.open;
    const key = String(a.key == null ? '' : a.key);
    const min = (a.min == null || a.min === '') ? null : num(a.min);
    /* A GROUP IS A HOLDER OR A PLACE, and this is the same question either way: the outstanding
       handsets in that group, at least this old. The pivot by location grew the identical three
       numbers, and giving them their own endpoint would be a second way of answering a question
       this one already answers -- which is how two boards start disagreeing.

       SAID AS A SCOPE RATHER THAN INFERRED FROM THE VALUE, because the unplaced pile IS a
       group and its key is the empty string. Guessing "no place given, so they must mean a
       holder" would open the wrong list on the one row that matters most. */
    const scope = String(a.scope || '') === 'place' ? 'place' : 'holder';
    const place = String(a.place == null ? '' : a.place);
    const mine = scope === 'place'
      ? pool.filter(r => K(r.location || '') === K(place))
      : pool.filter(r => (nameKey(r.agent) || '?') === key);
    const rows = mine
      .filter(r => min == null || (r.age != null && r.age >= min))
      .sort((x, y) => (y.age == null ? -1 : y.age) - (x.age == null ? -1 : x.age)
        || String(x.imei).localeCompare(String(y.imei)));
    const first = mine[0] || null;
    return { ok: true, notReady: idx.notReady,
      key, min, scope, place,
      /* HOW MANY PEOPLE ARE IN IT, which is meaningless for one holder and is the first thing
         asked of a town: a hundred handsets across four holders is four visits. */
      holders: scope === 'place'
        ? new Set(mine.map(r => nameKey(r.agent) || '?')).size : 1,
      agent: first ? (first.agent || '') : '',
      phone: first ? (first.agentPhone || '') : '',
      rsm: first ? (first.rsm || '') : '',
      location: first ? (first.location || '') : '',
      /* A holder with five hundred pieces is a depot, not a visit, and a drawer is not the
         place to read five hundred rows -- the pane's own table is. The cap is said out loud
         rather than silently trimming the list under a heading that names the full count. */
      rows: rows.slice(0, 300), shown: rows.length };
  },

  /* =====================================================================================
     THE ROUND, AS A FILE SOMEBODY TAKES OUT WITH THEM.
     =====================================================================================
       "pieces, oldest and 90+ card should have excel button on top"

     The generic export above every table in this system copies WHAT IS ON SCREEN, which is
     right for a table and not enough for this one: the round is five summary columns per
     holder, and a team driving out to collect handsets needs the IMEIs, not the count of
     them. Handing them the summary would mean printing it and then going back to the pane to
     look up each holder one at a time -- which is the job this pane already saves them.

     So one row per HANDSET, carrying its holder's totals alongside it. That shape opens in
     Excel as a list you can read straight down, and it pivots back into the summary in two
     clicks if that is what somebody wanted after all.

     UNFILTERED, like the board it belongs to. The pane's filter narrows the table underneath;
     the round has always described the whole outstanding list, and an export that quietly
     obeyed a filter the card ignores would be a file that disagrees with the number that
     produced it.
     Budget: same shape as oldStockHolder -- 1 fresh old_stock read + the shared aux memo
     (0 trips warm, ~5 on a miss) + its own standalone hoop_agents read for stockAllow.
     Measured cold: 8 trips / 10,071 rows (ADMIN), 9 / 11,142 (RSM). */
  async oldStockRound(db, user, args) {
    requireNav(user, 'oldstock');
    const idx = await oldStockIndex(db);
    const allow = await stockAllow(db, user);          // the same fence the pane applies
    const open = allow ? idx.open.filter(r => allow(r.agent, r.agent, r.rsm)) : idx.open;
    /* The same grouping the board does, from the same index, so the totals on every line are
       the ones the card showed. */
    const by = new Map();
    for (const r of open) {
      const k = nameKey(r.agent) || '?';
      let g = by.get(k);
      if (!g) g = { key: k, pieces: 0, oldest: 0, over90: 0 };
      g.pieces++;
      if (r.age != null && r.age > g.oldest) g.oldest = r.age;
      if (r.age != null && r.age >= 90) g.over90++;
      by.set(k, g);
    }
    const rows = open.slice().sort((x, y) => {
      const gx = by.get(nameKey(x.agent) || '?'), gy = by.get(nameKey(y.agent) || '?');
      return (gy.oldest - gx.oldest)                      // worst trip first, as the board sorts
        || String(x.agent || '').localeCompare(String(y.agent || ''))
        || ((y.age == null ? -1 : y.age) - (x.age == null ? -1 : x.age))
        || String(x.imei).localeCompare(String(y.imei));
    }).map(r => {
      const g = by.get(nameKey(r.agent) || '?');
      return { agent: r.agent || '', agentPhone: r.agentPhone || '',
        rsm: r.rsm || '', rsmPhone: r.rsmPhone || '',
        location: r.location || '', locFrom: r.locFrom || '',
        pieces: g.pieces, oldest: g.oldest, over90: g.over90,
        imei: r.imei, item: r.item || '', age: r.age, asOf: r.asOf };
    });
    return { ok: true, notReady: idx.notReady, todayK: idx.todayK,
      holders: by.size, pieces: open.length, rows };
  },

  /* =====================================================================================
     NEW STOCK -- the sale behind every handset we have locked.
     =====================================================================================
       "An audit of our existing imeis since we started locking on our own -- Imei, Rsm, rsm
        no, agent, agent no, customer, customer no, price, guarantor, guaranto no, status
        (locked, unlocked, achia), by (who promted that status), last read (last sync date &
        time), so that we could always sort locked and sort by sync to know our lost or stock
        that needs verification."

       "It should always read and stamp the sales first imei sales info from watu deck upload,
        since watu always omit data so when we stamp once we are done for the missing column
        info, the rest until obtained -- if watu removes sales data, we already stamped ours."

     TWO KINDS OF FACT SIT ON ONE ROW, AND THEY ARE HANDLED IN OPPOSITE WAYS.

     THE SALE DISAPPEARS, SO IT IS STAMPED. Who bought this handset, for how much, through
     which agent, against whose guarantee -- these are facts about a day in the past. They do
     not stop being true when a spreadsheet stops mentioning them, and the Watu deck is
     re-uploaded over itself with columns blank and rows gone. Every one of them is written
     into stock_audit the FIRST time any feed can answer it and then left alone for good.

     THE STATE CHANGES, SO IT IS NEVER STAMPED. Locked or not, who ordered it, when the phone
     last spoke -- these are read live from `devices` on every open. A stamped status would be
     a lie within the hour, and this pane exists to be trusted about exactly that.

     Everywhere else in this system, writing down something you could derive is the mistake.
     Here it is the whole point, and the difference is which way the input moves: a derived
     TOTAL goes stale when its inputs change, and a captured SALE goes missing when its input
     is deleted. So the provenance travels with it -- `src` says which feed answered each
     column -- and nothing is ever overwritten, which is what makes the capture worth having.
     ===================================================================================== */
  /* Budget: devices + stock_audit are read fresh every call (see newStockFeeds's header for
     why -- live state and read-your-own-write on the table this fn stamps). The other five
     (watu_loans, hoop_sales, hoop_agents, hoop_aged_stock, old_stock) come off a shared
     5-minute memo: ~5 trips on a miss, 0 on a hit. The page re-runs this whole audit for
     every status tile, week arrow and search; the status/q filter, the 2,000-row slice and
     newStockSales() below are cheap enough to redo every call regardless. */
  async newStock(db, user, args) {
    requireNav(user, 'newstock');
    const a = args || {};
    const now = Date.now();

    const built = await newStockBuild(db, user);
    let { rows, agents, notReady, noDevices, hasLoc, hasShift, stamped, staffSync } = built;

    /* THE HANDOVER TO HOPE, FROM THE PANE THAT ALREADY KNOWS WHO BOUGHT EACH PHONE.
       =====================================================================================
         "transfereed stock from Hoop to Hope should switch lock logo to Hope and appear in
          Hope Unlocking too" / "am not seeing that device at unlocking in both hoop and hope"

       This join is the only place the register and the sales book sit on one row, which makes
       it the place a phone SOLD to the partner but still answering to this office is visible
       at all -- including every sale that landed before this existed, which no upload will
       ever queue again. So the desk's open queues them (one update-returning-rows + one event
       insert, only when there are any) and then gives every queued or expired order its batch
       (handover.js; 1 bounded read + 1 outbound call + 2 writes per office, throttled to once
       a minute per instance). Before the fence, because "whose phone is this" is the desk's
       question; only for a code that can write and can order a lock, because a shift IS an
       order (deviceShift's own gate). Read-only opens stamp nothing and move nothing. */
    let handover = null;
    const mayShift = mayShift_(user);
    /* THE PHONE'S BUYER OF RECORD, for this decision: the LAST sale where the book has one, the
       stamp otherwise; and never a phone that came back from the partner after that sale. */
    const partnerOf = (r, buyers) => {
      const buyer = soldToPartner(r.lastCustomer || r.customer, buyers);
      if (!buyer) return null;
      if (saleBeforeArrival({ sale_date: r.lastSaleDate || r.saleDate }, { enrolled_by: r.enrolledBy, enrolled_at: r.enrolledAt })) return null;
      return buyer;
    };
    const HERE = new Set(['locked', 'unlocked', 'lost']);
    if (mayShift && !hasShift && !noDevices) {
      /* BEFORE THE MIGRATION, a phone the book says is the partner's cannot be queued -- and the
         pane that shows the buyer must say so, or "nothing sold to HOPE" and "nothing can move
         yet" look the same. 0 further trips: the buyer memo and the rows already in hand. */
      try {
        const cfg = await handoverConfig(db);
        const sold = rows.filter(r => HERE.has(r.status) && soldToPartner(r.lastCustomer || r.customer, cfg.buyers)).length;
        if (sold) handover = { sold, queued: 0, ordered: 0, renewed: 0, pending: 0, server: cfg.server, buyers: cfg.buyers, note: MIGRATION_NOTE };
      } catch (e) { handover = { error: String((e && e.message) || e) }; }
    }
    if (mayShift && hasShift && !noDevices) {
      try {
        const cfg = await handoverConfig(db);
        const sold = new Map();
        for (const r of rows) {
          const buyer = partnerOf(r, cfg.buyers);
          if (buyer && !r.shiftQueued && !r.shiftPending && HERE.has(r.status)) sold.set(r.imei, buyer);
        }
        const q = sold.size ? await queueHandover(db, sold, user.name, cfg, now, { arrivalsChecked: true }) : { queued: 0, imeis: [] };
        const due = rows.some(r => r.shiftQueued || r.shiftPending);
        const done = (q.queued || due) ? await completeHandovers(db, user.name, { openedBy: user.name }) : { ordered: 0, renewed: 0, pending: 0 };
        /* A settings table that could not be asked queued nothing this minute -- said, not skipped. */
        const unasked = !cfg.asked && rows.some(r => HERE.has(r.status) && soldToPartner(r.lastCustomer || r.customer, [DEFAULT_BUYER]))
          ? 'Mipangilio haikusomeka; uhamisho haukupangwa safari hii. / Settings could not be read, so no handover was queued on this open.' : '';
        if (q.queued || due || q.note || done.note || cfg.note || unasked) {
          handover = { sold: sold.size, queued: q.queued, ordered: done.ordered, renewed: done.renewed,
            pending: done.pending, throttled: !!done.throttled, server: cfg.server, buyers: cfg.buyers,
            note: [q.note, done.note, cfg.note, unasked].filter(Boolean).join(' · ') || null };
          // The rows on screen say it too: a phone queued a moment ago is on its way now.
          const justQueued = new Set(q.imeis || []);
          const ticketed = new Set(done.imeis || []);
          for (const r of rows) {
            if (justQueued.has(r.imei)) { r.shiftQueued = true; r.shiftTo = cfg.server; }
            if (ticketed.has(r.imei)) { r.shiftQueued = false; r.shiftPending = true; }
          }
        }
      } catch (e) {
        handover = { error: String((e && e.message) || e) };
      }
    }

    /* THE FENCE (stockAllow): an RSM sees their region -- handsets they or their agents hold,
       or that their region sold -- an agent their own; the desk and ADMIN everything. Applied
       before the tiles and the board, so a fenced code's numbers are their own numbers.
       `agents` is the SAME feed the join used -- 0 further trips. */
    const allow = await stockAllow(db, user, { agents });
    if (allow) rows = rows.filter(r => allow(r.holder, r.agent, r.rsm));

    const want = String(a.status || '').trim();
    const q = K(a.q || '');
    const shown = rows.filter(r => {
      if (want && r.status !== want) return false;
      if (!q) return true;
      return [r.imei, r.customer, r.customerPhone, r.agent, r.rsm, r.guarantor, r.branch]
        .some(v => K(v).includes(q));
    });

    const count = st => rows.filter(r => r.status === st).length;
    return { ok: true, notReady, noDevices, hasLoc, hasShift, staffSync, handover,
      fence: allow ? allow.info : null,
      /* `wk` slides the top-and-bottom board only -- never the table, the tiles or the two
         progress cards, which is why it is read here and nowhere else in this function. */
      newSales: newStockSales(rows, now, agents, a.wk),
      notReadyNote: notReady ? NEWSTOCK_NOT_READY : '',
      asOf: now, stamped,
      rows: shown.slice(0, 2000), shown: shown.length,
      status: want, q: String(a.q || ''),
      counts: {
        total: rows.length,
        locked: count('locked'), unlocked: count('unlocked'),
        achia: count('achia'), lost: count('lost'),
        // Gone to the other office (shift). Not "achia": nobody's loan ended.
        shifted: count('shifted'),
        // Sold to the other office and still answering here: queued for a batch, or ordered.
        handover: rows.filter(r => r.shiftQueued || r.shiftPending).length,
        never: rows.filter(r => r.neverSeen).length,
        quiet7: rows.filter(r => r.silentDays != null && r.silentDays >= 7).length,
        /* Sold, and we never had the lock on it. The number the ground visits exist to bring
           down, and the one that would be invisible if a sale on an old handset stayed filed
           under "never enrolled". */
        soldUnlocked: rows.filter(r => r.neverLocked).length,
        /* HOW MUCH OF THE SALE WE STILL DO NOT KNOW. The number that says whether the feeds
           are answering -- and the one that should be falling, upload after upload. */
        gappy: rows.filter(r => r.gaps > 0).length,
      } };
  },

/* =====================================================================================
     LOSS AND DAMAGE -- the price list, the case, and the acknowledgement of liability.
     =====================================================================================
       Finance SOP H     valuation, liability and recovery, handled centrally by Finance
       Finance SOP H.1   the root cause; "a police report is REQUIRED for suspected theft"
       Finance SOP H.2   "The Finance Officer values the missing/damaged device using the
                          CURRENT PRICE LIST"
       Finance SOP H.3   the custodian is liable and must reimburse at the assessed value
       Finance SOP H.4   the recovery method, approved by the GM and Finance
       Finance SOP H.5   "The custodian SIGNS an acknowledgment of liability and repayment plan"
       Store SOP C.7     the store's verification opens the case
       RSM SOP F, CSM SOP G   the custodian named, at the device's prevailing value

     FOUR SOPs POINT AT THIS ONE PROCESS and none of them could open a case, because there was
     nowhere to open one. The store finds a phone missing; the RSM is liable; the CSM enforces;
     Finance values and recovers. One table, one price list, one trail.

     THE VALUE IS COPIED, NOT LOOKED UP LATER. H.2 says "the current price list", which means
     it moves -- and a price change next month must not re-price a debt somebody has already
     signed for. Two navs: `lossreq` opens and reads own, `loss` is Finance's desk. */

  /** The current price list (SOP H.2). Read by both navs; written only by the desk.
      Budget: 1 device_prices read + 1 watu_loans read (model column only, for the item
      list). Measured 2 trips / 3,004 rows -- almost all of it the 3,000-loan model scan for
      four prices; see priceSave/priceDelete for the actual writes this pane makes. */
  async priceList(db, user) {
    requireAnyNav(user, ['loss', 'lossreq']);
    let rows = [];
    let notReady = false;
    try {
      rows = await fetchAll(() => db.from('device_prices').select('item, amount, note, updated_by, updated_at'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      notReady = true;
    }
    let items = [];
    try {
      const models = await fetchAll(() => db.from('watu_loans').select('model'));
      items = [...new Set(models.map(m => K(m.model || '')).filter(Boolean))].sort();
    } catch (e) { items = []; }
    return { ok: true, notReady, items,
      prices: rows.map(r => ({ item: r.item, amount: num(r.amount), note: r.note || '',
        updatedBy: r.updated_by || '', updatedAt: r.updated_at ? Date.parse(r.updated_at) : null }))
        .sort((x, y) => (x.item < y.item ? -1 : 1)) };
  },

  // Budget: 1 keyed upsert.
  async priceSave(db, user, args) {
    requireNav(user, 'loss');
    requireWrite(user);
    const a = args || {};
    const item = K(a.item);
    if (!item) bad('Chagua modeli. / Choose the model.');
    if (a.amount == null || String(a.amount).trim() === '') bad('Weka bei. / Set the price.');
    const amount = Math.round(num(a.amount));
    if (!(amount >= 0) || amount > 1e9) bad('Bei si sahihi. / That is not a price.');
    const { error } = await db.from('device_prices').upsert([{ item, amount,
      note: String(a.note == null ? '' : a.note).trim().slice(0, 500) || null,
      updated_by: user.name || '', updated_at: new Date().toISOString() }], { onConflict: 'item' });
    if (error) {
      if (tableMissing(error)) bad(LOSS_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, item, amount };
  },

  // Budget: 1 keyed delete.
  async priceDelete(db, user, args) {
    requireNav(user, 'loss');
    requireWrite(user);
    const item = K((args && args.item) || '');
    if (!item) bad('Chagua modeli. / Choose the model.');
    const { error } = await db.from('device_prices').delete().eq('item', item);
    if (error) {
      if (tableMissing(error)) bad(LOSS_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, item };
  },

  /** OPEN A CASE (Store SOP C.7). The store keeper who finds the shortage opens it; so does
      anybody else who holds the nav. Valued straight away from the price list where the model
      is on it, because a case with no number attached is a conversation, not a liability.
      Budget: 1 keyed device_prices read (only when a model was given) + 1 insert + the
      notification email (not a DB trip). */
  async lossRaise(db, user, args) {
    requireAnyNav(user, ['loss', 'lossreq']);
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const custodian = S(a.custodian, 120);
    if (!custodian) bad('Andika aliyekuwa na simu. / Name the custodian who held it.');
    const cause = String(a.cause || '').trim().toLowerCase();
    if (!LOSS_CAUSES.includes(cause)) bad('Chagua chanzo. / Choose the root cause.');
    /* SOP H.1: "A police report is required for suspected theft or robbery." The one place the
       SOP names a document outright, so it is the one the server insists on. */
    const policeRef = S(a.policeRef, 120);
    if (cause === 'theft' && !policeRef) {
      bad('Wizi unahitaji namba ya ripoti ya polisi (SOP H.1). / Theft needs a police report reference.');
    }
    const imei = String(a.imei == null ? '' : a.imei).replace(/\D/g, '').slice(0, 17);
    if (imei && (imei.length < 14 || imei.length > 17)) bad('IMEI si sahihi. / That IMEI is not a valid length.');
    const item = K(a.item).slice(0, 120);
    /* SOP H.2: valued from the CURRENT list, and the figure is copied onto the case. */
    let value = null, source = '';
    if (item) {
      try {
        const { data } = await db.from('device_prices').select('amount').eq('item', item).maybeSingle();
        if (data && data.amount != null) { value = num(data.amount); source = 'price list ' + item; }
      } catch (e) { value = null; }
    }
    const at = new Date().toISOString();
    const row = {
      opened_at: at, updated_at: at,
      staff_code: user.code || null, staff_name: user.name || '', staff_role: user.role || '',
      custodian, imei: imei || null, item: item || null,
      cause, police_ref: policeRef || null, details: S(a.details, 4000) || null,
      value_amount: value, value_source: source || null,
      status: value == null ? 'open' : 'valued', recovered: 0, updated_by: user.name || '',
    };
    const { data, error } = await db.from('loss_cases').insert([row]).select('id');
    if (error) {
      if (tableMissing(error)) bad(LOSS_NOT_READY);
      throw new Error(error.message);
    }
    const id = data && data[0] ? String(data[0].id) : null;
    const mail = await sendMail(db, { toKey: 'LOSS_EMAIL',
      subject: 'HOOPLOAN — simu imepotea au imeharibika / loss or damage: ' + custodian
        + (item ? ' (' + item + ')' : ''),
      html: noticeHtml('Kesi mpya ya upotevu / New loss or damage case', [
        ['Aliyekuwa nayo / Custodian', custodian], ['IMEI', imei || '—'], ['Modeli / Model', item || '—'],
        ['Chanzo / Cause', cause], ['Ripoti ya polisi / Police report', policeRef || '—'],
        ['Thamani / Assessed value', value == null ? 'haijathaminiwa / not valued yet' : 'TZS ' + money0(value)],
        ['Amefungua / Opened by', user.name || ''], ['Maelezo / Details', String(row.details || '').slice(0, 400)],
      ], 'Fungua Upotevu na uharibifu kwenye portal. / Open the loss and damage pane.') });
    return { ok: true, id, value, status: row.status, emailed: mail.sent, emailNote: mail.sent ? '' : mail.reason };
  },

  /** The desk sees every case; a raiser sees only their own.
      Budget: 1 bounded loss_cases read (desk: every case; a raiser: .eq('staff_code', ...)).
      Measured 1 trip / 200 rows. */
  async lossList(db, user, args) {
    requireAnyNav(user, ['loss', 'lossreq']);
    const a = args || {};
    const desk = navsFor(user).includes('loss');
    let rows;
    try {
      rows = await fetchAll(() => {
        const q = db.from('loss_cases').select(LOSS_COLS);
        return desk ? q : q.eq('staff_code', user.code || '~none~');
      });
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, desk,
        counts: { open: 0, acknowledged: 0, recovering: 0, settled: 0 },
        totals: { value: 0, recovered: 0, outstanding: 0 } };
    }
    const all = rows.map(r => lossRow(r, user.code));
    const want = String(a.state || '').trim();
    const shown = all
      .filter(r => want === 'all' ? true : want ? r.status === want
        : (r.status !== 'settled' && r.status !== 'written_off'))
      .sort(lossWorkFirst);
    const live = all.filter(r => r.status !== 'settled' && r.status !== 'written_off');
    return { ok: true, rows: shown, desk, causes: LOSS_CAUSES, methods: LOSS_METHODS, states: LOSS_STATES,
      counts: {
        open: all.filter(r => r.status === 'open').length,
        valued: all.filter(r => r.status === 'valued').length,
        acknowledged: all.filter(r => r.status === 'acknowledged').length,
        recovering: all.filter(r => r.status === 'recovering').length,
        settled: all.filter(r => r.status === 'settled').length,
      },
      totals: {
        value: live.reduce((s, r) => s + (r.value || 0), 0),
        recovered: all.reduce((s, r) => s + r.recovered, 0),
        outstanding: live.reduce((s, r) => s + (r.outstanding || 0), 0),
        unvalued: all.filter(r => r.value == null && r.status !== 'written_off').length,
      } };
  },

  // Budget: 1 keyed loss_case_notes read; a raiser (not the desk) pays 1 more, keyed against
  // loss_cases, to check the case is theirs. Measured 1 trip / 1 row (desk).
  async lossNotes(db, user, args) {
    requireAnyNav(user, ['loss', 'lossreq']);
    const id = String((args && args.id) || '').trim();
    if (!isUuid(id)) bad('Kesi haijachaguliwa. / No case chosen.');
    if (!navsFor(user).includes('loss')) {
      let own;
      try {
        own = await fetchAll(() => db.from('loss_cases').select('id, staff_code').eq('id', id));
      } catch (e) {
        if (!tableMissing(e)) throw e;
        return { ok: true, notes: [], notReady: true };
      }
      const r = own.find(x => String(x.id) === id);
      if (!r || String(r.staff_code || '') !== String(user.code || '')) bad('Kesi haipo. / That case no longer exists.');
    }
    let rows = [];
    try {
      rows = await fetchAll(() => db.from('loss_case_notes').select('at, by_name, note, change').eq('case_id', id));
    } catch (e) { rows = []; }
    return { ok: true, notes: rows.map(n => ({ at: n.at ? Date.parse(n.at) : null, by: n.by_name || '',
      note: n.note || '', change: n.change || '' })).sort((x, y) => (x.at || 0) - (y.at || 0)) };
  },

  /** MOVE A CASE (SOP H.2-H.5). Valuing, agreeing the recovery, taking the custodian's
      acknowledgement, recording money in, and settling. The desk's grant; a raiser may only
      add a note to their own case.
      Budget: 1 keyed loss_cases read + 1 guarded update + 1 loss_case_notes insert (only
      when there is a note or a status change to record). */
  async lossUpdate(db, user, args) {
    requireAnyNav(user, ['loss', 'lossreq']);
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Kesi haijachaguliwa. / No case chosen.');
    let rows;
    try {
      rows = await fetchAll(() => db.from('loss_cases').select(LOSS_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(LOSS_NOT_READY);
    }
    const row = rows.find(r => String(r.id) === id);
    const desk = navsFor(user).includes('loss');
    if (!row || (!desk && String(row.staff_code || '') !== String(user.code || ''))) {
      bad('Kesi haipo. / That case no longer exists.');
    }
    const note = S(a.note, 2000);
    const at = new Date().toISOString();
    const patch = { updated_by: user.name || '', updated_at: at };
    let change = null;
    if (desk) {
      // SOP H.2: the valuation, whether from the list or assessed by hand.
      if (a.value != null && String(a.value).trim() !== '') {
        const v = Math.round(num(a.value));
        if (!(v >= 0) || v > 1e9) bad('Thamani si sahihi. / That is not a value.');
        patch.value_amount = v;
        patch.value_source = S(a.valueSource, 200) || 'assessed by ' + (user.name || '');
        if (row.status === 'open') { patch.status = 'valued'; change = 'open>valued'; }
      }
      // SOP H.4: the recovery method, and who approved it.
      if (a.recoveryMethod != null && String(a.recoveryMethod).trim() !== '') {
        const meth = String(a.recoveryMethod).trim().toLowerCase();
        if (!LOSS_METHODS.includes(meth)) bad('Njia ya kurejesha si sahihi. / Unknown recovery method.');
        patch.recovery_method = meth;
        patch.recovery_note = S(a.recoveryNote, 2000) || null;
        patch.approved_by = user.name || ''; patch.approved_at = at;
      }
      /* SOP H.5: the custodian signs. A case cannot be acknowledged before it has a value --
         nobody signs for a number nobody has worked out. */
      if (a.acknowledgedBy != null && String(a.acknowledgedBy).trim() !== '') {
        const value = patch.value_amount != null ? patch.value_amount
          : (row.value_amount == null ? null : num(row.value_amount));
        if (value == null) {
          bad('Thamini kwanza kabla ya saini ya mdaiwa (SOP H.2 kabla ya H.5). '
            + '/ Value the device before the custodian acknowledges it.');
        }
        patch.acknowledged_by = S(a.acknowledgedBy, 120);
        patch.acknowledged_at = at;
        if (row.status !== 'settled') { change = row.status + '>acknowledged'; patch.status = 'acknowledged'; }
      }
      // Money in. Never more than the case is worth, and reaching the value settles it.
      if (a.recovered != null && String(a.recovered).trim() !== '') {
        const got = Math.round(num(a.recovered));
        if (!(got >= 0)) bad('Kiasi kilichorejeshwa si sahihi. / That is not an amount recovered.');
        const value = patch.value_amount != null ? patch.value_amount
          : (row.value_amount == null ? null : num(row.value_amount));
        if (value != null && got > value) {
          bad('Huwezi kurejesha zaidi ya thamani ya simu (TZS ' + money0(value) + '). '
            + '/ You cannot recover more than the device was valued at.');
        }
        patch.recovered = got;
        if (value != null && got >= value) {
          patch.status = 'settled'; patch.settled_at = at; change = (row.status || 'open') + '>settled';
        } else if (got > 0 && row.status !== 'settled') {
          patch.status = 'recovering'; change = change || ((row.status || 'open') + '>recovering');
        }
      }
      // An explicit status, last, so it wins over anything inferred above.
      if (a.status != null && String(a.status).trim() !== '') {
        const st = String(a.status).trim().toLowerCase();
        if (!LOSS_STATES.includes(st)) bad('Hali si sahihi. / Unknown status.');
        if (st !== row.status) {
          change = row.status + '>' + st;
          patch.status = st;
          if (st === 'settled') patch.settled_at = at;
          if (st === 'written_off' && !note) bad('Andika sababu ya kufuta deni. / Say why it is being written off.');
        }
      }
    }
    if (!note && !change && Object.keys(patch).length === 2) bad('Hakuna kilichobadilika. / Nothing to save.');
    /* GUARDED on what was read, so two people cannot silently overwrite each other. */
    const { data, error } = await db.from('loss_cases').update(patch)
      .eq('id', id).eq('updated_at', row.updated_at).select('id');
    if (error) throw new Error(error.message);
    if (!data || !data.length) bad('Kesi hii imebadilishwa na mtu mwingine sasa hivi — ifungue upya. / Somebody else just changed this case; reopen it.');
    if (note || change) {
      const { error: nErr } = await db.from('loss_case_notes').insert([{ case_id: id, at,
        by_code: user.code || null, by_name: user.name || '',
        note: note || (change ? change.replace('>', ' \u2192 ') : ''), change }]);
      if (nErr) throw new Error(nErr.message);
    }
    return { ok: true, id, status: patch.status || row.status, change };
  },

  /* =====================================================================================
     COMMISSION -- the rate table, the run, the payment sheet, and the CLEARED stamp.
     =====================================================================================
       Finance SOP A.1  the daily 9:00 AM and monthly schedules, generated by the system
       Finance SOP A.2  verify each RSM/agent's commission against the sales records
       Finance SOP A.3  "Cross-check that each phone being paid for is correctly linked to
                         the agent who sold it, before approving payment"
       Finance SOP A.4  the payment sheet -- agent name, sales quantity, commission amount,
                         phone number, and the RSM the agent falls under -- forwarded to the
                         Administration approval group for sign-off
       Finance SOP A.6  "mark the payment as 'cleared' in the system IMMEDIATELY, to prevent
                         duplicate payment"
       Finance SOP A    the Commission Audit Checklist, filed against every cycle

     THE POINT IS A.6. The arithmetic could be done in a spreadsheet; what a spreadsheet
     cannot do is refuse to pay the same period twice. A run is unique per (period, kind) in
     the database, and once it carries cleared_at nothing pays it again.

     A RUN IS A SNAPSHOT, NOT A VIEW. The lines are written down when the run is built,
     because a sheet that silently re-computes itself cannot be audited: the figure signed off
     on Tuesday must still be the figure on Friday after another deck upload lands. Rebuilding
     is allowed while it is a draft and refused the moment anybody has signed.

     Two navs: `commission` builds, pays and clears (Finance); `commappr` signs off (the
     Administration approval group). Nobody can do both halves unless the owner ticks both. */

  /** The rate table, and the words the form offers for it. Only the rate table itself is
      read fresh every time -- it is what the form is FOR, and it is a handful of rows. The
      two dropdowns beside it (every role, every model) used to cost the whole staff register
      and the whole loan book on every open, which is 4,071 rows to fill two <select>s that
      almost never change between one open and the next; see commRolesItems below.
      Budget: warm = 2 round trips (the rates read, the memo's own DATA_VERSION check); a
      version change or 15-minute lapse costs 2 more (the register, the loan book), same as
      the unmemoised cost -- wider only in wall-clock time saved across the panes and clicks
      that share it, not in what any single call pays when it must actually rebuild. */
  async commRates(db, user) {
    requireAnyNav(user, ['commission', 'commappr']);
    let rows = [];
    let notReady = false;
    try {
      rows = await fetchAll(() => db.from('commission_rates').select('role, item, amount, updated_by, updated_at'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      notReady = true;
    }
    const { roles, items } = await commRolesItems(db);
    return { ok: true, notReady, roles: ['ANY'].concat(roles), items: ['ANY'].concat(items),
      rates: rows.map(r => ({ role: r.role, item: r.item, amount: num(r.amount),
        updatedBy: r.updated_by || '', updatedAt: r.updated_at ? Date.parse(r.updated_at) : null }))
        .sort((x, y) => (x.role < y.role ? -1 : x.role > y.role ? 1 : (x.item < y.item ? -1 : 1))) };
  },

  async commRateSave(db, user, args) {
    requireNav(user, 'commission');
    requireWrite(user);
    const a = args || {};
    const role = K(a.role).replace(/\s+/g, '_') || 'ANY';
    const item = K(a.item) || 'ANY';
    if (a.amount == null || String(a.amount).trim() === '') bad('Weka kiasi. / Set the amount.');
    const amount = Math.round(num(a.amount));
    if (!(amount >= 0) || amount > 1e9) bad('Kiasi si sahihi. / That amount is not a rate.');
    const { error } = await db.from('commission_rates').upsert([{ role, item, amount,
      updated_by: user.name || '', updated_at: new Date().toISOString() }], { onConflict: 'role,item' });
    if (error) {
      if (tableMissing(error)) bad(COMM_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, role, item, amount };
  },

  async commRateDelete(db, user, args) {
    requireNav(user, 'commission');
    requireWrite(user);
    const a = args || {};
    const role = K(a.role).replace(/\s+/g, '_');
    const item = K(a.item);
    if (!role || !item) bad('Kiwango hakijachaguliwa. / No rate chosen.');
    const { error } = await db.from('commission_rates').delete().eq('role', role).eq('item', item);
    if (error) {
      if (tableMissing(error)) bad(COMM_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, role, item };
  },

  /** Every run, newest first, so Finance can see what is outstanding and what was cleared. */
  async commRuns(db, user, args) {
    requireAnyNav(user, ['commission', 'commappr']);
    const a = args || {};
    let rows = [];
    try {
      rows = await fetchAll(() => db.from('commission_runs').select(COMM_COLS));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, counts: { draft: 0, approved: 0, paid: 0 } };
    }
    const all = rows.map(commRow);
    const want = String(a.status || '').trim();
    return { ok: true,
      rows: all.filter(r => !want || r.status === want)
        .sort((x, y) => (y.period < x.period ? -1 : y.period > x.period ? 1 : 0) || (y.createdAt || 0) - (x.createdAt || 0)),
      counts: { draft: all.filter(r => r.status === 'draft').length,
        approved: all.filter(r => r.status === 'approved').length,
        paid: all.filter(r => r.status === 'paid').length } };
  },

  /** BUILD OR REBUILD A DRAFT (SOP A.1). Reads the sales, prices them, and writes the sheet
      down. Refused once anybody has signed: a signed sheet that moves is not a sheet. */
  async commBuild(db, user, args) {
    requireNav(user, 'commission');
    requireWrite(user);
    const a = args || {};
    const kind = String(a.kind || 'monthly').trim().toLowerCase() === 'daily' ? 'daily' : 'monthly';
    const period = String(a.period || '').trim();
    const { from, to } = commRange(period, kind);

    let existing = null;
    try {
      const rows = await fetchAll(() => db.from('commission_runs').select(COMM_COLS)
        .eq('period', period).eq('kind', kind));
      existing = rows[0] || null;
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(COMM_NOT_READY);
    }
    if (existing && existing.status !== 'draft') {
      bad('Kipindi hiki tayari kime' + (existing.status === 'paid' ? 'lipwa' : 'idhinishwa')
        + '; huwezi kukihesabu upya. / This cycle has already been signed off — it cannot be rebuilt.');
    }

    const [loans, shop, agents, rateRows] = await Promise.all([
      fetchAll(() => db.from('watu_loans').select('imei, agent, model, price, disbursed_date')
        .gte('disbursed_date', from).lte('disbursed_date', to)),
      /* SOP A.3: the shop's own book, to check each phone is credited to the agent who sold
         it. A disagreement is a DISPUTE, and a disputed phone is not paid this cycle. */
      fetchAll(() => db.from('hoop_sales').select('imei, commission_agent, commission_phone')
        .gte('sale_date', dayShift(from, -7)).lte('sale_date', dayShift(to, 7))).catch(() => []),
      fetchAll(() => db.from('hoop_agents').select('name, phone, role, branch, manager'))
        .catch(() => fetchAll(() => db.from('hoop_agents').select('name, phone, role, branch'))),
      fetchAll(() => db.from('commission_rates').select('role, item, amount')).catch(() => []),
    ]);
    const rates = new Map(rateRows.map(r => [K(r.role) + '|' + K(r.item), r]));
    const idx = managerIndex(agents);
    const regBy = new Map(agents.filter(x => x.name).map(x => [nameKey(x.name), x]));
    const shopBy = new Map();
    for (const s of shop) if (s.imei) shopBy.set(String(s.imei), s);
    const words = s => new Set(String(s || '').toUpperCase().split(/\s+/).filter(Boolean));
    const overlap = (x, y) => { for (const w of words(x)) if (words(y).has(w)) return true; return false; };

    const by = new Map();
    let disqualified = 0;
    for (const l of loans) {
      const who = String(l.agent || '').trim();
      if (!who) { disqualified++; continue; }        // nobody to pay
      const k = nameKey(who);
      let g = by.get(k);
      if (!g) {
        const reg = regBy.get(k) || null;
        g = { agent: who, agentPhone: reg ? (reg.phone || '') : '', role: reg ? (reg.role || '') : '',
          rsm: idx.of(who), qty: 0, amount: 0, disqualified: 0, noRate: 0, disputed: 0 };
        by.set(k, g);
      }
      // SOP A.3: the shop says somebody else sold it -> not paid until that is settled.
      const s = shopBy.get(String(l.imei));
      if (s && s.commission_agent && !overlap(s.commission_agent, who)) {
        g.disqualified++; g.disputed++; disqualified++; continue;
      }
      const rate = commRateOf(rates, g.role, l.model);
      if (rate == null) { g.disqualified++; g.noRate++; disqualified++; continue; }
      g.qty++; g.amount += rate;
    }
    const lines = [...by.values()].filter(g => g.qty || g.disqualified)
      .sort((x, y) => y.amount - x.amount || (x.agent < y.agent ? -1 : 1));
    const totalQty = lines.reduce((s, g) => s + g.qty, 0);
    const totalAmount = lines.reduce((s, g) => s + g.amount, 0);
    const now = new Date().toISOString();

    let runId = existing ? String(existing.id) : null;
    if (runId) {
      const { error } = await db.from('commission_runs')
        .update({ built_at: now, total_qty: totalQty, total_amount: totalAmount,
          disqualified, updated_at: now })
        .eq('id', runId).eq('status', 'draft');
      if (error) throw new Error(error.message);
      const { error: dErr } = await db.from('commission_lines').delete().eq('run_id', runId);
      if (dErr) throw new Error(dErr.message);
    } else {
      const { data, error } = await db.from('commission_runs').insert([{
        period, kind, status: 'draft', created_at: now, created_by: user.name || '', built_at: now,
        total_qty: totalQty, total_amount: totalAmount, disqualified, updated_at: now,
      }]).select('id');
      if (error) {
        if (tableMissing(error)) bad(COMM_NOT_READY);
        throw new Error(error.message);
      }
      runId = data && data[0] ? String(data[0].id) : null;
    }
    if (lines.length) {
      const note = g => [g.disputed ? g.disputed + ' mgogoro / disputed' : '',
        g.noRate ? g.noRate + ' hazina kiwango / unpriced' : ''].filter(Boolean).join('; ');
      const { error } = await db.from('commission_lines').insert(lines.map(g => ({
        run_id: runId, agent: g.agent, agent_phone: g.agentPhone || null, rsm: g.rsm || null,
        role: g.role || null, qty: g.qty, amount: g.amount, disqualified: g.disqualified,
        note: note(g) || null,
      })));
      if (error) throw new Error(error.message);
    }
    return { ok: true, id: runId, period, kind, from, to,
      totalQty, totalAmount, disqualified, agents: lines.length };
  },

  /** One run and its sheet -- the five fields SOP A.4 requires, per agent. */
  async commSheet(db, user, args) {
    requireAnyNav(user, ['commission', 'commappr']);
    const id = String((args && args.id) || '').trim();
    if (!isUuid(id)) bad('Kipindi hakijachaguliwa. / No cycle chosen.');
    let runs;
    try {
      runs = await fetchAll(() => db.from('commission_runs').select(COMM_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, run: null, lines: [], notReady: true };
    }
    const r = runs.find(x => String(x.id) === id);
    if (!r) bad('Kipindi hakipo. / That cycle no longer exists.');
    let lines = [];
    try {
      lines = await fetchAll(() => db.from('commission_lines')
        .select('agent, agent_phone, rsm, role, qty, amount, disqualified, note').eq('run_id', id));
    } catch (e) { lines = []; }
    return { ok: true, run: commRow(r), checks: COMM_CHECKS.map(([js, , label]) => ({ key: js, label })),
      lines: lines.map(l => ({ agent: l.agent, agentPhone: l.agent_phone || '', rsm: l.rsm || '',
        role: l.role || '', qty: num(l.qty), amount: num(l.amount),
        disqualified: num(l.disqualified), note: l.note || '' }))
        .sort((x, y) => y.amount - x.amount || (x.agent < y.agent ? -1 : 1)) };
  },

  /** SIGN-OFF (SOP A.4). The Administration approval group's own grant; rejecting sends the
      sheet back to draft so Finance can fix it and rebuild.
      Budget: 1 keyed read (shared with audited() via __auditCtx) + 1 keyed update + 1
      audit_log insert -- 3 trips, not 5. */
  async commDecide(db, user, args) {
    requireNav(user, 'commappr');
    requireWrite(user);
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Kipindi hakijachaguliwa. / No cycle chosen.');
    let runs;
    try {
      runs = await fetchAll(() => db.from('commission_runs').select(COMM_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(COMM_NOT_READY);
    }
    const r = runs.find(x => String(x.id) === id);
    if (!r) bad('Kipindi hakipo. / That cycle no longer exists.');
    if (args.__auditCtx) args.__auditCtx.before = r;
    if (r.status === 'paid') bad('Kipindi hiki tayari kimelipwa. / That cycle has already been paid.');
    const approve = a.approve === true;
    const comment = String(a.comment == null ? '' : a.comment).trim().slice(0, 2000);
    if (!approve && !comment) bad('Sababu inahitajika ukirudisha. / A reason is required when sending it back.');
    if (approve && !num(r.total_qty)) bad('Huwezi kuidhinisha karatasi tupu. / There is nothing on this sheet to approve.');
    const now = new Date().toISOString();
    const patch = approve
      ? { status: 'approved', approved_by: user.name || '', approved_at: now, comment: comment || null, updated_at: now }
      : { status: 'draft', approved_by: null, approved_at: null, comment, updated_at: now };
    if (args.__auditCtx) args.__auditCtx.afterPatch = patch;
    const { data, error } = await db.from('commission_runs').update(patch)
      .eq('id', id).eq('status', r.status).select('id');
    if (error) throw new Error(error.message);
    if (!data || !data.length) bad('Kipindi hiki kimebadilishwa na mtu mwingine sasa hivi. / Somebody else just changed this cycle.');
    return { ok: true, id, status: patch.status };
  },

  /** PAY AND CLEAR (SOP A.5-A.7). The checklist is a GATE: all five ticks and a payment
      reference, or nothing moves. Guarded on cleared_at being empty, which is what stops the
      same cycle being paid twice however many people press the button.
      Budget: 1 keyed read (shared with audited() via __auditCtx) + 1 keyed update + 1
      audit_log insert -- 3 trips, not 5. */
  async commPay(db, user, args) {
    requireNav(user, 'commission');
    requireWrite(user);
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Kipindi hakijachaguliwa. / No cycle chosen.');
    let runs;
    try {
      runs = await fetchAll(() => db.from('commission_runs').select(COMM_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(COMM_NOT_READY);
    }
    const r = runs.find(x => String(x.id) === id);
    if (!r) bad('Kipindi hakipo. / That cycle no longer exists.');
    if (args.__auditCtx) args.__auditCtx.before = r;
    if (r.cleared_at || r.status === 'paid') {
      bad('Kipindi hiki kimeshalipwa na kufungwa — hakiwezi kulipwa mara ya pili (SOP A.6). '
        + '/ This cycle is already paid and cleared; it cannot be paid twice.');
    }
    if (r.status !== 'approved') bad('Inahitaji idhini kabla ya malipo (SOP A.4). / It needs sign-off before payment.');
    const ref = String(a.paymentRef == null ? '' : a.paymentRef).trim().slice(0, 120);
    if (!ref) bad('Andika kumbukumbu ya malipo. / Give the payment reference (SOP A.7).');
    const checks = a.checks || {};
    const missing = COMM_CHECKS.filter(([js]) => checks[js] !== true);
    if (missing.length) {
      bad('Orodha ya ukaguzi haijakamilika: ' + missing.map(x => x[2].split(' / ')[0]).join('; ')
        + '. / The commission audit checklist is not complete.');
    }
    const now = new Date().toISOString();
    const patch = { status: 'paid', paid_by: user.name || '', paid_at: now, payment_ref: ref,
      cleared_at: now, updated_at: now };
    for (const [js, col] of COMM_CHECKS) patch[col] = true;
    if (args.__auditCtx) args.__auditCtx.afterPatch = patch;
    /* GUARDED ON cleared_at BEING NULL. Two people pressing Pay at the same moment: the second
       update matches nothing and is told the cycle is already cleared. */
    const { data, error } = await db.from('commission_runs').update(patch)
      .eq('id', id).eq('status', 'approved').is('cleared_at', null).select('id');
    if (error) throw new Error(error.message);
    if (!data || !data.length) {
      bad('Kipindi hiki kimeshalipwa sasa hivi na mtu mwingine (SOP A.6). / Somebody else just paid and cleared this cycle.');
    }
    return { ok: true, id, status: 'paid', paymentRef: ref, clearedAt: Date.parse(now) };
  },

  /* =====================================================================================
     SALES TARGETS -- set them, then measure the month against them.
     =====================================================================================
       CSM SOP B.3  "Set regional targets for each RSM and monitor performance against them"
       CSM SOP A.2  "Hold RSMs accountable for the performance of their respective regions"
       RSM SOP B.1  "Set and monitor sales targets for each agent/team leader"
       RSM SOP B.3  "Review performance data weekly and monthly, and identify reasons for
                     any decline"

     The Sales performance board answers "how much did we sell". It could never answer
     "against what", because nothing here held a target for a PERSON -- only
     SALES_DAILY_TARGET, one company-wide number per day. A regional target and an agent's
     target are different numbers set by different people, and the SOP asks for both.

     FOUR SCOPES OFF ONE READ. agent, rsm, branch and company are the same rows counted by a
     different key -- that is what a pivot is -- so this must never be four reads. The RSM
     line comes from the register: an agent's own `manager` if somebody set one, else the
     Regional_Manager in the same branch.

     A ROW WITH NO SALES IS THE POINT. An agent who sold nothing against a target of thirty
     is exactly who this report exists to name, so every target appears whether or not it has
     a sale behind it.

     Budget: 1 date-bounded, team-scoped read of watu_loans + 1 bounded register read + 1
     read of the month's targets. */
  async targetsView(db, user, args) {
    requireNav(user, 'targets');
    const a = args || {};
    const period = isMonth(a.period) ? String(a.period) : todayKey().slice(0, 7);
    const { from, to } = monthDays(period);
    /* The register's `branch` column post-dates some deployments, exactly as salesWeek found. */
    const FULL = 'imei, disbursed_date, price, agent, team, branch';
    const BARE = 'imei, disbursed_date, price, agent, team';
    let sales = [];
    try {
      sales = await fetchAll(() => scopeQ(user, db.from('watu_loans').select(FULL)
        .gte('disbursed_date', from).lte('disbursed_date', to)));
    } catch (e) {
      if (!/branch/i.test(String(e && e.message))) throw e;
      sales = await fetchAll(() => scopeQ(user, db.from('watu_loans').select(BARE)
        .gte('disbursed_date', from).lte('disbursed_date', to)));
    }
    let agents = [];
    try {
      agents = await fetchAll(() => db.from('hoop_agents').select('name, role, branch, manager, active'));
    } catch (e) {
      // Before the migration the register has no `manager`; the branch fallback still works.
      if (!/manager/i.test(String(e && e.message))) throw e;
      agents = await fetchAll(() => db.from('hoop_agents').select('name, role, branch, active'));
    }
    let targets = [];
    let notReady = false;
    try {
      targets = await fetchAll(() => db.from('sales_targets')
        .select('period, scope, name, target_qty, target_amount, note, set_by, set_at').eq('period', period));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      notReady = true;
    }
    const idx = managerIndex(agents);
    /* ONE PASS, FOUR KEYS. A sale with no agent named is still a company sale, and saying so
       is better than dropping it: a total that does not match the board is a total nobody
       trusts. */
    const buckets = { agent: new Map(), rsm: new Map(), branch: new Map(), company: new Map() };
    const add = (scope, name, price) => {
      const key = nameKey(name) || '?';
      let g = buckets[scope].get(key);
      if (!g) { g = { name: String(name || '—'), qty: 0, amount: 0 }; buckets[scope].set(key, g); }
      g.qty++; g.amount += num(price);
    };
    for (const s of sales) {
      const who = String(s.agent || '').trim();
      add('agent', who || '(hakuna ajenti / no agent)', s.price);
      const rsm = who ? idx.of(who) : '';
      add('rsm', rsm || '(hakuna RSM / no manager)', s.price);
      add('branch', String(s.branch || idx.branchOf(who) || s.team || '—'), s.price);
      add('company', 'ALL', s.price);
    }
    const tBy = new Map();
    /* A role target is keyed on the ROLE, not on a person's name, so it is normalised the way
       the register spells roles rather than the way people are spelled. */
    for (const t of targets) {
      const k = String(t.scope) === 'role' ? roleKey(t.name) : nameKey(t.name);
      tBy.set(String(t.scope) + '|' + k, t);
    }
    const pct = (got, want) => (want == null || !(num(want) > 0)) ? null : Math.round((num(got) / num(want)) * 100);
    /* THE LADDER. Built once and walked per row: a target set on an RSM (or on the role
       Regional_Manager, or on the country manager above them) reaches every agent beneath as a
       divided share, and the row says which. Nothing derived is stored -- see salesTree. */
    const tree = salesTree(agents);
    const resolved = new Map();
    const targetOf = k => {
      if (!resolved.has(k)) resolved.set(k, resolveTarget(k, tree, tBy, new Set()));
      return resolved.get(k);
    };
    const rowsFor = scope => {
      const seen = new Map();
      for (const [k, g] of buckets[scope]) seen.set(k, { ...g, scope });
      // Every target appears, sales or none: the empty row is the one worth reading.
      for (const t of targets) {
        if (String(t.scope) !== scope) continue;
        const k = nameKey(t.name);
        if (!seen.has(k)) seen.set(k, { name: t.name, qty: 0, amount: 0, scope });
      }
      /* AND EVERYBODY THE LADDER GIVES A TARGET TO. An agent who has sold nothing this month
         and was never typed into this table still has a number to answer for, the moment their
         RSM has one -- and a board that showed only the people who happened to sell would hide
         exactly the rows worth reading. */
      if (scope === 'agent' || scope === 'rsm') {
        for (const [k, a] of tree.byKey) {
          const isRsm = tierOf(a.role) <= 1;
          if ((scope === 'rsm') !== isRsm) continue;
          if (!seen.has(k) && targetOf(k)) seen.set(k, { name: a.name, qty: 0, amount: 0, scope });
        }
      }
      return [...seen.entries()].map(([k, g]) => {
        const t = tBy.get(scope + '|' + k) || null;
        /* THE NUMBER THIS PERSON ANSWERS FOR. Their own if somebody typed one, else their
           role's, else their share of the manager's -- resolveTarget decides, and `source`
           carries the answer onto the screen so nobody wonders where a figure came from. */
        const dv = (scope === 'agent' || scope === 'rsm') ? targetOf(k) : null;
        const targetQty = t && t.target_qty != null ? num(t.target_qty) : (dv ? dv.qty : null);
        const targetAmount = t && t.target_amount != null ? num(t.target_amount) : (dv ? dv.amount : null);
        const source = t ? 'own' : (dv ? dv.source : null);
        /* WHAT EVERYBODY BENEATH THEM ADDS UP TO. The other half of the owner's sentence:
           "it increases to the higher leadership tiers". Where it differs from their own
           target somebody has been overridden below, and that is worth seeing rather than
           quietly reconciling. */
        const kids = (scope === 'rsm' || scope === 'company') ? tree.descendants(k) : [];
        const rolled = kids.reduce((acc, c) => {
          const cv = targetOf(c);
          if (cv && cv.qty != null && tree.childrenOf(c).length === 0) acc += num(cv.qty);
          return acc;
        }, 0);
        return { scope, name: g.name, qty: g.qty, amount: g.amount,
          targetQty, targetAmount,
          pctQty: pct(g.qty, targetQty), pctAmount: pct(g.amount, targetAmount),
          hasTarget: !!(targetQty != null || targetAmount != null),
          // 'own' | 'role' | 'share' | null -- never a number without a provenance.
          targetSource: source,
          targetFrom: t ? '' : (dv ? (dv.from || '') : ''),
          shareOf: (dv && dv.source === 'share') ? (dv.of || 0) : 0,
          rolledQty: kids.length ? rolled : null,
          under: kids.length || 0,
          note: t ? (t.note || '') : '', setBy: t ? (t.set_by || '') : '',
          setAt: t && t.set_at ? Date.parse(t.set_at) : null,
          // Named because somebody set a target and nothing came of it.
          missed: !!((targetQty != null && g.qty < targetQty) || (targetAmount != null && g.amount < targetAmount)),
          manager: (scope === 'agent' || scope === 'rsm')
            ? ((tree.of(tree.parentOf(k)) || {}).name || idx.of(g.name) || '') : '' };
      }).sort((x, y) => (y.amount - x.amount) || (x.name < y.name ? -1 : 1));
    };
    /* The role rows are a SOURCE, not a place on the board: nothing is measured against a role,
       so they carry what was set and how many people draw from it. */
    const roleRows = targets.filter(t => String(t.scope) === 'role').map(t => {
      const rk = roleKey(t.name);
      const holders = [...tree.byKey.values()].filter(a => roleKey(a.role) === rk);
      return { scope: 'role', name: rk, holders: holders.length,
        targetQty: t.target_qty == null ? null : num(t.target_qty),
        targetAmount: t.target_amount == null ? null : num(t.target_amount),
        note: t.note || '', setBy: t.set_by || '', setAt: t.set_at ? Date.parse(t.set_at) : null };
    }).sort((x, y) => (x.name < y.name ? -1 : 1));
    const rows = { agent: rowsFor('agent'), rsm: rowsFor('rsm'), branch: rowsFor('branch'),
      company: rowsFor('company'), role: roleRows };
    const co = rows.company[0] || { qty: 0, amount: 0, targetQty: null, targetAmount: null };
    return { ok: true, period, from, to, notReady, scopes: TARGET_SCOPES, rows,
      // The names the form offers, so nobody types a target against a spelling nothing matches.
      names: {
        agent: [...new Set(agents.filter(x => x.active !== false).map(x => String(x.name || '').trim()).filter(Boolean))].sort(),
        rsm: [...new Set(agents.filter(x => /REGIONAL|COUNTRY_SALES/.test(K(x.role || '').replace(/\s+/g, '_')))
          .map(x => String(x.name || '').trim()).filter(Boolean))].sort(),
        branch: [...new Set(agents.map(x => String(x.branch || '').trim()).filter(Boolean))].sort(),
        /* The roles the register actually uses, so a target is never set against a spelling
           nobody holds. The ladder's own rungs first, then anything else somebody has typed
           into the register -- offered rather than refused, because a company that invents a
           role should still be able to give it a number. */
        role: [...new Set(agents.map(x => roleKey(x.role)).filter(Boolean))]
          .sort((x, y) => (tierOf(x) - tierOf(y)) || (x < y ? -1 : 1)),
      },
      totals: { sales: sales.length, amount: sales.reduce((s, r) => s + num(r.price), 0),
        targetQty: co.targetQty, targetAmount: co.targetAmount,
        pctQty: pct(co.qty, co.targetQty), pctAmount: pct(co.amount, co.targetAmount),
        withTarget: TARGET_BOARD_SCOPES.reduce((s, k) => s + rows[k].filter(r => r.hasTarget).length, 0),
        missed: TARGET_BOARD_SCOPES.reduce((s, k) => s + rows[k].filter(r => r.hasTarget && r.missed).length, 0),
        /* How much of the board is answering for a number NOBODY TYPED -- the cascade doing
           its job. A company where this is zero has not set anything at the top. */
        derived: TARGET_BOARD_SCOPES.reduce((s, k) =>
          s + rows[k].filter(r => r.targetSource === 'share' || r.targetSource === 'role').length, 0),
        roles: rows.role.length } };
  },

  /** SET ONE. Upserted on (period, scope, name), so re-setting a target corrects it rather
      than filing a second one beside it. */
  async targetSave(db, user, args) {
    requireNav(user, 'targets');
    requireWrite(user);
    const a = args || {};
    const period = isMonth(a.period) ? String(a.period) : '';
    if (!period) bad('Chagua mwezi (YYYY-MM). / Choose a month.');
    const scope = String(a.scope || '').trim().toLowerCase();
    if (!TARGET_SCOPES.includes(scope)) bad('Aina ya lengo si sahihi. / Unknown target scope.');
    /* A ROLE IS STORED THE WAY THE REGISTER SPELLS ROLES -- underscored and upper-cased -- so
       "regional manager", "Regional_Manager" and "REGIONAL MANAGER" are one target rather than
       three, and the tree can look it up by the same key it reads off a person's row. */
    const name = scope === 'company' ? 'ALL'
      : scope === 'role' ? roleKey(a.name).slice(0, 120)
      : String(a.name == null ? '' : a.name).trim().slice(0, 120);
    if (!name) bad(scope === 'role' ? 'Chagua wadhifa. / Choose a role.'
      : 'Andika jina. / Give the name the target is for.');
    /* A TARGET OF NOTHING IS NOT A TARGET. Zero is allowed and meaningful (a month off); both
       fields empty is somebody pressing Save on a blank form. */
    const has = v => v != null && String(v).trim() !== '';
    const qty = has(a.qty) ? Math.floor(num(a.qty)) : null;
    const amount = has(a.amount) ? Math.round(num(a.amount)) : null;
    if (qty == null && amount == null) bad('Weka idadi au kiasi. / Set a quantity or an amount.');
    if (qty != null && (qty < 0 || qty > 1000000)) bad('Idadi si sahihi. / That quantity is not a target.');
    if (amount != null && (amount < 0 || amount > 1e12)) bad('Kiasi si sahihi. / That amount is not a target.');
    const now = new Date().toISOString();
    const row = { period, scope, name, target_qty: qty, target_amount: amount,
      note: String(a.note == null ? '' : a.note).trim().slice(0, 2000) || null,
      set_by: user.name || '', set_at: now, updated_at: now };
    const { error } = await db.from('sales_targets').upsert([row], { onConflict: 'period,scope,name' });
    if (error) {
      if (tableMissing(error)) bad(TARGET_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, period, scope, name, targetQty: qty, targetAmount: amount };
  },

  /** REMOVE ONE. Setting a target to zero and deleting it are different facts: zero is "sell
      nothing this month", gone is "nobody has said". */
  async targetDelete(db, user, args) {
    requireNav(user, 'targets');
    requireWrite(user);
    const a = args || {};
    const period = isMonth(a.period) ? String(a.period) : '';
    const scope = String(a.scope || '').trim().toLowerCase();
    // Deleting a role target has to key it the same way saving one did, or it deletes nothing.
    const name = scope === 'role' ? roleKey(a.name) : String(a.name == null ? '' : a.name).trim();
    if (!period || !TARGET_SCOPES.includes(scope) || !name) bad('Lengo halijachaguliwa. / No target chosen.');
    const { error } = await db.from('sales_targets').delete()
      .eq('period', period).eq('scope', scope).eq('name', name);
    if (error) {
      if (tableMissing(error)) bad(TARGET_NOT_READY);
      throw new Error(error.message);
    }
    return { ok: true, period, scope, name };
  },

  /** WHO AN AGENT REPORTS TO (RSM SOP D, CSM SOP J). The one field of the register the office
      maintains by hand; everything else about an agent comes from the SyscoPos upload. Blank
      clears the override and the branch fallback takes over again. */
  /* =====================================================================================
     THE STAFF PANE: each rank, and each leader's own channel.
     =====================================================================================
       "I needed the staff panel to be like of hope pmo -- don't put report to. But each
        person gets there by role, and clicking their panel needs filling who their channel
        data, like we start with 3: rsm, agent and team leader."

       "Country_Sales_Manager -- this is company admin, no need to be in the list.
        Regional_Manager -- these are the rsm, and on the staff pane we can activate or
        deactivate them; if deactivated even their login attempts can't work.
        Team_Leader -- we expect to have them again.  Field_Officer -- the agents."

     THE EDIT RUNS THE OTHER WAY ROUND, and that is the whole of "don't put report to". The
     column is the same one -- `manager`, which the target cascade already walks -- but it was
     only ever editable from the SUBORDINATE's row: open a field officer, type their leader's
     name. That is the wrong end of the question. Nobody sits down to decide who one agent
     reports to; they sit down with an RSM and decide who is in that RSM's channel. So the
     leader's panel lists the rank below and you tick your way down it, and the server writes
     `manager` on each person that changed.

     WHAT IS DERIVED IS SHOWN BUT NOT TICKABLE. Where `manager` is blank the cascade falls back
     to the branch, and that is right for almost everybody -- so those people appear on the
     leader's panel as "kwa tawi / by branch", greyed, with no checkbox. Making them tickable
     would mean a tick that changes nothing and an untick that cannot be honoured.
     ===================================================================================== */
  async staffChannel(db, user, args) {
    requireNav(user, 'staff');
    const phone = String((args && args.phone) || '').trim();
    if (!phone) bad('Mfanyakazi hajachaguliwa. / No staff member chosen.');
    const agents = await staffAgents(db);
    const leader = agents.find(r => String(r.phone) === phone);
    if (!leader) bad('Mfanyakazi hayupo kwenye register. / That person is not in the register.');

    const tree = salesTree(agents);
    const myKey = nameKey(leader.name);
    const myTier = tierOf(leader.role);
    /* THE RANK DIRECTLY BELOW. An RSM fills in team leaders, a team leader fills in agents.
       Reaching further down would let one tick put an agent under an RSM with a team leader
       standing between them, which is a hierarchy the roll-up cannot then explain. */
    const below = agents.filter(r => tierOf(r.role) === myTier + 1);
    const members = below.map(r => {
      const k = nameKey(r.name);
      const named = nameKey(r.manager || '');
      return {
        name: r.name, phone: r.phone || '', role: r.role || '', branch: r.branch || '',
        active: r.active !== false,
        /* Three states, and the difference between the first two is what makes this pane
           honest: `mine` was typed by a person, `branch` was worked out by the system. */
        mine: !!named && named === myKey,
        branch: !named && tree.parentOf(k) === myKey,
        elsewhere: named && named !== myKey ? (tree.of(named) ? tree.of(named).name : r.manager) : '',
        // How many sit under them in turn, so an RSM can see the size of a channel at a glance.
        under: tree.descendants(k).length,
      };
    }).sort((a, b) => (b.mine ? 1 : 0) - (a.mine ? 1 : 0)
      || (b.branch ? 1 : 0) - (a.branch ? 1 : 0)
      || String(a.name).localeCompare(String(b.name)));

    return { ok: true,
      leader: { name: leader.name, phone: leader.phone || '', role: leader.role || '',
        branch: leader.branch || '', active: leader.active !== false,
        tier: myTier, under: tree.descendants(myKey).length },
      // A field officer has no rank below them; the pane says so rather than showing an empty box.
      leaf: myTier >= TARGET_TIERS.length - 1,
      members,
      counts: { mine: members.filter(m => m.mine).length,
        branch: members.filter(m => m.branch).length, all: members.length } };
  },

  /** Who is in this leader's channel, written as `manager` on each person that changed.
      Only the rank directly below can be named, and only explicit assignments are touched --
      a person who lands here by branch has nothing stored and nothing to clear. */
  async staffChannelSave(db, user, args) {
    requireNav(user, 'staff');
    requireWrite(user);
    const a = args || {};
    const phone = String(a.phone || '').trim();
    if (!phone) bad('Mfanyakazi hajachaguliwa. / No staff member chosen.');
    const agents = await staffAgents(db);
    const leader = agents.find(r => String(r.phone) === phone);
    if (!leader) bad('Mfanyakazi hayupo kwenye register. / That person is not in the register.');
    const myKey = nameKey(leader.name);
    const myTier = tierOf(leader.role);
    const want = new Set((Array.isArray(a.members) ? a.members : [])
      .map(x => String(x || '').trim()).filter(Boolean));

    const below = agents.filter(r => tierOf(r.role) === myTier + 1);
    const byPhone = new Map(below.map(r => [String(r.phone), r]));
    /* A PHONE THAT IS NOT ON THE RANK BELOW IS REFUSED, not ignored. The pane cannot send one,
       but the pane is not the only thing that can call this, and silently dropping it would
       report a save that did not happen. */
    for (const p of want) {
      if (!byPhone.has(p)) {
        bad('Mtu huyu si wa ngazi inayofuata. / That person is not on the rank below this one.');
      }
    }
    const add = [], drop = [];
    for (const r of below) {
      const p = String(r.phone);
      const named = nameKey(r.manager || '');
      if (want.has(p) && named !== myKey) add.push(p);
      // Only ever clears an assignment that points HERE. Somebody else's people are not ours
      // to un-assign from this screen, and a branch-derived one has nothing stored at all.
      if (!want.has(p) && named === myKey) drop.push(p);
    }
    const at = new Date().toISOString();
    const write = async (phones, manager) => {
      if (!phones.length) return;
      const { error } = await db.from('hoop_agents')
        .update({ manager, updated_at: at }).in('phone', phones);
      /* POSTGREST REFUSES BY RESOLVING. A channel that reported itself saved while the column
         was missing would leave an RSM believing their team was assigned. */
      if (error) {
        if (/manager/i.test(String(error.message))) bad(TARGET_NOT_READY);
        throw new Error(error.message);
      }
    };
    await write(add, leader.name);
    await write(drop, null);
    clearAgentIndex(db);   // the channel just moved in hoop_agents -- the next read sees it now
    return { ok: true, phone, added: add.length, removed: drop.length };
  },

  /* ACTIVATE OR DEACTIVATE, AND THE DOOR WITH IT.
     -------------------------------------------------------------------------------------
       "On the staff pane we can activate or deactivate them; if deactivated even their login
        attempts can't work."

     TWO REGISTERS, ONE ACT. `hoop_agents.active` says whether somebody works here;
     `access_codes` is what opens the door, and until now nothing joined them -- so a person
     marked inactive in the staff register could still sign in all afternoon. This does both,
     and REPORTS WHICH CODES IT TOUCHED rather than doing it quietly: an act that reaches a
     second table needs to say so on screen.

     The codes are matched BY NAME, because that is the only thing the two registers share.
     That is worth saying out loud rather than hiding: where nothing matches, the answer is
     "deactivated in the register, no portal code matched" -- never a silent half-success.

     ADMIN IS NEVER SHUT OUT. The standing rule, and here it is also the lockout guard: an
     admin code suspended by this pane would leave nobody able to lift it. */
  async staffActive(db, user, args) {
    requireNav(user, 'staff');
    requireWrite(user);
    const a = args || {};
    const phone = String(a.phone || '').trim();
    if (!phone) bad('Mfanyakazi hajachaguliwa. / No staff member chosen.');
    const active = a.active === true || a.active === 'true';
    const at = new Date().toISOString();
    const { data, error } = await db.from('hoop_agents')
      .update({ active, updated_at: at }).eq('phone', phone).select('phone, name');
    if (error) throw new Error(error.message);
    if (!data || !data.length) bad('Mfanyakazi hayupo kwenye register. / That person is not in the register.');
    const name = data[0].name || '';

    const codes = [];
    let doorKnown = true;
    try {
      const rows = await fetchAll(() => db.from('access_codes').select('code, name, role'));
      const mine = rows.filter(r => nameKey(r.name) === nameKey(name));
      for (const r of mine) {
        if (isAdminRole({ role: r.role })) { codes.push({ code: r.code, skipped: 'admin' }); continue; }
        const patch = active
          ? { suspend_from: null, suspend_to: null }
          // Open-ended: suspendedOn reads a `from` with no `to` as "from that day until lifted".
          : { suspend_from: todayKey(), suspend_to: null };
        const { error: sErr } = await db.from('access_codes').update(patch).eq('code', r.code);
        if (sErr) {
          if (/suspend_from|suspend_to/i.test(String(sErr.message))) { doorKnown = false; break; }
          throw new Error(sErr.message);
        }
        codes.push({ code: r.code, skipped: '' });
      }
    } catch (e) {
      if (!tableMissing(e)) throw e;
      doorKnown = false;
    }
    // Two tables moved: hoop_agents.active (agentIndex's own read) and, where the door
    // matched a code, access_codes.suspend_from/to (rosterFull's away set). Both busted so
    // the very next list()/summary or "who reports to whom" sees this instant, not in 15
    // minutes or 30 seconds.
    clearAgentIndex(db);
    clearRosterCache(db);
    return { ok: true, phone, name, active,
      /* What actually happened at the door, in the caller's hands rather than assumed. */
      doorKnown,
      codes: codes.filter(c => !c.skipped).length,
      adminSkipped: codes.filter(c => c.skipped === 'admin').length };
  },

  async staffManager(db, user, args) {
    requireNav(user, 'staff');
    requireWrite(user);
    const a = args || {};
    const phone = String(a.phone == null ? '' : a.phone).trim();
    if (!phone) bad('Mfanyakazi hajachaguliwa. / No staff member chosen.');
    const manager = String(a.manager == null ? '' : a.manager).trim().slice(0, 120);
    const { data, error } = await db.from('hoop_agents')
      .update({ manager: manager || null, updated_at: new Date().toISOString() })
      .eq('phone', phone).select('phone');
    if (error) {
      if (/manager/i.test(String(error.message))) bad(TARGET_NOT_READY);
      throw new Error(error.message);
    }
    if (!data || !data.length) bad('Mfanyakazi hayupo kwenye register. / That person is not in the register.');
    clearAgentIndex(db);   // the tree just changed -- the next roll-up/fence read sees it now
    return { ok: true, phone, manager };
  },

  /* =====================================================================================
     STOCK REQUESTS -- ask, decide against the aging gate, hand over.
     =====================================================================================
       Store SOP B.1  "Receive the stock request from the RSM in the system"
       Store SOP B.2  "Confirm the RSM/agent has no outstanding aging stock"
       Store SOP B.5-B.9  the pre-numbered note, the joint count, the photographs, the
                      signature, and the courier's documents
       Store SOP E    "No new stock is released to any RSM/agent with outstanding aging
                      stock until it is fully sold, returned, or reconciled"

     THE GATE IS THE POINT. Everything else here is the same request shape as the imprest and
     the advance; what is new is that the approval can be refused by ARITHMETIC rather than by
     somebody remembering. The figures come from hoop_aged_stock, the shop's own daily upload,
     so the gate and the Aging Stock Tracker are one file. Releasing anyway is allowed -- the
     SOP escalates, it does not lock the door -- but it takes a reason and the reason is kept.

     Three navs, granted the ordinary way: stockreq asks, stockappr decides and hands over,
     stockrep reads the tracker and the distribution report. */

  /** Anybody who may ask, and the desk (which files on an RSM's behalf when they phone in).
      Budget: the shared stockAgingIndex (0 trips warm within its 20-30s TTL, ~7 on a miss --
      the memo's own aux reads plus its hoop_aged_stock/policy pair) + 1 stock_requests
      insert + the notification email (not a DB trip). */
  async stockRequest(db, user, args) {
    requireAnyNav(user, ['stockreq', 'stockappr']);
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    // Whose shelf it lands on. Defaults to the person asking, which is the usual case.
    const holder = S(a.holder, 120) || (user.name || '');
    if (!holder) bad('Andika anayepokea stoo. / Say who the stock is for.');
    const item = S(a.item, 120);
    if (!item) bad('Chagua modeli. / Give the model.');
    const qty = Math.floor(num(a.qty));
    if (!(qty > 0)) bad('Idadi lazima iwe zaidi ya sifuri. / The quantity must be more than zero.');
    if (qty > 5000) bad('Idadi ni kubwa mno. / That quantity is too large.');
    /* THE TRACKER AS IT STOOD THIS MORNING, stamped on the row. A request that should never
       have been filed stays visible as one even after the stock has gone out. */
    const idx = await stockAgingIndex(db);
    const gate = idx.for(holder);
    const at = new Date().toISOString();
    const row = {
      requested_at: at, updated_at: at,
      staff_code: user.code || null, staff_name: user.name || '', staff_role: user.role || '',
      holder, destination: S(a.destination, 120) || null, item, qty,
      reason: S(a.reason, 2000) || null,
      aging_count: gate.aging, aging_oldest_days: gate.oldest || null, aging_as_of: gate.asOf || null,
      status: 'pending', updated_by: user.name || '',
    };
    const { data, error } = await db.from('stock_requests').insert([row]).select('id');
    if (error) {
      if (tableMissing(error)) bad(STOCK_NOT_READY);
      throw new Error(error.message);
    }
    const id = data && data[0] ? String(data[0].id) : null;
    const mail = await sendMail(db, { toKey: 'STOCK_EMAIL',
      subject: 'HOOPLOAN — ombi la stoo / stock request: ' + item + ' ×' + qty + ' (' + holder + ')',
      html: noticeHtml('Ombi jipya la stoo / New stock request', [
        ['Kwa ajili ya / For', holder], ['Modeli / Model', item], ['Idadi / Quantity', String(qty)],
        ['Inakwenda / Destination', row.destination || '—'], ['Ameomba / Requested by', user.name || ''],
        ['Stoo iliyokaa / Aging stock', gate.aging
          ? gate.aging + ' pcs zaidi ya siku ' + gate.agingDays + ' (kongwe: ' + gate.oldest + ') — SOP E'
          : 'hakuna / none'],
        ['Sababu / Reason', String(row.reason || '').slice(0, 400)],
      ], 'Fungua Idhini ya stoo kuamua. / Open the stock approval pane to decide.') });
    return { ok: true, id, aging: gate, emailed: mail.sent, emailNote: mail.sent ? '' : mail.reason };
  },

  /** The asker's own requests, and the gate as it stands for them right now.
      Budget: 1 bounded stock_requests read (.eq('staff_code', ...)) + the shared
      stockAgingIndex (0 trips warm, ~7 on a miss). Two back-to-back calls on the same
      request now cost the aux reads once, not twice. */
  async stockMine(db, user) {
    requireNav(user, 'stockreq');
    let rows;
    try {
      rows = await fetchAll(() => db.from('stock_requests').select(STOCK_COLS).eq('staff_code', user.code || '~none~'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, aging: null };
    }
    const idx = await stockAgingIndex(db);
    return { ok: true, rows: rows.map(r => stockRow(r, user.code)).sort(stockWorkFirst),
      aging: idx.for(user.name || ''), asOf: idx.asOf };
  },

  /** THE STORE DESK. Every request, work first, each carrying the gate as it stands NOW --
      a request filed on Monday is a different question by Wednesday.
      Budget: 1 stock_requests read + the shared stockAgingIndex (0 trips warm, ~7 on a
      miss). Measured 11 trips / 10,671 rows cold. */
  async stockQueue(db, user, args) {
    requireNav(user, 'stockappr');
    const a = args || {};
    let rows;
    try {
      rows = await fetchAll(() => db.from('stock_requests').select(STOCK_COLS));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, rows: [], notReady: true, counts: { pending: 0, approved: 0, issued: 0, rejected: 0, blocked: 0 } };
    }
    const idx = await stockAgingIndex(db);
    const all = rows.map(r => {
      const o = stockRow(r, user.code);
      o.agingNow = idx.for(o.holder);
      return o;
    });
    const want = String(a.state || '').trim();
    const shown = all
      .filter(r => want === 'all' ? true
        : want === 'blocked' ? (r.status === 'pending' && r.agingNow.blocked)
        : want ? r.status === want
        : (r.status === 'pending' || r.status === 'approved'))
      .sort(stockWorkFirst);
    return { ok: true, rows: shown, asOf: idx.asOf, agingDays: idx.policy.agingDays,
      counts: {
        pending: all.filter(r => r.status === 'pending').length,
        approved: all.filter(r => r.status === 'approved').length,
        issued: all.filter(r => r.status === 'issued').length,
        rejected: all.filter(r => r.status === 'rejected').length,
        blocked: all.filter(r => r.status === 'pending' && r.agingNow.blocked).length,
      } };
  },

  /** THE DECISION, AND THE GATE (SOP B.2, E). Approving somebody who is holding aging stock
      takes an explicit override and a reason; rejecting never does.
      Budget: 1 keyed stock_requests read +, on approval, a FRESH stockAgingIndex (always a
      real read, `{ fresh: true }` -- see there for why) + 1 guarded update. */
  async stockDecide(db, user, args) {
    requireNav(user, 'stockappr');
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    let rows;
    try {
      rows = await fetchAll(() => db.from('stock_requests').select(STOCK_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(STOCK_NOT_READY);
    }
    const row = rows.find(r => String(r.id) === id);
    if (!row) bad('Ombi halipo. / That request no longer exists.');
    if (row.status !== 'pending') bad('Ombi hili limeshaamuliwa. / That request has already been decided.');
    const approve = a.approve === true;
    const comment = S(a.comment, 2000);
    if (!approve && !comment) bad('Sababu inahitajika ukikataa. / A reason is required when rejecting.');
    const at = new Date().toISOString();
    const patch = { status: approve ? 'approved' : 'rejected', comment: comment || null,
      decided_by: user.name || '', decided_at: at, updated_by: user.name || '', updated_at: at };
    if (approve) {
      const qty = a.qty == null || a.qty === '' ? num(row.qty) : Math.floor(num(a.qty));
      if (!(qty > 0)) bad('Idadi inayotolewa lazima iwe zaidi ya sifuri. / The released quantity must be more than zero.');
      if (qty > num(row.qty)) bad('Huwezi kutoa zaidi ya kilichoombwa. / You cannot release more than was asked for.');
      patch.approved_qty = qty;
      /* THE GATE, RECOMPUTED LIVE rather than read off the stamp -- and { fresh: true } so
         it is recomputed off the DATABASE rather than off the shared 20-30s memo too. A SOP-E
         release decision must never pass on the strength of a devices/old_stock snapshot a
         deviceEnrol or a bad busting path let go stale: this is the one caller that cannot
         wait out the TTL, so it always pays the full read instead of trusting the cache. */
      const gate = (await stockAgingIndex(db, { fresh: true })).for(row.holder);
      if (gate.blocked) {
        const reason = S(a.overrideReason, 500);
        if (a.overrideAging !== true || !reason) {
          bad(row.holder + ' ana stoo ' + gate.aging + ' iliyokaa zaidi ya siku ' + gate.agingDays
            + ' (kongwe: siku ' + gate.oldest + ', deki ya ' + (gate.asOf || '—') + '). '
            + 'SOP E: hakuna stoo mpya mpaka iuzwe, irudishwe au ipatanishwe. Ukiamua kutoa hata hivyo, '
            + 'tumia "Toa hata hivyo" na uandike sababu. '
            + '/ Outstanding aging stock: no new stock until it is sold, returned or reconciled. '
            + 'Release anyway only with a recorded reason.');
        }
        patch.aging_override = true;
        patch.aging_override_reason = reason;
      }
    }
    /* GUARDED on what was read, so two desks cannot both decide the same request. */
    const { data, error } = await db.from('stock_requests').update(patch)
      .eq('id', id).eq('status', 'pending').select('id');
    if (error) throw new Error(error.message);
    if (!data || !data.length) bad('Ombi hili limeamuliwa na mtu mwingine sasa hivi. / Somebody else just decided this request.');
    return { ok: true, id, status: patch.status, approvedQty: patch.approved_qty == null ? null : patch.approved_qty,
      agingOverride: !!patch.aging_override };
  },

  /** THE HANDOVER (SOP B.5-B.9). Only on an approved request, once: the note number, the joint
      count, who signed, the courier's papers, the IMEIs and up to three photographs. Any IMEI
      the phone registry already knows has its holder moved, so "who has it" stops being two
      different answers in two different panes.
      Budget: 1 keyed stock_requests read + 1 guarded claim update + 1 stock_handovers insert
      + up to 2 more inserts (items, photos, only when either is non-empty) + 1 devices
      `.in()` update per 200-IMEI chunk of the note (FIX 4 of the postgres-war audit -- was
      one per IMEI). */
  async stockIssue(db, user, args) {
    requireNav(user, 'stockappr');
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
    const id = String(a.id || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    let rows;
    try {
      rows = await fetchAll(() => db.from('stock_requests').select(STOCK_COLS).eq('id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(STOCK_NOT_READY);
    }
    const row = rows.find(r => String(r.id) === id);
    if (!row) bad('Ombi halipo. / That request no longer exists.');
    if (row.status === 'issued') bad('Stoo hii tayari imetolewa. / That stock has already been handed over.');
    if (row.status !== 'approved') bad('Idhinisha kwanza kabla ya kutoa. / Approve the request before handing anything over.');
    /* B.6 AND B.8 ARE NOT PAPERWORK. Without the joint count and a name on the note there is
       nobody to hold accountable for a shortage, which is the whole objective of this SOP. */
    if (a.countedJointly !== true) bad('Thibitisha mmehesabu pamoja. / Confirm the joint physical count (SOP B.6).');
    const receivedBy = S(a.receivedBy, 120);
    if (!receivedBy) bad('Andika jina la aliyepokea na kusaini. / Name the person who received and signed (SOP B.8).');
    const courier = S(a.courier, 120);
    const docsComplete = a.docsComplete === true;
    if (courier && !docsComplete) {
      bad('Ikitumwa kwa kozi, thibitisha nyaraka zote zipo kabla haijaondoka. '
        + '/ For a courier dispatch, confirm the documents are complete before it leaves (SOP B.9).');
    }
    /* THE IMEIs ON THE NOTE (B.5). Digits only, de-duplicated, and never more than were
       approved -- a note that lists more phones than were released is a shortage waiting to
       be argued about. */
    const seen = new Set();
    const imeis = [];
    for (const v of (Array.isArray(a.imeis) ? a.imeis : String(a.imeis || '').split(/[\s,;]+/))) {
      const d = String(v == null ? '' : v).replace(/\D/g, '');
      if (!d) continue;
      if (d.length < 14 || d.length > 17) bad('IMEI "' + d + '" si sahihi. / That IMEI is not a valid length.');
      if (seen.has(d)) continue;
      seen.add(d); imeis.push(d);
    }
    const approved = row.approved_qty == null ? num(row.qty) : num(row.approved_qty);
    if (imeis.length > approved) {
      bad('Umeorodhesha IMEI ' + imeis.length + ' lakini zilizoidhinishwa ni ' + approved
        + '. / More IMEIs listed than were approved.');
    }
    const photos = Array.isArray(a.photos) ? a.photos.filter(p => p != null && p !== '') : [];
    if (photos.length > IMP_PHOTO_MAX) bad('Picha ni nyingi mno (kiwango ni ' + IMP_PHOTO_MAX + '). / Too many photos.');
    const sized = photos.map(p => ({ data: String(p), bytes: photoBytes(p) }));
    if (sized.some(p => p.bytes == null)) bad('Picha moja si picha. / One of those is not an image.');
    if (sized.some(p => p.bytes > IMP_PHOTO_MAX_BYTES)) {
      bad('Picha moja ni kubwa mno (zaidi ya ' + Math.round(IMP_PHOTO_MAX_BYTES / 1024) + 'KB). Ipunguze kisha jaribu tena. '
        + '/ One photo is too large; shrink it and try again.');
    }
    if (sized.some(p => p.bytes < IMP_PHOTO_MIN_BYTES)) bad('Picha moja ni ndogo mno. / One photo is too small to be a photograph.');

    const at = new Date().toISOString();
    /* CLAIM THE REQUEST FIRST, guarded on `approved`, so two store keepers pressing at once
       cannot write two handover notes for one release. The unique index on request_id would
       catch it too; this catches it before any photo is written. */
    const { data: claimed, error: cErr } = await db.from('stock_requests')
      .update({ status: 'issued', issued_at: at, issued_by: user.name || '', updated_by: user.name || '', updated_at: at })
      .eq('id', id).eq('status', 'approved').select('id');
    if (cErr) throw new Error(cErr.message);
    if (!claimed || !claimed.length) bad('Stoo hii imeshatolewa na mtu mwingine sasa hivi. / Somebody else just handed this stock over.');

    const { data: hv, error: hErr } = await db.from('stock_handovers').insert([{
      request_id: id, at, by_code: user.code || null, by_name: user.name || '',
      note_no: S(a.noteNo, 60) || null, counted_jointly: true, received_by: receivedBy,
      condition_note: S(a.conditionNote, 2000) || null, courier: courier || null,
      docs_complete: docsComplete, qty: imeis.length || approved,
    }]).select('id');
    if (hErr) throw new Error(hErr.message);
    const hid = hv && hv[0] ? String(hv[0].id) : null;
    if (imeis.length) {
      const { error: iErr } = await db.from('stock_handover_items')
        .insert(imeis.map(imei => ({ handover_id: hid, imei, condition: S(a.conditionNote, 120) || null })));
      if (iErr) throw new Error(iErr.message);
    }
    if (sized.length) {
      const { error: pErr } = await db.from('stock_handover_photos')
        .insert(sized.map((p, i) => ({ handover_id: hid, seq: i + 1, data: p.data, bytes: p.bytes })));
      if (pErr) throw new Error(pErr.message);
    }
    /* WHO HAS IT, in the one place that locks phones. Allowed to fail quietly PER CHUNK: a
       device not in the registry is normal (only enrolled phones are there -- `.in()` simply
       does not match it, no error at all), and a registry hiccup must never undo a handover
       the store has physically made. One `.in()` update per 200 IMEIs, not one round trip per
       handset: a note for five hundred phones used to be five hundred awaited updates, and
       `moved` is counted off the rows PostgREST actually reports changed, exactly as before. */
    let moved = 0;
    for (let i = 0; i < imeis.length; i += 200) {
      const slice = imeis.slice(i, i + 200);
      try {
        const { data: up } = await db.from('devices').update({ holder: row.holder }).in('imei', slice).select('imei');
        if (up) moved += up.length;
      } catch (e) { /* the note is the record either way */ }
    }
    return { ok: true, id, handoverId: hid, imeis: imeis.length, photos: sized.length, holdersMoved: moved };
  },

  /** One handover note, with its IMEIs. The desk and the report see any; an asker sees only
      the note for their own request.
      Budget: 1 keyed stock_handovers read + 1 keyed stock_handover_items read + 1 keyed
      stock_handover_photos read (count only); an asker (not the desk/report) pays 1 more,
      keyed against stock_requests, to check the request is theirs. Measured 3 trips / 6 rows
      (desk). */
  async stockHandover(db, user, args) {
    requireAnyNav(user, ['stockreq', 'stockappr', 'stockrep']);
    const id = String((args && args.id) || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    const navs = navsFor(user);
    if (!navs.includes('stockappr') && !navs.includes('stockrep')) {
      let own;
      try {
        own = await fetchAll(() => db.from('stock_requests').select('id, staff_code').eq('id', id));
      } catch (e) {
        if (!tableMissing(e)) throw e;
        return { ok: true, handover: null, items: [], notReady: true };
      }
      const r = own.find(x => String(x.id) === id);
      if (!r || String(r.staff_code || '') !== String(user.code || '')) bad('Ombi halipo. / That request no longer exists.');
    }
    let hv;
    try {
      hv = await fetchAll(() => db.from('stock_handovers').select('*').eq('request_id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, handover: null, items: [] };
    }
    const h = hv[0];
    if (!h) return { ok: true, handover: null, items: [] };
    let items = [];
    try {
      items = await fetchAll(() => db.from('stock_handover_items').select('imei, condition').eq('handover_id', String(h.id)));
    } catch (e) { items = []; }
    let photos = 0;
    try {
      photos = (await fetchAll(() => db.from('stock_handover_photos').select('seq').eq('handover_id', String(h.id)))).length;
    } catch (e) { photos = 0; }
    return { ok: true,
      handover: { id: String(h.id), at: h.at ? Date.parse(h.at) : null, by: h.by_name || '',
        noteNo: h.note_no || '', countedJointly: !!h.counted_jointly, receivedBy: h.received_by || '',
        conditionNote: h.condition_note || '', courier: h.courier || '', docsComplete: !!h.docs_complete,
        qty: num(h.qty), photos },
      items: items.map(i => ({ imei: String(i.imei), condition: i.condition || '' })).sort((x, y) => (x.imei < y.imei ? -1 : 1)) };
  },

  /** The photographs of one handover (SOP B.7), fetched only when somebody asks to see them.
      Budget: 1 keyed stock_handovers read + 1 keyed stock_handover_photos read; an asker
      pays 1 more, keyed against stock_requests. Measured 2 trips / 1 row (desk). */
  async stockPhotos(db, user, args) {
    requireAnyNav(user, ['stockreq', 'stockappr', 'stockrep']);
    const id = String((args && args.id) || '').trim();
    if (!isUuid(id)) bad('Ombi halijachaguliwa. / No request chosen.');
    const navs = navsFor(user);
    if (!navs.includes('stockappr') && !navs.includes('stockrep')) {
      let own;
      try {
        own = await fetchAll(() => db.from('stock_requests').select('id, staff_code').eq('id', id));
      } catch (e) {
        if (!tableMissing(e)) throw e;
        return { ok: true, photos: [], notReady: true };
      }
      const r = own.find(x => String(x.id) === id);
      if (!r || String(r.staff_code || '') !== String(user.code || '')) bad('Ombi halipo. / That request no longer exists.');
    }
    let hv;
    try {
      hv = await fetchAll(() => db.from('stock_handovers').select('id').eq('request_id', id));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      return { ok: true, photos: [] };
    }
    if (!hv[0]) return { ok: true, photos: [] };
    let rows = [];
    try {
      rows = await fetchAll(() => db.from('stock_handover_photos').select('seq, data, bytes').eq('handover_id', String(hv[0].id)));
    } catch (e) { rows = []; }
    return { ok: true, photos: rows.map(p => ({ seq: num(p.seq), data: p.data, bytes: num(p.bytes) }))
      .sort((x, y) => x.seq - y.seq) };
  },

  /** THE AGING STOCK TRACKER (SOP E.3) and the distribution report (B.11), on one pane: who is
      holding what and for how long, the low-stock alert (SOP G), and every request in a period
      with what was released against it.
      Budget: the shared stockAgingIndex (0 trips warm, ~7 on a miss) + 1 stock_requests
      read. Measured 11 trips / 10,671 rows cold. */
  async stockReqReport(db, user, args) {
    requireNav(user, 'stockrep');
    const a = args || {};
    const idx = await stockAgingIndex(db);
    let rows = [];
    let notReady = false;
    try {
      rows = await fetchAll(() => db.from('stock_requests').select(STOCK_COLS));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      notReady = true;
    }
    const from = isDay(a.from) ? String(a.from) : null;
    const to = isDay(a.to) ? String(a.to) : null;
    const want = String(a.status || '').trim();
    const holder = K(a.holder);
    const all = rows.map(r => stockRow(r, user.code));
    const day = ms => new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
    const inPeriod = all
      .filter(r => !from || (r.at && day(r.at) >= from))
      .filter(r => !to || (r.at && day(r.at) <= to))
      .filter(r => !holder || nameKey(r.holder) === nameKey(a.holder));
    const shown = inPeriod.filter(r => !STOCK_STATES.includes(want) || r.status === want)
      .sort((x, y) => (y.at || 0) - (x.at || 0));
    const issued = inPeriod.filter(r => r.status === 'issued');
    return { ok: true, rows: shown, notReady,
      aging: { asOf: idx.asOf, agingDays: idx.policy.agingDays, pieces: idx.pieces,
        lowAlert: idx.policy.lowAlert, low: idx.pieces > 0 && idx.pieces < idx.policy.lowAlert,
        holders: idx.holders },
      totals: {
        count: inPeriod.length,
        pending: inPeriod.filter(r => r.status === 'pending').length,
        approved: inPeriod.filter(r => r.status === 'approved').length,
        rejected: inPeriod.filter(r => r.status === 'rejected').length,
        issued: issued.length,
        qtyAsked: inPeriod.reduce((s, r) => s + r.qty, 0),
        qtyIssued: issued.reduce((s, r) => s + (r.approvedQty == null ? r.qty : r.approvedQty), 0),
        // SOP E again, after the fact: how often the gate was overridden, and by whom.
        overrides: inPeriod.filter(r => r.agingOverride).length,
      } };
  },

  /** STOCK MOVEMENT -- what got away after every upload, on BOTH books, checkable by date.
      Budget: 2 tiny ordered date lookups per source + up to 4 date-keyed bounded reads.
      Measured 7 trips / 6,023 rows -- same for ADMIN and an RSM (KNOWN_UNSCOPED). */
  async stockMovement(db, user, args) {
    requireNav(user, 'movement');
    const a = args || {};
    const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
    const latestOf = async (table, col, before) => {
      let q = db.from(table).select(col).not(col, 'is', null).order(col, { ascending: false }).limit(1);
      if (before) q = q.lt(col, before);
      const { data } = await q;
      return data && data[0] ? String(data[0][col]).slice(0, 10) : null;
    };
    const hoopB = day(a.hoopB) || await latestOf('hoop_aged_stock', 'as_of');
    const hoopA = day(a.hoopA) || (hoopB ? await latestOf('hoop_aged_stock', 'as_of', hoopB) : null);
    const watuB = day(a.watuB) || await latestOf('watu_snapshots', 'snapshot_date');
    const watuA = day(a.watuA) || (watuB ? await latestOf('watu_snapshots', 'snapshot_date', watuB) : null);
    const [hA, hB, wA, wB] = await Promise.all([
      hoopA ? fetchAll(() => db.from('hoop_aged_stock').select('serial, item, agent').eq('as_of', hoopA)) : [],
      hoopB ? fetchAll(() => db.from('hoop_aged_stock').select('serial, item, agent').eq('as_of', hoopB)) : [],
      watuA ? fetchAll(() => db.from('watu_snapshots').select('imei, client_name, agent, model, created_at').eq('snapshot_date', watuA)) : [],
      watuB ? fetchAll(() => db.from('watu_snapshots').select('imei, client_name, agent, model, created_at').eq('snapshot_date', watuB)) : [],
    ]);
    const newest = rows => {
      const m = new Map();
      for (const r of rows) {
        const had = m.get(String(r.imei));
        if (!had || String(r.created_at) > String(had.created_at)) m.set(String(r.imei), r);
      }
      return m;
    };
    const hbSet = new Set(hB.map(r => String(r.serial)));
    const haSet = new Set(hA.map(r => String(r.serial)));
    const wAm = newest(wA), wBm = newest(wB);
    const leftHoop = hA.filter(r => !hbSet.has(String(r.serial)))
      .map(r => ({ serial: r.serial, item: r.item || '', holder: r.agent || '' }));
    const newInHoop = hB.filter(r => !haSet.has(String(r.serial)))
      .map(r => ({ serial: r.serial, item: r.item || '', holder: r.agent || '' }));
    const newWatu = [...wBm.values()].filter(r => !wAm.has(String(r.imei)))
      .map(r => ({ imei: r.imei, name: r.client_name || '', agent: r.agent || '', model: r.model || '' }));
    const leftWatu = [...wAm.values()].filter(r => !wBm.has(String(r.imei)))
      .map(r => ({ imei: r.imei, name: r.client_name || '', agent: r.agent || '', model: r.model || '' }));
    return { ok: true, hoopA, hoopB, watuA, watuB,
      counts: { leftHoop: leftHoop.length, newInHoop: newInHoop.length,
        newWatu: newWatu.length, leftWatu: leftWatu.length },
      leftHoop: leftHoop.slice(0, 300), newInHoop: newInHoop.slice(0, 300),
      newWatu: newWatu.slice(0, 300), leftWatu: leftWatu.slice(0, 300) };
  },

  /* saveTeam/newTeamCode/officerActive/accessCodes/deleteRole/saveRole/saveAccessCode/
     renameAccessCode/accessCodeSuspend/deleteAccessCode ALL BELONG TO THE 'codes' NAV, gated
     accordingly -- not on requireSettings(), which is 'settings', a separate pane. Ticking
     'codes' alone on a role produced exactly this button: a real sidebar entry, listed and
     reachable (NAV_TABS includes 'codes' independently, the Roles editor offers it as its own
     checkbox and promises "every pane is yours to grant"), that 403'd the instant it opened
     because every handler underneath it was still checking for 'settings'. The `audit` nav
     was fixed the identical way once already (see requireNav(user,'audit') above) -- this is
     the second half of the same class of bug, not a new one. */
  async saveTeam(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const a = args || {};
    const team = K(a.team);
    if (!team) throw new Error('Team name is required.');
    const row = { team, updated_at: new Date().toISOString() };
    if (a.rsm !== undefined) row.rsm = String(a.rsm || '').trim() || null;
    if (a.rsmNo !== undefined) row.rsm_no = String(a.rsmNo || '').trim() || null;
    const { error } = await db.from('teams').upsert(row, { onConflict: 'team' });
    if (error) throw new Error(error.message);
    return { ok: true, team };
  },

  /** Rotating a code releases every handset on the team -- that is what it is FOR. */
  async newTeamCode(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const team = K(args && args.team);
    if (!team) throw new Error('Team name is required.');
    const teams = await fetchAll(() => db.from('teams').select('team, team_code'));
    if (!teams.some(t => K(t.team) === team)) throw new Error('Unknown team: ' + team);
    const existing = new Set(teams.map(t => K(t.team_code || '').replace(/[^0-9A-Z]/g, '')).filter(Boolean));
    const code = mintCode(existing);
    const { error } = await db.from('teams').update({ team_code: code, updated_at: new Date().toISOString() }).eq('team', team);
    if (error) throw new Error(error.message);
    return { ok: true, team, code };
  },

  /** One box, four keys: name, phone, IMEI, agent. Team-scoped at the database.
      Budget: ONE read, or()-filtered and capped at 30 rows. */
  async customerSearch(db, user, args) {
    const q = String((args && args.q) || '').trim().replace(/[%,()]/g, ' ').replace(/\s+/g, ' ').trim();
    if (q.length < 3) return { ok: true, customers: [] };
    const pat = '*' + q + '*';
    /* A number is typed however the person remembers it -- 0712..., 255712..., or the
       bare tail. Digits get a second, normalized term (last 9), so every spelling of
       the same phone finds the same customer. Guarantors are searchable too. */
    const digits = q.replace(/\D/g, '');
    const dpat = digits.length >= 6 ? '*' + digits.slice(-9) + '*' : null;
    // Guarantor columns arrived with the offline queue; until the migration runs the
    // whole select would be refused for them, so fall back to the old shape.
    const mk = (cols, withG) => {
      const terms = ['client_name.ilike.' + pat, 'client_mobile.ilike.' + pat,
        'imei.ilike.' + pat, 'agent.ilike.' + pat];
      if (withG) terms.push('guarantor_name.ilike.' + pat, 'guarantor_phone.ilike.' + pat);
      if (dpat) {
        terms.push('client_mobile.ilike.' + dpat, 'imei.ilike.' + dpat);
        if (withG) terms.push('guarantor_phone.ilike.' + dpat);
      }
      let query = db.from('watu_loans').select(cols).or(terms.join(',')).limit(30);
      if (user.teams && user.teams.length) query = query.in('team', user.teams.map(K));
      return query;
    };
    let { data, error } = await mk('imei, client_name, client_mobile, team, agent, model, '
      + 'days_offline, locked7, snapshot_date, branch, guarantor_name, guarantor_phone', true);
    if (error) ({ data, error } = await mk('imei, client_name, client_mobile, team, agent, model, '
      + 'days_offline, locked7, snapshot_date', false));
    if (error) throw new Error(error.message);
    return { ok: true, customers: (data || []).map(r => ({
      imei: r.imei, name: r.client_name || '', phone: r.client_mobile || '',
      team: r.team || '', branch: r.branch || '', agent: r.agent || '', model: r.model || '',
      gName: r.guarantor_name || '', gPhone: r.guarantor_phone || '',
      daysOff: r.days_offline, locked7: r.locked7 === true,
      asOf: r.snapshot_date ? String(r.snapshot_date).slice(0, 10) : null })) };
  },

  /** ONE BOX FOR THE WHOLE SYSTEM: an IMEI, a name or a number, searched everywhere at
      once -- customers (guarantors included), the office (agents register) and stock
      serials. Open to every signed-in code, view-only included: reading is what a
      search is. Budget: <=3 bounded or()-filtered reads (30 + 20 + 20 rows), and only
      from 3 typed characters; the customers leg is customerSearch itself. */
  async globalSearch(db, user, args) {
    const a = args || {};
    const cs = await FNS.customerSearch(db, user, a);
    const q = String(a.q || '').trim().replace(/[%,()]/g, ' ').replace(/\s+/g, ' ').trim();
    if (q.length < 3) return { ok: true, customers: [], people: [], stock: [] };
    const pat = '*' + q + '*';
    const digits = q.replace(/\D/g, '');
    const dpat = digits.length >= 6 ? '*' + digits.slice(-9) + '*' : null;
    const pTerms = ['name.ilike.' + pat, 'phone.ilike.' + pat]
      .concat(dpat ? ['phone.ilike.' + dpat] : []);
    const sTerms = ['serial.ilike.' + pat, 'agent.ilike.' + pat, 'item.ilike.' + pat];
    /* THE DEVICE REGISTER IS THE FOURTH PLACE AN IMEI LIVES, and it was the one the search
       could not reach -- so the single question this box exists for, "what is going on with
       this handset", was the one it could not answer. A phone reaches the register the
       moment it is enrolled, which is often BEFORE it appears on a stock report and long
       before it has a customer, so for new stock this is the only leg that finds it at all.
       Never the enrol_token: this is a search result, and the token is the handset's
       credential -- see deviceHistory, which names its columns for the same reason. */
    const dTerms = ['imei.ilike.' + pat, 'item.ilike.' + pat, 'holder.ilike.' + pat]
      .concat(dpat ? ['imei.ilike.' + dpat] : []);
    const [pe, st, dv] = await Promise.all([
      db.from('hoop_agents').select('name, phone, role, branch, active').or(pTerms.join(',')).limit(20),
      db.from('hoop_aged_stock').select('serial, item, agent, as_of')
        .or(sTerms.join(',')).order('as_of', { ascending: false }).limit(20),
      db.from('devices').select('imei, item, holder, state, state_reason, state_at, state_by, reported, last_seen, customer')
        .or(dTerms.join(',')).limit(20),
    ]);
    if (pe.error) throw new Error(pe.error.message);
    const seenS = new Set(), stock = [];
    for (const s of (st.error ? [] : (st.data || []))) {
      if (seenS.has(String(s.serial))) continue;
      seenS.add(String(s.serial));
      stock.push({ serial: s.serial, item: s.item || '', holder: s.agent || '',
        asOf: s.as_of ? String(s.as_of).slice(0, 10) : '' });
    }
    /* The devices table may not exist yet on a deployment that has not run the migration --
       the same tolerance deviceList shows. A search that 500s because ONE of four legs is
       missing is worse than a search that quietly returns the other three. */
    const now = Date.now();
    const devices = (dv.error ? [] : (dv.data || [])).map(d => {
      const seen = d.last_seen ? Date.parse(d.last_seen) : NaN;
      const hrs = Number.isFinite(seen) ? Math.round((now - seen) / 3600000) : null;
      // The same reading the Devices tab gives a released row -- one rule, see releaseHearing.
      const rel = releaseHearing(d);
      return { imei: d.imei, item: d.item || '', holder: d.holder || '',
        customer: d.customer || '', state: d.state || '', reason: d.state_reason || '',
        reported: d.reported || '',
        /* Ordered is not confirmed, and the search result has to say which -- it is the
           same distinction the Devices tab draws with "imeagizwa · bado". */
        lockState: d.state !== 'locked' ? null : (d.reported === 'locked' ? 'confirmed' : 'pending'),
        releaseState: rel ? rel.state : null,
        releaseHeardAt: rel ? rel.heardAt : null,
        neverSeen: !d.last_seen, silentHours: hrs };
    });
    return { ok: true, customers: cs.customers,
      people: (pe.data || []).map(p => ({ name: p.name || '', phone: p.phone || '',
        role: p.role || '', branch: p.branch || '', active: p.active !== false })),
      stock, devices };
  },

  /** THE OFFICE, not the logins: everyone on Sipho's register -- agents, team leaders,
      RSMs, the CSM -- ranked seniority-first. System logins (portal codes, app users)
      live under Access codes. Next of kin shows only to settings holders / ADMIN.
      Budget: warm = 2 round trips (the register, the branch memo's own DATA_VERSION check);
      a version change or 15-minute lapse costs 1 more (the loan book's branch column) -- see
      loanBranches below. The register itself (~1k rows) is always read fresh; only the
      3,000-row scan for "every branch spelling in the loan book" is memoised. */
  async staffDirectory(db, user) {
    requireNav(user, 'staff');
    /* `manager` post-dates this table (the targets migration adds it). A directory that 500s
       because one column is not there yet would take the whole staff pane down for the time
       between the deploy and somebody running the migration by hand. */
    let rows;
    try {
      rows = await fetchAll(() => db.from('hoop_agents')
        .select('name, phone, role, branch, manager, active, joined_date, kin_name, kin_phone'));
    } catch (e) {
      if (!/manager/i.test(String(e && e.message))) throw e;
      rows = await fetchAll(() => db.from('hoop_agents')
        .select('name, phone, role, branch, active, joined_date, kin_name, kin_phone'));
    }
    const RANK = { COUNTRY_SALES_MANAGER: 0, REGIONAL_MANAGER: 1, TEAM_LEADER: 2, FIELD_OFFICER: 3, FIELD_OFFICERS: 3 };
    const showKin = isAdminRole(user) || (user.tabs || []).includes('settings');
    const rank = r => { const k = K(r).replace(/\s+/g, '_'); return RANK[k] === undefined ? 9 : RANK[k]; };
    const staff = rows.map(r => {
      const o = { name: r.name || '', phone: r.phone || '', role: r.role || '',
        branch: r.branch || '', active: r.active !== false,
        // Who they report to, where somebody has said. Blank means the branch decides.
        manager: r.manager || '',
        joined: r.joined_date ? String(r.joined_date).slice(0, 10) : '' };
      if (showKin) { o.kin = r.kin_name || ''; o.kinPhone = r.kin_phone || ''; }
      return o;
    }).sort((a, b) => rank(a.role) - rank(b.role) || (a.name < b.name ? -1 : 1));
    const byRole = {};
    staff.forEach(r => { const k = r.role || '—'; byRole[k] = (byRole[k] || 0) + 1; });
    /* THE BRANCHES THAT ALREADY EXIST, offered so a new one is a DECISION rather than a
       typo. Every distinct spelling becomes its own bar on the OLD STOCK pivot, so "MWANZA"
       and "Mwanza " are two towns as far as a ground visit is concerned. Read from both the
       register and the loan book, because the office already talks in the deck's names. */
    const places = new Set(staff.map(r => r.branch).filter(Boolean));
    try {
      for (const b of await loanBranches(db)) places.add(b);
    } catch (ignored) { /* no deck, or no branch column: the register's own list will do */ }
    return { ok: true, total: staff.length, byRole, staff: staff.slice(0, 1500),
      branches: [...places].sort() };
  },

  /* =====================================================================================
     WHERE SOMEBODY WORKS, set by hand.
     =====================================================================================
     The branch was read-only on this pane and empty for most of the register, which is what
     left 532 handsets on OLD STOCK with no location: their holder has no branch here and no
     sales in the deck to borrow one from.

     SET IT ON THE PERSON, NOT ON THE HANDSET. A holder is in one place and carries many
     phones, so one edit here answers every one of them -- OLD STOCK stamps them all on its
     next open -- and the answer lands where the rest of the system already looks for it.
     ===================================================================================== */
  async staffBranchSave(db, user, args) {
    requireNav(user, 'staff');
    requireWrite(user);
    const a = args || {};
    const phone = String(a.phone || '').trim();
    if (!phone) bad('Mfanyakazi hajachaguliwa. / No staff member chosen.');
    /* TRIMMED, because a trailing space makes a second town on every pivot that reads this.
       Not upper-cased: the register's own spelling is what the office recognises. */
    const branch = String(a.branch == null ? '' : a.branch).trim().slice(0, 80);
    const { data: who, error: rErr } = await db.from('hoop_agents')
      .select('phone, name, branch').eq('phone', phone).maybeSingle();
    if (rErr) throw new Error(rErr.message);
    if (!who) bad('Mfanyakazi hayupo kwenye register. / That person is not in the register.');
    /* AN EMPTY BOX CLEARS IT, deliberately: somebody who was put in the wrong town must be
       able to be put back to unknown rather than to a second wrong guess. */
    const { error } = await db.from('hoop_agents')
      .update({ branch: branch || null }).eq('phone', phone);
    if (error) throw new Error(error.message);
    return { ok: true, phone, name: who.name || '', branch, was: who.branch || '' };
  },

  async officers(db, user) {
    const rows = await fetchAll(() => db.from('call_users')
      .select('user_id, name, team, role, phone, is_leader, active, last_sync'));
    /* HOW MANY HANDSETS SHARE THIS PERSON'S SEAT IN THE DEAL. One officer signed in on two
       phones is two rows here and ONE seat on the roster (seatRoster in call-core.js), dealt
       one share that both phones see. The pane says so on each such row, because a seat
       built on a name match is the kind of thing that must be visible where it can be
       corrected: two different people registered under one name would also read "2". The
       same grouping as the roster -- active credit rows, by nameKey -- so the number here
       is the number the deal uses. */
    const seated = seatRoster(rows.filter(r => r.active !== false && CREDIT_ROLES.has(K(r.role)))
      .sort((a, b) => (String(a.user_id) < String(b.user_id) ? -1 : 1)));
    const phoneOf = new Map(rows.map(r => [String(r.user_id), r.phone || '']));
    const matesOf = uid => {
      const seat = seated.seatOf[String(uid)];
      return seat ? (seated.members[seat] || []).filter(id => id !== String(uid)) : [];
    };
    return { ok: true, officers: rows
      .filter(r => !user.teams || !r.team || user.teams.some(t => K(t) === K(r.team)))
      .map(r => {
        const mates = matesOf(r.user_id);
        return { userId: r.user_id, name: r.name || '', team: r.team || '', role: r.role || '',
          phone: r.phone || '', leader: !!r.is_leader, active: r.active !== false,
          lastSync: r.last_sync || null,
          // 0 = not a credit row, or switched off; 1 = their own seat; 2+ = a seat shared with
          // that many handsets, all dealt the one share. Counted without the suspension window
          // on purpose: a person away this week still has two phones under one name, and that
          // is what this chip is for -- the window itself is shown on the Access codes table.
          seatHandsets: seated.seatOf[String(r.user_id)] ? mates.length + 1 : 0,
          // The OTHER phones in the seat, by number, so the chip names them -- a viewer scoped
          // to one team may not have the partner row on the screen at all.
          seatMates: mates.map(id => phoneOf.get(id) || id) };
      })
      .sort((a, b) => a.name < b.name ? -1 : 1) };
  },

  /** The one-person cut: switch an account off without rotating anybody's code. */
  async officerActive(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const uid = String((args && args.userId) || '').trim();
    if (!uid) throw new Error('userId is required.');
    const active = !!(args && args.active);
    const { error } = await db.from('call_users').update({ active }).eq('user_id', uid);
    if (error) throw new Error(error.message);
    clearRosterCache(db);   // active just moved -- today's deal must not go on skipping/dealing them
    return { ok: true, userId: uid, active };
  },

  /** DELETE A LOGIN ROW OUTRIGHT -- as HOPE does (deleteOfficerAccount there).
        "just not Zima but can also delete login device history to reduce unwanted list
         histories"
      Switching off (Zima) keeps the row and its call history attached and is right for
      somebody who has left; deleting is for rows that should never have stayed -- a test
      registration, a typo'd number, the stale second phone of somebody who now has one seat.
      Their call logs go first, because call_logs.user_id references call_users and a delete
      that left orphaned logs would simply be refused -- and the pane says so before the
      click lands. The roster cache is dropped the same way Zima drops it: a seat that just
      lost a handset, or vanished, must not be dealt for thirty more seconds. */
  async officerDelete(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const uid = String((args && args.userId) || '').trim();
    if (!uid) throw new Error('userId is required.');
    const { data: acct, error: aErr } = await db.from('call_users').select('user_id, name').eq('user_id', uid).maybeSingle();
    if (aErr) throw new Error(aErr.message);
    if (!acct) throw new Error('Akaunti hiyo haipo tena. / That login no longer exists.');
    /* Twice, if need be: a handset syncing calls in the instant between the two deletes lands
       a fresh log row under this user_id, and the row delete is then refused by the foreign
       key. One more sweep of the logs and the delete goes through, rather than handing the
       clerk Postgres' own sentence and asking them to press Futa again. */
    for (let attempt = 0; ; attempt++) {
      const { error: lErr } = await db.from('call_logs').delete().eq('user_id', uid);
      if (lErr) throw new Error(lErr.message);
      const { error } = await db.from('call_users').delete().eq('user_id', uid);
      if (!error) break;
      if (attempt < 1 && /foreign key|23503/i.test(String(error.message || '') + String(error.code || ''))) continue;
      throw new Error(error.message);
    }
    clearRosterCache(db);
    return { ok: true, userId: uid, name: acct.name || '', deleted: true };
  },

  async accessCodes(db, user) {
    requireNav(user, 'codes');
    const [rows, roleRows, hiddenRow] = await Promise.all([
      /* A CASCADE, for the same reason authCode has one: PostgREST refuses the whole select
         for one unknown column, and a pane that goes dark is how somebody loses the ability to
         fix the very thing that is missing. Widest first, each rung dropping the newest
         column. */
      (async () => {
        const tiers = [
          'code, name, role, teams, tabs, suspend_from, suspend_to',
          'code, name, role, teams, tabs',
        ];
        let last;
        for (const cols of tiers) {
          try { return await fetchAll(() => db.from('access_codes').select(cols)); }
          catch (e) {
            last = e;
            if (!/suspend_from|suspend_to/i.test(String(e && e.message))) throw e;
          }
        }
        throw last;
      })(),
      fetchAll(() => db.from('roles').select('role, tabs')),
      db.from('settings').select('value').eq('key', 'ROLES_HIDDEN').maybeSingle(),
    ]);
    const mask = isReadOnly(user);
    let hidden = [];
    try { hidden = JSON.parse((hiddenRow.data && hiddenRow.data.value) || '[]') || []; } catch (e) { hidden = []; }
    const hiddenSet = new Set(hidden.map(K));
    // Every role that exists anywhere is offered everywhere: the roles table first (it
    // carries the tabs), then roles only seen on codes, then the suggested set -- MINUS
    // suggested names the owner has deleted, or the delete would quietly undo itself.
    const seen = new Map();
    roleRows.forEach(r => { const k = K(r.role); if (k) seen.set(k, { role: k, tabs: r.tabs || [] }); });
    rows.forEach(r => { const k = K(r.role); if (k && !seen.has(k)) seen.set(k, { role: k, tabs: [] }); });
    /* THE SUGGESTED SET, WITH THE CEO'S NEW NAMES ON IT.
       "Agreed to change hoop dept names GENERAL DUTY into SALES COORDINATOR ... CREDIT into
        PORTFOLIO AND COMPLIANCE OFFICER"
       Only a SUGGESTION list: every role that already exists on a code or in the roles table
       is merged in above this line, so a code still carrying GENERAL DUTY keeps working and
       keeps appearing. Changing what is offered is what makes the next code created carry
       the new name; it takes nothing away from the ones that exist. */
    SUGGESTED_ROLES
      .forEach(k => { if (!seen.has(k) && !hiddenSet.has(k)) seen.set(k, { role: k, tabs: [] }); });
    // How many codes hold each role decides whether the page may offer to delete it.
    const useCount = {};
    rows.forEach(r => { const k = K(r.role); if (k) useCount[k] = (useCount[k] || 0) + 1; });
    return { ok: true,
      navTabs: NAV_TABS,
      roles: [...seen.values()].map(r => ({ ...r, inUse: useCount[r.role] || 0 }))
        .sort((a, b) => a.role < b.role ? -1 : 1),
      suspendKnown: rows.some(r => 'suspend_from' in r) || !rows.length,
      /* The day the window is judged against, sent rather than worked out on the client: the
         browser's clock belongs to whoever is holding it, and this is the same EAT day the
         server uses to refuse a sign-in. A row marked "away" on this screen and let in at the
         door would be the pane and the gate disagreeing about the same person. */
      today: todayKey(),
      codes: rows.map(r => ({
        code: mask ? '••••••' : r.code, name: r.name, role: r.role,
        teams: r.teams || null, tabs: r.tabs || [],
        /* A SUSPENDED ROW STAYS ON THIS SCREEN, marked rather than hidden. Filtering it out
           would remove the one pane where the window can be lifted -- the same trap as a
           deleted role that quietly resurrects itself. */
        suspendFrom: 'suspend_from' in r ? (r.suspend_from || null) : null,
        suspendTo: 'suspend_to' in r ? (r.suspend_to || null) : null,
        suspended: 'suspend_from' in r ? suspendedOn(r, todayKey()) : null })) };
  },

  /** A role leaves only when NOBODY holds it -- reassign the codes first. A deleted
      suggested-set name also lands on ROLES_HIDDEN (a settings row this fn alone writes;
      it sits outside settingSet's whitelist) or the next read would resurrect it.
      Budget: 1 bounded codes read + 1 keyed delete + 1 keyed read + 1 keyed write, plus
      clearRolesCache(db) -- no trip of its own, an in-memory drop so the next signed-in
      request sees this role gone rather than waiting out the 30s memo (auth.js). */
  async deleteRole(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const role = K(args && args.role);
    if (!role) throw new Error('Role name is required.');
    const codes = await fetchAll(() => db.from('access_codes').select('code, name, role'));
    const holders = codes.filter(c => K(c.role) === role);
    if (holders.length) {
      throw new Error('Role hii bado ina watu ' + holders.length + ' ('
        + holders.slice(0, 5).map(c => c.name || c.code).join(', ')
        + '). Wahamishie role nyingine kwanza. / Still in use -- reassign those codes first.');
    }
    const { error } = await db.from('roles').delete().eq('role', role);
    if (error) throw new Error(error.message);
    /* THE READ EVERY OTHER REQUEST TRUSTS FOR THIRTY SECONDS (auth.js's roleTabsOf) now knows
       something that just became false: this role no longer has a row at all. Left uncleared,
       whoever is still holding it would keep their OLD tabs for up to half a minute after the
       delete -- not wrong forever, but wrong right when an admin is watching to confirm it. */
    clearRolesCache(db);
    const { data } = await db.from('settings').select('value').eq('key', 'ROLES_HIDDEN').maybeSingle();
    let hidden = [];
    try { hidden = JSON.parse((data && data.value) || '[]') || []; } catch (e) { hidden = []; }
    if (!hidden.some(h => K(h) === role)) hidden.push(role);
    const { error: hErr } = await db.from('settings')
      .upsert({ key: 'ROLES_HIDDEN', value: JSON.stringify(hidden) }, { onConflict: 'key' });
    if (hErr) throw new Error(hErr.message);
    return { ok: true, role };
  },

  /** A role is a name plus the doors it opens. Tabs come from a fixed vocabulary; every
      code carrying the role inherits them at sign-in (auth.js resolveTabs).
      Budget: 1 keyed upsert, plus clearRolesCache(db) -- no trip of its own, an in-memory
      drop so the admin who just ticked a box sees it take on their very next request rather
      than waiting out the roles memo's 30s TTL (auth.js). */
  async saveRole(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const role = K(args && args.role);
    if (!role) throw new Error('Role name is required.');
    // Every nav pane is a grantable tab, plus the two ACTIONS (upload, audit). A pane
    // added to NAV_TABS later is automatically grantable here -- one list, everywhere.
    /* 'sales' and 'devices' are stored ALIASES, not panes: each expands in navsFor. They stay
       allowed so a role saved under one keeps every door it had -- dropping an alias on save
       would quietly take a pane away from everybody holding that role. */
    const ALLOWED = new Set([...NAV_TABS, 'upload', 'sales', 'devices']);
    const tabs = (Array.isArray(args && args.tabs) ? args.tabs : [])
      .map(t => String(t).toLowerCase()).filter(t => ALLOWED.has(t));
    const { error } = await db.from('roles').upsert({ role, tabs }, { onConflict: 'role' });
    if (error) throw new Error(error.message);
    /* Same reason deleteRole clears it: the roles memo (auth.js's roleTabsOf) is trusted for
       thirty seconds by every request that resolves a user, and the admin who just ticked a
       box is usually the next person to look -- they should see it take, not wait out a TTL. */
    clearRolesCache(db);
    return { ok: true, role, tabs };
  },

  async saveAccessCode(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const a = args || {};
    const code = String(a.code || '').trim();
    if (!code || !String(a.name || '').trim() || !String(a.role || '').trim()) {
      throw new Error('code, name and role are all required.');
    }
    // Empty is NOT quietly "all teams" -- the caller states ALL, or names the teams.
    const wantsAll = a.allTeams === true;
    const list = Array.isArray(a.teams) ? a.teams.map(K).filter(Boolean) : [];
    if (!wantsAll && !list.length) {
      bad('Chagua ALL au orodhesha timu. / State ALL, or name the teams.');
    }
    const row = { code, name: String(a.name).trim(), role: K(a.role),
      teams: wantsAll ? null : list,
      tabs: Array.isArray(a.tabs) ? a.tabs : [] };
    /* THE NAME IS THE SEAT, SO A RENAME MUST REACH EVERY PHONE THAT CARRIES IT. The app copies
       a code's name onto the handset's call_users row at sign-in and never again (register();
       boot() only echoes the row), and the deal seats people by that name (seatRoster). Rename
       a code here and only the phones that happen to re-sign pick the new name up: the one that
       does not is now a second person -- two shares again, the sharing chip gone, and a
       suspension on the renamed code taking only one of their phones off the roster. So the
       old name is read first, and when it changes every app row spelled the same (nameKey,
       so "Neema Mushi" and "MUSHI Neema" both follow) is rewritten in the same save -- a
       portal write, nothing on the call path. */
    const { data: was } = await db.from('access_codes').select('name').eq('code', code).maybeSingle();
    // `leader`, if an older screen still sends it, is ignored: the switch is gone (see navsFor).
    const { error } = await db.from('access_codes').upsert(row, { onConflict: 'code' });
    if (error) throw new Error(error.message);
    const oldKey = nameKey((was && was.name) || '');
    let renamed = 0, shared = false;
    if (oldKey && oldKey !== nameKey(row.name)) {
      /* UNLESS THE OLD NAME IS SOMEBODY ELSE'S TOO. A phone carries no code, only a name, so
         "every phone spelled like the old name" would also be the phones of a SECOND code that
         shares it -- and renaming one of two same-named codes is exactly how the office would
         split two people the chip shows as one seat. Dragging the other person along would
         leave their code saying one name and their phone another, and split them again the
         moment that phone re-signed. So when another code still carries the old name, no phone
         is touched, and the save says so (`shared`) rather than renaming the wrong people:
         those phones take the new name on their next sign-in, one by one. */
      const codes = await fetchAll(() => db.from('access_codes').select('code, name'));
      shared = codes.some(c => c.code !== code && nameKey(c.name) === oldKey);
      if (!shared) {
        const apps = await fetchAll(() => db.from('call_users').select('user_id, name'));
        const ids = apps.filter(u => nameKey(u.name) === oldKey).map(u => u.user_id);
        if (ids.length) {
          const { error: e2 } = await db.from('call_users').update({ name: row.name }).in('user_id', ids);
          if (e2) throw new Error(e2.message);
          renamed = ids.length;
          clearRosterCache(db);   // the seat's name just moved on every phone at once
        }
      }
    }
    return { ok: true, code, renamed, shared };
  },

  /** Change a code's VALUE -- your own included: the row keeps its name, role, teams
      and tabs, only the secret moves. The caller renaming themselves gets self:true so
      the page can re-sign them in with the new code instead of locking them out. */
  async renameAccessCode(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const from = String((args && args.from) || '').trim();
    const to = String((args && args.to) || '').trim();
    if (!from || !to) throw new Error('Both the old and the new code are required.');
    if (to.length < 4) throw new Error('The new code needs at least 4 characters.');
    if (from === to) return { ok: true, from, to, self: from === user.code };
    const { data: clash } = await db.from('access_codes').select('code').eq('code', to).maybeSingle();
    if (clash) throw new Error('That code is already taken.');
    const { data, error } = await db.from('access_codes').update({ code: to }).eq('code', from).select('code');
    if (error) throw new Error(error.message);
    if (!data || !data.length) throw new Error('Unknown code: ' + from);
    return { ok: true, from, to, self: from === user.code };
  },

  /* =========================================================================================
     CHANGING YOUR OWN PASSCODE, FROM THE SIGN-IN SCREEN.

       "i want created users with these rolebased access codes .. can update their passcodes at
        loginpage by iputing current one and double input new one to overwrite"

     THE CURRENT CODE IS THE AUTHENTICATION. There is no session to change a code inside of --
     the point is to do it at the door -- so the caller proves who they are the only way this
     system knows how: by presenting the code that is about to be replaced. portalApi has
     already resolved it into `user` before this runs, which is exactly what makes it safe.

     IT CAN ONLY EVER CHANGE THE CALLER'S OWN ROW. The new code is the only thing taken from
     the arguments; whose code changes comes from `user.code` and cannot be steered. That is
     the difference between this and saveAccessCode, which is an admin tool that can rename
     anybody and is gated on requireSettings.

     TYPED TWICE, COMPARED HERE. The second box is checked on the server as well as on the
     screen, because a browser is not the only thing that can post to this endpoint and a
     typo that locks somebody out of a system they need is not recoverable by them.

     THE NEW CODE NEVER REACHES THE AUDIT LOG. The arguments are deliberately named `next` and
     `again` rather than `code`: KEEP in _lib/audit.js records anything called `code`, and an
     audit row carrying somebody's live passcode would be a credential sitting in a table that
     the audit nav can be granted on. The actor's OLD code identifies who did it, and by the
     time anybody reads the line that code no longer opens anything.
     ========================================================================================= */
  async changeMyCode(db, user, args) {
    requireWrite(user);
    const a = args || {};
    const next = String(a.next || '').trim();
    const again = String(a.again || '').trim();

    if (!next) bad('Weka msimbo mpya. / Enter a new code.');
    if (next !== again) {
      bad('Misimbo miwili haifanani. / The two new codes do not match.');
    }
    /* Short enough to type on a phone, long enough not to be guessed by somebody watching the
       queue. Eight is the shortest that is not trivially brute-forced by hand. */
    if (next.length < 8) {
      bad('Msimbo mpya uwe na herufi 8 au zaidi. / The new code must be at least 8 characters.');
    }
    if (/\s/.test(next)) {
      bad('Msimbo usiwe na nafasi. / The code cannot contain spaces.');
    }
    if (next === user.code) {
      bad('Msimbo mpya ni ule ule wa zamani. / That is the code you already have.');
    }

    /* CASE-INSENSITIVELY TAKEN IS STILL TAKEN. authCode falls back to a case-insensitive match
       when the exact one misses, so allowing "credit1" beside "CREDIT1" would create a pair
       that the door refuses to choose between -- and BOTH people would be told their code is
       invalid. Checked before the write rather than left to a unique index, which is on the
       exact string only. */
    const clash = await fetchAll(() => db.from('access_codes').select('code')
      .ilike('code', String(next).replace(/([\\%_])/g, '\\$1')));
    if (clash.some(r => String(r.code) !== String(user.code))) {
      bad('Msimbo huo tayari unatumika. Chagua mwingine. / That code is already in use — pick another.');
    }

    const { data, error } = await db.from('access_codes')
      .update({ code: next }).eq('code', user.code).select('code');
    if (error) throw new Error(error.message);
    if (!data || !data.length) {
      bad('Msimbo wa sasa haupo. / The current code no longer exists.');
    }
    // The caller must sign in again with the new one; nothing here hands back a session.
    return { ok: true };
  },

  /* AWAY TODAY -- an absence recorded as a window, not a switch.
     =====================================================================================
       "I need a feature to suspend a user at (Access codes - mfumo (portal)) so that they
        don't appear anywhere unless reactivated, e.g one credit aint there today so if I
        suspend him the customer distribution of today is auto to the available ones"
       "so suspension is recorded by date picker start and end date"

     Two dates and nothing else. A switch has to be turned back on by somebody remembering
     to; an absence has an end that is already known on the day it is entered, so recording
     the end means the person comes back by themselves on the right morning. There is no
     scheduler in this system and this needs none -- the window is read against today's date
     in EAT, wherever it is asked about.

     TWO COLUMNS AND NO OTHERS, exactly like accessCodeLeader beside it. Routing this through
     saveAccessCode would rewrite the whole row -- role, teams, tabs -- to change a date, and
     a save that quietly restates fields nobody touched is how a person's navs get reverted
     by somebody setting their leave. */
  async accessCodeSuspend(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const code = String((args && args.code) || '').trim();
    if (!code) throw new Error('code is required.');
    const clean = v => {
      const s = String(v == null ? '' : v).trim().slice(0, 10);
      if (!s) return null;
      // A calendar-valid ISO day or nothing. The picker sends this shape; a hand-built call
      // must not be able to put "31 Feb" or free text into a date column.
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) bad('Tarehe si sahihi. / That date is not valid.');
      const d = new Date(s + 'T00:00:00Z');
      if (isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
        bad('Tarehe si sahihi. / That date is not valid.');
      }
      return s;
    };
    const from = clean(args && args.from);
    const to = clean(args && args.to);
    /* A window that ends before it begins is a typo every time, and it would read as "not
       suspended at all" -- the most confusing possible answer, because the pane would show
       two dates filled in beside somebody who is plainly still working. */
    if (from && to && to < from) {
      bad('Tarehe ya mwisho iko kabla ya ya kuanza. / The end date is before the start date.');
    }
    /* A `to` with no `from` is not a window and must not be stored as half of one -- see the
       migration. Refused rather than silently dropped, because the operator filled in a box
       and is entitled to know it did nothing. */
    if (to && !from) {
      bad('Weka tarehe ya kuanza pia. / A start date is needed as well as an end date.');
    }
    /* THE LOCKOUT GUARD. Admin is never subject to a window at sign-in, so storing one would
       be a date sitting on a screen doing nothing -- and a person reading it would believe
       that admin was away. Refused where the mistake is made instead. */
    if (from && isAdminRole(await roleOfCode(db, code))) {
      bad('Msimbo wa ADMIN hauwezi kusimamishwa — ndiyo njia ya kurudisha wengine. '
        + '/ An ADMIN code cannot be suspended: it is the way back for everybody else.');
    }
    const { data, error } = await db.from('access_codes')
      .update({ suspend_from: from, suspend_to: to }).eq('code', code).select('code');
    if (error) {
      if (/suspend_from|suspend_to/i.test(String(error.message))) bad(SUSPEND_NOT_READY);
      throw new Error(error.message);
    }
    if (!data || !data.length) throw new Error('Unknown code: ' + code);
    clearRosterCache(db);   // the suspension window just moved -- today's deal must see it now
    return { ok: true, code, from, to };
  },

  async deleteAccessCode(db, user, args) {
    requireWrite(user); requireNav(user, 'codes');
    const code = String((args && args.code) || '').trim();
    if (!code) throw new Error('code is required.');
    if (code === user.code) throw new Error('You cannot delete the code you are signed in with.');
    const { error } = await db.from('access_codes').delete().eq('code', code);
    if (error) throw new Error(error.message);
    return { ok: true };
  },

  async settings(db, user) {
    requireSettings(user);
    const rows = await fetchAll(() => db.from('settings').select('key, value')
      .in('key', EDITABLE_SETTINGS));
    const by = {}; rows.forEach(r => { by[r.key] = r.value; });
    // An empty FU_STATUSES box looked like "there is no list" when the list simply
    // lives in code -- show the WORKING vocabulary so editing starts from the truth.
    if (!String(by.FU_STATUSES || '').trim()) by.FU_STATUSES = FU_STATUSES.join(', ');
    // Same for the words on the locked screen: "SIMU HII IMEFUNGWA NA ..." is a code default
    // until somebody saves one, and a blank row read as "there is nothing to edit". Show the
    // template the phone is WORKING FROM (with its {brand}/{namba} holes) so editing starts
    // from the sentence the field is already seeing. composeLockWords is the one definition.
    const words = composeLockWords(rows);
    if (!String(by.DEVICE_LOCK_BRAND || '').trim()) by.DEVICE_LOCK_BRAND = words.brand;
    if (!String(by.DEVICE_LOCK_MESSAGE || '').trim()) by.DEVICE_LOCK_MESSAGE = words.raw;
    return { ok: true,
      settings: EDITABLE_SETTINGS.map(k => ({ key: k, value: by[k] == null ? '' : by[k] })) };
  },

  /** Budget: 1 keyed upsert, plus, only when key is SYSTEM_OPEN, clearSystemOpenCache(db) --
      no trip of its own, an in-memory drop so the admin who just closed the system sees it
      take effect immediately rather than waiting out isSystemOpen's 30s TTL. Also drops
      device-core.js's OWN separate settings memo unconditionally -- see the note beside that
      call below -- which is likewise no trip of its own. */
  async settingSet(db, user, args) {
    requireWrite(user); requireSettings(user);
    const key = K(args && args.key);
    if (!EDITABLE_SETTINGS.includes(key)) {
      throw new Error('That setting is not editable here: ' + key);
    }
    const { error } = await db.from('settings')
      .upsert({ key, value: String((args && args.value) || '') }, { onConflict: 'key' });
    if (error) throw new Error(error.message);
    /* THE COMMENT THIS USED TO BE WRONG UNDER: system-gate.js's isSystemOpen cache said, in its
       own header, that "settingSet clears it outright" -- and nothing here ever called
       clearSystemOpenCache. An admin flipping SYSTEM_OPEN off saw the switch move on their own
       screen and had no way to know the portal stayed reachable for up to thirty more seconds
       for everybody else, on the one setting whose whole job is "not reachable, right now". */
    if (key === 'SYSTEM_OPEN') clearSystemOpenCache(db);
    /* device-core.js's beat-settings memo (readBeatSettings) is a SEPARATE cache from the one
       just dropped above -- a different module, a different WeakMap -- so editing
       DEVICE_LOCK_BRAND or any other DEVICE_* key here would otherwise sit invisible to the
       next handset that beats until its own 15s TTL ran out. This is the only place any
       DEVICE_* setting is ever written from (the Settings screen), so it is dropped on every
       key rather than only the ones spelled DEVICE_ -- a WeakMap delete costs nothing to pay
       for free on the keys that are not one. */
    noteDeviceSettingsWritten(db);
    // And the handover module's own memo of the partner address and buyer, for the same reason.
    noteHandoverSettingsWritten(db);
    return { ok: true, key };
  },

  /* =====================================================================================
     ENROLMENT -- the required details, the completeness check, and the RSM being told.
     =====================================================================================
       IT SOP A.1   "Collect the required details: FULL NAME, ID NUMBER, CONTACT INFORMATION,
                     and REFEREES, from the RSM/team leader."
       IT SOP A.2   "Enter the details into the system accurately and completely."
       IT SOP A.3   "VERIFY DATA COMPLETENESS BEFORE ACTIVATING THE ACCOUNT."
       IT SOP A.4   "Notify the RSM/General Manager once enrollment is complete."
       RSM SOP E.1  "Confirm with the IT Officer that all agents/team leaders are enrolled with
                     correct, complete details."
       CSM SOP H.1  the same question again, at national level.

     THREE SOPs ASK ONE QUESTION AND NOTHING COULD ANSWER IT. The register arrives by uploading
     Sipho's SyscoPos page: a list, with no notion of a missing field, no notion of a record
     having been CHECKED, and no way to tell an RSM their person is on it. "Are all your agents
     enrolled with complete details" was answered by scrolling.

     A.3 IS THE ONLY GATE HERE. It says completeness is verified BEFORE the account is
     activated, which means activation has to be an ACT rather than a column that arrives set
     to true -- so there is exactly one way to switch an account on, and it counts the missing
     fields first and refuses.

     WHAT THE GATE DOES NOT DO is reach back and switch off two hundred people who were on the
     register before it existed. Their rows are shown as unverified, and the desk has a tile
     counting exactly them; deactivating a working company to satisfy a checklist is not what
     A.3 means. The gate governs activation from here on. */

  /** The desk. Everybody on the register, worst first, with what is missing from each. */
  async enrolQueue(db, user, args) {
    requireNav(user, 'enrol');
    const a = args || {};
    let raw;
    let columnsReady = true;
    try {
      raw = await fetchAll(() => db.from('hoop_agents').select(ENROL_COLS_WIDE));
    } catch (e) {
      if (!ENROL_NEW_COLS.test(String(e && e.message))) throw e;
      columnsReady = false;
      raw = await fetchAll(() => db.from('hoop_agents').select(ENROL_COLS_NARROW));
    }
    /* WHO HAS ACTUALLY SIGNED A HANDSET ON. One read of the phone roster, keyed the way the
       app keys it (last nine digits), because the two tables describe the same humans with no
       foreign key between them. */
    let inApp = new Set();
    try {
      const users = await fetchAll(() => db.from('call_users').select('phone'));
      inApp = new Set(users.map(u => pnorm(u.phone)).filter(Boolean));
    } catch (e) { /* the roster is a nicety here; the register is the answer */ }
    const all = raw.map(r => enrolRow(r, inApp.has(pnorm(r.phone))));

    const branch = String(a.branch || '').trim();
    const state = String(a.state || '').trim();
    const q = String(a.q || '').trim().toUpperCase();
    const shown = all.filter(r => {
      if (branch && K(r.branch) !== K(branch)) return false;
      if (state === 'gaps' && r.complete) return false;
      if (state === 'unverified' && r.verifiedAt) return false;
      if (state === 'live' && (r.verifiedAt || !r.active)) return false;
      if (state === 'unnotified' && (!r.verifiedAt || r.notifiedAt)) return false;
      if (state === 'off' && r.active) return false;
      if (state === 'noapp' && r.inApp) return false;
      if (q && !((r.name + ' ' + r.phone + ' ' + r.branch + ' ' + r.role).toUpperCase().includes(q))) return false;
      return true;
    }).sort(enrolWorstFirst);

    /* PER BRANCH, because that is the shape RSM SOP E.1 asks the question in: an RSM wants
       their own region's answer, not the company's. */
    const byBranch = {};
    for (const r of all) {
      const k = r.branch || '—';
      const b = byBranch[k] || (byBranch[k] = { branch: k, total: 0, gaps: 0, unverified: 0, inApp: 0 });
      b.total++;
      if (!r.complete) b.gaps++;
      if (!r.verifiedAt) b.unverified++;
      if (r.inApp) b.inApp++;
    }
    return { ok: true,
      columnsReady,
      notReadyNote: columnsReady ? '' : ENROL_NOT_READY,
      fields: ENROL_FIELDS.map(([key, , label]) => ({ key, label })),
      branches: [...new Set(all.map(r => r.branch).filter(Boolean))].sort(),
      rows: shown.slice(0, 1500),
      shown: shown.length,
      byBranch: Object.values(byBranch).sort((x, y) => (y.gaps - x.gaps) || (y.total - x.total)),
      counts: {
        total: all.length,
        active: all.filter(r => r.active).length,
        gaps: all.filter(r => !r.complete).length,
        unverified: all.filter(r => !r.verifiedAt).length,
        // The state that should not exist and does: switched on, never checked. A.3 in one number.
        liveUnverified: all.filter(r => r.active && !r.verifiedAt).length,
        unnotified: all.filter(r => r.verifiedAt && !r.notifiedAt).length,
        inApp: all.filter(r => r.inApp).length,
        idOdd: all.filter(r => r.idOdd).length,
      } };
  },

  /** A.1 and A.2: the details, entered against the phone number the register is keyed on.
      NEVER touches active, verified or notified -- those are A.3 and A.4 and are their own
      acts, for the same reason registration must not be a way to re-enable an account. */
  async enrolSave(db, user, args) {
    requireNav(user, 'enrol');
    requireWrite(user);
    const a = args || {};
    const S = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 160);
    const phone = phone0(a.phone);
    if (!phone) bad('Namba ya simu si sahihi. / That is not a Tanzanian mobile number.');
    /* PostgREST reports an unknown column by RESOLVING with an error rather than by throwing,
       so this has to LOOK at it: reading only `data` turned "run the migration" into "that
       person is not in the register", which sends somebody hunting for a row that is there. */
    let before = null;
    try {
      const { data, error } = await db.from('hoop_agents').select(ENROL_COLS_WIDE).eq('phone', phone).maybeSingle();
      if (error) throw error;
      before = data || null;
    } catch (e) {
      if (!ENROL_NEW_COLS.test(String((e && (e.message || e.details)) || '')) && !tableMissing(e)) throw e;
      bad(ENROL_NOT_READY);
    }
    const at = new Date().toISOString();
    const row = {
      phone,
      name: S(a.name, 160), national_id: S(a.nationalId, 60), email: S(a.email, 160),
      role: S(a.role, 80), branch: S(a.branch, 80),
      kin_name: S(a.kinName, 160), kin_phone: S(a.kinPhone, 60), kin_relationship: S(a.kinRel, 60),
      kin2_name: S(a.kin2Name, 160), kin2_phone: S(a.kin2Phone, 60), kin2_relationship: S(a.kin2Rel, 60),
      updated_at: at,
    };
    if (a.manager != null) row.manager = S(a.manager, 120);
    if (!row.name) bad('Andika jina kamili. / A full name is required (SOP A.1).');
    if (before) {
      /* AN EDIT THAT EMPTIES A REQUIRED FIELD UNDOES THE CHECK. Verification is about the
         details as they stood when somebody looked at them, so a row that loses one is a row
         nobody has checked. The account is NOT switched off by this -- a typo must not cost
         somebody their day -- and the desk counts "live but never checked" separately. */
      const after = { ...before, ...row };
      if (enrolGaps(after).length && before.verified_at) {
        row.verified_by = null; row.verified_at = null;
      }
    } else {
      /* A.3: A NEW ENROLMENT IS NOT LIVE UNTIL IT IS CHECKED. The column's own default is
         true, so this has to say so out loud -- and it is the whole reason activation is an
         act rather than a flag somebody remembers to set. */
      row.active = false;
      row.enrolled_by = user.name || '';
      row.enrolled_at = at;
      row.joined_date = /^\d{4}-\d{2}-\d{2}$/.test(String(a.joined || '')) ? String(a.joined) : at.slice(0, 10);
    }
    const { error } = await db.from('hoop_agents').upsert(row, { onConflict: 'phone' });
    if (error) {
      if (tableMissing(error)) bad(ENROL_NOT_READY);
      throw new Error(error.message);
    }
    const gaps = enrolGaps({ ...(before || {}), ...row });
    clearAgentIndex(db);   // hoop_agents just moved -- the next agentIndex-backed read sees it now
    return { ok: true, phone, created: !before, gaps,
      complete: gaps.length === 0,
      /* Said back rather than left for somebody to notice: an ID of the wrong length is the
         one slip on this form that no human eye catches. */
      idOdd: idLooksOdd(row.national_id) };
  },

  /** A.3 and A.4, and the switch-off that keeps the register honest. Three different acts by
      possibly three different days, so each is its own step with its own stamp. */
  async enrolUpdate(db, user, args) {
    requireNav(user, 'enrol');
    requireWrite(user);
    const a = args || {};
    const phone = phone0(a.phone);
    if (!phone) bad('Mfanyakazi hajachaguliwa. / No staff member chosen.');
    let row;
    try {
      const { data, error } = await db.from('hoop_agents').select(ENROL_COLS_WIDE).eq('phone', phone).maybeSingle();
      if (error) throw error;
      row = data || null;
    } catch (e) {
      if (!ENROL_NEW_COLS.test(String((e && (e.message || e.details)) || '')) && !tableMissing(e)) throw e;
      bad(ENROL_NOT_READY);
    }
    if (!row) bad('Mfanyakazi hayupo kwenye register. / That person is not in the register.');
    const step = String(a.step || '').trim().toLowerCase();
    const at = new Date().toISOString();
    const patch = { updated_at: at };
    let mail = null;

    if (step === 'verify') {
      /* THE GATE. Counted from the row as it is stored, not from anything the client sends --
         a completeness check the caller can assert is not a check. */
      const gaps = enrolGaps(row);
      if (gaps.length) {
        const labels = ENROL_FIELDS.filter(([k]) => gaps.includes(k)).map(([, , l]) => l.split(' / ')[0]);
        bad('Bado hakijakamilika (SOP A.3): ' + labels.join(', ')
          + '. / Not complete yet — the account cannot be activated until these are filled in: '
          + ENROL_FIELDS.filter(([k]) => gaps.includes(k)).map(([, , l]) => l.split(' / ')[1] || l).join(', '));
      }
      patch.verified_by = user.name || '';
      patch.verified_at = at;
      // A.3 in one line: the check and the activation are the same act.
      patch.active = true;
    } else if (step === 'notify') {
      if (!row.verified_at) bad('Thibitisha kwanza kabla ya kutoa taarifa (SOP A.3 kabla ya A.4). '
        + '/ Verify it before announcing it — A.4 says "once enrollment is complete".');
      let to = '';
      try {
        const { data: s } = await db.from('settings').select('value').eq('key', 'ENROL_EMAIL').maybeSingle();
        to = issueDeptEmails(s && s.value, row.branch || '')
          || String((s && s.value) || '').split(/[\n;]/).map(x => x.trim()).find(x => x && !/[=:]/.test(x)) || '';
      } catch (e) { to = ''; }
      /* The GM is the standing fallback: A.4 names "the RSM/General Manager", so an office that
         has set only one address has still named somebody. */
      mail = to
        ? await sendMail(db, { to, subject: 'HOOPLOAN — usajili umekamilika / enrolment complete: ' + (row.name || phone),
          html: noticeHtml('Usajili umekamilika / Enrolment complete', [
            ['Jina / Name', row.name || ''], ['Simu / Phone', phone],
            ['Wadhifa / Role', row.role || '—'], ['Tawi / Branch', row.branch || '—'],
            ['Kitambulisho / ID', row.national_id || '—'],
            ['Amethibitishwa na / Verified by', row.verified_by || user.name || ''],
          ], 'IT SOP A.4: taarifa kwa RSM/GM baada ya usajili kukamilika. '
           + '/ IT SOP A.4: the RSM and General Manager are told once enrolment is complete.') })
        : await sendMail(db, { toKey: 'GM_EMAIL', subject: 'HOOPLOAN — usajili umekamilika / enrolment complete: ' + (row.name || phone),
          html: noticeHtml('Usajili umekamilika / Enrolment complete', [
            ['Jina / Name', row.name || ''], ['Simu / Phone', phone],
            ['Wadhifa / Role', row.role || '—'], ['Tawi / Branch', row.branch || '—'],
          ], 'IT SOP A.4. ENROL_EMAIL haijawekwa kwa tawi hili. / No ENROL_EMAIL line for this branch.') });
      if (!mail.sent) bad('Barua pepe haikutumwa: ' + mail.reason
        + ' / The email was not sent: ' + mail.reason);
      patch.notified_at = at;
      patch.notified_to = String(mail.to || '').slice(0, 200);
    } else if (step === 'off') {
      const note = String(a.note == null ? '' : a.note).trim().slice(0, 300);
      if (!note) bad('Andika sababu ya kuzima akaunti. / A reason is required to switch an account off.');
      patch.active = false;
      patch.enrol_note = note;
    } else {
      bad('Hatua si sahihi. / Unknown step.');
    }
    const { data, error } = await db.from('hoop_agents').update(patch).eq('phone', phone).select('phone');
    if (error) {
      if (tableMissing(error)) bad(ENROL_NOT_READY);
      throw new Error(error.message);
    }
    if (!data || !data.length) bad('Mfanyakazi hayupo kwenye register. / That person is not in the register.');
    clearAgentIndex(db);   // hoop_agents just moved -- the next agentIndex-backed read sees it now
    return { ok: true, phone, step,
      verified: !!patch.verified_at, active: patch.active,
      emailed: !!(mail && mail.sent), to: (mail && mail.to) || '' };
  },

  /* =====================================================================================
     THE WEEKLY IT REPORT (IT SOP E).
     =====================================================================================
       IT SOP E    "Prepare and SUBMIT regular IT reports to the General Manager on SYSTEM
                    PERFORMANCE, ENROLLMENT STATUS, and TECHNICAL ISSUES RESOLVED, and ensure
                    all system activities comply with company policy and data protection
                    regulations. REPORTS ARE DUE ON A WEEKLY BASIS."
       IT SOP C.2  "Monitor system uptime and performance across inventory, sales and finance
                    modules, on a DAILY basis" -- the daily check this weekly report is made of.

     THREE SECTIONS, BECAUSE THE SOP NAMES THREE, and nothing else is added to them. A report
     that answers a different question from the one it was asked is a report nobody trusts the
     second week.

     EVERY NUMBER IS ALREADY SOMEWHERE. This composes; it does not keep its own copy of
     anything. The door's log (SOP D), the staff register (SOP A), the issues log (SOP C), the
     daily uploads, the handsets' own heartbeats.

     THE POSTGRES BUDGET, warm, per call: 21 HEAD requests (three files x seven days, counts
     and no rows) + 1 door read + 1 register read + 1 roster read + 3 bounded issues reads
     + 1 device read + 2 head counts. A weekly report read by one person; the head requests
     are what keeps "did Tuesday's file arrive" from costing tens of thousands of rows. */

  async itWeekly(db, user, args) {
    requireNav(user, 'itrep');
    const a = args || {};
    const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    /* THE WEEK, MONDAY TO SUNDAY, on the EAT clock. Somebody opening this on a Friday means
       this week; somebody writing up Monday morning means last week, which is one button. */
    let from = isDay(a.from) ? String(a.from) : weekMondayKey();
    let to = isDay(a.to) ? String(a.to) : dayShift(from, 6);
    if (from > to) { const t = from; from = to; to = t; }
    const days = daysBetween(from, to);
    const fromISO = from + 'T00:00:00.000Z';
    const toISO = to + 'T23:59:59.999Z';

    /* ---- 1. SYSTEM PERFORMANCE (SOP C.2's three modules, and the door) ----
       THREE FILES x SEVEN DAYS OF THESE, and every one is an independent HEAD count that
       does not read from any other -- so all 21 are fired at once rather than waited on
       one after another. A sequential waterfall of 21 round trips is 21x whatever one of
       them costs in latency; run together, it is roughly the cost of the slowest one. The
       COUNT of trips does not change -- still 21 HEAD requests, no rows -- only whether the
       report waits for them one at a time or all together. */
    const feeds = await Promise.all(ITREP_FEEDS.map(async ([key, table, col, label]) => {
      const byDay = await Promise.all(days.map(async d => ({ day: d, rows: await feedDay(db, table, col, d) })));
      return { key, label, byDay,
        arrived: byDay.filter(x => x.rows > 0).length,
        missing: byDay.filter(x => x.rows === 0).map(x => x.day) };
    }));
    const door = await signinWindow(db, from, to);
    const doorGroups = signinGroups(door.rows);
    const alertFails = await signinAlertFails(db);

    let devices = { total: 0, seen: 0, dark: 0, locked: 0, released: 0 };
    try {
      const rows = await fetchAll(() => db.from('devices').select('imei, state, last_seen'));
      const fromMs = Date.parse(fromISO);
      devices = {
        total: rows.length,
        seen: rows.filter(r => r.last_seen && Date.parse(r.last_seen) >= fromMs).length,
        // Never spoke, or has not spoken since before this week began.
        dark: rows.filter(r => !r.last_seen || Date.parse(r.last_seen) < fromMs).length,
        locked: rows.filter(r => r.state === 'locked').length,
        released: rows.filter(r => r.state === 'released').length,
      };
    } catch (e) { /* the device registry is a later migration; its absence is not a failure */ }

    let calls = 0;
    try {
      const { count } = await db.from('call_logs')
        .select('id', { count: 'exact', head: true }).gte('call_date', from).lte('call_date', to);
      calls = num(count);
    } catch (e) { calls = 0; }

    /* ---- 2. ENROLMENT STATUS (SOP A, and the question RSM E.1 asks) ---- */
    let agents = [];
    let columnsReady = true;
    try {
      agents = await fetchAll(() => db.from('hoop_agents').select(ENROL_COLS_WIDE));
    } catch (e) {
      if (!ENROL_NEW_COLS.test(String(e && e.message))) throw e;
      columnsReady = false;
      agents = await fetchAll(() => db.from('hoop_agents').select(ENROL_COLS_NARROW));
    }
    let roster = [];
    try { roster = await fetchAll(() => db.from('call_users').select('phone, last_sync, active')); }
    catch (e) { roster = []; }
    const inApp = new Set(roster.map(u => pnorm(u.phone)).filter(Boolean));
    const staff = agents.map(r => enrolRow(r, inApp.has(pnorm(r.phone))));
    const enrolment = {
      total: staff.length,
      active: staff.filter(r => r.active).length,
      gaps: staff.filter(r => !r.complete).length,
      unverified: staff.filter(r => !r.verifiedAt).length,
      liveUnverified: staff.filter(r => r.active && !r.verifiedAt).length,
      unnotified: staff.filter(r => r.verifiedAt && !r.notifiedAt).length,
      inApp: staff.filter(r => r.inApp).length,
      // Enrolled THIS WEEK -- the number that says whether the desk did any work.
      newThisWeek: staff.filter(r => r.enrolledAt && r.enrolledAt >= Date.parse(fromISO)
        && r.enrolledAt <= Date.parse(toISO)).length,
      verifiedThisWeek: staff.filter(r => r.verifiedAt && r.verifiedAt >= Date.parse(fromISO)
        && r.verifiedAt <= Date.parse(toISO)).length,
      columnsReady,
    };
    const syncedMs = Date.parse(fromISO);
    const app = {
      accounts: roster.length,
      activeAccounts: roster.filter(u => u.active !== false).length,
      syncedThisWeek: roster.filter(u => u.last_sync && Date.parse(u.last_sync) >= syncedMs).length,
      calls,
    };

    /* ---- 3. TECHNICAL ISSUES RESOLVED (SOP C, filed by the issues log) ---- */
    const issues = { raised: 0, resolved: 0, open: 0, escalated: 0, avgDays: 0,
      oldestOpenDays: 0, byDept: [], notReady: false, resolvedRows: [] };
    try {
      const [raised, closed, live] = await Promise.all([
        fetchAll(() => db.from('issues').select(ITREP_ISSUE_COLS).gte('raised_at', fromISO).lte('raised_at', toISO)),
        fetchAll(() => db.from('issues').select(ITREP_ISSUE_COLS).gte('resolved_at', fromISO).lte('resolved_at', toISO)),
        fetchAll(() => db.from('issues').select(ITREP_ISSUE_COLS).neq('status', 'resolved')),
      ]);
      issues.raised = raised.length;
      issues.resolved = closed.length;
      issues.open = live.length;
      issues.escalated = live.filter(r => r.status === 'escalated').length;
      const spans = closed.map(r => (Date.parse(r.resolved_at) - Date.parse(r.raised_at)) / 86400000)
        .filter(n => Number.isFinite(n) && n >= 0);
      issues.avgDays = spans.length ? Math.round((spans.reduce((s, n) => s + n, 0) / spans.length) * 10) / 10 : 0;
      const now = Date.now();
      issues.oldestOpenDays = live.reduce((mx, r) => {
        const d = (now - Date.parse(r.raised_at)) / 86400000;
        return Number.isFinite(d) ? Math.max(mx, Math.floor(d)) : mx;
      }, 0);
      const by = {};
      for (const r of raised) (by[r.department || '—'] = by[r.department || '—'] || { department: r.department || '—', raised: 0, resolved: 0, open: 0 }).raised++;
      for (const r of closed) (by[r.department || '—'] = by[r.department || '—'] || { department: r.department || '—', raised: 0, resolved: 0, open: 0 }).resolved++;
      for (const r of live) (by[r.department || '—'] = by[r.department || '—'] || { department: r.department || '—', raised: 0, resolved: 0, open: 0 }).open++;
      issues.byDept = Object.values(by).sort((x, y) => (y.open - x.open) || (y.raised - x.raised));
      /* WHAT WAS ACTUALLY FIXED, by name. "Technical issues resolved" is a list before it is a
         number -- a GM reading "7" learns less than a GM reading seven titles. */
      issues.resolvedRows = closed.slice(0, 40).map(r => ({
        id: String(r.id), title: r.title || '', department: r.department || '',
        kind: r.kind || '', resolvedBy: r.resolved_by || '',
        at: r.resolved_at ? Date.parse(r.resolved_at) : null,
        days: Math.max(0, Math.round((Date.parse(r.resolved_at) - Date.parse(r.raised_at)) / 86400000)),
      })).sort((x, y) => (y.at || 0) - (x.at || 0));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      issues.notReady = true;
    }

    /* ---- 4. COMPLIANCE. The SOP's last clause, answered with facts rather than a promise ---- */
    const compliance = { audited: 0, readOnlyCodes: 0, suspendedCodes: 0, codes: 0,
      maskedCodes: true, auditPayloads: false };
    try {
      const { count } = await db.from('audit_log')
        .select('id', { count: 'exact', head: true }).gte('at', fromISO).lte('at', toISO);
      compliance.audited = num(count);
    } catch (e) { /* the audit table is its own migration */ }
    try {
      /* ROLE AND WINDOW ONLY. This is a compliance count, and a report that quietly carried
         the access codes themselves would be the exact failure its own last clause names. */
      const rows = await fetchAll(() => db.from('access_codes').select('role, suspend_from, suspend_to'));
      const day = todayKey();
      compliance.codes = rows.length;
      compliance.readOnlyCodes = rows.filter(r => isReadOnly({ role: r.role })).length;
      compliance.suspendedCodes = rows.filter(r => suspendedOn(r, day)).length;
    } catch (e) { /* the narrower list is a later migration; the count simply is not offered */ }

    /* ---- WAS LAST WEEK'S ACTUALLY SENT? The one thing that cannot be recomputed ---- */
    let sent = [];
    let sentNotReady = false;
    try {
      sent = await fetchAll(() => db.from('it_reports')
        .select('id, week_from, week_to, sent_at, sent_by, sent_to, summary')
        .order('sent_at', { ascending: false }).limit(20));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      sentNotReady = true;
    }
    const sentRows = sent.map(r => ({ id: String(r.id), from: r.week_from, to: r.week_to,
      at: r.sent_at ? Date.parse(r.sent_at) : null, by: r.sent_by || '', to_: r.sent_to || '',
      summary: r.summary || '' }));

    return { ok: true, from, to, days,
      sentNotReady, notReadyNote: sentNotReady ? ITREP_NOT_READY : '',
      performance: {
        feeds,
        // The number SOP C.2 exists to keep at zero: days a module had no file at all.
        missingDays: feeds.reduce((s, f) => s + f.missing.length, 0),
        devices, app,
        door: door.notReady ? null : {
          ok: door.rows.filter(r => r.ok).length,
          people: new Set(door.rows.filter(r => r.ok).map(r => r.codeKey).filter(Boolean)).size,
          fails: door.rows.filter(r => !r.ok).length,
          alarming: door.rows.filter(r => !r.ok && SIGNIN_ALARMING.includes(r.outcome)).length,
          watch: doorGroups.filter(g => g.tries >= alertFails && !g.reviewed).length,
        },
      },
      enrolment, issues, compliance,
      sent: sentRows,
      // Whether THIS period has been submitted, which is the pane's own headline.
      submitted: sentRows.some(r => r.from === from && r.to === to),
    };
  },

  /** SOP E's verb is SUBMIT. Sends the week to the GM and records that it went -- because
      "did last week's go?" is a fact about the past and cannot be recomputed from this week's
      numbers. The summary is COPIED onto the row for the same reason. */
  async itWeeklySend(db, user, args) {
    requireNav(user, 'itrep');
    requireWrite(user);
    const d = await FNS.itWeekly(db, user, args);
    const p = d.performance;
    const rows = [
      ['Kipindi / Week', d.from + ' → ' + d.to],
      ['— Utendaji wa mfumo / SYSTEM PERFORMANCE', ''],
      ['Siku bila faili / Days a file did not arrive', String(p.missingDays)],
    ].concat(p.feeds.map(f => [f.label, f.arrived + '/' + d.days.length
      + (f.missing.length ? ' — ' + f.missing.join(', ') : '')]))
      .concat([
        ['Simu zilizoripoti / Handsets that checked in', p.devices.seen + '/' + p.devices.total
          + (p.devices.dark ? ' (kimya ' + p.devices.dark + ')' : '')],
        ['Simu za kazi zilizosync / App accounts that synced', String(p.app.syncedThisWeek)],
        ['Simu zilizopigwa / Calls logged', String(p.app.calls)],
      ])
      .concat(p.door ? [
        ['Waliokataliwa mlangoni / Refused at the door', String(p.door.fails)
          + (p.door.alarming ? ' (ya kuangaliwa ' + p.door.alarming + ')' : '')],
        ['Misimbo inayosubiri uamuzi / Codes awaiting a decision', String(p.door.watch)],
      ] : [])
      .concat([
        ['— Hali ya usajili / ENROLMENT STATUS', ''],
        ['Kwenye rejista / On the register', String(d.enrolment.total)],
        ['Hazijakamilika / Incomplete', String(d.enrolment.gaps)],
        ['Hai bila kukaguliwa / Live but never checked', String(d.enrolment.liveUnverified)],
        ['Wamesajiliwa wiki hii / Enrolled this week', String(d.enrolment.newThisWeek)],
        ['Hakuna aliyeambiwa / RSM not yet told', String(d.enrolment.unnotified)],
        ['— Masuala / TECHNICAL ISSUES', ''],
        ['Yameletwa / Raised', String(d.issues.raised)],
        ['Yametatuliwa / Resolved', String(d.issues.resolved)
          + (d.issues.avgDays ? ' (wastani siku ' + d.issues.avgDays + ')' : '')],
        ['Bado wazi / Still open', String(d.issues.open)
          + (d.issues.oldestOpenDays ? ' — kongwe siku ' + d.issues.oldestOpenDays : '')],
        ['— Uzingatiaji / COMPLIANCE', ''],
        ['Matukio kwenye kumbukumbu / Audit entries', String(d.compliance.audited)],
        ['Misimbo ya kuangalia tu / Read-only codes', String(d.compliance.readOnlyCodes)],
        ['Misimbo iliyosimamishwa / Suspended codes', String(d.compliance.suspendedCodes)],
      ]);
    let to = '';
    try {
      const { data: s } = await db.from('settings').select('value').eq('key', 'IT_REPORT_EMAIL').maybeSingle();
      to = String((s && s.value) || '').trim();
    } catch (e) { to = ''; }
    const mail = to
      ? await sendMail(db, { to, subject: 'HOOPLOAN — ripoti ya IT / weekly IT report: ' + d.from + ' → ' + d.to,
        html: noticeHtml('Ripoti ya wiki ya IT / Weekly IT report', rows,
          'IT SOP E: ripoti za IT kwa Mkurugenzi kila wiki — utendaji, usajili, na masuala '
          + 'yaliyotatuliwa. / IT SOP E: weekly IT reports to the General Manager on system '
          + 'performance, enrolment status and technical issues resolved.') })
      : await sendMail(db, { toKey: 'GM_EMAIL', subject: 'HOOPLOAN — ripoti ya IT / weekly IT report: ' + d.from + ' → ' + d.to,
        html: noticeHtml('Ripoti ya wiki ya IT / Weekly IT report', rows,
          'IT SOP E. IT_REPORT_EMAIL haijawekwa, kwa hiyo imekwenda kwa GM_EMAIL. '
          + '/ IT_REPORT_EMAIL is not set, so this went to GM_EMAIL.') });
    if (!mail.sent) bad('Barua pepe haikutumwa: ' + mail.reason
      + ' / The report was not sent: ' + mail.reason);
    /* THE SUMMARY IS COPIED. Opening a June submission next January must show what was SENT in
       June, not what June looks like after six months of re-uploads and resolved issues. */
    const summary = 'faili zilizokosekana ' + p.missingDays
      + ' · rejista ' + d.enrolment.total + ' (hazijakamilika ' + d.enrolment.gaps + ')'
      + ' · masuala yameletwa ' + d.issues.raised + ', yametatuliwa ' + d.issues.resolved
      + (p.door ? ' · waliokataliwa mlangoni ' + p.door.fails : '');
    const { error } = await db.from('it_reports').insert([{
      week_from: d.from, week_to: d.to, sent_at: new Date().toISOString(),
      sent_by: user.name || '', sent_to: String(mail.to || '').slice(0, 200),
      summary: summary.slice(0, 500),
    }]);
    if (error && !tableMissing(error)) throw new Error(error.message);
    return { ok: true, sent: true, to: mail.to, from: d.from, week: d.from + ' → ' + d.to,
      /* Told plainly rather than silently: the report DID go, and the record of it did not,
         which is a different thing and the person should know which one to chase. */
      recorded: !error, recordNote: error ? ITREP_NOT_READY : '' };
  },

  /* =====================================================================================
     THE DOOR (IT SOP D).
     =====================================================================================
       "Access Controls: set and maintain user access controls so only authorized personnel
        can view or edit sensitive information."
       "Monitoring: MONITOR FOR UNAUTHORIZED ACCESS and act immediately on any breach,
        including changing the affected password."

     audit_log answers what somebody did once they were inside. It is written by audited(),
     which runs AFTER the door -- so a refused sign-in threw before it and left nothing
     anywhere. Somebody could sit and guess access codes all night and the record of that
     night would be empty. The writing half of this lives in api/_lib/signin.js; this is the
     reading half, and the acknowledgement the SOP's second sentence asks for.

     NOTHING READ HERE IS A WORKING CREDENTIAL. The code is stored as a truncated hash (for
     grouping) and a first-character mask (for recognising your own typo), and never as
     itself -- see the migration's header. */

  /** The window, grouped by the secret that was tried. Default: the last seven days. */
  async signinWatch(db, user, args) {
    requireNav(user, 'security');
    const a = args || {};
    const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    const today = todayKey();
    let to = isDay(a.to) ? String(a.to) : today;
    let from = isDay(a.from) ? String(a.from) : dayShift(to, -6);
    if (from > to) { const t = from; from = to; to = t; }
    const win = await signinWindow(db, from, to);
    if (win.notReady) {
      return { ok: true, from, to, notReady: true, rows: [], groups: [], byDay: [],
        alertFails: SIGNIN_ALERT_DEFAULT,
        counts: { ok: 0, fails: 0, alarming: 0, people: 0, watch: 0 } };
    }
    const rows = win.rows;
    const alertFails = await signinAlertFails(db);
    const groups = signinGroups(rows);
    const good = rows.filter(r => r.ok);
    const bad = rows.filter(r => !r.ok);
    /* A LITTLE BAR PER DAY, so a bad night is visible without reading a single line: a
       Tuesday with four hundred refusals looks nothing like a Tuesday with four. */
    const dayMap = new Map();
    for (const r of rows) {
      let d = dayMap.get(r.day);
      if (!d) { d = { day: r.day, ok: 0, fails: 0 }; dayMap.set(r.day, d); }
      if (r.ok) d.ok++; else d.fails++;
    }
    return { ok: true, from, to, alertFails,
      // Newest first and capped: a log is read from the top and the whole of it is never the
      // question. The groups above are computed over the WHOLE window, not over this slice.
      rows: rows.slice(0, 300),
      truncated: rows.length > 300,
      groups,
      byDay: [...dayMap.values()].sort((x, y) => (x.day < y.day ? -1 : 1)),
      counts: {
        ok: good.length,
        fails: bad.length,
        alarming: bad.filter(r => SIGNIN_ALARMING.includes(r.outcome)).length,
        // Distinct codes that got in -- "how many people used the system this week".
        people: new Set(good.map(r => r.codeKey).filter(Boolean)).size,
        // The lines a person should actually look at: enough tries to be somebody working
        // at it, and nobody has written down what was done about them yet.
        watch: groups.filter(g => g.tries >= alertFails && !g.reviewed).length,
      } };
  },

  /** "ACT IMMEDIATELY ON ANY BREACH" -- and then say what was done, against the line it was
      done about. Marks every unreviewed attempt on one code in the window; a NEW attempt
      afterwards is unreviewed again and the line comes straight back to the desk. */
  async signinReview(db, user, args) {
    requireNav(user, 'security');
    requireWrite(user);
    const a = args || {};
    const key = String(a.key || '').trim();
    if (!/^[0-9a-f]{4,64}$/i.test(key)) bad('Hakuna msimbo uliochaguliwa. / No attempt chosen.');
    const note = String(a.note == null ? '' : a.note).trim().slice(0, 500);
    if (!note) bad('Andika ulichofanya (SOP D). / Write down what was done about it.');
    const at = new Date().toISOString();
    let data, error;
    try {
      ({ data, error } = await db.from('signin_attempts')
        .update({ reviewed_by: user.name || '', reviewed_at: at, review_note: note })
        .eq('code_key', key).eq('ok', false).is('reviewed_at', null).select('id'));
    } catch (e) {
      if (!tableMissing(e)) throw e;
      bad(SIGNIN_NOT_READY);
    }
    if (error) {
      if (tableMissing(error)) bad(SIGNIN_NOT_READY);
      throw new Error(error.message);
    }
    const n = (data || []).length;
    if (!n) bad('Hakuna la kuhifadhi — mtu mwingine amekwisha shughulikia. / Nothing to mark: somebody has already dealt with these.');
    return { ok: true, marked: n };
  },

  /** The window, to whoever Settings says watches the door. A courtesy on top of the pane,
      never the record -- the pane is the record, exactly as everywhere else here. */
  async signinSend(db, user, args) {
    requireNav(user, 'security');
    requireWrite(user);
    const d = await FNS.signinWatch(db, user, args);
    if (d.notReady) bad(SIGNIN_NOT_READY);
    const watch = d.groups.filter(g => g.tries >= d.alertFails && !g.reviewed).slice(0, 20);
    const rows = [
      ['Kipindi / Period', d.from + ' → ' + d.to],
      ['Zimeingia / Sign-ins', String(d.counts.ok) + ' (watu ' + d.counts.people + ')'],
      ['Zimekataliwa / Refused', String(d.counts.fails)],
      ['Za kuangaliwa / Worth a look', String(d.counts.alarming)],
      ['Misimbo inayosubiri / Codes awaiting a decision', String(d.counts.watch)],
    ].concat(watch.map(g => [
      (g.masked || g.phoneMasked || '—') + (g.whoName ? ' (' + g.whoName + ')' : ''),
      g.tries + ' × ' + Object.keys(g.outcomes).join(', ') + ' · ' + Object.keys(g.doors).join(', '),
    ]));
    const mail = await sendMail(db, { toKey: 'SECURITY_EMAIL',
      subject: 'HOOPLOAN — mlango / the door: ' + d.from + ' → ' + d.to,
      html: noticeHtml('Kumbukumbu ya mlango / Sign-in monitoring', rows,
        'IT SOP D: fuatilia kuingia kusikoruhusiwa na chukua hatua mara moja. '
        + '/ IT SOP D: monitor for unauthorized access and act immediately on any breach.') });
    if (!mail.sent) bad('Barua pepe haikutumwa: ' + mail.reason + ' / The email was not sent: ' + mail.reason);
    return { ok: true, sent: true, to: mail.to, watch: watch.length };
  },

  /* =====================================================================================
     THE AUDIT LOG -- who did what, when, from where, and what the value was before and after.
     =====================================================================================
       "Implement audit log tab too at admin - who did what what, when, where, value b4 and
        after {auto-delete history of 15 days+}"

     IT IS A NAV NOW, NOT A SETTINGS SIDE-DOOR. It used to be gated on requireSettings, which
     meant the only way to let a supervisor read the log was to hand them the pane that edits
     every setting in the system -- exactly backwards for a screen whose whole job is
     oversight. `audit` joins NAV_TABS, so it is ticked like everything else and ADMIN has it
     already.

     A READ, AND ONLY A READ. There is deliberately no way to delete a row from here: a log
     whose readers can edit it is not a log. The fifteen-day window is the only thing that
     removes anything, and it removes by age alone.
     ===================================================================================== */
  async audit(db, user, args) {
    requireNav(user, 'audit');
    const a = args || {};
    return { ok: true, ...(await auditList(db, {
      limit: a.limit || 300,
      actor: a.actor || null,
      action: a.action || null,
      from: a.from || null,
      to: a.to || null,
    })) };
  },

  /* =====================================================================================
     TRANSFERS -- stock changing hands inside HOOP, signed on screen by both sides.
     =====================================================================================
       "store keeper needs the transfer doc to be blue ink signed online on a transfers
        navigation by sender and receiver so that we could export and print."
       "RSM requests stock from sipho. 1. Sipho / Store transfers them to RSM -- IMEI, To and
        Fro names, Tarehe, Qty, Model. 2. RSM to Agents -- supplying. 3. Agent to RSM (the
        returns for re-allocations). 4. RSM / Agent to Sipho / Store. 5. RSM to RSM."
       "Transfers -- Window 3: Stock (each can see stock in their possession), Send (can
        select imei no or input list of imei nos and search system user to send to), Receive
        (find received and decline or accept to overwrite stock ownership)."
       "sender must be current account settings. role store = superagent. ... choose receiver
        by choosing role and then choose in list of users in the role ... model - always
        prelist all existing models ... price should pull from new stock if there unless dont
        fill. imei list as the blank fill implemented thats the 1st input by text in transfers
        and optional note."

     THREE WINDOWS, ONE LEDGER. A transfer is opened by the sender -- always the signed-in
     account, never a typed name -- and sits as `sent` until the receiver logs in and either
     ACCEPTS it, signing on their own screen, or DECLINES it with a reason. Acceptance is the
     one moment stock changes hands: the holder on every handset in the document is
     overwritten to the receiver -- on the register (devices.holder) for a locked phone, on
     the old-stock list (old_stock.agent) for one never enrolled -- and a STORE code receives
     as "SUPER AGENT", the register's one name for the warehouse. Nothing moves on a decline,
     and nothing moves while the document waits.

     WHO CAN SEND WHAT. A sender who is not the store desk can only send stock in their own
     possession -- the same list their Stock window shows. The desk (STORE, ADMIN) may send
     any handset, because the warehouse's stock is written under SUPER AGENT and the desk is
     that name. The receiver is chosen by ROLE and then by NAME among SYSTEM USERS -- access
     codes carrying RSM, AGENT or STORE -- because it is their login that accepts; the stock
     panes mint those codes the moment a name appears on stock (syncStaffFromStock). NOT a
     device moving to the other company: that is Shift, on the locking desk, and it stays
     there.

     A SIGNATURE IS WRITTEN ONCE, BY ITS OWNER. There is no re-sign and nobody signs in
     another's name: a mis-signed transfer is corrected with a fresh one, the discipline a
     mis-posted payment gets everywhere else in this system.
     Schema: db/migrations/RUN-ME-2026-09-16-transfers.sql (the document) and
     RUN-ME-2026-09-17-transfers-flow.sql (sent / accepted / declined, and who is who). */

  /** The Send form's vocabulary: everybody a transfer can be sent to, grouped by role on the
      page; every model the stock has ever named; and who is sending, which is always you.
      Budget: 1 access_codes read (transferParties) + 3 best-effort bounded reads
      (stockModels: devices, old_stock, stock_audit). Measured 5 trips / 4,373 rows -- same
      for ADMIN and an RSM (KNOWN_UNSCOPED). */
  async transferUsers(db, user, args) {
    requireNav(user, 'transfers');
    const q = K((args || {}).q);
    const parties = await transferParties(db);
    const me = nameKey(user.name);
    const users = [...parties.values()]
      .filter(p => nameKey(p.name) !== me)
      .filter(p => !q || K(p.name).includes(q) || K(p.role).includes(q))
      .sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
    const models = await stockModels(db);
    return { ok: true, users, models, desk: isStoreDesk(user),
      sender: { name: String(user.name || ''), role: roleWord(user) } };
  },

  /** THE STOCK WINDOW: what this person is holding right now -- exactly what they can send.
      A locked or enrolled handset that has not gone out on a sale, plus anything on the
      old-stock list that is still open. The store desk and ADMIN see everybody's.
      Budget: 1 devices read + the shared aux memo behind oldStockIndex (0 trips warm, ~5 on
      a miss) + 1 fresh old_stock read. Measured 10 trips / 12,071 rows cold -- "what YOU
      hold" still reads everybody's (KNOWN_UNSCOPED). */
  async transferStock(db, user, args) {
    requireNav(user, 'transfers');
    const a = args || {};
    const q = K(a.q || '');
    const all = isStoreDesk(user) || !stockScopeRole(user);
    const me = nameKey(user.name);
    let devs = [];
    try {
      devs = await fetchAll(() => db.from('devices')
        .select('imei, item, holder, state, customer, sold_ref, last_seen'));
    } catch (e) { if (!tableMissing(e)) throw e; }
    const rows = [];
    for (const d of devs) {
      const st = String(d.state || '');
      if (st === 'released' || st === 'lost' || d.customer || d.sold_ref) continue;
      if (!all && nameKey(d.holder) !== me) continue;
      rows.push({ imei: String(d.imei), item: d.item || '', holder: d.holder || '', source: 'devices',
        state: st, seenAt: d.last_seen ? Date.parse(d.last_seen) : null, age: null });
    }
    let idx = null;
    try { idx = await oldStockIndex(db); } catch (ignored) { idx = null; }
    if (idx && !idx.notReady) {
      const have = new Set(rows.map(r => r.imei));
      for (const r of idx.open) {
        if (have.has(String(r.imei))) continue;
        if (!all && nameKey(r.agent) !== me) continue;
        rows.push({ imei: String(r.imei), item: r.item || '', holder: r.agent || '', source: 'old_stock',
          state: '', seenAt: null, age: r.age == null ? null : r.age });
      }
    }
    const shown = (q ? rows.filter(r => K(r.imei).includes(q) || K(r.item).includes(q) || K(r.holder).includes(q)) : rows)
      .sort((x, y) => String(x.holder).localeCompare(String(y.holder))
        || String(x.item).localeCompare(String(y.item)) || x.imei.localeCompare(y.imei));
    return { ok: true, all, me: user.name, total: rows.length,
      rows: shown.slice(0, 3000), truncated: Math.max(0, shown.length - 3000) };
  },

  /** THE RECEIVE WINDOW: waiting for me, sent by me, and what was settled.
      Budget: 1 transfers read (trReadAll). Measured 1 trip / 200 rows. */
  async transferInbox(db, user, args) {
    requireNav(user, 'transfers');
    const r = await trReadAll(db);
    if (r.notReady) return { ok: true, notReady: true, needsFlow: false, inbox: [], mine: [], settled: [] };
    const me = nameKey(user.name);
    const rows = r.rows.map(trRow);
    const forMe = rows.filter(x => nameKey(x.toName) === me);
    const byMe = rows.filter(x => nameKey(x.fromName) === me);
    return { ok: true, notReady: false, needsFlow: r.needsFlow,
      inbox: forMe.filter(x => x.status === 'sent'),
      mine: byMe.slice(0, 100),
      settled: forMe.filter(x => x.status !== 'sent').slice(0, 100) };
  },

  /** The register. The desk and ADMIN see every document; everybody else only the ones they
      are a party to -- narrow columns, the signature images never travel here.
      Budget: 1 transfers read (trReadAll). Measured 1 trip / 200 rows. */
  async transferList(db, user, args) {
    requireNav(user, 'transfers');
    const a = args || {};
    const r = await trReadAll(db);
    if (r.notReady) {
      return { ok: true, rows: [], notReady: true, needsFlow: false, scoped: !isStoreDesk(user),
        counts: { total: 0, sent: 0, accepted: 0, declined: 0 } };
    }
    const me = nameKey(user.name);
    const scoped = !isStoreDesk(user);
    const all = r.rows.map(trRow)
      .filter(x => !scoped || nameKey(x.fromName) === me || nameKey(x.toName) === me);
    const want = String(a.status || '').trim();
    const q = K(a.q);
    let out = all;
    if (want) out = out.filter(x => x.status === want);
    if (q) out = out.filter(x => K(x.ref).includes(q) || K(x.fromName).includes(q) || K(x.toName).includes(q));
    const n = s => all.filter(x => x.status === s).length;
    return { ok: true, rows: out, notReady: false, needsFlow: r.needsFlow, scoped,
      counts: { total: all.length, sent: n('sent'), accepted: n('accepted'), declined: n('declined') } };
  },

  /** One document, in full -- the only read that ever names the signature columns.
      Budget: 1 keyed transfers read (trOne). Measured 2 trips / 2 rows. */
  async transferGet(db, user, args) {
    requireNav(user, 'transfers');
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!id) bad('Weka ID ya uhamisho. / A transfer id is required.');
    const t = await trOne(db, id);
    if (!isStoreDesk(user) && !sameName(t.from_name, user.name) && !sameName(t.to_name, user.name)) {
      refuse403('Uhamisho huu si wako. / This transfer is not yours to open.');
    }
    let items;
    try {
      items = await fetchAll(() => db.from('transfer_items')
        .select('imei, item, qty, price, source, prev_holder').eq('transfer_id', id));
    } catch (e) {
      if (!/source|prev_holder/.test(String(e && e.message || ''))) throw e;
      items = await fetchAll(() => db.from('transfer_items').select('imei, item, qty, price').eq('transfer_id', id));
    }
    const row = trRow(t);
    return { ok: true, transfer: Object.assign(row, {
      items: items.map(i => ({ imei: i.imei, item: i.item || '', qty: i.qty, price: Number(i.price) || 0,
        subtotal: i.qty * (Number(i.price) || 0), source: i.source || '', prevHolder: i.prev_holder || '' })),
      senderSignature: t.sender_signature || null,
      receiverSignature: t.receiver_signature || null,
      // The desk's own signature -- only ever present on a three-way document (see
      // transferCreate); named ONLY here, same as the other two, never on the list read.
      deskSignature: t.desk_signature || null,
      mine: { sender: sameName(t.from_name, user.name), receiver: sameName(t.to_name, user.name), desk: isStoreDesk(user) },
    }) };
  },

  /** SEND. The serials (in the sender's own hands, unless the desk is doing this), who
      receives (a system user), a model and a price for the batch -- the price pulled off NEW
      STOCK per handset when the box is left blank -- and the sender's signature. The sender is
      the signed-in account, full stop. */
  /* `ctx` (optional): { parties, agents, located } -- transferCreateBulk's way of sharing one
     transferParties/hoop_agents read and one locateStock sweep across every receiver in a
     paste, instead of each group's dry run and real write re-fetching all three on its own.
     A lone Send (no ctx) is unaffected: every one of the three keeps its standalone fetch.
     Budget (a lone Send, no ctx): 1 access_codes read (transferParties) + 0-1 hoop_agents
     reads (only when the pairing might be two field agents -- FIX 5) + up to 2 more,
     keyed, when that check needs an RSM off the stock lists (stockRsmOf) + 1 bounded
     locateStock sweep (old_stock/devices/stock_audit, per 200-IMEI chunk) + a dry run stops
     here; a real send adds 1-2 transfers inserts (the flow/three-way fallback) + 1
     transfer_items insert. */
  async transferCreate(db, user, args, ctx) {
    requireWrite(user); requireNav(user, 'transfers');
    const a = args || {};
    const desk = isStoreDesk(user);
    const parties = (ctx && ctx.parties) || await transferParties(db);

    /* WHO IS HANDING OVER: you. "sender must be current account settings" -- a typed sender
       is refused, with ONE exception: the desk naming a different SENDER *and* that sender is
       an RSM *and* the receiver is also an RSM ("sipho wants to transfer stock from RSM to
       RSM"). That is Sipho filing the document on their own login for two RSMs who are
       neither of them the one signed in -- so instead of requiring the source RSM to have
       been the one to open it, THREE_WAY makes the source RSM's own signature (transferSign,
       see there) a mandatory gate on the stock actually moving, on top of the desk's own
       signature below and the destination RSM's acceptance. Anything else typed here is still
       refused exactly as before. */
    const signedInName = String(user.name || '').trim();
    const signedInRole = roleWord(user);
    const fromTyped = String(a.fromName || '').trim();
    const threeWayAsked = desk && fromTyped && !sameName(fromTyped, signedInName);
    let fromName = signedInName, fromRole = signedInRole, threeWay = false;
    if (fromTyped && !sameName(fromTyped, signedInName) && !desk) {
      bad('Anayetoa ni wewe uliyeingia (' + signedInName + '); uhamisho hufunguliwa na mtoaji mwenyewe. '
        + '/ The sender is the signed-in account (' + signedInName + '); a transfer is opened by the sender themselves.');
    }
    if (threeWayAsked) {
      const fromParty = parties.get(nameKey(fromTyped));
      if (!fromParty) {
        bad('"' + fromTyped + '" si mtumiaji wa mfumo — anahitaji msimbo wa RSM ili awe upande wa uhamisho huu. '
          + '/ "' + fromTyped + '" is not a system user — they need an RSM access code to be a party to this transfer.');
      }
      if (K(fromParty.role) !== 'RSM') {
        bad('Kutuma kwa niaba ni kati ya RSM wawili tu -- "' + fromParty.name + '" si RSM. '
          + '/ Filing on somebody else\'s behalf is RSM to RSM only -- "' + fromParty.name + '" is not an RSM.');
      }
      fromName = fromParty.name; fromRole = fromParty.role; threeWay = true;
    }
    const toTyped = String(a.toName || '').trim();
    if (!toTyped) bad('Chagua anayepokea. / Choose who receives.');
    const to = parties.get(nameKey(toTyped));
    if (!to) {
      bad('"' + toTyped + '" si mtumiaji wa mfumo — anahitaji msimbo wa kuingia (RSM, AGENT au STORE) ili '
        + 'aweze kupokea. / "' + toTyped + '" is not a system user — they need an access code (RSM, '
        + 'AGENT or STORE) to be able to accept.');
    }
    if (threeWay && K(to.role) !== 'RSM') {
      bad('Kutuma kwa niaba ni kati ya RSM wawili tu -- "' + to.name + '" si RSM. '
        + '/ Filing on somebody else\'s behalf is RSM to RSM only -- "' + to.name + '" is not an RSM.');
    }
    if (sameName(fromName, to.name)) bad('Anayetoa na anayepokea ni mtu mmoja. / Sender and receiver are the same person.');
    if (threeWay && !String(a.signature || '').trim()) {
      bad('Sahihi yako inahitajika ukitengeneza uhamisho kwa niaba ya RSM wengine. '
        + '/ Your own signature is required when filing a transfer on behalf of two other RSMs.');
    }

    const rawImeis = Array.isArray(a.imeis) ? a.imeis
      : String(a.imeis || '').split(/[\s,;]+/);
    const seen = new Set();
    const imeis = [];
    for (const raw of rawImeis) {
      const v = String(raw || '').trim();
      if (!v || seen.has(v)) continue;
      seen.add(v); imeis.push(v);
    }
    if (!imeis.length) bad('Chagua au bandika angalau IMEI moja. / Pick or paste at least one IMEI.');
    if (imeis.length > 500) bad('IMEI nyingi mno kwa mara moja (kikomo 500). Gawa kwa makundi. '
      + '/ Too many at once — 500 max. Split the list into batches.');
    const item = String(a.item || '').trim();
    const priceTyped = String(a.price == null ? '' : a.price).trim();
    const priceAll = priceTyped === '' ? null : Math.max(0, Number(priceTyped) || 0);

    /* THE HIERARCHY RULE (the owner, 2026-09-16): "it could be between super agent/store and
       rsm, rsm and rsm, agent and agent, agent and super agent -- all possibilities between
       these people, but an agent can't transfer to another rsm's agent unless [it goes]
       through rsm or superagent." Every pairing is a normal hand-off EXCEPT one: two field
       agents who report to two different RSMs, transferring stock directly to each other and
       skipping the chain of custody both RSMs are meant to see. Resolved off the same
       register and the same manager-derivation the targets roll-up already uses
       (managerIndex, see "WHICH RSM AN AGENT BELONGS TO" above), so a name not in that
       roster at all (the store desk, "SUPER AGENT") is never restricted by this rule, and
       neither is anybody who IS an RSM/country manager on either side.

       FETCHED LAZILY -- ctx.agents when transferCreateBulk already has it for every group in
       a paste; otherwise ONLY once the cheap check below (off the access-code roles alone,
       no read at all) says this pairing might actually be two field agents, which is the one
       case the rule exists for. A lone Send between an RSM and an agent, or two RSMs, or
       anybody and the desk, never touches hoop_agents at all any more. */
    let agentsForRule = (ctx && ctx.agents) || null;
    /* WHO IS AN AGENT: the register's word where it has a row, otherwise the ACCESS CODE's role.
       The register is keyed by phone, and a name the stock lists without one holds a code
       (syncStaffFromStock) but no row -- and "no row" used to read as "not an agent", which let
       exactly those agents hand off across regions with nobody checking. */
    const tierOf = (name, codeRole) => {
      const row = (agentsForRule || []).find(r => nameKey(r.name) === nameKey(name));
      if (row) return /REGIONAL|COUNTRY_SALES/.test(K(row.role).replace(/\s+/g, '_')) ? 'other' : 'agent';
      return codeRole === 'AGENT' ? 'agent' : 'other';
    };
    if (tierOf(fromName, fromRole) === 'agent' && tierOf(to.name, to.role) === 'agent') {
      if (agentsForRule == null) {
        agentsForRule = [];
        try { agentsForRule = await fetchAll(() => db.from('hoop_agents').select('name, role, branch, manager')); }
        catch (e) {
          /* Before the targets migration there is no `manager` column, and before the register
             exists at all there is no table: the rule then reads the code's role and the stock
             lists (below) rather than refusing every hand-off in the company with a column error. */
          if (/manager/i.test(String((e && e.message) || ''))) {
            try { agentsForRule = await fetchAll(() => db.from('hoop_agents').select('name, role, branch')); }
            catch (e2) { if (!tableMissing(e2)) throw e2; }
          } else if (!tableMissing(e)) throw e;
        }
      }
      /* RE-SETTLED now the register (if any) is actually in hand: a row can push a pairing
         OUT of 'agent' tier just as easily as the cheap code-role check can push one IN --
         this only ever widens the gate the cheap check opened, never the other way round, so
         a pairing the cheap check ruled out is never re-examined here (and never needs to be:
         nothing a fetch could show would turn "not two agents by their own codes" into "two
         agents" for the rule's purposes). */
      if (tierOf(fromName, fromRole) === 'agent' && tierOf(to.name, to.role) === 'agent') {
        const mgrIdx = managerIndex(agentsForRule);
        /* WHOSE AGENT: the register's manager/branch derivation first, then what the stock
           lists say beside that agent -- the rsm column on their own handsets. No answer from
           either means the chain of custody CANNOT be checked, and a check that cannot be
           made is a refusal that says why, never a pass: the RSM route always works. */
        const rsmOf = async name => nameKey(mgrIdx.of(name)) || nameKey(await stockRsmOf(db, name));
        const fromRsm = await rsmOf(fromName);
        const toRsm = await rsmOf(to.name);
        if (!fromRsm || !toRsm) {
          const who = !fromRsm ? fromName : to.name;
          bad('Haijulikani ' + who + ' ni wakala wa RSM gani -- weka RSM wake kwenye safu ya Chaneli '
            + 'kwenye ukurasa wa Staff, au pitisha kwa RSM au Super Agent. / It is not known which RSM ' + who
            + ' reports to -- set their RSM in the Chaneli column on the Staff pane, or route this '
            + 'through an RSM or Super Agent.');
        }
        if (fromRsm !== toRsm) bad('Mawakala wawili wa RSM tofauti hawawezi '
          + 'kuhamishiana moja kwa moja -- pitisha kwa RSM au Super Agent. / Two agents under '
          + 'different RSMs cannot transfer directly to each other -- route this through an RSM '
          + 'or Super Agent instead.');
      }
    }

    /* POSSESSION. You send what is in your hands. The desk is exempt -- the warehouse's stock
       is written under SUPER AGENT and the desk is that name -- but even the desk's document
       records where each serial was, so the printed copy says whose hands it left.
       ctx.located, when given, is transferCreateBulk's own ONE combined sweep across every
       group's IMEIs for this phase (dry-run or real); a lone Send still does its own. */
    const where = (ctx && ctx.located) || await locateStock(db, imeis);
    if (!desk) {
      const notMine = imeis.filter(i => {
        const w = where.get(i);
        return !w || w.source === 'unknown' || w.sold || nameKey(w.holder) !== nameKey(fromName);
      });
      if (notMine.length) {
        const eg = notMine.slice(0, 5).join(', ') + (notMine.length > 5 ? ' …' : '');
        bad('Simu ' + notMine.length + ' si za mkononi mwako (' + eg + '). Unaweza kutuma stoo iliyo '
          + 'mkononi mwako tu — angalia dirisha la Stoo. / ' + notMine.length + ' IMEI(s) are not in '
          + 'your possession (' + eg + '). You can only send stock you are holding — see the Stock window.');
      }
    }
    /* THE PRICE, PER HANDSET: the box if it was filled, else what NEW STOCK stamped for that
       serial, else nothing -- "price should pull from new stock if there unless dont fill". */
    const priceOf = imei => priceAll != null ? priceAll : (where.get(imei).price || 0);
    const total = imeis.reduce((s, i) => s + priceOf(i), 0);
    // How many lines took the NEW STOCK price: none when the box was filled, whatever was stamped.
    const priced = priceAll != null ? 0 : imeis.filter(i => where.get(i).price).length;

    const sig = String(a.signature || '');
    if (sig) trCheckSig(sig);

    /* A DRY RUN answers every question the real thing would -- who, what, whose hands -- and
       writes nothing. transferCreateBulk asks it once per receiver before opening any document,
       so a list with one bad line opens no documents at all. */
    if (a.dryRun) {
      return { ok: true, dryRun: true, fromName, toName: to.name, count: imeis.length,
        unknown: imeis.filter(i => where.get(i).source === 'unknown').length, priced };
    }

    /* THE REFERENCE IS MADE HERE, NOT BY THE DATABASE. A sequence-backed daily counter would
       read nicer (TR-20260912-0007), but PostgREST has no way to read a bare `nextval()` short
       of a wrapper function nobody has written, and the fake database every test in this repo
       runs against knows nothing about column defaults at all -- either would make `ref`
       silently absent in one of the two places this code has to work. Millisecond-plus-random
       is unique enough for a store desk's volume and needs neither. */
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const ref = 'TR-' + day + '-' + Date.now().toString(36).toUpperCase()
      + Math.random().toString(36).slice(2, 5).toUpperCase();
    const at = new Date().toISOString();
    const row = {
      ref, from_name: fromName, from_phone: null,
      to_name: to.name, to_phone: null,
      note: String(a.note || '').trim() || null,
      item_count: imeis.length, total_qty: imeis.length, total_amount: total,
      created_by: user.name, created_at: at, updated_at: at,
      status: 'sent', from_role: fromRole, to_role: to.role,
      three_way: threeWay,
    };
    if (sig) {
      // Sipho's own signature, on a three-way document, is a NEW third column set --
      // sender_signature stays for the source RSM's own later approval (transferSign).
      // Every ordinary document is unaffected: threeWay is false and this is exactly the
      // write it always was.
      if (threeWay) { row.desk_signature = sig; row.desk_signed_by = user.name; row.desk_signed_at = at; }
      else { row.sender_signature = sig; row.sender_signed_by = user.name; row.sender_signed_at = at; }
    }
    let ins = await db.from('transfers').insert([row]).select('id, ref');
    if (ins.error && TR_3WAY_RX.test(String(ins.error.message || ''))) {
      /* A three-way document CANNOT degrade gracefully the way an ordinary one can: without
         these columns there is no record that a third signature is even required, and the
         receiver's acceptance alone would move the stock before the source RSM ever approved
         -- exactly the gap this feature exists to close. Refuse outright rather than silently
         filing it as a two-party document. */
      if (threeWay) {
        bad('Endesha <b>' + TR_3WAY_FILE + '</b> kwanza kabla ya kutuma kwa niaba ya RSM wengine. '
          + '/ Run <b>' + TR_3WAY_FILE + '</b> first before filing a transfer on behalf of two other RSMs.');
      }
      const { three_way, desk_signature, desk_signed_by, desk_signed_at, ...base } = row;
      ins = await db.from('transfers').insert([base]).select('id, ref');
    }
    if (ins.error && TR_FLOW_RX.test(String(ins.error.message || ''))) {
      /* The document migration ran, the flow one has not: the document still opens, and the
         pane says which file to run before anybody can accept it. */
      const { status, from_role, to_role, three_way, desk_signature, desk_signed_by, desk_signed_at, ...base } = row;
      ins = await db.from('transfers').insert([base]).select('id, ref');
    }
    if (ins.error) {
      if (tableMissing(ins.error)) bad('Jedwali la uhamisho halijatengenezwa. Endesha <b>' + TR_FILE
        + '</b>. / The transfers table does not exist yet — run that migration first.');
      throw new Error(ins.error.message);
    }
    const inserted = ins.data && ins.data[0];
    if (!inserted) throw new Error('transfers insert did not return the new row');

    const lines = imeis.map(imei => {
      const w = where.get(imei);
      return { transfer_id: inserted.id, imei, item: item || w.item || null, qty: 1, price: priceOf(imei),
        source: w.source, prev_holder: w.holder || null };
    });
    let itemsRes = await db.from('transfer_items').insert(lines);
    if (itemsRes.error && /source|prev_holder/.test(String(itemsRes.error.message || ''))) {
      itemsRes = await db.from('transfer_items').insert(lines.map(({ source, prev_holder, ...l }) => l));
    }
    if (itemsRes.error) throw new Error(itemsRes.error.message);

    return { ok: true, id: inserted.id, ref: inserted.ref, changed: imeis.length, priced,
      unknown: imeis.filter(i => where.get(i).source === 'unknown').length, senderSigned: !!sig,
      threeWay, fromName,
      note: threeWay ? ('Uhamisho kwa niaba ya ' + fromName + ' na ' + to.name + '; sahihi mbili zaidi zinahitajika. '
        + '/ Filed on behalf of ' + fromName + ' and ' + to.name + '; two more signatures are needed.') : null };
  },

  /** BULK: one pasted list, many receivers -- "RSM to Agents, supplying" without eight separate
      sends. Each line is a serial and who gets it (straight off a spreadsheet: IMEI, tab or
      comma, name); the list is grouped by receiver and ONE document opened per person, every
      one carrying the sender's signature. ALL OR NOTHING: every group is dry-run through
      transferCreate first -- system user, possession, the hierarchy rule -- and a list with one
      bad line opens no documents at all, naming the lines and the people that stopped it.
      Budget (postgres-war FIX 5): 1 access_codes read (transferParties) + 0-1 hoop_agents
      reads for the whole paste (lazy, same cheap gate as transferCreate) + 2 locateStock
      sweeps total across every group's IMEIs combined (one for the dry-run pass, one FRESH
      for the real writes) -- not per group. Each group's own transferCreate call then adds
      0 further transferParties/hoop_agents/locateStock trips (ctx supplies all three) plus
      its own write(s) on the real pass. */
  async transferCreateBulk(db, user, args) {
    requireWrite(user); requireNav(user, 'transfers');
    const a = args || {};
    const parsed = trParseBulk(a.text);
    const rows = parsed.rows.concat(Array.isArray(a.lines) ? a.lines
      .map(l => ({ imei: String((l && l.imei) || '').trim(), toName: String((l && l.toName) || '').trim() }))
      .filter(l => l.imei && l.toName) : []);
    if (parsed.bad.length) {
      bad('Mistari ' + parsed.bad.length + ' haisomeki (IMEI kisha jina, mstari mmoja kwa simu): '
        + parsed.bad.slice(0, 5).map(b => '#' + b.line + ' "' + b.text + '"').join(', ')
        + (parsed.bad.length > 5 ? ' …' : '') + '. Hakuna kilichotumwa. / ' + parsed.bad.length
        + ' line(s) could not be read (IMEI then name, one line per phone): '
        + parsed.bad.slice(0, 5).map(b => '#' + b.line).join(', ') + '. Nothing was sent.');
    }
    if (!rows.length) bad('Bandika orodha: IMEI kisha jina la anayepokea, mstari mmoja kwa simu. / Paste a list: IMEI then the receiver\'s name, one line per phone.');
    if (rows.length > 500) bad('Simu nyingi mno kwa mara moja (kikomo 500). Gawa orodha. / Too many at once — 500 max. Split the list.');

    /* One serial, one receiver. The same IMEI under two names is a question, not an order. */
    const seenTo = new Map();
    const twice = [];
    for (const r of rows) {
      const had = seenTo.get(r.imei);
      if (had && nameKey(had) !== nameKey(r.toName)) twice.push(r.imei);
      else seenTo.set(r.imei, r.toName);
    }
    if (twice.length) bad('IMEI hizi zimeandikwa kwa wapokeaji wawili tofauti: ' + [...new Set(twice)].slice(0, 5).join(', ')
      + '. Hakuna kilichotumwa. / These IMEIs are listed under two different receivers: '
      + [...new Set(twice)].slice(0, 5).join(', ') + '. Nothing was sent.');

    const groups = new Map();
    for (const r of rows) {
      const k = nameKey(r.toName);
      if (!groups.has(k)) groups.set(k, { toName: r.toName, imeis: [] });
      const g = groups.get(k);
      if (!g.imeis.includes(r.imei)) g.imeis.push(r.imei);
    }
    const shared = { item: a.item, price: a.price, note: a.note, signature: a.signature };

    /* THREE READS SHARED ACROSS EVERY GROUP, instead of each group's dry run AND its real
       write separately re-fetching all three -- a fifteen-receiver paste used to cost fifteen
       transferParties reads, fifteen unconditional hoop_agents reads and thirty locateStock
       sweeps for exactly the same three answers every time.
       -----------------------------------------------------------------------------------
       transferParties: once, for every group.
       hoop_agents (the hierarchy rule): once, and only if some group's sender+receiver pair
         could plausibly BOTH be field agents by their access-code role alone -- the cheap
         check transferCreate itself now does per group (see there); if nothing here even
         looks like two agents, hoop_agents is never read at all.
       locateStock: once per PHASE across every group's IMEIs combined, not once per group --
         one sweep for the whole dry-run pass, and a SECOND, FRESH sweep for the real writes,
         because the possession check right before stock actually moves has to read NOW, not
         whatever the dry run saw a moment (and, for group fourteen, several writes) ago. */
    const parties = await transferParties(db);
    const signedInRole = roleWord(user);
    const needsHierarchy = signedInRole === 'AGENT'
      && [...groups.values()].some(g => { const p = parties.get(nameKey(g.toName)); return p && K(p.role) === 'AGENT'; });
    let agents = null;
    if (needsHierarchy) {
      agents = [];
      try { agents = await fetchAll(() => db.from('hoop_agents').select('name, role, branch, manager')); }
      catch (e) {
        if (/manager/i.test(String((e && e.message) || ''))) {
          try { agents = await fetchAll(() => db.from('hoop_agents').select('name, role, branch')); }
          catch (e2) { if (!tableMissing(e2)) throw e2; }
        } else if (!tableMissing(e)) throw e;
      }
    }
    const allImeis = [...new Set(rows.map(r => r.imei))];

    // EVERY GROUP IS CHECKED BEFORE ANY IS OPENED.
    const dryLocated = await locateStock(db, allImeis);
    const problems = [];
    for (const g of groups.values()) {
      try {
        await FNS.transferCreate(db, user, Object.assign({}, shared, { toName: g.toName, imeis: g.imeis, dryRun: true }),
          { parties, agents, located: dryLocated });
      }
      catch (e) { problems.push(g.toName + ': ' + String((e && e.message) || e).replace(/<[^>]+>/g, '')); }
    }
    if (problems.length) {
      bad('Orodha ina makosa — hakuna kilichotumwa. / The list has problems — nothing was sent. '
        + problems.slice(0, 6).join(' | ') + (problems.length > 6 ? ' | …' : ''));
    }
    // A FRESH combined read for the real sweep: stock can move between the dry run and here
    // (another desk, another tab), and the possession check on the actual write must see it.
    const realLocated = await locateStock(db, allImeis);
    const created = [];
    for (const g of groups.values()) {
      const r = await FNS.transferCreate(db, user, Object.assign({}, shared, { toName: g.toName, imeis: g.imeis }),
        { parties, agents, located: realLocated });
      created.push({ toName: g.toName, id: r.id, ref: r.ref, count: g.imeis.length, unknown: r.unknown || 0 });
    }
    return { ok: true, documents: created.length, serials: rows.length, created };
  },

  /** ACCEPT -- the receiver's own signature. The move is written BEFORE the document is
      marked accepted, so a write that fails halfway leaves a document still waiting (and a
      retry that simply sets the same holders again) rather than a document that says
      "accepted" over stock that never moved.

      ON AN ORDINARY DOCUMENT this is always the last signature and always moves the stock,
      exactly as before. ON A THREE-WAY DOCUMENT (Sipho filing between two named RSMs, see
      transferCreate) it is the source RSM's OWN approval -- transferSign, the same "sign
      later" a normal sender already has -- that must also be in before anything moves; if it
      is not there yet, this call records the receiver's signature and waits, and whichever
      of the two signs SECOND is the one that actually calls trMoveStock.
      Budget: 1 keyed transfers read (trOne) + a THREE-WAY document still waiting on the
      source RSM: 1 update, done. Otherwise: trMoveStock (1 keyed transfer_items read + 1
      bounded locateStock sweep + up to 2 `.in()` updates, devices/old_stock + a
      device_events insert) + 1-2 transfers updates (the flow-column fallback). */
  async transferAccept(db, user, args) {
    requireWrite(user); requireNav(user, 'transfers');
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!id) bad('Weka ID ya uhamisho. / A transfer id is required.');
    const sig = String(a.signature || '');
    trCheckSig(sig);
    const t = await trOne(db, id);
    if (!sameName(t.to_name, user.name)) refuse403('Uhamisho huu haukutumwa kwako; mpokeaji anakubali kwa msimbo wake mwenyewe. / This transfer was not sent to you; the receiver accepts under their own code.');
    const status = trStatusOf(t);
    if (status !== 'sent') bad(status === 'accepted'
      ? 'Uhamisho huu tayari umekubaliwa. / This transfer has already been accepted.'
      : 'Uhamisho huu ulikataliwa. / This transfer was declined.');
    if (t.receiver_signed_by) bad('Tayari kimesainiwa na ' + t.receiver_signed_by + '. / Already signed, by ' + t.receiver_signed_by + '.');

    const threeWay = !!t.three_way;
    const stillWaitingOnSource = threeWay && !t.sender_signed_by;
    if (stillWaitingOnSource) {
      // Your signature is recorded; the stock does not move until the source RSM approves too.
      const at = new Date().toISOString();
      const { error } = await db.from('transfers')
        .update({ receiver_signature: sig, receiver_signed_by: String(user.name), receiver_signed_at: at, updated_at: at })
        .eq('id', id);
      if (error) throw new Error(error.message);
      return { ok: true, id, moved: 0, pending: true, waitingOn: t.from_name,
        note: 'Umesaini. Bado inasubiri idhini ya ' + t.from_name + ' kabla stoo haijahamishwa. '
          + '/ Signed. Still waiting on ' + t.from_name + '\'s approval before the stock moves.' };
    }
    const move = await trMoveStock(db, t, user.name, roleWord(user));
    const upd = { receiver_signature: sig, receiver_signed_by: String(user.name), receiver_signed_at: move.at,
      status: 'accepted', accepted_at: move.at, accepted_by: user.name, moved: move.moved, updated_at: move.at };
    let res = await db.from('transfers').update(upd).eq('id', id);
    if (res.error && TR_FLOW_RX.test(String(res.error.message || ''))) {
      const { status: s_, accepted_at, accepted_by, moved: m_, ...base } = upd;
      res = await db.from('transfers').update(base).eq('id', id);
    }
    if (res.error) throw new Error(res.error.message);
    return { ok: true, id, moved: move.moved, holder: move.holder, devices: move.devices, oldStock: move.oldStock, unknown: move.unknown };
  },

  /** DECLINE -- somebody says no, in words. Nothing moves.

      ON AN ORDINARY DOCUMENT only the receiver may decline (the same rule as ever: only the
      two parties can sign, accept or decline). ON A THREE-WAY DOCUMENT two more people are
      real parties to it and may say no just as validly: the SOURCE RSM (asked to give up
      stock they never offered) and the DESK that filed it. */
  async transferDecline(db, user, args) {
    requireWrite(user); requireNav(user, 'transfers');
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!id) bad('Weka ID ya uhamisho. / A transfer id is required.');
    const reason = String(a.reason || '').trim();
    if (!reason) bad('Andika sababu ya kukataa. / A reason is required to decline.');
    const t = await trOne(db, id);
    const threeWay = !!t.three_way;
    const canDecline = sameName(t.to_name, user.name)
      || (threeWay && sameName(t.from_name, user.name))
      || (threeWay && isStoreDesk(user));
    if (!canDecline) refuse403('Uhamisho huu haukutumwa kwako. / This transfer was not sent to you.');
    const status = trStatusOf(t);
    if (status !== 'sent') bad(status === 'accepted'
      ? 'Uhamisho huu tayari umekubaliwa; hauwezi kukataliwa sasa. / Already accepted; it cannot be declined now.'
      : 'Uhamisho huu tayari umekataliwa. / Already declined.');
    const at = new Date().toISOString();
    const { error } = await db.from('transfers')
      .update({ status: 'declined', declined_at: at, declined_by: user.name, decline_reason: reason.slice(0, 400), updated_at: at })
      .eq('id', id);
    if (error) {
      if (TR_FLOW_RX.test(String(error.message || ''))) bad('Endesha <b>' + TR_FLOW_FILE + '</b> kwanza. / Run '
        + TR_FLOW_FILE + ' first — declining needs the status column it adds.');
      throw new Error(error.message);
    }
    /* THE THREE FIELDS THE DRAWER NEEDS TO REDRAW ITSELF, already computed two lines up as
       at/user.name/reason -- riding back on the write instead of leaving the client to fetch
       the whole document again (transferGet) just to learn the outcome of the write it made. */
    return { ok: true, id, declinedAt: at, declinedBy: user.name, reason: reason.slice(0, 400) };
  },

  /** The SENDER's own signature, once -- for a document sent without signing. The receiver
      never signs here: their signature IS the acceptance (transferAccept).

      ON AN ORDINARY DOCUMENT the sender always signed at Send (transferCreate) before the
      receiver could ever see it, so this is only ever reached on a document that was
      deliberately sent unsigned, and it never moves anything -- accepting is still the write
      that does that.

      ON A THREE-WAY DOCUMENT (see transferCreate) the sender IS the source RSM, who was never
      the one who filed it and so has never signed yet -- this IS how they approve. If the
      receiver has ALREADY accepted and was left waiting only on this approval (transferAccept
      recorded their signature but held the move), THIS signature is the one that actually
      moves the stock -- the same trMoveStock transferAccept itself calls, so it makes no
      difference which of the two lands second.
      Budget: 1 keyed transfers read (trOne) + 1 update (the ordinary case, or the three-way
      case not yet completing). The completing three-way signature adds trMoveStock's own
      cost (see transferAccept) + 1 more transfers update. */
  async transferSign(db, user, args) {
    requireWrite(user); requireNav(user, 'transfers');
    const a = args || {};
    const id = String(a.id || '').trim();
    const role = String(a.role || 'sender').trim();
    if (!id) bad('Weka ID ya uhamisho. / A transfer id is required.');
    if (role !== 'sender') bad('Mpokeaji anasaini kwa kukubali kwenye dirisha la Pokea. / The receiver signs by accepting it in Receive.');
    const sig = String(a.signature || '');
    trCheckSig(sig);
    const t = await trOne(db, id);
    if (!sameName(t.from_name, user.name)) refuse403('Uhamisho huu si wako kusaini; mtoaji anasaini kwa msimbo wake mwenyewe. / This transfer is not yours to sign; the sender signs under their own code.');
    const status = trStatusOf(t);
    if (status !== 'sent') bad(status === 'accepted'
      ? 'Uhamisho huu tayari umekubaliwa. / This transfer has already been accepted.'
      : 'Uhamisho huu ulikataliwa. / This transfer was declined.');
    if (t.sender_signed_by) bad('Tayari kimesainiwa na ' + t.sender_signed_by + '. / Already signed, by ' + t.sender_signed_by + '.');

    const readyToMove = !!t.three_way && !!t.receiver_signed_by;
    if (!readyToMove) {
      const at = new Date().toISOString();
      const { error } = await db.from('transfers')
        .update({ sender_signature: sig, sender_signed_by: String(user.name), sender_signed_at: at, updated_at: at })
        .eq('id', id);
      if (error) throw new Error(error.message);
      return { ok: true, id, role, signedBy: String(user.name), moved: 0 };
    }
    const move = await trMoveStock(db, t, user.name, '');
    /* accepted_by stays the RECEIVER's own name -- theirs was the acceptance, recorded earlier
       by transferAccept; this signature is what FINISHES it, not what accepted it. */
    const upd = { sender_signature: sig, sender_signed_by: String(user.name), sender_signed_at: move.at,
      status: 'accepted', accepted_at: move.at, accepted_by: t.receiver_signed_by || String(user.name),
      moved: move.moved, updated_at: move.at };
    const { error } = await db.from('transfers').update(upd).eq('id', id);
    if (error) throw new Error(error.message);
    return { ok: true, id, role, signedBy: String(user.name), moved: move.moved, holder: move.holder };
  },

  /** REVERSE ONE SIGNATURE -- the desk only. "Some signatories on transfers are not okay" --
      the wrong name got recorded, or the wrong person signed -- and Sipho needs to clear
      exactly that one party's signature so the right person can sign again, without touching
      the OTHER party's, which is still good. Deliberately narrower than a full undo: only
      sender or receiver, never the desk's own (see TR_SIG_ROLES).

      A document a reversal touches always ends up back at status:'sent', whatever it had
      settled into. A document is not honestly "accepted" once one of the signatures that made
      it so is gone, and it is not honestly "declined" either, once the party whose refusal
      that was is the one being corrected -- so the accepted and declined columns, and
      `moved`, are cleared right alongside the signature, the same way
      transferAccept/transferSign/transferDecline each only ever set the ones that apply to
      their own write.

      STOCK ALREADY MOVED GOES BACK, the same way it came -- BUT ONLY WHAT IS STILL WHERE THE
      FORWARD MOVE LEFT IT. A reversal can fire long after the fact, and the stock this
      document moved can have moved AGAIN since, on a separate, later, entirely valid transfer
      that has nothing to do with the one being corrected. Blindly running trMoveStock
      backwards would yank a handset away from whoever legitimately holds it now because of
      that later document -- so every serial's CURRENT holder is checked against where the
      forward move actually left it (trHolderOf) before anything moves; a serial that has
      moved on is left exactly where it is, reported back as `skipped`, never touched. A
      document still at status:'sent' never moved anything, so reversing one of its signatures
      is the column, cleared, and nothing else -- no possession check needed there.

      A PRE-FLOW-MIGRATION DOCUMENT can still be "accepted" (trStatusOf's own fallback: a
      receiver signature with no status column reads as accepted) with no to_role/from_role at
      all. trMoveStock's toRoleFallback exists for exactly the FORWARD case, where the
      ACCEPTING user's own role stands in -- there is no such user here, so the SENDER's role
      is instead looked up fresh off transferParties, the same register every ordinary Send
      already resolves a typed sender against, rather than silently guessing wrong (the fix
      for a real gap: trHolderOf(undefined, name, undefined) used to default to the literal
      account name instead of the desk's own SUPER AGENT node).

      THE SECOND WRITE CANNOT BE LEFT HALF DONE. If stock already moved back but the transfers
      row then fails to update (a migration missing a column this write needs), the register
      and the document would disagree -- so this cascades through the SAME degraded-migration
      fallbacks transferAccept/transferDecline already have (TR_FLOW_RX), not just the new
      reversal columns' own (TR_REVERSAL_RX), before ever surfacing an error.

      THE REASON IS KEPT ON THE ROW -- reversed_role/by/at/reversal_reason, the same idea as
      decline_reason, so the card itself carries the correction, not only audit_log.
      reversal_count is bumped every time; only the latest four travel live, but every one,
      past and present, is in audit_log's own before/after trail (see audit.js AUDIT_DIFF).

      Budget: 1 keyed transfers read (trOne). A document still 'sent': +1 transfers update.
      A document already 'accepted': + trMoveStock's own cost (1 keyed transfer_items read +
      1 bounded locateStock sweep + up to 2 `.in()` updates + a device_events insert, minus
      whatever `skipped` drops) + 0-1 transferParties reads (only pre-flow-migration, with no
      from_role to trust) + 1 transfers update, same shape as an ordinary acceptance, run
      backwards. */
  async transferReverseSignature(db, user, args) {
    requireWrite(user); requireNav(user, 'transfers');
    if (!isStoreDesk(user)) {
      refuse403('Kubadilisha sahihi ni kazi ya stoo pekee. / Reversing a signature is the store desk\'s job only.');
    }
    const a = args || {};
    const id = String(a.id || '').trim();
    if (!id) bad('Weka ID ya uhamisho. / A transfer id is required.');
    const role = String(a.role || '').trim();
    if (!TR_SIG_ROLES.has(role)) {
      bad('Chagua sahihi sahihi: mtoaji au mpokeaji. Sahihi ya stoo haibadiliki hapa. '
        + '/ Choose which signature: sender or receiver. The desk\'s own signature cannot be reversed here.');
    }
    const reason = String(a.reason || '').trim();
    if (!reason) bad('Andika sababu ya kubadilisha sahihi. / A reason is required to reverse a signature.');

    const t = await trOne(db, id);
    const signedByCol = role + '_signed_by', signedAtCol = role + '_signed_at', sigCol = role + '_signature';
    if (!t[signedByCol]) {
      bad('Sahihi hii bado haijawekwa -- hakuna cha kubadilisha. / That signature has not been set yet -- there is nothing to reverse.');
    }

    const fromStatus = trStatusOf(t);
    const at = new Date().toISOString();
    let moved = 0, skipped = 0;
    if (fromStatus === 'accepted') {
      let fromRoleForRestore = t.from_role;
      if (!fromRoleForRestore) {
        try {
          const parties = await transferParties(db);
          const party = parties.get(nameKey(t.from_name));
          if (party) fromRoleForRestore = party.role;
        } catch (ignored) { /* best effort -- trHolderOf still falls back to the literal name */ }
      }
      const expectHolder = trHolderOf(t.to_role, t.to_name, '');
      const back = { ...t, to_name: t.from_name, to_role: fromRoleForRestore, from_name: t.to_name };
      const restore = await trMoveStock(db, back, user.name, fromRoleForRestore, { expectHolder });
      moved = restore.moved; skipped = restore.skipped;
    }

    const fullUpd = {
      [sigCol]: null, [signedByCol]: null, [signedAtCol]: null,
      status: 'sent', updated_at: at,
      accepted_at: null, accepted_by: null, moved: null,
      declined_at: null, declined_by: null, decline_reason: null,
      reversed_role: role, reversed_by: user.name, reversed_at: at,
      reversal_reason: reason.slice(0, 400), reversal_count: (t.reversal_count || 0) + 1,
    };
    const { reversed_role, reversed_by, reversed_at, reversal_reason, reversal_count, ...withoutReversal } = fullUpd;
    const { status: s_, accepted_at, accepted_by, moved: m_, declined_at, declined_by, decline_reason,
      ...withoutFlow } = withoutReversal;

    /* TWO INDEPENDENT DEGRADATIONS, EITHER OR BOTH MISSING -- checked together on every
       attempt, not as a rigid two-step cascade, because PostgREST names only ONE missing
       column per error and there is no guarantee it is the reversal one first: a maximally
       degraded row (this migration AND the flow one both un-run) could just as easily name
       `status` on the very first try. Retrying only against TR_REVERSAL_RX in that case would
       skip straight past `withoutReversal` to `withoutFlow` without ever having tried it, and
       wrongly report the reversal trail as attempted when it was not. */
    let res = await db.from('transfers').update(fullUpd).eq('id', id);
    let landed = fullUpd;
    const failing = () => res.error && String(res.error.message || '');
    if (failing() && (TR_REVERSAL_RX.test(failing()) || TR_FLOW_RX.test(failing()))) {
      landed = withoutReversal;
      res = await db.from('transfers').update(withoutReversal).eq('id', id);
    }
    if (failing() && TR_FLOW_RX.test(failing())) {
      // Rare, and only reachable at all on a document that reached "accepted" WITHOUT the flow
      // migration (trStatusOf's own fallback) -- the signature itself still clears; reopening
      // it explicitly cannot, because there is no status column here to reopen it INTO. It
      // reads 'sent' again regardless, the same fallback way it read 'accepted' in the first
      // place, once receiver_signed_by (or sender_signed_by, for the source RSM's own
      // approval) is the column actually gone.
      landed = withoutFlow;
      res = await db.from('transfers').update(withoutFlow).eq('id', id);
    }
    if (res.error) throw new Error(res.error.message);
    const loggedOnDocument = landed === fullUpd, reopened = landed !== withoutFlow;

    const note = !loggedOnDocument
      ? 'Sahihi imebadilishwa. Endesha <b>' + TR_REVERSAL_FILE + '</b> ili sababu ionekane kwenye hati. '
        + '/ Signature reversed. Run <b>' + TR_REVERSAL_FILE + '</b> for the reason to show on the document.'
      : skipped
        ? 'Simu ' + skipped + ' hazikurejeshwa -- tayari zimehama kwenye hati nyingine. Angalia hati zao. '
          + '/ ' + skipped + ' handset(s) were not sent back -- they have since moved on under a different document. Check those documents.'
        : null;
    return { ok: true, id, role, fromStatus, restored: moved, skipped, reversedBy: user.name, reversedAt: at,
      reason: reason.slice(0, 400), loggedOnDocument, reopened, note };
  },
};

export const _FNS = FNS;   // tests only -- the fns run against the fake db

export default withApi(async (req) => {
  if (req.method !== 'POST') { const e = new Error('Method not allowed'); e.status = 405; throw e; }
  const { code, fn, args } = req.body || {};
  /* THE DOOR IS WATCHED (IT SOP D). audited() below records what somebody did once they were
     inside; it runs after this line, so until signin.js there was NO record of anybody turned
     away -- a night of guessing left an empty log. noteSignin can never throw and can never
     delay a sign-in by more than one small write; see its header. */
  let user;
  try {
    user = await gatedUser(code);
  } catch (e) {
    await noteSignin(supabase, { door: 'portal', ok: false, outcome: outcomeOf(e), code,
      who: e && e.who, detail: e && e.message, ip: ipOf(req), ua: uaOf(req) });
    throw e;
  }
  /* Once per code per day, not once per request -- see rule 3 in signin.js. */
  await noteSignin(supabase, { door: 'portal', ok: true, code,
    who: { name: user.name, role: user.role }, ip: ipOf(req), ua: uaOf(req) });
  /* OWN PROPERTIES ONLY. FNS is an object literal, so it inherits from Object.prototype, and
     `FNS['constructor']`, `FNS['toString']`, `FNS['valueOf']` and their friends are all truthy.
     Every one of them sailed past this guard's 400 and got CALLED with (supabase, user, args) --
     which means past requireNav, past requireWrite, and past the audit log, the three things
     every real handler is wrapped in. `constructor` evaluated Object(supabase) and returned the
     database client itself; it only failed to reach the caller because that object happens to
     hold a circular reference and JSON.stringify threw. A 500 by luck is not a boundary. */
  const h = Object.prototype.hasOwnProperty.call(FNS, fn) ? FNS[fn] : null;
  if (typeof h !== 'function') { const e = new Error('Unknown portal fn: ' + fn); e.status = 400; throw e; }
  /* WHERE THE CALL CAME FROM travels with it. The dispatcher is the only place that still
     holds the request, and the audit row is written three frames down -- so it is passed
     rather than reached for, which is also what keeps audited() testable without a req. */
  return audited(supabase, user, fn, args, () => h(supabase, user, args),
    { ip: ipOf(req), ua: uaOf(req) });
});
