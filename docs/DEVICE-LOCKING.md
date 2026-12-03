# Locking HOOP's phones

> "the stock is too large and hoop agents are stealing stock thats why the stock needs to be
> pre-locked before unboxing — or unbox if it becomes a must"

This is the whole feature written down in one place: what actually locks a phone, what the
server knows, what the station has to do, and — the part worth reading twice — what this
cannot do.

---

## The thing to understand first

**You cannot lock a phone by IMEI.** Not with this system, and not with any of the services
that advertise it that way.

An IMEI is a serial number. It identifies a handset; it grants nobody any power over one.
There is no remote command in the GSM network, and none at Samsung or Tecno or Itel, that
takes an IMEI and locks the phone it belongs to. When SMF, Datacultr, Zyntro or LimaxPay say
"lock by IMEI", what they mean is: *their app is already installed on that phone, and the
IMEI is how their dashboard addresses it.* The IMEI is the address on the envelope, never the
hand that closes the door.

So the answer to "do those companies need us to unbox?" is **yes, exactly as we do.** Their
app has to reach the handset before anything can be locked, and the only ways an app becomes
unremovable are performed with the phone in your hands. The one route that skips unboxing is
Android zero-touch (or Samsung Knox Mobile Enrolment), where the *seller* registers the
device to you before it ever ships — and that requires buying through an authorised
distributor. HOOP buys "from random sellers chasing profit", so that door is closed. Nobody
can sell us a way around it; the unboxing is the price of the mechanism, for us and for them.

**What actually locks the phone is Device Owner.** An app made Device Owner can pin the
screen with no way out, block factory reset and safe boot, and refuse to be uninstalled.
That status can only be granted on a phone with no accounts on it — fresh from the box, or
fresh from a factory reset — which is precisely why the boxes have to be opened.

---

## The two halves

| | Where it lives | What it does |
|---|---|---|
| **Registry** | `api/portal.js`, `devices` table | who is enrolled, what state each phone is *meant* to be in |
| **Handset** | `android/lock/`, `/api/device` | draws the lock screen, reports in, asks what it should be doing |

They are joined by **IMEI** in the register — because that is the one identifier Sipho's
stock report, the Watu register, the sales book and the officers' deck already share, so a
device row joins to everything we know with no new plumbing.

But the handset is **not** identified by IMEI. It carries a **token**, minted once at
enrolment and written into that one phone. Three ordinary reasons the IMEI could not do that
job: from Android 10 a normal app is refused it outright; a dual-SIM phone has *two* and
which one Sipho wrote down is a coin toss; and the getter changed shape across the Android
versions this stock spans. An honest phone reading the wrong slot would have looked exactly
like an attack. The token cannot be wrong about which row it speaks for.

### Ordered is not confirmed

`state` is what the office decided. `reported` is what the phone last said about itself.
A phone told to lock that has not checked in is **pending** — not locked, and not a failure.
The register sorts worst-first and counts pending locks separately, because a screen that
blurs those two cannot be trusted to chase anything.

---

## What the station does

Every phone gets three things: enrolled on the register, made Device Owner, handed its token.

### Sipho's card — the whole loop, per phone

1. **Portal → Devices → + Sajili simu.** Paste the day's IMEIs (up to 500 at once). Copy the
   token list it shows — it shows each token **once**.
2. **On the handset:** skip every account in the setup wizard → Settings → About phone →
   Software information → tap **Build number** 7× → back → Developer options → **USB
   debugging** on → plug in the cable → accept **Allow USB debugging** on the phone.
3. **On the laptop:** `scripts\lock-bench.bat` on Windows (or the three commands below for
   one phone). Takes about ten seconds per handset.
4. **Watch it appear** on Devices while the box is still open. If it does not, provisioning
   did not take — fix it now, not after it has been reboxed.

### A hub full of phones — one command for all of them

Needs `db/migrations/RUN-ME-2026-08-31-enrol-batch.sql`, and lock app **1.10.1 or newer** on
the handsets (the command installs it, so this only matters if `/HOOPLOAN-Lock.apk` is stale).

1. Paste **all** the IMEIs into Sajili simu, as usual.
2. Plug every handset into the hub. Accept **Allow USB debugging** on each screen — a phone
   still showing `unauthorized` in `adb devices` is skipped, not half-provisioned.
3. **Open `cmd`.** Not PowerShell — Windows Terminal opens PowerShell by default and this is
   cmd syntax; there it dies on a parse error that explains nothing. Type `cmd`, press enter.
4. Copy the **hub command** and paste it once. It installs, takes ownership, and enrols every
   connected phone.
5. Watch them appear on Devices.

**Why the order you plug them in cannot matter.** The hub command carries a *batch*, not a
token — the same string for every phone, which is what makes it safe to send to all of them.
Each handset then reads its own IMEI and asks the office which token is *its* one. A token is
minted per IMEI, so a command that carried one could only ever be run against one phone; a
batch can be run against all of them.

**It fails closed.** A handset whose IMEI is not in the batch, or that cannot read its IMEI, or
that cannot reach the office, gets **no token at all** and stays off the register. It is never
given a fallback identity. Enrol it on its own with its per-phone command — every row in the
list has its own Copy button.

**The phones need working Wi-Fi**, because each one calls home to claim. USB debugging alone is
not enough — a cable gives the handset no network of its own.

A phone that cannot reach the office answers **`result=5`** with
**`CANNOT REACH THE OFFICE from this handset after waiting 30s`**, and the `UnknownHostException`
in the message is the proof: it never got as far as us. That is the safe failure — nothing is
written — not a broken handset. Re-run once the network is back.

It does **not** say `NOT IN THIS BATCH`. This page used to claim it did, and that cost a bench
session: the operator went looking for a bad paste and a stale batch while the actual problem was
the network. The claim tells its three failures apart on purpose, so read which one you got:

| What it says | What is actually wrong |
|---|---|
| `CANNOT REACH THE OFFICE` | this handset has no wifi or data |
| `THE OFFICE REFUSED THIS PHONE (HTTP 403)` | its IMEI is not in that batch, or the batch is over a day old |
| `CANNOT READ THIS PHONE'S IMEI` | the handset cannot name itself; the batch is not the problem |

**The batch expires after a day.** It is a bearer secret for the length of a bench session:
whoever holds it, plus an IMEI that is in it, can obtain that device's token. Enrolling the
same phones again issues a fresh batch, so an older command from scrollback will refuse them —
copy the current one.

> **Never paste several per-phone commands as a block.** cmd runs them line by line against
> whatever single handset is plugged in: the first line enrols it, the rest are refused, and
> that phone ends up holding the *first* row's identity. The multi-phone screen no longer
> offers a button that does this, but a block assembled by hand would still do it.
5. **Funga → wait for CONFIRMED**, not pending. Only then power off and box it.

Steps 1, 3, 4 and 5 are near-instant. **Step 2 is the day**: two to three minutes of tapping
per phone that no script can reach, which at 200 phones is about ten hours of one person's
time. The only ways to spend less are to run phones in parallel on a powered USB hub — the
bench script is built for exactly that — or to buy through a Knox-participating reseller, the
one route where a handset provisions itself at first boot with nobody touching it.

#### The window that sits for an hour

> "the cmd stucks for even an hour + to complete : stucking on ... Performing Streamed
> Install / Success"

**The one hour-scale wait anywhere in the line is Play Protect's, and it fits the report to
the minute.** On a phone with Google services and *Verify apps over USB* on — the default —
the first `adb install` hands the package to Play Protect, which puts a consent dialog on the
handset's screen and asks the platform to extend the install's verification timeout — capped
by the platform at **sixty minutes** — while it waits for a tap. On a bench the screen is off
and nobody is looking, so nobody taps; at the hour the answer Play Protect registered for that
case applies — for this app, on these phones, allow — and the install prints `Success` as if
nothing had happened. Eight phones on a hub, one after the other, is a working day. It is the
same dialog that "asked b/se app is dangerous continue anyway" the first time anyone saw it.
The stamps below will confirm it on the next run: an hour under `1/3 install` with no
`Success` under it.

**The command now switches that check off before it installs**, on the handset, for USB
installs only (`settings put global verifier_verify_adb_installs 0`). Play Store installs are
scanned exactly as before. The check could also have refused the install outright
(`INSTALL_FAILED_VERIFICATION_FAILURE` is its other answer); switching it off removes both
the hour and that. It is set and not restored, and a released phone keeps it off: nothing
inside the app can write it back, and it only ever applied to a future USB sideload — the lock
app is the only thing ever sideloaded onto these phones, and the handset is about to become
Device Owner. A phone under an "ensure verify apps" policy (an OEM or MDM restriction this
fleet does not set) refuses the write **silently** and verifies anyway: a window still sitting
in `1/3 install` after this change means that policy, and the cure is the old one — look at
the phone's screen and tap the dialog. The same cure applies to a command copied **before**
this change.

**Each step now prints its name and the clock before it runs**, so a window that sits says
which step and since when:

```
[R58M123ABC] 1/3 install
10:32 AM
Performing Streamed Install
Success
[R58M123ABC] 2/3 owner
10:33 AM
Success: Device owner set to package com.samaritantechs.hooploanlock/.LockAdmin
[R58M123ABC] 3/3 enrol
10:33 AM
Broadcast completed: result=1, data="ENROLLED - reporting in now; ..."
```

A window that sits is sitting in the **last step printed**. What each step can and cannot do:

- **`1/3 install` with no `Success` under it** — the phone's screen: Play Protect, as above.
  Nothing else holds an install. A phone that is `unauthorized` or `offline` fails the step
  at once with an error line rather than waiting, and Samsung's Auto Blocker (One UI 6 and
  later) refuses an install instantly rather than holding it.
- **`2/3 owner`** — `set-device-owner` answers at once, success or refusal. It never waits.
- **`3/3 enrol`** — the only wait the app itself has. The claim stops starting attempts at
  30 s and one attempt is capped at 24 s, so it answers within about a minute and always with
  a message: a phone with no Wi-Fi says `result=5 CANNOT REACH THE OFFICE` and how long it
  waited. Android's own 60 s broadcast limit is not reached by design (a test holds the sum
  under 60); if a handset ever did reach it, Android kills the receiver's process, nothing is
  written, and the window prints `Broadcast completed: result=0` with no `data=` — the same
  line a command missing `--include-stopped-packages` prints. Re-running is safe either way.
- **No step printed, or the window dead to everything** — adb or Windows, not the phone.
  Open a second `cmd` and run `adb devices`. If *that* also sits, the adb server is wedged —
  usually another copy of adb on the laptop (Samsung Smart Switch, Android Studio, a vendor
  PC suite) restarting the server under it: `adb kill-server`, replug the hub, then run
  `adb devices` on its own **until every phone shows `device`**, and only then paste again.
  Phones that already finished are re-armed, not re-identified, so re-running is safe.
- **The prompt came straight back, with only `[hub] tayari / done`** — adb listed no phone,
  so the walk had nothing to do. The command says what it did with every row `adb devices`
  gave it: a phone that is `device` gets its three stamped steps; one that is `unauthorized`
  or `offline` prints `[serial] unauthorized - imerukwa / skipped` and nothing else; and
  `done` closes the walk. So a bare `done` means an empty list. That happens right after a
  replug: Windows is still enumerating the phones one by one and adb lists them as they
  arrive (a freshly started adb server waits, up to three seconds, for its first USB scan
  before it acknowledges the command that started it, so a fresh server does not lie — a
  half-plugged hub does). Run `adb devices` on its own until every phone shows `device`, then
  paste again.
- **`cannot connect to daemon at tcp:5037 ... actively refused it. (10061)`** — printed by
  `adb kill-server` when there is no server left to kill (typed twice, say). Not an error:
  10061 means nothing is listening on that port, and the next adb command starts a server
  itself. A server that genuinely fails to start says `* failed to start daemon` instead —
  usually an antivirus holding adb.exe; close it and try again. A second adb of another
  version on the laptop (Smart Switch, a vendor PC suite) shows up differently: as the server
  being killed and restarted under you on every command.
- **The classic black cmd window only** (Win+R → `cmd`, or Windows 10; not a `cmd` typed into
  a Windows Terminal tab): if its title starts with **`Select`**, press **Esc**. Clicking or
  dragging in that window selects text, and a window with a selection in it stops every
  program that writes to it until the selection is cleared — including when someone selects
  the text to copy it for a message. Ctrl+S and the Pause key do the same with nothing in the
  title; any key resumes. Windows Terminal never pauses a program this way.

#### When the hub command needs re-running, and you'd rather it ran itself

The hub command answers three ways that all just mean "run it again": accounts blocking
ownership (`result=3`), a phone that has not reached the office yet (`result=5`), and the
genuine success you're waiting for (`result=1`). `scripts\lock-hub-auto.bat` reads the answer
instead of a person reading it:

```
scripts\lock-hub-auto.bat <the batch id from the hub command>
```

