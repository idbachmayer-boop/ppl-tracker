# CLAUDE.md — ppl-tracker

Single-file PWA. `index.html` is the whole app: HTML + CSS + inline JS, no build step, no
dependencies. Keep it that way — it's what makes the app installable and offline-first.

Live: https://idbachmayer-boop.github.io/ppl-tracker/ · Deploy: push to `main`, Actions publishes.

## Before every push

```bash
npm test
```

A red suite blocks the deploy in CI. Run it locally first anyway — the feedback is instant and the
failure names the behaviour that broke. Add checks for what you change; the suite is the only thing
standing between a refactor and two months of training data.

If you changed the inline `<script>` in `index.html` at all, even whitespace, run `npm run csp:hash`
first. The Content-Security-Policy pins that script by sha256, and a stale hash makes every browser
refuse to run it: a blank app everywhere, the phone included. `npm test` fails and names the command
when the hash is stale.

## Rules that exist because breaking them cost real data

**Sync is a union merge, never an overwrite.** On 2026-07-25 a stale device blind-wrote the cloud and
destroyed four days of weigh-ins, unrecoverably. Every remote write is a `runTransaction` that
re-reads and calls `mergeDB()`. Never `set()`. Never resolve a conflict by "more data wins" — edits
legitimately remove sets. A session row merges whole by `mtime`, so a field that a second writer changes
on its own needs its own clock. The Joints next-morning answer is one: `setMorningCheck` stamps
`jointCheck.morningAt` and never calls `touch()` on the row, and `mergeMorningAnswers()` takes the
newest answer across every copy. A missing answer never erases one, and on a tie "Not yet" wins.

**Deletes are soft.** Never splice a row out of `sessions`/`weights`/`cardio`/`ideas`/`todos`/
`hobbyLog`/`petWeights` — the union merge would resurrect it from the cloud forever. Set `deletedAt`,
call `touch()`, and read through `liveSessions()` / `liveWeights()` / etc. A missed filter ghosts a
deleted row back into a view. The exercise registry (`DB.exercises`) has merged per row since Phase 9,
so `exMerge` tombstones the merged-away row (`deletedAt`, `mergedInto`, empty `aliases`), and a
registry row is never spliced out of `DB.exercises`. `exRow()` reads live rows only, and `exKey()`
follows `mergedInto` to the survivor. In the merge a tombstone `exMerge` made beats a live copy of the
same id, even a newer one, and nothing revives it. Two live rows never share an alias: the merge
recomputes ownership from every copy's `aliases` and `lost`, and a row that loses every spelling is an
`autoMerged` tombstone the next merge recomputes, never a permanent one.

**Absence never means "off".** `mobilityLog` and `lawnLog` take the whole inner object from the newer
side, so a deleted key reads as "never logged" on the other device. Store an explicit `false`.

**A migration that rewrites rows must `touch()` them and be persisted immediately.** Migration 15
(the goblet-squat rename) was silently reverted in production: `normalize()` runs at boot in memory,
nothing saved it, and the un-migrated rows had no `mtime`, so the merge preferred the stale copy —
then stamped the new schema anyway, so the migration could never run again. If you rewrite existing
rows: stamp `mtime`, save immediately, and add a test that replays a stale-device merge.

**Derived data uses `saveLocal()`.** `save()` bumps `updatedAt` and triggers a push. The weather cache
using `save()` is what let a stale device look "newest" merely by being opened. A derived row that
must sync, such as the `rainLog` rows `recordRain()` writes from the weather fetch, is stamped with
`touch()`, persisted with `saveLocal()`, and sent with `schedulePush()`, which merges through
`pushNow`'s transaction; never `save()`, because the `updatedAt` bump would let a stale device win
`lawnLog`.

**The in-progress workout never leaves the device.** On 2026-07-25 a stale draft looped between
devices, and in September 2026 a malformed one from an older build took out the Log tab; the workout
Ian is mid-set on must not depend on another device. `mergeDB()` removes `draft` from every merge
result, and `snapPayload()` and `exportData()` leave it out. Every path that replaces `DB` keeps this
device's draft through `keepLocalDraft()` and drops a foreign one with `stripDraft()` before
`normalize()`. Draft edits persist with `saveLocal()`. The exceptions are `pickEx`, `exPick` and
`finishWorkout`, which still `save()` because they write synced data (a new exercise-registry row, or
the finished session). A test fails when a new statement replaces `DB` without the helper, or when a
new draft function calls `save()`. A draft-only field on an entry or a set starts with `_` (`_cel`,
since Phase 10 `_preSkip`, the snapshot an exercise skip keeps for Undo, and since Phase 11.1 `_off`,
which keeps an optional slot such as the Joints throw off until Add it, and which `finishWorkout`
drops with its entry when it trails); `finishWorkout` strips every one, and a test fails when a
finished entry or set still carries one.