It fetches the current lock app from the server itself at the start of every run — nothing to
download first, never a file from Downloads (see *Why it no longer looks in Downloads* below:
a fixed Downloads name goes on installing the oldest build on the laptop). Every file it writes
to `%TEMP%` (the app, the device list, each round's output) carries a name of that run's own,
so two windows running it at once never share one, and it removes them when the run ends. A
window that is closed or interrupted mid-run leaves its files behind, about 2 MB; they are
`HOOPLOAN-Lock-run…` and `hoop-hub-run…` in `%TEMP%` and are safe to delete once that window is
gone. It also switches Play Protect's USB-install check off on each phone before the install,
exactly as the pasted hub line does.

**It only ends green on evidence, phone by phone.** Each phone on the cable is walked on its own
and judged on its own output: it counts as enrolled only if *its* `am broadcast` printed
`result=1` after an install that did not fail. One phone answering `result=1` never vouches for
another. The run also remembers *who* it has seen, by serial number — not how many — so exit `0`
needs every serial listed in any round to have answered `result=1`, no row skipped as not ready
in the last round, and no phone of the last round without an answer. Each of these used to fall
through to "every result line above should read result=1", because the script only recognised
*named* failures (`result=2`, `3`, `5`):

- A phone whose install failed has no app, so `set-device-owner` throws and `am broadcast`
  prints a bare **`result=0`** — the receiver never ran. It looks like success. That phone has no
  `result=1`, is counted as failed, and the run exits `1` and says so.
- A phone whose install failed but which already held an **older** lock app can still answer
  `result=1`, because the old receiver runs. That is not the build this run meant to put on it,
  so it counts as failed and the screen says why. A failed install is read from adb's own exit
  code and from its text, because neither alone is enough: some failures (the download gone
  from `%TEMP%`, a cable that flaps for one command) print neither `INSTALL_…` nor "failed to
  install". The one install failure that is fine is a newer app already on the phone
  (`INSTALL_FAILED_VERSION_DOWNGRADE`, the note the script prints when a lock release is
  mid-way).
- A cable that drops after the walk starts leaves that phone with no result line at all. It is
  counted as failed the same way, even if the phone next to it answered `result=1`.
- A row that is not `device` — `unauthorized`, `offline`, `authorizing`, `recovery`, `no
  permissions`, anything adb lists — is printed as `NOT READY, skipped` with the state adb gave
  it each round. The others still finish, but the exit is `1`, because that phone is not
  enrolled. No row is skipped by position: the `List of devices attached` header and adb's own
  `* daemon` and `adb server …` lines are recognised by name, and the server is started once
  before the first look so that its start-up chatter is spent first.
- A phone that was on the hub in an earlier round and never answered `result=1` is named by
  serial at the end and the run exits `1`. That includes a failed phone pulled out and replaced
  by a new one: the count of phones does not change, the serial does. A phone that *did* finish
  and was then unplugged to be boxed is fine.
- A round in which no phone was walked (the last one dropped between the readiness check and
  the walk) says "nothing was enrolled" and exits `2` — or exits `1` with a reminder to confirm
  on Devices if an earlier round of the same run had already reached phones.

Every reason that applies is printed before the exit, so none is hidden behind another. The green
text is printed only on the one path that exits `0`.

Exit codes: `0` every phone seen answered `result=1`, none was skipped, none went missing; `1`
stopped, read the screen (mismatch, still not owner, rounds used up, a phone without `result=1`,
a skipped phone, one that went missing, or no phone left after an earlier round reached some);
`2` nothing was done to any phone (no batch given, the download failed, no phone ready at the
first look).

`result=3` clears are tracked **per phone**: a phone that was waiting on its USB-debugging dialog
during the clearing pass, or was plugged in after it, or dropped off the cable just before it, is
cleared on the next round rather than blamed for "still not owner after clearing". A phone is
recorded as cleared only if it answered at the moment of clearing.

`result=3` → it clears the accounts that usually cause it (Meet/Duo, Outlook, OneDrive) on
every phone still on the cable, then runs the whole hub again. `result=5` → nothing local to
fix, so it waits a moment and runs the whole hub again. Re-running phones that already
succeeded is safe, not wasted effort: a batch hands an already-enrolled phone back its own
token, which `EnrolReceiver` treats as re-arming, not a new identity — that is what lets the
script retry everything on the cable each round rather than choosing which phones to re-run.
(It tracks who has finished only to judge the end of the run, never to decide whom to walk.)

**Two things it will not do, on purpose**, because retrying cannot fix either: a `result=2`
**token mismatch** stops the script outright — that phone already holds a *different* token and
needs `-e current`, one phone at a time (below); and a genuine signed-in Google account stops
it after one round of clearing — that needs Settings on the handset, or a factory reset
skipping sign-in, and no `adb` command does either. Both print the same guidance you'd get
doing this by hand, and the script never hides the raw output above it.

#### Where the time goes at the bench, and what is deliberately not done about it

> "the time is now at least but still not instant"

Once Play Protect's hour was gone, the stamped output from the bench showed two phones' whole
install → owner → enrol chains inside the same clock minute. So it is seconds per phone now, and
what is left is mostly the phone doing real work. A study of the whole path (Windows and adb,
Android, the lock app's claim, the server) produced the table below. **These are estimates
read from the code and from Android's source, not stopwatch numbers**; the stamps are
minute-grained (`time /t`) and cannot resolve seconds.

| Step | Typical | Slow | Notes |
|---|---|---|---|
| Fetch the APK (first phone of a build only) | 2–8 s | 30–55 s | 2 MB over the laptop's link; cached under the build number after that |
| First adb command of the session | 0.3–1 s | 3 s | the server waits up to three seconds for its first USB scan |
| `1/3 install` | 2–5 s | 7–12 s | **the largest on-phone cost is install-time dexopt of a 5 MB unshrunk dex**; the install itself is under two seconds |
| `2/3 owner` | 1–2 s | 3–4 s | answers at once; on Android 10/11 `dpm` starts a fresh VM per call |
| `3/3 enrol` | 2–4 s | 30–60 s | the claim's round trip to the office, plus the app hardening the phone; the slow end is a phone with no network yet |
| **Per phone** | **5–10 s** | **20–40 s** | |
| **Hub of 8, in sequence** | **1.5–2 min** | **5–6 min** | the walk is strictly one phone after another |

**To measure instead of guess**, on one phone straight after a run: `adb shell logcat -d -s
dex2oat` (prints `dex2oat took N.NNs`, the dexopt cost) and `adb shell dumpsys activity
broadcasts history` (when the enrol broadcast was queued, delivered and finished).

**What would make it faster, and why each is not done yet:**

- **Run the phones of a hub in parallel.** The biggest wall-clock win for N phones, and the
  study's own challenge pass refused it as a paste-in change. A phone that needs a tap (the
  rare one under an "ensure verify apps" policy) stops being visible, because the window that
  would have sat on it no longer exists; `start /b` hands the prompt back while the children are
  still running, which is a new success-shaped failure; and many adb clients at once all
  contend for the one adb server. If it is wanted, it has to be a script that waits for its
  children and prints one line per phone, tried on a real laptop with a hub first.
- **Shrink the lock app (R8).** Cuts the dexopt cost, an estimated 1–5 s per phone. Not done
  because the lock app reaches every locked phone by self-update: it needs a bench test on each
  Android version before it is served, not a change made without a phone in hand.
- **Put the office's function next to its database.** About a tenth of a second per database
  trip. It moves every function, including uploading and the call app, so the database's region
  has to be confirmed first and it ships in the evening, never during the morning collection round.
- **Skip the app's third hardening of the phone, and read the claim's settings in parallel.**
  A fraction of a second each; the second is off the operator's clock entirely.

**Known and not fixed (they need an app release, so they are written down rather than rushed):**

- *The claim's last attempt can start late.* The retry loop checks its 30-second limit after an
  attempt and then sleeps 2.5 s, so the last attempt can begin at about 32 s, and name
  resolution is not bounded by the connect timeout. On a Wi-Fi whose DNS never answers, an
  enrolment can run into Android's 60-second broadcast limit and print `Broadcast completed:
  result=0` with no data. Nothing is written; running the command again is safe. (Read from the
  code; the test that holds "30 s + 12 s + 12 s under 60" does not count the sleep or the lookup.)
- *A server error reads as a refusal.* Any non-200 answer from the office, including a 502, 504
  or 429, is shown as "THE OFFICE REFUSED THIS PHONE … paste the IMEIs again", and is not retried.
  Only a 403 is a real refusal. (Read from the code.)
- *A hand-edited batch id* that is not valid input for the database shows as "refused (HTTP
  500)". Not reachable from the portal's own command, which always writes a valid one.

### 1. Enrol (portal, before you touch the phones)

Devices → **+ Sajili simu**, paste the IMEIs from Sipho's report. Model and holder fill in
from the newest stock count. The screen then shows **one token per phone, once** — copy that
list; it is what you are about to write into the handsets. (A wiped phone's token can be read
back later, one at a time, with the **Token** button. That read is audited.)

### 2. Make it Device Owner

The phone must have **no Google account and no screen lock** — straight out of the box, or
straight after Settings → Reset. Either route works:

**With a laptop and a cable** (recommended at HOOP's scale — a bench already covered in
phones, and unlike a QR it gives you an error you can read):

**THE BENCH RUNS WINDOWS, so these are written for `cmd.exe`, one line each.** That is not
fussiness — the earlier version of this block was wrapped with `\` for readability and cost a
real session:

- `\` is a **bash** line continuation. In `cmd.exe` it is not a continuation at all, so the
  first line runs on its own, truncated, and the rest arrive as separate broken commands.
  (`^` is cmd's continuation. Simpler still: don't wrap.)
- `public/HOOPLOAN-Lock.apk` is a path inside this repo, which the station does not have.

### Do not type the token. Ever.

**Devices → the phone's row → Token** hands you the finished command with that handset's real
token already in it. Copy, paste, enter. There is no step where a person types or substitutes a
credential, and that is the point:

> **The placeholder that used to live here.** This page published the enrol line in a copyable
> block with `-e token PASTE_THE_TOKEN_HERE` in it, under the words *"one line, pasted once"*.
> Pasted whole, that command **does not error**. `adb install` succeeds, `set-device-owner`
> succeeds — and `harden()` blocks factory reset — and the broadcast answers
> `result=1, "ENROLLED"`, which is the very line this document tells you to look for. The
> handset ends up Device Owner holding a credential the register never minted: every beat 403s,
> so it can never be locked, unlocked or released, and it cannot be wiped either. There is no
> remote way back. This is the state that already cost one handset, to a placeholder called
> `NEW`.
>
> An earlier edit here removed the angle brackets from `<token>` because `<` and `>` are
> redirection in cmd and the line errored. **The error was the safety net, not the bug.** A
> bare word is the dangerous form, because it runs.
>
> From **v18 the handset settles this itself**: a real token is 32 hex characters (`api/portal.js`
> mints it as `randomUUID()` with the dashes out, and nowhere else), so anything else is refused
> with *"THAT IS NOT A TOKEN — nothing was written and this phone is UNCHANGED"*. Documentation
> cannot be the guard; it only takes one page that forgets.

If you ever need to see the shape of the line rather than run it, it is: `adb install -r` the
APK, then `dpm set-device-owner com.samaritantechs.hooploanlock/.LockAdmin`, then
`am broadcast --include-stopped-packages -a com.samaritantechs.hooploanlock.ENROL -n
com.samaritantechs.hooploanlock/.EnrolReceiver -e server https://hoop-pmo.vercel.app -e token`
followed by that phone's token. Read it, don't assemble it.

There is nothing to download first: the line begins with `curl` (built into Windows since
10 1803) fetching the **current** `/HOOPLOAN-Lock.apk` into `%TEMP%`, and installs that.
It fetches it **once per build**, not once per phone: the file is kept as
`%TEMP%\HOOPLOAN-Lock-v<build>.apk` and the download is skipped when that file is already
there, so on a hundred-phone day the first phone pays the 2 MB and every phone after it
starts straight at `adb install`. A new build is a new file name, so a stale copy is never
installed. The download lands as `.part` and is renamed only when it finished, and curl is
given a connection timeout, a stall limit (under 1 KB/s for 30 s ends it) and two retries,
so a dead or crawling connection fails out loud instead of sitting there silent. To force a
fresh download, delete `%TEMP%\HOOPLOAN-Lock-v<build>.apk` on the bench laptop; the drawer
names the file. The build number comes from the server on every answer that leads to
a command, read from `public/lock-provisioning.json` — the manifest the build workflow
commits **in the same commit as the APK** — never from `lock-version.json`, which lands a
deploy before the binary it describes.

> **Why it no longer looks in Downloads.** It used to install
> `%USERPROFILE%\Downloads\HOOPLOAN-Lock.apk` — a fixed name. The first download kept that
> name and every later one was saved as `HOOPLOAN-Lock (1).apk`, `(2)`…, so the command went on
> installing the *oldest* build on the laptop. On a box-fresh phone that looked fine (an old
> build went on, and self-updated later). On a handset back from the field it was refused —
> `INSTALL_FAILED_VERSION_DOWNGRADE: Update version code 20 is older than current 24` — and
> the `&&` stopped the line before `set-device-owner` and the enrol ever ran, which read at
> the bench as "re-enrolling is broken". Telling people to download it fresh each time did not
> survive a Downloads folder that keeps the old name for the old file.

> **Why `&&` once and `&` once, and not three `&&`.**
>
> > "token copying just have 3 cmd at once dont confuse me nor sipho we taking it nowhere all
> > we need is cmd to sinle paste and run"
>
> `&&` runs the next command only if the last one succeeded; `&` runs it regardless. The
> install keeps `&&`, because if the APK is not there nothing downstream can work and one
> error is easier to read than three. The enrol gets `&` on purpose: the commonest stop on
> this bench is `set-device-owner` answering **device owner is already set**, which is the
> finished state of every phone being redone, not a failure — and `&&` there would swallow
> the enrol and leave the handset installed, provisioned and unregistered.
>
> The parentheses are explicit rather than relying on cmd's precedence. This is not a line to
> be clever on.

On Linux or a Mac the same line works with `;` between the commands and a real path instead of
the `%USERPROFILE%` form.

One paste, about ten seconds. **Neither half works without the other:** the APK on its own is
an ordinary app that a thief uninstalls in seconds, and `set-device-owner` names a component
that has to already be on the phone, so it fails on a handset with nothing installed.
Installing is itself an adb command, though, which is why it leads the line and why nothing
here needs touching the phone's screen.

**The line that decides it is the last one**: `result=1` with `ENROLLED`. Anything above it —
`Success`, or a red `already set` stack trace — has already been accounted for.

**For a batch, do not type these 200 times.** The bench script takes the IMEI/token list from
step 1, walks every phone that `adb devices` can see, and runs all three on each — matching
each phone to its own token by asking the handset for its IMEI, and refusing to guess when it
cannot read one. Both files carry the instructions in their own headers.

| | Windows (HOOP's bench) | Linux / macOS |
|---|---|---|
| **Many phones** | `…lock-bench.ps1 tokens.txt` | `./scripts/lock-bench.sh tokens.txt` |
| **One phone** | `…lock-bench.ps1 -Token <token>` | `TOKEN=<token> ./scripts/lock-bench.sh` |
| **Already holds a token** | add `-Was <the token it holds now>` | prefix `WAS=<the token it holds now>` |

(Windows form in full: `powershell -ExecutionPolicy Bypass -File scripts\lock-bench.ps1 …`,
or double-click `scripts\lock-bench.bat`.)

> "the locking method for bulk should be one that works wether there is one connected phone
> or more"
>
> **One phone needs no file.** Writing a two-word text file to provision a single handset is
> friction with no purpose, and the single-phone case is constant — a redo, a replacement,
> one that failed the first time.
>
> **And with one phone and one token the IMEI match is skipped**, because it is protecting
> against nothing: there is no other handset to confuse it with, so the pairing cannot be
> wrong. That also skips the *"could not read this phone's IMEI"* failure, which is exactly
> what stops a single-phone job dead on Android 10+ where the modem read is refused until
> Device Owner takes. With several phones the match is back, because then there IS a wrong
> pairing to make and it costs a customer their handset.
>
> **`-Was` replaces the token a handset is already holding** — you pass it the token the phone
> holds *now*, which is what `EnrolReceiver` requires as proof before it will accept a
> replacement, so the phone can tell the office from anybody else. It is not a bare switch: it
> takes that value. No factory reset, no `pm clear`.
>
> > This flag used to run `adb shell pm clear`, and the comment three lines above that call —
> > in the same file — records that `pm clear` is **refused** on a Device Owner app
> > (`CLEAR_APP_USER_DATA`). So it silently did nothing, and the only real route to a new
> > token was a factory reset: an operator wiping a working handset to change a string. It
> > now passes `-e current <the token it holds now>` to the receiver instead, which is
> > accepted because only the office can know that value.

**Two answers that are not failures**, and both scripts now count them as done rather than
stopping: `set-device-owner` saying **device owner is already set** (arriving as a red Java
stack trace, which is not how a success usually looks), and the broadcast saying
**ALREADY ENROLLED**. Both mean the handset was provisioned before.

### When the register and the handset hold different tokens

This is the worst state this system can reach, and it cost a live presentation. Both ways out
look shut at once:

- Every beat comes back **403**, so the phone will not lock, unlock or release.
- The phone is still Device Owner, so it **refuses the factory reset** that would clear it.
- A release ordered from the portal cannot reach it, because the release travels through a
  token the handset does not recognise.

**It is normally caused by deleting a device row.** Futa is a register operation — it never
reaches the phone — so the handset carries on presenting a credential that no longer exists.
The register now remembers a deleted IMEI's token and hands it back on re-enrolment
(`RUN-ME-2026-08-28-token-memory.sql`), which closes the common path into this state. What
follows is how to get out of it when a handset is already there.

**If you know what the phone holds**, move it onto the register's token without a reset:

```bat
adb shell am broadcast --include-stopped-packages -a com.samaritantechs.hooploanlock.ENROL -n com.samaritantechs.hooploanlock/.EnrolReceiver -e token REGISTER_TOKEN -e current PHONE_TOKEN
```

Substitute both values before running it — `REGISTER_TOKEN` from Devices → the row → Token,
`PHONE_TOKEN` being whatever that handset was last enrolled with. Answers **RE-ENROLLED** on a
match and **ALREADY ENROLLED, under a different token** on a miss, changing nothing either way,
so guessing between two candidates is safe.

> **Never paste a placeholder.** Both words above are placeholders and will be stored verbatim
> if you run the line unedited — the receiver has no way to know `REGISTER_TOKEN` is not a real
> token, and a phone whose credential is the word REGISTER_TOKEN is in this same broken state
> one layer deeper. This has happened, with a placeholder called `NEW`.

**If you do not know what the phone holds**, stop guessing and take the door that always
terminates. Release it over the cable with the token it holds — or, having lost that too,
whatever you can establish it holds — which drops the factory-reset block:

```bat
adb shell am broadcast --include-stopped-packages -a com.samaritantechs.hooploanlock.RELEASE -n com.samaritantechs.hooploanlock/.ReleaseReceiver -e token PHONE_TOKEN
```

**RELEASED** or **PARTIAL** both mean the handset is free: factory reset it, then enrol once
from the Token drawer and you are on clean ground with nothing to reconcile. **TOKEN MISMATCH**
means nothing was changed and the phone holds something else.

Slower than the re-enrol, and it always ends. On a bench under time pressure, take it.

> The Windows version exists because the first thing the station saw was
> `'.' is not recognized as an internal or external command` — a bash script on a Windows
> bench is not a slow path, it is no path. The two must stay in step; a smoke test holds the
> PowerShell one to the same command order and the same never-guess rule, and checks both
> still name the same package and receiver.

> **`--include-stopped-packages` is not optional**, and leaving it off is the third time this
> feature has produced a failure shaped exactly like a success. A freshly installed app — and
> any app that has had `pm clear` run on it — sits in Android's **stopped** state and receives
> no broadcast at all unless the sender asks for one. Without the flag, `am` reports:
>
> ```
> Broadcast completed: result=0
> ```
>
> No result code, no message, nothing in logcat: `EnrolReceiver` is never constructed, so not
> one of its carefully-worded guards can fire. Learn the signature — **`result=0` with no
> `data=` means the receiver did not run**; `result=1..4` *with* a message means it did.
>
> Found on a real handset that had been silent for twenty hours while the register went on
> recording locks and releases against it.

**Two messages that read like failures and are not.** `set-device-owner` answering
`device owner is already set`, and the enrol broadcast answering `ALREADY ENROLLED`, both
mean the handset was provisioned before. On a phone being redone that is the finished state,
not an error — the second is the re-enrolment guard doing its job.

> **THE QR ROUTE DOES NOT WORK ON SAMSUNG — tested 27 Aug 2026 on an A07.** The six-tap
> scanner never appears: tried at first boot, after joining Wi-Fi, and after installing the
> APK by hand. Samsung has been dropping AOSP QR provisioning in favour of their own Knox
> Mobile Enrolment. Use the cable. The instructions below are kept for non-Samsung stock and
> for the day Knox is set up properly.
>
> **And the order of the two adb commands is not optional.** set-device-owner FIRST, then the
> enrol broadcast. Run them the other way round and the receiver drops the token in silence
> while adb prints `Broadcast completed: result=0`, which reads exactly like success. That
> cost an evening on the first handset; EnrolReceiver now sets a result code and a message,
> so adb prints the reason.

**By QR at the setup wizard** (better for hundreds at a time): on the very first "Hi there"
screen, tap the same spot six times to open the QR scanner, and show it a code containing:

```json
{
  "android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME":
    "com.samaritantechs.hooploanlock/.LockAdmin",
  "android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM": "<checksum>",
  "android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION":
    "https://hoop-pmo.vercel.app/HOOPLOAN-Lock.apk",
  "android.app.extra.PROVISIONING_WIFI_SSID": "HOOP LIMITED",
  "android.app.extra.PROVISIONING_WIFI_PASSWORD": "<the bench wifi password>",
  "android.app.extra.PROVISIONING_WIFI_SECURITY_TYPE": "WPA",
  "android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE": {
    "server": "https://hoop-pmo.vercel.app",
    "token": "<that phone's token>"
  },
  "android.app.extra.PROVISIONING_SKIP_ENCRYPTION": true,
  "android.app.extra.PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED": true
}
```

`<checksum>` is published at **`/lock-provisioning.json`**, regenerated by CI from the key
that signed the current APK — so it cannot go stale and strand a batch at the wizard.

**The three WiFi lines are the whole point of this route**, and they answer the obvious
question — *"can't we put the bench wifi in it and just switch the phones on?"* Yes: with
those in the code, the handset joins the network itself, downloads the APK itself, makes
itself Device Owner and reports in, with nobody tapping through the wizard, skipping a Google
account, or toggling USB debugging. That is the ~3 minutes a phone the cable route cannot get
back.

**It still needs one QR per phone**, because the token in the bundle belongs to one register
row. A single QR for a whole batch would mean the phone asking the server for a token by
IMEI, and the register deliberately does not answer that question — see the note on
`byToken`. Worth building the day the QR route works at all; not before.

> **And on Samsung it does not work.** Tested 27 Aug 2026 on the A07: the six-tap scanner
> never appears, WiFi in the payload or not. So this saves nothing on the stock HOOP actually
> buys, and the cable is still the route. Do not plan a day around it.

**Knox Mobile Enrolment is the version of this that does work on Samsung**, and it is worth
asking the supplier about before the next big order. The seller registers the IMEIs to us
before they ship; the phones then provision themselves at first boot over WiFi, no QR and no
cable. It needs buying through a Knox-participating authorised reseller — and there is now a
reason to think that is reachable: the Watu-sourced A07 arrived carrying **Knox Guard**, which
means somebody in that supply chain already holds a Knox account.

> **Turning that JSON into a QR image is not built into the portal.** Writing a QR encoder
> that has never been scanned by a real phone would mean handing the station a code that
> might quietly be wrong, with no way to tell except a failed wizard on fifty handsets. Paste
> the JSON into any QR generator you trust — the payload above is the whole input.

### 3. Watch it appear

The phone says hello the moment it is enrolled, so it should show up on the register while
the box is still open. If it does not, provisioning did not take — check it there and then,
not after it has been reboxed.

> ### Make a phone check in RIGHT NOW, instead of waiting a quarter of an hour
>
> **Run the enrol command again — the same one the portal hands you, same token.** It is not
> only for a new phone: a re-run re-asserts the restrictions, clears a stale `retired` flag,
> arms the beat and reports in immediately, and answers
> `ENROLLED - already held this token; re-armed and reporting in now.`
>
> **Order the lock in the portal, run that line, refresh.** Confirmed in seconds.
>
> > **What used to be written here could never have worked**, and cost a rehearsal. It told
> > the operator to fire this app's `BootReceiver` by broadcasting the system's own
> > `BOOT_COMPLETED` from adb. That is a *protected broadcast*: only the system may send it,
> > and adb runs as uid 2000, so it answers
> > `SecurityException: Permission Denial: not allowed to send broadcast` every time, on every
> > phone. It was never run on hardware before being written down.
> >
> > The line is not reproduced here even as an example, and a test enforces that: it would
> > read like a command, and the next person in a hurry would paste it.
> >
> > `adb reboot` does the same work honestly — the system sends the real broadcast — but it is
> > slower, and it does **not** revive a handset carrying `retired`, because `BootReceiver`
> > calls straight into the guards that flag closes. The enrol re-run is the one that does.
>
> It needs a cable, so it is a bench and demo tool, not a field one — a phone in a customer's
> pocket still gets its orders on the ordinary fifteen-minute beat.

> ### "imeagizwa · bado" with the phone reading *unlocked* is not a failure — for fifteen minutes
>
> This reads exactly like a broken lock and cost a session:
>
> ```
> 351388334583295  —  —  imeagizwa · bado   unlocked   0h
> ```
>
> The report and the answer are ONE round trip. The phone says what it was doing when the
> request left, and only then hears "lock" — so the beat that carries out a lock is the beat
> that reports the phone as still unlocked. The register learns the truth on the *next* beat.
>
> A handset on **versionCode 2 or later** closes that gap itself: when an answer actually
> changes what the phone is doing, it spends one extra request saying so, and the register
> flips within seconds. On an older build, or if you want it instantly either way, use the
> force-a-beat line above.
>
> So: ordered → up to 15 min → confirmed. If it is still *imeagizwa · bado* after two beats
> **and** the handset's own screen is not locked, then something is genuinely wrong — and the
> first thing to check is `Iliongea lini`, because a phone that is not beating cannot be
> locking either.

### 4. Lock it BEFORE you box it

This is the step that makes stock locking work, and the one that is easy to get backwards.

**An order to lock only reaches a phone that is online.** The handset asks what it should be
doing every 15 minutes; a command is never queued or pushed — it is recomputed from `state`
and handed over on the next beat. A phone that is already boxed, switched off, with no SIM
and no wifi, will never hear it. Ticking **Funga** on a shelf full of boxes therefore changes
a column in the register and *nothing on the phones*, which is exactly the false sense of
security this system exists to avoid.

So while the handset is still on the bench and still online:

1. Tick it → **Funga**. No reason is asked for.
2. **Wait for the register to say confirmed, not pending.** Pending means the office has
   decided and the phone has not yet agreed. Only confirmed means the lock screen is actually
   up on that handset.
3. *Then* power it off and box it.

From that moment the phone carries its own lock. `Prefs.LOCKED` is written on the handset and
`BootReceiver` restores it on every boot **with no network at all** — so a box that walks out
of the store powers on locked, stays locked through as many reboots as anyone tries, and
cannot be factory reset out of it. The thief gets a brick with our phone number on it.

Unlock is the sale: **Fungua** when the phone is handed to a customer, with the handset online
so it hears within about fifteen minutes. Record the customer or sale reference at the same
time — that is what switches the offline rule from "never self-lock" to the grace window
below, and a sold phone left looking like stock is a phone that can be kept in airplane mode
forever.

---

## Day to day

- **Lock**: tick the phones, **Funga**. No reason is asked for — the lock screen already
  names the company and a number to call, which is enough for the customer standing there.
- **Unlock**: **Fungua**. Reaches the handset within about fifteen minutes.
- **Release**: **Achia** when the loan clears. This gives the phone back *completely* — the
  restrictions come off, Device Owner steps down, and the app stops calling home. A customer
  who has finished paying should not be left with a handset that still refuses to factory
  reset.
- **Write off**: **Imepotea**. Stays locked, deliberately — a phone we have given up on is
  exactly the one that must not quietly come back to life.

### The offline rule

A phone that cannot reach us cannot be told to lock. Do nothing about that and "keep it in
airplane mode" defeats the whole system. Lock on every missed beat and we strand a paying
customer who spent an afternoon somewhere with one bar.

The split: **stock never self-locks** (boxed phones are offline for weeks by design), and a
phone that has gone out to a customer gets a generous grace — **7 days by default**, counted
from the last beat that actually *succeeded*. Change it with the `DEVICE_OFFLINE_GRACE_HOURS`
setting; no new APK required.

A self-lock is not the handset judging anybody. It is the phone saying "I have not heard from
the office in far too long", and the moment it reaches us the office's real answer wins —
including unlocking it straight back.

---

## What a locked phone actually says

```
                    HOOP LIMITED

    SIMU HII IMEFUNGWA NA HOOP LIMITED. WASILIANA
             NASI KWA NAMBA 0700123456

           IMEI: 351388334583295

            [ Simu ya dharura / Emergency call ]
```

**Not one of those words is in the APK.** The company name, the message and the number all
arrive on the heartbeat and are stored on the handset, so a phone that has been in somebody's
pocket for eighteen months still shows the number the office answers *today*. The app owns the
layout; the server owns every word in it.

**There used to be a fourth line, `REASON: ...`, and it is gone.**

> "DROP THE REASON FILLING AND ITS DATA SINCE THE MESSAGE IS ENOUGH"
> "The text under imei 'REASON: NEW'"

Whoever is holding a locked phone needs to know whose it is and how to reach them — the message
already says both. A reason line at best restated that, and at worst named an accused employee
to anyone who picked the phone up and read it. **That story still exists** — it is still typed
at Funga where the operator wants to give one, still on the row's own history in the portal
(`deviceHistory`) — it is simply not painted onto glass a stranger can read any more. There is
no `DEVICE_LOCK_REASON` setting either: nothing feeds that line now, so nothing needed to.

**And now the wordmark above them, too.** It used to be the one thing on that screen the APK
decided: `R.drawable.hoop_logo_white`, compiled in. That was fine while this build served one
company and wrong the moment it served two — HOPE runs this same signed APK deliberately, so a
locked HOPE handset drew HOOP's mark directly above the words "HOPE MICROCREDIT". Two
companies on one screen, in front of somebody deciding whether this is their employer or a
scam.

So the beat may now carry `logo` and `logoVersion`, and `LockLogo` caches the file and draws
it. **Nothing changes for HOOP's phones:** this server does not send those fields, an absent
field means "change nothing", and every handset goes on drawing the mark compiled into it. If
HOOP ever wants its own to be server-set too, it is the same two fields — the app half is
already shipped.

Three answers, kept apart on purpose:

| the beat says | the phone draws |
|---|---|
| nothing about `logo` | the mark compiled into the build — today's behaviour, unchanged |
| an address + version | that mark, fetched once when the version moves, then from disk |
| `logo: null` | **no mark at all** — never the compiled one |

That last row is the load-bearing one. Falling back on "none" is exactly how one company's
logo reappears on the other's phone. It is also what a **released** handset is told, so our
mark does not stay cached on a phone that has been handed back.

The bytes are fetched **on a beat, never when the screen is drawn** — the handset this matters
most for is one that self-locked in a dead spot and has no network at the moment it needs to
say who is holding it. And only when the version moves: three hundred handsets re-fetching
16 KB every fifteen minutes would be about 480 MB a month on data the company pays for.

The IMEI shown is **the register's**, not the one the handset reads off its own modem. Those
are different facts and the register's is the useful one: it is what Sipho's stock report
says, what the office will search on, and — from Android 10 — the only one an app can display
at all unless Device Owner took properly. See the note in `Imei.java`.

`{brand}` and `{namba}` in `DEVICE_LOCK_MESSAGE` are filled in by the server, so a rename or a
new phone number is one row in Settings and not a build.

## Settings

| Key | Default | What it does |
|---|---|---|
| `DEVICE_LOCK_BRAND` | `HOOP LIMITED` | the company name across the top, and `{brand}` |
| `DEVICE_LOCK_MESSAGE` | see below | the sentence under it; `{brand}` and `{namba}` are substituted |
| `DEVICE_HELP_PHONE` | — | the number to call, and `{namba}` |
| `DEVICE_OFFLINE_GRACE_HOURS` | `168` | silence before a customer's phone self-locks |
| `DEVICE_FRP_ACCOUNT_IDS` | — | Google account **IDs** (not addresses) that may set a wiped phone up again — see *After a wipe* below |

The default message is `Simu hii imefungwa na {brand}. Wasiliana nasi kwa namba {namba}.` —
and, with no `DEVICE_HELP_PHONE` set, `…Wasiliana nasi kumaliza malipo.` instead. A sentence
that promises a number and then does not give one is worse than no sentence at all.

The Settings pane shows that sentence **pre-filled** even before anybody has saved one — the
template the phone is working from, `{brand}` and `{namba}` holes included — and previews,
as you type, what the locked screen will say. A blank box for a sentence plainly on the phone
was a setting nobody could find. Saving the box as shown changes nothing on the phone; only an
edited sentence does. `composeLockWords()` in `api/_lib/device-core.js` is the one definition
both the heartbeat and the pane read from.

**Funga does not ask the operator for a reason any more**, and has not needed to for a while —
the lock screen's message already names the company and a number to call, which is enough for
the customer standing there. `api/portal.js`'s `deviceSetState` still accepts a `reason`
argument, so one can still be sent through the API when it is worth writing down; it lands in
`state_reason` and the portal's own history, never on the phone's own screen — see above.

These live in settings rather than in the APK because the number a stranded customer is told
to call is exactly the kind of thing that changes on a Tuesday. Edit them in **Portal →
Settings**; every one of them is on that screen.

> They were not, until 27 Aug 2026. This document said they lived in settings, `device-core.js`
> read them on every heartbeat, and neither `settings` nor `settingSet` had ever listed them —
> so the pane did not show them and the server refused to save them. The number could not be
> set by anybody, from anywhere. Two hand-kept copies of nearly the same array are now one
> `EDITABLE_SETTINGS`, and a test asserts every key the lock screen reads can be written.

---

## Updates

Same arrangement as the HOOPLOAN app: `lock-version.json` at the repo root stamps the APK *and* is
served back at `/api/lock-version`, so the version a phone runs and the version advertised
cannot drift. One difference — the lock app **does not ask**. An officer holding the calls
app should get a prompt; nobody is holding a locked handset in a drawer, and a prompt nobody
answers means that phone stays on an old build for the rest of its loan. As Device Owner the
install happens without anyone tapping anything.

Best effort, and it says so: if a vendor build refuses the silent install, the phone keeps
running what it has and goes on reporting its `app_version`, so the register shows exactly
which handsets are behind instead of leaving anyone to guess.

---

## Stock: transfers, and the one this cannot see

> "in hazijulikani there is some transfers sipho says the imei nos are in possession of
> other owners"

Stock accountability judges a departure by comparing the newest stock report with the one
before it. Three things now happen before a phone is called **HAZIJULIKANI**:

1. **Still on the report under another name → `Zimehamishwa`.** A handover is not a loss. It
   is charged to whoever *had* it, naming whoever *has* it — the direction the question gets
   asked in. Previously this was invisible: the phone was on the report so it was never a
   departure, and the holder who passed it on just had their count drop by one.
2. **Seen on a report newer than the one it left → not missing.** Covers a same-day
   re-upload or a backfilled report.
3. **Held by somebody else at some point → a lead on the row.** The unaccounted list names
   them, with the date. It does **not** clear the phone — an old sighting proves somebody
   handled it once, and letting that empty the column would turn the one number that means
   "go and ask" into a number that means nothing.

**And the one this cannot see.** `hoop_aged_stock` lists only phones *past the age limit*,
and SyscoPos resets a handset's age when it changes hands. So a transferred phone can drop
off the aged report entirely, with no sighting anywhere to find — and from this table that is
indistinguishable from a phone that walked out of the door.

No amount of searching fixes that, because the information is not in the data. The two things
that would:

- **A transfer export from SyscoPos**, uploaded like the aged-stock file. Then transfers
  reclassify themselves and nobody marks anything by hand.
- **Recording the handover when it happens** — a button on the unaccounted IMEI that says who
  took it, audited like every other device action.

Until one of those exists, read HAZIJULIKANI as *"left the aged report and is in neither the
sales book nor Watu"* — which is what the screen says under the tile — and not as a count of
thefts.

---

## Futa, and the phone that has no office

**Futa** takes a phone off the register entirely — an eraser for a row that should not have
existed: a wrong IMEI, a test handset, a batch enrolled twice.

It refuses two cases, and both refusals are the point:

- **A locked phone.** Deleting that row leaves it locked with nothing able to unlock it.
- **A phone still under management.** Lock, unlock and release all travel through the row.
  Delete it while the handset is still provisioned and nothing can reach that phone again —
  and it refuses the factory reset that would fix it. Press **Achia** first, so the handset
  hands itself back, *then* delete.

> This guard was written on the first day the button shipped, because it happened:
> *"I used futa and removed all.. phone is on wifi still can't restore"*. One click, one
> brick. A row that never spoke is still fine to delete — provisioning did not take, so
> there is nothing on the handset to strand.

### And the handset's own way out

A phone that gets **403 — not enrolled** on every beat for **14 days** releases itself:
unlocks, drops the restrictions, steps down as Device Owner, stops calling home.

The owner asked for this outright — *"if it doesn't find it's tocken it's should release
fromm organization ownership"* — and he was right. The old rule treated a 403 as a reason to
carry on unchanged, which is a defensible-sounding sentence that produces an unrecoverable
handset.

Both halves of the rule carry weight:

- **It must happen**, or a lost row is a permanent brick.
- **It must not happen at the first 403**, or one bad deploy hands the whole fleet back to
  whoever is holding it. A migration mid-flight can 403 everything for an hour; nothing
  legitimate 403s for a fortnight.

A hostile network cannot forge it: a 403 only counts arriving over a valid TLS connection to
our own host, and anything else is silence, which never frees a phone. Somebody who can
genuinely serve our origin already owns the server and can simply mark the phone released.

---

## Why Gmail cannot be created on a locked phone — read off the handset, not from memory

> *"i think we should create a new alternate for the way foward that allows account creation while
> unlocking, relocking and achia of the previous ones still work/undisturbed."*

`adb shell dumpsys device_policy`, run on a live enrolled handset (a Samsung A-series, our own
stock) — **twice: once locked, once unlocked.** The two dumps are identical on every line below;
only the internal counters move. Four lines settle it.

**That the two dumps match is itself the proof.** Locked and unlocked are states of *our screen*,
not of the platform's policy — so nothing about pressing Funga or Fungua can affect what Google
allows, and account creation is refused in both, exactly as the field reported. The only operation
that changes this dump at all is **achia**, because achia is the only one that stops the phone being
Device Owner. That is why it came back "the next morning".

**1. Nothing on this phone blocks accounts.** Both device admins report:

```
accountTypesWithManagementDisabled={}
```

Empty for our `LockAdmin` **and** for Samsung's. So neither `DISALLOW_MODIFY_ACCOUNTS` nor
`setAccountManagementDisabled` is in play — as the code always said, and now as the platform
confirms. This is the half that could have been our fault. It is not.

**2. What the phone actually is:**

```
isOrganizationOwnedDevice=true
Device Owner Type: 0
```

`isOrganizationOwnedDevice` is the flag Google Play services reads, and it is a **consequence of
being Device Owner at all** — not a policy anybody sets, and not one anybody can clear while still
holding the lock. That is the whole answer: *"sign in with your work account"* is the platform
saying "this handset belongs to an organisation", which is true, and which we cannot make untrue
without ending the lock.

`Device Owner Type: 0` is `DEVICE_OWNER_TYPE_DEFAULT`. There **is** a `DEVICE_OWNER_TYPE_FINANCED`
for exactly our business, and it is present on this Android version — but `setDeviceOwnerType` is a
system API held by the platform's own Device Lock Controller. A third-party APK cannot call it. So
it is not a lever either, and it is worth writing down so nobody spends a week finding that out.

**3. Our restrictions are the four we wrote, and no more:** `no_factory_reset`, `no_safe_boot`,
`no_add_user`, `no_change_wifi_state`, plus `no_airplane_mode`, the lock-task package and the
uninstall block. Nothing else. There is nothing to lift.

### And the alternative is already installed on every handset

```
Enabled Device Admins (User 0):
  com.samsung.android.kgclient/.agent.KGDeviceAdminReceiver
```

That is **Knox Guard** — Samsung's own device-financing lock — shipped as a system app on this
stock and listed under `vendor_required_apps_managed_device`. Note where it sits: an **enabled
device admin**, *not* the device owner. That distinction is the entire point:

| | our lock | Knox Guard |
|---|---|---|
| mechanism | Device Owner (DPC) | Samsung firmware + Knox servers |
| sets `isOrganizationOwnedDevice` | **yes** | no |
| account creation | refused by Google | expected to work |
| what it costs | nothing, it is ours | a Knox Guard licence, per device |

**It is a commercial decision, not a code change.** Knox Guard needs a Samsung Knox account, a
licence, and enrolment through Knox's console or API — and our Funga/Fungua/Achia buttons would
have to drive that API instead of the beat. Nobody here can write their way to it.

**It also gives the split that was asked for, for free.** Knox Guard is separate infrastructure, so
handsets already in the field *cannot* be affected by adopting it: they keep this app, this beat and
these buttons for the rest of their loans, because nothing about them changes. New stock would go
out on Knox Guard, and the Gmail problem would end with the phones already sold rather than being
carried forward.

**Not yet verified, and say so:** that Knox Guard's lock leaves account creation working is a strong
inference from it not being Device Owner — it is not something anyone here has watched happen. One
trial licence on one handset answers it, and that test should come before any decision.

Until then the counter procedure stands, and it costs two minutes: see **Gmail at the counter** in
`docs/DEVICE-DESKS.md`.

---

## Achia now frees the handset completely, so it can go to the other company

> *"a phone achia from hope or hope can be re-enrolled in the other company and works with its
> same token"*

**It could not, before 1.11.8 — and trying was how a handset got bricked.**

One APK serves both companies. A released phone used to keep **both its old token and its old
server**, and `EnrolReceiver` writes the server only when there is no token (`fresh`). So a
handset released by HOPE and enrolled by Hoop:

1. ignored `-e server`, silently;
2. took Hoop's token (with `-e current`) — or answered `result=2` without it;
3. went on beating at **HOPE**, which does not know that token;
4. was never heard from by Hoop at all.

Owned, hardened, unreachable from either desk — and `DISALLOW_FACTORY_RESET` means it cannot be
wiped. That is the exact state the cable RELEASE exists to recover from, and achia should never
have been able to create it.

**From 1.11.8** a successful achia clears the token and the server. The next enrolment is
therefore `fresh`: it writes the new server and the new token, and a phone moves between the two
registers on the ordinary two-command bench with nothing special to remember.

Three things worth being exact about:

- **Only where the step-down actually took.** A phone the system refused to release keeps its
  token and keeps beating, so the office can still reach it. A handset that has forgotten its
  token is a handset nobody can reach at all.
- **It is not "the same token".** A token is minted per IMEI *per register*, so the receiving
  company mints its own. What survives is the phone, the app and Device Owner — which is the
  part that costs a bench visit.
- **Handsets on 1.11.7 and older do not do this.** They were released before the rule existed,
  so they still carry the old token and the old server, and they still need the cable RELEASE
  below. Check the version before assuming a released phone is free.

---

## Achia ordered is not achia heard — what the row says about a released phone

> *"Please check 351555818189936. On ground they say its on network and still locked"*

**Achia is an order, like Funga.** It writes the office's decision on the row and nothing else.
The handset acts only when a check-in of its own is answered with it — so between the button and
that check-in the phone is exactly as it was: still managed, and still locked if it was locked.

That phone was released by the office at 10:21 and was still showing our lock screen in a shop
at noon. Nothing was broken. Its last check-in was the evening before; the network it sat on
that morning had no working internet, so it had never been told. The row read a green
*imeachiwa* from the second the button was pressed. The shop saw a locked phone, the office saw
a freed one, and no screen said both were true.

**The green line on the lock screen — "Mtandao upo / Online" — only means a network is
attached.** It is true on a Wi‑Fi that has no internet behind it and on a SIM with no bundle.
It does not say the office was reached.

The row has always held the two moments that settle it: when the release was written, and when
the phone last checked in. The Devices table, the search box, the row's drawer and the New
Stock pane now read them:

| The chip | What it means | What to do |
|---|---|---|
| **imeachiwa · bado haijasikia** (amber) | The phone has not checked in since the release, so it has not been told. If our app is still on it, it is as it was. | Get it onto internet that really works — a Wi‑Fi another phone can browse on, or data with a bundle. Joining a network makes it check in within seconds; a restart also forces one, and once a day opens the boot window. |
| **imeachiwa · imesikia 12:59:24** (green) | A check-in arrived after the release and was answered with it. The time is its **latest** check-in. | Look at the time again later — see below. |
| **imeachiwa** (plain) | No reading: the phone has never checked in at all, the row has no release moment, or the phone shifted to the other office. | — |

The **Zimeachiwa** tile counts the ones still waiting: *N bado hazijasikia*.

### What the row cannot tell you, said plainly

- **"Heard" is not "let go".** A phone reports its screen as the request *leaves*, before it
  reads the answer — and one that has stepped down forgets its token and never speaks again.
  So **`Simu inasema` stays at whatever it last said, for good**: a freed phone that was locked
  reads *locked* on the register for ever. That is the last word of a phone that has gone, not
  a phone still locked.
- **The one check an operator can make: does the time keep moving?** A phone that let go never
  checks in again, so the time on the chip (and under *Iliongea lini*) stops. A phone whose
  step-down the system refused keeps checking in and retries the release on every beat, so its
  time moves. **If you look again later and the time has moved, the phone did not let go** —
  the cable release below is the way out. A time that has *not* moved is what a freed phone
  looks like, but it is also what a refused phone looks like while it is off, offline or
  dozing. The register does not store the *first* check-in after a release, so it cannot draw
  that line for you; it would need a new column and a change to the handset's check-in.
- **"Bado haijasikia" can stay for ever, and that is sometimes correct.** The cable release
  frees a handset without a word to the office, so a phone released over adb never checks in
  again and its row stays amber. So does a phone that is lost, broken or wiped. The note on
  the chip says so. Re-enrolling the phone clears it. **Deleting the row often will not work:**
  Futa refuses any row whose `Simu inasema` is *locked*, whatever its state — and a phone that
  was locked when it was released says *locked* for ever (above). That predates this reading,
  is unchanged here, and is worth a decision of its own.

### The two older guards read the same two moments

Both were written before this reading existed, and both still decide exactly as they did:

- **Futa** refuses to delete a released row for 36 hours after any check-in that followed the
  release. That includes the single check-in a correctly freed phone makes, so the refusal no
  longer claims the step-down was refused — it says what is known, tells you to watch whether
  the time keeps moving, and says when the row becomes deletable. (Only a row whose
  `Simu inasema` is *not* locked ever reaches that refusal: one that says *locked* is stopped
  earlier, by the "this phone is locked" check, and is never deletable — see above.)
- **Funga** on a released phone asks first when the phone has *not* checked in since the
  release. The question no longer says the phone "is not listening": if our app is still on
  it, the lock simply replaces the release at its next check-in; only a phone freed by cable,
  or with no app, will never hear it. **It does not ask** when the phone *has* checked in
  since — which is right for a phone that refused to let go and wrong for one that did, where
  the lock is an order nobody will collect. That is unchanged here and is worth a decision.

One comparison sits under all of it — `spokeSinceRelease` in `api/_lib/device-core.js`, with
`releaseHearing` on top for the screens. It is a reading of the row: no query is added to any
list, and nothing is added to the handset's check-in.

**One thing on the check-in did change, to keep the reading true.** A check-in is stamped when
the request arrives, before its row is read. If the office pressed Achia while that read was in
flight, the phone was answered with the release on a check-in stamped *before* the release —
and since a freed phone never speaks again, its row would have read "not heard yet" for good.
So a check-in that is answered with the release is now stamped when its row read returns: same
write, later time. Every other check-in is stamped exactly as before — stamping all of them
late would have made the opposite mistake far more often, a green "imesikia" for a phone that
was answered *lock* a moment before the release landed.

---

## Never rotate a token on a phone that is in the field

> *"so the tokens should be autoupdated"*
> *"i fear to disturb tokens for unlocking and achia"* · *"we have stock at ground you know"*

**The fear is the correct instinct, and this is the rule it deserves.**

A token lives in **two** places: the `devices` row, and the handset's own SharedPreferences. The
handset's copy can only be changed with the phone **in your hands** — the `-e current` recovery
broadcast over a cable. Re-mint the register's copy on its own and the two stop matching. For a
handset out with a customer that is not an inconvenience, it is a fortnight:

1. every beat gets a **403**, so the office can no longer lock it, unlock it **or release it**;
2. if it is **unlocked**, `enforceGrace` self-locks it once `graceHours` of silence have passed —
   a week by default — and nobody can open it, because unlocking travels through the token that no
   longer matches;
3. it frees itself only after **fourteen continuous days** of 403 (`noteNotEnrolled`).

So one automatic rotation is a paying customer's phone dead for two weeks, with the register unable
to take it back. **There is deliberately no "new token" button in the portal**, and the Token drawer
says so where somebody would look for one.

### Which is why a leaked token is not worth that trade

A token authorises exactly one thing: **speaking as that handset on `/api/device`.** It cannot lock,
unlock or release anything — those are decisions taken in the portal by a signed-in person and
merely *relayed* to whoever presents the token. The worst it buys is a lie about one phone's
battery, position, or whether its screen is up. Worth knowing about; not worth stranding a handset
for a fortnight in a hurry.

**A phone on the bench is different** — it is in your hands, so rotate it there: `-e token` with the
new one and `-e current` naming the one it holds now.

### Re-enrolling after achia needs none of this

It already works in one command. `achia` leaves the token alone on both sides, so the enrol
broadcast finds them matching, skips the `-e current` guard entirely, and answers *"ENROLLED —
already held this token; re-armed and reporting in now."* That re-arm is what clears `RETIRED`, the
flag that would otherwise keep an owned handset silent for good.

**Download the APK fresh every time.** A handset back from the field has already self-updated, so an
older file on the laptop is refused with `INSTALL_FAILED_VERSION_DOWNGRADE` — and because the
station's one-liner joins its steps with `&&`, the enrol broadcast then never runs at all. At the
bench that reads as "re-enrolling is broken" when the only stale thing is the file.

---

## The way back out, over the cable

Everything above needs a handset the office can still reach. This is what to do when it
cannot — the phone is on wifi, the register says *imeachiwa*, and the handset has not spoken
for a day.

**`pm clear` does not work here, and it is worth knowing why before you try it.** Android
protects a Device Owner's data from the shell:

```
C:\Users\marki>adb shell pm clear com.samaritantechs.hooploanlock
SecurityException: PID 2000 does not have permission android.permission.CLEAR_APP_USER_DATA
```

So are the other two obvious routes: `dpm remove-active-admin` answers *"Attempt to remove
non-test admin"*, and `pm uninstall --user 0` answers `DELETE_FAILED_DEVICE_POLICY_MANAGER`.
Factory reset is blocked by our own restriction. Every door out is shut — by design, which is
the point of the lock, and which is exactly the problem when the phone is ours.

**One door is not shut: `adb install -r`.** `setUninstallBlocked` blocks *uninstall*, not
*update*. A newer APK goes on over the top of a locked, owned handset:

```
C:\Users\marki>adb install -r "%USERPROFILE%\Downloads\HOOPLOAN-Lock.apk"
Performing Streamed Install
Success
```

That is the whole recovery route. The app can clear its own data even though the shell
cannot, and it can call `clearDeviceOwnerApp` on itself even though `dpm` will not.

**Get the release command from the register, not from here:** Devices → that phone's row →
**Token** gives you the line with its real token in it. This page deliberately does not print
a fill-in-the-blank version of it — see *"Do not type the token. Ever."* above for what that
costs.

The shape, for reading only: `adb install -r "%USERPROFILE%\Downloads\HOOPLOAN-Lock.apk"`,
then `adb shell am broadcast --include-stopped-packages -a
com.samaritantechs.hooploanlock.RELEASE -n com.samaritantechs.hooploanlock/.ReleaseReceiver
-e token` and that phone's token.

**The install path matters.** `cmd` opens in `C:\Users\<you>`, not where the APK is, so a bare
`HOOPLOAN-Lock.apk` answers `cannot stat ... No such file or directory` — and because the two
commands are separate lines, the broadcast then fires anyway, against the *old* build that
could not release itself. The install error has scrolled above the `Broadcast completed:` line
by then, which is the line you are trained to read.

*(`^` is the line-continuation for the black cmd window. In PowerShell it is a backtick; on
one line it needs neither.)*

**`--include-stopped-packages` is not optional here either.** `adb install -r` leaves the app
in Android's STOPPED state, and a stopped app hears no broadcast at all. Without the flag you
get `Broadcast completed: result=0` and nothing happens — the same success-shaped failure the
enrol has produced three times.

Read the answer, because there are three and they mean different things:

| Answer | What happened | What next |
|---|---|---|
| `result=1 … RELEASED` | Ownership genuinely given up | Ordinary phone. Uninstall or factory reset it if you like |
| `result=3 … PARTIAL` | Unlocked, restrictions dropped, token cleared — but the system refused to give up ownership | **Re-enrol and re-lock it as it is**; a full hand-back needs the other admin cleared |
| `result=2 … TOKEN MISMATCH` | Wrong token; **nothing was changed** | Get the right one from that phone's register row |
| `result=0`, no message | The receiver never ran | You left off `--include-stopped-packages` |

**PARTIAL is not a failure of the recovery** — it is the recovery telling you the truth. The
handset is usable again either way: unlocked, with no token, which is precisely the state
`EnrolReceiver` accepts a fresh token in. On Watu-sourced stock the usual reason is Samsung
**Knox Guard** (`com.samsung.android.kgclient`), a second device admin with
`isOrganizationOwnedDevice=true` that is almost certainly the supplier's, not ours. Check with:

```
adb shell dumpsys device_policy
```

**And PARTIAL should also give factory reset back**, which is the part worth understanding,
because it is the floor under this whole procedure. `unharden()` clears
`DISALLOW_FACTORY_RESET` *before* it attempts the step-down, and clearing our own restriction
is an ordinary thing a Device Owner may do — unlike giving up ownership, which the platform
can refuse. So even when the step-down is refused, the reset that was blocked all along
should now go through, and a reset wipes Device Owner with it. That is a full recovery by a
different road.

The ladder, in the order to try it:

1. **RELEASED** → ordinary phone, nothing more to do.
2. **PARTIAL** → unlocked and re-enrollable as it stands. If you want it properly clean,
   factory reset it now; that clears the ownership the step-down could not.
3. **Reset still refused after a PARTIAL** → the restriction belongs to the *other* admin,
   not to us. That is Knox Guard, and only whoever registered the handset can lift it. At
   that point the phone is not ours to free, and the question goes to the supplier.

### This has now been done, on a real handset, first try

28 Aug 2026, on the stuck Samsung Galaxy A07 — the one that had been owned, silent and
unreachable for over twenty hours:

```
C:\Users\marki>adb install -r "%USERPROFILE%\Downloads\HOOPLOAN-Lock.apk"
Performing Streamed Install
Success

C:\Users\marki>adb shell am broadcast --include-stopped-packages -a com.samaritantechs.hooploanlock.RELEASE -n com.samaritantechs.hooploanlock/.ReleaseReceiver -e token xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
Broadcasting: Intent { act=com.samaritantechs.hooploanlock.RELEASE flg=0x400020 cmp=com.samaritantechs.hooploanlock/.ReleaseReceiver (has extras) }
Broadcast completed: result=1, data="RELEASED - no longer Device Owner..."
```

**Rung 1. Not rung 2, and not rung 3.** Two things are settled by that one line, and both
matter more than the handset itself:

- **`adb install -r` really is the open door.** Every other route out of a Device Owner is
  shut, and this one is not. A phone in this state is recoverable in two commands.
- **KNOX GUARD DID NOT BLOCK THE STEP-DOWN.** That A07 had Knox Guard active with
  `isOrganizationOwnedDevice=true` and `provisioningState: 3`, and `clearDeviceOwnerApp`
  succeeded anyway. So a second admin on Watu-sourced stock does **not** mean we cannot hand
  a phone back. That was the open question with money attached, and it came back clean on
  real hardware.

**And the factory reset then went through**, which was the last unverified claim in the whole
chain. The same handset that had been refusing `Factory reset` with *"action not allowed:
contact your organization"* wiped normally once the release had dropped
`DISALLOW_FACTORY_RESET`. So the phone went bricked → released → wiped → ready for stock, and
every step of that is now observed rather than reasoned about.

That reset is also the *required* step before it can be locked again: `set-device-owner` is
refused on a handset that has accounts on it, so a released phone always goes back through a
wipe on its way into stock. The one-way property, met in practice.

Rung 3 remains theoretical — no handset has produced it. Keep the ladder written down anyway:
one clean result is evidence, not a guarantee across every model and firmware.

**Why an exported release does not weaken the lock.** The receiver demands that handset's own
token, which only the office holds — a sideloaded app cannot read it out of our private
storage. And reaching adb at all needs USB debugging, which needs Developer options, which
needs Settings, which a pinned lock screen never lets go of. A genuinely locked phone in a
customer's hand cannot be reached this way. This is a bench tool for a handset already in
ours.

### Then relock it — and this is where RELEASED and PARTIAL stop being the same

**After a PARTIAL**, ownership was never given up, so relocking needs no factory reset:

1. Devices → that IMEI → **Funga** first. See the trap below — this step is not optional if
   the row currently reads *imeachiwa*.
2. Devices → that IMEI → **Token**. Do **not** use *+ Sajili simu*: see the second trap.
3. `adb shell dpm set-device-owner com.samaritantechs.hooploanlock/.LockAdmin` — it will
   answer *"already set"*, which is the expected reply here, not a failure
4. The enrol broadcast with that token, exactly as at the bench
5. Watch for *imefungwa* before boxing it

> ### Two traps when re-enrolling an IMEI the register already knows
>
> Both were found by reading the code, not by a handset — which is the only reason they are
> written here rather than discovered on a bench day.
>
> **1. Enrolling against a RELEASED row quietly kills the phone fifteen minutes later.**
> `retire` in device-core is simply `state === 'released'`, so a released row tells the
> handset to unlock, unharden and stop beating. The provisioning **handshake does not carry
> `retire`** — `hello()` returns command, state and the words, and nothing else — so the
> enrol looks perfect at the bench, the phone appears on the register, and everyone boxes it.
> The first real beat, up to fifteen minutes later, hands it back. Lock the row (or set it to
> anything other than *released*) **before** provisioning, and the trap never opens: a phone
> enrolled against an `enrolled` or `locked` row gets a sane instruction from its first beat.
>
> **2. `+ Sajili simu` gives no token for an IMEI already on the register.** `deviceEnrol`
> mints one only for IMEIs it does not already have (`fresh = list.filter(i => !have.has(i))`)
> and counts the rest as `alreadyOn`. So re-registering a known handset returns success with
> an empty `provision` list, and the operator is left looking for a token that was never
> minted. Use the **Token** button on the row instead, which is the deliberate way to read
> back the credential a phone already owns.
>
> **After a Futa neither applies**: the row and its history are gone, so *+ Sajili simu* does
> mint a fresh token, and the new row starts as `enrolled`, which is safe to provision
> against. That is the cleanest way to start a handset over — reset the phone, Futa the row,
> register it as if it were new stock.

**After a genuine RELEASED, step 2 will be refused, and relocking needs a factory reset.**
Android only lets an app become Device Owner on a phone with no accounts set up — out of the
box, or straight after a reset. A released handset that has since been used has accounts on
it, so `set-device-owner` fails and there is no way round it. That is not our rule and we
cannot engineer past it.

So **Achia is one-way from the handset's side.** Releasing is cheap; taking it back costs a
wipe. Worth knowing before releasing a phone you meant to keep locked.

**A real RELEASED also means the app can be uninstalled** — `adb uninstall
com.samaritantechs.hooploanlock`, or from Settings. That is what handing a phone back means.
After a PARTIAL it still cannot, and the reason is worth being exact about: it is not our
`setUninstallBlocked`, which was dropped along with everything else. Android refuses to
uninstall an app that is *still the active device owner*, whatever that flag says
(`DELETE_FAILED_DEVICE_POLICY_MANAGER`). Clear the other admin and it goes.

**Whether the phone is still talking to us afterwards depends on which release it was**, and
the difference matters when you are deciding whether to send somebody with a cable:

| | Token | Beating | Office can still reach it |
|---|---|---|---|
| **Achia**, step-down refused | kept | yes | **yes** — it retries the release every beat, and can be re-locked from the portal |
| **Achia**, step-down took | kept | no (retired) | no — and it does not need to be |
| **adb RELEASE**, either result | cleared | **no** | no — the token is gone, so it has nothing to say. Re-enrol it there and then, at the bench |

A released phone **never self-locks again** either way: the offline grace is switched off on
the handset the moment a release is ordered, so one that spends a week out of coverage cannot
lock itself for a loan that is already closed.

---

## Do not rehearse on your own phone

Establishing Device Owner requires a handset with **no Google account and no screen lock** —
Android permits it only on a phone straight out of the box or straight after a factory reset.
So a personal phone cannot be enrolled without **wiping it first**, and after a genuine
release it cannot be re-enrolled without wiping it again.

Use a spare handset from stock. There is no version of this rehearsal that is safe on a phone
with anything on it you want to keep.

---

## What this cannot do

Stated plainly, because a security feature oversold is worse than none.

- **It cannot reach a phone that was never provisioned.** A handset that walks out of the
  store before the station touches it is an ordinary phone. This protects stock we have
  processed, and nothing else.
- **A factory reset before provisioning wipes us.** After provisioning, reset is blocked —
  but an unenrolled phone is just a phone.
- **A determined attacker with the bootloader unlocked can flash the phone clean.** Device
  Owner survives ordinary resets, not a full firmware reflash. This raises the cost from
  "hold power and pick Reset" to "have the tools and know how"; it does not make it
  impossible. What a wiped phone runs into next is the section *After a wipe* below.
- **Emergency calls always work.** Not negotiable, not a bug, and in most places the law.
- **A stolen token lets that one handset lie about its own status.** It cannot read the
  register, reach another IMEI, or change what the office decided — `state` is never writable
  from a phone. That asymmetry is the security model.
- **Releasing drops *our* ownership, and only ours.** A second admin on the handset — Samsung
  Knox Guard, on Watu-sourced stock — stays, and only whoever registered it can clear it.
  Worth stating carefully, because it was tested on 28 Aug and turned out **not** to be the
  obstacle it looked like: Knox Guard being present did not stop `clearDeviceOwnerApp`
  succeeding on that A07. Our release works alongside it. What we still cannot do is remove
  *their* admin, which is a different thing and has never been ours to do.
- **A released phone is genuinely released.** Once ownership is given up, the app can be
  uninstalled and the phone factory reset — by us, by the customer, by anyone holding it.
  That is the correct end of a cleared loan and not a hole in the lock, but it does mean
  **Achia** is one-way from the handset's point of view: relocking it is a fresh enrol at a
  bench, not a button in the office.
- **The first handset found three bugs the CI could not.** It compiles in CI; that has never
  been the same as tested. Expect a new model of phone to find something.

## After a wipe — Factory Reset Protection, named by the office

> *"does our lock persist through OS rebootings of (Flashing ROMs / Fastboot flashing, Odin
> (Samsung), SP Flash Tool, Fastboot/ADB commands)"*

It does not, and no app can. This app lives in the data partition, and a recovery wipe, an
Odin flash with CSC, or `fastboot -w` replaces it. What **does** outlive those is the FRP record
in the persistent partition, which they leave alone. A Device Owner may write that record
without any Google account being signed in on the phone (`setFactoryResetProtectionPolicy`,
Android 11+, Google services present). After any such wipe the setup wizard then demands one of
the accounts the office named before the phone is usable.

**Where it is set:** Portal → Settings → `DEVICE_FRP_ACCOUNT_IDS`. It takes each Google
account's numeric **ID**, not its address: sign in to the account (the office chose
`hope.pmo24@gmail.com`), open the People API's `people.get` reference page, *Try this method*
with `resourceName = people/me` and `personFields = names`, and the answer's
`"resourceName": "people/1234…"` is the ID. Several, comma-separated. Whoever holds that
account's password (and its 2-step codes) is who can set a wiped phone up again, so it is a
company account, not a person's.

**How it reaches the fleet:** on every beat and on the provisioning handshake, like the lock
screen's words — so a phone that was already out takes it on its next beat, no re-enrol, no
cable. The phone applies it only when the list changes, and reports what the system made of it
(`frp` on the beat: `set:N`, `cleared`, `unsupported:android<11`, `unsupported:no-gms`,
`error:…`). The Devices pane shows it per phone and counts the fleet, because *sent* is not
*fenced*: a phone below Android 11, or without Google services, is not protected and says so.

**What it does not beat, said plainly:** a MediaTek *Format all* in SP Flash Tool erases the
persistent partition too; leaked flashing tools exist for the cheap chipsets; a phone that was
never provisioned has no policy. For Samsung stock the firmware-level answer is Knox Guard,
which sits under this, not instead of it.

**And the customer:** the policy decides who can pass *setup after a wipe*, nothing else. They
add and use their own Gmail day to day exactly as before. **Achia clears it** — both the
retiring beat (an empty list) and `unharden` itself, so the cable release and the fourteen-day
self-release take the fence off too — and from then on their own account protects their phone
the ordinary way. A blank setting clears it on every phone at its next beat; an unreadable
settings table sends nothing, so a wobble can never strip the fleet's protection.

Schema: `db/migrations/RUN-ME-2026-09-18-device-frp.sql` adds `devices.frp`; every path works
without it (the beat drops the column from its write, the pane reads without it and simply
cannot count the fenced phones).