## Conventions

- **Escaping:** every user-controlled string rendered into HTML goes through `esc()`. Two holes to
  know about: `esc()` does **not** escape `'`, so user data goes only into double-quoted attributes,
  and never into JavaScript source text; and a value interpolated into an **attribute** is escaped
  only where someone put the `esc()` there. The template lines Phase 5 rewrote escape their attribute
  values, the Log tab's set rows included; the file-wide sweep of every other attribute is VAL-02
  (v2). `validateBackup()` checks the *shape* of an imported file, never the types inside it, so a
  hand-edited backup can put anything in a set's `w`. Escape attributes too when you touch them.
- **Event handlers:** markup never calls a function by name. A control carries
  `data-action="name"` and its arguments as `data-*` attributes, each value through `esc()`.
  `ACTIONS` in `index.html` maps a name to one thin wrapper per event type, and `dispatchAction` is
  the only listener: one per event on `document`, never passive, so the stopwatch's `preventDefault`
  still keeps the keyboard up. A wrapper decodes its `data-*` (indexes with a unary plus, because
  `dataset` values are strings) and calls the existing function with its existing arguments; that
  function owns `save()` or `saveLocal()`, which is how the draft rule above keeps holding. The suite
  refuses a new inline on-event attribute, an action name built at runtime, and a wrapper that
  touches `DB` or persists. Never stop propagation: with one listener per event, a stopper anywhere
  silently kills every control above it.
- **Security rules live in `firestore.rules`**, in this repo — not only in the Firebase console.
  **Reconciled 2026-09-10: the file matches what is deployed.** Keep it that way — change the console
  and the file in the same sitting, in either direction. A rules file that has silently drifted is
  worse than none, because it reads as authoritative. The suite asserts the security *property* (every
  `allow` gated on the caller owning the document, nothing granted unconditionally), never the exact
  wording — an earlier version pinned the variable name and broke the moment the file matched reality.
- **Line endings:** `.gitattributes` makes git store and check out every text file as LF, whatever a
  machine's `core.autocrlf` says. The suite asserts that property — git resolves `eol=lf` for
  `index.html`, and its stored blob holds no carriage return — never the file's wording, and a missing
  git fails rather than skips. A checkout made before the file landed keeps CRLF copies while
  `git status` reports clean. The only rewrite that works is
  `git rm -r --cached -q . && git reset -q --hard`, run from a tree with no tracked changes. Park
  uncommitted work in a commit first, never in the shared stash.
- **Content-Security-Policy:** a `<meta>` policy right after `<meta charset>`, built up from
  `default-src 'none'`. `script-src` is the inline script's sha256 plus exact paths only: the
  Firebase SDK's version path, and the two Google auth-loader paths the SDK fetches on phones.
  `npm run csp:hash` rewrites the hash, `npm run csp:check` verifies it, and the deploy job runs the
  check after stamping and never computes a hash. The build stamp lives in `<meta name="ppl-build">`,
  never in the script, because anything that rewrites the script after hashing blanks the app.
  `style-src` keeps `'unsafe-inline'` on purpose: the markup carries inline `style=` attributes, and
  removing them is out of scope (CSP-04). Each of these needs a policy change and a re-run of the
  headless probe on a desktop and an Android user agent
  (`.planning/phases/07-content-security-policy/07-RESEARCH.md` § Code Examples): a Firebase SDK
  version bump (the suite fails until the path matches), a new fetch host (the suite fails), and
  enabling reCAPTCHA Enterprise for email/password or adding Google sign-in in the Firebase console.
  That last one makes sign-in load a `www.google.com` script the policy blocks, and no test can see
  a console change. The suite asserts parsed directives, never the policy's wording. Rollback is
  reverting the CSP commit, never the stamp move, and never a hotfix forward when sync breaks.
- **Icons:** Phosphor, inlined in the `PH` map. No CDN, no web font — offline-first. Emoji stay where
  they mark something logged, typed or celebrated.
- **Theme:** "Nocturne". Colours come from the `:root` custom properties; don't hard-code hex.
- **Schema:** bump `SCHEMA` and add an entry to `MIGRATIONS`. Migrations must be idempotent and must
  never downgrade `_schema`.