## A locked phone that is switched on again

> "then if a locked phone is restarted give grace period of 5 minutes so that one can connect
> data or wifi — dont leave any loophole of unlocking a phone thats already locked and awake
> and got the grace period already"

A locked handset draws its pinned screen the moment it finishes booting. That screen is also
why a phone could be stuck for good: it sits between the customer and the Settings toggle, so a
customer who has **paid** cannot turn wifi on, the handset cannot call home, and it never hears
that the office released it hours ago. The only way back was a cable.

So a power cycle now buys a few minutes of ordinary use — long enough to pull the shade down
and turn the radio on, and no longer. A toast says so, in both languages, in the one moment
somebody is certainly looking at the screen.

### The three fences

**1. It is only ever opened at boot.** Never from a beat, never from an unlock that failed,
never while the phone is awake. A locked handset in somebody's hand has no path to a window;
the only way to ask for one is to power-cycle, and that is fence 2's problem. An app update is
deliberately *not* a boot — `SelfUpdate` installs on our schedule, so counting it would spend
a customer's window on something they never asked for.

**2. It is rate-limited, and the clock survives the reboot that would reset it.** The stamp
goes into `SharedPreferences` when the window **opens**, not when it closes, so a process killed
mid-window still counts it as spent. Switching the phone off and on again — the first thing
anybody tries — finds that stamp and locks immediately. A clock wound *backwards* reads as
"not yet", never "long enough", because on a locked phone the customer holds the clock.

It is a rate limit rather than a one-shot on purpose. A paid-up customer somewhere with no wifi
in reach spends their window and gets nowhere; if that were the only one they ever got, the
handset would be bricked by the very mechanism meant to save it. One window per period is
enough to be a way out and far too little to be a way of using the phone.

**3. There is no third fence any more (APK 1.13.4).** Until 1.13.3 the window ended the instant
the phone reached the office — "the purpose served" — and a phone that already had a network
reached it in the first second, so its window was one beat long: no window at all. *"We need to
return the grace period since a locked stock with our lock needs to give time no matter the
buttons"* / *"both grace period and buttons should work."* So the window now runs its full
`DEVICE_BOOT_GRACE_MINUTES` on its own clock, on **every** locked phone, online or not: the beat
does not count as the window served, a lock order the office restates is remembered but puts no
screen up while the window stands, and `Guard.enforce()` locks the screen the moment the minutes
are up — on its timer, on every beat and on every job run. (1.13.3 did this for unsold stock
only; 1.13.4 for all.) The toast on unsold stock says what it is getting — *Dakika 5 za
matumizi, kisha simu inafungwa tena* — and on a sold phone still says to switch a network on.
What bounds it is fence 2: one window per `DEVICE_BOOT_GRACE_EVERY_HOURS`, opened only by a real
boot, and the stamp survives the reboot that would reset it. Five minutes a day is a way to reach
the office and to switch a network on, and far too little to be a way of using the phone. A
bench that restarts the same phone several times in a day gets one window unless that setting is
lowered.