- **Exercise kinds:** `EX_KIND` marks a step-down's `w` as centimetres and a side plank's `r` as
  seconds, and `EX_SIDE` marks the Joints day's each-side exercises. Both apply on a Joints-day slot
  only: `exKind(x, workout)` and `exSide(x, workout)` return `''` unless `workout` is the Joints day's,
  and an extra (an abs accessory) passes no workout, so a "Side plank" logged there keeps its weight.
  For a stored entry, pass `entryWorkout(s, e)`. Every reader of `w` and `r` goes
  through `exKind()` and `fmtSetFor()`: a kinded exercise never reaches a PR, a trophy, an e1RM or the
  plate math, and the suite names any new reader that calls `fmtSet` directly. Key a guard on
  `exKind`, never on a blank `w`, because a slot switched to Side plank can keep a hidden weight. The
  kind map is a literal, never an `EQUIP_TYPES` value, so Settings cannot retype it. Changing what a
  step-down's `w` means later needs a migration that rewrites those rows: `touch()` them, persist
  immediately, and add a stale-device replay test.

## Adding a new tracked thing

Every tracked thing is one `COLLECTIONS` entry — the same registry `blank()`, `mergeDB()`, the
`liveX()` filters and `validateBackup()` already derive from.

1. Add exactly one entry to `COLLECTIONS` in `index.html`. It goes **last** — never inserted among
   the existing entries, because entry order fixes validation precedence and merge order — and its
   `label` must be unused by every other collection: the label becomes the export's section heading,
   and a duplicate is refused loudly at boot, never silently merged into that collection. Whichever
   collection was previously last likely has its own "I am the last entry" test — retarget it to yours.

   This is the rule the boot enforces about where that entry may live — a paraphrase of a
   temporal-dead-zone rule is how the boot died once already.

   <!-- placement-rule: verbatim from index.html -->
   ```text
   Declared before DB boots via load() a few dozen lines down, after SCHEMA/KEY, before MIGRATIONS;
   every value is a literal or a reference to a hoisted `function` declaration — never a const
   arrow, never a forward const. blank() may read only `kind` at module-eval time (see the placement
   comments on migration 13 and migration 17 above, and the one on `let migrationRan` below — this
   is the same trap). Everything else here (`key`, `sortBy`, `merge`, `label`, `columns`, `format`)
   is read later, by code that runs after boot, never during it.
   ```
2. Bump `SCHEMA` and add a `MIGRATIONS` entry — see the **Schema** bullet under Conventions above. An
   existing device's stored blob does not gain the new key until `_schema` advances past the new
   number; `blank()` only helps a fresh boot. It also stales `test/fixtures/merge-golden.json` — see
   `docs/adding-a-collection.md` § "Registry validity" to regenerate it.
3. If the collection is logged or viewed, write its UI by hand. This step is never derived from the
   registry — it is the one step the declaration cannot do for you. See `docs/adding-a-collection.md`
   § "The hand-written UI" for the worked pattern.
4. Add the tests this collection must ship with:
   - registry validity — the shipped registry still has no problems;
   - migration correctness, only if the collection needs a non-empty default — the migration stays
     idempotent and never downgrades `_schema`;
   - **a stale-device merge replay** — a deleted row must not be resurrected by an older device, and
     replaying the stale device again must keep it deleted;
   - for a map collection, an explicit-`false` replay — a day storing `false` must survive the merge,
     and an absent key must not be resurrected from the older side;
   - `validateBackup()` shape — a damaged section is refused, an older backup without the section is
     accepted;
   - UI behaviour, only if a UI was written — form validation, escaping, soft delete, and the router
     exposing the screen;
   - a declaration-alone structural proof — no derived consumer's source mentions the collection by
     name.

   Like the `firestore.rules` checks under Conventions, these assert the property, never the wording.
5. Run `npm test`. `collectionProblems()` validates the registry at module-eval time, so a broken
   declaration throws at boot and a red suite names which rule was broken.
6. Do not touch the exporter. `buildMarkdownExport()` derives every section from `COLLECTIONS`, so a
   new collection exports itself — no export step is needed.

See `docs/adding-a-collection.md` for the worked example: an annotated entry, the field-by-field
contract, the hand-written UI pattern, and the test walkthrough.

## After shipping

Append a dated entry to the changelog in Ian's vault at
`C:\Main Vault\50-59 Projects & Events\53. Software Projects\PPL Tracker App.md`,
and update its **Current Features** section when the change is structural. Write for a human skimming
later: what changed and why it matters, not how the code does it.

> **`C:\Main Vault` is the live vault.** There is a second, pre-rebuild vault at
> `C:\Users\idbac\Documents\Obsidian Vaults\Ian's Valut` — this file pointed at it until 2026-09-09,
> so every changelog entry written before then landed in a vault Ian doesn't open. Don't put it back.