And it closes even when nothing remembers to close it: an in-process timer for the ordinary
case, plus `Guard.enforce()` on every beat and every job run for the case where the process
does not survive. A window that fails to close is a phone that is not locked.

### The two numbers

| Setting | Default | What it means |
| --- | --- | --- |
| `DEVICE_BOOT_GRACE_MINUTES` | `5` | How long the window is. **`0` switches it off entirely** — a typo or a blank falls back to the default instead, so a mistyped value can never silently disarm the lock. |
| `DEVICE_BOOT_GRACE_EVERY_HOURS` | `24` | How often one may be opened. |

Both live in **Settings**, like the beat pace and the offline grace — how long a customer needs
to find the wifi toggle is a business judgement that should never need a release to revisit, and
it has to reach handsets already in pockets.

One interaction worth knowing: the offline self-lock stands down while a window is open.
Without that the feature would be dead on arrival — the window opens at boot, the first beat
fails because having no network is the entire reason it opened, and that failure would
self-lock the handset that has been silent longest, which is exactly the paid-up customer this
exists for. The self-lock is deferred by the length of the window, never skipped.

**Requires APK 1.11.0 (versionCode 13) or later.**

**The two buttons below (APK 1.13.0) do not replace it — both work.** The window is the minutes
a locked phone gets after a restart; the buttons are how a *locked* screen gets its radio on
without one. On a phone with a second lock on it the window opens onto Knox Guard's screen (and
Watu's own data switch), which is why the buttons had to exist at all.

## Wi‑Fi and data, from the locked screen itself

> "we don't have the grace period to go switch on wifi or data since theirs beats the phone in
> seconds after power on. so we need to give both the wifi and data buttons on top of our lock,
> leaving the grace period behind."

Watu's Knox Guard lock now sits on the same handsets and takes the screen within seconds of
boot, so the five-minute window above opens onto a screen the customer cannot use either. Our
screen stays on top of theirs — so the toggles live on ours. Under the emergency button, from
APK **1.13.0** (versionCode 27):

| button | what it does |
|---|---|
| **Washa WiFi / Wi‑Fi on** | switches the radio on *itself* (a Device Owner may; an ordinary app has been refused since Android 10) — a radio that is on rejoins any network the phone already knows with nobody typing anything — then unfolds a **network picker on the blue screen itself** (1.13.2): the networks in range as white rows, a name box and a password box for when the system gives no list (location off), *Unganisha / Connect*, and *Mipangilio / Settings* for the full Wi‑Fi settings through the door as the last resort. The join is ours too — `addNetwork`/`enableNetwork` stayed open to Device Owners when Android 10 closed them to ordinary apps. **Why not the system's panel:** on this fleet it answers *Unlock to view networks* — Samsung hides the list while the device counts as locked, and with Knox Guard on the handset it always does; nothing we allow changes that |
| **Data za simu / Mobile data** | opens the system screen that carries the mobile-data switch. There is **no API** for an app, Device Owner or not, to flip mobile data itself, and *which* screen carries the switch differs by Android (the internet panel on AOSP; **Data usage** on Samsung's One UI), so the button **cycles**: first the internet panel, then Data usage, then Mobile network — each press the next, and the line under the buttons says so. Two minutes later a press starts at the panel again |

A line under the buttons says whether the phone can hear the office right now, and what a press
did (*WiFi imewashwa — chagua mtandao*, *Mtandao upo*, or — when nothing opened — that Wi‑Fi,
once on, joins a known network by itself).

**The phone speaks the moment it can.** The locked screen watches connectivity and beats the
instant a network comes *back* (twice: at once, and again twelve seconds later for a slow DNS or
a captive portal), so the unlock, release or shift the office already ordered lands in seconds
rather than at the next quarter-hour — which is what the boot window was really for. A phone
that was already online when its screen went up beats no more than it did before.

**How the panel opens at all: a door, open for the press.** The panels are Settings activities,
and the locked activity is `singleInstance`, so they start in a *new* task — which lock task
refuses, silently, from any package not on the allowlist. So `com.android.settings` (and
`com.android.phone`, which hosts the mobile-network screen on Android 9 and older) is put on the
allowlist **for the press and no longer** (`LockAdmin.allowSettings`): opened as the button is
pressed, shut by every road back to the blue screen — its own return after **90 seconds** (an
in-process timer, backed by a `BeatJob` one-shot that survives the process being killed behind
Settings), the moment a network comes up, the customer backing out — and by an unlock, a release,
and unconditionally whenever a locked screen is created. It is **never** held open from `harden()`:
that would change every phone in the field the moment it self-updated, let any Settings screen
the *system* launches on a locked phone join the lock, and — the subtle one — leave the phone
pinned to the Wi‑Fi screen after an unlock, because `stopLockTask()` only ends lock task from the
root task and a re-`startLockTask()` had quietly made Settings the root. Shutting the door is
also what finishes the panel's task: the system clears a locked task whose package leaves the
allowlist. The screen still re-pins itself on **every** return, as it always did — 1.13.0 briefly
asked "already in lock task?" first, and on a phone that also carries Watu's Knox lock the answer
is yes because of *their* task, so the blue screen stayed behind theirs until a reboot (1.13.1).
While the door is open the customer may flip the Wi‑Fi switch inside the panel themselves (the
13+ restriction that greys it is lifted for the press and put back with the door), and a beat
that restates "locked" does not drag the screen back over a panel while a password is being
typed — the return is the screen's own timer, the network coming up, or the `BeatJob` backstop.

**What the door may not be used for.** While it is open, and only then, the app holds a few
restrictions that cost the office nothing: no hotspot or tethering off a locked phone, no
*Reset network settings* (which would forget every Wi‑Fi and leave the phone unable to call
home), no clock change (the boot-window rate limit and the network-back beat keep time by it —
the buttons themselves run on the monotonic clock), no force-stop / clear-data of any app from the
Apps screen, no sideloading. **Deliberately not `DISALLOW_DEBUGGING_FEATURES`**, the obvious one:
applying it writes `ADB_ENABLED=0` as a side effect and nothing turns it back on — and the cable
RELEASE on a locked handset (§ *Bringing one back*), the office's own recovery when the air cannot
reach a phone, *is* adb. What a holder can do beyond that is bounded by the platform: a Device
Owner is a **protected package** — uninstall, disable and clear-data are refused by the system,
force-stop is hidden in Settings — a full lock task cannot be stopped from the shell, and every
restriction we already hold (no factory reset, no safe boot, no airplane mode, no Wi‑Fi off on
13+) stays held. The emergency dialer is untouched: nothing pulls the screen back over a call.

**What it honestly costs.** A holder who reaches the internet panel can turn mobile data *off*
as well as on, and can forget saved Wi‑Fi networks one by one (blocking that would block joining
one, which is the whole point). Both leave a phone that never calls home — the same state as
staying out of coverage or pulling the SIM, which was always available. And Developer options are
reachable during the 90 seconds, as they were during the old five-minute window; adb cannot
remove a Device Owner, stop its lock task or clear it, and the cable release depends on adb
staying possible, so that is accepted with eyes open.

**Untested on hardware**, like every lock-app change here (there is no device in this loop): the
compile is CI's; the first real check is one locked A07 after it self-updates — press each
button, watch the line under them, and watch the register flip within seconds of the network
coming up.

## Phones already in the field, on an older APK

> "remember some phones locked with previous apk have gone to field already
> so whenever we update keep in mind they should be able to be unlocked and everything"

A handset in a customer's pocket cannot be updated on demand. It updates when it feels like it,
and a phone that is **locked and offline may not update for weeks** — so every version of this
server has to keep talking to every version of the app that has ever shipped, and above all has
to keep being able to **unlock** one.

### The beat is the contract, and it runs one way

The app reads the fields it knows **by name** and ignores everything else. So:

- **Adding a response field is always safe.** `bootGraceMinutes` and `bootGraceEveryHours` are
  invisible to every build before 1.11.0, which simply never looks for them.
- **Renaming or dropping one is never safe.** It would not fail loudly — it would quietly stop
  unlocking phones, and nobody would find out until a paid-up customer complained.

These names are read by builds that are in customers' hands right now:

```
ok · command · nextBeatSeconds · graceHours · message · helpPhone · reason · brand · imei · retire
```

A test asserts every one of them is still sent, and a second test drives the oldest beat there
is — token and a state, none of the fields later versions send — through lock, unlock and
release. Changing a name there is not a refactor; it is a decision to strand every handset older
than the change, and the suite will say so.

### A settings wobble can no longer take the fleet dark

Three reads of `settings` hang off every beat: the lock screen's words, the offline grace, and
the boot window. Every one of them **decorates** the answer; none of them decides whether a
phone locks or unlocks.

They were unguarded, so a settings table that was slow, migrating or briefly unreachable threw
straight out of the beat — a 500 to the handset. A handset that gets a 500 does nothing at all,
so the phone stays exactly as it was; for a **locked** phone whose owner has just paid, that
means stays locked, and the whole fleet with it, for as long as the wobble lasts, over a brand
name and two numbers.

The reads fail soft now. An outage costs the lock screen its custom wording and turns the boot
window off. It can no longer cost anybody their unlock.

One asymmetry worth knowing: `readSettings` returns **null** for "could not ask" and an **empty
list** for "asked, nothing set", and the two are handled differently on purpose. Everything
degrades towards the phone staying as locked as it already is — except the boot window, which
would degrade towards *opening* a door, so an unreachable settings table means no window at all.
An unset key still falls through to five minutes.

## The bench bug that looked like a wrong batch

The hub command is one line: **install → set-device-owner → broadcast**. The last two are
milliseconds apart.

The batch claim used to read the handset's IMEI **before anything had granted
`READ_PHONE_STATE`** — `harden()` ran only inside `adopt()`, which is *after* a successful
claim. So a phone being provisioned for the first time could not name itself, the claim failed,
and the operator was told **"NOT IN THIS BATCH"** about a batch that was perfectly fine.

Running the same command a second time worked, because by then the handset was already Device
Owner and `onEnabled` had hardened it. The two runs are distinguishable in the terminal output:

```
Success: Device owner set to package ...        →  result=5  NOT IN THIS BATCH
... device owner ... is already set             →  result=1  ENROLLED
```

Same phones, same batch, same APK, minutes apart. It cost a morning, twice, because it looks
exactly like a mistyped IMEI.

**Fixed in 1.11.2 (versionCode 15):** the claim path calls `LockAdmin.harden()` itself, before
asking the phone which handset it is. `harden()` is idempotent and returns immediately when we
are not Device Owner, so it costs nothing on a phone that was already provisioned.

And because the grant is applied by the system rather than by us — and the process this receiver
runs in was started by the broadcast itself — the very first read can still come back refused on
a handset that has been Device Owner for a few hundred milliseconds. The read is retried twice,
600ms apart. That is free: the claim already runs off the main thread under `goAsync()`.

A handset that genuinely cannot read its IMEI still refuses rather than guessing, and now says
so in those words instead of blaming the batch.

## Ordered locked, never once spoken — the alarm

A **pending** lock means "told, waiting for it to confirm": a phone that will report in within
the quarter hour. This is not that.

A row in this state has **never contacted us at all**, in its whole life on the register, and the
lock ordered against it was never heard by anything. The office is looking at a row that says
`locked` about a phone playing YouTube.

### How a phone gets here

Provisioning half-succeeded. The register minted a token, and the broadcast that would have
written that token **into the phone** bailed out — nearly always because `set-device-owner` was
refused:

```
Not allowed to set the device owner because there are already some accounts on the device.
```

**The trap is the token.** `enrol_token is not null` proves the **server** has an identity for
that IMEI. It never proves the **phone** received it. A row can carry a token, read `locked`,
and be a completely uncontrolled handset.

One in this state was shipped to a customer before anybody noticed. There is no remote fix:
Device Owner is granted over a cable, on a handset with no accounts, and by no other route.

### What the pane does now

A red banner above the table, counted server-side, with a button that filters to exactly those
rows. It is deliberately **not** a sixth tile — the five tiles partition the fleet, and this is
not a kind of phone, it is a kind of mistake.

### The account that is easy to miss

`Settings → Accounts` is not always the whole story. One handset refused ownership with a single
account that never appeared as a Google account:

```
Account {name=Meet, type=com.google.android.apps.tachyon}
```

Google Meet/Duo creates its own account. So does Samsung, and so do Outlook and OneDrive. Ask the
phone rather than trusting the Settings screen:

```
adb shell dumpsys account
```

**Read the count at the very top, and nothing else:**

```
User UserInfo{0:Owner:4c13}:
  Accounts: 0            <- this line is the answer
```

`Accounts: 0` means the phone is clean; go straight to `set-device-owner`. Anything higher and the
accounts are listed immediately beneath that line as `Account {name=…, type=…}`.

**`RegisteredServicesCache` further down is NOT a list of accounts.** It is every app on the
handset that is *capable* of creating one, and on a spotless phone it still prints twelve entries
including:

```
ServiceInfo: AuthenticatorDescription {type=com.google.android.apps.tachyon}, ...
```

That line means Meet is installed. It does not mean anyone is signed in. Reading it as an account
sends an operator uninstalling apps on a phone that was ready to enrol — do not grep for
`Account`, read the count.

**Meet/Duo re-adds itself.** On the handset that caused all this, the account history showed it
removed twice in one morning:

```
-1,action_called_account_add,2026-09-01 09:06:43,10232,accounts,0
-1,action_called_account_remove,2026-09-01 09:09:18,10213,accounts,1
-1,action_called_account_remove,2026-09-01 10:13:55,10213,accounts,2
```

`10213` is tachyon's uid, from that services list. So remove the **app**, not the account, or it
can beat you back to the handset between your check and your command:

```
adb shell pm uninstall --user 0 com.google.android.apps.tachyon
```

Then `set-device-owner`, then the enrol broadcast.

**The rule this all reduces to: a phone is not protected until the register shows it has spoken.**
Not when the terminal says Success — that scrolls past and lies by omission.

### Bringing one back — the recovery, step by step

This is the whole process for a handset that got out in this state and has been returned. It was
written against `351388336892959`, which shipped without Device Owner and has come back.

Nothing on the register needs undoing first. The row already carries this phone's token, and a
batch hands a **known** IMEI its **existing** token back — the same identity, not a new one. The
`tayari` chip in the Sajili simu drawer is that fact on the screen.

**1. Decide the state you want it in before you plug it in.** The row says `locked`, so the moment
this phone enrols it will lock itself on its first beat — the register doing exactly what it was
told, months late. If the customer is current, press **Fungua** on the row *now*, before step 3.
If they are in arrears, leave it: locking on the first beat is the outcome you wanted all along.

**2. Clear the accounts, and check rather than trust.**

```
adb shell dumpsys account
```

Read the **`Accounts:` count at the top** — see above for why that line and not the
`RegisteredServicesCache` list under it. `Accounts: 0` and you are done with this step.

Anything higher: the accounts are named under that line. Remove a Google or Samsung one in
Settings, and uninstall Meet/Duo rather than removing its account, because it re-adds itself:

```
adb shell pm uninstall --user 0 com.google.android.apps.tachyon
```

If a real signed-in Google account will not come off, factory reset and **skip the sign-in**.

**3. Enrol it.** Portal → Devices → **Sajili simu**, paste the IMEI on its own, copy the hub
command, run it in `cmd`.

**4. Read both lines, not one.**

```
Success: Device owner set to package com.samaritantechs.hooploanlock/.LockAdmin
Broadcast completed: result=1, data="ENROLLED - reporting in now; ..."
```

You need **both**: `Success: Device owner set` for *this* handset, and `result=1`.

**What the terminal will actually tell you if ownership failed is `result=3 NOT DEVICE OWNER`.**
It cannot say ENROLLED — `EnrolReceiver` checks ownership first and returns before it ever looks
at a token. So the terminal is not what lied the first time round.

**The register is.** `Sajili simu` mints the token the moment you paste the IMEI, not when the
phone answers, so the row reads as enrolled — and can be ordered locked — for a handset that has
never spoken once. That is the whole reason the never-spoke alarm exists, and why step 5 is the
step that counts.

Match them by handset, not by position on the screen. On a hub every phone prints its own
install/ownership/broadcast lines and they interleave, so "the line above" is simply whatever
scrolled last. With one phone on the cable — which is how a returned handset should be done —
there is no ambiguity.

**5. Confirm on the register, and that is the only confirmation that counts.** The row must leave
the never-spoke alarm and show a `last_seen` within the quarter hour. Until it does, the handset
is not protected, whatever the terminal said.

## The bench command that always had to be run twice

```
Success: Device owner set ...
result=5  "CANNOT REACH THE OFFICE ... [java.net.UnknownHostException:
           Unable to resolve host "hoop-pmo.vercel.app"]"
(the identical command again, a minute later)
result=1  "ENROLLED"
```

The second run was never fixing anything. `UnknownHostException` is DNS, and DNS is not ready the
instant `adb install` finishes on a handset whose wifi was joined moments earlier — it is still
associating and being validated. The broadcast fires inside that window, and the app used to give
up on the first miss. So every bulk bench was run twice, and the operator learned to expect it.

From **v17** the claim waits: it retries for up to 30 seconds, pausing 2.5s between attempts,
until the phone can resolve the office. One run enrols the hub.

It waits **only** for a failure that means the office never spoke. A refusal — wrong IMEI, stale
batch — is an answer, and asking again cannot change it, so those still come back instantly with
the message they always did. If the 30 seconds run out, the message now says how long it waited,
which turns "no wifi" from a guess into a finding:

```
CANNOT REACH THE OFFICE from this handset after waiting 30s - it has no wifi or data
(a USB cable does not give it a network). Join it to wifi, watch for the wifi icon,
then run the same command again.
```

The ceiling is not arbitrary. A background broadcast is killed at 60 seconds, and a killed
receiver prints `result=0` with no data — which reads exactly like success and is strictly worse
than the failure this fixes. 30s of waiting plus a last attempt spending its full 12s connect and
12s read timeouts is 54s, and a test holds that sum under 60.

---

## Shift — moving a handset to HOPE, or taking one from them

> "another button for shift so that hoop can shift a device to hope and viceversa saving
> re-enlorrment energy"

The same signed APK now serves two companies: this register, for customer-financed
handsets, and HOPE's, for staff phones (`hope-pmo-v2`, `docs/DEVICE-LOCKING.md`). Moving a
handset from one to the other used to mean **Achia** — which calls `clearDeviceOwnerApp`,
and Device Owner is refused while any account is signed in, so a handset that has been in
an agent's hand for months needed a **factory reset** just to change which office it
answered to.

**Shift never lets go of ownership.** The phone reads an order on its own next beat — a
server and a batch, exactly like a lock order — and moves itself.

### Sending a handset away

**Locking** pane → tick the phones → **↔️ Hamisha / Shift** → press **Hamisha**. Nothing is
typed. The server asks HOPE's server for the batch itself, over `/api/shift-batch`, and the two
servers recognise each other by **`DEVICE_SHIFT_SECRET`** — the same value set as an environment
variable on *both* Vercel projects (hoop-pmo and hope-pmo-v2), then both redeployed. Any long
random string; it never appears in a browser or a database row.

> *"Transferring at locking says weka msimbo wako wa ofisi nyingine without even where to
> write it, yet I said it needs no prompting anything."* That toast is the server saying
> `DEVICE_SHIFT_SECRET` is **not set** on this deployment, so it fell back to the older path:
> the operator's own HOPE access code, typed once and kept on that device only. The box for it
> lives under *Change something* and used to stay folded while the toast asked for it — the
> fold now opens, the field is shown with the cursor in it, and the toast says why. Set the
> secret on both deployments and the fallback is never reached.

There is no login shared between the two companies beyond that secret — the only thing that
crosses to the handset is what a bench enrolment already sends: the phone proving its own IMEI
against a batch. A batch copied by hand from HOPE's Sajili simu still works, under the same fold.

Nothing moves yet. The order sits on the row until the phone's own next beat, then the row
here reads `Imeachiwa / released`, with a reason naming the shift.

### Receiving one from HOPE

Enrol it here first — **+ Sajili simu**, same as any new stock — and hand HOPE's admin the
**batch** it gives back. That is the one thing they need from this side. Once they place the
Shift order on their end, the phone claims its token here on its own next beat.

**A locked phone arrives locked, not blank.** If HOPE's row for that IMEI was `locked` or
`lost`, this register's fresh row is stamped the same way the moment the claim lands — an
officer who left with company property does not become an ordinary phone in service just
because it crossed a company boundary. Only that direction is trusted from an incoming
claim: `locked` and `lost` only ever add restriction, and only onto a row this register has
not yet formed its own opinion about.

The whole mechanism — `Shift.java`, the beat's `shift` field, `dev_claim`'s state carry — is
one class serving both companies; see its own comments in `android/lock` for the detail, and
`hope-pmo-v2`'s `docs/DEVICE-LOCKING.md` for that office's side of the same procedure.

**Handsets on lock app 1.11.8 or older never receive a shift order at all** — nothing
breaks, the order simply sits on the row until the phone updates.

Run `db/migrations/RUN-ME-2026-09-15-device-shift.sql` before any of this: until it runs,
Shift does nothing — not fails, does nothing — the same as every device migration before it.

---

## Sold to HOPE: the handover happens by itself

> "transfereed stock from Hoop to Hope should switch lock logo to Hope and appear in Hope
> Unlocking too" — "am not seeing that device at unlocking in both hoop and hope"

A handset sold to **HOPE MICROCREDIT** is HOPE's from that day: HOPE finances it onward, HOPE's
desk unlocks it when the customer pays, and the locked screen should carry HOPE's mark and
HOPE's number. Until now that move was somebody remembering to tick the phone and press
Hamisha, and nobody did — so the phone stayed here, locked from this bench, invisible to
HOPE, showing a HOOP number to a customer HOOP could not help. The owner's own example: sold
29 August, locked here 21 September, on neither Unlocking pane.

**The sale is the order now.** `api/_lib/handover.js` reuses Shift exactly as it is — same
columns on the row, same beat, same `Shift.java` on the phone — and only changes who writes
the order and when. Two halves, because of where each has to run:

1. **Queue** — the moment the sales book says a phone went to the partner, its row is stamped
   with the other office's address and *no batch yet*. The phone hears nothing (the beat only
   hands over an order that has both). This is the only half the **sales upload** runs: one
   keyed write, no reads of the register, no call to another company, and it never fails an
   upload. The upload's result says how many it queued.
2. **Complete** — the next **Devices** or **NEW STOCK** open, or an enrolment, asks HOPE for
   the batch server-to-server (`/api/shift-batch`, under `DEVICE_SHIFT_SECRET`) and writes it
   onto the queued rows. Throttled to once a minute per running instance, bounded to eight
   seconds, and every failure is a sentence on the pane — the secret not set, HOPE
   unreachable, the migration not run — never a hang and never silence. **Hamisha sasa /
   Hand over now** on the strip does the same step without waiting for the throttle.

**Where the sale is read from:** `hoop_sales.client_name` — the buyer of record, the same
name NEW STOCK prints in *Mteja*. `DEVICE_HANDOVER_BUYER` (Settings) names the buyer(s) that
mean "hand it over"; blank means HOPE MICROCREDIT, matched as *contains* so a suffix like LTD
still counts, `none` switches the whole thing off. `DEVICE_SHIFT_PARTNER` is the address it
goes to — the Hamisha drawer reads it from the same setting now, rather than carrying its own
copy.

**Three moments queue a phone**, because the sale and the enrolment arrive in either order:

| when | what happens |
|---|---|
| a sales upload lands a partner sale for a phone already on the register | queued on that slice; completed on the next open |
| `+ Sajili simu` enrols a phone the book already sold to the partner | queued **and** completed right there, so the phone's very first beat carries it to HOPE — locked, if Funga was pressed first, which is the order this bench works in |
| NEW STOCK is opened | every phone the sales book says is the partner's and that is still answering here is queued — which is what catches every sale that landed before this existed |

**What the rows say.** *inasubiri batch ya HOPE* (queued, waiting for the batch) and
*inahamia HOPE* (ordered; it moves on its next beat) under the state on both Devices panes
and on NEW STOCK; *imehamishwa · HOPE* once it has gone (NEW STOCK's own tile counts these as
**Zimehamishwa**, not as *achia* — nobody's loan ended). *app ya zamani* beside a pending
order is the one case that sits for ever: a lock app older than 1.11.9 never reads a shift
order; update it by cable. A phone that has gone refuses every order from here — *This phone
was handed to the other office; lock, unlock or release it from that portal* — so the bench
cannot write a lock nothing will ever collect.

**The batch is renewed — for a phone that is here.** A batch is refused by either office after
24 hours, silently, and a phone sold to HOPE and boxed for a week would otherwise carry an
order it could never honour. An order older than 20 hours gets a fresh batch on the next open,
same office, same row (*batch mpya* in the row's history) — but only when the handset has
beaten this office **since** the order, within the last three hours, and its app can read an
order at all. A phone that moved and whose *dev_shifted* was lost never beats here again, so
it is never renewed (each renewal was re-enrolling — and reviving — HOPE's row); a boxed phone
is renewed on the first open after it wakes, not every twenty hours in the dark. A phone that
beat here well after its order and is still here shows **haijahama** (did not move): an app
too old to read the order, or a claim HOPE refused — look at it, it is not merely slow.

**The latest sale decides, and a phone that came back is not sent back.** `hoop_sales` keeps
one row per receipt, so a handset HOPE handed back and the shop re-sold in September still
carries its August HOPE sale; only the **last** sale per IMEI counts. A phone that arrived
from HOPE (its row says `enrolled_by SHIFT:HOPE`, stamped at the moment it arrived, with any
stale order wiped off the row) is never queued on the strength of a sale dated on or before
that arrival — the panes compare the dates, the upload simply never queues an
arrived-from-partner row. And HOPE's own Hamisha back to us (`/api/shift-batch` enrolling as
`SHIFT:HOPE`) runs none of this: the first cut queued the phone inside HOPE's request, called
HOPE from inside HOPE's call, and ordered it straight back — it ended up released on both
registers. A new HOPE sale dated after the return is a new handover, as it should be.

**Who writes the order.** The panes complete a queued handover as a piggyback only for a code
that could have pressed Hamisha itself (ADMIN, or a code holding the lock bench); the
Unlocking desk's search sees the queue and writes nothing. A piggyback order is the system's
(`actor: auto`), with the opener named in the reason. When two running instances ask HOPE for
the same phone in the same minute, the first answer written wins and the second is not
counted — two batches for one phone was a claim refused in silence.

**Where the secret may go.** `DEVICE_SHIFT_PARTNER` is an editable setting, and the next open
POSTs `DEVICE_SHIFT_SECRET` to whatever it names — so it is held to an allowlist: the hosts
this family of deployments runs on, or `DEVICE_SHIFT_PARTNER_HOSTS` (comma-separated
hostnames, an env var on Vercel) when an office moves. An address off the list is refused by
name on the pane and nothing is queued to it; the Hamisha drawer can still send a phone there
with a **pasted** batch, which needs no secret. Before the shift migration both panes say the
partner's phones cannot move yet, instead of nothing.

**What HOPE sees.** The row is on HOPE's register the moment the batch is minted — enrolled by
`SHIFT:HOOP`, with the model this register knew — so it is in HOPE's Unlocking pane before the
phone has even moved. It arrives locked if it left locked. HOPE's next beat carries HOPE's
words and HOPE's mark; from lock app **1.12.1** a screen that is already up redraws the mark
too, instead of keeping HOOP's until the phone was unlocked and re-locked.

**What this deliberately does not do:** touch a released phone (nothing is listening), place
a second order on a row that has one, or make the upload wait on another company. And the
Unlocking desk now sees live, confirmed-locked phones **first** — the bench order (problems
first: written off, unconfirmed, silent) buried a beating customer handset under a shelf of
boxed stock and the 500-row cut then dropped it, which is the other half of "not seeing that
device at unlocking".
