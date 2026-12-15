/* PPL Tracker — behaviour checks.
 *
 * Run: node test/app.test.js        (CI runs exactly this; a non-zero exit blocks the deploy)
 *
 * These assert BEHAVIOUR, not implementation: each one names something the app promises Ian, so a
 * failure reads as "the app stopped doing X" rather than "a function moved". Most exist because the
 * thing they describe was once broken in production — the comments say which.
 *
 * The clock is frozen to midday Fri 7 Aug 2026 (see harness.js). Set TZ=America/Chicago; the suite
 * checks that itself below, because half these rules are date- and hour-sensitive.
 */
const { loadApp, makeWx, freezeRunnerClock, APP_PATH, scanInlineHandlers, fetchCallCounts } = require('./harness');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { inlineScriptHash, readPolicy } = require('../scripts/csp-hash');

freezeRunnerClock();

let pass = 0, fail = 0, skip = 0;
const ok = (name, cond, extra) => { if(cond){ pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra!==undefined ? '  → ' + JSON.stringify(extra) : '')); } };
/* A skip is never a pass and never a fail: absent real data (REG-13's real-backup leg, local only
   per Ian's 2026-09-11 decision) must read as a loud, separate line and its own count — never
   silently folded into "0 failed" or counted toward "passed". */
const skipLine = msg => { skip++; console.log('  SKIP  ' + msg); };
/* Async checks (the sync paths are async: onSignedIn, pushNow's transaction). Each block is queued
   here and starts only after the whole synchronous suite has run, so its output lands after the
   last synchronous line. The tail of this file waits for every one to settle before it prints the
   summary or exits. A block that throws or hangs past 10 seconds is a FAIL, never a silent skip. */
const pendingAsync = [];
function asyncBlock(label, fn){
  pendingAsync.push(new Promise(resolve => setImmediate(resolve)).then(() => {
    let timer = null;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out after 10s')), 10000); });
    return Promise.race([Promise.resolve().then(fn), timeout]).finally(() => clearTimeout(timer));
  }).catch(e => { ok(label + ': async block did not finish', false, String(e && e.stack || e)); }));
}
const REAL_PATH = path.join(__dirname, 'local', 'real-db-snapshot.json');

/* Golden hashes of every synthetic differential case's LEGACY output (REG-13's permanent form,
   recorded ahead of REG-14's later deletion of the legacy functions). Recorded once from the still-
   present legacy code (WRITE_MERGE_GOLDEN=1), then checked against the derived code's output on
   every normal run, so the equivalence proof outlives the legacy code — a case with no recorded
   golden FAILS rather than silently passing. Never populated from real-backup output (see the
   real-backup block below): only hashes of synthetic fixtures are ever written here. */
const GOLDEN_PATH = path.join(__dirname, 'fixtures', 'merge-golden.json');
const WRITE = process.env.WRITE_MERGE_GOLDEN === '1';
const GOLDEN_IN = fs.existsSync(GOLDEN_PATH) ? JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8')) : {};
const GOLDEN_OUT = {};

/* 32-bit FNV-1a over the string's UTF-16 code units — short, dependency-free, and collision-safe
   enough to catch any change in output without committing the (potentially large) text itself. */
function fnv1a(str){
  let h = 2166136261;
  for(let i = 0; i < str.length; i++){
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/* Records (WRITE mode) or checks (normal mode) one differential case's golden hash.
   WRITE: stores fnv1a(legacyText) — the legacy code's own output — under `label` in GOLDEN_OUT.
   Never WRITE: requires GOLDEN_IN[label] to equal fnv1a(derivedText), reporting "golden: " + label
   via ok() unless `opts.silent` is set. A missing label FAILS (extra: 'no golden recorded for this
   label'), a present-but-wrong hash FAILS (extra: 'hash differs') — so a new case must be recorded
   deliberately, never silently pass with nothing to check against. `opts.silent` is for the two
   batteries below (70 and 400 cases) that report one aggregated ok() instead of one per case. */
function golden(label, legacyText, derivedText, opts){
  if(WRITE){ GOLDEN_OUT[label] = fnv1a(legacyText); return true; }
  const hasGolden = Object.prototype.hasOwnProperty.call(GOLDEN_IN, label);
  const match = hasGolden && GOLDEN_IN[label] === fnv1a(derivedText);
  if(opts && opts.silent) return match;
  ok('golden: ' + label, match, hasGolden ? (match ? undefined : 'hash differs') : 'no golden recorded for this label');
  return match;
}

console.log("\n── the repo keeps Ian's real backup out of git (T-01-12) ──");
{
  const gitignorePath = path.join(__dirname, '..', '.gitignore');
  const lines = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8').split(/\r?\n/) : [];
  ok('gitignore: test/local/ is ignored', lines.includes('test/local/'));
  ok('gitignore: exported backups (ppl-backup-*.json) are ignored', lines.includes('ppl-backup-*.json'));
}

console.log('\n── git stores index.html as LF, whatever core.autocrlf says (REPO-01) ──');
{
  /* Windows working trees came out CRLF for months because nothing in the repo overrode each
     machine's core.autocrlf. The attributes file at the repo root now does. This asks git for the
     property it produces, and never reads that file's wording: the firestore.rules checks below
     broke the day they pinned wording instead of a property. A missing git or a missing repository
     is a FAIL, never a skip. CI has to prove this on every push, and skipLine is reserved for Ian's
     local-only real backup. cwd is pinned to the repo root so the answer does not depend on where
     node was started, and maxBuffer is raised because index.html would otherwise outgrow
     execFileSync's default buffer. */
  const root = path.join(__dirname, '..');
  const git = args => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  let eol = null, blob = null, err = null;
  try {
    eol = git(['check-attr', '-z', 'eol', '--', 'index.html']).toString('utf8').split('\0')[2];
    blob = git(['show', ':index.html']);
  } catch(e){
    err = String((e && e.stderr && e.stderr.toString()) || (e && e.message) || e);
  }
  ok('REPO-01: git resolves index.html to eol=lf', eol === 'lf', err || eol);
  ok('REPO-01: the indexed index.html blob holds no carriage return', blob !== null && blob.indexOf(0x0d) === -1, err || (blob && blob.indexOf(0x0d)));
}

console.log('\n── the file itself ──');
const rawHtml = fs.readFileSync(APP_PATH, 'utf8');
const inline = [...rawHtml.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)];
ok('index.html holds exactly one inline script', inline.length === 1, inline.length);
ok('it compiles', (()=>{ try { new Function(inline[inline.length-1][1]); return true; } catch(e){ return 'SyntaxError: '+e.message; } })() === true,
   (()=>{ try { new Function(inline[inline.length-1][1]); return 'ok'; } catch(e){ return e.message; } })());

/* The worker is a real file now, and a typo in it should fail here rather than on the phone. It
   used to be a blob: URL that browsers silently refused to register. */
const swPath = APP_PATH.replace(/index\.html$/, 'sw.js');
ok('sw.js exists', fs.existsSync(swPath));
ok('  …and compiles', (()=>{ try{ new Function(fs.readFileSync(swPath,'utf8')); return true; }catch(e){ return e.message; } })() === true);
ok('  …with a versioned cache that drops old shells', /CACHE_VERSION/.test(fs.readFileSync(swPath,'utf8')) && /caches\.delete/.test(fs.readFileSync(swPath,'utf8')));
ok('index.html registers it as a real URL, not a blob', /register\('\.\/sw\.js'/.test(rawHtml) && !/register\(URL\.createObjectURL/.test(rawHtml));
ok('  …and does not swallow the failure', !/register\([^)]*\)\.catch\(\(\)=>\{\}\)/.test(rawHtml));

/* The security rules belong in the repo, not only in a web console. This cannot prove what is
   DEPLOYED — only Firebase knows that — it proves the repo still has a reviewable copy and that
   nobody has quietly relaxed the property the whole model rests on.

   These originally asserted the exact text of a DRAFT of firestore.rules rather than the security
   property, so reconciling the file with the real console rules on 2026-09-10 broke them both: one
   hard-coded the variable name `uid` (the console calls it `userId` — identical behaviour), and the
   other required a catch-all deny block that turned out to be unnecessary, since Firestore denies
   by default. Assert the property, never the wording. */
const rulesPath = APP_PATH.replace(/index\.html$/, 'firestore.rules');
ok('firestore.rules is in the repo', fs.existsSync(rulesPath));
if(fs.existsSync(rulesPath)){
  /* Strip comments: the file discusses rules it deliberately does NOT deploy, and a naive scan
     would read those as live. Only the real rule text counts. */
  const rules = fs.readFileSync(rulesPath, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  ok('  …every allow is gated on the caller owning the document',
     (rules.match(/allow\b[^;]*:\s*if\b[^;]*;/g) || []).length > 0
     && (rules.match(/allow\b[^;]*:\s*if\b[^;]*;/g) || [])
          .every(a => /request\.auth\.uid\s*==\s*\w+/.test(a) || /\bif\s+false\b/.test(a)));
  ok('  …and nothing is granted unconditionally', !/allow\b[^;]*:\s*if\s+true\b/.test(rules));
  ok('  …the owner check survives a rename of the path variable',
     /match\s*\/users\/\{(\w+)\}[\s\S]*?request\.auth\.uid\s*==\s*\1/.test(rules));
}

console.log('\n── G-10-5: icons render inline; the charts keep their block svg ──');
/* The <style> block parsed into flat rules: { sel: [selector, …], decl: { property: value } }. The block
   has no @media or other at-rule, so splitting on `}` is a faithful parse. A top-level function
   declaration, so the icon-gap check further down reuses it. */
function cssRules(html){
  const m = String(html).match(/<style>([\s\S]*?)<\/style>/);
  if(!m) return [];
  return m[1].replace(/\/\*[\s\S]*?\*\//g, '').split('}').map(chunk => {
    const at = chunk.indexOf('{');
    if(at < 0) return null;
    const sel = chunk.slice(0, at).split(',').map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
    const decl = {};
    chunk.slice(at + 1).split(';').forEach(d => {
      const c = d.indexOf(':');
      if(c > 0) decl[d.slice(0, c).trim().toLowerCase()] = d.slice(c + 1).trim();
    });
    return sel.length ? { sel, decl } : null;
  }).filter(Boolean);
}
{
  /* The Weight chart's bare `svg { display:block }` reached every Phosphor icon, because .ph never set
     display. Each icon became a block box and took its own line: the how-to arrow, the Last time caret,
     the Warm-up ramp fire (G-10-5). An icon must render inline, beside its words. */
  const rules = cssRules(rawHtml);
  const phRule = rules.find(r => r.sel.length === 1 && r.sel[0] === '.ph');
  const lastCompound = s => s.split(/\s*[\s>+~]\s*/).pop();
  const blockers = rules.filter(r => r.sel.some(s => /\.ph(?![\w-])/.test(lastCompound(s)))
    && /^block\b/.test(r.decl.display || '')).map(r => r.sel.join(', '));
  ok('G-10-5: every Phosphor icon renders inline with its text, never as a block on its own line',
     !!phRule && /^(inline-block|inline)$/.test(phRule.decl.display || '') && blockers.length === 0,
     { ph: phRule && phRule.decl, blockers });
  /* The charts still need that block svg: it is what makes each one span the card. */
  const svgRule = rules.find(r => r.sel.includes('svg'));
  const charts = [...rawHtml.matchAll(/<svg\b[^>]*\bid="(?:chart|pchart|schart)"[^>]*>/g)].map(x => x[0]);
  ok('G-10-5: the weight, pet and strength charts keep their full-width block svg',
     !!svgRule && /^block$/.test(svgRule.decl.display || '') && svgRule.decl.width === '100%'
       && charts.length === 3 && charts.every(t => !/\bclass=/.test(t)),
     { svg: svgRule && svgRule.decl, charts });
}

const app = loadApp(APP_PATH);

console.log('\n── the harness exports what the suite calls ──');
/* A renamed or forgotten export comes back `undefined` from the harness (see harness.js's own
   comment) rather than throwing, so a test that only checks two `undefined`s are equal would
   silently "pass". Assert every name the suite below calls through `app` is actually exported. */
const REQUIRED_EXPORTS = ['COLLECTIONS','collectionProblems','MIGRATIONS','sessKey','todoKey','hobbyKey','cardioKey','ideaKey','sessionSort',
  'sessionRows','hobbyRows','journalRows','dayFlagRows','blank_legacy',
  'liveOf','liveSessions','liveCardio','liveIdeas','liveTodos','liveHobbyLog','softDelete',
  'liveSessions_legacy','liveWeights_legacy','livePetWeights_legacy','liveCardio_legacy','liveIdeas_legacy','liveTodos_legacy','liveHobbyLog_legacy',
  'validateBackup_legacy', 'mergeDB_legacy', 'mergeCollections', 'ensureCollectionDefaults',
  'sleepUid', 'addSleep', 'removeSleep', 'viewSleep',
  'mdEscape', 'mdCell', 'mdHeader', 'exportRows', 'buildMarkdownExport', 'exportMarkdown', 'downloadMarkdown', 'exportShareFailed',
  'ACTIONS', 'dispatchAction',
  'EQUIP_TYPES','EQUIP_LABEL','EQUIP_DEFAULTS','equipAsk',
  'WXFAIL','WX_BACKOFF_MS','recordRain'];
REQUIRED_EXPORTS.forEach(name => ok('exported: ' + name, app[name] !== undefined));

/* A snapshot of the registry's own fields, comparable across the whole suite run (REG-01: nothing
   may ever mutate COLLECTIONS). Function values are recorded by name, not by reference, so the
   snapshot is a plain, comparable string. */
function snapshotRegistry(reg){
  return JSON.stringify(Object.keys(reg).sort().reduce((out, name) => {
    const spec = reg[name];
    out[name] = Object.keys(spec).sort().reduce((s, field) => {
      const v = spec[field];
      s[field] = typeof v === 'function' ? 'fn:' + (v.name || 'anonymous') : v;
      return s;
    }, {});
    return out;
  }, {}));
}
const REGISTRY_AT_START = snapshotRegistry(app.COLLECTIONS);

const today = app.todayISO();
const dayOff = n => { const d = new Date(today+'T00:00'); d.setDate(d.getDate()+n); return d.toLocaleDateString('en-CA'); };

console.log('\n── the runner\'s clock (everything below depends on it) ──');
ok('today is frozen to 2026-08-07', today === '2026-08-07', today);
ok('  …which is summer, so the lawn rules are live', app.lawnSeason(new Date()) === 'summer', app.lawnSeason(new Date()));
ok('  …and an ODD calendar day, so sprinkling is allowed', new Date().getDate() % 2 === 1, new Date().getDate());
ok('  …at midday — set TZ=America/Chicago if this fails', new Date().getHours() === 12, new Date().getHours());

const setLog = (a, o) => { a.DB.lawnLog = {};
  if(o.mowedDaysAgo!=null)   (a.DB.lawnLog[dayOff(-o.mowedDaysAgo)]   = a.DB.lawnLog[dayOff(-o.mowedDaysAgo)]   || {}).mowed   = true;
  if(o.wateredDaysAgo!=null) (a.DB.lawnLog[dayOff(-o.wateredDaysAgo)] = a.DB.lawnLog[dayOff(-o.wateredDaysAgo)] || {}).watered = true; };
const setup = (a, o) => { a.DB.lawn = { lat:44.94, lon:-93.36, label:'St. Louis Park' };
  a.DB.wx = o.wx === null ? null : makeWx(Object.assign({ todayISO: today }, o.wx||{}));
  setLog(a, o); };

console.log('\n── mow forecast: when is the next mow? ──');
setup(app, { mowedDaysAgo: 3 });
let f = app.mowForecast();
ok('dry + mowed 3d ago → first mow at day 5', f.next && f.next.k === 5, f && f.next && f.next.k);
ok('days 0–1 blocked "soon"', f.days[0].blocked==='soon' && f.days[1].blocked==='soon', f.days.map(d=>d.blocked));
ok('days 2–4 blocked "wait" (≥5d but not due)', f.days.slice(2,5).every(d=>d.blocked==='wait'), f.days.map(d=>d.blocked));

setup(app, { mowedDaysAgo: 5, wx:{ precipByOffset:{ 0: 0.6 } } });
f = app.mowForecast();
ok('0.6" today → growth spike pulls the mow in to day 2', f.next && f.next.k === 2, f && f.next && f.next.k);
ok('today + tomorrow blocked wet by that rain', f.days[0].blocked==='wet' && f.days[1].blocked==='wet', f.days.map(d=>d.blocked));
ok('growthSpike flagged on the chosen day', f.days[2].growthSpike === true);
setup(app, { mowedDaysAgo: 5, wx:{} });
ok('same baseline WITHOUT the spike lands on day 3', app.mowForecast().next.k === 3, app.mowForecast().next.k);

setup(app, { mowedDaysAgo: 8, wx:{ precipByOffset:{ 0: 0.2 } } });
f = app.mowForecast();
/* 0.2" today blocks today AND tomorrow — the day after rain is still wet ground (the same
   P[prev] >= 0.1 rule the Today card uses), so the window opens on day 2. */
ok('raining today → today and tomorrow blocked, mow day 2', f.next && f.next.k === 2, f && f.next && f.next.k);
setup(app, { mowedDaysAgo: 8, wx:{ probByOffset:{ 0: 60 } } });
ok('60% chance of rain also blocks it', app.mowForecast().days[0].blocked === 'wet', app.mowForecast().days[0]);

setup(app, { mowedDaysAgo: 8, wx:{ hotFrom:{ 0: 8 } } });
f = app.mowForecast();
ok('hot from 8am → today blocked "hot"', f.days[0].blocked === 'hot', f.days[0]);
ok('  …and the next clear day is chosen instead', f.next && f.next.k === 1, f.next && f.next.k);
setup(app, { mowedDaysAgo: 8, wx:{ hotFrom:{ 0: 14 } } });
f = app.mowForecast();
ok('hot from 2pm → mowable, with a 2pm cutoff', f.days[0].ok && f.days[0].before === 14, f.days[0]);
ok('the expect line names the cutoff', /before 2pm/.test(app.mowExpectText(f)), app.mowExpectText(f));

setup(app, { mowedDaysAgo: 8, wx:{ precipByOffset:{ '-1':0.2, 0:0.2, 1:0.2, 2:0.2, 3:0.2, 4:0.2, 5:0.2, 6:0.2 } } });
f = app.mowForecast();
ok('rain every day → no window at all', f.next === null, f.days.map(d=>d.blocked));
ok('  …and the copy says so', /No clear mowing window/.test(app.mowExpectText(f)), app.mowExpectText(f));

setup(app, { mowedDaysAgo: 8, wx: null });
ok('no weather cached → no forecast', app.mowForecast() === null);
app.DB.lawn = null; app.DB.wx = makeWx({ todayISO: today });
ok('no location set → no forecast', app.mowForecast() === null);

/* Shipped broken 2026-08-05: with nothing ever logged the interval had no anchor, so every day read
   "overdue — mow today", forever. The fix assumes it's due AND asks for the last date. */
console.log('\n── no history: assume it is due, and ask for the date ──');
setup(app, { mowedDaysAgo: null, wx:{} });
let st = app.lawnStatus();
ok('never mowed → still recommends (silence was the bug)', st.mow.unknown === true && st.mow.recommend === true, st.mow);
ok('  …and the copy flags the guess', /this is a guess/i.test(st.mow.text), st.mow.text);
ok('never watered → recommends watering', st.water.unknown === true && st.water.recommend === true, st.water);
f = app.mowForecast();
ok('the forecast still projects, flagged unknown', f.unknown === true && f.days.length === 7 && f.next.k === 0, f && f.next);
ok('  …one mow day, then a cooldown (not a week of green)', f.days.filter(d=>d.ok).length === 1, f.days.map(d=>d.ok?'mow':d.blocked));
let card = app.cLawnCard();
/* The anchor buttons are read as parsed controls (controlsIn, hoisted from the F2 section), never as
   handler text: "2 days ago" backdates a mow by exactly two days. The buttons render in label order
   (Today, Yesterday, 2 days ago, 3 days ago), so their day counts must read 0,1,2,3 in that order. */
ok('the card carries the recommendation AND the anchor buttons',
   /Mow today/.test(card) && controlsIn(card).some(c => c.data.action === 'setLawnDaysAgo' && c.data.which === 'mowed' && c.data.n === '2')
     && controlsIn(card).filter(c => c.data.action === 'setLawnDaysAgo' && c.data.which === 'mowed').map(c => c.data.n).join() === '0,1,2,3',
   { anchors: controlsIn(card).filter(c => c.data.action === 'setLawnDaysAgo').map(c => c.data), card: card.replace(/<svg[\s\S]*?<\/svg>/g,'').slice(0,200) });

console.log('\n── watering ──');
setup(app, { mowedDaysAgo: 1, wateredDaysAgo: 7, wx:{ precipByOffset:{ '-5': 1.41 } } });
st = app.lawnStatus();
ok('a week dry, no recent rain → water today', st.water.recommend === true, st.water.text);
ok('  …and it names the last time', /last 7 days ago/i.test(st.water.text), st.water.text);
setup(app, { mowedDaysAgo: 1, wateredDaysAgo: 7, wx:{ precipByOffset:{ 1: 0.6 } } });
st = app.lawnStatus();
ok('0.6" forecast tomorrow → hold off', st.water.recommend === false && st.water.hard === true, st.water.text);
ok('  …and the amount is named', /0\.60"/.test(st.water.text) && /tomorrow/.test(st.water.text), st.water.text);
setup(app, { mowedDaysAgo: 1, wateredDaysAgo: 7, wx:{ precipByOffset:{ 1: 0.2 } } });
ok('0.2" tomorrow is not enough to skip', app.lawnStatus().water.recommend === true, app.lawnStatus().water.text);
setup(app, { mowedDaysAgo: 1, wateredDaysAgo: 7, wx:{ precipByOffset:{ 3: 0.6 } } });
ok('rain 3 days out never suppresses', app.lawnStatus().water.recommend === true, app.lawnStatus().water.text);
setup(app, { mowedDaysAgo: 1, wateredDaysAgo: 1, wx:{} });
ok('watered yesterday, mild → hold off', app.lawnStatus().water.recommend === false && /hold off/.test(app.lawnStatus().water.text), app.lawnStatus().water.text);
setup(app, { mowedDaysAgo: 1, wateredDaysAgo: 1, wx:{ hiByOffset:{ 1: 95 } } });
st = app.lawnStatus();
ok('95°F tomorrow → daily watering', st.water.every === 1 && st.water.heat === true, { every:st.water.every, heat:st.water.heat });
ok('  …so watered-yesterday still recommends today', st.water.recommend === true, st.water.text);
ok('  …and the copy names the heat', /95°F tomorrow/.test(st.water.text), st.water.text);
setup(app, { mowedDaysAgo: 1, wateredDaysAgo: 1, wx:{ hiByOffset:{ 1: 95 }, precipByOffset:{ '-1': 0.5 } } });
ok('heat does not beat rain that already fell', app.lawnStatus().water.recommend === false, app.lawnStatus().water.text);
let dur = app.waterSession(2);
ok('every ~2 days → ~35 min (~0.29")', dur.minutes === 35 && Math.abs(dur.inches-0.2857) < 0.01, dur);
dur = app.waterSession(1);
ok('daily in heat → shorter sessions, same weekly inch', dur.minutes === 15 && Math.abs(dur.inches-0.143) < 0.01, dur);

console.log('\n── backdating a missed log ──');
setup(app, { mowedDaysAgo: null, wx:{} });
app.setLawnDaysAgo('mowed', 2);
ok('backdated mow lands on the right date', !!(app.DB.lawnLog[dayOff(-2)] || {}).mowed, app.DB.lawnLog);
st = app.lawnStatus();
ok('days-since picks it up', st.dsMow === 2, st.dsMow);
ok('the unknown state clears', st.mow.unknown === false && /too soon/.test(st.mow.text), st.mow.text);
ok('the next mow follows the interval from THAT mow', app.mowForecast().next.dsMow === 8, app.mowForecast().next);
app.toggleLawnLog('mowed', dayOff(-2));
ok('un-logging restores the unknown state', app.lawnStatus().mow.unknown === true, app.DB.lawnLog);
setup(app, { mowedDaysAgo: null, wx:{} });
app.setLawnLog(dayOff(-20), 'mowed', true);
ok('a date older than the 2-week list still counts', app.lawnStatus().dsMow === 20, app.lawnStatus().dsMow);
ok('a future date is refused', app.setLawnLog(dayOff(1), 'mowed', true) === false && !app.DB.lawnLog[dayOff(1)]);
/* Absence must never mean "off": the sync merge takes the whole day object from the newer side, so
   a deleted key would read as "never logged" on the other device. */
ok('un-logging stores an explicit false, not a deletion',
   (app.setLawnLog(dayOff(-3),'watered',true), app.setLawnLog(dayOff(-3),'watered',false), app.DB.lawnLog[dayOff(-3)].watered === false), app.DB.lawnLog[dayOff(-3)]);
{
  /* 14 is the product's two-week window. Each pill logs its OWN date, so the 14 dates are distinct. */
  const pills = controlsIn(app.lawnHistory()).filter(c => c.data.action === 'toggleLawnLog' && c.data.which === 'watered');
  ok('the history lists all 14 days, each tappable', pills.length === 14 && new Set(pills.map(c => c.data.iso)).size === 14, pills.map(c => c.data.iso));
}
ok('  …plus a picker for older dates', /id="lawn-past-date"/.test(app.lawnHistory()));

console.log('\n── the strip assumes you actually mow on the mow day ──');
setup(app, { mowedDaysAgo: 6, wx:{} });
f = app.mowForecast();
ok('one target day, then a cooldown', f.days.filter(d=>d.ok).length === 1, f.days.map(d=>[d.k,d.ok?'mow':d.blocked]));
ok('days after it read "too soon"', f.days.slice(f.next.k+1).every(d=>d.blocked==='soon'), f.days.map(d=>d.blocked));
ok('the target is the first available day', f.next.k === 2 && f.next.dsMow === 8, {k:f.next.k, ds:f.next.dsMow});

/* "Overdue" used to be the same test as "due", so the first recommended day already shouted it. */
console.log('\n── "Overdue" has a grace window ──');
setup(app, { mowedDaysAgo: 8, wateredDaysAgo: 1, wx:{} });
ok('first due day says "Mow today"', app.lawnStatus().mow.text === 'Mow today (8am–9pm)', app.lawnStatus().mow.text);
setup(app, { mowedDaysAgo: 11, wateredDaysAgo: 1, wx:{} });
ok('genuinely late says "Overdue"', /^Overdue/.test(app.lawnStatus().mow.text), app.lawnStatus().mow.text);

/* The card used to hide any task that wasn't due, so on a rained-on day watering vanished with no
   explanation — and Care → Lawn called the same function, so it hid it there too. */
console.log('\n── both tasks stay on screen ──');
setup(app, { mowedDaysAgo: 9, wateredDaysAgo: 1, wx:{ precipByOffset:{ '-2':0.4 } } });
card = app.cLawnCard(); st = app.lawnStatus();
ok('mowing is due', st.mow.recommend === true, st.mow.text);
ok('watering is suppressed', st.water.recommend === false, st.water.text);
ok('  …and the card still says so, with a reason', /Watering:/.test(card) && /hold off/i.test(card), card.replace(/<svg[\s\S]*?<\/svg>/g,'').slice(0,240));
const fullCard = app.cLawnCard(true);
ok('Care → Lawn renders BOTH tasks in full', /Mark watered|Watered/.test(fullCard) && /Mark mowed|Mowed/.test(fullCard));
ok('  …without the "Lawn →" affordance', !/Lawn →/.test(fullCard));
setup(app, { mowedDaysAgo: 3, wx:{} });
app.setLawnLog(dayOff(-1), 'watered', true);
const nd = app.nextDueDay('water');
ok('next watering day is inside the forecast', nd === null || (nd.off>=1 && nd.off<=6), nd);
if(nd){ const d=new Date(); d.setDate(d.getDate()+nd.off);
  ok('  …and respects the odd/even sprinkling ordinance', d.getDate()%2===1, {off:nd.off, dom:d.getDate()}); }

/* The card's rain line reads the HOURLY forecast; the mow rule used to read the daily roll-up. A day
   with 0.09" over two afternoon hours said "rain ~1pm" and "mow today" on the same screen. */
console.log('\n── mow vs rain: one answer from one field ──');
setup(app, { mowedDaysAgo: 9, wateredDaysAgo: 1, wx:{ rainFrom:{ 0:{hour:12, perHour:0.03} } } });
ok('a wet afternoon blocks mowing', app.lawnStatus().mow.hard === true && /don’t mow/.test(app.lawnStatus().mow.text), app.lawnStatus().mow.text);
setup(app, { mowedDaysAgo: 9, wateredDaysAgo: 1, wx:{ rainFrom:{ 0:{hour:19, perHour:0.02} } } });
st = app.lawnStatus();
ok('a dry morning with evening rain mows, with a cutoff', st.mow.recommend === true && /before 7pm/.test(st.mow.text), st.mow.text);
ok('  …and the cutoff names the rain', /before the rain/.test(st.mow.text), st.mow.text);
setup(app, { mowedDaysAgo: 9, wateredDaysAgo: 1, wx:{ rainFrom:{ 0:{hour:8, perHour:0.02} } } });
ok('rain from 8am blocks the whole day', app.lawnStatus().mow.recommend === false, app.lawnStatus().mow.text);
setup(app, { mowedDaysAgo: 9, wateredDaysAgo: 1, wx:{ rainFrom:{ 0:{hour:19, perHour:0.02} }, hotFrom:{ 0:14 } } });
ok('heat at 2pm beats rain at 7pm — earliest cutoff wins', /before 2pm/.test(app.lawnStatus().mow.text) && /before the heat/.test(app.lawnStatus().mow.text), app.lawnStatus().mow.text);
setup(app, { mowedDaysAgo: 9, wateredDaysAgo: 1, wx:{ rainFrom:{ 0:{hour:13, perHour:0.03} } } });
ok('card says rain, rule agrees', !!app.rainTiming() && app.lawnStatus().mow.recommend === false,
   { card: app.rainTiming(), rule: app.lawnStatus().mow.text });

/* Wording snapshot. These are the exact strings on Ian's phone; if a refactor moves them, that's a
   decision to make on purpose, not a surprise. */
console.log('\n── lawn wording, fixed strings ──');
[
  { name:'dry, mowed 3d',       o:{mowedDaysAgo:3,  wateredDaysAgo:4, wx:{}},                              mow:'Last mowed 3 days ago — too soon' },
  { name:'dry, mowed 6d',       o:{mowedDaysAgo:6,  wateredDaysAgo:4, wx:{}},                              mow:'Last mowed 6 days ago — wait a day or two' },
  { name:'mowed 9d',            o:{mowedDaysAgo:9,  wateredDaysAgo:4, wx:{}},                              mow:'Mow today (8am–9pm)' },
  { name:'rain today',          o:{mowedDaysAgo:9,  wateredDaysAgo:4, wx:{precipByOffset:{0:0.3}}},        mow:'Wet conditions — don’t mow' },
  { name:'rain yesterday',      o:{mowedDaysAgo:9,  wateredDaysAgo:4, wx:{precipByOffset:{'-1':0.3}}},     mow:'Wet conditions — don’t mow' },
  { name:'60% chance',          o:{mowedDaysAgo:9,  wateredDaysAgo:4, wx:{probByOffset:{0:60}}},           mow:'Wet conditions — don’t mow' },
  { name:'hot all day',         o:{mowedDaysAgo:9,  wateredDaysAgo:4, wx:{hotFrom:{0:8}}},                 mow:'Too hot today — don’t mow' },
  { name:'hot from 2pm',        o:{mowedDaysAgo:9,  wateredDaysAgo:4, wx:{hotFrom:{0:14}}},                mow:'Mow before 2pm (before the heat)' },
  { name:'growth spike',        o:{mowedDaysAgo:6,  wateredDaysAgo:4, wx:{precipByOffset:{'-2':0.6}}},     mow:'Mow today (8am–9pm)' },
  { name:'watered today',       o:{mowedDaysAgo:6,  wateredDaysAgo:0, wx:{}},                              water:'Watered today — hold off' },
  { name:'cool day',            o:{mowedDaysAgo:6,  wateredDaysAgo:4, wx:{hiByOffset:{0:54}}},              water:'Cool day (high 54°F) — hold off' },
  { name:'wet forecast, amount and chance', o:{mowedDaysAgo:6, wateredDaysAgo:4, wx:{precipByOffset:{0:0.4}, probByOffset:{0:70}}}, water:'Rain in the forecast (~0.40", 70% chance) — hold off' },
  { name:'wet forecast, amount only',       o:{mowedDaysAgo:6, wateredDaysAgo:4, wx:{precipByOffset:{0:0.4}}},                    water:'Rain in the forecast (~0.40") — hold off' },
  { name:'wet forecast, chance only',       o:{mowedDaysAgo:6, wateredDaysAgo:4, wx:{probByOffset:{0:70}}},                       water:'70% chance of rain — hold off' },
  { name:'no weather at all',   o:{mowedDaysAgo:6,  wateredDaysAgo:4, wx:null},                            mow:'Last mowed 6 days ago — wait a day or two' },
].forEach(c=>{
  setup(app, c.o); const s = app.lawnStatus();
  if(c.mow)   ok(`mow text — ${c.name}`,   s.mow.text === c.mow,     s.mow.text);
  if(c.water) ok(`water text — ${c.name}`, s.water.text === c.water, s.water.text);
});

console.log('\n── rep badge: progress beats the range marker ──');
/* A 15-rep lunge slot done at bodyweight: 7 reps then 8 reps BOTH read ↓, because the out-of-range
   arrow returned before the beat-last-time check ever ran. Progress looked like regression. */
const lungeSlot = app.PROGRAM['LEGS 1'].slots.findIndex(s=>s.examples.includes('Lunges'));
const slotNames = (workout, slotIdx, name) => app.PROGRAM[workout].slots.map((s,i)=> i===slotIdx ? name : s.examples[0]);
app.DB.sessions = [{ id:'t1', workout:'LEGS 1', date:'2026-07-29', endedAt:1, extras:{},
  entries: slotNames('LEGS 1', lungeSlot, 'Lunges').map((n,i)=>({ name:n, sets: i===lungeSlot ? [{w:'0',r:'7',skipped:false}] : [] })) }];
app.DB.draft = { workout:'LEGS 1', date:today, stairs:{seconds:'',skipped:false}, extras:{}, startedAt:Date.now(),
  entries: slotNames('LEGS 1', lungeSlot, 'Lunges').map((n,i)=>({ name:n, sets: i===lungeSlot ? [{w:'0',r:'8',skipped:false}] : [] })) };
let badge = app.setStatus(lungeSlot, 0);
ok('bodyweight lunges 7 → 8 reps reads ✓, not ↓', badge[0] === '✓', badge);
ok('  …still coloured as under-range', badge[1] === 'under', badge);
ok('  …and the tooltip explains both halves', /Beat last time/.test(badge[2]) && /under the 15/.test(badge[2]), badge[2]);
app.DB.draft.entries[lungeSlot].sets[0].r = '7';
ok('matching last time reads =', app.setStatus(lungeSlot,0)[0] === '=', app.setStatus(lungeSlot,0));
app.DB.draft.entries[lungeSlot].sets[0].r = '6';
ok('going backwards still reads ↓', app.setStatus(lungeSlot,0)[0] === '↓', app.setStatus(lungeSlot,0));

console.log('\n── a PR has to be real work ──');
const quadSlot = app.PROGRAM['LEGS 1'].slots.findIndex(s=>s.examples.includes('Leg press'));
const qRange = app.effRange(app.PROGRAM['LEGS 1'].slots[quadSlot], 'Leg press');
const prSess = (date, sets) => ({ id:'p'+date, workout:'LEGS 1', date, endedAt:1, extras:{},
  entries: slotNames('LEGS 1', quadSlot, 'Leg press').map((n,i)=>({ name:n, sets: i===quadSlot ? sets : [] })) });
/* Build the fixture the way the app does — through normalize(), so exercises get their identities
   exactly as a real device would. Asserting against hand-built rows would test a shape the app
   never actually holds. */
const withSessions = list => { app.DB = app.normalize(Object.assign(app.blank(), { _schema:16, sessions:list, draft:null })); };
app.DB.draft = null;
withSessions([ prSess('2026-07-20', [{w:'130',r:String(qRange.lo),skipped:false}]) ]);
ok('an in-range set sets the baseline', (app.exercisePRs().find(p=>p.name==='Leg press')||{}).v === 130, app.exercisePRs());
withSessions(app.DB.sessions.concat([prSess('2026-07-27', [{w:'155',r:'3',skipped:false}])]));
ok('a heavy 3-rep single below the range is NOT a PR', (app.exercisePRs().find(p=>p.name==='Leg press')||{}).v === 130, app.exercisePRs());
withSessions(app.DB.sessions.concat([prSess('2026-08-03', [{w:'135',r:String(qRange.lo),skipped:false},{w:'95',r:'4',skipped:false}])]));
ok('an in-range PR survives an out-of-range backoff set', (app.exercisePRs().find(p=>p.name==='Leg press')||{}).v === 135, app.exercisePRs());
ok('the trophy marks agree with the PR list', (()=>{ const idx=app.prSetIndex(); const s=app.DB.sessions[2]; return idx.isPR(s,'Leg press',0) && !idx.isPR(s,'Leg press',1); })());
ok('a session whose program is unknown keeps its PR', (()=>{
  withSessions([{ id:'legacy', workout:'MYSTERY DAY', date:'2026-07-01', endedAt:1, entries:[{name:'Leg press', sets:[{w:'200',r:'2',skipped:false}]}], extras:{} }]);
  return (app.exercisePRs().find(p=>p.name==='Leg press')||{}).v === 200; })(), app.exercisePRs());

console.log('\n── plate math ──');
app.DB.unit='lb';
ok('back squat 135 → 1×45 per side', /Per side: 1×45/.test(app.platesText(135,45,'straight')), app.platesText(135,45,'straight'));
ok('EZ-bar lifts use the 25 lb bar', app.barWeight('Skull crusher') === 25);
ok('leg press is plate-loaded with no bar', app.barWeight('Leg press') === 0);
ok('  …and 90 lb reads plates-only', /1×45/.test(app.platesText(90,0,'sled')) && /sled not counted/.test(app.platesText(90,0,'sled')), app.platesText(90,0,'sled'));
/* A landmine loads on ONE sleeve: 90 lb = 45 bar + one 45, not 45 + two 45s. */
ok('T-bar at 90 → one 45 on the sleeve', /On the sleeve: 1×45/.test(app.platesText(90,45,'landmine')), app.platesText(90,45,'landmine'));
ok('T-bar at 100 → 45 + 10', /On the sleeve: 1×45 \+ 1×10/.test(app.platesText(100,45,'landmine')), app.platesText(100,45,'landmine'));
ok('  …and it names the bar underneath', /45 lb bar/.test(app.platesText(100,45,'landmine')), app.platesText(100,45,'landmine'));
ok('landmine plates are never halved', app.plateBreakdown(90,45,'landmine').plates.join() === '45', app.plateBreakdown(90,45,'landmine'));
ok('typed variants resolve to landmine', ['T-bar row','T bar row','Tbar row','t-BAR ROW','Meadows row'].every(n=>app.barStyle(n)==='landmine'),
   ['T-bar row','T bar row','Tbar row','t-BAR ROW','Meadows row'].map(n=>[n,app.barStyle(n)]));
ok('a dumbbell lift has no bar at all', app.barWeight('Deficit sumo squat') === null);

console.log('\n── dead hangs are time-only ──');
app.DB.draft = { workout:'PULL 1', date:today, entries:[], stairs:{seconds:'',skipped:false},
  extras:{ deadhang:{ name:'Dead hang', sets:[{w:'',r:'30',skipped:false}] } } };
let hangCard = app.extraCard('deadhang');
ok('the collapsed card counts seconds, not reps', /\d+–\d+ sec/.test(hangCard), (hangCard.match(/range-badge[^<]*>[^<]*/)||[''])[0]);
app.accOpen.add('deadhang');
hangCard = app.extraCard('deadhang');
ok('no weight input is offered', !/ex-deadhang-w-/.test(hangCard));
ok('  …and no Weight column header', !/colhead">Weight/.test(hangCard));
ok('  …the seconds field is still there', /placeholder="sec"/.test(hangCard));
ok('abs still ask for weight', (()=>{ app.DB.draft.extras.abs={name:'Cable crunch', sets:[{w:'40',r:'12',skipped:false}]};
  app.accOpen.add('abs'); const c=app.extraCard('abs'); return /ex-abs-w-0/.test(c) && /colhead">Weight/.test(c); })());
ok('a hang never counts as a PR', (()=>{
  app.DB.draft=null;
  app.DB.sessions=[{ id:'h1', workout:'PULL 1', date:'2026-08-01', endedAt:1, entries:[], extras:{ deadhang:{name:'Dead hang', sets:[{w:'',r:'35',skipped:false}]} } }];
  return !app.exercisePRs().some(p=>p.name==='Dead hang'); })(), app.exercisePRs());

console.log('\n── weight change over the selected range ──');
ok('8.6 lb → a gallon of milk', app.weightEquivalent(-8.6,'lb') === 'a gallon of milk', app.weightEquivalent(-8.6,'lb'));
ok('17.2 lb → 2 gallons', /2× a gallon of milk/.test(app.weightEquivalent(-17.2,'lb')), app.weightEquivalent(-17.2,'lb'));
ok('a gain uses the same vocabulary', app.weightEquivalent(5,'lb') === 'a bag of flour', app.weightEquivalent(5,'lb'));
ok('under a pound → nothing to say', app.weightEquivalent(-0.4,'lb') === null);
ok('past 3× the biggest item it hedges', /^about /.test(app.weightEquivalent(-300,'lb')), app.weightEquivalent(-300,'lb'));
ok('kg converts before the lookup', app.weightEquivalent(-3.9,'kg') === 'a gallon of milk', app.weightEquivalent(-3.9,'kg'));
(()=>{
  app.DB = app.blank(); app.DB.unit='lb';
  const mk=(daysAgo,v)=>({date:dayOff(-daysAgo), value:v, mtime:1});
  app.DB.weights=[mk(60,205), mk(45,201), mk(20,197), mk(1,194)];
  app.setRange(9999);
  const all=app.rangeDelta();
  ok('all-time delta spans the whole log', all && Math.abs(all.lbs+11) < 0.01, all);
  ok('  …and reports the REAL span, not the window', all.span === 59 && all.from === dayOff(-60), {span:all.span, from:all.from});
  app.setRange(30);
  ok('30-day delta only sees the last 30 days', Math.abs(app.rangeDelta().lbs+3) < 0.01, app.rangeDelta());
  /* Picking 90d with 60 days of history must not claim 90 days. */
  app.setRange(90);
  const q=app.rangeDelta(), view90=app.viewWeight();
  ok('90d window, 60 days logged → says 59 days', q.span === 59 && /over 59 days/.test(view90) && !/90 days/.test(view90),
     (view90.match(/down over[^<]*/)||[''])[0]);
  ok('  …and names the first weigh-in date', view90.includes('since '+app.fmtDate(q.from)), (view90.match(/since [^—<]*/)||[''])[0]);
})();
[[1,'1 day'],[34,'34 days'],[74,'74 days'],[75,'2 months'],[120,'4 months'],[329,'11 months'],[365,'1 year'],[500,'1.4 years'],[1095,'3 years']]
  .forEach(([d,want])=> ok(`span wording: ${d} days → "${want}"`, app.spanLabel(d) === want, app.spanLabel(d)));

/* The 2026-07-25 incident: a stale device overwrote the cloud and four days of weigh-ins were lost,
   unrecoverably. Every rule below exists to make that impossible; none of them may regress. */
console.log('\n── sync merge: a stale device can never subtract ──');
const M = (remote, local, localWins) => app.mergeDB(remote, local, localWins);
const dbWith = (rows, updatedAt) => Object.assign(app.blank(), { petWeights: rows, updatedAt });
let merged = M(dbWith([{date:today, value:13.1, mtime:100}], 200), dbWith([{date:today, value:13.4, mtime:300}], 100));
ok('same-date collision resolves by mtime, not by side', merged.petWeights.length===1 && merged.petWeights[0].value===13.4, merged.petWeights);
merged = M(dbWith([{date:today, value:13.1, mtime:100}], 500), dbWith([{date:today, value:13.1, mtime:400, deletedAt:400}], 100));
ok('a delete is not resurrected by a newer-looking remote', !!merged.petWeights[0].deletedAt, merged.petWeights);
merged = M(dbWith([{date:today, value:13.1, mtime:100, deletedAt:100}], 900), dbWith([{date:today, value:13.9, mtime:800}], 100));
ok('delete here, re-add there → the re-add wins', !merged.petWeights[0].deletedAt && merged.petWeights[0].value===13.9, merged.petWeights);
merged = M(dbWith([{date:'2026-07-20', value:13.0, mtime:1}], 100), dbWith([{date:'2026-07-21', value:13.2, mtime:2}], 200));
ok('different dates union', merged.petWeights.length===2, merged.petWeights);
ok('rows stay date-sorted', merged.petWeights[0].date < merged.petWeights[1].date);

console.log('\n── storage & migrations ──');
app.DB = app.blank();
app.DB.petWeights.push(app.touch({date:today, value:13.1, at:Date.now()}));
app.DB.petWeights[0].deletedAt = Date.now();
ok('a soft-deleted row survives normalize (the tombstone matters)', app.normalize(JSON.parse(JSON.stringify(app.DB))).petWeights.length === 1);
const legacy = app.normalize({ _schema: 13, weights:[{date:'2026-01-01', value:190}], sessions:[] });
ok('an old backup gains the newer fields', Array.isArray(legacy.petWeights) && legacy.petName === 'Freddie');
ok('  …without touching the data already there', legacy.weights.length===1 && legacy.weights[0].value===190);
ok('  …and is stamped at the current schema', legacy._schema === app.SCHEMA, legacy._schema);
var gobletV14 = () => ({ _schema:14, gen:0, unit:'lb', weights:[], journal:{}, mobilityLog:{}, todos:[], cardio:[], ideas:[], hobbyLog:[], lawnLog:{}, lawn:null, wx:null,
  sessions:[{ id:'g1', workout:'LEGS 1', date:'2026-07-15', endedAt:1,
    entries:[{name:'Goblet squat', sets:[{w:'50',r:'12',skipped:false},{w:'50',r:'13',skipped:false}]},{name:'Leg press', sets:[]}], extras:{} }],
  draft:{ workout:'LEGS 1', date:'2026-08-08', entries:[{name:'Goblet squat', sets:[{w:'55',r:'',skipped:false}]}], extras:{}, stairs:{seconds:'',skipped:false} } });
const mig = app.normalize(gobletV14());
ok('goblet squats are renamed to the sumo squat', mig.sessions[0].entries[0].name === 'Deficit sumo squat', mig.sessions[0].entries[0].name);
ok('  …with weights and reps untouched', JSON.stringify(mig.sessions[0].entries[0].sets) === JSON.stringify([{w:'50',r:'12',skipped:false},{w:'50',r:'13',skipped:false}]));
ok('  …and other exercises left alone', mig.sessions[0].entries[1].name === 'Leg press');
ok('an in-progress workout is renamed too', mig.draft.entries[0].name === 'Deficit sumo squat', mig.draft.entries[0].name);
ok('migrations are idempotent', JSON.stringify(app.normalize(JSON.parse(JSON.stringify(mig)))) === JSON.stringify(mig));
ok('the strength history stays one line', (()=>{ app.DB = mig; app.DB.draft = null;
  return app.exercisePRs().some(p=>p.name==='Deficit sumo squat') && !app.exercisePRs().some(p=>p.name==='Goblet squat'); })(), app.exercisePRs().map(p=>p.name));
ok('the program no longer offers the old name', !JSON.stringify(app.PROGRAM).includes('Goblet squat'));

/* Canonical JSON text for deep-equality comparisons across this phase's differential blocks: object
   keys sorted recursively (key ORDER never matters — REG-06/07/08 compare by value, not by
   insertion order), array order kept (array order is meaningful — it's stored row order), and
   functions rendered as 'fn:' plus their name so a function-valued field is comparable at all. */
function canon(v){
  const walk = x => {
    if(typeof x === 'function') return 'fn:' + (x.name || 'anonymous');
    if(Array.isArray(x)) return x.map(walk);
    if(x && typeof x === 'object') return Object.keys(x).sort().reduce((o,k)=>{ o[k]=walk(x[k]); return o; }, {});
    return x;
  };
  return JSON.stringify(walk(v));
}
/* The legacy functions know exactly these ten; a collection declared later is exempt from legacy
   comparisons by construction, and is covered by its own tests. */
const LEGACY_COLLECTIONS = ['sessions','weights','petWeights','cardio','ideas','todos','hobbyLog','journal','mobilityLog','lawnLog'];

console.log('\n── blank() is derived from COLLECTIONS (REG-06) ──');
{
  const bl = app.blank_legacy();
  const bn = app.blank();
  const legacyKeys = Object.keys(bl);
  const diffKeys = legacyKeys.filter(k => canon(bl[k]) !== canon(bn[k]));
  ok('blank: every key the hand-written blank() had is unchanged', diffKeys.length === 0, diffKeys);
  /* Golden compares only the keys blank_legacy() actually has — bn (app.blank()) legitimately
     carries extra keys for collections declared after the legacy baseline (e.g. sleep, REG-16),
     which is exactly what the "every extra key…" check below already covers; comparing the whole
     object here would fail on that expected growth instead of on an actual divergence. */
  const legacyPortion = legacyKeys.reduce((o, k) => { o[k] = bn[k]; return o; }, {});
  golden('blank', canon(bl), canon(legacyPortion));

  const extraKeys = Object.keys(bn).filter(k => legacyKeys.indexOf(k) < 0);
  const badExtra = extraKeys.filter(name => {
    if(!(name in app.COLLECTIONS)) return true;
    const spec = app.COLLECTIONS[name], val = bn[name];
    return spec.kind === 'list'
      ? !(Array.isArray(val) && val.length === 0)
      : !(val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length === 0);
  });
  ok('blank: every extra key is a declared collection holding its kind\'s empty default', badExtra.length === 0, { extraKeys, badExtra });

  const shapeMismatch = Object.keys(app.COLLECTIONS).filter(name => {
    const spec = app.COLLECTIONS[name], val = bn[name];
    return spec.kind === 'list' ? !Array.isArray(val) : (!val || typeof val !== 'object' || Array.isArray(val));
  });
  ok('blank: every declared collection is present in its kind\'s shape', shapeMismatch.length === 0, shapeMismatch);
}
{
  const first = app.blank();
  first.sessions.push({ id:'x' });
  first.journal['2026-01-01'] = 'hi';
  first.hobbies.push('an extra hobby');
  const second = app.blank();
  ok('blank: returns fresh containers on every call',
     second.sessions.length === 0 && Object.keys(second.journal).length === 0 && second.hobbies.length === app.HOBBIES_DEFAULT.length,
     { sessions: second.sessions.length, journalKeys: Object.keys(second.journal).length, hobbies: second.hobbies.length });
}
{
  const bn = app.blank();
  ok('blank: scalar defaults unchanged',
     bn._schema === app.SCHEMA && bn.gen === 0 && bn.unit === 'lb' && bn.petName === 'Freddie'
     && bn.routineMode === '4day' && bn.draft === null && bn.lawn === null && bn.wx === null
     && bn.hobbySeedV2 === true && Array.isArray(bn.exercises) && bn.exercises.length === 0,
     { _schema: bn._schema, gen: bn.gen, unit: bn.unit, petName: bn.petName, routineMode: bn.routineMode,
       draft: bn.draft, lawn: bn.lawn, wx: bn.wx, hobbySeedV2: bn.hobbySeedV2, exercises: bn.exercises });
}
{
  const src = app.blank.toString().replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  ok('blank: reads only kind from the registry',
     /COLLECTIONS/.test(src) && /\bkind\b/.test(src)
     && !/\.key\b/.test(src) && !/\.sortBy\b/.test(src) && !/\.merge\b/.test(src) && !/\.columns\b/.test(src) && !/\.format\b/.test(src),
     src);
}

console.log('\n── the soft-delete filters are derived from COLLECTIONS (REG-07) ──');
const LIVE_WRAPPERS = [
  ['liveSessions','liveSessions_legacy','sessions'],
  ['liveWeights','liveWeights_legacy','weights'],
  ['livePetWeights','livePetWeights_legacy','petWeights'],
  ['liveCardio','liveCardio_legacy','cardio'],
  ['liveIdeas','liveIdeas_legacy','ideas'],
  ['liveTodos','liveTodos_legacy','todos'],
  ['liveHobbyLog','liveHobbyLog_legacy','hobbyLog'],
];
/* live, deletedAt truthy, deletedAt 0 (live), deletedAt null (live), a null entry, and a bare
   string — the same odd shapes a hand-edited backup or a stale migration could leave behind. */
const sixEntries = () => [ {n:1}, {n:2, deletedAt:5, mtime:5}, {n:3, deletedAt:0}, {n:4, deletedAt:null}, null, 'junk' ];
const liveApp = loadApp(APP_PATH);
liveApp.DB = liveApp.blank();
LIVE_WRAPPERS.forEach(([,,name]) => { liveApp.DB[name] = sixEntries(); });

LIVE_WRAPPERS.forEach(([wrapper, legacy]) => {
  const derived = liveApp[wrapper](), twin = liveApp[legacy]();
  ok('live: ' + wrapper + ' matches its hand-written twin', canon(derived) === canon(twin), { derived, twin });
  golden('live:' + wrapper, canon(twin), canon(derived));
});
LIVE_WRAPPERS.forEach(([wrapper, legacy]) => {
  const derived = liveApp[wrapper](), twin = liveApp[legacy]();
  const sameRefs = derived.length === twin.length && derived.every((row,i) => row === twin[i]);
  ok('live: ' + wrapper + ' returns the stored rows, not copies', sameRefs, { derivedLen: derived.length, twinLen: twin.length });
});

{
  liveApp.DB.cardio = undefined; liveApp.DB.ideas = null; liveApp.DB.todos = [];
  const cases = [['liveCardio','liveCardio_legacy'],['liveIdeas','liveIdeas_legacy'],['liveTodos','liveTodos_legacy']];
  const allEmpty = cases.every(([w,l]) => {
    const derived = liveApp[w](), twin = liveApp[l]();
    return Array.isArray(derived) && derived.length === 0 && canon(derived) === canon(twin);
  });
  ok('live: a missing, null or empty collection gives []', allEmpty);
  liveApp.DB.cardio = sixEntries(); liveApp.DB.ideas = sixEntries(); liveApp.DB.todos = sixEntries();
}
{
  const lenBefore = liveApp.DB.sessions.length;
  const first = liveApp.liveSessions(), second = liveApp.liveSessions();
  ok('live: calling a filter twice changes nothing', canon(first) === canon(second) && liveApp.DB.sessions.length === lenBefore);
}
{
  liveApp.DB.weights = [{ n:1, date:'2026-01-01' }, { n:2, date:'2026-01-02' }];
  const before = liveApp.liveWeights().length;
  liveApp.softDelete(liveApp.DB.weights, x => x && x.n === 1);
  const after = liveApp.liveWeights().length;
  ok('live: a delete between two reads shows on the next read', after === before - 1, { before, after });
}
Object.keys(liveApp.COLLECTIONS)
  .filter(name => liveApp.COLLECTIONS[name].kind === 'list' && liveApp.COLLECTIONS[name].soft === true)
  .forEach(name => {
    const a = loadApp(APP_PATH); a.DB = a.blank();
    a.DB[name] = [{ id:'live1' }, { id:'dead1', deletedAt: Date.now(), mtime: Date.now() }];
    ok('live: soft collection ' + name + ' hides a deleted row', a.liveOf(name).length === 1, a.liveOf(name));
  });
{
  let threwJournal = false, threwNope = false;
  try { liveApp.liveOf('journal'); } catch(e){ threwJournal = true; }
  try { liveApp.liveOf('nope'); } catch(e){ threwNope = true; }
  ok('live: liveOf refuses a name that is not a declared soft list', threwJournal && threwNope);
}
{
  const delegates = LIVE_WRAPPERS.every(([wrapper, , name]) => new RegExp("liveOf\\(\\s*'" + name + "'\\s*\\)").test(liveApp[wrapper].toString()));
  ok('live: every wrapper delegates to liveOf', delegates);
}
ok('live: no dynamically generated filters', !/(window|globalThis)\s*\[\s*['"`]live/.test(liveApp.__src));

/* The failure this whole workstream exists to prevent, replayed end to end.
   Migration 15 renamed rows in memory, nothing persisted them, the rows carried no `mtime`, and the
   next merge handed the stale names back — while `_schema` was stamped 15 anyway, so the migration
   could never run again. Six sessions in Ian's 2026-08-10 export still said "Goblet squat" at
   schema 15. If any of these five go red, that bug is back. */
console.log('\n── a migration must survive the next sync ──');
const migratedRows = () => {
  const d = app.normalize(gobletV14());
  return d.sessions[0];
};
ok('a rewritten row is stamped with a fresh mtime', typeof migratedRows().mtime === 'number', migratedRows().mtime);
ok('  …so the merge prefers it over the untouched copy', (()=>{
  const local = app.normalize(gobletV14());                      // this device: migrated, touched
  const stale = JSON.parse(JSON.stringify(gobletV14()));         // the other device: pre-migration, no mtime
  stale._schema = 15; stale.updatedAt = Date.now() + 60000;      // and it LOOKS newer, which is what used to decide it
  local.updatedAt = Date.now();
  const out = app.mergeDB(stale, local);
  return out.sessions[0].entries[0].name === 'Deficit sumo squat';
})(), 'the stale name won the merge');
ok('data already stamped at 15 with old names is still repaired', (()=>{
  const reverted = JSON.parse(JSON.stringify(gobletV14()));
  reverted._schema = 15;                                          // exactly the state of Ian's export
  return app.normalize(reverted).sessions[0].entries[0].name === 'Deficit sumo squat';
})());
ok('the hand-typed capitalisation is folded in too', (()=>{
  const typed = JSON.parse(JSON.stringify(gobletV14()));
  typed._schema = 15; typed.sessions[0].entries[0].name = 'Deficit Sumo Squat';
  return app.normalize(typed).sessions[0].entries[0].name === 'Deficit sumo squat';
})());
/* Migrations must settle. If a boot re-touches rows it already migrated, every open of the app
   would churn `mtime` and re-push the whole history to the other device forever. */
ok('a second run touches nothing (migrations settle)', (()=>{
  const once = app.normalize(gobletV14());
  const stamps = once.sessions.map(s=>s.mtime);
  const twice = app.normalize(JSON.parse(JSON.stringify(once)));
  return JSON.stringify(twice.sessions.map(s=>s.mtime)) === JSON.stringify(stamps);
})());

/* ── every sync incident, replayed: legacy merge vs current merge (REG-13) ──
 * Every rule CLAUDE.md's "Rules that exist because breaking them cost real data" section names is
 * replayed here as a synthetic two-device fixture, run through BOTH mergeDB_legacy and mergeDB.
 * At this point in the phase the two are still the same code (mergeDB_legacy is a verbatim copy),
 * so this block is a CHARACTERISATION BASELINE — proof the fixtures actually exercise the rule
 * they're named for. Plan 01-03 Task 2 must keep every one of these green after mergeDB is thinned
 * to call mergeCollections(); a break there means the derivation diverged from the frozen behaviour.
 */
console.log('\n── every sync incident, replayed: legacy merge vs current merge (REG-13) ──');

/* Deep-copies through JSON. Every merge call gets fresh inputs, because normalizeDraft mutates the
   newer side's draft object in place — reusing one fixture object across two merge calls would let
   the first call's repair leak into the second. */
function clone(x){ return x === null || x === undefined ? x : JSON.parse(JSON.stringify(x)); }

/* canon(out) after dropping every key that is a COLLECTIONS name NOT in LEGACY_COLLECTIONS. A
   collection declared after this phase's baseline is exempt, because mergeDB_legacy carries it
   wholesale (via blank_legacy()'s Object.assign) instead of unioning it — comparing it would only
   prove blank_legacy() and blank() disagree, which REG-06's own differential already covers.

   The `draft` key is dropped too. From Phase 4 the in-progress workout is device-local: the live
   mergeDB() never returns a draft, while the frozen mergeDB_legacy still carries one by recency.
   That divergence is intended, so the comparison leaves the draft out and the DRAFT block further
   down asserts the live behaviour directly. */
function legacyView(out){
  const copy = Object.assign({}, out);
  Object.keys(app.COLLECTIONS).forEach(name => { if(LEGACY_COLLECTIONS.indexOf(name) < 0) delete copy[name]; });
  delete copy.draft;
  return canon(copy);
}

/* Runs mergeDB_legacy and mergeDB on separate clones of the same inputs, asserts their legacyView()
   results are equal (ok labelled "merge parity: " + label), and returns the DERIVED output so the
   caller can make incident-specific assertions on it. On a mismatch, the extra lists only the
   differing top-level keys, not the whole (potentially huge) object. */
function sameMerge(label, remote, local, localWins){
  const legacyOut = app.mergeDB_legacy(clone(remote), clone(local), localWins);
  const derivedOut = app.mergeDB(clone(remote), clone(local), localWins);
  const a = legacyView(legacyOut), b = legacyView(derivedOut);
  if(a === b){
    ok('merge parity: ' + label, true);
  } else {
    const aObj = JSON.parse(a), bObj = JSON.parse(b);
    const diffKeys = Object.keys(aObj).filter(k => JSON.stringify(aObj[k]) !== JSON.stringify(bObj[k]));
    ok('merge parity: ' + label, false, diffKeys);
  }
  golden('merge:' + label, a, b);
  return derivedOut;
}

/* One row factory per legacy list, keyed by exactly the fields that list's key function uses, so
   two calls with the same tag collide on purpose and two calls with different tags never do. The
   extra fields (mtime, deletedAt, value, …) are merged in on top. */
const ROW_FOR = {
  sessions:   (tag, extra) => Object.assign({ id: tag, entries: [] }, extra),
  weights:    (tag, extra) => Object.assign({ date: tag }, extra),
  petWeights: (tag, extra) => Object.assign({ date: tag }, extra),
  cardio:     (tag, extra) => Object.assign({ id: tag }, extra),
  ideas:      (tag, extra) => Object.assign({ id: tag }, extra),
  todos:      (tag, extra) => Object.assign({ created: tag, text: tag }, extra),
  hobbyLog:   (tag, extra) => Object.assign({ date: tag, item: tag, cat: tag }, extra),
};
const LEGACY_LISTS = ['sessions','weights','petWeights','cardio','ideas','todos','hobbyLog'];
const LEGACY_MAPS = ['journal','mobilityLog','lawnLog'];
/* A local helper, NOT populatedDB() (declared later in the file) — one ROW_FOR row in every legacy
   list, one day in every legacy map, all tagged so two calls with different tags never collide. */
function populatedLegacyDB(tag, mtime){
  const d = app.blank();
  LEGACY_LISTS.forEach(name => { d[name] = [ROW_FOR[name](tag, { mtime })]; });
  LEGACY_MAPS.forEach(name => { d[name] = { [today]: name === 'journal' ? ('line-' + tag) : { flag: true } }; });
  return d;
}

{
  // "blind-write 2026-07-25": the stale device holds the NEWER wall-clock updatedAt (that's the bug).
  const dates3 = ['2026-07-20', '2026-07-21', '2026-07-22'];
  const dates7 = dates3.concat(['2026-07-23', '2026-07-24', '2026-07-25', '2026-07-26']);
  const staleRemote = Object.assign(app.blank(), { weights: dates3.map(d => ({ date: d, value: 190, mtime: 100 })), updatedAt: 900 });
  const freshLocal  = Object.assign(app.blank(), { weights: dates7.map(d => ({ date: d, value: 190, mtime: 100 })), updatedAt: 100 });
  const out = sameMerge('blind-write 2026-07-25', staleRemote, freshLocal, false);
  ok('merge incident: blind-write 2026-07-25 keeps all 7 dates', out.weights.length === 7, out.weights.map(w=>w.date));
}
{
  // "migration 15 replay": a pre-migration device (still schema 15, no mtime) meets the migrated one.
  const local = app.normalize(gobletV14());
  local.updatedAt = Date.now();
  const remote = JSON.parse(JSON.stringify(gobletV14()));
  remote._schema = 15;
  remote.updatedAt = Date.now() + 60000; // looks newer — exactly what fooled the old merge
  const out = sameMerge('migration 15 replay', remote, local, false);
  ok('merge incident: migration 15 replay keeps the renamed exercise', out.sessions[0].entries[0].name === 'Deficit sumo squat', out.sessions[0].entries[0].name);
}
['mobilityLog', 'lawnLog'].forEach(name => {
  // "explicit false beats an older true": the newer side's explicit false must win.
  const remoteNewer = Object.assign(app.blank(), { [name]: { [today]: { mowed: false } }, updatedAt: 900 });
  const localOlder  = Object.assign(app.blank(), { [name]: { [today]: { mowed: true } }, updatedAt: 100 });
  const out = sameMerge('explicit false beats an older true (' + name + ')', remoteNewer, localOlder, false);
  ok('merge incident: explicit false beats an older true (' + name + ')', out[name][today].mowed === false, out[name][today]);
});
['mobilityLog', 'lawnLog'].forEach(name => {
  // "absence cannot turn a flag off": the newer side simply never logged the day.
  const remoteNewer = Object.assign(app.blank(), { [name]: {}, updatedAt: 900 });
  const localOlder  = Object.assign(app.blank(), { [name]: { [today]: { mowed: true } }, updatedAt: 100 });
  const out = sameMerge('absence cannot turn a flag off (' + name + ')', remoteNewer, localOlder, false);
  ok('merge incident: absence cannot turn a flag off (' + name + ')', out[name][today].mowed === true, out[name][today]);
});
['mobilityLog', 'lawnLog'].forEach(name => {
  // "inner keys are never unioned": the whole newer object wins, not a per-key merge.
  const remoteNewer = Object.assign(app.blank(), { [name]: { [today]: { watered: true } }, updatedAt: 900 });
  const localOlder  = Object.assign(app.blank(), { [name]: { [today]: { mowed: true } }, updatedAt: 100 });
  const out = sameMerge('inner keys are never unioned (' + name + ')', remoteNewer, localOlder, false);
  ok('merge incident: inner keys are never unioned (' + name + ')', JSON.stringify(out[name][today]) === JSON.stringify({ watered: true }), out[name][today]);
});
{
  // "journal lines union, newer first": older day has "a\nb", newer day has "b\nc" → b, c, a.
  const remoteOlder = Object.assign(app.blank(), { journal: { [today]: 'a\nb' }, updatedAt: 100 });
  const localNewer  = Object.assign(app.blank(), { journal: { [today]: 'b\nc' }, updatedAt: 900 });
  const out = sameMerge('journal lines union, newer first', remoteOlder, localNewer, false);
  ok('merge incident: journal lines union, newer first', out.journal[today] === 'b\nc\na', out.journal[today]);
}
{
  // "Erase all data: the erased side wins wholesale", both argument positions.
  const erasedRemote = Object.assign(app.blank(), { gen: 1, updatedAt: 100 });
  const fullLocal = Object.assign(populatedLegacyDB('erase', 500), { gen: 0, updatedAt: 900 });
  const everyEmpty = out => LEGACY_LISTS.every(n => out[n].length === 0) && LEGACY_MAPS.every(n => Object.keys(out[n]).length === 0) && !('wx' in out);
  let out = sameMerge('Erase all data: the erased side wins wholesale', erasedRemote, fullLocal, false);
  ok('merge incident: Erase all data: the erased side wins wholesale', everyEmpty(out), out);
  out = sameMerge('Erase all data: the erased side wins wholesale (swapped)', fullLocal, erasedRemote, false);
  ok('merge incident: Erase all data: the erased side wins wholesale (swapped)', everyEmpty(out), out);
}
{
  // "Import→Replace: the replacing side wins wholesale": local's gen 2 rows entirely replace remote's gen 1 rows.
  const remoteOld = Object.assign(populatedLegacyDB('remote-old', 100), { gen: 1, updatedAt: 100 });
  const localNew  = Object.assign(populatedLegacyDB('local-new', 500), { gen: 2, updatedAt: 900 });
  const out = sameMerge('Import→Replace: the replacing side wins wholesale', remoteOld, localNew, false);
  ok('merge incident: Import→Replace: the replacing side wins wholesale',
     LEGACY_LISTS.every(n => JSON.stringify(out[n]) === JSON.stringify(localNew[n])), out);
}
LEGACY_LISTS.forEach(name => {
  // "a delete is never resurrected": the delete's device LOOKS stale (older updatedAt) but its
  // higher per-row mtime must still win.
  const deletedRow = ROW_FOR[name]('del-' + name, { mtime: 900, deletedAt: 900 });
  const liveRow    = ROW_FOR[name]('del-' + name, { mtime: 100 });
  const deviceWithDelete = Object.assign(app.blank(), { [name]: [deletedRow], updatedAt: 100 });
  const deviceWithLive   = Object.assign(app.blank(), { [name]: [liveRow], updatedAt: 900 });
  const out = sameMerge('a delete is never resurrected (' + name + ')', deviceWithLive, deviceWithDelete, false);
  ok('merge incident: a delete is never resurrected (' + name + ')', !!out[name][0].deletedAt, out[name]);
});
LEGACY_LISTS.forEach(name => {
  // "delete here, re-add there": the re-add's higher mtime wins over the earlier delete.
  const deletedRow = ROW_FOR[name]('readd-' + name, { mtime: 100, deletedAt: 100 });
  const liveRow    = ROW_FOR[name]('readd-' + name, { mtime: 800 });
  const deviceA = Object.assign(app.blank(), { [name]: [deletedRow], updatedAt: 100 });
  const deviceB = Object.assign(app.blank(), { [name]: [liveRow], updatedAt: 900 });
  const out = sameMerge('delete here, re-add there (' + name + ')', deviceA, deviceB, false);
  ok('merge incident: delete here, re-add there (' + name + ')', !out[name][0].deletedAt, out[name]);
});
LEGACY_LISTS.forEach(name => {
  // "equal mtime: the newer device decides": whole-DB updatedAt breaks the tie when mtimes match
  // exactly; with equal updatedAt too, localWins decides.
  const rowA = ROW_FOR[name]('tie-' + name, { mtime: 500, val: 'A' });
  const rowB = ROW_FOR[name]('tie-' + name, { mtime: 500, val: 'B' });
  const remote = Object.assign(app.blank(), { [name]: [rowA], updatedAt: 200 });
  const localNewer = Object.assign(app.blank(), { [name]: [rowB], updatedAt: 900 });
  let out = sameMerge('equal mtime: the newer device decides (' + name + ')', remote, localNewer, false);
  ok('merge incident: equal mtime: the newer device decides (' + name + ')', out[name][0].val === 'B', out[name]);

  const remoteTie = Object.assign(app.blank(), { [name]: [rowA], updatedAt: 500 });
  const localTie  = Object.assign(app.blank(), { [name]: [rowB], updatedAt: 500 });
  out = sameMerge('equal mtime, equal updatedAt, localWins true (' + name + ')', remoteTie, localTie, true);
  ok('merge incident: equal mtime, equal updatedAt, localWins true — local wins (' + name + ')', out[name][0].val === 'B', out[name]);
});
{
  // "pre-id sessions keep their identities" (Pitfall 3): sessKey's composite fallback must still
  // distinguish two id-less sessions that differ only by `skipped`, and collapse two identical ones.
  const sess1 = { date: today, workout: 'PUSH 1', endedAt: 1, skipped: false, entries: [], mtime: 100 };
  const sess2 = { date: today, workout: 'PUSH 1', endedAt: 1, skipped: true, entries: [], mtime: 100 };
  const remote1 = Object.assign(app.blank(), { sessions: [sess1], updatedAt: 100 });
  const local1  = Object.assign(app.blank(), { sessions: [sess2], updatedAt: 200 });
  const out1 = sameMerge('pre-id sessions keep their identities: skipped differs', remote1, local1, false);
  ok('merge incident: pre-id sessions keep their identities: skipped differs gives 2 rows', out1.sessions.length === 2, out1.sessions);

  const dup1 = { date: today, workout: 'PULL 1', endedAt: 2, skipped: false, entries: [], mtime: 100 };
  const dup2 = { date: today, workout: 'PULL 1', endedAt: 2, skipped: false, entries: [], mtime: 100 };
  const remote2 = Object.assign(app.blank(), { sessions: [dup1], updatedAt: 100 });
  const local2  = Object.assign(app.blank(), { sessions: [dup2], updatedAt: 200 });
  const out2 = sameMerge('pre-id sessions keep their identities: identical rows collapse', remote2, local2, false);
  ok('merge incident: pre-id sessions keep their identities: identical rows give 1 row', out2.sessions.length === 1, out2.sessions);
}
{
  // "a finished workout's null draft beats a stale draft": null must win over a stale non-null draft.
  const validDraft = { workout: 'PUSH 1', date: today, entries: [], extras: {}, stairs: { level: '', seconds: '', skipped: false, reason: '' } };
  const olderWithDraft = Object.assign(app.blank(), { draft: validDraft, updatedAt: 100 });
  const newerNullDraft = Object.assign(app.blank(), { draft: null, updatedAt: 900 });
  const out = sameMerge("a finished workout's null draft beats a stale draft", newerNullDraft, olderWithDraft, false);
  // The safety property still holds, by a stronger mechanism: no draft leaves the merge at all (D-04).
  ok("merge incident: a finished workout's null draft beats a stale draft", !('draft' in out), out.draft);
}
{
  // "the weather cache never syncs": neither side's wx may reach the output.
  const remote = Object.assign(app.blank(), { wx: { at: Date.now(), data: {} }, updatedAt: 100 });
  const local  = Object.assign(app.blank(), { wx: { at: Date.now(), data: {} }, updatedAt: 900 });
  const out = sameMerge('the weather cache never syncs', remote, local, false);
  ok('merge incident: the weather cache never syncs', !('wx' in out), Object.keys(out));
}
{
  // "empty inputs": (null, null), ({}, populated), (populated, {}) — every declared collection present.
  const populated = populatedLegacyDB('empty-pair', 100);
  [[null, null], [{}, populated], [populated, {}]].forEach(([remote, local], i) => {
    const out = sameMerge('empty inputs #' + (i + 1), remote, local, false);
    const allPresent = Object.keys(app.COLLECTIONS).every(name => name in out);
    ok('merge incident: empty inputs #' + (i + 1) + ' — every declared collection present', allPresent, Object.keys(out));
  });
}
{
  // "schema never goes backwards": the higher _schema always wins, merge path or wholesale path.
  const remote = Object.assign(app.blank(), { _schema: app.SCHEMA + 2, updatedAt: 900 });
  const local  = Object.assign(app.blank(), { _schema: app.SCHEMA, updatedAt: 100 });
  const out = sameMerge('schema never goes backwards', remote, local, false);
  ok('merge incident: schema never goes backwards', out._schema === app.SCHEMA + 2, out._schema);
}
{
  // "gen off by one": gens 3 vs 4 replace wholesale; gens 4 vs 4 union.
  const remote3 = Object.assign(populatedLegacyDB('gen3', 100), { gen: 3, updatedAt: 100 });
  const local4  = Object.assign(populatedLegacyDB('gen4', 500), { gen: 4, updatedAt: 900 });
  let out = sameMerge('gen off by one: 3 vs 4 replaces wholesale', remote3, local4, false);
  ok('merge incident: gen off by one: 3 vs 4 replaces wholesale', LEGACY_LISTS.every(n => JSON.stringify(out[n]) === JSON.stringify(local4[n])), out);

  const remote4a = Object.assign(populatedLegacyDB('gen4a', 100), { gen: 4, updatedAt: 100 });
  const remote4b = Object.assign(populatedLegacyDB('gen4b', 500), { gen: 4, updatedAt: 900 });
  out = sameMerge('gen off by one: 4 vs 4 unions', remote4a, remote4b, false);
  ok('merge incident: gen off by one: 4 vs 4 unions', LEGACY_LISTS.every(n => out[n].length === 2), out);
}
/* PITFALLS Pitfall 1's own hazard, named for exactly that hazard and asserted on app.mergeDB
   (never the legacy copy): the derived merge must still leave zero survivors from the losing side
   on a gen mismatch, in both directions, for Erase all data and Import→Replace alike. */
{
  const erasedRemote = Object.assign(app.blank(), { gen: 1, updatedAt: 100 });
  const fullLocal = Object.assign(populatedLegacyDB('hazard-erase', 500), { gen: 0, updatedAt: 900 });
  const erasedOut = app.mergeDB(clone(erasedRemote), clone(fullLocal), false);
  const erasedOk = LEGACY_LISTS.every(n => erasedOut[n].length === 0) && LEGACY_MAPS.every(n => Object.keys(erasedOut[n]).length === 0);

  const oldRemote = Object.assign(populatedLegacyDB('hazard-old', 100), { gen: 1, updatedAt: 100 });
  const newLocal  = Object.assign(populatedLegacyDB('hazard-new', 500), { gen: 2, updatedAt: 900 });
  const replaceOut = app.mergeDB(clone(oldRemote), clone(newLocal), false);
  const replaceOk = LEGACY_LISTS.every(n => JSON.stringify(replaceOut[n]) === JSON.stringify(newLocal[n]));

  ok('merge: derived mergeDB still short-circuits wholesale-replace on gen mismatch — Erase all and Import→Replace leave zero survivors',
     erasedOk && replaceOk, { erasedOut, replaceOut });
}

/* The gen-mismatch block copied verbatim from mergeDB itself (not mergeDB_legacy, which says
   blank_legacy) BEFORE Task 2's edit — the pre-phase text this phase's own diff must leave
   untouched, whitespace aside.
   Phase 4 adds exactly one statement to it, `delete win.draft;`: D-04 names this branch explicitly
   (an Erase or Import→Replace must not carry a draft across the wire either). REG-10's property —
   an early return before any per-collection merge — is still asserted by the ordering check below. */
const GEN_BLOCK = `const rG = +r.gen || 0, lG = +l.gen || 0;
  if(rG !== lG){
    const win = Object.assign({}, blank(), lG > rG ? l : r);
    win.gen = Math.max(rG, lG);
    win.updatedAt = Math.max(+r.updatedAt||0, +l.updatedAt||0);
    win._schema = Math.max(+r._schema||0, +l._schema||0, SCHEMA);
    delete win.wx;
    delete win.draft;
    return win;
  }`;

console.log('\n── mergeDB() is derived from COLLECTIONS (REG-09/REG-10/REG-05) ──');
{
  const collapse = s => s.replace(/\s+/g, ' ').trim();
  ok('merge: the gen-mismatch block is the pre-phase block plus the Phase 4 draft strip',
     collapse(app.mergeDB.toString()).includes(collapse(GEN_BLOCK)));
}
{
  const src = app.mergeDB.toString();
  ok('merge: the gen early return comes before mergeCollections',
     src.indexOf('return win;') >= 0 && src.indexOf('mergeCollections(') >= 0 && src.indexOf('return win;') < src.indexOf('mergeCollections('));
}
{
  const src = app.mergeDB.toString();
  ok('merge: mergeDB delegates every per-collection merge', !src.includes('mergeUnion(') && !src.includes('mergeDateMap('));
}
{
  const inst = loadApp(APP_PATH);
  inst.COLLECTIONS.lawnLog.merge = 'bogus';
  let threw = null;
  try { inst.mergeDB(inst.blank(), inst.blank(), false); } catch(e){ threw = e; }
  ok('merge: an unrecognised map strategy throws, never defaults', !!threw && /lawnLog/.test(threw.message), threw && threw.message);
}
{
  const inst = loadApp(APP_PATH);
  inst.COLLECTIONS.cardio.merge = 'replace-whole';
  let threw = null;
  try { inst.mergeDB(inst.blank(), inst.blank(), false); } catch(e){ threw = e; }
  ok('merge: a list with a map strategy throws, never defaults', !!threw && /cardio/.test(threw.message), threw && threw.message);
}
{
  const shuffledA = Object.assign(app.blank(), {
    weights: [{ date:'2026-08-03', value:1, mtime:10 }, { date:'2026-08-01', value:2, mtime:10 }],
    petWeights: [{ date:'2026-08-02', value:1, mtime:10 }],
    sessions: [{ id:'z', date:'2026-08-05', endedAt:1, mtime:10, entries:[] }, { id:'a', date:'2026-08-01', endedAt:2, mtime:10, entries:[] }],
    cardio: [{ id:'c2', date:'2026-08-02', mtime:10 }, { id:'c1', date:'2026-08-01', mtime:10 }],
    updatedAt: 100,
  });
  const shuffledB = Object.assign(app.blank(), {
    weights: [{ date:'2026-08-02', value:3, mtime:10 }],
    petWeights: [{ date:'2026-08-04', value:2, mtime:10 }, { date:'2026-08-01', value:3, mtime:10 }],
    sessions: [{ id:'m', date:'2026-08-03', endedAt:1, mtime:10, entries:[] }],
    cardio: [{ id:'c3', date:'2026-08-03', mtime:10 }],
    updatedAt: 900,
  });
  const legacyOut = app.mergeDB_legacy(clone(shuffledA), clone(shuffledB), false);
  const derivedOut = app.mergeDB(clone(shuffledA), clone(shuffledB), false);
  const isSorted = (arr, cmp) => arr.every((v,i) => i===0 || cmp(arr[i-1], v) <= 0);
  const weightsSorted = isSorted(derivedOut.weights, (a,b)=>String(a.date).localeCompare(String(b.date)));
  const petWeightsSorted = isSorted(derivedOut.petWeights, (a,b)=>String(a.date).localeCompare(String(b.date)));
  const sessionsSorted = isSorted(derivedOut.sessions, app.sessionSort);
  const cardioMatchesLegacyOrder = JSON.stringify(derivedOut.cardio.map(c=>c.id)) === JSON.stringify(legacyOut.cardio.map(c=>c.id));
  ok('merge: declared sortBy is applied, undeclared lists keep merge order',
     weightsSorted && petWeightsSorted && sessionsSorted && cardioMatchesLegacyOrder,
     { weightsSorted, petWeightsSorted, sessionsSorted, derivedCardio: derivedOut.cardio.map(c=>c.id), legacyCardio: legacyOut.cardio.map(c=>c.id) });
}

/* ── a seeded random battery: legacy vs derived, and the merge laws (REG-13/REG-09) ──
 * PITFALLS Pitfall 5: property tests are written at the mergeDB(remote, local, localWins) level,
 * never at the raw mergeUnion/mergeDateMap level — only mergeDB owns recomputing which side is
 * newer. A law that fails identically on mergeDB_legacy is a pre-existing property of the frozen
 * merge, not a derivation bug (see the map-associativity check below).
 */
console.log('\n── a seeded random battery: legacy vs derived, and the merge laws (REG-13/REG-09) ──');

function mulberry32(seed){
  let a = seed >>> 0;
  return function(){
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SEED = 20260911, N = 200;

const TAG_POOL = ['tagA', 'tagB', 'tagC', 'tagD'];
const MTIME_POOL = [undefined, 1, 2, 2];
const UPDATED_AT_POOL = [100, 100, 500, 900];
const JOURNAL_LINES = ['first line', 'second line', 'third line', 'fourth line'];
const RANDOM_MAP_DAYS = [dayOff(-1), dayOff(-2), dayOff(-3)];

/* 'laws' mode never repeats an mtime or an updatedAt anywhere in the battery, so idempotence,
   commutativity and associativity are never accidentally satisfied by a coincidental tie. */
let lawsMtimeSeq = 1, lawsUpdatedAtSeq = 1;

const PUSH1_DRAFT = () => ({ workout:'PUSH 1', date:today, entries:[], extras:{}, stairs:{level:'',seconds:'',skipped:false,reason:''} });
const PUSH1_DRAFT_NO_STAIRS = () => { const d = PUSH1_DRAFT(); delete d.stairs; return d; };

function genDevice(rand, mode){
  const d = app.blank();
  LEGACY_LISTS.forEach(name => {
    const rowCount = Math.floor(rand() * 5); // 0..4
    const pool = mode === 'laws' ? TAG_POOL.slice() : null; // drawn without replacement: distinct within one device
    const rows = [];
    for(let i = 0; i < rowCount; i++){
      const tag = mode === 'laws' ? pool.splice(Math.floor(rand() * pool.length), 1)[0]
                                   : TAG_POOL[Math.floor(rand() * TAG_POOL.length)];
      const mtime = mode === 'laws' ? lawsMtimeSeq++ : MTIME_POOL[Math.floor(rand() * MTIME_POOL.length)];
      const extra = { mtime };
      if(rand() < 0.2) extra.deletedAt = mtime !== undefined ? mtime : 1;
      rows.push(ROW_FOR[name](tag, extra));
    }
    d[name] = rows;
  });

  d.journal = {};
  RANDOM_MAP_DAYS.forEach(day => {
    const lineCount = 1 + Math.floor(rand() * 3);
    const lines = [];
    for(let i = 0; i < lineCount; i++) lines.push(JOURNAL_LINES[Math.floor(rand() * JOURNAL_LINES.length)]);
    d.journal[day] = lines.join('\n');
  });
  ['mobilityLog', 'lawnLog'].forEach(name => {
    d[name] = {};
    RANDOM_MAP_DAYS.forEach(day => {
      if(rand() < 0.2) return; // sometimes the day is absent
      d[name][day] = { mowed: rand() < 0.5, watered: rand() < 0.5 }; // explicit booleans, false included
    });
  });

  d.updatedAt = mode === 'laws' ? lawsUpdatedAtSeq++ : UPDATED_AT_POOL[Math.floor(rand() * UPDATED_AT_POOL.length)];
  d.gen = mode === 'laws' ? 0 : (rand() < 0.9 ? 0 : 1);
  if(mode === 'laws'){
    d.draft = null;
  } else {
    const r = rand();
    d.draft = r < 0.7 ? null : (r < 0.9 ? PUSH1_DRAFT() : PUSH1_DRAFT_NO_STAIRS());
  }
  if(rand() < 0.3) d.wx = { at: Date.now(), data: {} };
  return d;
}

/* Per legacy collection: lists by their COLLECTIONS key (tombstones included), replace-whole maps
   by day, journal by day as the sorted set of distinct trimmed non-empty lines. Content, never
   array order — REG-06/07/08 and this differential both compare by value. */
function contentOf(db){
  const out = {};
  LEGACY_LISTS.forEach(name => {
    const spec = app.COLLECTIONS[name];
    const keyOf = typeof spec.key === 'function' ? spec.key : (x => x[spec.key]);
    const map = {};
    (db[name] || []).forEach(row => { map[keyOf(row)] = canon(row); });
    out[name] = map;
  });
  ['mobilityLog', 'lawnLog'].forEach(name => {
    const map = {};
    Object.keys(db[name] || {}).forEach(day => { map[day] = canon(db[name][day]); });
    out[name] = map;
  });
  const journalMap = {};
  Object.keys(db.journal || {}).forEach(day => {
    const lines = String(db.journal[day] || '').split('\n').map(l => l.trim()).filter(Boolean);
    journalMap[day] = Array.from(new Set(lines)).sort();
  });
  out.journal = journalMap;
  return canon(out);
}
/* Associativity is checked on list collections only (map non-associativity is the documented finding
   below), so this restricts contentOf's comparison to just the list half. */
function contentOfLists(db){
  const out = {};
  LEGACY_LISTS.forEach(name => {
    const spec = app.COLLECTIONS[name];
    const keyOf = typeof spec.key === 'function' ? spec.key : (x => x[spec.key]);
    const map = {};
    (db[name] || []).forEach(row => { map[keyOf(row)] = canon(row); });
    out[name] = map;
  });
  return canon(out);
}

{
  const rand = mulberry32(SEED);
  let firstMismatch = null;
  let goldenMismatches = 0, firstGoldenMismatch = null;
  for(let i = 0; i < N; i++){
    const A = genDevice(rand, 'differential');
    const B = genDevice(rand, 'differential');
    [false, true].forEach(lw => {
      if(firstMismatch) return;
      const legacyOut = legacyView(app.mergeDB_legacy(clone(A), clone(B), lw));
      const derivedOut = legacyView(app.mergeDB(clone(A), clone(B), lw));
      if(legacyOut !== derivedOut){
        const aObj = JSON.parse(legacyOut), bObj = JSON.parse(derivedOut);
        const diffKeys = Object.keys(aObj).filter(k => JSON.stringify(aObj[k]) !== JSON.stringify(bObj[k]));
        firstMismatch = { index: i, localWins: lw, diffKeys };
      }
      const label = 'random:' + i + ':' + lw;
      const match = golden(label, legacyOut, derivedOut, { silent: true });
      if(!match){ goldenMismatches++; if(!firstGoldenMismatch) firstGoldenMismatch = label; }
    });
  }
  ok('random differential: 400 seeded merges, legacy and derived identical', !firstMismatch, firstMismatch);
  ok('golden: random battery — 400 derived merges match the recorded legacy merges',
     goldenMismatches === 0, { mismatches: goldenMismatches, first: firstGoldenMismatch });
}

{
  const rand = mulberry32(SEED + 1);
  let idempotenceFail = null, commutativityFail = null, associativityFail = null;
  for(let i = 0; i < N; i++){
    const A = genDevice(rand, 'laws');
    const B = genDevice(rand, 'laws');
    const C = genDevice(rand, 'laws');

    if(!idempotenceFail){
      const merged = contentOf(app.mergeDB(clone(A), clone(A), false));
      if(merged !== contentOf(A)) idempotenceFail = { index: i };
    }
    if(!commutativityFail){
      const ab = contentOf(app.mergeDB(clone(A), clone(B), false));
      const ba = contentOf(app.mergeDB(clone(B), clone(A), false));
      if(ab !== ba) commutativityFail = { index: i };
    }
    if(!associativityFail){
      const abThenC = app.mergeDB(app.mergeDB(clone(A), clone(B), false), clone(C), false);
      const aThenBC = app.mergeDB(clone(A), app.mergeDB(clone(B), clone(C), false), false);
      if(contentOfLists(abThenC) !== contentOfLists(aThenBC)) associativityFail = { index: i };
    }
  }
  ok('merge law: merging a device with itself changes nothing (idempotence)', !idempotenceFail, idempotenceFail);
  ok('merge law: argument order does not change the result (commutativity)', !commutativityFail, commutativityFail);
  ok('merge law: retried transactions converge for every list collection (associativity)', !associativityFail, associativityFail);
}

/* Map collections (journal aside) have no per-day mtime, only the whole-DB updatedAt — so which
   grouping a transaction retry happens to compute decides the winner on a three-way conflict. This
   is a pre-existing property of mergeDateMap (PITFALLS Pitfall 5's own warning: do not "fix" a law
   that fails identically on both merges), not something this phase changes. Fixed counterexample:
   A(updatedAt 1, day={mowed:true}), B(updatedAt 3, no day), C(updatedAt 2, day={mowed:false}).
   (A,B)then C keeps {mowed:true}; A then (B,C) gives {mowed:false} — legacy and derived agree on
   both wrong-looking-but-identical answers, because they run the exact same mergeDateMap code. */
{
  const day = RANDOM_MAP_DAYS[0];
  const A = Object.assign(app.blank(), { lawnLog: { [day]: { mowed: true } }, updatedAt: 1 });
  const B = Object.assign(app.blank(), { lawnLog: {}, updatedAt: 3 });
  const C = Object.assign(app.blank(), { lawnLog: { [day]: { mowed: false } }, updatedAt: 2 });
  const legacyGroup1 = legacyView(app.mergeDB_legacy(app.mergeDB_legacy(clone(A), clone(B), false), clone(C), false));
  const derivedGroup1 = legacyView(app.mergeDB(app.mergeDB(clone(A), clone(B), false), clone(C), false));
  const legacyGroup2 = legacyView(app.mergeDB_legacy(clone(A), app.mergeDB_legacy(clone(B), clone(C), false), false));
  const derivedGroup2 = legacyView(app.mergeDB(clone(A), app.mergeDB(clone(B), clone(C), false), false));
  ok('merge law: map collections are not associative today (no per-day mtime) — legacy and derived agree on the counterexample',
     legacyGroup1 === derivedGroup1 && legacyGroup2 === derivedGroup2,
     { legacyGroup1, derivedGroup1, legacyGroup2, derivedGroup2 });
}

console.log("\n── real backup: legacy vs derived over Ian's actual data (REG-13, local only) ──");
/* This block reads Ian's real journal, weights and notes, when the local-only fixture is present
   (see .gitignore and STATE.md's 2026-09-11 decision). An ok() extra here may only hold numbers,
   booleans, collection names or scenario names — never a row, a date, a note or a refusal message
   — because a FAIL prints its extra (T-01-13).

   No golden() call anywhere in this block, ever: the committed merge-golden.json holds hashes of
   synthetic fixtures only. Recording a hash derived from Ian's real data — even a hash, which
   reveals nothing about content — would still make this block's presence/absence and the file's
   own diff history a signal about when real data was tested, and goldens exist to be safely
   committed to a public repo without carrying that risk. */
if(!fs.existsSync(REAL_PATH)){
  skipLine('real-backup differential — test/local/real-db-snapshot.json is not present (local only, git-ignored; see .gitignore)');
} else {
  let rawText = null, parsed = null, parseError = null;
  try {
    rawText = fs.readFileSync(REAL_PATH, 'utf8');
    parsed = JSON.parse(rawText);
  } catch(e){ parseError = e; }
  ok('real backup: the file parses as JSON', !parseError, parseError ? 'unparseable' : undefined);

  if(!parseError){
    const derivedMsg = app.validateBackup(parsed), legacyMsg = app.validateBackup_legacy(parsed);
    const norm = m => m === null ? null : 'refused';
    ok('real backup: validateBackup and its legacy twin agree', derivedMsg === legacyMsg, { derived: norm(derivedMsg), legacy: norm(legacyMsg) });
    ok('real backup: it is a valid backup', derivedMsg === null, derivedMsg === null ? undefined : 'refused');

    let R = null, bootThrew = null;
    try { R = loadApp(APP_PATH, rawText); } catch(e){ bootThrew = e; }
    const shapeFails = [];
    if(!bootThrew){
      Object.keys(R.COLLECTIONS).forEach(name => {
        const spec = R.COLLECTIONS[name], val = R.DB[name];
        const shaped = spec.kind === 'list' ? Array.isArray(val) : (!!val && typeof val === 'object' && !Array.isArray(val));
        if(!shaped) shapeFails.push(name);
      });
    }
    ok('real backup: boots with every declared collection shaped', !bootThrew && shapeFails.length === 0, bootThrew ? [] : shapeFails);

    if(!bootThrew){
      LIVE_WRAPPERS.forEach(([wrapper, legacy]) => {
        const derived = R[wrapper](), twin = R[legacy]();
        ok('real backup: ' + wrapper + ' matches its twin', canon(derived) === canon(twin), derived.length);
      });

      const base = clone(R.DB);
      const realMerge = (label, a, b, lw) => {
        const legacyOut = legacyView(R.mergeDB_legacy(clone(a), clone(b), lw));
        const derivedOut = legacyView(R.mergeDB(clone(a), clone(b), lw));
        if(legacyOut === derivedOut){ ok('real backup: merge parity — ' + label, true); return; }
        const aObj = JSON.parse(legacyOut), bObj = JSON.parse(derivedOut);
        const diffKeys = Object.keys(aObj).filter(k => JSON.stringify(aObj[k]) !== JSON.stringify(bObj[k]));
        ok('real backup: merge parity — ' + label, false, diffKeys);
      };

      const staleRemote = clone(base);
      LEGACY_LISTS.forEach(name => (staleRemote[name] || []).forEach(row => { if(row && typeof row === 'object') delete row.mtime; }));
      staleRemote.updatedAt = (base.updatedAt || 0) - 86400000;

      const withDeletions = clone(base);
      LEGACY_LISTS.forEach(name => {
        (withDeletions[name] || []).forEach((row, i) => {
          if(row && typeof row === 'object' && i % 3 === 2){ row.deletedAt = Date.now() + 1; row.mtime = Date.now() + 1; }
        });
      });

      const freshDevice = Object.assign(R.blank(), { gen: base.gen || 0 });
      const eraseDevice = Object.assign(R.blank(), { gen: (base.gen || 0) + 1 });

      const scenarios = [
        ['self', clone(base), clone(base)],
        ['stale copy', staleRemote, clone(base)],
        ['stale copy (swapped)', clone(base), staleRemote],
        ['deletions elsewhere', withDeletions, clone(base)],
        ['fresh device', freshDevice, clone(base)],
        ['erase', eraseDevice, clone(base)],
      ];
      scenarios.forEach(([label, a, b]) => {
        [false, true].forEach(lw => { realMerge(label + ' (localWins ' + lw + ')', a, b, lw); });
      });

      const LEGACY_KEY = {
        sessions: R.sessKey, weights: w => w.date, petWeights: w => w.date,
        cardio: R.cardioKey, ideas: R.ideaKey, todos: R.todoKey, hobbyLog: R.hobbyKey,
      };
      Object.keys(LEGACY_KEY).forEach(name => {
        const spec = R.COLLECTIONS[name];
        const keyOf = typeof spec.key === 'function' ? spec.key : (x => x[spec.key]);
        const rows = R.DB[name] || [];
        const derivedCount = new Set(rows.map(keyOf)).size;
        const legacyCount = new Set(rows.map(LEGACY_KEY[name])).size;
        ok('real backup: ' + name + ' keeps the same number of distinct keys', derivedCount === legacyCount, derivedCount);
      });
    }
  }
}

console.log('\n── sleep: one declaration, SCHEMA 18, no row rewritten (SLEEP-01/SLEEP-06/REG-16) ──');

/* A populated schema-17 fixture: one row (carrying an mtime) in every legacy list, one day in
   every legacy map, the sleep key deleted, and _schema 17 — exactly the shape REG-16 must prove
   migration 18 leaves untouched. */
function sleepFixture17(tag, mtime){
  const d = populatedLegacyDB(tag, mtime);
  delete d.sleep;
  d._schema = 17;
  return d;
}

ok('sleep: blank() has an empty sleep list', Array.isArray(app.blank().sleep) && app.blank().sleep.length === 0, app.blank().sleep);

{
  const before = sleepFixture17('m18a', 42);
  const legacyBefore = {}; LEGACY_COLLECTIONS.forEach(name => { legacyBefore[name] = canon(before[name]); });
  const mtimesBefore = JSON.stringify(LEGACY_LISTS.reduce((acc, name) => acc.concat((before[name] || []).map(r => r.mtime)), []).sort());
  const after = app.normalize(clone(before));
  const legacyAfter = {}; LEGACY_COLLECTIONS.forEach(name => { legacyAfter[name] = canon(after[name]); });
  const mtimesAfter = JSON.stringify(LEGACY_LISTS.reduce((acc, name) => acc.concat((after[name] || []).map(r => r.mtime)), []).sort());
  const legacyUnchanged = LEGACY_COLLECTIONS.every(name => legacyBefore[name] === legacyAfter[name]);
  ok('sleep: migration 18 rewrites no existing row (REG-16 guards not triggered)',
     legacyUnchanged && mtimesBefore === mtimesAfter && Array.isArray(after.sleep) && after.sleep.length === 0 && after._schema === app.SCHEMA,
     { legacyUnchanged, mtimesBefore, mtimesAfter, sleepLen: after.sleep.length, schema: after._schema });
}

{
  const withSleep = sleepFixture17('m18b', 7);
  withSleep.sleep = [{ id:'sl-existing', date:'2026-08-01', hours:7, quality:4, note:'', mtime:99 }];
  const migrated = app.normalize(clone(withSleep));
  ok('sleep: migration 18 keeps an existing sleep list',
     canon(migrated.sleep) === canon(withSleep.sleep), { before: withSleep.sleep, after: migrated.sleep });
}

{
  const raw = sleepFixture17('m18c', 3);
  const once = app.normalize(clone(raw));
  const twice = app.normalize(clone(once));
  ok('sleep: migrations stay idempotent', JSON.stringify(once) === JSON.stringify(twice));
}

{
  const tooNew = Object.assign(app.blank(), { _schema: app.SCHEMA + 1 });
  const normKept = app.normalize(clone(tooNew))._schema === app.SCHEMA + 1;

  const s17 = Object.assign(app.blank(), { _schema:17, updatedAt:100 }); delete s17.sleep;
  const s18 = Object.assign(app.blank(), { _schema:18, updatedAt:200 });
  const mergeStamped = app.mergeDB(clone(s17), clone(s18), false)._schema === app.SCHEMA
    && app.mergeDB(clone(s18), clone(s17), false)._schema === app.SCHEMA;

  ok('sleep: _schema never goes down', normKept && mergeStamped, { normKept, mergeStamped });
}

{
  const oldSide = Object.assign(app.blank(), { _schema:17, updatedAt:500 }); delete oldSide.sleep;
  const newSide = Object.assign(app.blank(), { _schema:18, updatedAt:100, sleep:[{ id:'sl1', date:'2026-08-01', hours:7, quality:3, note:'', mtime:1 }] });
  const m1 = app.mergeDB(clone(oldSide), clone(newSide), false);
  const m2 = app.mergeDB(clone(newSide), clone(oldSide), false);
  ok('sleep: a schema-17 device merged with a schema-18 device keeps every sleep row',
     canon(m1.sleep) === canon(newSide.sleep) && canon(m2.sleep) === canon(newSide.sleep), { m1: m1.sleep, m2: m2.sleep });
}

{
  const a = Object.assign(app.blank(), { updatedAt:100, sleep:[{ id:'sl1', date:'2026-08-01', hours:7, quality:4, note:'', mtime:1 }] });
  const b = Object.assign(app.blank(), { updatedAt:100, sleep:[{ id:'sl2', date:'2026-08-01', hours:6, quality:3, note:'', mtime:1 }] });
  const merged = app.mergeDB(a, b, false);
  ok('sleep: two nights on the same date both survive (key is id)',
     merged.sleep.length === 2 && merged.sleep.some(s=>s.id==='sl1') && merged.sleep.some(s=>s.id==='sl2'), merged.sleep);
}

{
  const a = Object.assign(app.blank(), { updatedAt:100, sleep:[{ id:'sl3', date:'2026-08-03', hours:7, quality:4, note:'', mtime:1 }] });
  const b = Object.assign(app.blank(), { updatedAt:100, sleep:[{ id:'sl1', date:'2026-08-01', hours:7, quality:4, note:'', mtime:1 }, { id:'sl2', date:'2026-08-02', hours:7, quality:4, note:'', mtime:1 }] });
  const merged = app.mergeDB(a, b, false);
  ok('sleep: merged rows come back date-sorted',
     JSON.stringify(merged.sleep.map(s=>s.date)) === JSON.stringify(['2026-08-01','2026-08-02','2026-08-03']), merged.sleep.map(s=>s.date));
}

{
  const A = Object.assign(app.blank(), { updatedAt:100, sleep:[{ id:'sl1', date:'2026-08-01', hours:7, quality:4, note:'', deletedAt:900, mtime:900 }] });
  const B = Object.assign(app.blank(), { updatedAt:500, sleep:[{ id:'sl1', date:'2026-08-01', hours:7, quality:4, note:'', mtime:100 }] });
  const stillDeleted = r => { const row = r.sleep.find(s=>s.id==='sl1'); return !!row && !!row.deletedAt; };
  const results = [
    app.mergeDB(clone(A), clone(B), false),
    app.mergeDB(clone(B), clone(A), false),
    app.mergeDB(clone(A), clone(B), true),
    app.mergeDB(clone(B), clone(A), true),
  ];
  ok('sleep: a deleted night is not resurrected by a stale device (SLEEP-06)',
     results.every(stillDeleted), results.map(r=>r.sleep.find(s=>s.id==='sl1')));
}

{
  const A = Object.assign(app.blank(), { updatedAt:100, sleep:[{ id:'sl1', date:'2026-08-01', hours:7, quality:4, note:'', deletedAt:900, mtime:900 }] });
  const B = Object.assign(app.blank(), { updatedAt:500, sleep:[{ id:'sl1', date:'2026-08-01', hours:7, quality:4, note:'', mtime:100 }] });
  const first = app.mergeDB(clone(A), clone(B), false);
  const replay = app.mergeDB(clone(first), clone(B), false);
  const row = replay.sleep.find(s=>s.id==='sl1');
  ok('sleep: replaying the stale device again keeps it deleted', !!row && !!row.deletedAt, row);
}

{
  const older = Object.assign(app.blank(), { updatedAt:100, sleep:[{ id:'sl1', date:'2026-08-01', hours:7, quality:4, note:'old', mtime:500 }] });
  const newer = Object.assign(app.blank(), { updatedAt:900, sleep:[{ id:'sl1', date:'2026-08-01', hours:6, quality:2, note:'new', mtime:500 }] });
  const out1 = app.mergeDB(clone(older), clone(newer), false);
  const out2 = app.mergeDB(clone(newer), clone(older), false);
  ok('sleep: on an exact mtime tie the newer device decides',
     out1.sleep[0].note === 'new' && out2.sleep[0].note === 'new', { out1: out1.sleep, out2: out2.sleep });
}

{
  const A = Object.assign(app.blank(), { updatedAt:100, sleep:[{ id:'sl1', date:'2026-08-01', hours:7, quality:4, note:'', deletedAt:900, mtime:900 }] });
  const B = Object.assign(app.blank(), { updatedAt:500 }); delete B.sleep;
  const out1 = app.mergeDB(clone(A), clone(B), false);
  const out2 = app.mergeDB(clone(B), clone(A), false);
  const tombstoneKept = r => { const row = r.sleep.find(s=>s.id==='sl1'); return !!row && !!row.deletedAt; };
  ok('sleep: a device without any sleep list cannot resurrect or remove',
     tombstoneKept(out1) && tombstoneKept(out2), { out1: out1.sleep, out2: out2.sleep });
}

/* A minimal locally-built backup fixture (not `realBackup`, declared later in the file — using it
   here would hit its temporal-dead-zone before it is initialised). */
const sleepBackupBase = Object.assign(app.blank(), {
  sessions: [{ id:'x', workout:'PUSH 1', date:'2026-07-15', endedAt:1, extras:{}, entries:[] }],
  weights: [{ date:'2026-07-15', value:190 }],
});

{
  const copy = JSON.parse(JSON.stringify(sleepBackupBase));
  copy.sleep = 'x';
  ok('sleep: a damaged sleep section is refused',
     app.validateBackup(copy) === 'The sleep section is damaged (expected a list).', app.validateBackup(copy));
}

{
  const copy = JSON.parse(JSON.stringify(sleepBackupBase));
  delete copy.sleep;
  copy._schema = 12;
  ok('sleep: an older backup without sleep is accepted', app.validateBackup(copy) === null, app.validateBackup(copy));
}

console.log('\n── sleep: log, list and delete (SLEEP-02/SLEEP-03) ──');
/* Note: `populatedDB` is a hoisted function declaration (defined later in this file), so calling
   it here is safe. `SCREENS` is a `const` initialised later in file-execution order — referencing
   it here would hit its temporal dead zone, so the router check below reads app.TABS directly. */

{
  const S = loadApp(APP_PATH); S.DB = S.blank();
  const setVal = (id, v) => { S.__sandbox.document.getElementById(id).value = v; };
  setVal('sleep-date', '2026-08-06'); setVal('sleep-hours', '7.5'); setVal('sleep-quality', '4'); setVal('sleep-note', '  woke at 3  ');
  S.addSleep();
  const row = S.DB.sleep[0];
  ok('sleep: logging a night stores hours, quality and the trimmed note',
     S.DB.sleep.length === 1 && row.date === '2026-08-06' && row.hours === 7.5 && row.quality === 4 && row.note === 'woke at 3'
     && typeof row.id === 'string' && row.id.indexOf('sl') === 0 && typeof row.mtime === 'number'
     && S.__stored().sleep.length === 1,
     row);
}

{
  const S = loadApp(APP_PATH); S.DB = S.blank();
  const setVal = (id, v) => { S.__sandbox.document.getElementById(id).value = v; };
  ['', '25', '0'].forEach(h => {
    setVal('sleep-date', '2026-08-06'); setVal('sleep-hours', h); setVal('sleep-quality', '3'); setVal('sleep-note', '');
    S.addSleep();
  });
  ok('sleep: blank or impossible hours are refused', S.DB.sleep.length === 0, S.DB.sleep);
}

{
  const S = loadApp(APP_PATH); S.DB = S.blank();
  const setVal = (id, v) => { S.__sandbox.document.getElementById(id).value = v; };
  const qualityFor = q => { setVal('sleep-date','2026-08-06'); setVal('sleep-hours','7'); setVal('sleep-quality', q); setVal('sleep-note',''); S.addSleep(); return S.DB.sleep[S.DB.sleep.length-1].quality; };
  const results = { nine: qualityFor('9'), x: qualityFor('x'), zero: qualityFor('0') };
  ok('sleep: quality is clamped to 1–5', results.nine === 5 && results.x === 3 && results.zero === 1, results);
}

{
  const S = loadApp(APP_PATH); S.DB = S.blank();
  const setVal = (id, v) => { S.__sandbox.document.getElementById(id).value = v; };
  setVal('sleep-date', 'garbage'); setVal('sleep-hours', '7'); setVal('sleep-quality', '3'); setVal('sleep-note', '');
  S.addSleep();
  ok('sleep: a bad date falls back to today', S.DB.sleep[0].date === S.todayISO(), S.DB.sleep[0].date);
}

{
  const S = loadApp(APP_PATH); S.DB = populatedDB(S);
  const html = S.viewSleep();
  /* Read the delete controls as parsed data (controlsIn, hoisted from the F2 section), never as
     handler text: the property is "a live night can be deleted, a deleted one is not listed". */
  const del = controlsIn(html).filter(c => c.data.action === 'removeSleep');
  ok('sleep: the history lists live nights and hides deleted ones',
     del.some(c => c.data.id === 'sl1') && !del.some(c => c.data.id === 'sl2'), del.map(c => c.data.id));
}

{
  const S = loadApp(APP_PATH); S.DB = populatedDB(S);
  ok('sleep: the note is escaped', !/<script>/i.test(S.viewSleep()));
}

{
  const S = loadApp(APP_PATH); S.DB = S.blank();
  ok('sleep: an empty log shows the empty state', /No sleep logged yet/.test(S.viewSleep()));
}

{
  const S = loadApp(APP_PATH); S.DB = populatedDB(S);
  S.removeSleep('sl1');
  const row = S.DB.sleep.find(s=>s.id==='sl1');
  ok('sleep: deleting a night is soft',
     !!row && !!row.deletedAt && !S.liveOf('sleep').some(s=>s.id==='sl1'), row);
}

{
  const S = loadApp(APP_PATH); S.DB = populatedDB(S);
  S.removeSleep('sl1');
  const row1 = S.DB.sleep.find(s=>s.id==='sl1');
  const mtimeAfterFirst = row1.mtime, deletedAtAfterFirst = row1.deletedAt;
  S.removeSleep('sl1');
  const row2 = S.DB.sleep.find(s=>s.id==='sl1');
  ok('sleep: deleting twice is a no-op', row2.mtime === mtimeAfterFirst && row2.deletedAt === deletedAtAfterFirst, row2);
}

{
  const S = loadApp(APP_PATH); S.DB = populatedDB(S);
  const before = canon(S.DB.sleep);
  S.removeSleep('nope');
  ok('sleep: an unknown id changes nothing', canon(S.DB.sleep) === before);
}

{
  const S = loadApp(APP_PATH); S.DB = S.blank();
  S.DB.sleep = [{ id:"a'b(c);", date:'2026-08-01', hours:7, quality:3, note:'', mtime:1 }];
  const html = S.viewSleep();
  /* The safeId gate is defence in depth behind esc(): an unsafe id gets no delete control at all,
     neither a delegated one nor an inline handler. Proven to bite by removing the gate (05-03). */
  const del = controlsIn(html).filter(c => c.data.action === 'removeSleep');
  ok('sleep: an id that could break out of the attribute gets no delete button',
     html.indexOf('7h') >= 0 && del.length === 0 && html.indexOf('removeSleep(') < 0, { del, html });
}

{
  const care = app.TABS.find(t=>t.id==='care');
  ok('sleep: the router exposes Care → Sleep', !!care && (care.sub||[]).some(([k])=>k==='sleep'), care && care.sub);
}

console.log('\n── SLEEP-05: a collection declared in one line is picked up everywhere ──');
/* Existing devices get a new collection through the SCHEMA bump and a MIGRATIONS line (the
   CLAUDE.md schema rule shown in Task 1) — never through a derived consumer. That's why this
   proof boots a FRESH instance from a transformed source rather than migrating one: the point is
   that blank/liveOf/validateBackup/mergeDB/mergeCollections pick the two probes up from their
   declaration alone, with no line changed in any of the five. */
const PROBE_LIST_LINE = "  probeList:{ kind:'list', key:'id', sortBy:'date', merge:'union', soft:true, required:false, label:'Probe list', columns:[{field:'date',label:'date'},{field:'value',label:'value',unit:'mass'}] },";
const PROBE_MAP_LINE  = "  probeMap:{ kind:'map', merge:'replace-whole', soft:false, required:false, explicitFalse:true, label:'Probe map', columns:[{field:'date',label:'date'},{field:'item',label:'item'}], format:dayFlagRows },";
const probeTransform = code => code.replace('const COLLECTIONS = {', 'const COLLECTIONS = {\n' + PROBE_LIST_LINE + '\n' + PROBE_MAP_LINE);
const probe = loadApp(APP_PATH, null, { transform: probeTransform });

{
  const lineDiff = probe.__src.split('\n').length - app.__src.split('\n').length;
  const reconstructed = probe.__src.replace('\n' + PROBE_LIST_LINE + '\n' + PROBE_MAP_LINE, '');
  ok('SLEEP-05: the probe transform applied (two lines added, nothing else changed)',
     probe.__src !== app.__src && lineDiff === 2 && reconstructed === app.__src,
     { lineDiff, reconstructedMatchesApp: reconstructed === app.__src });
}

ok('SLEEP-05: the declaration is valid', probe.collectionProblems(probe.COLLECTIONS).length === 0, probe.collectionProblems(probe.COLLECTIONS));

{
  const blankProbe = probe.blank();
  ok('SLEEP-05: blank() creates the probes empty',
     Array.isArray(blankProbe.probeList) && blankProbe.probeList.length === 0 &&
     typeof blankProbe.probeMap === 'object' && !Array.isArray(blankProbe.probeMap) && Object.keys(blankProbe.probeMap).length === 0 &&
     Array.isArray(probe.DB.probeList) && probe.DB.probeList.length === 0 &&
     typeof probe.DB.probeMap === 'object' && !Array.isArray(probe.DB.probeMap) && Object.keys(probe.DB.probeMap).length === 0,
     { blankList: blankProbe.probeList, blankMap: blankProbe.probeMap, dbList: probe.DB.probeList, dbMap: probe.DB.probeMap });
}

{
  probe.DB = Object.assign(probe.blank(), { probeList: [
    { id:'p1', date:'2026-08-01', value:1, mtime:1 },
    { id:'p2', date:'2026-08-02', value:2, mtime:1, deletedAt:5 },
  ]});
  const live = probe.liveOf('probeList');
  ok('SLEEP-05: liveOf hides a deleted probe row', live.length === 1 && live[0].id === 'p1', live);
}

{
  const base = probe.blank();
  const withoutProbes = JSON.parse(JSON.stringify(base));
  delete withoutProbes.probeList; delete withoutProbes.probeMap;
  const badList = JSON.parse(JSON.stringify(base)); badList.probeList = 'x';
  const badMap = JSON.parse(JSON.stringify(base)); badMap.probeMap = [];
  const r1 = probe.validateBackup(withoutProbes), r2 = probe.validateBackup(badList), r3 = probe.validateBackup(badMap);
  ok('SLEEP-05: validateBackup checks the probes',
     r1 === null && r2 === 'The probeList section is damaged (expected a list).' && r3 === 'The probeMap section is damaged.',
     { r1, r2, r3 });
}

{
  const A = Object.assign(probe.blank(), { updatedAt:100, probeList:[
    { id:'p3', date:'2026-08-03', value:3, mtime:1 },
    { id:'p1', date:'2026-08-01', value:1, mtime:1 },
  ]});
  const B = Object.assign(probe.blank(), { updatedAt:100, probeList:[
    { id:'p2', date:'2026-08-02', value:2, mtime:1 },
  ]});
  const merged = probe.mergeDB(clone(A), clone(B), false);
  ok('SLEEP-05: mergeDB unions probe rows and sorts them by date',
     JSON.stringify(merged.probeList.map(r=>r.date)) === JSON.stringify(['2026-08-01','2026-08-02','2026-08-03']),
     merged.probeList.map(r=>r.date));
}

{
  const A = Object.assign(probe.blank(), { updatedAt:100, probeList:[{ id:'p1', date:'2026-08-01', value:1, deletedAt:900, mtime:900 }] });
  const B = Object.assign(probe.blank(), { updatedAt:500, probeList:[{ id:'p1', date:'2026-08-01', value:1, mtime:100 }] });
  const stillDeleted = r => { const row = r.probeList.find(x=>x.id==='p1'); return !!row && !!row.deletedAt; };
  const out1 = probe.mergeDB(clone(A), clone(B), false);
  const out2 = probe.mergeDB(clone(B), clone(A), false);
  ok('SLEEP-05: a deleted probe row survives a stale device', stillDeleted(out1) && stillDeleted(out2), { out1: out1.probeList, out2: out2.probeList });
}

{
  const day = '2026-08-01';
  const older = Object.assign(probe.blank(), { updatedAt:100, probeMap: { [day]: { a:true } } });
  const newer = Object.assign(probe.blank(), { updatedAt:900, probeMap: { [day]: { b:false } } });
  const out1 = probe.mergeDB(clone(older), clone(newer), false);
  const out2 = probe.mergeDB(clone(newer), clone(older), false);
  ok('SLEEP-05: the map probe replaces whole days and keeps explicit false',
     JSON.stringify(out1.probeMap[day]) === JSON.stringify({ b:false }) && JSON.stringify(out2.probeMap[day]) === JSON.stringify({ b:false }),
     { out1: out1.probeMap[day], out2: out2.probeMap[day] });
}

console.log('\n── SLEEP-04: sleep is added through its declaration alone ──');
{
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const consumers = { blank: app.blank, liveOf: app.liveOf, validateBackup: app.validateBackup, mergeCollections: app.mergeCollections, mergeDB: app.mergeDB };
  const hits = Object.keys(consumers).filter(name => stripComments(consumers[name].toString()).indexOf('sleep') >= 0);
  ok('SLEEP-04: no derived consumer mentions sleep', hits.length === 0, hits);
}

ok('SLEEP-04: there is no liveSleep wrapper', !/function\s+liveSleep\s*\(/.test(app.__src));

ok("SLEEP-04: viewSleep reads through liveOf('sleep')", app.viewSleep.toString().indexOf("liveOf('sleep')") >= 0);

{
  const keys = Object.keys(app.COLLECTIONS);
  const sleepLineMatches = app.__src.match(/^\s*sleep:/gm) || [];
  ok('SLEEP-04: sleep is declared exactly once',
     keys.indexOf('sleep') >= 0 && sleepLineMatches.length === 1,
     { keys, sleepLineCount: sleepLineMatches.length });
}
{
  /* rainLog (Phase 11, LAWN-02) took over the last slot from sleep. */
  const keys = Object.keys(app.COLLECTIONS);
  const rainLineMatches = app.__src.match(/^\s*rainLog:/gm) || [];
  ok('LAWN-02: rainLog is declared once, as the last entry',
     keys[keys.length-1] === 'rainLog' && rainLineMatches.length === 1,
     { lastKey: keys[keys.length-1], rainLineCount: rainLineMatches.length });
}

console.log('\n── DRY-RUN-A: a map-shaped collection declared in one line is picked up everywhere (DOC-04) ──');
/* DOC-04's data-layer rehearsal for the "adding a new tracked thing" recipe (CLAUDE.md /
   docs/adding-a-collection.md), proven for a collection that is NOT sleep. sleep is list-shaped, so
   SLEEP-05 above never exercised merge:'replace-whole', explicitFalse, or the six map-only branches
   of collectionProblems() — exactly the ones mobilityLog got wrong in production. This block injects
   a single map-shaped registry line the same way SLEEP-05 does (test/harness.js's opts.transform, no
   change to the harness or to index.html) and machine-proves the recipe's data-layer half end to end
   for it. */
const RECIPE_PROBE_MAP_LINE = "  recipeProbeMap:{ kind:'map', merge:'replace-whole', soft:false, required:false, explicitFalse:true, label:'Recipe probe map', columns:[{field:'date',label:'date'},{field:'item',label:'item'}], format:dayFlagRows },";
const recipeProbeTransform = code => code.replace('const COLLECTIONS = {', 'const COLLECTIONS = {\n' + RECIPE_PROBE_MAP_LINE);
const recipeProbe = loadApp(APP_PATH, null, { transform: recipeProbeTransform });

{
  const lineDiff = recipeProbe.__src.split('\n').length - app.__src.split('\n').length;
  const reconstructed = recipeProbe.__src.replace('\n' + RECIPE_PROBE_MAP_LINE, '');
  ok('DRY-RUN-A: the recipe probe transform applied (one line added, nothing else changed)',
     recipeProbe.__src !== app.__src && lineDiff === 1 && reconstructed === app.__src,
     { lineDiff, reconstructedMatchesApp: reconstructed === app.__src });
}

ok('DRY-RUN-A: the declaration is valid', recipeProbe.collectionProblems(recipeProbe.COLLECTIONS).length === 0, recipeProbe.collectionProblems(recipeProbe.COLLECTIONS));

{
  const blankProbe = recipeProbe.blank();
  ok('DRY-RUN-A: blank() creates the recipe probe empty',
     typeof blankProbe.recipeProbeMap === 'object' && !Array.isArray(blankProbe.recipeProbeMap) && Object.keys(blankProbe.recipeProbeMap).length === 0 &&
     typeof recipeProbe.DB.recipeProbeMap === 'object' && !Array.isArray(recipeProbe.DB.recipeProbeMap) && Object.keys(recipeProbe.DB.recipeProbeMap).length === 0,
     { blankMap: blankProbe.recipeProbeMap, dbMap: recipeProbe.DB.recipeProbeMap });
}

{
  let threw = null;
  try { recipeProbe.liveOf('recipeProbeMap'); } catch(e){ threw = e; }
  ok('DRY-RUN-A: liveOf refuses a map collection by name',
     !!threw && /recipeProbeMap/.test(threw.message), threw && threw.message);
}

{
  const base = recipeProbe.blank();
  const withoutProbe = JSON.parse(JSON.stringify(base));
  delete withoutProbe.recipeProbeMap;
  const badMap = JSON.parse(JSON.stringify(base)); badMap.recipeProbeMap = [];
  const r1 = recipeProbe.validateBackup(withoutProbe), r2 = recipeProbe.validateBackup(badMap);
  ok("DRY-RUN-A: validateBackup checks the recipe probe's shape",
     r1 === null && r2 === 'The recipeProbeMap section is damaged.',
     { r1, r2 });
}

{
  const day = '2026-08-01';
  const A = Object.assign(recipeProbe.blank(), { updatedAt:100, recipeProbeMap: { [day]: { a:'old' } } });
  const B = Object.assign(recipeProbe.blank(), { updatedAt:900, recipeProbeMap: { [day]: { b:'new' } } });
  const out1 = recipeProbe.mergeDB(clone(A), clone(B), false);
  const out2 = recipeProbe.mergeDB(clone(B), clone(A), false);
  ok('DRY-RUN-A: mergeDB replaces the whole day from the newer side',
     JSON.stringify(out1.recipeProbeMap[day]) === JSON.stringify({ b:'new' }) && JSON.stringify(out2.recipeProbeMap[day]) === JSON.stringify({ b:'new' }),
     { out1: out1.recipeProbeMap[day], out2: out2.recipeProbeMap[day] });
}

{
  const day = '2026-08-01';
  const olderTrue = Object.assign(recipeProbe.blank(), { updatedAt:100, recipeProbeMap: { [day]: { flag:true } } });
  const newerFalse = Object.assign(recipeProbe.blank(), { updatedAt:900, recipeProbeMap: { [day]: { flag:false } } });
  const falseOut1 = recipeProbe.mergeDB(clone(olderTrue), clone(newerFalse), false);
  const falseOut2 = recipeProbe.mergeDB(clone(newerFalse), clone(olderTrue), false);

  const olderHasKey = Object.assign(recipeProbe.blank(), { updatedAt:100, recipeProbeMap: { [day]: { flag:true } } });
  const newerOmits  = Object.assign(recipeProbe.blank(), { updatedAt:900, recipeProbeMap: { [day]: { other:true } } });
  const absentOut1 = recipeProbe.mergeDB(clone(olderHasKey), clone(newerOmits), false);
  const absentOut2 = recipeProbe.mergeDB(clone(newerOmits), clone(olderHasKey), false);

  ok('DRY-RUN-A: an explicit false survives the merge, and absence does not mean off',
     JSON.stringify(falseOut1.recipeProbeMap[day]) === JSON.stringify({ flag:false }) &&
     JSON.stringify(falseOut2.recipeProbeMap[day]) === JSON.stringify({ flag:false }) &&
     JSON.stringify(absentOut1.recipeProbeMap[day]) === JSON.stringify({ other:true }) &&
     JSON.stringify(absentOut2.recipeProbeMap[day]) === JSON.stringify({ other:true }),
     { falseOut1: falseOut1.recipeProbeMap[day], falseOut2: falseOut2.recipeProbeMap[day], absentOut1: absentOut1.recipeProbeMap[day], absentOut2: absentOut2.recipeProbeMap[day] });
}

{
  recipeProbe.DB = Object.assign(recipeProbe.blank(), { recipeProbeMap: { '2026-08-03': { flag:true } } });
  const sections = mdSections(recipeProbe.buildMarkdownExport());
  const sec = sections['Recipe probe map'];
  ok('DRY-RUN-A: the recipe probe exports its own section with no exporter edit',
     !!sec && !sec.empty && sec.rows.length === 1 && sec.rows[0][0] === '2026-08-03',
     sec);
}

{
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const consumers = { blank: recipeProbe.blank, liveOf: recipeProbe.liveOf, validateBackup: recipeProbe.validateBackup, mergeCollections: recipeProbe.mergeCollections, mergeDB: recipeProbe.mergeDB, exportRows: recipeProbe.exportRows, buildMarkdownExport: recipeProbe.buildMarkdownExport };
  const hits = Object.keys(consumers).filter(name => stripComments(consumers[name].toString()).indexOf('recipeProbeMap') >= 0);
  ok('DRY-RUN-A: no derived consumer mentions recipeProbeMap', hits.length === 0, hits);
}

/* Dry Run A proves the recipe's data-layer half exhaustively for a map-shaped collection: a valid
   declaration, blank(), liveOf() refusal, validateBackup()'s shape check, mergeDB()'s replace-whole
   trap (including the explicit-false rule), and the export — all reached from one injected line with
   no change to any derived consumer. It cannot reach the hand-written logging/viewing UI step the
   recipe also describes; that is Dry Run B's job (plan 03-05). */

/* Identity. Ian's Aug 10 export had 37 spellings for ~30 movements — "Seated Fly" and "Seated Flys"
   were two lifts with two PR histories, and "Deficit Sumo Squat" missed the program's own 12–15
   range because the override is keyed by the canonical spelling. */
console.log('\n── an exercise is a thing, not a spelling ──');
const p1lo = String(app.effRange(app.PROGRAM['PUSH 1'].slots[0], 'x').lo);   // reps inside slot 0's range, so a PR can register
const twoSpellings = () => app.normalize(Object.assign(app.blank(), { _schema:16, draft:null, sessions:[
  { id:'a', workout:'PUSH 1', date:'2026-07-01', endedAt:1, extras:{}, entries:[{name:'Seated Fly',  sets:[{w:'95',r:p1lo,skipped:false}]}] },
  { id:'b', workout:'PUSH 1', date:'2026-07-08', endedAt:1, extras:{}, entries:[{name:'Seated Flys', sets:[{w:'100',r:p1lo,skipped:false}]}] },
]}));
app.DB = twoSpellings();
ok('a plural typo resolves to the same exercise', app.exKey(app.DB.sessions[0].entries[0]) === app.exKey(app.DB.sessions[1].entries[0]),
   [app.exKey(app.DB.sessions[0].entries[0]), app.exKey(app.DB.sessions[1].entries[0])]);
ok('  …so it is ONE history, not two', app.exerciseHistory(app.exIdByName('Seated Fly')).length === 2, app.exerciseHistory(app.exIdByName('Seated Fly')).length);
ok('  …and one PR entry', app.exercisePRs().filter(p=>/seated fly/i.test(p.name)).length === 1, app.exercisePRs());
ok('the label is the tidy spelling', app.exLabel(app.exIdByName('Seated Flys')) === 'Seated Fly', app.exLabel(app.exIdByName('Seated Flys')));
ok('case and spacing never split a lift', app.exKey('  BARBELL   bench Press ') === app.exKey('Barbell bench press'));
ok('ids are derived from the name, so two devices agree offline', app.exIdByName('Barbell bench press') === 'barbell-bench-press', app.exIdByName('Barbell bench press'));
ok('a hand-typed capitalisation still finds the program range', (()=>{
  const d = app.normalize(Object.assign(app.blank(), { _schema:16, draft:null, sessions:[
    { id:'c', workout:'LEGS 1', date:'2026-07-02', endedAt:1, extras:{},
      entries: slotNames('LEGS 1', app.PROGRAM['LEGS 1'].slots.findIndex(s=>s.examples.includes('Deficit sumo squat')), 'DEFICIT SUMO SQUAT')
        .map((n,i)=>({ name:n, sets: i===0 ? [{w:'50',r:'13',skipped:false}] : [] })) }]}));
  const s = d.sessions[0]; app.DB = d;
  const rng = app.sessionRanges(s).get(s.entries[0]);
  return rng && rng.lo === 12 && rng.hi === 15;
})(), 'the 12–15 override was missed');
app.DB = twoSpellings();
ok('merging two exercises keeps every set', (()=>{
  const keep = app.exIdByName('Seated Fly');
  app.exEnsure('Pec deck');
  app.DB.sessions.push({ id:'c', workout:'PUSH 1', date:'2026-07-15', endedAt:1, extras:{}, entries:[{name:'Pec deck', exId:'pec-deck', sets:[{w:'110',r:p1lo,skipped:false}]}] });
  app.exMerge('pec-deck', keep);
  return app.exerciseHistory(keep).length === 3 && !app.exRow('pec-deck');
})(), app.exerciseHistory(app.exIdByName('Seated Fly')));
ok('  …and the merged rows are touched so the merge survives a sync', app.DB.sessions.every(s=>typeof s.mtime === 'number'));
ok('"did you mean" spots a one-letter difference', (()=>{ const s = app.exSuggest('Seated Flyss'); return !!s && s.name === 'Seated Fly'; })(), app.exSuggest('Seated Flyss'));
ok('  …and stays quiet for a genuinely different lift', app.exSuggest('Hack squat') === null || app.exSuggest('Hack squat').name !== 'Seated Fly');
ok('the orphaned forearm sets get a name and become visible', (()=>{
  const d = app.normalize(Object.assign(app.blank(), { _schema:16, draft:null, sessions:[
    { id:'f', workout:'PUSH 1', date:'2026-06-29', endedAt:1, entries:[],
      extras:{ forearms:{ name:'', sets:[{w:'5',r:'12',skipped:false},{w:'5',r:'13',skipped:false}] } } }]}));
  app.DB = d;
  return d.sessions[0].extras.forearms.name === 'Wrist curls' && app.sessionExercises(d.sessions[0]).length === 1;
})(), 'still invisible');

/* Booting with data that needs migrating is a different code path from booting empty, and only the
   first one runs save() at startup. Skipping it hid a temporal-dead-zone crash that killed the app
   outright on every device that had anything to migrate — the tests were green and the app was
   dead. Boot a whole second instance from a seeded store to cover it. */
console.log('\n── booting with data that needs migrating ──');
const booted = loadApp(APP_PATH, Object.assign(app.blank(), { _schema:14, draft:null, sessions:[
  { id:'g1', workout:'LEGS 1', date:'2026-07-15', endedAt:1, extras:{},
    entries:[{name:'Goblet squat', sets:[{w:'50',r:'12',skipped:false}]}] }]}));
ok('the app boots at all (no dead-zone crash)', typeof booted.exKey === 'function' && typeof booted.exRows === 'function');
ok('  …the migration ran', booted.DB._schema === app.SCHEMA && booted.DB.sessions[0].entries[0].name === 'Deficit sumo squat',
   { schema: booted.DB._schema, name: booted.DB.sessions[0].entries[0].name });
ok('  …and was WRITTEN to storage, not just held in memory', (()=>{
  const s = booted.__stored();
  return s && s._schema === app.SCHEMA && s.sessions[0].entries[0].name === 'Deficit sumo squat';
})(), booted.__stored() && booted.__stored()._schema);
ok('  …with the identity stamped on the row', !!booted.__stored().sessions[0].entries[0].exId, booted.__stored().sessions[0].entries[0].exId);
ok('a fresh install still boots clean', (()=>{ const fresh = loadApp(APP_PATH); return fresh.DB._schema === app.SCHEMA && fresh.DB.sessions.length === 0; })());

/* The temporal-dead-zone trap COLLECTIONS must survive (see the placement comments on migrations
   13 and 17): a registry that throws, or that resolves a reference incorrectly, would be swallowed
   by normalize()'s silent try/catch while `_schema` still advances. Booting the REAL app from every
   schema version — not just the current one — is the only way to catch that. */
console.log('\n── every schema version boots, and every declared collection has its shape (REG-15) ──');
const INTRODUCED_AT = { sessions:0, weights:0, hobbyLog:1, journal:2, mobilityLog:5, todos:6, cardio:7, ideas:8, lawnLog:10, petWeights:14, sleep:18, rainLog:20 };
Object.keys(app.COLLECTIONS).forEach(name => {
  ok('boot: introduced-at table knows ' + name, name in INTRODUCED_AT, name);
});

const shapeCheck = (DB, v) => {
  for(const name in app.COLLECTIONS){
    const spec = app.COLLECTIONS[name];
    const val = DB[name];
    if(spec.kind === 'list' && !Array.isArray(val)) return name + ' is not an array';
    if(spec.kind === 'map' && (!val || typeof val !== 'object' || Array.isArray(val))) return name + ' is not a map';
  }
  return true;
};

for(let v = 0; v <= app.SCHEMA; v++){
  let seed;
  if(v === app.SCHEMA){
    seed = Object.assign(app.blank(), {
      sessions: [{ id:'b'+v, workout:'PUSH 1', date:'2026-07-01', endedAt:1, extras:{},
        entries:[{ name:'Barbell bench press', sets:[{ w:'135', r:'8', skipped:false }] }] }],
      weights: [{ date:'2026-07-01', value:190 }],
    });
  } else {
    seed = {
      sessions: [{ id:'b'+v, workout:'PUSH 1', date:'2026-07-01', endedAt:1, extras:{},
        entries:[{ name:'Barbell bench press', sets:[{ w:'135', r:'8', skipped:false }] }] }],
      weights: [{ date:'2026-07-01', value:190 }],
    };
    Object.keys(app.COLLECTIONS).forEach(name => {
      if(name === 'sessions' || name === 'weights') return;
      if(INTRODUCED_AT[name] <= v) seed[name] = app.COLLECTIONS[name].kind === 'list' ? [] : {};
    });
    if(v > 0) seed._schema = v;
  }
  let booted, threw = null;
  try { booted = loadApp(APP_PATH, seed); } catch(e){ threw = e; }
  const result = (()=>{
    if(threw) return 'threw: ' + threw.message;
    const DB = booted.DB;
    if(DB._schema !== app.SCHEMA) return 'schema stuck at ' + DB._schema;
    const shape = shapeCheck(DB, v);
    if(shape !== true) return shape;
    if(!(DB.sessions || []).some(s => s.id === 'b' + v)) return 'seeded session missing';
    if(!(DB.weights || []).some(w => w.date === '2026-07-01')) return 'seeded weigh-in missing';
    if(v < app.SCHEMA){
      const stored = booted.__stored();
      if(!stored || stored._schema !== app.SCHEMA) return 'migration not persisted';
    }
    return true;
  })();
  ok('boot: schema ' + v + ' → every declared collection shaped', result === true, result);
}

[
  [null, 'empty store'],
  ['not json {', 'unparseable store'],
  ['{}', "'{}' store"],
].forEach(([seed, label]) => {
  let booted, threw = null;
  try { booted = loadApp(APP_PATH, seed); } catch(e){ threw = e; }
  const result = threw ? 'threw: ' + threw.message : shapeCheck(booted.DB);
  ok('boot: ' + label + ' → every declared collection shaped', result === true, result);
});

/* COLLECTIONS sits above `let DB = load()` textually, so a bad edit that moves it, or that
   introduces an arrow-function or forward-const value, must turn this suite red — not the phone. */
console.log('\n── COLLECTIONS sits where module-eval can reach it (REG-02/03/11) ──');
{
  const src = app.__src;
  const iSchema = src.indexOf('const SCHEMA');
  const iCollections = src.indexOf('const COLLECTIONS');
  const iMigrations = src.indexOf('const MIGRATIONS');
  const iLoad = src.indexOf('let DB = load()');
  ok('placement: COLLECTIONS sits after SCHEMA, before MIGRATIONS and before let DB = load()',
     iSchema >= 0 && iCollections > iSchema && iCollections < iMigrations && iMigrations < iLoad,
     { iSchema, iCollections, iMigrations, iLoad });

  const startIdx = src.indexOf('const COLLECTIONS = {');
  const rest = src.slice(startIdx);
  const endMatch = rest.match(/\r?\n\};\r?\n/);
  const literal = endMatch ? rest.slice(0, endMatch.index + endMatch[0].length) : rest;

  ok('placement: the COLLECTIONS literal holds no arrow functions', !literal.includes('=>'), literal.length);

  const idents = [...literal.matchAll(/:\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*[,}\n]/g)].map(m => m[1])
    .filter(id => id !== 'true' && id !== 'false' && id !== 'null');
  const badRefs = idents.filter(id => {
    const isFnDecl = new RegExp('function\\s+' + id + '\\s*\\(').test(src);
    const isConstLetVar = new RegExp('\\b(const|let|var)\\s+' + id + '\\b').test(src);
    return !isFnDecl || isConstLetVar;
  });
  ok('placement: every function value in COLLECTIONS is a hoisted function declaration', badRefs.length === 0, badRefs);

  ok('placement: COLLECTIONS never references MIGRATIONS', !literal.includes('MIGRATIONS'));

  ok('registry: the shipped COLLECTIONS has no problems', app.collectionProblems(app.COLLECTIONS).length === 0, app.collectionProblems(app.COLLECTIONS));

  ok('registry: entries are declared in the pre-phase order',
     JSON.stringify(Object.keys(app.COLLECTIONS).slice(0, 10)) === JSON.stringify(['sessions','weights','petWeights','cardio','ideas','todos','hobbyLog','journal','mobilityLog','lawnLog']),
     Object.keys(app.COLLECTIONS));
}

console.log('\n── the recipe quotes the placement rule verbatim (DOC-02) ──');
{
  /* This does not assert the placement rule says any particular thing — that would be the
     exact-wording trap CLAUDE.md's own firestore.rules note (§ Conventions) already warns against.
     It asserts only that CLAUDE.md's copy and the file its own marker names are the same text,
     whitespace-normalized. Either file may be rewritten freely; they may only not drift apart. */
  const claudeMdPath = APP_PATH.replace(/index\.html$/, 'CLAUDE.md');
  const repoRoot = path.dirname(APP_PATH);
  const claudeMdExists = fs.existsSync(claudeMdPath);
  const claudeMd = claudeMdExists ? fs.readFileSync(claudeMdPath, 'utf8') : '';

  const normWs = s => s.replace(/\s+/g, ' ').trim();

  const markerRe = /<!-- placement-rule: verbatim from (.+?) -->/g;
  const placementMarkers = [];
  let m;
  while((m = markerRe.exec(claudeMd))){
    const quoteSource = m[1].trim();
    const after = claudeMd.slice(m.index + m[0].length);
    const fenceMatch = after.match(/```text\r?\n([\s\S]*?)\r?\n[ \t]*```/);
    placementMarkers.push({ quoteSource, placementQuote: fenceMatch ? fenceMatch[1] : null });
  }

  ok('recipe: CLAUDE.md names at least one verbatim placement-rule source',
     placementMarkers.length > 0 && placementMarkers.every(p => p.placementQuote && normWs(p.placementQuote).length > 0),
     placementMarkers.map(p => p.quoteSource));

  if(placementMarkers.length > 0 && placementMarkers.every(p => p.placementQuote)){
    placementMarkers.forEach(p => {
      const srcPath = path.join(repoRoot, p.quoteSource);
      const srcExists = fs.existsSync(srcPath);
      const srcText = srcExists ? fs.readFileSync(srcPath, 'utf8') : '';
      const contains = srcExists && normWs(srcText).includes(normWs(p.placementQuote));
      ok('recipe: CLAUDE.md quotes the placement rule verbatim from the source it names',
         contains,
         { quoteSource: p.quoteSource, srcExists, quoteStart: normWs(p.placementQuote).slice(0, 80) });
    });

    const combinedQuote = placementMarkers.map(p => normWs(p.placementQuote)).join(' ');
    ok('recipe: the quoted placement rule is substantial, not a fragment',
       combinedQuote.length >= 200 && combinedQuote.includes('MIGRATIONS') && combinedQuote.includes('blank('),
       combinedQuote.length);
  }
}

/* The registry's export metadata (REG-17), the merge-strategy refusal battery (REG-05), the promoted
   key functions' parity with their pre-phase bodies (REG-04), and the hand-written MIGRATIONS
   invariant (REG-11). Built with the object form of COLLECTIONS entries, copying real function
   references off `app` where a format or key function is needed — never re-declaring them here. */
console.log('\n── the registry refuses what would lose data (REG-05/REG-04/REG-17/REG-11) ──');
{
  const validListSpec = () => ({ kind:'list', key:'id', merge:'union', soft:true, required:false, label:'Thing', columns:[{field:'date',label:'date'}] });
  const validMapSpec = () => ({ kind:'map', merge:'line-union', soft:false, required:false, explicitFalse:false, label:'Thing', columns:[{field:'date',label:'date'},{field:'entry',label:'entry'}], format:app.journalRows });

  let spec = validMapSpec(); delete spec.merge;
  let problems = app.collectionProblems({ thing: spec });
  ok('registry: a map with no merge field is refused, naming the collection and "merge"',
     problems.length > 0 && problems.some(p=>p.includes('thing') && p.includes('merge')), problems);

  spec = validMapSpec(); spec.merge = null;
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a map with merge null is refused, naming the collection and "merge"',
     problems.length > 0 && problems.some(p=>p.includes('thing') && p.includes('merge')), problems);

  spec = validMapSpec(); spec.merge = '';
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a map with merge \'\' is refused, naming the collection and "merge"',
     problems.length > 0 && problems.some(p=>p.includes('thing') && p.includes('merge')), problems);

  spec = validMapSpec(); spec.merge = 'union';
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a map declaring merge "union" (the key-union trap) is refused', problems.length > 0, problems);

  spec = validListSpec(); spec.merge = 'replace-whole';
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a list declaring merge "replace-whole" is refused', problems.length > 0, problems);

  spec = validListSpec(); spec.merge = 'line-union';
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a list declaring merge "line-union" is refused', problems.length > 0, problems);

  spec = validListSpec(); delete spec.soft;
  problems = app.collectionProblems({ thing: spec });
  ok('registry: an entry with soft missing is refused', problems.length > 0, problems);

  spec = validListSpec(); spec.sortby = 'date';
  problems = app.collectionProblems({ thing: spec });
  ok('registry: an unknown field "sortby" is refused and named', problems.some(p=>p.includes('sortby')), problems);

  problems = app.collectionProblems({
    a: (()=>{ const s = validListSpec(); delete s.merge; return s; })(),
    b: (()=>{ const s = validMapSpec(); s.merge = 'union'; return s; })(),
  });
  ok('registry: a registry with two bad entries yields problems naming both',
     problems.some(p=>p.startsWith('a:')) && problems.some(p=>p.startsWith('b:')), problems);

  ok('registry: {} yields a non-empty problem list and never throws', app.collectionProblems({}).length > 0);
  ok('registry: null yields a non-empty problem list and never throws', app.collectionProblems(null).length > 0);

  spec = validMapSpec(); spec.explicitFalse = true; // merge stays 'line-union'
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a map with explicitFalse true and merge "line-union" is refused', problems.length > 0, problems);

  spec = validListSpec(); delete spec.columns;
  problems = app.collectionProblems({ thing: spec });
  ok('registry: missing columns is refused', problems.length > 0, problems);

  spec = validListSpec(); spec.columns = [];
  problems = app.collectionProblems({ thing: spec });
  ok('registry: an empty columns list is refused', problems.length > 0, problems);

  spec = validListSpec(); spec.columns = [{field:'date',label:'date'},{field:'date',label:'date'}];
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a columns list with a duplicate is refused', problems.length > 0, problems);

  /* Task 2 (D-08/EXP-05): the column-object shape's own refusal rules, plus registry-level label
     uniqueness across collections. */
  spec = validListSpec(); spec.columns = ['date'];
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a column that is not an object is refused', problems.length > 0, problems);

  spec = validListSpec(); spec.columns = [{label:'date'}];
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a column with no field is refused', problems.length > 0, problems);

  spec = validListSpec(); spec.columns = [{field:'date'}];
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a column with no label is refused', problems.length > 0, problems);

  ['id','mtime','deletedAt'].forEach(bad=>{
    spec = validListSpec(); spec.columns = [{field:bad, label:bad}];
    problems = app.collectionProblems({ thing: spec });
    ok('registry: a column declaring field '+bad+' is refused, naming it (EXP-05)',
       problems.length > 0 && problems.some(p=>p.includes(bad)), problems);
  });

  spec = validListSpec(); spec.columns = [{field:'date', label:'date', lable:'x'}];
  problems = app.collectionProblems({ thing: spec });
  ok('registry: an unknown column key is refused and named',
     problems.length > 0 && problems.some(p=>p.includes('lable')), problems);

  spec = validListSpec(); spec.columns = [{field:'date', label:'date', unit:''}];
  let unitProblems1 = app.collectionProblems({ thing: spec });
  spec = validListSpec(); spec.columns = [{field:'date', label:'date', unit:5}];
  let unitProblems2 = app.collectionProblems({ thing: spec });
  ok('registry: a column unit that is empty or not a string is refused',
     unitProblems1.length > 0 && unitProblems2.length > 0, { unitProblems1, unitProblems2 });

  spec = validListSpec(); spec.columns = [{field:'date', label:'date', zeroIsMissing:'yes'}];
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a zeroIsMissing that is not a boolean is refused', problems.length > 0, problems);

  spec = validListSpec(); spec.columns = [{field:'date', label:'date', zeroIsMissing:true}];
  problems = app.collectionProblems({ thing: spec });
  ok('registry: zeroIsMissing true is accepted', problems.length === 0, problems);

  spec = validListSpec(); spec.label = 'A|B';
  let labelProblems1 = app.collectionProblems({ thing: spec });
  spec = validListSpec(); spec.columns = [{field:'date', label:'da\nte'}];
  let labelProblems2 = app.collectionProblems({ thing: spec });
  ok('registry: a label holding | or a line break is refused',
     labelProblems1.length > 0 && labelProblems2.length > 0, { labelProblems1, labelProblems2 });

  spec = validListSpec(); delete spec.label;
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a collection with no label is refused', problems.length > 0, problems);

  spec = validListSpec(); spec.columns = [{field:'date', label:'date'},{field:'value', label:'date'}];
  problems = app.collectionProblems({ thing: spec });
  ok('registry: two columns repeating a label are refused', problems.length > 0, problems);

  problems = app.collectionProblems({
    a: (()=>{ const s = validListSpec(); s.label = 'Same'; return s; })(),
    b: (()=>{ const s = validMapSpec(); s.label = 'Same'; return s; })(),
  });
  ok('registry: two collections sharing a label are refused, naming both',
     problems.some(p=>p.startsWith('a:') && p.includes('Same')) && problems.some(p=>p.startsWith('b:') && p.includes('Same')),
     problems);

  spec = validMapSpec(); delete spec.format;
  problems = app.collectionProblems({ thing: spec });
  ok('registry: a map with no format is refused', problems.length > 0, problems);

  ok('registry: collectionProblems is idempotent — same input, same output twice',
     JSON.stringify(app.collectionProblems(app.COLLECTIONS)) === JSON.stringify(app.collectionProblems(app.COLLECTIONS)));

  /* The boot-refusal fixture: delete mobilityLog's merge field from the REAL source via a source
     transform, then boot that mutated copy and expect the module-eval throw. Assert the regex still
     matches BEFORE using it, so a reformatted registry fails loudly here instead of passing
     vacuously (the fixture silently no-op-ing and the boot "passing" for the wrong reason). */
  const mobilityMergeRe = /(mobilityLog:\{[^}]*?)merge:'replace-whole',\s*/;
  ok('registry: the refusal fixture still finds mobilityLog\'s merge field', mobilityMergeRe.test(app.__src));
  const transform = code => code.replace(mobilityMergeRe, '$1');
  let refusalThrew = null;
  try { loadApp(APP_PATH, null, { transform }); } catch(e){ refusalThrew = e; }
  ok('registry: boot refuses a map with no merge strategy',
     !!refusalThrew && /COLLECTIONS is invalid/.test(refusalThrew.message) && /mobilityLog/.test(refusalThrew.message),
     refusalThrew && refusalThrew.message);

  // ── REG-04: the promoted key functions, proven identical to their pre-phase bodies ──
  ok('keys: sessKey uses the stable id when present', app.sessKey({id:'x'}) === 'x', app.sessKey({id:'x'}));
  ok('keys: sessKey falls back to the composite key, skipped true ends "1"',
     app.sessKey({id:'', date:'2026-07-01', workout:'PUSH 1', endedAt:5, skipped:true}) === 'c_2026-07-01|PUSH 1|5|1',
     app.sessKey({id:'', date:'2026-07-01', workout:'PUSH 1', endedAt:5, skipped:true}));
  ok('keys:  …skipped false ends "0"',
     app.sessKey({id:'', date:'2026-07-01', workout:'PUSH 1', endedAt:5, skipped:false}) === 'c_2026-07-01|PUSH 1|5|0',
     app.sessKey({id:'', date:'2026-07-01', workout:'PUSH 1', endedAt:5, skipped:false}));
  ok('keys: todoKey({}) is "|"', app.todoKey({}) === '|', app.todoKey({}));
  ok('keys: cardioKey({}) is "||"', app.cardioKey({}) === '||', app.cardioKey({}));
  ok('keys: ideaKey({}) is "|"', app.ideaKey({}) === '|', app.ideaKey({}));
  ok('keys: hobbyKey({}) is "||"', app.hobbyKey({}) === '||', app.hobbyKey({}));
  ok('keys: hobbyKey falls back to hobby when item is absent',
     app.hobbyKey({date:'d', hobby:'h', cat:'c'}) === 'd|h|c', app.hobbyKey({date:'d', hobby:'h', cat:'c'}));
  ok('keys: todoKey joins created then text (field order)',
     app.todoKey({created:'a', text:'b'}) === 'a|b', app.todoKey({created:'a', text:'b'}));
  ok('keys: cardioKey joins date, type, minutes (field order)',
     app.cardioKey({date:'d', type:'t', minutes:5}) === 'd|t|5', app.cardioKey({date:'d', type:'t', minutes:5}));
  ok('keys: sessionSort orders by date first',
     app.sessionSort({date:'2026-07-01', endedAt:5}, {date:'2026-07-02', endedAt:1}) < 0);
  ok('keys:  …then by endedAt within the same date',
     app.sessionSort({date:'2026-07-01', endedAt:5}, {date:'2026-07-01', endedAt:1}) > 0);

  // ── REG-17: export rows match COLLECTIONS.<name>.columns exactly ──
  const sessionFixture = {
    date:'2026-07-01', workout:'PUSH 1',
    entries: [
      { name:'Barbell bench press', sets:[{w:'135',r:'8',skipped:false},{w:'135',r:'8',skipped:false}] },
      { name:'Incline press', sets:[{w:'50',r:'10',skipped:false}] },
    ],
    extras: { forearms: { name:'Wrist curls', sets:[{w:'0',r:'20',skipped:false}] } },
  };
  const sessRows = app.sessionRows(sessionFixture);
  ok('rows: sessionRows on two entries plus one extra gives 4 rows', sessRows.length === 4, sessRows.length);
  ok('rows: every row\'s keys equal the COLLECTIONS.sessions column fields, in order',
     sessRows.every(r => JSON.stringify(Object.keys(r)) === JSON.stringify(app.COLLECTIONS.sessions.columns.map(c=>c.field))),
     sessRows.map(r=>Object.keys(r)));
  ok('rows: set numbers are 1, 2, 1, 1 and the forearms row comes last',
     JSON.stringify(sessRows.map(r=>r.set)) === JSON.stringify([1,2,1,1]) && sessRows[3].exercise === 'Wrist curls',
     sessRows.map(r=>({set:r.set, exercise:r.exercise})));
  ok('rows: sessionRows({}) returns []', Array.isArray(app.sessionRows({})) && app.sessionRows({}).length === 0);
  ok('rows: sessionRows(null) returns []', Array.isArray(app.sessionRows(null)) && app.sessionRows(null).length === 0);
  ok('rows: sessionRows({entries:"x"}) returns []', Array.isArray(app.sessionRows({entries:'x'})) && app.sessionRows({entries:'x'}).length === 0);

  // ── D-04: a skipped workout day is exactly one "(skipped)" row, never silently absent ──
  const skippedFixture = { id:'k', date:'2026-08-02', workout:'PULL 1', skipped:true, reason:'slept in', entries:[] };
  ok('rows: a skipped session is one row — (skipped), no set, weight or reps (D-04)',
     JSON.stringify(app.sessionRows(skippedFixture)) === JSON.stringify([{date:'2026-08-02', workout:'PULL 1', exercise:'(skipped)', set:null, weight:null, reps:null}]),
     app.sessionRows(skippedFixture));
  const skippedWithEntry = { id:'k', date:'2026-08-02', workout:'PULL 1', skipped:true, reason:'slept in', entries:[{ name:'Back squat', sets:[{w:'185',r:'5'}] }] };
  ok('rows: a skipped session with entries is still one row (D-04)',
     app.sessionRows(skippedWithEntry).length === 1 && app.sessionRows(skippedWithEntry)[0].exercise === '(skipped)',
     app.sessionRows(skippedWithEntry));
  ok('rows: the skipped row\'s keys equal the sessions column fields',
     JSON.stringify(Object.keys(app.sessionRows(skippedFixture)[0])) === JSON.stringify(app.COLLECTIONS.sessions.columns.map(c=>c.field)),
     Object.keys(app.sessionRows(skippedFixture)[0]));

  ok('rows: journalRows(date, null) returns one row with entry ""',
     JSON.stringify(app.journalRows('2026-08-01', null)) === JSON.stringify([{date:'2026-08-01', entry:''}]),
     app.journalRows('2026-08-01', null));

  // ── D-05: dayFlagRows keeps only what Ian actually ticked — no bookkeeping keys, no done column ──
  ok('rows: dayFlagRows keeps only true flags, as date + item (D-05)',
     JSON.stringify(app.dayFlagRows('2026-08-01', {a:true, b:false})) === JSON.stringify([{date:'2026-08-01', item:'a'}]),
     app.dayFlagRows('2026-08-01', {a:true, b:false}));
  ok('rows: dayFlagRows drops __ keys such as __session (D-05)',
     JSON.stringify(app.dayFlagRows('d', {'Couch stretch':true, __session:'yoga'})) === JSON.stringify([{date:'d', item:'Couch stretch'}]),
     app.dayFlagRows('d', {'Couch stretch':true, __session:'yoga'}));
  ok('rows: dayFlagRows drops override keys and false flags (D-05)',
     JSON.stringify(app.dayFlagRows('d', {mowed:true, overrideMow:true, overrideWater:false, watered:false})) === JSON.stringify([{date:'d', item:'mowed'}]),
     app.dayFlagRows('d', {mowed:true, overrideMow:true, overrideWater:false, watered:false}));
  ok('rows: dayFlagRows ignores truthy values that are not true (D-05)',
     app.dayFlagRows('d', {a:'yes', b:1}).length === 0, app.dayFlagRows('d', {a:'yes', b:1}));
  ok('rows: dayFlagRows on an empty day returns []', app.dayFlagRows('d', {}).length === 0);
  ok('rows: dayFlagRows(date, "x") returns []', Array.isArray(app.dayFlagRows('2026-08-01', 'x')) && app.dayFlagRows('2026-08-01', 'x').length === 0);
  ok('rows: hobbyRows falls back to hobby when item is absent',
     app.hobbyRows({date:'d', hobby:'h', cat:'c'})[0].item === 'h', app.hobbyRows({date:'d', hobby:'h', cat:'c'}));

  // ── REG-11: MIGRATIONS stays hand-written, keys 1..SCHEMA with no gap ──
  const migKeys = Object.keys(app.MIGRATIONS).map(Number).sort((a,b)=>a-b);
  const expectedMigKeys = Array.from({length: app.SCHEMA}, (_,i)=>i+1);
  ok('migrations: MIGRATIONS keys are exactly 1..SCHEMA with no gap',
     JSON.stringify(migKeys) === JSON.stringify(expectedMigKeys), migKeys);
}

console.log('\n── the recipe and the registry cannot silently diverge (DOC-03) ──');
{
  /* This block compares VALUES — a key set extracted from the companion doc against the key set
     collectionProblems() actually enforces — never prose. CLAUDE.md § Conventions already records
     why that matters: pinning the firestore.rules tests to exact wording broke them the moment the
     file matched what was actually deployed. Assert the property, never the wording. */
  const recipeDocPath = APP_PATH.replace(/index\.html$/, 'docs/adding-a-collection.md');
  const recipeDocExists = fs.existsSync(recipeDocPath);
  const recipeDoc = recipeDocExists ? fs.readFileSync(recipeDocPath, 'utf8') : '';

  /* `lang` picks the fence tag to look for. json (the default) parses the captured text as JSON,
     matching every pre-existing call site below unchanged; any other tag returns the raw captured
     text, which is what a `js` object-literal fixture (not valid JSON — unquoted keys, a bare
     function-reference value) needs. This is the file's only fenced-block extractor (Task 3, DOC-03/DOC-02). */
  function docBlock(doc, marker, lang){
    lang = lang || 'json';
    const idx = doc.indexOf(marker);
    if(idx < 0) return null;
    const after = doc.slice(idx + marker.length);
    const re = new RegExp('```' + lang + '\\r?\\n([\\s\\S]*?)\\r?\\n```');
    const m = after.match(re);
    if(!m) return null;
    if(lang === 'json'){
      try { return JSON.parse(m[1]); } catch(e){ return null; }
    }
    return m[1];
  }

  const docSpecKeysRaw = docBlock(recipeDoc, '<!-- registry-contract: spec keys -->');
  const docColumnKeysRaw = docBlock(recipeDoc, '<!-- registry-contract: column keys -->');
  const docSpecKeys = Array.isArray(docSpecKeysRaw) ? docSpecKeysRaw : [];
  const docColumnKeys = Array.isArray(docColumnKeysRaw) ? docColumnKeysRaw : [];

  const docBlocksOk = recipeDocExists
    && Array.isArray(docSpecKeysRaw) && docSpecKeysRaw.length > 0
    && Array.isArray(docColumnKeysRaw) && docColumnKeysRaw.length > 0;
  ok('recipe: docs/adding-a-collection.md exists and holds both registry-contract blocks',
     docBlocksOk, { recipeDocExists, docSpecKeysRaw, docColumnKeysRaw });

  /* Extracted straight out of index.html's own collectionProblems() — never transcribed from a
     planning document — so a restructure of the validator itself is what this anchor is guarding. */
  const allowedMatch = app.__src.match(/const ALLOWED = \[([^\]]*)\]/);
  const liveAllowed = allowedMatch
    ? allowedMatch[1].split(',').map(s => s.trim().replace(/^'|'$/g, '')).filter(Boolean)
    : [];
  ok('recipe: the live ALLOWED array anchor is found and yields more than one name',
     !!allowedMatch && liveAllowed.length > 1, liveAllowed);

  const columnKeyLine = app.__src.split('\n').find(l => l.includes('has unknown key'));
  const liveColumnKeys = columnKeyLine
    ? [...columnKeyLine.matchAll(/k!==\s*'([^']+)'/g)].map(m => m[1])
    : [];
  ok('recipe: the live column-key anchor is found and yields more than one name',
     !!columnKeyLine && liveColumnKeys.length > 1, liveColumnKeys);

  const sortedUnique = arr => JSON.stringify(Array.from(new Set(arr)).sort());

  if(docBlocksOk){
    ok('recipe: the documented spec-key list matches the live ALLOWED list',
       sortedUnique(docSpecKeys) === sortedUnique(liveAllowed),
       { docSpecKeys: Array.from(new Set(docSpecKeys)).sort(), liveAllowed: Array.from(new Set(liveAllowed)).sort() });

    ok('recipe: the documented column-key list matches the live column contract',
       sortedUnique(docColumnKeys) === sortedUnique(liveColumnKeys),
       { docColumnKeys: Array.from(new Set(docColumnKeys)).sort(), liveColumnKeys: Array.from(new Set(liveColumnKeys)).sort() });

    ok('recipe: the comparison is not vacuous — an extra field breaks it',
       sortedUnique(docSpecKeys.concat(['zzNotAField'])) !== sortedUnique(liveAllowed));

    /* Task 2: close the coverage and encoding gaps around the divergence check above. */

    // ── every key a live COLLECTIONS entry actually uses is named in the companion doc ──
    const usedSpecKeys = new Set();
    const usedColumnKeys = new Set();
    Object.keys(app.COLLECTIONS).forEach(name => {
      const spec = app.COLLECTIONS[name];
      Object.keys(spec).forEach(k => usedSpecKeys.add(k));
      (Array.isArray(spec.columns) ? spec.columns : []).forEach(col => {
        Object.keys(col).forEach(k => usedColumnKeys.add(k));
      });
    });
    const docSpecKeySet = new Set(docSpecKeys);
    const docColumnKeySet = new Set(docColumnKeys);
    const undocumentedSpecKeys = Array.from(usedSpecKeys).filter(k => !docSpecKeySet.has(k));
    const undocumentedColumnKeys = Array.from(usedColumnKeys).filter(k => !docColumnKeySet.has(k));
    ok('recipe: every key used by a live COLLECTIONS entry is documented',
       undocumentedSpecKeys.length === 0 && undocumentedColumnKeys.length === 0,
       { undocumentedSpecKeys, undocumentedColumnKeys });

    // ── behavioural cross-check: anchor the source-text extraction to live validator behaviour ──
    const validListSpec = () => ({ kind:'list', key:'id', merge:'union', soft:true, required:false, label:'Thing', columns:[{field:'date',label:'date'}] });

    const specKeyFalselyRefused = [];
    docSpecKeys.forEach(name => {
      const spec = validListSpec(); spec[name] = 'dummy';
      const problems = app.collectionProblems({ thing: spec });
      if(problems.some(p => p.includes('unknown field "' + name + '"'))) specKeyFalselyRefused.push(name);
    });
    const zzSpec = validListSpec(); zzSpec.zzNotAField = 'dummy';
    const zzSpecProblems = app.collectionProblems({ thing: zzSpec });
    const zzSpecRefused = zzSpecProblems.some(p => p.includes('unknown field "zzNotAField"'));
    ok('recipe: every documented spec key is accepted by collectionProblems, and a sentinel key is refused',
       specKeyFalselyRefused.length === 0 && zzSpecRefused,
       { specKeyFalselyRefused, zzSpecRefused });

    const columnKeyFalselyRefused = [];
    docColumnKeys.forEach(name => {
      const spec = validListSpec(); spec.columns = [Object.assign({field:'date', label:'date'}, {[name]: 'dummy'})];
      const problems = app.collectionProblems({ thing: spec });
      if(problems.some(p => p.includes('has unknown key "' + name + '"'))) columnKeyFalselyRefused.push(name);
    });
    const zzColSpec = validListSpec(); zzColSpec.columns = [{field:'date', label:'date', zzNotAColumnKey:'dummy'}];
    const zzColProblems = app.collectionProblems({ thing: zzColSpec });
    const zzColRefused = zzColProblems.some(p => p.includes('has unknown key "zzNotAColumnKey"'));
    ok('recipe: every documented column key is accepted by collectionProblems, and a sentinel column key is refused',
       columnKeyFalselyRefused.length === 0 && zzColRefused,
       { columnKeyFalselyRefused, zzColRefused });

    // ── encoding guard: a typographic quote or invisible character breaks the extractor unseen ──
    const ASCII_IDENT_RE = /^[A-Za-z][A-Za-z0-9]*$/;
    const nonAsciiNames = docSpecKeys.concat(docColumnKeys).filter(n => !ASCII_IDENT_RE.test(n));
    ok('recipe: the documented key names are plain ASCII identifiers',
       nonAsciiNames.length === 0, nonAsciiNames);

    // ── the copy-paste example entry round-trips through the live validator (DOC-03, Task 3) ──
    const exampleEntrySrc = docBlock(recipeDoc, '<!-- registry-contract: example entry -->', 'js');
    ok('recipe: docs/adding-a-collection.md holds the example-entry fenced block',
       typeof exampleEntrySrc === 'string' && exampleEntrySrc.trim().length > 0, exampleEntrySrc);

    let exampleEntry = null, exampleEntryError = null;
    if(typeof exampleEntrySrc === 'string'){
      try {
        // Only `dayFlagRows` is injected — any other identifier the fixture references throws here,
        // which is the point: the fixture is meant to be paste-able against the real file, and this
        // is what proves it references nothing else.
        exampleEntry = new Function('dayFlagRows', 'return (' + exampleEntrySrc + ');')(app.dayFlagRows);
      } catch(e){ exampleEntryError = e.message; }
    }
    ok('recipe: the copy-paste entry evaluates with only dayFlagRows injected',
       exampleEntry !== null && exampleEntryError === null, exampleEntryError);

    if(exampleEntry){
      const roundTripProblems = app.collectionProblems({ exampleEntry: exampleEntry });
      ok('recipe: the companion doc\'s copy-paste entry still passes the live validator',
         Array.isArray(roundTripProblems) && roundTripProblems.length === 0, roundTripProblems);

      ok('recipe: the copy-paste entry is map-shaped and exercises the explicitFalse branch',
         exampleEntry.kind === 'map' && exampleEntry.merge === 'replace-whole' && exampleEntry.explicitFalse === true,
         { kind: exampleEntry.kind, merge: exampleEntry.merge, explicitFalse: exampleEntry.explicitFalse });

      const missingFormat = Object.assign({}, exampleEntry);
      delete missingFormat.format;
      const missingFormatProblems = app.collectionProblems({ exampleEntry: missingFormat });
      ok('recipe: the round-trip is not vacuous — dropping format from the copy is refused',
         Array.isArray(missingFormatProblems) && missingFormatProblems.length > 0, missingFormatProblems);
    }
  }
}

console.log('\n── an older build must not write over a migrated one ──');
ok('a remote from a newer schema is refused', app.remoteTooNew({ _schema: app.SCHEMA + 1 }) === true);
ok('the same schema is fine', app.remoteTooNew({ _schema: app.SCHEMA }) === false);
ok('an older remote is fine (that is what migrations are for)', app.remoteTooNew({ _schema: app.SCHEMA - 1 }) === false);
ok('a remote with no schema at all is fine', app.remoteTooNew({}) === false && app.remoteTooNew(null) === false);

/* Import is the only way a file you didn't write becomes your data. The old guard was "has a
   sessions array and a weights array", so a truncated download could sail through. */
console.log('\n── a bad backup is refused, and says why ──');
const realBackup = JSON.parse(JSON.stringify(Object.assign(app.blank(), {
  sessions:[{ id:'x', workout:'PUSH 1', date:'2026-07-15', endedAt:1, extras:{}, entries:[{name:'Barbell bench press', sets:[{w:'135',r:'8',skipped:false}]}] }],
  weights:[{ date:'2026-07-15', value:194.2 }] })));
ok('a good backup passes', app.validateBackup(realBackup) === null, app.validateBackup(realBackup));
const reject = (label, mutate, expect) => {
  const copy = JSON.parse(JSON.stringify(realBackup)); mutate(copy);
  const msg = app.validateBackup(copy);
  ok(label, typeof msg === 'string' && (!expect || expect.test(msg)), msg);
};
reject('a truncated file (no weights list) is refused', d=>{ delete d.weights; }, /weights/);
reject('  …and names what is missing', d=>{ delete d.sessions; }, /sessions/);
reject('a workout with no date is refused', d=>{ delete d.sessions[0].date; }, /date/);
reject('a workout with a mangled date is refused', d=>{ d.sessions[0].date = '15/07/2026'; }, /date/);
reject('a damaged set list is refused', d=>{ d.sessions[0].entries[0].sets = 'nope'; }, /set list/);
reject('a damaged exercise list is refused', d=>{ d.sessions[0].entries = 'nope'; }, /exercise list/);
reject('a non-numeric weigh-in is refused', d=>{ d.weights[0].value = 'heavy'; }, /number/);
reject('a backup from a NEWER app version is refused', d=>{ d._schema = app.SCHEMA + 3; }, /newer version/);
reject('a damaged journal is refused', d=>{ d.journal = []; }, /journal/);
ok('something that isn\'t a backup at all is refused', typeof app.validateBackup([1,2,3]) === 'string' && typeof app.validateBackup(null) === 'string');
ok('an OLDER backup is still accepted (that is what migrations are for)', (()=>{
  const old = JSON.parse(JSON.stringify(realBackup)); old._schema = 12; return app.validateBackup(old) === null; })());
ok('the real exported shape passes', app.validateBackup(app.normalize(JSON.parse(JSON.stringify(realBackup)))) === null);

console.log('\n── validateBackup() takes its shape checks from COLLECTIONS (REG-08) ──');
{
  const NAMED_MUTATIONS = [
    ['no weights list', d=>{ delete d.weights; }],
    ['no sessions list', d=>{ delete d.sessions; }],
    ['session missing date', d=>{ delete d.sessions[0].date; }],
    ['session mangled date', d=>{ d.sessions[0].date = '15/07/2026'; }],
    ['damaged set list', d=>{ d.sessions[0].entries[0].sets = 'nope'; }],
    ['damaged exercise list', d=>{ d.sessions[0].entries = 'nope'; }],
    ['non-numeric weigh-in', d=>{ d.weights[0].value = 'heavy'; }],
    ['newer app version', d=>{ d._schema = app.SCHEMA + 3; }],
    ['damaged journal', d=>{ d.journal = []; }],
    ['cardio set to a string', d=>{ d.cardio = 'x'; }],
    ['mobilityLog set to a list', d=>{ d.mobilityLog = []; }],
    ['lawnLog set to a number', d=>{ d.lawnLog = 3; }],
  ];
  NAMED_MUTATIONS.forEach(([label, mutate]) => {
    const copy = JSON.parse(JSON.stringify(realBackup)); mutate(copy);
    const derived = app.validateBackup(copy), legacy = app.validateBackup_legacy(copy);
    ok('validate: same message — ' + label, derived === legacy, [derived, legacy]);
    golden('validate:' + label, String(legacy), String(derived));
  });
}
{
  const DAMAGE_KINDS = [
    ['deleted', (d,name) => { delete d[name]; }],
    ['null', (d,name) => { d[name] = null; }],
    ['string', (d,name) => { d[name] = 'x'; }],
    ['number', (d,name) => { d[name] = 42; }],
    ['boolean', (d,name) => { d[name] = true; }],
    ['empty array', (d,name) => { d[name] = []; }],
    ['empty object', (d,name) => { d[name] = {}; }],
  ];
  let cases = 0, mismatch = null;
  let goldenMismatches = 0, firstGoldenMismatch = null;
  LEGACY_COLLECTIONS.forEach(name => {
    DAMAGE_KINDS.forEach(([kind, mutate]) => {
      const copy = JSON.parse(JSON.stringify(realBackup));
      mutate(copy, name);
      const derived = app.validateBackup(copy), legacy = app.validateBackup_legacy(copy);
      cases++;
      if(derived !== legacy && !mismatch) mismatch = { name, kind, derived, legacy };
      const label = 'validate:gen:' + name + ':' + kind;
      const match = golden(label, String(legacy), String(derived), { silent: true });
      if(!match){ goldenMismatches++; if(!firstGoldenMismatch) firstGoldenMismatch = label; }
    });
  });
  ok('validate: every legacy collection × every damage gives the same answer', !mismatch, { cases, mismatch });
  ok('golden: validate battery — derived answers match the recorded legacy answers',
     goldenMismatches === 0, { mismatches: goldenMismatches, first: firstGoldenMismatch });
}
{
  const twoFaultCases = [
    d=>{ d.cardio = 'x'; d.journal = []; },
    d=>{ delete d.sessions; d.petWeights = 'x'; },
    d=>{ d.todos = {}; d.lawnLog = []; },
  ];
  const results = twoFaultCases.map(mutate => {
    const copy = JSON.parse(JSON.stringify(realBackup)); mutate(copy);
    return [app.validateBackup(copy), app.validateBackup_legacy(copy)];
  });
  ok('validate: two faults report the same one first', results.every(([d,l]) => d === l), results);
}
{
  const derived = app.validateBackup({}), legacy = app.validateBackup_legacy({});
  ok('validate: an empty object is refused with the missing-sessions message',
     derived === legacy && typeof derived === 'string' && /sessions/.test(derived), [derived, legacy]);
}
{
  const copy = JSON.parse(JSON.stringify(realBackup));
  Object.keys(app.COLLECTIONS).forEach(name => { if(!app.COLLECTIONS[name].required) delete copy[name]; });
  const derived = app.validateBackup(copy), legacy = app.validateBackup_legacy(copy);
  ok('validate: a backup with no optional collections is accepted by both', derived === null && legacy === null, [derived, legacy]);
}
{
  const inputs = [[1,2,3], null, 'str', 5];
  const results = inputs.map(x => [app.validateBackup(x), app.validateBackup_legacy(x)]);
  ok('validate: a non-object is refused identically', results.every(([d,l]) => d === l && typeof d === 'string'), results);
}
{
  const src = app.validateBackup.toString();
  ok('validate: shape lists come from COLLECTIONS, per-row checks stay hand-written',
     /COLLECTIONS/.test(src) && /Workout /.test(src) && /Weigh-in on/.test(src) && !/'petWeights'\s*,\s*'cardio'/.test(src),
     src);
}

/* ─────────────────────────────────────────────────────────────────────────────────────────────
   Every screen still draws.

   render() catches anything a view throws and shows a friendly "Something broke on this screen"
   card. That is right for Ian mid-workout and wrong for this suite: until now an agent could break
   viewHistory() outright and every one of the 187 checks above would still pass, because none of
   them render anything. The failure would show up on the phone.

   So: seed one realistic database — every collection populated, plus the awkward states (a workout
   in progress, a first-run install with nothing logged) — then walk every tab and sub-tab. These
   assert only that a screen DRAWS. Behaviour is asserted above; this is the floor beneath it.
   ───────────────────────────────────────────────────────────────────────────────────────────── */
console.log('\n── every screen still draws ──');

function populatedDB(a){
  const d = a.blank();
  d.sessions = [
    { id:'s1', workout:'PUSH 1', date:dayOff(-9), endedAt:1, durationMin:52, extras:{},
      entries:[{ name:'Barbell bench press', sets:[{w:'135',r:'8',skipped:false},{w:'135',r:'7',skipped:false}] }] },
    { id:'s2', workout:'LEGS 1', date:dayOff(-7), endedAt:2, durationMin:61, extras:{},
      entries:[{ name:'Back squat', sets:[{w:'185',r:'6',skipped:false}] }], stairs:{ minutes:12 } },
    { id:'s3', workout:'PULL 1', date:dayOff(-5), endedAt:3, skipped:true, reason:'slept in', entries:[] },
    { id:'s4', workout:'PUSH 2', date:dayOff(-3), endedAt:4, extras:{},
      entries:[{ name:'Barbell bench press', sets:[{w:'140',r:'8',skipped:false}] }] },
    /* a soft-deleted row: every view must read through liveSessions() and never show this */
    { id:'s5', workout:'LEGS 2', date:dayOff(-2), endedAt:5, entries:[], deletedAt:Date.now(), mtime:Date.now() },
  ];
  d.weights    = [{ date:dayOff(-9), value:196.4 }, { date:dayOff(-4), value:195.1 }, { date:today, value:194.2 }];
  d.petWeights = [{ date:dayOff(-30), value:12.1 }, { date:today, value:12.6 }];
  d.cardio     = [{ id:'c1', date:dayOff(-6), kind:'run', minutes:28, miles:2.8 }];
  d.ideas      = [{ id:'i1', text:'A hostile <script> & "quotes" — must be escaped', at:Date.now() }];
  d.todos      = [{ text:'Order more creatine', created:dayOff(-4) }];
  d.hobbyLog   = [{ date:dayOff(-1), item:'🎨 Mini-painting', cat:'hobby' }];
  d.journal    = { [dayOff(-1)]: 'Felt strong.', [today]: '' };
  d.mobilityLog= { [today]: { 'Couch stretch': true } };
  d.lawnLog    = { [dayOff(-4)]: { mow:true }, [dayOff(-1)]: { water:true } };
  d.lawn       = { lat:41.88, lon:-87.63 };
  d.wx         = makeWx({ todayISO: today });
  d.sleep      = [
    { id:'sl1', date:dayOff(-1), hours:7.5, quality:4, note:'A hostile <script> note & "quotes"', mtime:1 },
    { id:'sl2', date:dayOff(-2), hours:6, quality:2, note:'', deletedAt:Date.now(), mtime:Date.now() },
  ];
  return d;
}

/* Each entry: [label, how to get there]. `sub` null means the tab has no sub-nav. */
const SCREENS = [];
(app.TABS || []).forEach(t => {
  if(t.sub) t.sub.forEach(([k, label]) => SCREENS.push([`${t.label} → ${label}`, t.id, k]));
  else SCREENS.push([t.label, t.id, null]);
});
ok('the router exposes every tab', SCREENS.length >= 7, SCREENS.map(s=>s[0]));

/* Drive the REAL router, exactly as a tap does: go(tab) → setSub(sub) → render(). Then read the
   container. render() never throws by design, so the tell is the error card's own wording. */
function drawEvery(a, stateLabel){
  const appEl = a.__sandbox.document.getElementById('app');
  SCREENS.forEach(([label, tab, sub]) => {
    appEl.innerHTML = '';
    let threw = null;
    try { a.go(tab); if(sub) a.setSub(sub); } catch(e){ threw = e; }
    const html = appEl.innerHTML || '';
    const broke = /Something broke on this screen/.test(html);
    const detail = broke ? (html.match(/<p class="muted"[^>]*>([^<]*)</) || [,'?'])[1] : (threw && threw.message);
    ok(`${stateLabel}: ${label}`, !threw && !broke && html.length > 0, detail);
  });
}

const uiFull = loadApp(APP_PATH);
uiFull.DB = populatedDB(uiFull);
drawEvery(uiFull, 'with data');

/* First run. Empty lists are where views divide by zero, index [-1], or read .value off undefined —
   and it is the one state Ian will never see again, so nothing else would catch it. */
const uiEmpty = loadApp(APP_PATH);
uiEmpty.DB = uiEmpty.blank();
drawEvery(uiEmpty, 'fresh install');

/* Mid-workout. viewPicker and viewActive are the same tab in two states; only one is ever on
   screen, so a break in the other stays invisible until Ian is standing at the rack. */
const draftFor = (a, workout) => ({
  workout, date:today, startedAt:Date.now(), sessionNote:'', extras:{},
  stairs:{ level:'', seconds:'', skipped:false, reason:'' },
  entries: a.PROGRAM[workout].slots.map(s => ({ name:s.examples[0], deload:false, sets:[{w:'',r:'',skipped:false}] })),
});
const uiDraft = loadApp(APP_PATH);
{
  const d = populatedDB(uiDraft);
  d.draft = draftFor(uiDraft, 'PUSH 1');
  uiDraft.DB = d;
  drawEvery(uiDraft, 'mid-workout');
}

/* G-10-5: once .ph renders inline, an icon written straight before a word touches it unless something
   gives it a gap: the `lead` class, or an enclosing context the stylesheet gives `.ph` a margin-right
   (a button, a heading, a card label). Those contexts are read from the parsed <style>, never listed
   here, so a new spaced context needs no edit to this check. Walks every screen with data, plus the
   Log tab mid-workout. */
{
  const spaced = cssRules(rawHtml).filter(r => parseFloat(r.decl['margin-right']) > 0)
    .flatMap(r => r.sel).filter(s => / \.ph$/.test(s)).map(s => s.slice(0, -4).trim())
    .filter(s => /^([a-z][a-z0-9]*)?(\.[\w-]+)*$/i.test(s) && s.length > 0)
    .map(s => ({ tag: (s.match(/^[a-z][a-z0-9]*/i) || [''])[0].toLowerCase(), cls: (s.match(/\.[\w-]+/g) || []).map(c => c.slice(1)) }));
  const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;
  function gluedIcons(html){
    const out = [], stack = [], TAG = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
    let m;
    while((m = TAG.exec(html))){
      const [, close, tagRaw, attrs] = m, tag = tagRaw.toLowerCase();
      if(close){
        const at = stack.map(x => x.tag).lastIndexOf(tag);
        if(at >= 0) stack.length = at;
        continue;
      }
      const cm = attrs.match(/\bclass="([^"]*)"/);
      const cls = cm ? cm[1].split(/\s+/).filter(Boolean) : [];
      if(VOID.test(tag) || /\/\s*$/.test(attrs)) continue;
      stack.push({ tag, cls });
      if(tag === 'svg' && cls.includes('ph')){
        const end = html.indexOf('</svg>', TAG.lastIndex);
        if(end < 0) continue;
        const next = html.charAt(end + 6);
        const ctx = stack.slice(0, -1);
        const ok = cls.includes('lead') || !next || /[\s<]/.test(next)
          || ctx.some(e => spaced.some(s => (!s.tag || s.tag === e.tag) && s.cls.every(c => e.cls.includes(c))));
        if(!ok) out.push('[icon]' + html.slice(end + 6, end + 36).split('<')[0]);
        stack.pop();
        TAG.lastIndex = end + 6;
      }
    }
    return out;
  }
  const glued = {};
  const walk = (a, label) => {
    const appEl = a.__sandbox.document.getElementById('app');
    SCREENS.forEach(([name, tab, sub]) => {
      appEl.innerHTML = '';
      try { a.go(tab); if(sub) a.setSub(sub); } catch(e){ glued[label + name] = ['threw: ' + e.message]; return; }
      const g = gluedIcons(appEl.innerHTML || '');
      if(g.length) glued[label + name] = g;
    });
  };
  const withData = loadApp(APP_PATH);
  withData.DB = populatedDB(withData);
  walk(withData, '');
  const mid = loadApp(APP_PATH);
  { const d = populatedDB(mid); d.draft = fullDraft(mid, 'PUSH 1'); d.updatedAt = 1000; mid.DB = d; }
  walk(mid, 'mid-workout: ');
  mid.DB.draft = null;
  ok('G-10-5: no icon is glued to the word after it, on any screen',
     spaced.length > 0 && Object.keys(glued).length === 0, { spaced: spaced.length, glued });
}

/* ── a draft that did not come from startWorkout() ──
   Found by the smoke check above on its first run. viewActive walks .entries, .stairs and .extras
   blind, because startWorkout() always builds all three — but a draft synced from a device on an
   older schema, or restored from a hand-edited backup, can be short a field. mergeDB already nulled
   a draft whose `workout` was unknown for this exact reason; it was one field short, and the screen
   it takes out is the Log tab. normalizeDraft() repairs what it can and nulls the rest on the boot
   path; since Phase 4 the merge path no longer repairs a draft, it removes it — the merge never
   returns a draft at all, so nothing short a field can arrive that way. */
console.log('\n── a malformed draft must not take out the Log tab ──');
{
  const a = loadApp(APP_PATH);
  const withDraft = mutate => { const d = populatedDB(a); d.draft = draftFor(a,'PUSH 1'); mutate(d.draft); return d; };
  const drawsLog = d => {
    a.DB = a.normalize(d);
    const appEl = a.__sandbox.document.getElementById('app');
    appEl.innerHTML = '';
    try { a.go('train'); a.setSub('log'); } catch(e){ return 'threw: ' + e.message; }
    return /Something broke on this screen/.test(appEl.innerHTML) ? 'error card' : true;
  };
  ok('a draft with no stairs still draws',      drawsLog(withDraft(k=>{ delete k.stairs; }))      === true, drawsLog(withDraft(k=>{ delete k.stairs; })));
  ok('a draft with no extras still draws',      drawsLog(withDraft(k=>{ delete k.extras; }))      === true);
  ok('a draft with no sessionNote still draws', drawsLog(withDraft(k=>{ delete k.sessionNote; })) === true);
  ok('  …and the repair fills the missing field rather than dropping the workout', (()=>{
    const d = a.normalize(withDraft(k=>{ delete k.stairs; }));
    return d.draft && d.draft.workout === 'PUSH 1' && d.draft.stairs && d.draft.stairs.seconds === '';
  })());
  ok('an unusable draft is dropped, not half-repaired', (()=>{
    const d = a.normalize(withDraft(k=>{ k.workout = 'NOT A WORKOUT'; }));
    return d.draft === null;
  })());
  ok('  …same for a draft with no entries list', a.normalize(withDraft(k=>{ delete k.entries; })).draft === null);
  ok('a null draft stays null', a.normalize(populatedDB(a)).draft === null);

  /* The merge path removes instead of repairing: a newer remote draft, short a field or naming a
     workout that no longer exists, never comes out of mergeDB at all (D-04). */
  ok('the sync merge never returns a draft, whatever the remote holds', (()=>{
    const bad = [];
    [['no stairs', k=>{ delete k.stairs; }], ['unknown workout', k=>{ k.workout = 'GONE'; }]].forEach(([label, mutate]) => {
      const remote = populatedDB(a); remote.draft = draftFor(a,'PUSH 1'); mutate(remote.draft);
      remote.updatedAt = Date.now();
      const local = populatedDB(a); local.updatedAt = Date.now() - 60000;
      if('draft' in a.mergeDB(remote, local, false)) bad.push(label);
    });
    return bad.length === 0;
  })());
}

/* ── helpers for the DRAFT blocks below ──
   fullDraft() is the draft startWorkout() builds, extras included. draftFor() leaves `extras` empty,
   and viewActive() → ensureExtras() heals a missing accessory into DB.draft IN MEMORY without storing
   it, so after any render that reaches the Log tab the in-memory draft and its stored copy differ by
   that accessory — a deep-equality check would fail for the wrong reason. Use fullDraft() for every
   LOCAL draft; remote drafts may stay draftFor(), since they are stripped anyway. */
function fullDraft(a, workout){
  const d = draftFor(a, workout);
  d.extras = a.__sandbox.blankExtras(workout);
  return d;
}
/* Replaces the debounced push with a counter. save() looks schedulePush up on the vm global object
   at call time, so the override is what it calls; saveLocal() never calls it at all. */
function spyPushes(a){
  const spy = { n: 0 };
  a.__sandbox.schedulePush = () => { spy.n++; };
  return spy;
}
/* A fake Firestore just deep enough for onSignedIn(), startLiveSync(), pushNow()'s transaction and
   cloudVersion(). The remote blob is held as the JSON STRING the real doc stores, so every read
   parses a fresh copy and nothing a test holds can alias it. `writes` records every tx.set() doc
   (the thing pushNow() actually sends); `versions` records every versions-subcollection add().
   `fire(db)` replays a live-listener tick carrying `db`. With opts.signedIn it also wires SYNC as a
   reconciled, signed-in session so pushNow() and cloudVersion() run without going through sign-in.
   Every caller clears SYNC.docRef and SYNC.user before it returns. */
function fakeCloud(a, remoteDB, opts){
  opts = opts || {};
  let remote = remoteDB == null ? null : JSON.stringify(remoteDB);
  const writes = [], versions = [];
  let listener = null;
  const snapOf = () => ({ exists: remote !== null, data(){ return { blob: remote }; } });
  const versionsCol = {
    add: async doc => { versions.push(doc); return { id: 'v' + versions.length }; },
    orderBy(){ return versionsCol; },
    limit(){ return versionsCol; },
    get: async () => ({ docs: opts.versionDocs || [] }),
  };
  const docRef = {
    get: async () => snapOf(),                       // ignores {source:'server'}: there is only one copy
    onSnapshot(cb){ listener = cb; return () => {}; },
    collection(){ return versionsCol; },
  };
  a.fbDb = {
    runTransaction: async fn => fn({
      get: async () => snapOf(),
      set: (ref, doc) => { writes.push(doc); remote = doc.blob; },
    }),
    collection(){ return { doc(){ return docRef; } }; },
  };
  if(opts.signedIn){ a.SYNC.docRef = docRef; a.SYNC.reconciled = true; a.SYNC.user = { uid: 'draft-test' }; }
  return {
    writes, versions, docRef,
    fire(db){
      if(!listener) throw new Error('no live listener was installed');
      listener({ exists: true, data(){ return { blob: JSON.stringify(db) }; } });
    },
    setRemote(db){ remote = db == null ? null : JSON.stringify(db); },
  };
}

/* ── DRAFT: the in-progress workout stays on this device (Phase 4, D-04/D-05/D-09) ──
   The draft used to sync like any other field, and the merge picked it by recency. That is how a
   stale device could put an old workout back on Ian's phone mid-set, and how a malformed draft from
   an older build could reach the Log tab. From Phase 4 it lives only on the device that started it:
   typing a rep persists locally with no push, no merged blob carries it, and nothing arriving from
   the cloud can replace it. These drive the real paths — setVal(), onSignedIn(), the live listener,
   pushNow()'s transaction — never a hand-rolled imitation of them. */
console.log('\n── DRAFT: the in-progress workout stays on this device ──');
{
  const a = loadApp(APP_PATH);
  const spy = spyPushes(a);
  const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); d.updatedAt = 1000;
  a.DB = d;
  a.setVal(0, 0, 'r', '8');
  const stored = a.__stored();
  const storedR = stored && stored.draft && stored.draft.entries[0].sets[0].r;
  ok('DRAFT tracer: a typed rep is stored on this device with no updatedAt bump and no push',
     a.DB.updatedAt === 1000 && storedR === '8' && spy.n === 0,
     { updatedAt: a.DB.updatedAt, storedR, pushes: spy.n });
}
asyncBlock('DRAFT sign-in and live listener', async () => {
  const a = loadApp(APP_PATH);
  spyPushes(a);
  try{
    const local = populatedDB(a);
    local.draft = fullDraft(a, 'PUSH 1');
    local.draft.entries[0].sets[0] = { w: '135', r: '8', skipped: false };
    local.updatedAt = 1000;
    a.DB = local; a.saveLocal();
    const before = canon(a.DB.draft);

    /* No ppl_synced_uid yet and local has sessions, so this is the first-link branch; the stubbed
       prompt() returns '' and the app reads that as "merge both". The cloud's draft is NEWER. */
    const remote = populatedDB(a); remote.draft = draftFor(a, 'PULL 1'); remote.updatedAt = 5000;
    const cloud = fakeCloud(a, remote);
    await a.onSignedIn({ uid: 'draft-test' });
    const last = cloud.writes.length ? JSON.parse(cloud.writes[cloud.writes.length - 1].blob) : null;
    ok('DRAFT-01: the sign-in push writes a blob with no draft key',
       !!last && !('draft' in last),
       { writes: cloud.writes.length, status: a.SYNC.status, draft: last && last.draft && last.draft.workout });
    ok("DRAFT-02: a newer cloud draft does not replace this device's draft at sign-in",
       canon(a.DB.draft) === before, a.DB.draft && a.DB.draft.workout);

    const tick = populatedDB(a); tick.draft = draftFor(a, 'LEGS 1'); tick.updatedAt = 9000;
    cloud.fire(tick);
    const stored = a.__stored();
    ok("DRAFT-02: the live listener leaves this device's draft untouched",
       canon(a.DB.draft) === before && !!stored && canon(stored.draft) === before,
       { inMemory: a.DB.draft && a.DB.draft.workout, stored: stored && stored.draft && stored.draft.workout });
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});
{
  /* The merge used to repair the NEWER side's draft in place — the output's draft was that input's
     own object — so merging mutated whichever blob the caller handed in. Both directions. */
  const a = loadApp(APP_PATH);
  const mutated = [];
  [false, true].forEach(localNewer => {
    const remote = populatedDB(a); remote.draft = draftFor(a, 'PUSH 1'); delete remote.draft.stairs;
    const local  = populatedDB(a); local.draft  = draftFor(a, 'PULL 1'); delete local.draft.stairs;
    remote.updatedAt = localNewer ? 1000 : 5000;
    local.updatedAt  = localNewer ? 5000 : 1000;
    const rBefore = canon(remote.draft), lBefore = canon(local.draft);
    a.mergeDB(remote, local, false);
    if(canon(remote.draft) !== rBefore) mutated.push((localNewer ? 'local newer' : 'remote newer') + ': remote draft');
    if(canon(local.draft)  !== lBefore) mutated.push((localNewer ? 'local newer' : 'remote newer') + ': local draft');
  });
  ok("DRAFT-01: mergeDB leaves both inputs' draft objects unmutated", mutated.length === 0, mutated);
}

/* Every shape a remote `draft` field can arrive in: what older builds wrote, what a hand-edited or
   damaged blob can hold, and the field missing altogether (the factory returns undefined, meaning
   "delete the key"). Each factory returns a fresh value. Kept at block scope: later DRAFT blocks
   reuse it. */
const DRAFT_SHAPES = [
  ['well-formed',          () => draftFor(app, 'PULL 1')],
  ['no stairs',            () => { const d = draftFor(app, 'PULL 1'); delete d.stairs; return d; }],
  ['unknown workout',      () => Object.assign(draftFor(app, 'PULL 1'), { workout: 'GONE' })],
  ['entries is a string',  () => Object.assign(draftFor(app, 'PULL 1'), { entries: 'x' })],
  ['a string',             () => 'x'],
  ['a number',             () => 42],
  ['an empty array',       () => []],
  ['an empty object',      () => ({})],
  ['null',                 () => null],
  ['absent',               () => undefined],
];
{
  /* Both mergeDB branches (gen equal → recency; gen higher or lower → wholesale replace), both tie
     rules, the remote newer and older, and a local side holding a draft, null, or no key at all
     (EDGE DRAFT-01/empty: absence and null are treated the same on the way out). */
  const LOCAL_DRAFTS = [['a draft', () => draftFor(app, 'PUSH 1')], ['null', () => null], ['no key', () => undefined]];
  const withDraft = (db, v) => { if(v === undefined) delete db.draft; else db.draft = v; return db; };
  let firstBad = null, runs = 0;
  DRAFT_SHAPES.forEach(([shape, remoteDraft]) => {
    [['gen equal', 1], ['remote gen higher', 2], ['remote gen lower', 0]].forEach(([genLabel, rGen]) => {
      [false, true].forEach(localWins => {
        [['remote newer', 5000], ['remote older', 500]].forEach(([ageLabel, rU]) => {
          LOCAL_DRAFTS.forEach(([localLabel, localDraft]) => {
            if(firstBad) return;
            const remote = withDraft(Object.assign(populatedLegacyDB('shape-r', 100), { gen: rGen, updatedAt: rU }), remoteDraft());
            const local  = withDraft(Object.assign(populatedLegacyDB('shape-l', 200), { gen: 1, updatedAt: 1000 }), localDraft());
            let out, threw = null;
            try { out = app.mergeDB(remote, local, localWins); } catch(e){ threw = e.message; }
            runs++;
            if(threw || !out || 'draft' in out){
              firstBad = { shape, gen: genLabel, localWins, age: ageLabel, local: localLabel, threw, draft: out && out.draft };
            }
          });
        });
      });
    });
  });
  ok('DRAFT-01: mergeDB never returns a draft, for any remote shape, either branch, either tie rule',
     !firstBad && runs === DRAFT_SHAPES.length * 3 * 2 * 2 * 3, firstBad || { runs });
}
{
  const a = loadApp(APP_PATH);
  spyPushes(a);
  const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); a.DB = d;
  const before = canon(a.DB.draft);
  a.snapshotNow('draft-check');
  let ring = [];
  try { ring = JSON.parse(a.__sandbox.localStorage.getItem('ppl_tracker_snaps_v1')) || []; } catch(e){}
  const entry = ring.find(s => s.label === 'draft-check');
  const blob = entry ? JSON.parse(entry.blob) : null;
  ok('DRAFT-01: the local snapshot ring stores no draft',
     !!blob && !('draft' in blob) && canon(a.DB.draft) === before,
     { found: !!entry, draft: blob && blob.draft && blob.draft.workout, inMemory: a.DB.draft && a.DB.draft.workout });
}
asyncBlock('DRAFT cloud version', async () => {
  const a = loadApp(APP_PATH);
  spyPushes(a);
  try{
    const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); a.DB = d;
    const cloud = fakeCloud(a, null, { signedIn: true });
    a.cloudVersion('weigh-in');
    await new Promise(resolve => setImmediate(resolve));
    const v = cloud.versions.find(x => x.label === 'weigh-in');
    const blob = v ? JSON.parse(v.blob) : null;
    ok('DRAFT-01: a cloud version written mid-workout stores no draft',
       !!blob && !('draft' in blob) && !!a.DB.draft,
       { versions: cloud.versions.length, draft: blob && blob.draft && blob.draft.workout });
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});
{
  const a = loadApp(APP_PATH);
  spyPushes(a);
  const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); a.DB = d;
  const blobs = [];
  a.__sandbox.Blob = function(parts, opts){ this.parts = parts; this.type = opts && opts.type; blobs.push(this); };
  a.__sandbox.document.createElement = () => ({ href: '', download: '', click(){} });
  a.exportData();
  let parsed = null;
  try { parsed = JSON.parse(blobs[blobs.length - 1].parts.join('')); } catch(e){}
  ok('DRAFT-01: the downloaded JSON backup has no draft',
     !!parsed && !('draft' in parsed) && Array.isArray(parsed.sessions) && parsed.sessions.length > 0
       && !!a.DB.draft && a.DB.draft.workout === 'PUSH 1',
     { parsed: !!parsed, draft: parsed && parsed.draft && parsed.draft.workout, inMemory: a.DB.draft && a.DB.draft.workout });
}
asyncBlock('DRAFT finish', async () => {
  const a = loadApp(APP_PATH);
  const spy = spyPushes(a);
  try{
    const d = populatedDB(a);
    d.draft = fullDraft(a, 'PUSH 1');
    d.draft.entries[0].sets[0] = { w: '135', r: '8', skipped: false };
    d.updatedAt = 1000;
    a.DB = d;
    const knownIds = new Set(d.sessions.map(s => s.id));
    /* The cloud still holds a legacy copy of this same workout, stamped NEWER than anything this
       device writes — the shape that used to resurrect a finished workout (EDGE DRAFT-04/ordering). */
    const remote = populatedDB(a); remote.draft = draftFor(a, 'PUSH 1'); remote.updatedAt = Date.now() + 60000;
    const cloud = fakeCloud(a, remote, { signedIn: true });

    a.finishWorkout();
    const pushesAfterFinish = spy.n, draftAfterFinish = a.DB.draft;
    const wv = cloud.versions.find(v => v.label === 'workout');
    const wvBlob = wv ? JSON.parse(wv.blob) : null;
    ok('DRAFT-04: finishing writes a workout version with no draft key',
       !!wvBlob && !('draft' in wvBlob), { versions: cloud.versions.map(v => v.label), draft: wvBlob && wvBlob.draft });

    await a.pushNow(true);   // the spy replaced the debounced push, so stand in for its timer
    const last = cloud.writes.length ? JSON.parse(cloud.writes[cloud.writes.length - 1].blob) : null;
    const sess = last && (last.sessions || []).find(s => s.workout === 'PUSH 1' && s.date === today && !knownIds.has(s.id));
    ok('DRAFT-04: finishing pushes the session with no draft key',
       pushesAfterFinish >= 1 && draftAfterFinish === null && !!last && !('draft' in last) && !!sess,
       { pushesAfterFinish, draftAfterFinish, writes: cloud.writes.length, status: a.SYNC.status,
         draft: last && last.draft, session: !!sess });
    ok('DRAFT-04: the post-push reconciliation cannot bring the finished draft back',
       a.DB.draft === null, a.DB.draft && a.DB.draft.workout);
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});
{
  const a = loadApp(APP_PATH);
  const spy = spyPushes(a);
  const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); d.updatedAt = 1000;
  a.DB = d; a.saveLocal();
  a.discardWorkout();   // the harness confirm() returns true
  const stored = a.__stored();
  ok('DRAFT-04: discarding stores null locally with no updatedAt bump and no push',
     spy.n === 0 && a.DB.updatedAt === 1000 && !!stored && stored.draft === null && a.DB.draft === null,
     { pushes: spy.n, updatedAt: a.DB.updatedAt, stored: stored && stored.draft });
}

/* ── DRAFT: restoring, importing and erasing handle the draft deliberately (Phase 4, D-06/D-07/D-08) ──
   Five places turn foreign data into DB without going through the sync merge: Import Merge, Import
   Replace, restoring a local snapshot, restoring a cloud version, and the "use the cloud copy only"
   choice at first link. Every one of them must keep the workout in progress, and none may let the
   foreign draft reach normalize(), where migration 17 would register its exercise names as synced
   registry rows. Only a local Erase all data clears the draft, because that is what Ian asked for. */
console.log('\n── DRAFT: restoring, importing and erasing handle the draft deliberately ──');
/* A blob the way an older build wrote it: a full database that carries its own in-progress draft. */
function legacyDraftDB(a){
  const d = populatedDB(a);
  delete d.wx;
  d.draft = draftFor(a, 'LEGS 1');
  return d;
}
/* A backup or cloud doc from before the exercise registry: `_schema` 16, no `exercises` list, and a
   draft whose only entry names a lift found nowhere else. Normalizing it runs migration 17, which
   stamps the draft's entries too, so an unstripped draft founds a registry row that then syncs. */
function oldDocWithDraftOnlyLift(a){
  const d = legacyDraftDB(a);
  delete d.exercises;
  d._schema = 16;
  d.draft.entries = [{ name: 'Draft Only Lift', deload: false, sets: [{ w: '100', r: '5', skipped: false }] }];
  return d;
}
const hasDraftOnlyLift = list => (Array.isArray(list) ? list : []).some(r => r && r.name === 'Draft Only Lift');
/* Runs a check whose subject may not exist yet (a helper this plan extracts), so a missing function
   reads as a FAIL with its message rather than a crash that stops the suite. */
const attempt = fn => { try { return fn(); } catch(e){ return { threw: e.message }; } };
{
  const r = attempt(() => {
    const a = loadApp(APP_PATH); spyPushes(a);
    const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); d.updatedAt = 1000; delete d.lastBackupAt;
    a.DB = d;
    const before = canon(a.DB.draft);
    const backup = legacyDraftDB(a);
    backup.sessions.push({ id:'imp1', workout:'PULL 1', date:dayOff(-1), endedAt:9, extras:{},
      entries:[{ name:'Lat pulldown', sets:[{ w:'120', r:'10', skipped:false }] }] });
    a.importMerge(backup);
    return { same: canon(a.DB.draft) === before, imported: a.DB.sessions.some(s => s.id === 'imp1'),
             updatedAt: a.DB.updatedAt, lastBackupAt: a.DB.lastBackupAt, draft: a.DB.draft && a.DB.draft.workout };
  });
  ok("D-06: Import Merge ignores the file's draft and keeps this device's",
     r.same && r.imported && r.updatedAt !== 1000 && typeof r.lastBackupAt === 'number', r);
}
{
  const r = attempt(() => {
    const a = loadApp(APP_PATH); spyPushes(a);
    const d = populatedDB(a); d.draft = null; a.DB = d;
    a.importMerge(legacyDraftDB(a));
    return { draft: a.DB.draft };
  });
  ok('D-06: Import Merge on a device with no draft plants none', r.draft === null, r);
}
{
  const r = attempt(() => {
    const a = loadApp(APP_PATH); spyPushes(a);
    const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); d.gen = 3; a.DB = d;
    const before = canon(a.DB.draft);
    const backup = legacyDraftDB(a);
    backup.sessions = backup.sessions.slice(0, 2).map(s => Object.assign({}, s, { id: 'rep-' + s.id }));
    const ids = backup.sessions.map(s => s.id);
    a.importReplace(backup);
    return { gen: a.DB.gen, ids: a.DB.sessions.map(s => s.id), want: ids, same: canon(a.DB.draft) === before,
             draft: a.DB.draft && a.DB.draft.workout };
  });
  ok("D-06: Import Replace ignores the file's draft and keeps this device's",
     r.gen === 4 && JSON.stringify(r.ids) === JSON.stringify(r.want) && r.same, r);
}
{
  const r = attempt(() => {
    const src = loadApp(APP_PATH); spyPushes(src);
    const s = populatedDB(src); s.draft = fullDraft(src, 'PULL 1'); src.DB = s;
    const blobs = [];
    src.__sandbox.Blob = function(parts){ this.parts = parts; blobs.push(this); };
    src.__sandbox.document.createElement = () => ({ href: '', download: '', click(){} });
    src.exportData();
    const text = blobs[blobs.length - 1].parts.join('');
    const dst = loadApp(APP_PATH); spyPushes(dst);
    const d = populatedDB(dst); d.sessions = []; d.draft = fullDraft(dst, 'PUSH 1'); dst.DB = d;
    const before = canon(dst.DB.draft);
    dst.importReplace(JSON.parse(text));
    return { same: canon(dst.DB.draft) === before, sessions: dst.DB.sessions.length, draft: dst.DB.draft && dst.DB.draft.workout };
  });
  ok("D-06: an exported backup re-imported with Replace keeps the importing device's draft",
     r.same && r.sessions > 0, r);
}
{
  const r = attempt(() => {
    const a = loadApp(APP_PATH); spyPushes(a);
    const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); a.DB = d;
    const before = canon(a.DB.draft);
    const older = legacyDraftDB(a); older.weights = older.weights.slice(0, 1);
    a.__sandbox.localStorage.setItem('ppl_tracker_snaps_v1', JSON.stringify([
      { at: Date.now() - 3600000, label: 'older', blob: JSON.stringify(older), summary: { sessions: older.sessions.length, weights: 1 } },
    ]));
    a.restoreSnapshot(0);
    return { weights: a.DB.weights.length, same: canon(a.DB.draft) === before, draft: a.DB.draft === undefined ? 'undefined' : (a.DB.draft && a.DB.draft.workout) };
  });
  ok('D-07: restoring a local snapshot keeps the workout in progress', r.weights === 1 && r.same, r);
}
asyncBlock('DRAFT restore a cloud version', async () => {
  const a = loadApp(APP_PATH); spyPushes(a);
  try{
    const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); a.DB = d;
    const before = canon(a.DB.draft);
    const older = legacyDraftDB(a); older.weights = older.weights.slice(0, 1);
    const doc = { id: 'v1', data(){ return { blob: JSON.stringify(older), label: 'push', at: Date.now() - 3600000,
                                             summary: { sessions: older.sessions.length, weights: 1 } }; } };
    fakeCloud(a, null, { signedIn: true, versionDocs: [doc] });
    a.loadCloudVersions();
    await new Promise(resolve => setTimeout(resolve, 0));   // the fake get() resolves on the next turn
    a.restoreCloudVersion('v1');
    ok('DRAFT-02: restoring a cloud version keeps the workout in progress',
       a.DB.weights.length === 1 && canon(a.DB.draft) === before,
       { weights: a.DB.weights.length, draft: a.DB.draft === undefined ? 'undefined' : (a.DB.draft && a.DB.draft.workout) });
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});
{
  const r = attempt(() => {
    const a = loadApp(APP_PATH); spyPushes(a);
    const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); d.gen = 2; a.DB = d; a.saveLocal();
    a.wipe();   // the harness confirm() returns true
    const stored = a.__stored();
    return { draft: a.DB.draft, stored: stored && stored.draft, gen: a.DB.gen };
  });
  ok('D-08: a local Erase clears the draft', r.draft === null && r.stored === null && r.gen === 3, r);
}
{
  const r = attempt(() => {
    const out = {};
    /* Replace: the device's own draft is kept, and the file's never reaches the migrations. */
    const a = loadApp(APP_PATH); spyPushes(a);
    const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); a.DB = d;
    a.importReplace(oldDocWithDraftOnlyLift(a));
    out.replace = hasDraftOnlyLift(a.DB.exercises);
    /* Merge: the backup is NEWER. Since Phase 9 the registry merges per row (mergeExercises), so an
       older backup's rows would be unioned in too; a newer backup keeps this a check that the draft-only
       lift never reaches the registry from either side, not that one side's array was thrown away. */
    const b = loadApp(APP_PATH); spyPushes(b);
    const e = populatedDB(b); e.draft = fullDraft(b, 'PUSH 1'); e.updatedAt = 1000; b.DB = e;
    const backup = oldDocWithDraftOnlyLift(b); backup.updatedAt = Date.now() + 60000;
    b.importMerge(backup);
    out.merge = hasDraftOnlyLift(b.DB.exercises);
    out.mergeRegistry = (b.DB.exercises || []).length;
    return out;
  });
  ok("D-06: an old backup's draft adds no exercise-registry row on import",
     r.replace === false && r.merge === false && r.mergeRegistry > 0, r);
}
/* THE RULE (CLAUDE.md, "the draft is device-local"): every statement that replaces DB wholesale
   puts this device's draft back with keepLocalDraft(). Five such sites were found by hand, and the
   research missed two of them, so hand-finding is not enough. This scans the app source for every
   assignment to DB itself and fails, naming the line, on any that neither calls keepLocalDraft() nor
   is one of three sanctioned exceptions: the boot load, the local Erase (D-08, clears by design), and
   adoptMerged()'s own line (its input was built by keepLocalDraft() a few lines up). */
const DB_ASSIGN = /(^|[^\w.$])DB\s*=(?!=)/;
function dbAssignLines(src){
  const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  return stripComments(src).split('\n').map(l => l.trim()).filter(l => DB_ASSIGN.test(l));
}
{
  const lines = dbAssignLines(app.__src);
  const wipeSrc = String(app.wipe), adoptSrc = String(app.adoptMerged);
  const sanctioned = l => l.includes('keepLocalDraft(') || l === 'let DB = load();'
    || (!!app.wipe && wipeSrc.includes(l)) || (!!app.adoptMerged && adoptSrc.includes(l));
  const offenders = lines.filter(l => !sanctioned(l));
  const exceptions = {
    boot:  lines.some(l => l === 'let DB = load();'),
    erase: !!app.wipe && lines.some(l => wipeSrc.includes(l)),
    adopt: !!app.adoptMerged && lines.some(l => adoptSrc.includes(l) && !l.includes('keepLocalDraft(')),
  };
  const synthetic = ['DB = normalize(raw);'].filter(l => DB_ASSIGN.test(l) && !sanctioned(l));
  ok("DRAFT-02: every statement that replaces DB keeps this device's draft",
     lines.length >= 7 && offenders.length === 0 && exceptions.boot && exceptions.erase && exceptions.adopt
       && synthetic.length === 1,
     { scanned: lines.length, offenders, exceptions, syntheticCaught: synthetic.length === 1 });
}

/* ── DRAFT: no cloud document can plant, clear or crash the workout in progress (Phase 4, DRAFT-02/03) ──
   Whatever the cloud doc holds — a legacy draft written by an older build, a malformed one, an Erase
   from another device, or the whole doc chosen at first link — this device's own draft is what
   remains, and the Log tab still draws. Each scenario is a fresh instance driven through the real
   onSignedIn(), live listener and pushNow(). */
console.log('\n── DRAFT: no cloud document can plant, clear or crash the workout in progress ──');
/* The existing drawsLog() pattern, generalized to any instance: drive the real router to the Log tab
   and read the container. render() never throws by design, so the tell is the error card's wording. */
function logTabDraws(a){
  const appEl = a.__sandbox.document.getElementById('app');
  appEl.innerHTML = '';
  try { a.go('train'); a.setSub('log'); } catch(e){ return false; }
  return !/Something broke on this screen/.test(appEl.innerHTML || '');
}
/* A cloud doc whose sessions are all different rows from populatedDB()'s, so an adopted cloud copy is
   distinguishable from a merge. */
function cloudOnlyDB(a, draft){
  const d = populatedDB(a);
  delete d.wx;
  d.sessions = d.sessions.map(s => Object.assign({}, s, { id: 'cloud-' + s.id }));
  if(draft === undefined) delete d.draft; else d.draft = draft;
  d.updatedAt = 5000;
  return d;
}
const lastWrite = cloud => cloud.writes.length ? JSON.parse(cloud.writes[cloud.writes.length - 1].blob) : null;
/* First link on a device holding data, with the stubbed prompt() answering C, "use the cloud copy only". */
async function signInChoosingCloud(a, localDraft, remote){
  const local = populatedDB(a); local.draft = localDraft; local.updatedAt = 1000;
  a.DB = local; a.saveLocal();
  a.__sandbox.prompt = () => 'C';
  const cloud = fakeCloud(a, remote);
  await a.onSignedIn({ uid: 'draft-test' });
  return cloud;
}
asyncBlock('DRAFT first boot with a legacy cloud draft', async () => {
  const a = loadApp(APP_PATH); spyPushes(a);
  try{
    /* Already linked, so sign-in takes the ordinary merge branch — what every device does on the first
       boot after this update. */
    a.__sandbox.localStorage.setItem('ppl_synced_uid', 'draft-test');
    const local = populatedDB(a); local.draft = null; local.updatedAt = 1000;
    a.DB = local; a.saveLocal();
    const remote = populatedDB(a); delete remote.wx; remote.draft = draftFor(app, 'PULL 1'); remote.updatedAt = 5000;
    const cloud = fakeCloud(a, remote);
    await a.onSignedIn({ uid: 'draft-test' });
    const todayHtml = a.viewToday();
    ok('DRAFT-02: a device with no draft shows no Workout in progress card after syncing a cloud draft',
       a.DB.draft === null && !/Workout in progress/.test(todayHtml),
       { draft: a.DB.draft && a.DB.draft.workout, card: /Workout in progress/.test(todayHtml) });
    const last = lastWrite(cloud);
    ok('DRAFT-02: the first ordinary write removes the legacy draft from the cloud doc',
       !!last && !('draft' in last), { writes: cloud.writes.length, status: a.SYNC.status, draft: last && last.draft });
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});
asyncBlock('DRAFT cloud-copy choice', async () => {
  const a = loadApp(APP_PATH); spyPushes(a);
  try{
    const mine = fullDraft(a, 'PUSH 1');
    const before = canon(mine);
    const remote = cloudOnlyDB(a, draftFor(app, 'PULL 1'));
    const localIds = populatedDB(a).sessions.map(s => s.id), cloudIds = remote.sessions.map(s => s.id);
    await signInChoosingCloud(a, mine, remote);
    const ids = new Set(a.DB.sessions.map(s => s.id));
    const adopted = cloudIds.every(id => ids.has(id)) && localIds.every(id => !ids.has(id));
    ok("DRAFT-02: Use the cloud copy only adopts the cloud's data and keeps this device's draft",
       adopted && canon(a.DB.draft) === before,
       { adopted, ids: [...ids], draft: a.DB.draft && a.DB.draft.workout });
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
  const b = loadApp(APP_PATH); spyPushes(b);
  try{
    await signInChoosingCloud(b, null, cloudOnlyDB(b, draftFor(app, 'PULL 1')));
    ok('DRAFT-02: Use the cloud copy only on a device with no draft plants none',
       b.DB.draft === null, b.DB.draft && b.DB.draft.workout);
  } finally { b.SYNC.docRef = null; b.SYNC.user = null; }
});
asyncBlock('DRAFT remote Erase', async () => {
  const a = loadApp(APP_PATH); spyPushes(a);
  try{
    const local = populatedDB(a); local.gen = 0; local.draft = fullDraft(a, 'PUSH 1'); local.updatedAt = 1000;
    a.DB = local; a.saveLocal();
    const before = canon(a.DB.draft);
    const cloud = fakeCloud(a, null, { signedIn: true });
    a.startLiveSync();
    const erased = a.blank(); delete erased.wx; erased.gen = 1; erased.updatedAt = 5000;
    cloud.fire(erased);
    ok("DRAFT-02: a remote Erase keeps this device's draft",
       a.DB.gen === 1 && a.liveSessions().length === 0 && canon(a.DB.draft) === before,
       { gen: a.DB.gen, live: a.liveSessions().length, draft: a.DB.draft && a.DB.draft.workout });
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});
asyncBlock('DRAFT same workout, same date', async () => {
  const a = loadApp(APP_PATH); spyPushes(a);
  try{
    const local = populatedDB(a);
    local.draft = fullDraft(a, 'PUSH 1');
    local.draft.entries[0].sets[0] = { w: '135', r: '8', skipped: false };
    local.draft.sessionNote = 'local note';
    local.draft.stairs.seconds = '300';
    local.updatedAt = 1000;
    a.DB = local; a.saveLocal();
    const before = canon(a.DB.draft);
    const cloud = fakeCloud(a, null, { signedIn: true });
    a.startLiveSync();
    const remote = populatedDB(a); delete remote.wx;
    remote.draft = draftFor(app, 'PUSH 1');
    remote.draft.entries[0].sets[0] = { w: '225', r: '3', skipped: false };
    remote.draft.entries[1].sets.push({ w: '50', r: '12', skipped: false });
    remote.draft.sessionNote = 'cloud note';
    remote.draft.stairs.seconds = '900';
    remote.updatedAt = 5000;
    cloud.fire(remote);
    ok("DRAFT-02: a cloud draft for the same workout and date is never merged into this device's",
       canon(a.DB.draft) === before,
       { set: a.DB.draft && a.DB.draft.entries[0].sets[0], note: a.DB.draft && a.DB.draft.sessionNote,
         stairs: a.DB.draft && a.DB.draft.stairs.seconds });
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});
/* Every non-null shape a cloud draft can arrive in, on a device with no draft and on one mid-workout. */
const MALFORMED_CLOUD = DRAFT_SHAPES.filter(([shape]) => shape !== 'null' && shape !== 'absent');
asyncBlock('DRAFT malformed cloud drafts through the live listener', async () => {
  let drawFail = null, draftFail = null, runs = 0;
  for(const [shape, make] of MALFORMED_CLOUD){
    for(const [device, mineOf] of [['no draft', () => null], ['mid-workout', a => fullDraft(a, 'PUSH 1')]]){
      const a = loadApp(APP_PATH); spyPushes(a);
      try{
        const local = populatedDB(a); local.draft = mineOf(a); local.updatedAt = 1000;
        a.DB = local; a.saveLocal();
        const before = canon(a.DB.draft);
        const cloud = fakeCloud(a, null, { signedIn: true });
        a.startLiveSync();
        const remote = populatedDB(a); delete remote.wx; remote.draft = make(); remote.updatedAt = 5000;
        let threw = null;
        try { cloud.fire(remote); } catch(e){ threw = e.message; }
        if(!draftFail && (threw || canon(a.DB.draft) !== before))
          draftFail = { shape, device, threw, draft: a.DB.draft === undefined ? 'undefined' : a.DB.draft };
        let todayThrew = null;
        try { a.viewToday(); } catch(e){ todayThrew = e.message; }
        const logOk = logTabDraws(a);
        if(!drawFail && (!logOk || todayThrew)) drawFail = { shape, device, logOk, todayThrew };
        runs++;
      } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
    }
  }
  ok('DRAFT-03: the Log tab draws for every malformed cloud draft',
     !drawFail && runs === MALFORMED_CLOUD.length * 2, drawFail || { runs });
  ok("DRAFT-03: this device's own draft is what remains after a malformed cloud draft arrives",
     !draftFail && runs === MALFORMED_CLOUD.length * 2, draftFail || { runs });
});
asyncBlock('DRAFT malformed cloud drafts through the cloud-copy choice', async () => {
  let firstBad = null, runs = 0;
  for(const [shape, make] of MALFORMED_CLOUD){
    const a = loadApp(APP_PATH); spyPushes(a);
    try{
      const mine = fullDraft(a, 'PUSH 1');
      const before = canon(mine);
      await signInChoosingCloud(a, mine, cloudOnlyDB(a, make()));
      const same = canon(a.DB.draft) === before;
      const adopted = a.DB.sessions.some(s => String(s.id).startsWith('cloud-'));
      const logOk = logTabDraws(a);
      if(!firstBad && (!same || !adopted || !logOk))
        firstBad = { shape, same, adopted, logOk, status: a.SYNC.status, draft: a.DB.draft && a.DB.draft.workout };
      runs++;
    } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
  }
  ok('DRAFT-03: the cloud-copy choice survives every malformed cloud draft',
     !firstBad && runs === MALFORMED_CLOUD.length, firstBad || { runs });
});
asyncBlock('DRAFT old cloud doc through the cloud-copy choice', async () => {
  const a = loadApp(APP_PATH); spyPushes(a);
  try{
    const remote = oldDocWithDraftOnlyLift(a);
    remote.sessions = remote.sessions.map(s => Object.assign({}, s, { id: 'cloud-' + s.id }));
    remote.updatedAt = 5000;
    const cloud = await signInChoosingCloud(a, fullDraft(a, 'PUSH 1'), remote);
    const last = lastWrite(cloud);
    ok("DRAFT-02: an old cloud doc's draft adds no exercise-registry row through the cloud-copy choice",
       !hasDraftOnlyLift(a.DB.exercises) && !!last && !hasDraftOnlyLift(last.exercises)
         && a.DB.sessions.some(s => String(s.id).startsWith('cloud-')),
       { inMemory: hasDraftOnlyLift(a.DB.exercises), written: !!last && hasDraftOnlyLift(last.exercises),
         writes: cloud.writes.length, status: a.SYNC.status });
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});

/* WR-02: a malformed draft already STORED on this device (left by an older build) must not take the
   Log tab down. No merge can clear it any more, so the boot has to. */
{
  let firstBad = null, runs = 0;
  const LOCAL_SHAPES = DRAFT_SHAPES.concat([['true', () => true], ['false', () => false], ['empty string', () => '']]);
  for(const [shape, make] of LOCAL_SHAPES){
    const seedApp = loadApp(APP_PATH);
    const blob = seedApp.__stored() || JSON.parse(JSON.stringify(seedApp.DB));
    const d = make(); if(d === undefined) delete blob.draft; else blob.draft = d;
    let a = null, threw = null, todayThrew = null;
    try{ a = loadApp(APP_PATH, blob); }catch(e){ threw = e.message; }
    if(a){ try{ a.viewToday(); }catch(e){ todayThrew = e.message; } }
    const logOk = !!a && logTabDraws(a);
    const draftOk = !!a && (a.DB.draft == null || typeof a.DB.draft === 'object');
    if(!firstBad && (threw || todayThrew || !logOk || !draftOk))
      firstBad = { shape, threw, todayThrew, logOk, draft: a && a.DB.draft };
    runs++;
  }
  ok('WR-02: the Log tab draws when this device boots from any malformed stored draft',
     !firstBad && runs === LOCAL_SHAPES.length, firstBad || { runs });
}

/* Replay the deploy job's stamp on an HTML string. The replay reads the workflow's own sed, so the
   test and the deploy cannot drift apart: the old replay mirrored the sed by hand, and would have
   kept passing after the workflow changed. Anything it cannot model (shell syntax left over, a search
   text that is missing or doubled, more or fewer than one sed) throws instead of replaying wrongly. */
function deployStamp(html, iso, sha7){
  const yml = fs.readFileSync(path.join(path.dirname(APP_PATH), '.github', 'workflows', 'deploy.yml'), 'utf8');
  const job = yml.slice(yml.indexOf('\n  deploy:'));
  const seds = [...job.matchAll(/sed -i "s\/((?:[^\/\\]|\\.)*)\/((?:[^\/\\]|\\.)*)\/" index\.html/g)];
  if(seds.length !== 1) throw Error('expected one stamp sed in the deploy job, found ' + seds.length);
  const search = seds[0][1].replace(/\\"/g, '"');
  const repl = seds[0][2].replace(/\\"/g, '"')
    .replace(/\$\(date [^)]*\)/, () => iso)
    .split('${GITHUB_SHA::7}').join(sha7);
  for(const part of [search, repl])
    if(/[$\\]/.test(part)) throw Error('stamp sed holds shell syntax the replay does not model: ' + part);
  const n = html.split(search).length - 1;
  if(n !== 1) throw Error('stamp sed search text ' + JSON.stringify(search) + ' occurs ' + n + ' times, expected 1');
  return html.replace(search, () => repl);
}

/* ── Build stamp: Settings says which build this device is running ──
   The deploy job replaces the placeholder in the published copy. These checks keep the placeholder
   stampable (exactly one, in the ppl-build meta), keep the deploy step aimed at it, and boot a copy
   stamped the way the deploy stamps it. */
console.log('\n── Build stamp ──');
{
  const src = fs.readFileSync(APP_PATH, 'utf8');
  const hits = src.split('__BUILD_STAMP__').length - 1;
  const metaAt = src.indexOf('<meta name="ppl-build" content="__BUILD_STAMP__"');
  ok('BUILD: the stamp marker appears exactly once, as the ppl-build meta\'s content inside <head>',
     hits === 1 && metaAt >= 0 && metaAt < src.indexOf('</head>'), { hits });

  /* The deploy job rewrites the published copy after these tests run, so nothing ever tests the
     bytes it uploads. These three checks are the only thing standing between a future workflow edit
     and a hash-pinned script that production refuses to run: a blank page on the phone while every
     local check passes (D-08). */
  const inlineBodies = h => [...h.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map(mm => mm[1]);
  const srcScripts = inlineBodies(src);
  ok('BUILD: no inline script contains the stamp marker, so the deploy rewrite cannot reach hashed bytes (D-08)',
     srcScripts.length > 0 && srcScripts.every(b => !b.includes('__BUILD_STAMP__')), { scripts: srcScripts.length });
  let stamped = null, stampErr = null;
  try{ stamped = deployStamp(src, '2026-09-23T19:05:00Z', 'e50bb0b'); }catch(e){ stampErr = e.message; }
  const stampedMetaAt = stamped === null ? -1 : stamped.indexOf('<meta name="ppl-build" content="2026-09-23T19:05:00Z e50bb0b"');
  ok('BUILD: the deploy job holds exactly one stamp sed, and it rewrites the ppl-build meta',
     !stampErr && stampedMetaAt >= 0 && stampedMetaAt < stamped.indexOf('</head>'), stampErr || { stampedMetaAt });
  ok('BUILD: the deploy stamp leaves the inline script byte-identical (D-08)',
     !stampErr && stamped !== src && inlineBodies(stamped).join('\0') === srcScripts.join('\0'),
     stampErr || (stamped === src ? 'the replay changed nothing' : 'an inline script changed'));
  const yml = fs.readFileSync(path.join(path.dirname(APP_PATH), '.github', 'workflows', 'deploy.yml'), 'utf8');
  const deployJob = yml.slice(yml.indexOf('\n  deploy:'));
  ok('BUILD: the deploy job stamps the placeholder before uploading the site',
     deployJob.indexOf('__BUILD_STAMP__') > 0 && deployJob.indexOf('__BUILD_STAMP__') < deployJob.indexOf('upload-pages-artifact'));

  const a = loadApp(APP_PATH);
  ok('BUILD: an unstamped copy says it is local, never a deploy',
     a.BUILD === '__BUILD_STAMP__' && a.buildLabel(a.BUILD) === 'Local copy, not a deployed build', a.buildLabel(a.BUILD));
  const lbl = a.buildLabel('2026-09-23T19:05:00Z e50bb0b');
  ok('BUILD: a stamp reads as a local date, time and short commit',
     lbl === 'Updated Sep 23, 2026, 2:05 PM · e50bb0b', lbl);
  ok('BUILD: a malformed stamp falls back to the local label',
     ['', null, 'garbage', 'not-a-date e50bb0b', '2026-09-23T19:05:00Z <b>x</b>'].every(s => a.buildLabel(s) === 'Local copy, not a deployed build'));

  /* Replay the deploy: stamp a temp copy with the workflow's own sed (deployStamp), then boot it. */
  const os = require('os');
  const tmp = path.join(os.tmpdir(), `ppl-stamped-${process.pid}.html`);
  let html = '', threw = null;
  try{ fs.writeFileSync(tmp, deployStamp(src, '2026-09-23T19:05:00Z', 'e50bb0b')); html = loadApp(tmp).viewData(); }catch(e){ threw = e.message; }
  finally { try{ fs.unlinkSync(tmp); }catch(e){} }
  ok('BUILD: a stamped copy boots and Settings shows its version',
     !threw && html.includes('Updated Sep 23, 2026, 2:05 PM · e50bb0b') && html.includes('This version'), threw);
  ok('BUILD: an unstamped copy shows the local label in Settings',
     a.viewData().includes('Local copy, not a deployed build'));
}

/* ── PWA manifest: no fetch can race the inline script ──
   In 07-05 the CSP went live and the live site logged one violation. The manifest link's static
   href="#" resolved to the page's own URL, Chrome fetched it while the inline script was still
   arriving, and `manifest-src blob:` blocked it. Localhost never showed it, because there the whole
   file arrives at once and the script has already swapped in the blob. So the link carries no href in
   the markup, and the inline script gives it the blob: URL at boot: the only manifest the browser
   ever fetches. These checks live outside the CSP block on purpose, so the fix and its guard stay if
   the CSP commit is ever reverted. */
console.log('\n── PWA manifest: no fetch can race the inline script ──');
{
  const relOf = tag => { const m = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    return m ? (m[1] ?? m[2] ?? m[3]).split(/\s+/).map(s => s.toLowerCase()) : []; };
  const manifestLinks = [...rawHtml.matchAll(/<link\b[^>]*>/gi)].map(mm => mm[0]).filter(t => relOf(t).includes('manifest'));
  ok('MANIFEST: exactly one <link rel="manifest">, and it has no href, so nothing is fetched as a manifest before the inline script supplies one (07-05)',
     manifestLinks.length === 1 && manifestLinks.every(t => !/\shref\s*=/i.test(t)), manifestLinks);

  /* The link the markup leaves empty must be the one the script fills: read its id from the markup,
     never from here. */
  const idm = manifestLinks.length ? /\bid\s*=\s*"([^"]+)"/i.exec(manifestLinks[0]) : null;
  const id = idm ? idm[1] : null;
  let href = null, threw = null;
  if(id){ try{ href = loadApp(APP_PATH).__sandbox.document.getElementById(id).href; }catch(e){ threw = e.message; } }
  ok('MANIFEST: at boot the inline script gives that link a blob: URL',
     !threw && !!id && typeof href === 'string' && href.startsWith('blob:'),
     threw || (id ? { id, href } : { id: null, href: null }));
}

/* ── CSP hash tool: the command that keeps the policy's script hash honest (D-03, D-04, D-05) ──
   Phase 7's Content-Security-Policy pins the one inline script by its sha256, so a single changed
   byte in that script blanks the app on every device until the hash is regenerated. These checks pin
   the tool that regenerates it (npm run csp:hash) and the check that catches a stale one
   (npm run csp:check). The algorithm is anchored to a hash Chrome itself reported for a CRLF,
   non-ASCII script, so it cannot pass by agreeing with itself. Every page here is a synthetic temp
   file: the real policy, and the checks that read it, arrive with the CSP commit and must leave with
   it if that commit is ever reverted. */
console.log('\n── CSP hash tool (D-03, D-04, D-05) ──');
{
  const os = require('os');
  const TOOL = path.join(path.dirname(APP_PATH), 'scripts', 'csp-hash.js');
  const runTool = args => {
    try{
      const stdout = execFileSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { status: 0, stdout, stderr: '' };
    }catch(e){
      return { status: e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
    }
  };
  const tmpPage = (name, text) => {
    const p = path.join(os.tmpdir(), 'ppl-csp-' + process.pid + '-' + name + '.html');
    fs.writeFileSync(p, text);
    return p;
  };
  const CSP_LINE = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-stale'" />`;
  const PAGE = ['<!DOCTYPE html>', '<html>', '<head>', '<meta charset="UTF-8" />', CSP_LINE, '</head>',
                '<body>', '<script>', 'window.x = 1;', '</script>', '</body>', '</html>', ''].join('\n');
  const scriptSrcOf = file => { const pol = readPolicy(fs.readFileSync(file, 'utf8')); return pol && pol['script-src']; };

  /* Chrome 2026-10-02 refused this script, served with CRLF line endings, and named the hash it
     wanted: the LF-normalised one. Hashing the raw CRLF bytes gives sha256-dwJuaNwq… instead. */
  const VECTOR = '\r\n  // 💪 emoji and CRLF line endings\r\n  window.x = "é";\r\n';
  let vecHash = null;
  try{ vecHash = inlineScriptHash('<script>' + VECTOR + '</script>'); }catch(e){ vecHash = 'threw: ' + e.message; }
  ok('CSP-TOOL: the hash matches what Chrome computes for a CRLF, non-ASCII script',
     vecHash === 'sha256-FkXmCGIFCB9jt8LEY2DLQI+fJjqrioS0k5jyDB0+5gY=', vecHash);

  const refusal = html => { try{ return 'hashed: ' + inlineScriptHash(html); }catch(e){ return e.message; } };
  const none = refusal('<html><head><script src="x.js"></script></head><body></body></html>');
  const two = refusal(PAGE.replace('</body>', '<script type="application/json">{}</script>\n</body>'));
  ok('CSP-TOOL: a page with no inline script, or two, is refused rather than hashed',
     /found 0\b/.test(none) && /found 2\b/.test(two), { none, two });

  const policyJson = (() => { try{ return JSON.stringify(readPolicy(PAGE)); }catch(e){ return 'threw: ' + e.message; } })();
  const noMeta = (() => { try{ return readPolicy(PAGE.replace(CSP_LINE + '\n', '')); }catch(e){ return 'threw: ' + e.message; } })();
  ok('CSP-TOOL: readPolicy reads directives as token lists, and null without a CSP meta',
     policyJson === JSON.stringify({ 'default-src': ["'none'"], 'script-src': ["'sha256-stale'"] }) && noMeta === null,
     { policyJson, noMeta });

  {
    const p = tmpPage('stale', PAGE);
    try{
      const before = fs.readFileSync(p);
      const r = runTool(['--check', p]);
      ok('CSP-TOOL: csp:check fails on a stale hash, names npm run csp:hash, and leaves the file alone (D-03)',
         r.status === 1 && r.stderr.includes('npm run csp:hash') && fs.readFileSync(p).equals(before), r);
    } finally { try{ fs.unlinkSync(p); }catch(e){} }
  }

  {
    const p = tmpPage('rewrite', PAGE);
    try{
      const want = inlineScriptHash(PAGE);
      const w = runTool([p]);
      const after = scriptSrcOf(p);
      const c = runTool(['--check', p]);
      ok('CSP-TOOL: csp:hash writes the current hash, then csp:check passes (D-04)',
         w.status === 0 && w.stdout.startsWith('updated sha256-') &&
         JSON.stringify(after) === JSON.stringify([`'${want}'`]) &&
         c.status === 0 && c.stdout.startsWith('CSP hash OK'), { w, after, c });
    } finally { try{ fs.unlinkSync(p); }catch(e){} }
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(APP_PATH), 'package.json'), 'utf8'));
  ok('CSP-TOOL: package.json runs the tool as csp:hash and csp:check, and still declares no dependencies (D-04)',
     pkg.scripts && pkg.scripts['csp:hash'] === 'node scripts/csp-hash.js' &&
     pkg.scripts['csp:check'] === 'node scripts/csp-hash.js --check' &&
     !('dependencies' in pkg) && !('devDependencies' in pkg), pkg.scripts);

  /* D-05: the hash is computed over the LF bytes git stores and the browser hashes. A tool that
     hashed raw CRLF bytes would pass on an LF checkout and blank the app from a Windows one, so the
     real script must hash identically whichever line endings the working copy happens to hold. This
     reads index.html's script, never its policy. */
  const hashes = (() => { try{
    return [rawHtml, rawHtml.replace(/\r?\n/g, '\r\n'), rawHtml.replace(/\r\n?/g, '\n')].map(inlineScriptHash);
  }catch(e){ return ['threw: ' + e.message]; } })();
  ok('CSP-TOOL: index.html hashes the same with LF or CRLF line endings, as git stores it and as Chrome reads it (D-05)',
     hashes.length === 3 && hashes.every(h => h === hashes[0]) && /^sha256-/.test(hashes[0]), hashes);

  {
    const crlf = PAGE.replace(/\n/g, '\r\n');
    const p = tmpPage('crlf', crlf);
    try{
      const w = runTool([p]);
      const after = fs.readFileSync(p, 'utf8');
      const crlfBefore = crlf.split('\r\n').length - 1, crlfAfter = after.split('\r\n').length - 1;
      const loneLf = /(^|[^\r])\n/.test(after);
      const token = scriptSrcOf(p);
      ok('CSP-TOOL: csp:hash on a CRLF copy keeps its CRLF and writes the LF hash (D-05)',
         w.status === 0 && crlfAfter === crlfBefore && !loneLf &&
         JSON.stringify(token) === JSON.stringify([`'${inlineScriptHash(PAGE)}'`]),
         { w, crlfBefore, crlfAfter, loneLf, token });
    } finally { try{ fs.unlinkSync(p); }catch(e){} }
  }

  {
    const p = tmpPage('twice', PAGE);
    try{
      const first = runTool([p]);
      const between = fs.readFileSync(p);
      const second = runTool([p]);
      ok('CSP-TOOL: a second csp:hash run changes nothing',
         first.status === 0 && second.status === 0 && second.stdout.startsWith('unchanged sha256-') &&
         fs.readFileSync(p).equals(between), { first, second });
    } finally { try{ fs.unlinkSync(p); }catch(e){} }
  }

  {
    const p = tmpPage('scope', PAGE);
    try{
      const w = runTool([p]);
      const token = `'${inlineScriptHash(PAGE)}'`;
      const after = fs.readFileSync(p, 'utf8');
      ok('CSP-TOOL: csp:hash changes only the hash token',
         w.status === 0 && after !== PAGE && after.split(token).length === 2 &&
         after.split(token).join("'sha256-stale'") === PAGE, { w });
    } finally { try{ fs.unlinkSync(p); }catch(e){} }
  }

  /* Every page the tool cannot handle unambiguously. A guess on any of these either blanks the app
     or edits a policy nobody asked it to edit, so it must refuse, say why, and touch nothing. */
  const withCsp = content => PAGE.replace(CSP_LINE, `<meta http-equiv="Content-Security-Policy" content="${content}" />`);
  const REFUSE = [
    ['no CSP meta',                  PAGE.replace(CSP_LINE + '\n', ''),                                         true],
    ['two sha256 tokens',            withCsp("default-src 'none'; script-src 'sha256-stale' 'sha256-other'"),   true],
    ['a second inline script',       PAGE.replace('</body>', '<script>window.y = 2;</script>\n</body>'),         true],
    ['a repeated script-src',        withCsp("default-src 'none'; script-src 'sha256-stale'; script-src 'self'"), true],
    ['two CSP metas',                PAGE.replace(CSP_LINE, CSP_LINE + '\n' + CSP_LINE),                         true],
    ['no sha256 token in script-src', withCsp("default-src 'none'; script-src 'self'"),                         false],
  ];
  const refusedBadly = [];
  REFUSE.forEach(([label, text, alsoCheck], i) => {
    const p = tmpPage('refuse-' + i, text);
    try{
      const before = fs.readFileSync(p);
      (alsoCheck ? [[], ['--check']] : [[]]).forEach(extra => {
        const r = runTool([...extra, p]);
        if(r.status !== 1 || !r.stderr.trim() || !fs.readFileSync(p).equals(before))
          refusedBadly.push({ label, mode: extra[0] || 'rewrite', status: r.status, stdout: r.stdout, stderr: r.stderr });
      });
    } finally { try{ fs.unlinkSync(p); }catch(e){} }
  });
  /* A mistyped --check must never fall through to the rewrite. */
  {
    const p = tmpPage('typo', PAGE);
    try{
      const before = fs.readFileSync(p);
      const r = runTool(['--chek', p]);
      if(r.status !== 1 || !r.stderr.trim() || !fs.readFileSync(p).equals(before))
        refusedBadly.push({ label: 'a mistyped flag', status: r.status, stdout: r.stdout, stderr: r.stderr });
    } finally { try{ fs.unlinkSync(p); }catch(e){} }
  }
  ok('CSP-TOOL: every refusal exits 1, says why, and leaves the file byte-identical', refusedBadly.length === 0, refusedBadly);

  const throwsOn = text => { try{ readPolicy(text); return false; }catch(e){ return true; } };
  const loose = (() => { try{
    return JSON.stringify(readPolicy(`<meta http-equiv="Content-Security-Policy" content="SCRIPT-SRC 'self'\n    'sha256-x';\n  default-src 'none';" />`));
  }catch(e){ return 'threw: ' + e.message; } })();
  ok('CSP-TOOL: readPolicy refuses a repeated directive and a second CSP meta',
     throwsOn(REFUSE[3][1]) && throwsOn(REFUSE[4][1]) &&
     loose === JSON.stringify({ 'script-src': ["'self'", "'sha256-x'"], 'default-src': ["'none'"] }), loose);
}

/* ── Content Security Policy: what the page is allowed to load, run and talk to (CSP-01..CSP-07) ──
   esc() is the first line of defence and has known holes (see Conventions in CLAUDE.md). The policy
   is the second: script-src admits only the one inline script, by its sha256, plus exact paths for
   the Firebase SDK and the auth loader it fetches on phones, so a missed escape can no longer run
   script. connect-src lists every host the app talks to, so logged data cannot be posted anywhere
   else. The price is that the policy can kill the app or sync silently, which is why everything it
   depends on is pinned here.

   These checks parse the policy into directives and assert properties, never its wording. The
   firestore.rules checks near the top of this file broke the day they pinned wording; a reordered
   or rewrapped policy must stay green, and a widened one must not.

   When one goes red:
   - the script hash is stale: run `npm run csp:hash` and commit the result. Any edit to the inline
     script does this, even whitespace, and a stale hash is a blank app on every device.
   - the SDK version path: a Firebase SDK bump changes the policy's gstatic path in the same commit.
   - a host the script names is missing from connect-src: add it, then re-run the headless probe on
     a desktop and an Android user agent (07-RESEARCH.md § Code Examples, "CSP-05 probe").

   The meta, these checks, the deploy job's hash check and the CLAUDE.md note are one commit, so a
   single revert removes the whole CSP and leaves the suite green. Keep it that way. */
console.log('\n── Content Security Policy (CSP-01..CSP-07) ──');
{
  let pol = {}, polErr = null;
  try{ pol = readPolicy(rawHtml) || {}; }catch(e){ polErr = e.message; }
  const dir = d => pol[d] || [];
  const inlines = [...rawHtml.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)];
  const scriptBody = inlines.length === 1 ? inlines[0][1] : '';
  const yml = fs.readFileSync(path.join(path.dirname(APP_PATH), '.github', 'workflows', 'deploy.yml'), 'utf8');
  const deployJob = yml.slice(yml.indexOf('\n  deploy:'));
  const isScheme = t => /^[a-z][a-z0-9+.-]*:$/i.test(t);

  ok('CSP-01: the policy parses: one CSP meta, no repeated directive',
     polErr === null && (rawHtml.match(/http-equiv="Content-Security-Policy"/gi) || []).length === 1,
     polErr || { metas: (rawHtml.match(/http-equiv="Content-Security-Policy"/gi) || []).length });

  /* A meta policy does not apply to anything parsed before it. */
  const metaAt = rawHtml.search(/<meta\s+http-equiv="Content-Security-Policy"/i);
  const firstOf = ['<script', '<style', '<link'].map(t => [t, rawHtml.indexOf(t)]);
  ok('CSP-01: the CSP meta sits in <head> before every <script>, <style> and <link>',
     metaAt > 0 && metaAt < rawHtml.indexOf('</head>') && firstOf.every(([, at]) => at === -1 || at > metaAt),
     { metaAt, firstOf });

  const shaTokens = dir('script-src').filter(t => /^'sha256-/.test(t));
  let scriptHash;
  try{ scriptHash = inlineScriptHash(rawHtml); }catch(e){ scriptHash = 'threw: ' + e.message; }
  ok("CSP-01: the policy's script hash matches the inline script (stale? run npm run csp:hash)",
     shaTokens.length === 1 && shaTokens[0] === "'" + scriptHash + "'",
     { policy: shaTokens, script: scriptHash, fix: 'npm run csp:hash' });

  /* The landmine's regression test. The deploy job rewrites the published copy after this suite
     runs, so the only way to test the bytes it uploads is to replay its own sed (deployStamp). */
  let stampOk = false, stampDetail;
  try{
    const stamped = deployStamp(rawHtml, '2026-09-23T19:05:00Z', 'e50bb0b');
    const stampedHash = inlineScriptHash(stamped);
    const samePolicy = JSON.stringify(readPolicy(stamped)) === JSON.stringify(pol);
    stampOk = !polErr && shaTokens.length === 1 && shaTokens[0] === "'" + stampedHash + "'" && samePolicy;
    stampDetail = { stampedHash, policy: shaTokens, samePolicy };
  }catch(e){ stampDetail = e.message; }
  ok('CSP-01: a deploy-stamped copy keeps the policy and its hash (D-08)', stampOk, stampDetail);

  /* The deploy job verifies the bytes it is about to publish. It never computes a hash: that is
     done by hand and committed. */
  const sedAt = deployJob.indexOf('sed -i');
  const nodeAt = deployJob.indexOf('actions/setup-node');
  const checkHit = /node scripts\/csp-hash\.js --check|npm run csp:check/.exec(deployJob);
  const checkAt = checkHit ? checkHit.index : -1;
  const uploadAt = deployJob.indexOf('upload-pages-artifact');
  ok('CSP-01: the deploy job checks the published hash after stamping and before upload (D-04)',
     sedAt > 0 && nodeAt > sedAt && checkAt > nodeAt && uploadAt > checkAt,
     { sedAt, nodeAt, checkAt, uploadAt });

  const scriptSrcs = [...rawHtml.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map(m => m[1]);
  const gstaticTokens = dir('script-src').filter(t => /^https:\/\/www\.gstatic\.com/i.test(t));
  const policyVersion = gstaticTokens.length === 1
    ? (/^https:\/\/www\.gstatic\.com\/firebasejs\/(\d+\.\d+\.\d+)\/$/.exec(gstaticTokens[0]) || [])[1] : undefined;
  const tagVersions = scriptSrcs.filter(u => u.startsWith('https://www.gstatic.com/'))
    .map(u => (/^https:\/\/www\.gstatic\.com\/firebasejs\/(\d+\.\d+\.\d+)\//.exec(u) || [, u])[1]);
  ok('CSP-02: script-src allows the Firebase SDK only by the exact version path every SDK tag loads (D-07)',
     !!policyVersion && tagVersions.length > 0 && tagVersions.every(v => v === policyVersion),
     { policy: gstaticTokens, tags: tagVersions });

  /* A token ending in / covers by prefix, a bare origin covers the whole origin, anything else
     covers only that exact URL. */
  const covers = (tok, url) => {
    if(!/^https:\/\//i.test(tok)) return false;
    if(/^https:\/\/[^/]+\/?$/i.test(tok)){ const o = tok.replace(/\/$/, ''); return url === o || url.startsWith(o + '/'); }
    return tok.endsWith('/') ? url.startsWith(tok) : url === tok;
  };
  const uncovered = scriptSrcs.filter(u => !dir('script-src').some(t => covers(t, u)));
  ok('CSP-02: every external script the page loads is covered by script-src',
     scriptSrcs.length > 0 && uncovered.length === 0, { uncovered });

  const INVENTORY = ['https://identitytoolkit.googleapis.com', 'https://securetoken.googleapis.com',
                     'https://firestore.googleapis.com', 'https://api.open-meteo.com', 'https://geocoding-api.open-meteo.com'];
  ok('CSP-03: connect-src holds the hand inventory: Firebase Auth, token and Firestore hosts, and both weather hosts',
     INVENTORY.every(h => dir('connect-src').includes(h)),
     { missing: INVENTORY.filter(h => !dir('connect-src').includes(h)) });

  /* The one exception: www.google.com is only the how-to search link, an <a target="_blank">. A
     top-level navigation is outside every fetch directive, so connect-src has no say in it. */
  const NAVIGATION_ONLY = ['https://www.google.com'];
  const named = [...new Set((scriptBody.match(/\b(?:https|wss):\/\/[a-z0-9.-]+/gi) || []).map(s => s.toLowerCase()))];
  const drift = named.filter(o => !dir('connect-src').includes(o) && !NAVIGATION_ONLY.includes(o));
  ok('CSP-03: every https origin the inline script names is in connect-src, except the navigation-only search link',
     named.length > 0 && drift.length === 0, { drift, named });

  /* On Android, iOS and Safari the auth SDK opens a hidden iframe on authDomain at start-up. */
  const authDomain = (/authDomain:\s*"([^"]+)"/.exec(scriptBody) || [])[1];
  const handler = authDomain ? 'https://' + authDomain + '/__/auth/' : null;
  const frameSrc = dir('frame-src');
  ok('CSP-03: frame-src allows only the auth handler path on firebaseConfig.authDomain (D-10)',
     !!handler && frameSrc.length > 0 && frameSrc.every(t => t.startsWith(handler)) && frameSrc.includes(handler),
     { authDomain, frameSrc });

  /* No whole-host source: a host serves more than the one file we want from it. The two auth
     loader paths are the scripts the SDK injects on phones, signed in or not. */
  const urlSources = dir('script-src').filter(t => /^https:\/\//i.test(t));
  const unpathed = urlSources.filter(t => !/^https:\/\/[^/]+\/./i.test(t));
  const AUTH_LOADER = ['https://apis.google.com/js/api.js', 'https://apis.google.com/_/scs/abc-static/'];
  ok('CSP-03: every URL source in script-src is path-restricted, and the mobile auth loader paths are allowed (D-10)',
     urlSources.length > 0 && unpathed.length === 0 && AUTH_LOADER.every(t => dir('script-src').includes(t)),
     { unpathed, missing: AUTH_LOADER.filter(t => !dir('script-src').includes(t)) });

  /* Deliberate: the markup carries inline style= attributes, and removing them is a deferred idea. */
  ok("CSP-04: style-src keeps 'self' and 'unsafe-inline', on purpose",
     dir('style-src').includes("'self'") && dir('style-src').includes("'unsafe-inline'"), dir('style-src'));

  /* 'self' would admit every repo on the same github.io host; 'strict-dynamic' would make browsers
     ignore the SDK path and block the SDK tags. */
  const FORBIDDEN = ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", "'strict-dynamic'", "'self'", "'wasm-unsafe-eval'"];
  const badScript = dir('script-src').filter(t => FORBIDDEN.includes(t.toLowerCase()) || t.includes('*') || isScheme(t));
  ok("CSP: script-src has no unsafe keyword, no 'strict-dynamic', no 'self', no wildcard and no bare scheme",
     !polErr && dir('script-src').length > 0 && badScript.length === 0, badScript);

  const loose = [];
  Object.keys(pol).forEach(d => pol[d].forEach(t => {
    const allowedScheme = (d === 'img-src' && t.toLowerCase() === 'data:') || (d === 'manifest-src' && t.toLowerCase() === 'blob:');
    if(t.includes('*') || (isScheme(t) && !allowedScheme)) loose.push(d + ' ' + t);
  }));
  ok('CSP: no directive uses a wildcard, and bare schemes appear only as data: in img-src and blob: in manifest-src',
     !polErr && Object.keys(pol).length > 0 && loose.length === 0, loose);

  const NONE = ['default-src', 'object-src', 'base-uri', 'form-action'];
  ok("D-02: default-src, object-src, base-uri and form-action are exactly 'none'",
     NONE.every(d => JSON.stringify(dir(d)) === JSON.stringify(["'none'"])),
     NONE.filter(d => JSON.stringify(dir(d)) !== JSON.stringify(["'none'"])));

  /* These do nothing in a <meta> policy. Present, they read as protection that does not exist. */
  const IGNORED = ['frame-ancestors', 'report-uri', 'report-to', 'sandbox'];
  ok('D-02: no directive a meta policy ignores (frame-ancestors, report-uri, report-to, sandbox)',
     !polErr && !IGNORED.some(d => d in pol), IGNORED.filter(d => d in pol));

  ok("D-01: img-src covers 'self' and data:, manifest-src blob:, worker-src 'self'",
     dir('img-src').includes("'self'") && dir('img-src').includes('data:') &&
     dir('manifest-src').includes('blob:') && dir('worker-src').includes("'self'"),
     { img: dir('img-src'), manifest: dir('manifest-src'), worker: dir('worker-src') });

  /* CLAUDE.md is how the next person learns the hash exists. It must name the command package.json
     actually defines, not one that was renamed out from under it. */
  const pkgScripts = JSON.parse(fs.readFileSync(path.join(path.dirname(APP_PATH), 'package.json'), 'utf8')).scripts || {};
  const hashKey = Object.keys(pkgScripts).find(k => pkgScripts[k] === 'node scripts/csp-hash.js');
  const claudeMd = fs.readFileSync(APP_PATH.replace(/index\.html$/, 'CLAUDE.md'), 'utf8');
  ok('CSP-07: CLAUDE.md names the regeneration command package.json defines',
     !!hashKey && claudeMd.includes('npm run ' + hashKey), { hashKey });
}

/* ── DRAFT: every draft edit stays on this device and survives a reopen (Phase 4, DRAFT-05/D-09) ──
   Every tap mid-workout used to call save(), which bumps updatedAt and schedules a push. The push is
   harmless now that the wire strips the draft, but the bump is not: it made a device that merely
   had a workout open look newest to the merge (the weather-cache lesson in CLAUDE.md). From here a
   draft edit is stored with saveLocal() only. Three draft functions still push, each because it
   writes synced data: pickEx and exPick can found an exercise-registry row, and finishWorkout
   lands the session. The structural check below names any new function that reads DB.draft and
   calls save(), so a fourth pusher is a decision someone has to make out loud. */
console.log('\n── DRAFT: every draft edit stays on this device and survives a reopen ──');
const DRAFT_PUSHERS = ['exPick', 'finishWorkout', 'pickEx'];
/* [name, setup(DB), args(DB), changed(DB)]. Every row starts from populatedDB + fullDraft('PUSH 1')
   with updatedAt 1000 and a fresh push spy; setup adjusts that state before the call. */
const DRAFT_ONLY_MUTATORS = [
  ['setVal',           null, () => [0,0,'r','8'],       db => db.draft.entries[0].sets[0].r === '8'],
  ['setNote',          null, () => [0,'felt good'],     db => db.draft.entries[0].note === 'felt good'],
  ['setSessionNote',   null, () => ['solid'],           db => db.draft.sessionNote === 'solid'],
  ['setDraftDate',     null, () => ['2026-08-01'],      db => db.draft.date === '2026-08-01'],
  ['setDraftDur',      null, () => ['45'],              db => db.draft.durationMin === '45'],
  ['rollWeight',       null, () => [0,0,'100'],         db => db.draft.entries[0].sets[0].w === '100'],
  ['addSet',           null, () => [0],                 db => db.draft.entries[0].sets.length === 2],
  ['rmSet',            db => { db.draft.entries[0].sets.push({ w:'', r:'', skipped:false }); },
                             () => [0,1],             db => db.draft.entries[0].sets.length === 1],
  ['skipSet',          null, () => [0,0],               db => db.draft.entries[0].sets[0].skipped === true],
  ['unskipSet',        db => { db.draft.entries[0].sets[0].skipped = true; },
                             () => [0,0],             db => db.draft.entries[0].sets[0].skipped === false],
  ['deloadExercise',   null, () => [0],                 db => db.draft.entries[0].deload === true],
  ['undeloadExercise', db => { db.draft.entries[0].deload = true; },
                             () => [0],               db => db.draft.entries[0].deload === false],
  ['stairVal',         null, () => ['level','5'],       db => db.draft.stairs.level === '5'],
  ['stairTimeSet',     null, () => ['m','2'],           db => db.draft.stairs.seconds === '120'],
  /* The else branch: the top-of-range branch draws confetti on a canvas the harness stubs as null. */
  ['repCheck',         db => { const st = db.draft.entries[0].sets[0]; st.r = '1'; st._cel = true; },
                             () => [0,0],             db => db.draft.entries[0].sets[0]._cel === false],
  ['skipStairs',       null, () => [],                  db => db.draft.stairs.skipped === true],
  ['unskipStairs',     db => { db.draft.stairs.skipped = true; },
                             () => [],                db => db.draft.stairs.skipped === false],
  ['exSet',            null, () => ['abs',0,'r','12'],  db => db.draft.extras.abs.sets[0].r === '12'],
  ['exRoll',           null, () => ['abs',0,'40'],      db => db.draft.extras.abs.sets.length === 3 && db.draft.extras.abs.sets.every(s => s.w === '40')],
  ['exAddSet',         null, () => ['abs'],             db => db.draft.extras.abs.sets.length === 4],
  ['exRmSet',          null, () => ['abs',1],           db => db.draft.extras.abs.sets.length === 2],
  ['startWorkout',     db => { db.draft = null; },
                             () => ['PULL 1'],        db => !!db.draft && db.draft.workout === 'PULL 1'],
  ['startBackdate',    db => { db.draft = null; },
                             () => ['PULL 1'],        db => !!db.draft && db.draft.historical === true],
  /* s1's fixture extras are empty, which the Log tab would heal in memory without storing. */
  ['editSession',      (db, a) => { db.draft = null; db.sessions.find(s => s.id === 's1').extras = a.__sandbox.blankExtras('PUSH 1'); },
                             db => [db.sessions.findIndex(s => s.id === 's1')],
                                                      db => !!db.draft && db.draft.editRef === 's1'],
  ['discardWorkout',   null, () => [],                  db => db.draft === null],
  /* Phase 10 (LOG-03, D-14): the exercise skip and its Undo. The setup reaches the skipped state through
     the real function, so the Undo row restores a real `_preSkip` snapshot. */
  ['skipExercise',     null, () => [0],                 db => db.draft.entries[0].skipped === true && db.draft.entries[0].sets[0].skipped === true],
  ['unskipExercise',   (db, a) => { a.DB = db; a.__sandbox.skipExercise(0); },
                             () => [0],               db => db.draft.entries[0].skipped === undefined && db.draft.entries[0].sets[0].skipped === false],
  /* Phase 11.1 (JNT-01): Add it on the Joints day's optional throw. The name is spelled out: the JNT
     section's JN const is declared far below this table. */
  ['addOptionalSlot',  (db, a) => { db.draft = fullDraft(a, 'SPECIALIZED — JOINTS'); db.draft.entries[6]._off = true; },
                             () => [6],               db => !('_off' in db.draft.entries[6])],
  /* Phase 11.1 (JNT-04): the after-session check's three draft actions on the Joints day. */
  ['setJointPain',     (db, a) => { db.draft = fullDraft(a, 'SPECIALIZED — JOINTS'); },
                             () => ['knee','4'],      db => !!db.draft.jointCheck && db.draft.jointCheck.knee === 4],
  ['fillJointZeros',   (db, a) => { db.draft = fullDraft(a, 'SPECIALIZED — JOINTS'); db.draft.jointCheck = { knee:3 }; },
                             () => [],                db => !!db.draft.jointCheck && ['knee','elbow','wrist','back'].every(k => Number.isInteger(db.draft.jointCheck[k])) && db.draft.jointCheck.knee === 3],
  ['setJointBowled',   (db, a) => { db.draft = fullDraft(a, 'SPECIALIZED — JOINTS'); },
                             () => ['1'],             db => !!db.draft.jointCheck && db.draft.jointCheck.bowled === true],
];
{
  const a = loadApp(APP_PATH);
  const failing = [];
  DRAFT_ONLY_MUTATORS.forEach(([name, setup, args, changed]) => {
    const db = populatedDB(a); db.draft = fullDraft(a, 'PUSH 1'); db.updatedAt = 1000;
    /* A setup that throws (a function it calls is missing) names its row instead of ending the run. */
    if(setup){
      try{ setup(db, a); }
      catch(e){ failing.push({ name, reason: 'setup threw: ' + (e && e.message) }); return; }
    }
    a.DB = db;
    const spy = spyPushes(a);
    a.__sandbox.localStorage.removeItem('ppl_tracker_v1');   // a row that stores nothing reads as a mismatch
    const fn = a.__sandbox[name];
    if(typeof fn !== 'function'){ failing.push({ name, reason: 'not a function' }); return; }
    try{ fn.apply(null, args(a.DB)); }
    catch(e){ failing.push({ name, reason: 'threw: ' + (e && e.message) }); return; }
    const stored = a.__stored();
    const why = [];
    if(spy.n !== 0) why.push('pushes: ' + spy.n);
    if(a.DB.updatedAt !== 1000) why.push('updatedAt: ' + a.DB.updatedAt);
    if(!stored || canon(stored.draft) !== canon(a.DB.draft)) why.push('stored draft differs');
    if(!changed(a.DB)) why.push('no visible change');
    if(why.length) failing.push({ name, reason: why.join(', ') });
  });
  ok('DRAFT-05: every draft-only edit is stored on this device with no updatedAt bump and no push',
     failing.length === 0 && DRAFT_ONLY_MUTATORS.length === 31, failing);

  /* Every function the script declares, whose comment-stripped source reads DB.draft and calls bare
     save() (saveLocal() does not match). A new one fails here by name. */
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const pushers = Object.keys(a.__sandbox).filter(k => {
    const f = a.__sandbox[k];
    if(typeof f !== 'function') return false;
    const src = stripComments(Function.prototype.toString.call(f));
    return /\bDB\.draft\b/.test(src) && /(?<![\w.$])save\(\)/.test(src);
  }).sort();
  ok('DRAFT-05: only pickEx, exPick and finishWorkout still push from a draft function',
     canon(pushers) === canon(DRAFT_PUSHERS), pushers);
}
{
  /* Close and reopen: a scripted run of edits, then a fresh boot from the stored blob alone. */
  const a = loadApp(APP_PATH);
  spyPushes(a);
  const d = populatedDB(a); d.draft = null; a.DB = d;
  a.__sandbox.startWorkout('PUSH 1');
  a.setVal(0, 0, 'w', '135');
  a.setVal(0, 0, 'r', '8');
  a.__sandbox.addSet(0);
  a.__sandbox.stairVal('level', '6');
  let reopened = null, threw = null;
  try{ reopened = loadApp(APP_PATH, a.__stored()); }catch(e){ threw = e; }
  const same = !!reopened && !!a.DB.draft && canon(reopened.DB.draft) === canon(a.DB.draft);
  ok('DRAFT-05: closing and reopening the app restores the draft exactly',
     same && a.DB.draft.entries[0].sets[0].r === '8' && a.DB.draft.stairs.level === '6',
     threw ? String(threw) : { before: a.DB.draft && a.DB.draft.entries[0], after: reopened && reopened.DB.draft && reopened.DB.draft.entries[0] });
}
{
  /* A past session reopened for editing: re-saving must still replace the original, so editRef has
     to come back with the draft. */
  const a = loadApp(APP_PATH);
  spyPushes(a);
  const d = populatedDB(a); d.draft = null;
  const idx = d.sessions.findIndex(s => s.id === 's1');
  d.sessions[idx].extras = a.__sandbox.blankExtras('PUSH 1');
  a.DB = d;
  a.__sandbox.editSession(idx);
  let reopened = null, threw = null;
  try{ reopened = loadApp(APP_PATH, a.__stored()); }catch(e){ threw = e; }
  const rd = reopened && reopened.DB.draft;
  ok('DRAFT-05: a draft reopened for editing survives close and reopen with its editRef',
     !!rd && canon(rd) === canon(a.DB.draft) && rd.editRef === 's1',
     threw ? String(threw) : { editRef: rd && rd.editRef, same: !!rd && canon(rd) === canon(a.DB.draft) });
}
{
  /* CLAUDE.md is where the next agent learns this rule. It must keep naming the two helpers the
     tripwire and the allowlist enforce, and they must still exist. Names only, never the wording. */
  const claudeMdPath = APP_PATH.replace(/index\.html$/, 'CLAUDE.md');
  const claudeMd = fs.existsSync(claudeMdPath) ? fs.readFileSync(claudeMdPath, 'utf8') : '';
  const named = ['keepLocalDraft', 'stripDraft'].map(n => ({ n, inDoc: claudeMd.includes(n), isFn: typeof app[n] === 'function' }));
  ok('DRAFT rule: CLAUDE.md names the helpers the tests enforce, and both exist in index.html',
     named.every(x => x.inDoc && x.isFn), named);
}
asyncBlock('DRAFT a brand-new exercise picked mid-workout', async () => {
  const a = loadApp(APP_PATH);
  const spy = spyPushes(a);
  try{
    const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); d.updatedAt = 1000; a.DB = d;
    const hasZercher = rows => (rows || []).some(r => r && r.name === 'Zercher carry');
    a.__sandbox.pickEx(0, { value: 'Zercher carry' });
    const local = { row: hasZercher(a.DB.exercises), pushes: spy.n, updatedAt: a.DB.updatedAt };
    /* The cloud is OLDER than the frozen clock. Since Phase 9 the registry merges per row
       (mergeExercises), so the new row reaches the written blob by the union, whichever side is newer. */
    const remote = populatedDB(a); remote.updatedAt = 1000;
    const cloud = fakeCloud(a, remote, { signedIn: true });
    await a.pushNow(true);
    const last = cloud.writes.length ? JSON.parse(cloud.writes[cloud.writes.length - 1].blob) : null;
    ok('DRAFT-05: picking a brand-new exercise mid-workout still pushes the new registry row',
       local.row && local.pushes === 1 && local.updatedAt !== 1000
         && !!last && hasZercher(last.exercises) && !('draft' in last),
       Object.assign(local, { writes: cloud.writes.length, written: !!last && hasZercher(last.exercises),
         draftKey: !!last && ('draft' in last), status: a.SYNC.status }));
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});
asyncBlock('DRAFT a draft through a sync adoption and a reopen', async () => {
  const a = loadApp(APP_PATH);
  spyPushes(a);
  try{
    const local = populatedDB(a);
    local.draft = fullDraft(a, 'PUSH 1');
    local.draft.entries[0].sets[0] = { w: '135', r: '8', skipped: false };
    local.updatedAt = 1000;
    a.DB = local; a.saveLocal();
    const before = canon(a.DB.draft);
    const cloud = fakeCloud(a, null, { signedIn: true });
    a.startLiveSync();
    /* A newer cloud doc from a device still on the old build: its own sessions, and its draft. */
    const tick = populatedDB(a);
    tick.sessions = tick.sessions.map(s => Object.assign({}, s, { id: 'cloud-' + s.id }));
    tick.draft = draftFor(a, 'LEGS 1'); tick.updatedAt = 9000;
    cloud.fire(tick);
    let reopened = null, threw = null;
    try{ reopened = loadApp(APP_PATH, a.__stored()); }catch(e){ threw = e; }
    const rd = reopened && reopened.DB.draft;
    const cloudSessions = !!reopened && reopened.DB.sessions.some(s => String(s.id).startsWith('cloud-'));
    ok('DRAFT-05: a draft survives a sync adoption and then a reopen',
       !!rd && canon(rd) === before && canon(a.DB.draft) === before && cloudSessions,
       threw ? String(threw) : { draft: rd && rd.workout, same: !!rd && canon(rd) === before, cloudSessions });
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});

/* The escaping convention, checked on the one string in the seed that is trying to break out. */
{
  const appEl = uiFull.__sandbox.document.getElementById('app');
  appEl.innerHTML = ''; uiFull.go('today');
  const everyScreen = SCREENS.map(([, tab, sub]) => { appEl.innerHTML=''; uiFull.go(tab); if(sub) uiFull.setSub(sub); return appEl.innerHTML; }).join('');
  ok('a user string never reaches the page as live markup', !/<script>/i.test(everyScreen));
}

console.log('\n── export for Claude (EXP-01…EXP-08) ──');
/* mdCells splits one rendered table line the way a GFM parser does: a backslash consumes itself and
   the next character into the current cell, and an unconsumed `|` ends a cell. The blank text before
   the first pipe and after the last one is dropped. Escapes are kept raw (not decoded), since the
   point is to count cells and read exact text, not to re-render Markdown. */
function mdCells(line){
  const cells = [];
  let cur = '';
  for(let i=0;i<line.length;i++){
    const ch = line[i];
    if(ch==='\\' && i+1<line.length){ cur += ch+line[i+1]; i++; }
    else if(ch==='|'){ cells.push(cur); cur=''; }
    else cur += ch;
  }
  cells.push(cur);
  if(cells.length && cells[0].trim()==='') cells.shift();
  if(cells.length && cells[cells.length-1].trim()==='') cells.pop();
  return cells.map(c=>c.trim());
}
/* mdSections maps each "## " heading to { empty, header, rows }, reading the block that follows it
   exactly the way buildMarkdownExport() writes it: one blank line, then either "No entries" or a
   header line, a delimiter line, and one line per row, up to the next blank line. */
function mdSections(md){
  const lines = md.split('\n');
  const sections = {};
  let i = 0;
  while(i < lines.length){
    if(lines[i].startsWith('## ')){
      const heading = lines[i].slice(3).trim();
      let j = i+1;
      while(j < lines.length && lines[j].trim()==='') j++;
      if(j < lines.length && lines[j].trim()==='No entries'){
        sections[heading] = { empty:true, header:null, rows:[] };
        i = j+1; continue;
      }
      const header = mdCells(lines[j]);
      let k = j+2; // skip the header line and the delimiter line
      const rows = [];
      while(k < lines.length && lines[k].trim()!==''){ rows.push(mdCells(lines[k])); k++; }
      sections[heading] = { empty:false, header, rows };
      i = k; continue;
    }
    i++;
  }
  return sections;
}
const EXPORTER_FNS = ['mdEscape','mdCell','mdHeader','exportRows','buildMarkdownExport','exportMarkdown','downloadMarkdown','exportShareFailed'];

const X = loadApp(APP_PATH);
X.DB = populatedDB(X);
const xClicks = [];
X.__sandbox.document.createElement = () => {
  const node = { href:'', download:'', click(){ xClicks.push({ href: node.href, download: node.download }); } };
  return node;
};
const xBlobs = [];
X.__sandbox.Blob = function(parts, opts){ this.parts = parts; this.type = opts && opts.type; xBlobs.push(this); };

{
  const html = X.viewData();
  const jsonIdx = html.indexOf('Export backup (.json)');
  const claudeIdx = html.indexOf('Export for Claude (.md)');
  const importIdx = html.indexOf('Import backup');
  const jsonBtnEnd = jsonIdx >= 0 ? html.indexOf('</button>', jsonIdx) : -1;
  // Between the JSON button's close and the Claude button's own text sits exactly one <button — the
  // Claude button's own opening tag. A second one would mean another button sits in between.
  const between = jsonBtnEnd >= 0 && claudeIdx >= 0 ? html.slice(jsonBtnEnd, claudeIdx) : '';
  const buttonTagsBetween = (between.match(/<button/g) || []).length;
  /* Exactly one Settings control runs exportMarkdown, whatever the markup calls it (Phase 5 moved
     the call from an inline handler to a delegated action, Pitfall 8). */
  const xActions = X.ACTIONS || {};
  const exportControls = controlsIn(html).filter(c => {
    const own = Object.prototype.hasOwnProperty.call(xActions, c.data.action) && xActions[c.data.action];
    return !!own && typeof own.click === 'function' && Function.prototype.toString.call(own.click).includes('exportMarkdown(');
  }).length;
  ok('export: Settings shows Export for Claude (.md) directly below Export backup (.json) (D-02)',
     jsonIdx >= 0 && claudeIdx > jsonIdx && importIdx > claudeIdx && buttonTagsBetween === 1 && exportControls === 1,
     { jsonIdx, claudeIdx, importIdx, buttonTagsBetween, exportControls });
}

let exportResult;
{
  const before = xClicks.length;
  exportResult = X.exportMarkdown();
  const newClicks = xClicks.slice(before);
  const blob = xBlobs[xBlobs.length-1];
  ok('export: tapping it downloads ppl-export-2026-08-07.md as text/markdown (D-03/EXP-01)',
     exportResult==='download' && newClicks.length===1 && newClicks[0].download==='ppl-export-2026-08-07.md' && !!blob && blob.type==='text/markdown',
     { exportResult, newClicks, blobType: blob && blob.type });
}

{
  const blob = xBlobs[xBlobs.length-1];
  const downloadedText = blob && blob.parts && blob.parts[0];
  ok('export: the downloaded text is exactly buildMarkdownExport()', downloadedText === X.buildMarkdownExport(),
     downloadedText && downloadedText.slice(0, 80));
}

{
  const text = X.buildMarkdownExport();
  ok('export: the file opens with its title and a Generated timestamp',
     text.startsWith('# PPL Tracker export\n') && text.indexOf('\n- Generated: 2026-08-07T17:00:00.000Z\n') >= 0,
     text.slice(0, 120));
}

{
  const sections = mdSections(X.buildMarkdownExport());
  const workouts = sections['Workouts'];
  ok('export: Workouts header reads date | workout | exercise | set | weight (lb) | reps (D-08/D-10)',
     !!workouts && JSON.stringify(workouts.header) === JSON.stringify(['date','workout','exercise','set','weight (lb)','reps']),
     workouts && workouts.header);

  const cardio = sections['Cardio'];
  ok('export: Cardio header reads date | type | minutes | distance (km) | note (D-08)',
     !!cardio && JSON.stringify(cardio.header) === JSON.stringify(['date','type','minutes','distance (km)','note']),
     cardio && cardio.header);

  const weighins = sections['Weigh-ins'];
  const wRow = weighins && weighins.rows.find(r=>r[0]===dayOff(-9));
  ok('export: a live weigh-in reaches Weigh-ins through liveOf (EXP-04)',
     !!wRow && wRow[1]==='196.4', wRow);

  ok('export: the soft-deleted LEGS 2 session is absent (EXP-04)',
     !!workouts && !workouts.rows.some(r=>r[1]==='LEGS 2'), workouts && workouts.rows);

  const badRows = [];
  Object.keys(sections).forEach(label=>{
    const sec = sections[label];
    if(sec.empty) return;
    sec.rows.forEach((r,i)=>{ if(r.length !== sec.header.length) badRows.push(label+':'+i); });
  });
  ok('export: every table row has its header\'s cell count, even with the hostile idea text (EXP-07)',
     badRows.length===0, badRows);
}

{
  const before = xClicks.length;
  X.exportData();
  const newClicks = xClicks.slice(before);
  ok('export: the JSON backup still downloads ppl-backup-2026-08-07.json and records lastBackupAt (EXP-01)',
     newClicks.length===1 && newClicks[0].download==='ppl-backup-2026-08-07.json' && typeof X.DB.lastBackupAt==='number',
     { newClicks, lastBackupAt: X.DB.lastBackupAt });
}

/* Task 2 (EXP-02): a probe list and a probe map declared by source transform (the SLEEP-05 `probe`
   instance) each export their own section with no exporter edit. Set probe.DB explicitly so this
   proof does not depend on whatever the SLEEP-05 block last left it as. */
{
  probe.DB = Object.assign(probe.blank(), {
    probeList: [
      { id:'p1', date:'2026-08-01', value:1, mtime:1 },
      { id:'p2', date:'2026-08-02', value:2, mtime:1, deletedAt:5 },
    ],
    probeMap: { '2026-08-03': { a:true } },
  });
  const sections = mdSections(probe.buildMarkdownExport());
  const list = sections['Probe list'];
  const map = sections['Probe map'];
  ok('export: a probe collection declared in one line exports its own section with no exporter edit (EXP-02)',
     !!list && !list.empty && list.rows.length === 1 && JSON.stringify(list.rows[0]) === JSON.stringify(['2026-08-01','1']),
     list);
  ok('export: the probe\'s mass column is labelled from DB.unit and its deleted row is absent (EXP-02/EXP-04)',
     !!list && JSON.stringify(list.header) === JSON.stringify(['date','value (lb)']) && !list.rows.some(r=>r[0]==='2026-08-02'),
     list);
  ok('export: a probe map exports its own section (EXP-02)',
     !!map && !map.empty && map.rows.length === 1 && map.rows[0][0] === '2026-08-03',
     map);

  const headings = Object.keys(sections);
  const expectedOrder = Object.keys(probe.COLLECTIONS).map(n=>probe.COLLECTIONS[n].label);
  ok('export: sections follow COLLECTIONS order (D-12)',
     JSON.stringify(headings) === JSON.stringify(expectedOrder) && headings[0]==='Probe list' && headings[1]==='Probe map',
     headings);
}

{
  const fresh = loadApp(APP_PATH);
  fresh.DB = fresh.blank();
  let threw = null, text;
  try { text = fresh.buildMarkdownExport(); } catch(e){ threw = e; }
  const sections = threw ? {} : mdSections(text);
  const headings = Object.keys(sections);
  ok('export: a fresh install exports every section as No entries (D-06)',
     !threw && headings.length === Object.keys(app.COLLECTIONS).length && headings.every(h=>sections[h].empty),
     { threw: threw && threw.message, count: headings.length });
}

{
  const sections = mdSections(X.buildMarkdownExport());
  const mobility = sections['Mobility'];
  const lawn = sections['Lawn'];
  ok('export: Mobility and Lawn share dayFlagRows but export as two sections (EXP-02 adjacency)',
     !!mobility && !!lawn && mobility.rows.length === 1 && lawn.rows.length === 2,
     { mobility, lawn });
}

{
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const collectionNames = Object.keys(app.COLLECTIONS);
  const liveWrappers = ['liveSessions','liveWeights','livePetWeights','liveCardio','liveIdeas','liveTodos','liveHobbyLog'];
  const bad = [];
  EXPORTER_FNS.forEach(name=>{
    const src = stripComments(app[name].toString());
    collectionNames.forEach(cn=>{ if(new RegExp('\\b'+cn+'\\b').test(src)) bad.push(name+':'+cn); });
    liveWrappers.forEach(w=>{ if(src.indexOf(w)>=0) bad.push(name+':'+w); });
    if(/['"]lb['"]/.test(src)) bad.push(name+':lb');
    if(/['"]kg['"]/.test(src)) bad.push(name+':kg');
    if(/['"]km['"]/.test(src)) bad.push(name+':km');
    if(/\bfmtDate\b/.test(src)) bad.push(name+':fmtDate');
    if(/\bkmToDisp\b/.test(src)) bad.push(name+':kmToDisp');
    if(/\besc\(/.test(src)) bad.push(name+':esc(');
  });
  ok('export: no exporter function names a collection, a unit, a live wrapper, fmtDate, kmToDisp or esc (EXP-02)',
     bad.length === 0, bad);
}

{
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const forbidden = ['save(','saveLocal(','touch(','lastBackupAt','backupSnoozeAt','fetch(','firebase','pushNow','runTransaction'];
  const bad = [];
  EXPORTER_FNS.forEach(name=>{
    const src = stripComments(app[name].toString());
    forbidden.forEach(tok=>{ if(src.indexOf(tok)>=0) bad.push(name+':'+tok); });
  });
  ok('export: no exporter function persists, touches backup bookkeeping or reaches the network',
     bad.length === 0, bad);
}

{
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  ok('export: exportRows reads lists through liveOf (EXP-04)',
     stripComments(app.exportRows.toString()).indexOf('liveOf(') >= 0);
}

/* Task 1 (D-04/D-05/EXP-03): the skipped-day row, the mobility/lawn bookkeeping filter, and the
   workout-flattening edges. Each fixture below is its own loadApp(APP_PATH) instance so a session
   shape mistake in one test can't bleed into another. */
{
  const sections = mdSections(X.buildMarkdownExport());
  const workouts = sections['Workouts'];
  const skippedRow = workouts && workouts.rows.find(r=>r[1]==='PULL 1' && r[0]===dayOff(-5));
  ok('export: a skipped workout day is one Workouts row (D-04)',
     !!skippedRow && JSON.stringify(skippedRow) === JSON.stringify([dayOff(-5),'PULL 1','(skipped)','—','—','—']) &&
     !workouts.rows.some(r=>r.some(c=>c==='slept in')),
     workouts && workouts.rows);

  const mobility = sections['Mobility'];
  const lawn = sections['Lawn'];
  ok('export: Mobility and Lawn export date + item only (D-05)',
     !!mobility && JSON.stringify(mobility.header) === JSON.stringify(['date','stretch']) &&
     !!lawn && JSON.stringify(lawn.header) === JSON.stringify(['date','task']) && lawn.rows.length === 2,
     { mobilityHeader: mobility && mobility.header, lawnHeader: lawn && lawn.header, lawnRows: lawn && lawn.rows });
}

{
  const a2 = loadApp(APP_PATH);
  a2.DB = Object.assign(a2.blank(), {
    sessions: [ { id:'e1', date:'2026-08-01', workout:'PUSH 1', endedAt:1, entries:[
      { name:'Exercise A', sets:[{w:'135',r:'8'},{w:'135',r:'8'}] },
    ], extras:{} } ],
  });
  const workouts = mdSections(a2.buildMarkdownExport())['Workouts'];
  ok('export: sets number from 1 within an exercise (EXP-03 boundary)',
     !!workouts && workouts.rows.length===2 && workouts.rows[0][3]==='1' && workouts.rows[1][3]==='2',
     workouts && workouts.rows);
  ok('export: two identical sets stay two rows (EXP-03 adjacency)',
     !!workouts && workouts.rows.length===2, workouts && workouts.rows);
}

{
  const a3 = loadApp(APP_PATH);
  a3.DB = Object.assign(a3.blank(), {
    sessions: [ { id:'e2', date:'2026-08-01', workout:'PUSH 1', endedAt:1, entries:[], extras:{} } ],
  });
  const workouts = mdSections(a3.buildMarkdownExport())['Workouts'];
  ok('export: a live session with no sets contributes no rows (EXP-03 boundary)',
     !!workouts && workouts.empty === true, workouts);
}

{
  const a4 = loadApp(APP_PATH);
  a4.DB = Object.assign(a4.blank(), {
    sessions: [ { id:'e3', date:'2026-08-01', workout:'PUSH 1', endedAt:1, entries:[
      { name:'Exercise A', sets:[{w:187.5,r:5},{w:'0',r:'12'},{w:'',r:''}] },
    ], extras:{} } ],
  });
  const rows = mdSections(a4.buildMarkdownExport())['Workouts'].rows;
  ok('export: weight and reps are written exactly as stored (EXP-03 precision)',
     rows[0][4]==='187.5' && rows[0][5]==='5' && rows[1][4]==='0' && rows[1][5]==='12',
     rows);
  ok('export: an unfilled set writes — for weight and reps (EXP-03 empty/D-09)',
     rows[2][4]==='—' && rows[2][5]==='—', rows);
}

/* WR-01 / T-02-11: a hand-edited backup can leave null or a non-object inside sets. Before the guard
   in sessionRows' addItem, set.w threw out of buildMarkdownExport and killed every section's export,
   not just the bad row. The bad set is dropped, its neighbours keep their original set numbers, and
   the other collections still export. */
{
  const aNull = loadApp(APP_PATH);
  aNull.DB = Object.assign(aNull.blank(), {
    sessions: [ { id:'e5', date:'2026-08-01', workout:'PUSH 1', endedAt:1, entries:[
      { name:'A', sets:[{w:'1',r:'1'}, null, 'nonsense', {w:'3',r:'3'}] },
    ], extras:{} } ],
    ideas: [ { id:'i9', date:'2026-08-02', text:'still here' } ],
  });
  let md = null, threw = null;
  try { md = aNull.buildMarkdownExport(); } catch(e){ threw = String(e && e.message); }
  const sections = md === null ? {} : mdSections(md);
  const workouts = sections['Workouts'];
  ok('export: a malformed set is dropped instead of aborting the export (WR-01/T-02-11)',
     threw === null && !!workouts &&
     JSON.stringify(workouts.rows.map(r=>r[3]+':'+r[4])) === JSON.stringify(['1:1','4:3']),
     { threw, rows: workouts && workouts.rows });
  ok('export: one malformed set does not take the other collections down with it (WR-01/T-02-11)',
     threw === null && !!sections['Ideas'] && sections['Ideas'].rows.length === 1,
     { threw, ideas: sections['Ideas'] });
}

{
  const a5 = loadApp(APP_PATH);
  a5.DB = Object.assign(a5.blank(), {
    sessions: [ { id:'e4', date:'2026-08-01', workout:'PUSH 1', endedAt:1,
      entries:[
        { name:'A', sets:[{w:'1',r:'1'},{w:'2',r:'2'}] },
        { name:'B', sets:[{w:'3',r:'3'}] },
      ],
      extras:{ forearms: { name:'C', sets:[{w:'4',r:'4'}] } },
    } ],
  });
  const rows = mdSections(a5.buildMarkdownExport())['Workouts'].rows;
  ok('export: rows keep entries-then-extras order, sets ascending (EXP-03 ordering)',
     JSON.stringify(rows.map(r=>r[2]+r[3])) === JSON.stringify(['A1','A2','B1','C1']),
     rows);
}

/* Task 2 (D-11/D-09/D-07): oldest-first stable order, cardio's zero-as-missing rule, and proof that
   deleted rows, internal ids and non-registry data never reach the file. */
{
  const a1 = loadApp(APP_PATH);
  a1.DB = Object.assign(a1.blank(), {
    ideas: [
      { id:'i3', date:'2026-08-05', text:'third' },
      { id:'i2', date:'2026-08-03', text:'second' },
      { id:'i1', date:'2026-08-01', text:'first' },
    ],
  });
  const ideasRows = mdSections(a1.buildMarkdownExport())['Ideas'].rows;
  ok('export: rows run oldest first (D-11)',
     JSON.stringify(ideasRows.map(r=>r[0])) === JSON.stringify(['2026-08-01','2026-08-03','2026-08-05']),
     ideasRows);
}

{
  const a2 = loadApp(APP_PATH);
  a2.DB = Object.assign(a2.blank(), {
    sessions: [
      { id:'p1', date:'2026-08-01', workout:'PUSH 1', endedAt:1, entries:[{name:'A', sets:[{w:'1',r:'1'}]}], extras:{} },
      { id:'p2', date:'2026-08-01', workout:'PULL 1', endedAt:2, entries:[{name:'B', sets:[{w:'2',r:'2'}]}], extras:{} },
    ],
  });
  const wRows = mdSections(a2.buildMarkdownExport())['Workouts'].rows;
  ok('export: equal dates keep stored order — sessions (D-11 stable)',
     wRows.length===2 && wRows[0][1]==='PUSH 1' && wRows[1][1]==='PULL 1', wRows);
}

{
  const a3 = loadApp(APP_PATH);
  a3.DB = Object.assign(a3.blank(), {
    ideas: [ { id:'x', date:'2026-08-01', text:'x' }, { id:'y', date:'2026-08-01', text:'y' } ],
  });
  const iRows = mdSections(a3.buildMarkdownExport())['Ideas'].rows;
  ok('export: equal dates keep stored order — ideas (D-11 stable)',
     iRows[0][1]==='x' && iRows[1][1]==='y', iRows);
}

{
  const a4 = loadApp(APP_PATH);
  a4.DB = Object.assign(a4.blank(), { journal: { '2026-08-05':'b', '2026-08-01':'a' } });
  const jRows = mdSections(a4.buildMarkdownExport())['Journal'].rows;
  ok('export: map days run oldest first (D-11)',
     jRows.map(r=>r[0]).join(',') === '2026-08-01,2026-08-05', jRows);
}

{
  const a5 = loadApp(APP_PATH);
  a5.DB = Object.assign(a5.blank(), {
    ideas: [ { id:'nodate', text:'no date idea' }, { id:'dated', date:'2026-08-01', text:'dated' } ],
  });
  const iRows = mdSections(a5.buildMarkdownExport())['Ideas'].rows;
  ok('export: a row with no date sorts first and writes — (D-11/D-09)',
     iRows[0][0]==='—' && iRows[1][0]==='2026-08-01', iRows);
}

{
  const a6 = loadApp(APP_PATH);
  a6.DB = Object.assign(a6.blank(), {
    weights: [ { date:'2026-08-01', value:190, deletedAt:5, mtime:5 }, { date:'2026-08-01', value:191 } ],
  });
  const wRows = mdSections(a6.buildMarkdownExport())['Weigh-ins'].rows;
  ok('export: a deleted row sharing a date with a live row leaves only the live row (EXP-04 adjacency)',
     wRows.length===1 && JSON.stringify(wRows[0]) === JSON.stringify(['2026-08-01','191']),
     wRows);
}

{
  const sleepBefore = mdSections(X.buildMarkdownExport())['Sleep'];
  X.softDelete(X.DB.sleep, s=>s.id==='sl1');
  const sleepAfter = mdSections(X.buildMarkdownExport())['Sleep'];
  ok('export: deleting a row and exporting again drops it (EXP-04)',
     !!sleepBefore && !sleepBefore.empty && sleepBefore.rows.length===1 &&
     !!sleepAfter && sleepAfter.empty === true,
     { sleepBefore, sleepAfter });
}

{
  const a7 = loadApp(APP_PATH);
  a7.DB = a7.blank();
  delete a7.DB.cardio;
  a7.DB.journal = 'x';
  a7.DB.lawnLog = null;
  let threw = null, sections = {};
  try { sections = mdSections(a7.buildMarkdownExport()); } catch(e){ threw = e; }
  ok('export: a missing list and a non-object or null map export No entries (EXP-04 empty)',
     !threw && !!sections['Cardio'] && sections['Cardio'].empty && !!sections['Journal'] && sections['Journal'].empty && !!sections['Lawn'] && sections['Lawn'].empty,
     { threw: threw && threw.message, sections });
}

{
  const a8 = loadApp(APP_PATH);
  const d = populatedDB(a8);
  d.cardio = [ { id:'c9', date:dayOff(-2), type:'Walk', minutes:20, distanceKm:1.5, note:'n', source:'manual', mtime:1 } ];
  a8.DB = d;
  const text = a8.buildMarkdownExport();
  const sections = mdSections(text);
  const badHeaderCell = Object.keys(sections).some(h => !sections[h].empty && sections[h].header.some(c=>['id','mtime','deletedAt','source'].includes(c)));
  const badRowCell = Object.keys(sections).some(h => !sections[h].empty && sections[h].rows.some(r=>r.some(c=>['s1','c9','i1','sl1'].includes(c))));
  ok('export: no id, mtime, deletedAt or source column or value leaks (EXP-05)',
     !badHeaderCell && !badRowCell && text.indexOf('deletedAt')<0 && text.indexOf('mtime')<0,
     { badHeaderCell, badRowCell });
}

{
  const a9 = loadApp(APP_PATH);
  const d = populatedDB(a9);
  d.petName = 'Rover-Unique-Pet';
  d.lawn = { lat:44.9412, lon:-93.3611, label:'Home-Label-Unique' };
  d.exercises = [ { id:'x1', name:'Unique Registry Lift' } ];
  d.draft = draftFor(a9, 'PUSH 1');
  d.draft.sessionNote = 'Draft-Note-Unique';
  a9.DB = d;
  const text = a9.buildMarkdownExport();
  const markers = ['Rover-Unique-Pet','44.9412','-93.3611','Home-Label-Unique','Unique Registry Lift','Draft-Note-Unique','🧊 Clean out the fridge'];
  const found = markers.filter(m=>text.indexOf(m)>=0);
  ok('export: nothing outside COLLECTIONS is exported (D-07)', found.length===0, found);
}

{
  const a10 = loadApp(APP_PATH);
  a10.DB = Object.assign(a10.blank(), {
    cardio: [
      { id:'c2', date:'2026-08-02', type:'Longboard', minutes:30, distanceKm:0, note:'' },
      { id:'c3', date:'2026-08-03', type:'Walk', minutes:0, distanceKm:3.2, note:'x' },
    ],
  });
  const rows = mdSections(a10.buildMarkdownExport())['Cardio'].rows;
  ok('export: cardio\'s blank minutes or distance writes — (D-09)',
     JSON.stringify(rows[0]) === JSON.stringify(['2026-08-02','Longboard','30','—','—']) &&
     JSON.stringify(rows[1]) === JSON.stringify(['2026-08-03','Walk','—','3.2','x']),
     rows);
}

{
  const a11 = loadApp(APP_PATH);
  a11.DB = Object.assign(a11.blank(), {
    sessions: [ { id:'z1', date:'2026-08-01', workout:'PUSH 1', endedAt:1, entries:[{name:'A', sets:[{w:0,r:10}]}], extras:{} } ],
  });
  const rows = mdSections(a11.buildMarkdownExport())['Workouts'].rows;
  ok('export: a column without zeroIsMissing still writes a real 0',
     rows[0][4]==='0', rows);
}

/* Plan 02-03 Task 1 (D-13/EXP-08): the header block — what the file is, when it was generated, the
   date range across sections, and a row count per section — plus the EXP-06/EXP-07 battery that
   pins the unit/ISO-date/escaping guarantees plan 02-01 already shipped. */
{
  const text = X.buildMarkdownExport();
  ok('export: the header says what the file is and when it was generated (EXP-08/D-13)',
     text.startsWith('# PPL Tracker export\n') &&
     text.indexOf('\nLogged data from PPL Tracker') >= 0 &&
     text.indexOf('\n- Generated: 2026-08-07T17:00:00.000Z\n') >= 0,
     text.slice(0, 200));

  ok('export: the header states the date range across sections (EXP-08/D-13)',
     text.indexOf('\n- Date range: 2026-07-08 to 2026-08-07\n') >= 0,
     text.split('\n').find(l=>l.startsWith('- Date range:')));
}

{
  const text = X.buildMarkdownExport();
  const headerLine = text.split('\n').find(l=>l.startsWith('- Rows per section: '));
  const entries = headerLine ? headerLine.slice('- Rows per section: '.length).split(' · ') : [];
  const labels = entries.map(e=>e.slice(0, e.lastIndexOf(': ')));
  const expectedLabels = Object.keys(X.COLLECTIONS).map(n=>X.COLLECTIONS[n].label);
  const formatOk = entries.every(e=>/: (\d+ rows?|0 entries)$/.test(e));
  ok('export: the header lists every section\'s row count in COLLECTIONS order (D-13)',
     !!headerLine && JSON.stringify(labels) === JSON.stringify(expectedLabels) && formatOk,
     { headerLine, labels });

  const sections = mdSections(text);
  const mismatches = [];
  entries.forEach(e=>{
    const idx = e.lastIndexOf(': ');
    const label = e.slice(0, idx);
    const countStr = e.slice(idx+2);
    const sec = sections[label];
    const actual = !sec || sec.empty ? 0 : sec.rows.length;
    const expectedCount = countStr === '0 entries' ? 0 : parseInt(countStr, 10);
    if(expectedCount !== actual) mismatches.push(label);
  });
  ok('export: every header count equals its table\'s rows (EXP-08)', mismatches.length===0, mismatches);
}

{
  const a16 = loadApp(APP_PATH);
  a16.DB = Object.assign(a16.blank(), { weights: [ { date:'2026-08-01', value:190 } ] });
  const text = a16.buildMarkdownExport();
  const headerLine = text.split('\n').find(l=>l.startsWith('- Rows per section: '));
  const otherLabels = Object.keys(a16.COLLECTIONS).filter(n=>n!=='weights').map(n=>a16.COLLECTIONS[n].label);
  const allOthersZero = otherLabels.every(label => headerLine.indexOf(label + ': 0 entries') >= 0);
  ok('export: one dated row gives a D to D range (EXP-08 adjacency)',
     text.indexOf('\n- Date range: 2026-08-01 to 2026-08-01\n') >= 0 &&
     headerLine.indexOf('Weigh-ins: 1 row') >= 0 && allOthersZero,
     headerLine);
}

{
  const a17 = loadApp(APP_PATH);
  a17.DB = a17.blank();
  const text = a17.buildMarkdownExport();
  const headerLine = text.split('\n').find(l=>l.startsWith('- Rows per section: '));
  const allZero = Object.keys(a17.COLLECTIONS).every(n=>headerLine.indexOf(a17.COLLECTIONS[n].label + ': 0 entries') >= 0);
  ok('export: an empty export says no dated entries and 0 entries everywhere (EXP-08 empty)',
     text.indexOf('\n- Date range: no dated entries\n') >= 0 && allZero,
     headerLine);
}

{
  const a18 = loadApp(APP_PATH);
  a18.DB = Object.assign(a18.blank(), { weights: [ { date:'Aug 1', value:1 }, { date:'2026-08-02', value:2 } ] });
  const text = a18.buildMarkdownExport();
  const headerLine = text.split('\n').find(l=>l.startsWith('- Rows per section: '));
  const rows = mdSections(text)['Weigh-ins'].rows;
  ok('export: a malformed date is exported but does not stretch the range (EXP-08 ordering)',
     text.indexOf('\n- Date range: 2026-08-02 to 2026-08-02\n') >= 0 &&
     headerLine.indexOf('Weigh-ins: 2 rows') >= 0 &&
     rows.length===2 && rows.some(r=>r[0]==='Aug 1'),
     { headerLine, rows });
}

{
  const weightLabels = ['Workouts','Weigh-ins','Pet weigh-ins'];
  X.DB.unit = 'lb';
  const secLb = mdSections(X.buildMarkdownExport());
  X.DB.unit = 'kg';
  const secKg = mdSections(X.buildMarkdownExport());
  X.DB.unit = 'lb'; // restore, so every test below and after keeps assuming the default unit
  const lbOk = weightLabels.every(l => secLb[l].header.includes('weight (lb)'));
  const kgOk = weightLabels.every(l => secKg[l].header.includes('weight (kg)'));
  const noCellSuffix = secLb['Weigh-ins'].rows.concat(secKg['Weigh-ins'].rows).every(r => !/\b(lb|kg)$/.test(r[1]));
  ok('export: weight headers follow DB.unit, lb then kg (EXP-06)',
     lbOk && kgOk && noCellSuffix,
     { lbHeaders: weightLabels.map(l=>secLb[l].header), kgHeaders: weightLabels.map(l=>secKg[l].header) });

  ok('export: distance stays km whatever DB.unit is (EXP-06)',
     secLb['Cardio'].header.includes('distance (km)') && secKg['Cardio'].header.includes('distance (km)'),
     { lb: secLb['Cardio'].header, kg: secKg['Cardio'].header });
}

{
  /* A fresh instance, not X: by this point in the file X's Sleep collection has been emptied by
     the earlier EXP-04 softDelete test, so re-seeding here (rather than reusing X) is what lets
     every one of the six required sections still carry a live, dated row. */
  const isoCheck = loadApp(APP_PATH);
  isoCheck.DB = populatedDB(isoCheck);
  const text = isoCheck.buildMarkdownExport();
  const sections = mdSections(text);
  const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
  const isoSeen = {};
  const bad = [];
  Object.keys(sections).forEach(label=>{
    const sec = sections[label];
    if(sec.empty) return;
    sec.rows.forEach(r=>{
      const cell = r[0];
      if(ISO_RE.test(cell)) isoSeen[label] = true;
      else if(cell !== '—') bad.push(label);
    });
  });
  const requiredLabels = ['Workouts','Weigh-ins','Cardio','Todos','Journal','Sleep'];
  const allHaveIso = requiredLabels.every(l=>isoSeen[l]);
  const noFmtDate = text.indexOf(isoCheck.fmtDate(dayOff(-9))) < 0;
  ok('export: dates are ISO, never display-formatted (EXP-06)',
     bad.length===0 && allHaveIso && noFmtDate, { bad, isoSeen, noFmtDate });
}

{
  const a19 = loadApp(APP_PATH);
  a19.DB = Object.assign(a19.blank(), {
    ideas: [
      { id:'e1', date:'2026-08-01', text:'line one\nline two | with pipe' },
      { id:'e2', date:'2026-08-02', text:'a\\|b' },
      { id:'e3', date:'2026-08-03', text:'ends with a backslash \\' },
      { id:'e4', date:'2026-08-04', text:'CRLF\r\nCR\rLF\nLS PS end' },
      { id:'e5', date:'2026-08-05', text:'  two\n\n  blank lines  ' },
      { id:'e6', date:'2026-08-06', text:'   ' },
      { id:'e7', date:'2026-08-07', text:'|edge pipes|' },
    ],
  });
  const ideasRows = mdSections(a19.buildMarkdownExport())['Ideas'].rows;
  const cellFor = date => { const r = ideasRows.find(r=>r[0]===date); return r && r[1]; };
  const expected = {
    '2026-08-01': 'line one<br>line two \\| with pipe',
    '2026-08-02': 'a\\\\\\|b',
    '2026-08-03': 'ends with a backslash \\',
    '2026-08-04': 'CRLF<br>CR<br>LF<br>LS<br>PS<br>end',
    '2026-08-05': 'two<br>blank lines',
    '2026-08-06': '—',
    '2026-08-07': '\\|edge pipes\\|',
  };
  const mismatches = Object.keys(expected).filter(d => cellFor(d) !== expected[d]);
  ok('export: pipes, backslashes and line breaks never change a row\'s width (EXP-07)',
     mismatches.length===0 && ideasRows.every(r=>r.length===3),
     { mismatches, cells: Object.keys(expected).map(d=>({ d, got: cellFor(d) })) });

  ok('export: CRLF, CR, LF, U+2028 and U+2029 become <br> (EXP-07)',
     cellFor('2026-08-04') === 'CRLF<br>CR<br>LF<br>LS<br>PS<br>end', cellFor('2026-08-04'));
}

{
  const a20 = loadApp(APP_PATH);
  a20.DB = Object.assign(a20.blank(), {
    ideas: [
      { id:'f1', date:'2026-08-01', text:'  padded text  ' },
      { id:'f2', date:'2026-08-02', text:'' },
      { id:'f3', date:'2026-08-03', text:null },
      { id:'f4', date:'2026-08-04', text:undefined },
      { id:'f5', date:'2026-08-05', text:'   ' },
    ],
  });
  const rows = mdSections(a20.buildMarkdownExport())['Ideas'].rows;
  const cellFor = date => { const r = rows.find(r=>r[0]===date); return r && r[1]; };
  ok('export: cells are trimmed and whitespace-only is — (EXP-07 empty)',
     cellFor('2026-08-01')==='padded text' && cellFor('2026-08-02')==='—' &&
     cellFor('2026-08-03')==='—' && cellFor('2026-08-04')==='—' && cellFor('2026-08-05')==='—',
     rows);
}

{
  const family = '\u{1F468}‍\u{1F469}‍\u{1F467}';
  const text = '🎨 Mini-painting ' + family + ' café';
  const a21 = loadApp(APP_PATH);
  a21.DB = Object.assign(a21.blank(), { ideas: [ { id:'g1', date:'2026-08-01', text } ] });
  const rows = mdSections(a21.buildMarkdownExport())['Ideas'].rows;
  ok('export: emoji and accented text survive unchanged (EXP-07 encoding)',
     rows[0][1] === text, rows[0]);
}

{
  const sections = mdSections(X.buildMarkdownExport());
  const text = X.buildMarkdownExport();
  const hostile = sections['Ideas'].rows.find(r=>r[1] && r[1].indexOf('<script>')>=0);
  ok('export: a hostile <script> idea is exported as typed, not HTML-escaped (EXP-07)',
     !!hostile && hostile[1].indexOf('<script>')>=0 && hostile[1].indexOf('&')>=0 &&
     hostile[1].indexOf('"quotes"')>=0 && text.indexOf('&lt;')<0 && text.indexOf('&quot;')<0,
     hostile);
}

{
  const a22 = loadApp(APP_PATH);
  a22.DB = Object.assign(a22.blank(), {
    sessions: [ { id:'w1', date:'2026-08-01', workout:'PUSH 1', endedAt:1, entries:[
      { name:'Odd data', sets:[ { w:{x:'a|b'}, r:'5' } ] },
    ], extras:{} } ],
  });
  const rows = mdSections(a22.buildMarkdownExport())['Workouts'].rows;
  ok('export: an object-valued weight exports as escaped JSON with the row intact (EXP-07)',
     rows.length===1 && rows[0].length===6 && rows[0][4]==='{"x":"a\\|b"}' && rows[0][5]==='5',
     rows);
}

console.log("\n── real backup: the Markdown export over Ian's actual data (EXP-08, local only) ──");
/* Counts only — never a row, a date or a note (T-01-13's real-backup rule). An ok() extra here may
   hold only numbers, booleans, or collection/section names. */
if(!fs.existsSync(REAL_PATH)){
  skipLine('Markdown export over the real backup — test/local/real-db-snapshot.json is not present (local only, git-ignored)');
} else {
  let R = null, bootThrew = null, realText = null, buildThrew = null;
  try { R = loadApp(APP_PATH, fs.readFileSync(REAL_PATH, 'utf8')); } catch(e){ bootThrew = e; }
  if(!bootThrew){
    try { realText = R.buildMarkdownExport(); } catch(e){ buildThrew = e; }
  }
  ok('real backup: the Markdown export builds without throwing', !bootThrew && !buildThrew);

  if(!bootThrew && !buildThrew){
    const sections = mdSections(realText);
    const collectionCount = Object.keys(R.COLLECTIONS).length;
    const headingCount = Object.keys(sections).length;
    ok('real backup: one section per declared collection', headingCount === collectionCount, headingCount);

    const headerLine = realText.split('\n').find(l=>l.startsWith('- Rows per section: '));
    const entries = headerLine ? headerLine.slice('- Rows per section: '.length).split(' · ') : [];
    const countMismatches = [];
    entries.forEach(e=>{
      const idx = e.lastIndexOf(': ');
      const label = e.slice(0, idx);
      const countStr = e.slice(idx+2);
      const sec = sections[label];
      const actual = !sec || sec.empty ? 0 : sec.rows.length;
      const expectedCount = countStr === '0 entries' ? 0 : parseInt(countStr, 10);
      if(expectedCount !== actual) countMismatches.push(label);
    });
    ok('real backup: every section count equals its table rows', countMismatches.length === 0, countMismatches.length);

    const widthFails = [];
    Object.keys(sections).forEach(label=>{
      const sec = sections[label];
      if(sec.empty) return;
      sec.rows.forEach(r=>{ if(r.length !== sec.header.length) widthFails.push(label); });
    });
    ok('real backup: every table row has its header\'s cell count', widthFails.length === 0, widthFails.length);
  }
}

/* Plan 02-03 Task 2 (D-01/D-03): the share sheet in front of the download, with a download
   fallback everywhere else. Each scenario gets its own instance and its own navigator/File/Blob/
   anchor stubs — the default sandbox (no File, no share) is left alone so the smoke draw, the
   Task 1 tracer test above, and every other check keep the download-only environment they expect. */
function shareEnv(a, opts){
  opts = opts || {};
  const clicks = [];
  a.__sandbox.document.createElement = () => {
    const node = { href:'', download:'', click(){ clicks.push({ href: node.href, download: node.download }); } };
    return node;
  };
  const blobs = [];
  a.__sandbox.Blob = function Blob(parts, o){ this.parts = parts; this.type = o && o.type; blobs.push(this); };
  const files = [];
  if(opts.file !== false){
    a.__sandbox.File = function File(parts, name, o){ this.parts = parts; this.name = name; this.type = o && o.type; files.push(this); };
  } else {
    delete a.__sandbox.File;
  }
  const canShareCalls = [];
  const shareCalls = [];
  const nav = {};
  if(opts.canShareFn !== false){
    nav.canShare = data => { canShareCalls.push(data); return opts.canShare === true; };
  }
  if(opts.shareFn !== false){
    nav.share = data => {
      shareCalls.push(data);
      if(opts.shareThrows) throw opts.shareThrows;
      const rejection = opts.shareRejects;
      return {
        catch(fn){ if(rejection) fn(rejection); return this; },
        then(onOk, onBad){ if(rejection){ if(onBad) onBad(rejection); } else if(onOk) onOk(); return this; },
      };
    };
  }
  a.__sandbox.navigator = nav;
  return { clicks, blobs, files, canShareCalls, shareCalls };
}

{
  const b1 = loadApp(APP_PATH);
  b1.DB = populatedDB(b1);
  const env = shareEnv(b1, { canShare:true });
  const result = b1.exportMarkdown();
  const file = env.files[env.files.length-1];
  ok('export: with a file share sheet, tapping shares ppl-export-2026-08-07.md and downloads nothing (D-01/D-03)',
     result==='share' && env.shareCalls.length===1 && env.shareCalls[0].files[0]===file &&
     !!file && file.name==='ppl-export-2026-08-07.md' && file.type==='text/markdown' &&
     file.parts.join('')===b1.buildMarkdownExport() && env.clicks.length===0,
     { result, clicks: env.clicks.length, fileName: file && file.name });

  ok('export: canShare is asked about the same file that is shared (D-01)',
     env.canShareCalls.length===1 && env.canShareCalls[0].files[0]===file && env.shareCalls[0].files[0]===file,
     { canShareCalls: env.canShareCalls.length, shareCalls: env.shareCalls.length });
}

{
  const b2 = loadApp(APP_PATH);
  b2.DB = populatedDB(b2);
  const env = shareEnv(b2, { canShare:true, shareRejects:{ name:'AbortError' } });
  b2.exportMarkdown();
  const toastText = b2.__sandbox.document.getElementById('toast').textContent;
  ok('export: cancelling the share sheet downloads nothing and shows no error (D-01)',
     env.clicks.length===0 && toastText==='', { clicks: env.clicks.length, toastText });
}

{
  const b3 = loadApp(APP_PATH);
  b3.DB = populatedDB(b3);
  const env = shareEnv(b3, { canShare:true, shareRejects:{ name:'NotAllowedError' } });
  b3.exportMarkdown();
  ok('export: any other share failure falls back to the download (D-01)',
     env.clicks.length===1 && env.clicks[0].download==='ppl-export-2026-08-07.md',
     env.clicks);
}

{
  const b4 = loadApp(APP_PATH);
  b4.DB = populatedDB(b4);
  const env = shareEnv(b4, { canShare:true, shareThrows:new TypeError('nope') });
  b4.exportMarkdown();
  ok('export: a share call that throws falls back to the download (D-01)',
     env.clicks.length===1 && env.clicks[0].download==='ppl-export-2026-08-07.md',
     env.clicks);
}

{
  const b5 = loadApp(APP_PATH);
  b5.DB = populatedDB(b5);
  const env = shareEnv(b5, { canShare:false });
  const result = b5.exportMarkdown();
  ok('export: canShare false goes straight to the download (D-01)',
     result==='download' && env.shareCalls.length===0 && env.clicks.length===1,
     { result, shareCalls: env.shareCalls.length, clicks: env.clicks.length });
}

{
  const b6 = loadApp(APP_PATH);
  b6.DB = populatedDB(b6);
  const env = shareEnv(b6, { canShareFn:false });
  const result = b6.exportMarkdown();
  ok('export: no canShare goes straight to the download (D-01)',
     result==='download' && env.shareCalls.length===0 && env.clicks.length===1, result);
}

{
  const b7 = loadApp(APP_PATH);
  b7.DB = populatedDB(b7);
  const env = shareEnv(b7, { file:false, canShare:true });
  const result = b7.exportMarkdown();
  ok('export: no File constructor goes straight to the download (D-01)',
     result==='download' && env.shareCalls.length===0, { result, shareCalls: env.shareCalls.length });
}

{
  const scenarios = [
    ['download', { canShare:false }],
    ['share-success', { canShare:true }],
    ['AbortError', { canShare:true, shareRejects:{ name:'AbortError' } }],
    ['NotAllowedError', { canShare:true, shareRejects:{ name:'NotAllowedError' } }],
  ];
  const bad = [];
  scenarios.forEach(([label, opts])=>{
    const b = loadApp(APP_PATH);
    b.DB = populatedDB(b);
    b.__sandbox.localStorage.setItem('ppl_tracker_v1', JSON.stringify(b.DB));
    shareEnv(b, opts);
    const beforeDB = JSON.stringify(b.DB), beforeStored = JSON.stringify(b.__stored()), beforeBackup = b.DB.lastBackupAt;
    b.exportMarkdown();
    const afterDB = JSON.stringify(b.DB), afterStored = JSON.stringify(b.__stored()), afterBackup = b.DB.lastBackupAt;
    if(beforeDB!==afterDB || beforeStored!==afterStored || beforeBackup!==afterBackup) bad.push(label);
  });
  ok('export: no export path writes DB, localStorage or lastBackupAt (EXP-01)', bad.length===0, bad);
}

{
  const b9 = loadApp(APP_PATH);
  b9.DB = populatedDB(b9);
  const env = shareEnv(b9, { canShareFn:false });
  b9.exportMarkdown();
  b9.exportMarkdown();
  ok('export: two exports in a row produce identical files (EXP-01 concurrency)',
     env.blobs.length===2 && env.blobs[0].parts[0]===env.blobs[1].parts[0],
     env.blobs.length);
}

{
  const b10 = loadApp(APP_PATH);
  const env = shareEnv(b10, {});
  const r1 = b10.exportShareFailed({ name:'AbortError' }, 't', 'f.md');
  const clicksAfterAbort = env.clicks.length;
  const r2 = b10.exportShareFailed({ name:'DataError' }, 't', 'f.md');
  const clicksAfterDataError = env.clicks.length;
  const r3 = b10.exportShareFailed(undefined, 't', 'f.md');
  const clicksAfterUndefined = env.clicks.length;
  ok('export: exportShareFailed stays silent on AbortError and downloads otherwise (D-01)',
     r1===false && clicksAfterAbort===0 &&
     r2===true && clicksAfterDataError===1 && env.clicks[0].download==='f.md' &&
     r3===true && clicksAfterUndefined===2 && env.clicks[1].download==='f.md',
     { r1, r2, r3, clicks: env.clicks });
}

{
  const b11 = loadApp(APP_PATH);
  b11.DB = populatedDB(b11);
  Object.defineProperty(b11.DB, 'journal', { configurable:true, enumerable:true, get(){ throw new Error('boom'); } });
  const env = shareEnv(b11, { canShare:true });
  const result = b11.exportMarkdown();
  const toastText = b11.__sandbox.document.getElementById('toast').textContent;
  ok('export: a build failure shows a toast and neither shares nor downloads',
     result==='error' && toastText==="Couldn't build the export" && env.clicks.length===0 && env.shareCalls.length===0,
     { result, toastText, clicks: env.clicks.length, shareCalls: env.shareCalls.length });
}

console.log('\n── F2: every inline handler becomes a delegated action (DELEG-01…06) ──');
/* Phase 5 moves every inline on-event attribute to one delegated dispatcher: markup names an action
   (`data-action`), five document listeners hand the event to dispatchAction(), and the event-keyed
   ACTIONS registry calls the existing function. Delegation fails SILENTLY — a dropped call site, a
   string where a number was, or a double fire all look like "the button does nothing" on the
   phone, where the inline version would have worked or thrown. These checks are the phase.

   The helpers below are top-level function declarations, hoisted with their bodies, so checks
   earlier in the file may call them. They read only their arguments, never a const declared in
   this section (that would be a temporal-dead-zone error when called from earlier). */

/* One object per start tag in rendered `html` that carries a data-action attribute. */
function controlsIn(html){
  const out = [];
  const decode = v => String(v).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const TAG = /<([a-zA-Z][\w-]*)((?:\s+[^\s=>\/"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*\/?>/g;
  const ATTR = /([^\s=>\/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;
  let m;
  while((m = TAG.exec(String(html || '')))){
    const attrs = {};
    let a;
    ATTR.lastIndex = 0;
    while((a = ATTR.exec(m[2]))){
      const name = a[1].toLowerCase();
      const val = a[2] !== undefined ? a[2] : a[3] !== undefined ? a[3] : a[4] !== undefined ? a[4] : null;
      if(!(name in attrs)) attrs[name] = val;
    }
    if(!('data-action' in attrs)) continue;
    const data = {};
    Object.keys(attrs).filter(k => k.startsWith('data-')).forEach(k => {
      data[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = decode(attrs[k] === null ? '' : attrs[k]);
    });
    out.push({ tag: m[1].toLowerCase(), type: attrs.type ? decode(attrs.type) : '', cls: attrs.class ? decode(attrs.class) : '',
               disabled: 'disabled' in attrs, data });
  }
  return out;
}
/* A stand-in element: enough for dispatchAction (dataset, disabled, value, closest). */
function fakeEl(data, extra){
  const el = Object.assign({ dataset: Object.assign({}, data), disabled: false, value: '' }, extra);
  if(!('closest' in el)) el.closest = sel => sel === '[data-action]' ? el : null;
  return el;
}
function f2Event(type, el, more){
  return Object.assign({ type, target: el, key: undefined, defaultPrevented: false,
    preventDefault(){ this.defaultPrevented = true; } }, more);
}
/* Straight into the dispatcher. */
function fireAction(a, type, el, more){
  const ev = f2Event(type, el, more);
  if(typeof a.dispatchAction === 'function') a.dispatchAction(ev);
  return ev;
}
/* Through every listener the app itself registered on document for this event type, exactly as a
   real tap reaches the app. This proves the registration as well as the dispatch. */
function fireListener(a, type, el, more){
  const ev = f2Event(type, el, more);
  ((a.__listeners && a.__listeners[type]) || []).forEach(l => { if(typeof l.fn === 'function') l.fn(ev); });
  return ev;
}
/* Replace a function declaration on the vm global with a recorder of its argument lists. A wrapper
   resolves the name through the global at call time, so the override is what it calls. */
function spyOn(a, name){
  const calls = [];
  a.__sandbox[name] = (...args) => { calls.push(args); };
  return calls;
}
/* JS comments out, keeping `https://` (a `//` preceded by a colon is a URL, not a comment). */
function f2StripJs(s){
  return String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}
/* The static markup: from <body> up to the first exact <script> (the inline app script). */
function f2Static(raw){
  const b = raw.indexOf('<body>'), s = raw.indexOf('<script>', b < 0 ? 0 : b);
  return b < 0 || s < 0 ? '' : raw.slice(b, s);
}

const F2_EVENTS = ['click','change','input','keydown','pointerdown'];
const F2_RAW = fs.readFileSync(APP_PATH, 'utf8');
const F2_INV_PATH = path.join(__dirname, 'fixtures', 'handler-inventory.json');
let F2_INV = [], F2_INV_ERR = null;
try { F2_INV = JSON.parse(fs.readFileSync(F2_INV_PATH, 'utf8')); }
catch(e){ F2_INV_ERR = String(e && e.message || e); F2_INV = []; }
if(!Array.isArray(F2_INV)){ F2_INV_ERR = F2_INV_ERR || 'not an array'; F2_INV = []; }
/* A fresh instance, so no earlier check's override of a sandbox function can hide a call site. */
const f2app = loadApp(APP_PATH);
const F2_A = f2app.ACTIONS || {};
const f2Own = name => typeof name === 'string' && Object.prototype.hasOwnProperty.call(F2_A, name);
const f2FnSrc = fn => fn === '(static markup)' ? f2Static(F2_RAW)
  : (typeof f2app.__sandbox[fn] === 'function' ? Function.prototype.toString.call(f2app.__sandbox[fn]) : '');
const f2HandlerSrc = (name, ev) => f2Own(name) && F2_A[name] && typeof F2_A[name][ev] === 'function'
  ? Function.prototype.toString.call(F2_A[name][ev]) : '';
const f2Names = r => Array.isArray(r.actions) ? r.actions : (r.action ? [r.action] : []);
const f2Count = (hay, needle) => needle ? hay.split(needle).length - 1 : 0;

ok('DELEG-01: the handler inventory exists and every row names its function, event, handler text and callees', (() => {
  if(F2_INV_ERR || !F2_INV.length) return false;
  const seen = new Set();
  return F2_INV.every(r => {
    if(!r || typeof r !== 'object') return false;
    const key = [r.fn, r.event, r.was, r.occurrence].join('|');
    if(seen.has(key)) return false;
    seen.add(key);
    const hasAction = 'action' in r, hasActions = 'actions' in r;
    return typeof r.fn === 'string' && r.fn.length > 0 && F2_EVENTS.includes(r.event)
      && typeof r.was === 'string' && r.was.length > 0 && Number.isInteger(r.occurrence) && r.occurrence >= 1
      && Array.isArray(r.calls) && r.calls.every(c => typeof c === 'string' && c.length > 0)
      && hasAction !== hasActions
      && (hasAction ? (r.action === null || typeof r.action === 'string')
                    : (Array.isArray(r.actions) && r.actions.every(x => typeof x === 'string' && x.length > 0)));
  });
})(), F2_INV_ERR || undefined);

/* DELEG-03, the ratchet. An unmapped row must still be inline, verbatim, in its function. A mapped
   row must be wired (`data-action`, or `data-action="enter"` + `data-enter` for Enter-to-submit) in
   the same function, to an action that handles its event, and that action must still call every
   function the original handler called. */
{
  const broken = [];
  F2_INV.forEach(r => {
    if(!r || typeof r !== 'object') return;
    const src = f2FnSrc(r.fn), names = f2Names(r);
    if(!names.length){
      if(f2Count(src, `on${r.event}="${r.was}"`) < r.occurrence) broken.push({ fn: r.fn, event: r.event, was: r.was, why: 'dropped without a mapping' });
      return;
    }
    const why = [];
    names.forEach(x => {
      if(r.event === 'keydown'){
        if(!f2HandlerSrc('enter', 'keydown')) why.push('no enter.keydown');
        if(!f2HandlerSrc(x, 'click')) why.push(x + ' has no click handler');
        if(!src.includes('data-action="enter"') || !src.includes(`data-enter="${x}"`)) why.push(x + ' not wired by data-enter');
      } else {
        if(!f2HandlerSrc(x, r.event)) why.push(x + ' has no ' + r.event + ' handler');
        if(!src.includes(`data-action="${x}"`)) why.push(x + ' not wired by data-action');
      }
    });
    const ran = names.map(x => f2HandlerSrc(x, r.event === 'keydown' ? 'click' : r.event)).join('\n');
    /* Whole identifier only: `goX` must not stand in for `go`. */
    (r.calls || []).forEach(c => {
      const tail = String(c).split('.').pop().replace(/\$/g, '\\$');
      if(!new RegExp('(?<![\\w$])' + tail + '(?![\\w$])').test(ran)) why.push('lost call ' + c);
    });
    if(why.length) broken.push({ fn: r.fn, event: r.event, was: r.was, why });
  });
  /* Per occurrence, not per name: two rows mapped to the same action in one function need two
     wiring sites, so one surviving sibling cannot hide a dropped control (05-03 mutation pass: the
     Load weather button lost its data-action while the refresh button kept the name present).
     Counted per event: one element whose action handles two events (the stopwatch's pointerdown and
     click, the weight box's input and change) is two rows but one wiring site, while two rows of the
     SAME event mapped to one action still need two sites (05-06). */
  const perEvent = {};
  F2_INV.forEach(r => {
    if(!r || typeof r !== 'object') return;
    f2Names(r).forEach(x => {
      const attr = r.event === 'keydown' ? `data-enter="${x}"` : `data-action="${x}"`;
      const k = r.fn + '\u0000' + attr + '\u0000' + r.event;
      perEvent[k] = (perEvent[k] || 0) + 1;
    });
  });
  const need = {};
  Object.keys(perEvent).forEach(k => {
    const key = k.split('\u0000').slice(0, 2).join('\u0000');
    need[key] = Math.max(need[key] || 0, perEvent[k]);
  });
  Object.keys(need).forEach(k => {
    const [fn, attr] = k.split('\u0000');
    const have = f2Count(f2FnSrc(fn), attr);
    if(have < need[k]) broken.push({ fn, why: `${attr} wired ${have}x, ${need[k]} inventory rows map to it` });
  });
  ok('DELEG-03: every inventoried call site is still inline, or is wired to an action that handles its event and keeps every call',
     !F2_INV_ERR && broken.length === 0, broken.slice(0, 5));
}

/* DELEG-04: no NEW inline handler. Every inline on-event attribute left in the file (any event, any
   quoting, comments included) must be an UNMAPPED inventory row, and no key may appear more often
   than the unmapped rows allow. */
{
  const scan = typeof scanInlineHandlers === 'function' ? scanInlineHandlers : null;
  const rows = scan ? scan(F2_RAW) : [];
  const budget = {};
  F2_INV.filter(r => r && !f2Names(r).length).forEach(r => { const k = [r.fn, r.event, r.was].join('|'); budget[k] = (budget[k] || 0) + 1; });
  const used = {}, offenders = [];
  rows.forEach(r => {
    const k = [r.fn, r.event, r.was].join('|');
    used[k] = (used[k] || 0) + 1;
    if(!F2_EVENTS.includes(r.event) || r.was === null || used[k] > (budget[k] || 0)) offenders.push({ fn: r.fn, event: r.event, tag: r.tag, was: r.was });
  });
  const synthetic = scan ? { attribute: scan('<b onclick="x()">').length, jsProperty: scan('r.onload=()=>1; const one = 2').length } : null;
  ok('DELEG-04: every inline handler left in index.html is an unconverted inventory row',
     !!scan && !F2_INV_ERR && offenders.length === 0 && synthetic.attribute === 1 && synthetic.jsProperty === 0,
     { offenders: offenders.slice(0, 5), synthetic });
}

/* DELEG-04: every action name in the source is a literal that names a registry entry. */
{
  const text = f2StripJs(f2app.__src || '') + '\n' + f2Static(F2_RAW);
  const unknown = [], built = [];
  for(const m of text.matchAll(/data-(action|enter)\s*=\s*("([^"]*)"|\S{0,24})/g)){
    const quoted = m[2][0] === '"', val = quoted ? m[3] : m[2];
    if(!quoted || val.includes('${')) built.push(m[0]);
    else if(!f2Own(val)) unknown.push(m[1] + '=' + val);
  }
  ok('DELEG-04: every data-action and data-enter names an ACTIONS entry, and no action name is built at runtime',
     unknown.length === 0 && built.length === 0, { unknown: unknown.slice(0, 5), built: built.slice(0, 5) });
}

/* DELEG-02: one document listener per delegated event, all dispatchAction, none passive (a passive
   pointerdown would silently drop swGuard's preventDefault and dismiss the keyboard mid-set). */
{
  const a = loadApp(APP_PATH);
  const wrong = F2_EVENTS.filter(t => {
    const ls = (a.__listeners && a.__listeners[t]) || [];
    if(ls.length !== 1 || typeof a.dispatchAction !== 'function' || ls[0].fn !== a.dispatchAction) return true;
    const o = ls[0].opts;
    return !!(o && typeof o === 'object' && o.passive);
  });
  ok('DELEG-02: document has one listener per delegated event, it is dispatchAction, and none is passive', wrong.length === 0, wrong);
}

/* The tracer: a tap on a tab reaches go() only through the listener the app registered, the
   dispatcher and the registry. */
{
  const a = loadApp(APP_PATH);
  let control = null, threw = null;
  try {
    if(typeof a.buildTabBar === 'function') a.buildTabBar();
    control = controlsIn(a.__sandbox.document.getElementById('tabbar').innerHTML).find(c => c.data.tab === 'train') || null;
    if(control) fireListener(a, 'click', fakeEl(control.data));
  } catch(e){ threw = e.message; }
  ok('DELEG tracer: a tap on a tab reaches go() through the document listener',
     !threw && !!control && control.tag === 'button' && control.data.action === 'go' && a.TAB === 'train',
     { threw, control, TAB: a.TAB });
}

/* Every numeric data-* key. A wrapper must read each one as `+el.dataset.key` or
   `Number(el.dataset.key)`: dataset values are always strings, and a string index fails silently
   (a Set lookup that never matches, `0 + "-1"`, "set 01"). A plan that needs another numeric key
   adds it here in the same commit. */
const NUMERIC_DATA = ['i','k','idx','n','d','range'];
/* Function names allowed to stop propagation, each added only after confirming it cannot starve the
   one document listener for that event. Empty: index.html had none when Phase 5 began. */
const REVIEWED_PROPAGATION = [];
/* Actions allowed on a non-button click target. The Ideas modal backdrop wraps interactive controls,
   so it cannot be a <button>; its keyboard path is the sheet's own Close button (D-08). */
const REVIEWED_NONBUTTON_CLICK = ['ideasBackdrop'];

/* Instance whose Today view throws, so render() shows the "Something broke" card. */
function f2ErrorCard(){
  const a = loadApp(APP_PATH);
  const t = a.TABS[0], view = t.view;
  t.view = () => { throw new Error('boom'); };
  try { a.go(t.id); } finally { t.view = view; }
  return { a, html: a.__sandbox.document.getElementById('app').innerHTML || '' };
}
/* Every rendered state the F2 checks look at: the static markup, every screen in three states, the
   tab bar and the error card. Computed once. */
function f2Corpus(){
  if(f2Corpus.cache) return f2Corpus.cache;
  const out = [];
  const raw = fs.readFileSync(APP_PATH, 'utf8');
  out.push({ label: 'static markup', html: f2Static(raw) });
  const states = [
    ['with data', a => { a.DB = populatedDB(a); }],
    ['fresh install', a => { a.DB = a.blank(); }],
    ['mid-workout', a => { const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); a.DB = d; }],
  ];
  states.forEach(([state, seed]) => {
    const a = loadApp(APP_PATH);
    seed(a);
    const appEl = a.__sandbox.document.getElementById('app');
    SCREENS.forEach(([label, tab, sub]) => {
      appEl.innerHTML = '';
      try { a.go(tab); if(sub) a.setSub(sub); } catch(e){ /* drawEvery reports a screen that throws */ }
      out.push({ label: `${state}: ${label}`, html: appEl.innerHTML || '' });
    });
    a.buildTabBar();
    out.push({ label: `${state}: tab bar`, html: a.__sandbox.document.getElementById('tabbar').innerHTML || '' });
  });
  out.push({ label: 'error card', html: f2ErrorCard().html });
  /* States later plans add, to reach controls the default screens do not render: */
  /* 05-02: the Ideas list, which lives in static markup outside render(), with one idea being
     edited so both row forms (read and edit) are present. */
  {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.DB.ideas = [{ id:'i1', text:'first', date:a.todayISO(), done:false, mtime:1 },
                  { id:'i2', text:'second', date:a.todayISO(), done:true, mtime:1 }];
    const list = () => a.__sandbox.document.getElementById('ideas-list').innerHTML || '';
    try {
      a.renderIdeasList();
      const edit = controlsIn(list()).find(c => c.data.action === 'startEditIdea' && c.data.id === 'i2');
      if(edit) fireAction(a, 'click', fakeEl(edit.data));
    } catch(e){ /* a throw leaves whatever rendered; the checks read it */ }
    out.push({ label: 'ideas list (one being edited)', html: list() });
  }
  /* 05-02: Settings with the cards the default states never open. The harness has no Firebase, so
     the sync card shows its buttons only once `firebase` is stubbed. */
  {
    const a = loadApp(APP_PATH);
    const appHtml = () => a.__sandbox.document.getElementById('app').innerHTML || '';
    a.__sandbox.firebase = {};
    a.DB = a.blank();
    a.DB.weights = [{ date: a.todayISO(), value: 190, deletedAt: Date.now(), mtime: Date.now() }];
    try {
      a.go('settings');
      out.push({ label: 'Settings: sync signed out', html: appHtml() });
      a.__sandbox.toggleTrash();
      out.push({ label: 'Settings: trash open (one deleted item)', html: appHtml() });
      a.__sandbox.toggleTrash();
      a.snapshotNow('f2');
      a.SYNC.user = { email: 't@example.com' };
      a.SYNC.needsUpdate = true;
      a.cloudVersionList = [{ _id: 'v1', at: Date.now(), label: 'cloud', summary: {} }];
      a.__sandbox.toggleVersions();
      out.push({ label: 'Settings: versions open (local + cloud), sync signed in and paused', html: appHtml() });
    } catch(e){ /* a throw leaves whatever rendered; the checks read it */ }
  }
  /* 05-03: Care → Skin on the shaving sub-tab with phase 0 expanded, which the default Skin screen
     (the routine) never renders. */
  {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    try {
      a.go('care'); a.setSub('skin');
      a.__sandbox.skinSubTab('shaving');
      a.__sandbox.skinTogglePhase(0);
    } catch(e){ /* a throw leaves whatever rendered; the checks read it */ }
    out.push({ label: 'Care → Skin: shaving, phase 0 open', html: a.__sandbox.document.getElementById('app').innerHTML || '' });
  }
  /* 05-03: the Lawn states the default screens never reach. `lawnAt` places the location and a
     weather blob for the same spot, so the cache is not stale and no fetch starts. */
  {
    const lawnAt = (a, o) => {
      a.DB = a.blank();
      a.DB.lawn = { lat: 44.94, lon: -93.36, label: 'St. Louis Park' };
      a.DB.wx = o.wx === null ? null : Object.assign(makeWx(Object.assign({ todayISO: a.todayISO() }, o.wx || {})), { lat: 44.94, lon: -93.36 });
      a.DB.lawnLog = {};
      const day = n => { const d = new Date(a.todayISO() + 'T00:00'); d.setDate(d.getDate() - n); return d.toLocaleDateString('en-CA'); };
      if(o.mowedDaysAgo != null) (a.DB.lawnLog[day(o.mowedDaysAgo)] = a.DB.lawnLog[day(o.mowedDaysAgo)] || {}).mowed = true;
      if(o.wateredDaysAgo != null) (a.DB.lawnLog[day(o.wateredDaysAgo)] = a.DB.lawnLog[day(o.wateredDaysAgo)] || {}).watered = true;
    };
    const appHtml = a => a.__sandbox.document.getElementById('app').innerHTML || '';
    {
      const a = loadApp(APP_PATH);
      a.DB = a.blank();
      try { a.go('care'); a.setSub('lawn'); } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label: 'Care → Lawn: no location (setup)', html: appHtml(a) });
    }
    {
      /* never watered, so the full card also shows the "Last done" anchor buttons */
      const a = loadApp(APP_PATH);
      lawnAt(a, { mowedDaysAgo: 9, wx: {} });
      try { a.go('care'); a.setSub('lawn'); } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label: 'Care → Lawn: location and weather (full card, history, refresh)', html: appHtml(a) });
    }
    {
      /* viewLawn() directly: on the screen, onRender starts a fetch that the harness never settles,
         and the view then shows "Loading weather…" in place of the button. */
      const a = loadApp(APP_PATH);
      lawnAt(a, { wx: null });
      let html = '';
      try { html = a.__sandbox.viewLawn(); } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label: 'Care → Lawn: location, no weather (Load weather)', html });
    }
    {
      const a = loadApp(APP_PATH);
      lawnAt(a, { mowedDaysAgo: 5, wateredDaysAgo: 1, wx: { precipByOffset: { 0: 0.6 } } });
      try { a.go('today'); } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label: 'Today: lawn heads-up', html: appHtml(a) });
    }
  }
  /* 05-04: Train → History with the controls the default screen hides. The journal editor and the
     activity panel exclude each other (each opener closes the other), so they are two states. */
  {
    const appHtml = a => a.__sandbox.document.getElementById('app').innerHTML || '';
    const hist = () => { const a = loadApp(APP_PATH); a.DB = populatedDB(a); a.go('train'); a.setSub('history'); return a; };
    {
      const a = hist();
      try {
        a.__sandbox.toggleBackdate();
        a.__sandbox.toggleHist(3);
        a.__sandbox.editJournal(dayOff(-1));
      } catch(e){ /* a throw leaves whatever rendered; the checks read it */ }
      out.push({ label: 'Train → History: backdate picker, session row and journal editor open', html: appHtml(a) });
    }
    {
      const a = hist();
      try {
        a.__sandbox.toggleHist(2);
        a.__sandbox.openActivityAdd(dayOff(-1));
      } catch(e){ /* a throw leaves whatever rendered; the checks read it */ }
      out.push({ label: 'Train → History: skipped row open, activity panel with one logged activity', html: appHtml(a) });
    }
  }
  /* 05-04: Train → Progress on the strength and pet subs (populatedDB has pet weights), and Train →
     Cardio with two logged sessions. The pending-import card needs a parsed Strava file, so its Save
     and Discard are left to the static checks and the ratchet. */
  {
    const appHtml = a => a.__sandbox.document.getElementById('app').innerHTML || '';
    ['strength', 'pet'].forEach(sub => {
      const a = loadApp(APP_PATH);
      a.DB = populatedDB(a);
      try { a.go('train'); a.setSub('progress'); a.__sandbox.progSubTab(sub); } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label: `Train → Progress: ${sub} sub`, html: appHtml(a) });
    });
    const a = loadApp(APP_PATH);
    a.DB = populatedDB(a);
    a.DB.cardio.push({ id:'c2', date:dayOff(-2), type:'Walk', minutes:30, distanceKm:1.2, note:'', source:'strava', mtime:1 });
    try { a.go('train'); a.setSub('cardio'); } catch(e){ /* the checks read whatever rendered */ }
    out.push({ label: 'Train → Cardio: two logged sessions', html: appHtml(a) });
  }
  /* 05-05: Today's workout card in each of its three variants. The frozen clock is a Friday, a
     workout day: populatedDB's next workout is LEGS 2 (the fixed card), 4-day mode after a Pull day
     reaches the Specialized options, and a draft shows Resume. */
  {
    const appHtml = a => a.__sandbox.document.getElementById('app').innerHTML || '';
    [['Today: workout in progress (Resume)', a => { a.DB.draft = fullDraft(a, 'PUSH 1'); }],
     ['Today: workout day, fixed next workout', null],
     ['Today: 4-day mode, Specialized next', a => f2SeedSpecialized(a)],
     ['Today: evening order (week card)', a => f2Evening(a)],
     /* 11.1-05: the S7 next-morning card, open and answered (the literal workout name: JN is
        declared further down the file) */
     ["Today: yesterday's Joints session, morning check open", a => {
       a.DB.sessions.push({ id: 'jn-f2', workout: 'SPECIALIZED — JOINTS', date: dayOff(-1), endedAt: 9, extras: {},
         entries: [{ name: 'Pallof press', sets: [{ w: '15', r: '10', skipped: false }] }] });
       a.__sandbox.sortSessions(); }],
     ["Today: yesterday's Joints session, morning check answered", a => {
       a.DB.sessions.push({ id: 'jn-f2', workout: 'SPECIALIZED — JOINTS', date: dayOff(-1), endedAt: 9, extras: {},
         jointCheck: { knee: 2, morning: false }, entries: [{ name: 'Pallof press', sets: [{ w: '15', r: '10', skipped: false }] }] });
       a.__sandbox.sortSessions(); }]].forEach(([label, seed]) => {
      const a = loadApp(APP_PATH);
      try { a.DB = populatedDB(a); if(seed) seed(a); a.go('today'); } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label, html: appHtml(a) });
    });
  }
  /* 05-05: Today's weigh-in card open on a blank DB (both log rows), Today with a lawn location and
     fresh weather (the weather card), and Today with the mobility card open (its checkboxes). */
  {
    const appHtml = a => a.__sandbox.document.getElementById('app').innerHTML || '';
    [['Today: blank, weigh-in open (both log rows)', a => { a.DB = a.blank(); a.go('today'); a.toggleAcc('weighin'); }],
     ['Today: lawn location and weather (weather card)', a => { a.DB = a.blank(); setup(a, {}); a.go('today'); }],
     ['Today: mobility card open', a => { a.DB = a.blank(); a.go('today'); a.toggleAcc('mob-today'); }],
     /* 05-05 Task 3: more to-dos than the cap, expanded (every checkbox and × plus Show less) */
     ['Today: seven to-dos, list expanded', a => {
       a.DB = a.blank();
       a.DB.todos = Array.from({ length: 7 }, (_, k) => ({ text: 'task ' + k, created: dayOff(-k), mtime: 1 }));
       a.go('today'); a.toggleAcc('todos-all'); }],
     /* both banners: never backed up (the backup banner, signed out so Set up sync shows) and a
        quota failure on save (the storage banner) */
     ['Today: backup and storage banners', a => {
       a.DB = a.blank();
       const ls = a.__sandbox.localStorage, setItem = ls.setItem;
       ls.setItem = () => { throw new Error('QuotaExceededError'); };
       try { a.__sandbox.save(); } finally { ls.setItem = setItem; }
       a.go('today'); }]].forEach(([label, drive]) => {
      const a = loadApp(APP_PATH);
      try { drive(a); } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label, html: appHtml(a) });
    });
  }
  /* 05-06: the Log tab's workout picker with a program preview and guide section 0 open, and the
     picker in 4-day mode (the Specialized cards, whose Skip names SPECIALIZED). */
  {
    const appHtml = a => a.__sandbox.document.getElementById('app').innerHTML || '';
    [['Train → Log: picker, PUSH 1 preview and guide section 0 open', a => {
       a.DB = populatedDB(a); a.go('train'); a.setSub('log');
       a.__sandbox.togglePreview('PUSH 1'); a.__sandbox.toggleGuide(0); }],
     ['Train → Log: picker in 4-day mode (Specialized cards)', a => {
       a.DB = populatedDB(a); a.DB.routineMode = '4day'; a.go('train'); a.setSub('log'); }]].forEach(([label, drive]) => {
      const a = loadApp(APP_PATH);
      try { drive(a); } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label, html: appHtml(a) });
    });
  }
  /* 05-06: the active workout in the states the default mid-workout screen never shows. The first has
     slot 0 stalled (the coach's Deload button) with set 1 skipped (its Undo), slot 1 collapsed (the
     whole-card button) and slot 2 deloaded (the coach's undo); the warm-up ramp on slot 0 is open,
     which only changes the DOM box, so its button is what renders. The second is a backdated draft
     (the date and minutes inputs) with the stair stepper skipped (its Undo). */
  {
    const appHtml = a => a.__sandbox.document.getElementById('app').innerHTML || '';
    [['Train → Log: mid-workout, collapsed, skipped set, stalled and deloaded slots, warm-up open', (d, a) => f2MidBusy(d, a),
      a => { a.__sandbox.toggleExCollapse(1); a.__sandbox.toggleWarm(0); }],
     ['Train → Log: backdated draft, stair stepper skipped', d => f2MidPast(d), null],
     /* the warm-up and cool-down accordions and PUSH 1's abs extras card open (its boxes, select and
        set buttons) */
     ['Train → Log: warm-up, cool-down and the abs extras card open', () => {},
      a => { a.__sandbox.toggleAcc('warmup'); a.__sandbox.toggleAcc('stretch'); a.__sandbox.toggleAcc('abs'); }]].forEach(([label, seed, after]) => {
      const a = loadApp(APP_PATH);
      try {
        const d = populatedDB(a); d.draft = fullDraft(a, 'PUSH 1'); seed(d, a); a.DB = d;
        a.go('train'); a.setSub('log');
        if(after) after(a);
      } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label, html: appHtml(a) });
    });
  }
  /* 11.1-01: the Joints day's Log screen, with the optional throw off (its quiet line and Add it) and
     added (its full card). Built through the real startWorkout. The name is spelled out: the JNT
     section's JN const is declared far below. 11.1-04 adds the after-session check filled in (knee 4,
     bowled No), so the F2 escape, decode and button checks cover every S6 control. */
  {
    const appHtml = a => a.__sandbox.document.getElementById('app').innerHTML || '';
    [['Train → Log: Joints draft, throw off', () => {}],
     ['Train → Log: Joints draft, throw added', a => { a.__sandbox.addOptionalSlot(6); }],
     ['Train → Log: Joints draft, after-session check filled', a => { a.__sandbox.setJointPain('knee', '4'); a.__sandbox.setJointBowled('0'); }]].forEach(([label, after]) => {
      const a = loadApp(APP_PATH);
      try {
        a.DB = populatedDB(a); a.DB.routineMode = '4day';
        a.__sandbox.startWorkout('SPECIALIZED — JOINTS');
        after(a);
        a.go('train'); a.setSub('log');
      } catch(e){ /* the checks read whatever rendered */ }
      out.push({ label, html: appHtml(a) });
    });
  }

  f2Corpus.cache = out;
  return out;
}

/* Every [name, event, source] in the registry. */
const f2Handlers = () => Object.keys(F2_A).flatMap(name => {
  const spec = F2_A[name];
  return spec && typeof spec === 'object'
    ? Object.keys(spec).filter(ev => typeof spec[ev] === 'function').map(ev => [name, ev, Function.prototype.toString.call(spec[ev])])
    : [];
});

{
  const a = loadApp(APP_PATH);
  a.go('train');
  const c = controlsIn(a.__sandbox.document.getElementById('app').innerHTML).find(x => x.data.action === 'setSub' && x.data.sub === 'history');
  let threw = null;
  try { if(c) fireAction(a, 'click', fakeEl(c.data)); } catch(e){ threw = e.message; }
  ok('DELEG-02: the section switcher changes the sub-view through the dispatcher',
     !!c && !threw && a.subState.train === 'history', { control: c || null, threw, sub: a.subState.train });
}
{
  const { a, html } = f2ErrorCard();
  const cs = controlsIn(html);
  const exp = cs.find(x => x.data.action === 'exportData'), rel = cs.find(x => x.data.action === 'reload');
  const exports = spyOn(a, 'exportData');
  let reloads = 0;
  a.__sandbox.location.reload = () => { reloads++; };
  let threw = null;
  try {
    if(exp) fireAction(a, 'click', fakeEl(exp.data));
    if(rel) fireAction(a, 'click', fakeEl(rel.data));
  } catch(e){ threw = e.message; }
  ok("DELEG-02: the error card's Export and Reload run through the dispatcher",
     /Something broke on this screen/.test(html) && !!exp && !!rel && !threw && exports.length === 1 && reloads === 1,
     { export: !!exp, reload: !!rel, threw, exports: exports.length, reloads });
}

ok('F2: every ACTIONS entry is keyed only by the five delegated events',
   !!f2app.ACTIONS && Object.keys(F2_A).every(name => {
     const spec = F2_A[name];
     return spec && typeof spec === 'object' && Object.keys(spec).length > 0
       && Object.keys(spec).every(ev => F2_EVENTS.includes(ev) && typeof spec[ev] === 'function');
   }),
   Object.keys(F2_A).filter(name => { const s = F2_A[name]; return !s || typeof s !== 'object' || !Object.keys(s).length
     || Object.keys(s).some(ev => !F2_EVENTS.includes(ev) || typeof s[ev] !== 'function'); }));

/* Enter on a focused button fires click natively; a keydown handler there would run it twice. */
ok('F2: only the Enter action listens to keydown',
   Object.keys(F2_A).filter(name => F2_A[name] && typeof F2_A[name].keydown === 'function').every(name => name === 'enter'),
   Object.keys(F2_A).filter(name => F2_A[name] && F2_A[name].keydown && name !== 'enter'));

{
  const bad = f2Handlers().filter(([, , src]) => { const s = f2StripJs(src); return /\bDB\b/.test(s) || /\bsave(Local)?\(/.test(s); })
    .map(([name, ev]) => name + '.' + ev);
  ok('F2: action wrappers never read DB and never persist', bad.length === 0, bad);
}
/* DRAFT-05's own scan walks sandbox function declarations only; ACTIONS' arrows are not among them.
   Apply the same property to every wrapper, so a wrapper can never read the draft and push. */
{
  const bad = f2Handlers().filter(([, , src]) => { const s = f2StripJs(src); return /\bDB\.draft\b/.test(s) && /(?<![\w.$])save\(\)/.test(s); })
    .map(([name, ev]) => name + '.' + ev);
  ok('DRAFT-05 (F2): no action wrapper reads the draft and pushes', bad.length === 0, bad);
}

/* Each `.dataset.<numeric key>` must sit right after `Number(` or a UNARY plus. A binary plus
   (`'x' + el.dataset.i`) is string concatenation, so a plus only counts after an operator, an
   opening bracket, an arrow or the start of the expression. */
function f2UndecodedNumeric(src, keys){
  const bad = [];
  const re = /([\w$]+(?:\.[\w$]+)*)\.dataset\.([A-Za-z_$][\w$]*)(?![\w$])/g;
  let m;
  while((m = re.exec(src))){
    if(!keys.includes(m[2])) continue;
    const before = src.slice(0, m.index).replace(/\s+$/, '');
    const numberCall = /(^|[^\w$.])Number\($/.test(before);
    const unary = /\+$/.test(before) && /(^|[(,=\[:?!&|{};>+\-*\/])$/.test(before.slice(0, -1).replace(/\s+$/, ''));
    if(!numberCall && !unary) bad.push(m[0]);
  }
  return bad;
}
{
  const bad = f2Handlers().flatMap(([name, ev, src]) => f2UndecodedNumeric(f2StripJs(src), NUMERIC_DATA).map(x => `${name}.${ev}: ${x}`));
  const synthetic = {
    caught: f2UndecodedNumeric('el => weekShift(el.dataset.d)', NUMERIC_DATA).length === 1,
    concatCaught: f2UndecodedNumeric("el => f('x' + el.dataset.i)", NUMERIC_DATA).length === 1,
    passes: f2UndecodedNumeric('el => weekShift(+el.dataset.d)', NUMERIC_DATA).length === 0
         && f2UndecodedNumeric('el => f(Number(el.dataset.i), +el.dataset.k)', NUMERIC_DATA).length === 0,
    wholeKey: f2UndecodedNumeric('el => f(el.dataset.dateEl)', NUMERIC_DATA).length === 0,
  };
  ok('F2: every numeric data-* is decoded with Number() or unary plus',
     bad.length === 0 && Object.values(synthetic).every(Boolean), { bad: bad.slice(0, 5), synthetic });
}

{
  const a = loadApp(APP_PATH);
  const cases = [
    ['no target', { target: null }],
    ['closest finds nothing', { target: { closest: () => null } }],
    ['no closest at all', { target: {} }],
    ['unknown action', { target: fakeEl({ action: 'nope', tab: 'care' }) }],
    ['constructor', { target: fakeEl({ action: 'constructor', tab: 'care' }) }],
    ['toString', { target: fakeEl({ action: 'toString', tab: 'care' }) }],
    ['__proto__', { target: fakeEl({ action: '__proto__', tab: 'care' }) }],
    ['disabled', { target: fakeEl({ action: 'go', tab: 'care' }, { disabled: true }) }],
    ['unhandled event', { type: 'keydown', target: fakeEl({ action: 'go', tab: 'care' }) }],
  ];
  const wrong = [];
  /* Poison the app's own Object.prototype with a click handler, so an inherited name that slipped
     past an own-key check would visibly run it instead of harmlessly finding nothing. */
  const proto = a.ACTIONS ? Object.getPrototypeOf(a.ACTIONS) : null;
  const inherited = [];
  if(proto) proto.click = () => { inherited.push('ran'); };
  try {
    cases.forEach(([label, ev]) => {
      try { fireAction(a, ev.type || 'click', ev.target, ev); if(a.TAB !== 'today') wrong.push(label + ': switched to ' + a.TAB); }
      catch(e){ wrong.push(label + ': threw ' + e.message); }
    });
  } finally { if(proto) delete proto.click; }
  if(inherited.length) wrong.push('an inherited name reached Object.prototype (' + inherited.length + 'x)');
  let textNode = null;
  try { fireAction(a, 'click', { nodeType: 3, parentElement: fakeEl({ action: 'go', tab: 'care' }) }); textNode = a.TAB; }
  catch(e){ textNode = 'threw ' + e.message; }
  ok('F2: the dispatcher ignores a tap on nothing, an unknown or inherited action, a disabled control and an event the action does not handle',
     typeof a.dispatchAction === 'function' && wrong.length === 0 && textNode === 'care', { wrong, textNode });
}

/* DELEG-05. One document listener per event means a stopPropagation anywhere below it silently kills
   every delegated control above that element. */
{
  const STOP = /\.(stopPropagation|stopImmediatePropagation)\s*\(|\bcancelBubble\s*=(?!=)/;
  const hits = [];
  Object.keys(f2app.__sandbox).forEach(k => {
    const f = f2app.__sandbox[k];
    if(typeof f === 'function' && STOP.test(f2StripJs(Function.prototype.toString.call(f)))) hits.push(k);
  });
  f2Handlers().forEach(([name, ev, src]) => { if(STOP.test(f2StripJs(src))) hits.push(`ACTIONS.${name}.${ev}`); });
  if(STOP.test(f2Static(F2_RAW))) hits.push('(static markup)');
  const unreviewed = hits.filter(h => !REVIEWED_PROPAGATION.includes(h));
  const synthetic = ['e.stopPropagation()', 'x.cancelBubble = true'].every(s => STOP.test(s))
    && !STOP.test('if(x.cancelBubble === true){}');
  ok('DELEG-05: nothing stops propagation without review', unreviewed.length === 0 && synthetic, { unreviewed, syntheticCaught: synthetic });
}

/* D-03: every interpolated data-* value goes through esc(). Walks each data-* attribute value to its
   closing quote and checks every top-level placeholder in it. data-action / data-enter are covered
   by the action-name check. */
function f2UnescapedData(text){
  const bad = [];
  const re = /data-([\w-]+)="/g;
  let m;
  while((m = re.exec(text))){
    if(m[1] === 'action' || m[1] === 'enter') continue;
    let i = m.index + m[0].length, depth = 0;
    while(i < text.length){
      if(text[i] === '$' && text[i + 1] === '{'){
        if(depth === 0 && !text.startsWith('esc(', i + 2)) { bad.push(text.slice(m.index, Math.min(text.length, i + 24))); }
        depth++; i += 2; continue;
      }
      if(depth && text[i] === '}'){ depth--; i++; continue; }
      if(!depth && text[i] === '"') break;
      i++;
    }
  }
  return bad;
}
{
  const bad = f2UnescapedData(f2StripJs(f2app.__src || '') + '\n' + f2Static(F2_RAW));
  const synthetic = { caught: f2UnescapedData('data-i="${i}"').length === 1, passes: f2UnescapedData('data-i="${esc(i)}"').length === 0,
                      laterCaught: f2UnescapedData('data-id="x-${esc(a)}-${b}"').length === 1 };
  ok('D-03: every interpolated data-* value goes through esc()', bad.length === 0 && Object.values(synthetic).every(Boolean),
     { bad: bad.slice(0, 5), synthetic });
}

/* Each rendered control's action may listen only to events its element fires once per gesture: a
   button's click (plus the stopwatch's pointerdown), a select's or checkbox's change, a text
   field's input/change/keydown. A flat or mismatched entry double-fires or never fires. */
{
  const offenders = [];
  f2Corpus().forEach(({ label, html }) => {
    controlsIn(html).forEach(c => {
      const name = c.data.action;
      if(!f2Own(name)) return;
      const keys = Object.keys(F2_A[name] || {});
      const within = allowed => keys.every(k => allowed.includes(k));
      const type = String(c.type || '').toLowerCase();
      let fine;
      if(c.tag === 'button') fine = within(['click', 'pointerdown']);
      else if(c.tag === 'select') fine = within(['change']);
      else if(c.tag === 'input' && ['checkbox', 'radio', 'file'].includes(type)) fine = within(['change']);
      else if(c.tag === 'input' || c.tag === 'textarea') fine = within(['input', 'change', 'keydown']);
      else if(c.tag === 'div') fine = within(['click']) && REVIEWED_NONBUTTON_CLICK.includes(name);
      else fine = false;
      if(!fine) offenders.push({ label, tag: c.tag, type, action: name, events: keys });
    });
  });
  ok("DELEG-02: every rendered control's action listens only to events its element fires once per gesture",
     offenders.length === 0, offenders.slice(0, 5));
}

/* The converted-button reset. A <button> that replaced a div, span or link must look exactly like
   it did: zero specificity (so .card, .row, .hist-item and .ex-body still win), and no colour of
   its own (the theme lives in the :root custom properties, CLAUDE.md). */
function f2CssRules(raw){
  const css = (String(raw).match(/<style[^>]*>([\s\S]*?)<\/style>/g) || []).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector: m[1].trim(), body: m[2] }));
}
function f2ColourProblems(body){
  const bad = [];
  if(/#[0-9a-fA-F]{3,8}\b/.test(body)) bad.push('hex colour');
  if(/\b(rgba?|hsla?)\(/.test(body)) bad.push('rgb()/hsl()');
  String(body).split(';').map(d => d.trim()).filter(Boolean).forEach(d => {
    const i = d.indexOf(':'); if(i < 0) return;
    const prop = d.slice(0, i).trim().toLowerCase(), val = d.slice(i + 1).trim().toLowerCase();
    if(/color$/.test(prop) || ['background', 'fill', 'stroke', 'box-shadow', 'text-shadow'].includes(prop)){
      if(!['inherit', 'none', 'transparent'].includes(val)) bad.push(prop + ':' + val);
    } else if(['border', 'outline'].includes(prop) || /^border-(top|right|bottom|left)$/.test(prop)){
      if(!/^(0|none)$/.test(val)) bad.push(prop + ':' + val);
    }
  });
  return bad;
}
{
  const rules = f2CssRules(F2_RAW);
  const found = {}, problems = {};
  [':where(button.tap)', ':where(button.tap-inline)'].forEach(sel => {
    const r = rules.filter(x => x.selector === sel);
    found[sel] = r.length;
    problems[sel] = r.flatMap(x => f2ColourProblems(x.body));
  });
  const synthetic = { hex: f2ColourProblems('color:#fff').length > 0, named: f2ColourProblems('background:red').length > 0,
                      clean: f2ColourProblems('background:none; border:0; color:inherit').length === 0 };
  ok('F2: the converted-button reset has zero specificity and no hard-coded colour',
     Object.values(found).every(n => n >= 1) && Object.values(problems).every(p => p.length === 0) && Object.values(synthetic).every(Boolean),
     { found, problems, synthetic });
}

/* Start tags in template SOURCE, walked to their closing `>` past any `${…}` (which may hold `>`). */
function f2SourceStartTags(text, names){
  const out = [];
  const re = new RegExp('<(' + names.join('|') + ')(?=[\\s>/])', 'g');
  let m;
  while((m = re.exec(text))){
    let i = m.index + m[0].length, depth = 0;
    while(i < text.length){
      const ch = text[i];
      if(ch === '$' && text[i + 1] === '{'){ depth++; i += 2; continue; }
      if(depth && ch === '{'){ depth++; i++; continue; }
      if(depth && ch === '}'){ depth--; i++; continue; }
      if(!depth && ch === '>') break;
      i++;
    }
    out.push({ tag: m[1], index: m.index, text: text.slice(m.index, i + 1) });
  }
  return out;
}
{
  const NONBUTTON = ['div', 'span', 'a', 'li', 'tr', 'td', 'label', 'p', 'section', 'img'];
  const clicks = name => f2Own(name) && F2_A[name] && typeof F2_A[name].click === 'function';
  const staticOffenders = text => f2SourceStartTags(text, NONBUTTON).flatMap(t => {
    const a = t.text.match(/data-action="([^"]*)"/);
    return a && clicks(a[1]) && !REVIEWED_NONBUTTON_CLICK.includes(a[1]) ? [t.tag + ' ' + a[1]] : [];
  });
  const stat = staticOffenders(f2StripJs(f2app.__src || '') + '\n' + f2Static(F2_RAW));
  const syntheticCaught = staticOffenders('<div class="row" data-action="go">').length === 1;
  const rendered = [];
  f2Corpus().forEach(({ label, html }) => controlsIn(html).forEach(c => {
    if(clicks(c.data.action) && c.tag !== 'button' && !REVIEWED_NONBUTTON_CLICK.includes(c.data.action)) rendered.push({ label, tag: c.tag, action: c.data.action });
  }));
  ok('DELEG-06: every control that acts on click is a button (the Ideas backdrop is the one reviewed exception)',
     stat.length === 0 && rendered.length === 0 && syntheticCaught,
     { static: stat.slice(0, 5), rendered: rendered.slice(0, 5), syntheticCaught });
}

/* D-11: a converted button's content stays valid phrasing content, so no <div> inside it, and any
   kicker() inside it is the block-span form. */
function f2TapRegions(text){
  const out = [];
  f2SourceStartTags(text, ['button']).forEach(t => {
    const cls = t.text.match(/\sclass="([^"]*)"/);
    const tokens = cls ? cls[1].split(/\s+/) : [];
    if(!tokens.includes('tap') && !tokens.includes('tap-inline')) return;
    const start = t.index, end = text.indexOf('</button>', start);
    out.push(text.slice(start, end < 0 ? text.length : end));
  });
  return out;
}
function f2TapRegionProblems(region){
  const bad = [];
  if(/<div[\s>]/.test(region)) bad.push('div inside');
  const re = /(?<![\w$.])kicker\(/g;
  let m;
  while((m = re.exec(region))){
    let i = m.index + m[0].length, depth = 1, argStart = i, lastArg = '';
    for(; i < region.length && depth; i++){
      const ch = region[i];
      if(ch === '(' || ch === '[' || ch === '{') depth++;
      else if(ch === ')' || ch === ']' || ch === '}'){ depth--; if(!depth){ lastArg = region.slice(argStart, i); break; } }
      else if(ch === ',' && depth === 1) argStart = i + 1;
    }
    if(!/^\s*(['"])span\1\s*$/.test(lastArg)) bad.push('kicker without span: ' + region.slice(m.index, i + 1));
  }
  return bad;
}
{
  const bad = f2TapRegions(F2_RAW).flatMap(f2TapRegionProblems);
  const synthetic = {
    divCaught: f2TapRegionProblems('<button class="tap"><div>x</div>').length === 1,
    kickerCaught: f2TapRegionProblems("<button class=\"tap\">${kicker('x')}").length === 1,
    spanPasses: f2TapRegionProblems("<button class=\"tap\">${kicker('x','span')}").length === 0,
    regionFound: f2TapRegions('<button class="card tap" data-action="go">a</button><button class="tapx">b</button>').length === 1,
  };
  ok('D-11: no converted button wraps a div, and every kicker inside one is the span form',
     bad.length === 0 && Object.values(synthetic).every(Boolean), { bad: bad.slice(0, 5), synthetic });
}

/* ── Plan 05-02: the Ideas sheet and Settings ── */
/* An id carrying every character that matters inside an attribute or an inline handler: a double
   quote, the single quote esc() does not escape, a tag opener and an ampersand. Ids arrive from sync
   or an imported backup, and validateBackup() never checks their type or content (T-5-02). Before
   Phase 5 such an id sat inside an inline handler's quotes. */
const HOSTILE = `i"1'<b>&x`;
const f2IdeasList = a => a.__sandbox.document.getElementById('ideas-list').innerHTML || '';

{
  const a = loadApp(APP_PATH);
  const cs = controlsIn(f2Static(F2_RAW));
  const names = ['openIdeas', 'closeIdeas', 'addIdea', 'copyIdeas'];
  const tags = {}, calls = {};
  names.forEach(n => { tags[n] = cs.filter(c => c.data.action === n).map(c => c.tag); calls[n] = spyOn(a, n); });
  let threw = null;
  try { names.forEach(n => { const c = cs.find(x => x.data.action === n); if(c) fireAction(a, 'click', fakeEl(c.data)); }); }
  catch(e){ threw = e.message; }
  ok('DELEG-02: the Ideas sheet opens, closes, adds and copies through the dispatcher',
     !threw && names.every(n => tags[n].length === 1 && tags[n][0] === 'button' && calls[n].length === 1 && calls[n][0].length === 0),
     { tags, calls, threw });
}
/* D-08: the backdrop wraps the sheet's controls, so it stays a div (no role, no tabindex) and its
   keyboard path is the sheet's Close button. dispatchAction resolves ANY tap inside the sheet that
   has no action of its own to the backdrop, so the wrapper's own `e.target === el` test is what
   keeps a tap on the textarea from closing the sheet (Pitfall 11: never contains()). */
{
  const a = loadApp(APP_PATH);
  const stat = f2Static(F2_RAW);
  const cs = controlsIn(stat).filter(c => c.data.action === 'ideasBackdrop');
  const startTag = (stat.match(/<[a-z]+\s[^>]*data-action="ideasBackdrop"[^>]*>/) || [''])[0];
  const closes = spyOn(a, 'closeIdeas');
  let threw = null, onSelf = -1, onChild = -1;
  try {
    const bd = fakeEl(cs[0] ? cs[0].data : { action: 'ideasBackdrop' });
    fireAction(a, 'click', bd);
    onSelf = closes.length;
    const child = fakeEl({}, { closest: sel => sel === '[data-action]' ? bd : null });
    fireAction(a, 'click', child);
    onChild = closes.length - onSelf;
  } catch(e){ threw = e.message; }
  ok('DELEG-06: the Ideas backdrop closes only on a tap on the backdrop itself',
     !threw && cs.length === 1 && cs[0].tag === 'div' && !/\s(tabindex|role)\s*=/.test(startTag) && onSelf === 1 && onChild === 0,
     { found: cs.length, tag: cs[0] && cs[0].tag, startTag, onSelf, onChild, threw });
}
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.DB.ideas = [{ id: HOSTILE, text:'hostile id', date: today, done:false, mtime:1 },
                { id:'i2', text:'plain', date: today, done:false, mtime:1 }];
  let threw = null, html = '', ctl = null;
  try {
    a.renderIdeasList();
    html = f2IdeasList(a);
    ctl = controlsIn(html).find(c => c.data.action === 'removeIdea' && c.data.id === HOSTILE) || null;
    if(ctl) fireAction(a, 'click', fakeEl(ctl.data));
  } catch(e){ threw = e.message; }
  const hostile = (a.DB.ideas || []).find(x => x.id === HOSTILE), plain = (a.DB.ideas || []).find(x => x.id === 'i2');
  ok('D-03: a hostile idea id round-trips through data-id and deletes the right idea',
     !threw && html.length > 0 && !html.includes('<b>') && !!ctl && !!hostile && !!hostile.deletedAt && !!plain && !plain.deletedAt,
     { threw, rawB: html.includes('<b>'), control: ctl, hostileDeleted: !!(hostile && hostile.deletedAt), plainDeleted: !!(plain && plain.deletedAt) });
}
/* A checkbox fires click, input and change for one tick. Only change may toggle, or one tick
   flips the idea three times (Pitfall 2). */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.DB.ideas = [{ id:'i2', text:'plain', date: today, done:false, mtime:1 }];
  let threw = null, c = null, afterClick = null, afterInput = null, afterChange = null;
  try {
    a.renderIdeasList();
    c = controlsIn(f2IdeasList(a)).find(x => x.data.action === 'toggleIdeaDone') || null;
    if(c){
      fireAction(a, 'click', fakeEl(c.data));  afterClick = a.DB.ideas[0].done;
      fireAction(a, 'input', fakeEl(c.data));  afterInput = a.DB.ideas[0].done;
      fireAction(a, 'change', fakeEl(c.data)); afterChange = a.DB.ideas[0].done;
    }
  } catch(e){ threw = e.message; }
  ok('DELEG-02: ticking an idea done fires once per change, and a click on the checkbox does nothing',
     !threw && !!c && c.tag === 'input' && c.type === 'checkbox' && c.data.id === 'i2'
       && afterClick === false && afterInput === false && afterChange === true,
     { threw, control: c, afterClick, afterInput, afterChange });
}
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.DB.ideas = [{ id:'i1', text:'first', date: today, done:false, mtime:1 },
                { id:'i2', text:'plain', date: today, done:false, mtime:1 }];
  let threw = null, save = null, cancel = null;
  try {
    a.renderIdeasList();
    const start = controlsIn(f2IdeasList(a)).find(x => x.data.action === 'startEditIdea' && x.data.id === 'i2');
    if(start) fireAction(a, 'click', fakeEl(start.data));
    const cs = controlsIn(f2IdeasList(a));
    save = cs.find(x => x.data.action === 'saveEditIdea') || null;
    cancel = cs.find(x => x.data.action === 'cancelEditIdea') || null;
    a.__sandbox.document.getElementById('idea-edit-i2').value = 'reworded';
    if(save) fireAction(a, 'click', fakeEl(save.data));
  } catch(e){ threw = e.message; }
  const i2 = (a.DB.ideas || []).find(x => x.id === 'i2'), i1 = (a.DB.ideas || []).find(x => x.id === 'i1');
  ok('DELEG-02: rewording an idea saves through the dispatcher',
     !threw && !!save && !!cancel && save.data.id === 'i2' && cancel.data.id === 'i2'
       && !!i2 && i2.text === 'reworded' && !!i1 && i1.text === 'first',
     { threw, save, cancel, text: i2 && i2.text });
}

/* D-02: the old two-statement handler (`setPetName(this.value);render()`) is one action that runs
   the whole chain, in order, once per change. */
{
  const a = loadApp(APP_PATH);
  a.DB = populatedDB(a);
  const order = [];
  let threw = null, cs = [], events = [];
  try {
    cs = controlsIn(a.viewData()).filter(x => x.data.action === 'setPetName');
    events = a.ACTIONS && a.ACTIONS.setPetName ? Object.keys(a.ACTIONS.setPetName) : [];
    a.__sandbox.setPetName = (...args) => { order.push(['setPetName', args]); };
    a.__sandbox.render = (...args) => { order.push(['render', args]); };
    if(cs[0]){
      fireAction(a, 'input', fakeEl(cs[0].data, { value: 'Mochi' }));
      fireAction(a, 'change', fakeEl(cs[0].data, { value: 'Mochi' }));
    }
  } catch(e){ threw = e.message; }
  ok('DELEG-02: the pet name saves and redraws on change through one action (D-02 chain)',
     !threw && cs.length === 1 && cs[0].tag === 'input' && JSON.stringify(events) === '["change"]'
       && JSON.stringify(order) === JSON.stringify([['setPetName', ['Mochi']], ['render', []]]),
     { threw, found: cs.length, events, order });
}
/* Import is two controls: a button that opens the picker by clicking the hidden file input (inside
   the tap, so the tap's user activation carries over, Pitfall 12), and the input, whose change runs
   the import. The picker's synthesized click on the input also reaches the dispatcher, and must do
   nothing (Pitfall 2). */
{
  const a = loadApp(APP_PATH);
  a.DB = populatedDB(a);
  let threw = null, pick = null, imp = null, opened = 0, afterPick = null, afterChange = null, sameEl = false;
  const imports = spyOn(a, 'importData');
  a.__sandbox.document.getElementById('imp').click = () => { opened++; };
  try {
    const cs = controlsIn(a.viewData());
    pick = cs.find(x => x.data.action === 'pickImportFile') || null;
    imp = cs.find(x => x.data.action === 'importData') || null;
    if(pick) fireAction(a, 'click', fakeEl(pick.data));
    afterPick = { opened, imports: imports.length };
    if(imp){
      const input = fakeEl(imp.data);
      fireAction(a, 'change', input);
      afterChange = imports.length;
      sameEl = !!imports[0] && imports[0].length === 1 && imports[0][0] === input;
      fireAction(a, 'click', input);
    }
  } catch(e){ threw = e.message; }
  ok('DELEG-02: Import backup opens the file picker, and choosing a file runs importData once',
     !threw && !!pick && pick.tag === 'button' && !!imp && imp.tag === 'input' && imp.type === 'file'
       && afterPick.opened === 1 && afterPick.imports === 0 && afterChange === 1 && sameEl && imports.length === 1 && opened === 1,
     { threw, pick, imp, afterPick, afterChange, sameEl, imports: imports.length, opened });
}
{
  const a = loadApp(APP_PATH);
  a.DB = populatedDB(a);
  const cs = () => controlsIn(a.viewData());
  let threw = null, kg = null, d3 = null, rm = null;
  const hobbies = (a.DB.hobbies || []).slice(), prod = JSON.stringify(a.DB.productivity || []);
  try {
    kg = cs().find(x => x.data.action === 'setUnit' && x.data.unit === 'kg') || null;
    if(kg) fireAction(a, 'click', fakeEl(kg.data));
    d3 = cs().find(x => x.data.action === 'setRoutineMode' && x.data.mode === '3day') || null;
    if(d3) fireAction(a, 'click', fakeEl(d3.data));
    rm = cs().find(x => x.data.action === 'removeItem' && x.data.cat === 'hobby') || null;
    if(rm) fireAction(a, 'click', fakeEl(rm.data));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: units, routine and list edits route through the dispatcher',
     !threw && hobbies.length >= 2 && !!kg && a.DB.unit === 'kg' && !!d3 && a.DB.routineMode === '3day'
       && !!rm && JSON.stringify(a.DB.hobbies) === JSON.stringify(hobbies.slice(1)) && JSON.stringify(a.DB.productivity || []) === prod,
     { threw, unit: a.DB.unit, routineMode: a.DB.routineMode, removeControl: rm, hobbiesBefore: hobbies.length, hobbiesAfter: (a.DB.hobbies || []).length });
}
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  /* Shaped as exEnsure() writes a row, and used by one session, because the card lists only
     exercises that have been logged. */
  a.DB.exercises = [a.touch({ id: HOSTILE, name: 'Hostile press', aliases: ['hostile press'] })];
  a.DB.sessions = [{ id:'s1', workout:'PUSH 1', date: today, endedAt:1, extras:{}, mtime:1,
                     entries:[{ name:'Hostile press', exId: HOSTILE, sets:[{ w:'100', r:'5', skipped:false }] }] }];
  const prompts = [];
  a.__sandbox.prompt = (...args) => { prompts.push(args); return ''; };
  let threw = null, html = '', ctl = null;
  try {
    html = a.viewData();
    ctl = controlsIn(html).find(x => x.data.action === 'renameExercise') || null;
    if(ctl) fireAction(a, 'click', fakeEl(ctl.data));
  } catch(e){ threw = e.message; }
  /* renameExercise prompts with a fixed message and the row's current name as the default. */
  ok('D-03: a hostile exercise id round-trips through data-id',
     !threw && html.includes('Hostile press') && !html.includes('<b>') && !!ctl && ctl.data.id === HOSTILE
       && prompts.length === 1 && prompts[0].some(x => String(x).includes('Hostile press')) && a.DB.exercises[0].name === 'Hostile press',
     { threw, rawB: html.includes('<b>'), control: ctl, prompts });
}

/* The Recently deleted and Version history headers were clickable divs. As buttons they take focus
   and toggle on Enter and Space natively; here each must open its card and, re-rendered, close it. */
const f2AppHtml = a => a.__sandbox.document.getElementById('app').innerHTML || '';
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.DB.weights = [{ date: today, value: 190, deletedAt: Date.now(), mtime: Date.now() }];
  const toggles = (name, note) => {
    const r = { before: f2AppHtml(a).includes(note) };
    const c1 = controlsIn(f2AppHtml(a)).find(x => x.data.action === name) || null;
    r.closedTag = c1 && c1.tag;
    if(c1) fireAction(a, 'click', fakeEl(c1.data));
    r.opened = f2AppHtml(a).includes(note);
    const c2 = controlsIn(f2AppHtml(a)).find(x => x.data.action === name) || null;
    r.openTag = c2 && c2.tag;
    if(c2) fireAction(a, 'click', fakeEl(c2.data));
    r.closed = !f2AppHtml(a).includes(note);
    r.ok = !r.before && r.closedTag === 'button' && r.opened && r.openTag === 'button' && r.closed;
    return r;
  };
  let threw = null, trash = null, versions = null;
  try {
    a.go('settings');
    trash = toggles('toggleTrash', 'Deleted items stay hidden here for 30 days');
    versions = toggles('toggleVersions', 'Restoring snapshots your current data first');
  } catch(e){ threw = e.message; }
  ok('DELEG-06: Recently deleted and Version history open and close from a button',
     !threw && !!trash && trash.ok && !!versions && versions.ok, { threw, trash, versions });
}
/* dataset values are strings; restoreSnapshot indexes an array and restoreDeleted compares kinds,
   so each must receive a NUMBER index (Pitfall 1). */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.DB.weights = [{ date: dayOff(-1), value: 191, mtime: 1 },
                  { date: today, value: 190, deletedAt: Date.now(), mtime: Date.now() }];
  let threw = null, del = null, snap = null, snapped = false;
  const restoredDel = spyOn(a, 'restoreDeleted'), restoredSnap = spyOn(a, 'restoreSnapshot');
  try {
    a.go('settings');
    a.__sandbox.toggleTrash();
    del = controlsIn(f2AppHtml(a)).find(x => x.data.action === 'restoreDeleted') || null;
    if(del) fireAction(a, 'click', fakeEl(del.data));
    a.__sandbox.toggleTrash();
    snapped = a.snapshotNow('f2') !== false;
    a.__sandbox.toggleVersions();
    snap = controlsIn(f2AppHtml(a)).find(x => x.data.action === 'restoreSnapshot') || null;
    if(snap) fireAction(a, 'click', fakeEl(snap.data));
  } catch(e){ threw = e.message; }
  const d = restoredDel[0] || [], s = restoredSnap[0] || [];
  ok('DELEG-02: restoring a deleted item and a snapshot pass numeric indexes',
     !threw && !!del && restoredDel.length === 1 && d.length === 2 && d[0] === 'weight' && typeof d[1] === 'number' && d[1] === 1
       && snapped && !!snap && restoredSnap.length === 1 && s.length === 1 && typeof s[0] === 'number' && s[0] === 0,
     { threw, restoredDel, restoredSnap, snapped, del, snap });
}
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  let threw = null, html = '', ctl = null;
  const restored = spyOn(a, 'restoreCloudVersion');
  try {
    a.SYNC.user = { email: 't@example.com' };
    a.go('settings');
    a.__sandbox.toggleVersions();
    a.cloudVersionList = [{ _id: HOSTILE, at: Date.now(), label: 'hostile', summary: {} }];
    a.render();
    html = f2AppHtml(a);
    ctl = controlsIn(html).find(x => x.data.action === 'restoreCloudVersion') || null;
    if(ctl) fireAction(a, 'click', fakeEl(ctl.data));
  } catch(e){ threw = e.message; }
  finally { a.SYNC.user = null; a.cloudVersionList = null; }
  ok('D-03: a hostile cloud version id round-trips through data-id',
     !threw && html.includes('hostile') && !html.includes('<b>') && !!ctl && ctl.data.id === HOSTILE
       && restored.length === 1 && restored[0].length === 1 && restored[0][0] === HOSTILE,
     { threw, rawB: html.includes('<b>'), control: ctl, restored });
}
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.__sandbox.firebase = {};
  let threw = null, signedOut = [], signedIn = [], reloads = 0;
  const signIns = spyOn(a, 'syncSignIn'), pushes = spyOn(a, 'pushNow'), outs = spyOn(a, 'syncSignOut');
  a.__sandbox.location.reload = () => { reloads++; };
  const click = (cs, name) => { const c = cs.find(x => x.data.action === name); if(c) fireAction(a, 'click', fakeEl(c.data)); return c ? c.tag : null; };
  try {
    a.go('settings');
    let cs = controlsIn(f2AppHtml(a));
    signedOut = [click(cs, 'syncSignIn'), click(cs, 'syncCreateAccount')];
    a.SYNC.user = { email: 't@example.com' };
    a.SYNC.needsUpdate = true;
    a.render();
    cs = controlsIn(f2AppHtml(a));
    signedIn = [click(cs, 'pushNow'), click(cs, 'syncSignOut'), click(cs, 'reload')];
  } catch(e){ threw = e.message; }
  finally { a.SYNC.user = null; a.SYNC.needsUpdate = false; a.__sandbox.firebase = undefined; }
  ok('DELEG-02: every Cloud Sync button runs its sync call through the dispatcher',
     !threw && signedOut.concat(signedIn).every(t => t === 'button')
       && JSON.stringify(signIns) === '[[false],[true]]' && JSON.stringify(pushes) === '[[false]]'
       && JSON.stringify(outs) === '[[]]' && reloads === 1,
     { threw, signedOut, signedIn, signIns, pushes, outs, reloads });
}

/* ── Plan 05-03: Care (Skin, Lawn, Sleep) and the lawn card Today shows ── */
/* skinOpenPhases is a Set of NUMBERS. A string index from the dataset would add '0' on the first
   tap and never find it again, so the phase would open and never close (Pitfall 1). */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  const r = {};
  let threw = null;
  const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
  try {
    a.go('care'); a.setSub('skin');
    const tab = find(c => c.data.action === 'skinSubTab' && c.data.sub === 'shaving');
    r.tab = tab && tab.tag;
    if(tab) fireAction(a, 'click', fakeEl(tab.data));
    r.guide = /Shaving Guide/.test(f2AppHtml(a));
    r.bodyBefore = f2AppHtml(a).includes('phase-body');
    const p1 = find(c => c.data.action === 'skinTogglePhase' && c.data.i === '0');
    r.phase = p1 && p1.tag;
    if(p1) fireAction(a, 'click', fakeEl(p1.data));
    r.opened = f2AppHtml(a).includes('phase-body');
    const p2 = find(c => c.data.action === 'skinTogglePhase' && c.data.i === '0');
    if(p2) fireAction(a, 'click', fakeEl(p2.data));
    r.closed = !f2AppHtml(a).includes('phase-body');
  } catch(e){ threw = e.message; }
  ok('DELEG-02: a shaving phase opens and closes through the dispatcher (numeric index)',
     !threw && r.tab === 'button' && r.guide && !r.bodyBefore && r.phase === 'button' && r.opened && r.closed, { threw, r });
}
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  const r = {};
  let threw = null;
  const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
  try {
    a.go('care'); a.setSub('skin');
    const wed0 = find(c => c.data.action === 'skinSelectDay' && c.data.day === 'Wed');
    r.before = wed0 && wed0.cls;
    if(wed0) fireAction(a, 'click', fakeEl(wed0.data));
    const wed1 = find(c => c.data.action === 'skinSelectDay' && c.data.day === 'Wed');
    r.after = wed1 && wed1.cls;
    r.tag = wed1 && wed1.tag;
    const shave = find(c => c.data.action === 'skinSubTab' && c.data.sub === 'shaving');
    if(shave) fireAction(a, 'click', fakeEl(shave.data));
    r.shaving = /Shaving Guide/.test(f2AppHtml(a));
    const routine = find(c => c.data.action === 'skinSubTab' && c.data.sub === 'routine');
    if(routine) fireAction(a, 'click', fakeEl(routine.data));
    r.routine = /<h1>Skincare<\/h1>/.test(f2AppHtml(a));
  } catch(e){ threw = e.message; }
  const tokens = s => String(s || '').split(/\s+/);
  ok("DELEG-02: Skin's day picker and sub-tabs switch through the dispatcher",
     !threw && r.before != null && !tokens(r.before).includes('active') && tokens(r.after).includes('active')
       && r.tag === 'button' && r.shaving && r.routine, { threw, r });
}
/* Enter-to-submit through the registry (RESEARCH Pattern 3, Pitfall 3). The box's action listens to
   keydown only and forwards Enter to searchLocation's click handler, so Enter searches exactly once,
   other keys and a click in the box do nothing, and the Find button still searches. Fired through
   the app's own document listeners, which proves the registration too. */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.DB.lawn = null;
  const calls = spyOn(a, 'searchLocation');
  const r = {};
  let threw = null;
  try {
    a.go('care'); a.setSub('lawn');
    const cs = controlsIn(f2AppHtml(a));
    const box = cs.find(c => c.data.action === 'enter' && c.data.enter === 'searchLocation') || null;
    const find = cs.find(c => c.data.action === 'searchLocation') || null;
    r.box = box && box.tag; r.find = find && find.tag;
    if(box){
      const el = fakeEl(box.data, { tagName: 'INPUT' });
      fireListener(a, 'keydown', el, { key: 'Enter' }); r.enter = calls.length;
      fireListener(a, 'keydown', el, { key: 'a' });     r.otherKey = calls.length;
      fireListener(a, 'click', el);                      r.click = calls.length;
    }
    if(find) fireListener(a, 'click', fakeEl(find.data));
    r.button = calls.length;
  } catch(e){ threw = e.message; }
  ok('DELEG-02: Enter in the location box searches once, other keys do nothing, and a click in the box does nothing',
     !threw && r.box === 'input' && r.find === 'button' && r.enter === 1 && r.otherKey === 1 && r.click === 1 && r.button === 2
       && calls.every(c => c.length === 0), { threw, r, calls });
}
/* T-5-11: data-enter may only name an OWN registry entry. The app's Object.prototype carries a
   planted click handler for the duration, so an inherited name that slipped past the own-key check
   would visibly run it. */
{
  const a = loadApp(APP_PATH);
  const proto = a.ACTIONS ? Object.getPrototypeOf(a.ACTIONS) : null;
  const ran = [];
  let threw = null;
  if(proto) proto.click = () => { ran.push('inherited'); };
  try {
    ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'nope', 'enter'].forEach(n =>
      fireAction(a, 'keydown', fakeEl({ action: 'enter', enter: n }), { key: 'Enter' }));
  } catch(e){ threw = e.message; }
  finally { if(proto) delete proto.click; }
  ok('F2: Enter runs only an own registry entry named by data-enter', !!proto && !threw && ran.length === 0, { threw, ran });
}
/* The rest of Care → Lawn: each button reaches its function with the arguments the old handler
   passed, and each of the two weather buttons is wired on its own. */
{
  const a = loadApp(APP_PATH);
  const names = ['useMyLocation', 'changeLawnLoc', 'fetchWeather', 'logLawnPastDate', 'toggleLawnOverride'];
  const calls = {};
  names.forEach(n => { calls[n] = spyOn(a, n); });
  const r = {};
  let threw = null;
  const clickAll = (html, pred) => controlsIn(html).filter(pred).map(c => { fireAction(a, 'click', fakeEl(c.data)); return c.tag; });
  try {
    a.DB = a.blank();
    a.DB.lawn = null;
    r.setup = clickAll(a.__sandbox.viewLawn(), c => c.data.action === 'useMyLocation');
    setup(a, { mowedDaysAgo: 1, wateredDaysAgo: 7, wx: null });
    r.load = clickAll(a.__sandbox.viewLawn(), c => c.data.action === 'fetchWeather');
    setup(a, { mowedDaysAgo: 1, wateredDaysAgo: 7, wx: {} });
    const full = a.__sandbox.viewLawn();
    r.refresh = clickAll(full, c => c.data.action === 'fetchWeather');
    r.change = clickAll(full, c => c.data.action === 'changeLawnLoc');
    r.picker = clickAll(full, c => c.data.action === 'logLawnPastDate');
    r.override = clickAll(full, c => c.data.action === 'toggleLawnOverride');
  } catch(e){ threw = e.message; }
  const got = {};
  names.forEach(n => { got[n] = JSON.stringify(calls[n]); });
  ok('DELEG-02: location, weather, the date picker and overrides run through the dispatcher with their arguments',
     !threw && [r.setup, r.load, r.refresh, r.change, r.picker, r.override].every(t => t && t.length && t.every(x => x === 'button'))
       && r.load.length === 1 && r.refresh.length === 1
       && got.useMyLocation === '[[]]' && got.changeLawnLoc === '[[]]' && got.fetchWeather === '[[],[]]'
       && got.logLawnPastDate === '[["watered"],["mowed"]]' && got.toggleLawnOverride === '[["water"],["mow"]]',
     { threw, r, got });
}
/* toggleLawnLog(action, iso) logs `iso`, or TODAY when iso is absent. A pill must pass its own date
   and a card button must pass nothing, never an `undefined` second argument (T-5-12). */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  setup(a, { mowedDaysAgo: 1, wateredDaysAgo: 7, wx:{} });
  const calls = spyOn(a, 'toggleLawnLog');
  const r = {};
  let threw = null;
  try {
    const pill = controlsIn(a.lawnHistory()).find(c => c.data.action === 'toggleLawnLog' && c.data.which === 'mowed' && c.data.iso === dayOff(-3)) || null;
    r.pill = pill && pill.data;
    if(pill) fireAction(a, 'click', fakeEl(pill.data));
    const btn = controlsIn(a.cLawnCard(true)).find(c => c.data.action === 'toggleLawnLog' && c.data.which === 'watered') || null;
    r.btn = btn && btn.data;
    if(btn) fireAction(a, 'click', fakeEl(btn.data));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: a lawn history pill logs its own date, and a lawn card button logs today (arity preserved)',
     !threw && !!r.pill && !!r.btn && calls.length === 2
       && calls[0].length === 2 && calls[0][0] === 'mowed' && calls[0][1] === dayOff(-3)
       && calls[1].length === 1 && calls[1][0] === 'watered', { threw, r, calls });
}
/* The heads-up card and the compact card's header were clickable divs. As buttons they take focus
   and open Care → Lawn on Enter and Space natively (D-11 keeps their content block spans). */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  const calls = spyOn(a, 'goSub');
  const r = {};
  let threw = null;
  const opener = html => controlsIn(html).filter(c => c.data.action === 'goSub');
  try {
    /* (a) mowing is due today: the compact card shows its header row */
    setup(a, { mowedDaysAgo: 9, wateredDaysAgo: 1, wx:{ precipByOffset:{ '-2':0.4 } } });
    r.mowDue = a.lawnStatus().mow.recommend === true;
    const compactHtml = a.cLawnCard();
    r.compactIsHeadsUp = /heads up/.test(compactHtml);
    const compact = opener(compactHtml);
    r.compact = compact.map(c => ({ tag: c.tag, cls: c.cls, tab: c.data.tab, sub: c.data.sub }));
    if(compact.length === 1) fireAction(a, 'click', fakeEl(compact[0].data));
    /* (b) nothing to do today (rain today pulls the mow in to day 2, and watering is recent): the
       whole card is the heads-up */
    setup(a, { mowedDaysAgo: 5, wateredDaysAgo: 1, wx:{ precipByOffset:{ 0:0.6 } } });
    const st = a.lawnStatus(), f = a.mowForecast();
    r.quietToday = !st.water.recommend && !st.mow.recommend && !st.water.unknown && !st.mow.unknown;
    r.nextMow = f && f.next && f.next.k;
    const headsHtml = a.cLawnCard();
    r.headsUp = /heads up/.test(headsHtml);
    const heads = opener(headsHtml);
    r.heads = heads.map(c => ({ tag: c.tag, cls: c.cls, tab: c.data.tab, sub: c.data.sub }));
    r.wholeCard = /^\s*<button class="card tap"/.test(headsHtml);
    if(heads.length === 1) fireAction(a, 'click', fakeEl(heads[0].data));
  } catch(e){ threw = e.message; }
  const isOpener = list => list.length === 1 && list[0].tag === 'button' && list[0].tab === 'care' && list[0].sub === 'lawn';
  ok("DELEG-06: the lawn heads-up card and the compact card's header open Care → Lawn from a button",
     !threw && r.mowDue && !r.compactIsHeadsUp && isOpener(r.compact)
       && r.quietToday && r.nextMow >= 1 && r.nextMow <= 3 && r.headsUp && isOpener(r.heads) && r.wholeCard
       && JSON.stringify(calls) === '[["care","lawn"],["care","lawn"]]', { threw, r, calls });
}
/* kicker(t) must stay byte-identical (every existing caller); kicker(t, 'span') is the same element
   as a block span, for use inside a converted button (D-11). */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  setup(a, { mowedDaysAgo: 5, wateredDaysAgo: 1, wx:{ precipByOffset:{ 0:0.6 } } });
  const STYLE = 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px';
  const r = {
    div: a.viewSleep().includes(`<div class="muted" style="${STYLE}">Last 7 days</div>`),
    span: a.cLawnCard().includes(`<span class="muted" style="display:block;${STYLE}">Lawn · heads up</span>`),
  };
  ok("F2: kicker() without a tag is unchanged, and kicker(t, 'span') is the same element as a block span", r.div && r.span, r);
}

/* ── Plan 05-04: Train → History, Progress and Cardio ── */
/* A fresh instance with populatedDB on Train → History. `renderWeekReview` renders inside
   `viewHistory`, so the week review's controls are read from the History screen. */
function f2History(){
  const a = loadApp(APP_PATH);
  a.DB = populatedDB(a);
  a.go('train'); a.setSub('history');
  return a;
}
/* The start tag of the first control in `html` whose data-action is `name`, as source text. */
function f2StartTag(html, name){
  const m = String(html).match(new RegExp('<[a-zA-Z][^>]*data-action="' + name + '"[^>]*>'));
  return m ? m[0] : '';
}
/* Pitfalls 1 and 10: weekShift adds its argument to a number, so a string offset makes the title
   NaN. At offset 0 the next button is disabled, and the dispatcher must leave it inert. */
{
  const a = f2History();
  const r = {};
  let threw = null;
  const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
  try {
    const next = find(c => c.data.action === 'weekShift' && c.data.d === '1');
    r.next = next && { tag: next.tag, disabled: next.disabled };
    if(next) fireAction(a, 'click', fakeEl(next.data, { disabled: next.disabled }));
    r.stillThisWeek = f2AppHtml(a).includes('>This week<');
    const back = find(c => c.data.action === 'weekShift' && c.data.d === '-1');
    r.back = back && back.tag;
    if(back) fireAction(a, 'click', fakeEl(back.data));
    r.lastWeek = f2AppHtml(a).includes('>Last week<');
    r.nan = /NaN/.test(f2AppHtml(a));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: the week review steps back a week with a numeric offset, and the disabled next button does nothing',
     !threw && !!r.next && r.next.tag === 'button' && r.next.disabled === true && r.stillThisWeek
       && r.back === 'button' && r.lastWeek && !r.nan, { threw, r });
}
/* Pitfall 1: toggleHist compares openHist === i, so a string index opens a row that never closes. */
{
  const a = f2History();
  const r = {};
  let threw = null;
  const first = () => controlsIn(f2AppHtml(a)).find(c => c.data.action === 'toggleHist') || null;
  try {
    const c1 = first();
    r.tag = c1 && c1.tag; r.idx = c1 && c1.data.idx;
    r.before = f2AppHtml(a).includes('hist-detail');
    if(c1) fireAction(a, 'click', fakeEl(c1.data));
    r.opened = f2AppHtml(a).includes('hist-detail');
    const c2 = first();
    r.sameRow = !!c2 && c2.data.idx === r.idx;
    if(c2) fireAction(a, 'click', fakeEl(c2.data));
    r.closed = !f2AppHtml(a).includes('hist-detail');
  } catch(e){ threw = e.message; }
  ok('DELEG-02: a history row opens and closes again through the dispatcher (numeric index)',
     !threw && r.tag === 'button' && !r.before && r.opened && r.sameRow && r.closed, { threw, r });
}
{
  const a = f2History();
  const r = {};
  let threw = null;
  const iso = dayOff(-1);
  const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
  try {
    const open = find(c => c.data.action === 'editJournal' && c.data.iso === iso);
    r.open = open && { tag: open.tag, cls: open.cls };
    if(open) fireAction(a, 'click', fakeEl(open.data));
    r.textarea = f2AppHtml(a).includes(`<textarea id="journal-edit-${iso}"`);
    const ta = find(c => c.data.action === 'saveJournalFor');
    r.ta = ta && { tag: ta.tag, iso: ta.data.iso };
    if(ta) fireAction(a, 'input', fakeEl(ta.data, { value: 'note text' }));
    r.saved = a.DB.journal[iso];
    const done = find(c => c.data.action === 'closeJournalEdit');
    r.done = done && done.tag;
    if(done) fireAction(a, 'click', fakeEl(done.data));
    r.closed = !f2AppHtml(a).includes('<textarea id="journal-edit-');
  } catch(e){ threw = e.message; }
  ok("DELEG-02: a day's journal note opens, saves with its date, and closes through the dispatcher",
     !threw && !!r.open && r.open.tag === 'button' && r.open.cls.split(/\s+/).includes('tap-inline') && r.textarea
       && !!r.ta && r.ta.tag === 'textarea' && r.ta.iso === iso && r.saved === 'note text' && r.done === 'button' && r.closed,
     { threw, r });
}
{
  const a = f2History();
  const r = {};
  let threw = null;
  const iso = dayOff(-1);
  const liveOn = () => a.DB.hobbyLog.filter(h => h.date === iso && !h.deletedAt).length;
  const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
  try {
    const open = find(c => c.data.action === 'openActivityAdd' && c.data.iso === iso);
    r.open = open && { tag: open.tag, cls: open.cls };
    if(open) fireAction(a, 'click', fakeEl(open.data));
    r.panel = f2AppHtml(a).includes('id="act-item"');
    const cat = find(c => c.data.action === 'setActAddCat' && c.data.cat === 'hobby');
    r.cat = cat && cat.tag;
    const item = (a.DB.hobbies || []).find(h => !a.DB.hobbyLog.some(x => x.date === iso && x.item === h));
    r.item = item;
    a.__sandbox.document.getElementById('act-item').value = item;
    const before = liveOn();
    const add = find(c => c.data.action === 'addActivityFor' && c.data.iso === iso);
    r.add = add && add.tag;
    if(add) fireAction(a, 'click', fakeEl(add.data));
    r.added = liveOn() - before;
    r.newRow = a.DB.hobbyLog.some(h => h.date === iso && h.item === item && !h.deletedAt);
    const tag = f2StartTag(f2AppHtml(a), 'removeActivity');
    r.xTag = tag;
    const x = find(c => c.data.action === 'removeActivity');
    r.x = x && { tag: x.tag, idx: x.data.idx };
    if(x) fireAction(a, 'click', fakeEl(x.data));
    r.removed = !!x && !!a.DB.hobbyLog[+x.data.idx] && !!a.DB.hobbyLog[+x.data.idx].deletedAt;
    r.oneLeft = liveOn() === before;
  } catch(e){ threw = e.message; }
  ok("DELEG-02: logging and removing a day's activity goes through the dispatcher",
     !threw && !!r.open && r.open.tag === 'button' && r.open.cls.split(/\s+/).includes('tap-inline') && r.panel
       && r.cat === 'button' && !!r.item && r.add === 'button' && r.added === 1 && r.newRow
       && !!r.x && r.x.tag === 'button' && /^<button\b/.test(r.xTag) && /\saria-label="[^"]+"/.test(r.xTag)
       && r.removed && r.oneLeft, { threw, r });
}
/* Pitfall 5: the date input sits inside a <label>. A tap on the label clicks the input, so the action
   lives on the input's change alone and never on the label. */
{
  const a = f2History();
  const r = {};
  let threw = null;
  const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
  const target = dayOff(-8);
  try {
    const row = find(c => c.data.action === 'toggleHist');
    if(row) fireAction(a, 'click', fakeEl(row.data));
    const html = f2AppHtml(a);
    r.labels = controlsIn(html).filter(c => c.tag === 'label').length;
    const d = find(c => c.data.action === 'changeSessionDate');
    r.d = d && { tag: d.tag, type: d.type, idx: d.data.idx };
    const s = d && a.DB.sessions[+d.data.idx];
    r.id = s && s.id;
    if(d) fireAction(a, 'change', fakeEl(d.data, { value: target }));
    r.moved = !!r.id && a.DB.sessions.find(x => x.id === r.id).date === target;
    /* Once per change, with a number: click and input on the same element do nothing. */
    const d2 = find(c => c.data.action === 'changeSessionDate');
    const calls = spyOn(a, 'changeSessionDate');
    if(d2){
      const el = fakeEl(d2.data, { value: dayOff(-10) });
      fireAction(a, 'click', el); fireAction(a, 'input', el);
      r.stray = calls.length;
      fireAction(a, 'change', el);
    }
    r.calls = calls;
  } catch(e){ threw = e.message; }
  ok("DELEG-02: a past session's date changes once, from the date input, not its label",
     !threw && r.labels === 0 && !!r.d && r.d.tag === 'input' && r.d.type === 'date' && r.moved
       && r.stray === 0 && r.calls.length === 1 && r.calls[0].length === 2 && typeof r.calls[0][0] === 'number'
       && r.calls[0][1] === dayOff(-10), { threw, r });
}
{
  const a = f2History();
  const r = {};
  let threw = null;
  const calls = spyOn(a, 'startBackdate');
  const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
  try {
    r.before = controlsIn(f2AppHtml(a)).filter(c => c.data.action === 'startBackdate').length;
    const t = find(c => c.data.action === 'toggleBackdate');
    r.toggle = t && t.tag;
    if(t) fireAction(a, 'click', fakeEl(t.data));
    const picks = controlsIn(f2AppHtml(a)).filter(c => c.data.action === 'startBackdate');
    r.picks = picks.map(c => c.tag + ':' + c.data.name);
    const p = picks.find(c => c.data.name === 'PUSH 1');
    if(p) fireAction(a, 'click', fakeEl(p.data));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: Add a past workout opens the picker and starts the chosen program',
     !threw && r.before === 0 && r.toggle === 'button' && r.picks.length > 0 && r.picks.every(x => x.startsWith('button:'))
       && JSON.stringify(calls) === '[["PUSH 1"]]', { threw, r, calls });
}
/* The rest of History: each control reaches its function with the arguments the old handler passed
   (a session's index as a number, the category as a string, nothing for Done). */
{
  const a = f2History();
  const names = ['editSession', 'deleteSession', 'setActAddCat', 'cancelActivityAdd'];
  const r = {};
  let threw = null;
  const clickAll = (pred) => controlsIn(f2AppHtml(a)).filter(pred).map(c => { fireAction(a, 'click', fakeEl(c.data)); return c.tag; });
  let calls = {};
  try {
    a.__sandbox.toggleHist(3);
    a.__sandbox.openActivityAdd(dayOff(-1));
    names.forEach(n => { calls[n] = spyOn(a, n); });
    r.edit = clickAll(c => c.data.action === 'editSession');
    r.del = clickAll(c => c.data.action === 'deleteSession');
    r.cat = clickAll(c => c.data.action === 'setActAddCat' && c.data.cat === 'productivity');
    r.cancel = clickAll(c => c.data.action === 'cancelActivityAdd');
  } catch(e){ threw = e.message; }
  const got = {};
  names.forEach(n => { got[n] = JSON.stringify(calls[n]); });
  ok('DELEG-02: editing, deleting, the activity category and Done in History run with their arguments',
     !threw && [r.edit, r.del, r.cat, r.cancel].every(t => t && t.length === 1 && t[0] === 'button')
       && got.editSession === '[[3]]' && got.deleteSession === '[[3]]'
       && got.setActAddCat === '[["productivity"]]' && got.cancelActivityAdd === '[[]]', { threw, r, got });
}
/* D-09: a session's date lands in the date input's value attribute. validateBackup() never checks a
   date's content, so a hand-edited backup can put a quote and a tag in it. */
{
  const a = f2History();
  const bad = '2026-08-01"><b>x';
  a.DB.sessions.push({ id: 'sh', workout: 'PUSH 1', date: bad, endedAt: 9, extras: {}, entries: [] });
  const r = {};
  let threw = null;
  try {
    a.__sandbox.toggleHist(a.DB.sessions.length - 1);
    const html = f2AppHtml(a);
    r.open = html.includes('data-action="changeSessionDate" data-idx="' + (a.DB.sessions.length - 1) + '"');
    r.rawB = html.includes('<b>x');
    r.escaped = html.includes('value="2026-08-01&quot;&gt;&lt;b&gt;x"');
  } catch(e){ threw = e.message; }
  ok("D-09: a hostile session date stays inside the date input's value attribute",
     !threw && r.open && !r.rawB && r.escaped, { threw, r });
}
/* A fresh instance with populatedDB on Train → Progress, on the body sub unless `sub` names another. */
function f2Progress(sub){
  const a = loadApp(APP_PATH);
  a.DB = populatedDB(a);
  a.go('train'); a.setSub('progress');
  if(sub) a.__sandbox.progSubTab(sub);
  return a;
}
/* setRange stores its argument and rangeSeg compares chartRange === 90, so a string range leaves
   every segment inactive. */
{
  const a = f2Progress();
  const r = {};
  let threw = null;
  const range = html => controlsIn(html).filter(c => c.data.action === 'setRange');
  try {
    const before = range(f2AppHtml(a));
    r.before = before.map(c => c.data.range + ':' + c.cls);
    const c90 = before.find(c => c.data.range === '90');
    if(c90) fireAction(a, 'click', fakeEl(c90.data));
    const after = range(a.__sandbox.viewWeight());
    r.after = after.map(c => c.data.range + ':' + c.cls);
    r.tags = after.map(c => c.tag);
  } catch(e){ threw = e.message; }
  const active = list => (list || []).filter(x => x.split(':')[1].split(/\s+/).includes('active')).map(x => x.split(':')[0]);
  ok('DELEG-02: a range button activates its own segment (numeric range)',
     !threw && r.before.length === 4 && JSON.stringify(active(r.before)) === '["30"]'
       && JSON.stringify(active(r.after)) === '["90"]' && r.tags.every(t => t === 'button'), { threw, r });
}
{
  const a = f2Progress();
  const r = {};
  let threw = null;
  const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
  let weights = [], pets = [];
  try {
    const subs = controlsIn(f2AppHtml(a)).filter(c => c.data.action === 'progSubTab');
    r.subs = subs.map(c => c.tag + ':' + c.data.sub);
    const strength = subs.find(c => c.data.sub === 'strength');
    if(strength) fireAction(a, 'click', fakeEl(strength.data));
    const s2 = find(c => c.data.action === 'progSubTab' && c.data.sub === 'strength');
    r.strengthActive = !!s2 && s2.cls.split(/\s+/).includes('active');
    const body = find(c => c.data.action === 'progSubTab' && c.data.sub === 'body');
    if(body) fireAction(a, 'click', fakeEl(body.data));
    weights = spyOn(a, 'logWeight');
    pets = spyOn(a, 'logPetWeight');
    const log = find(c => c.data.action === 'logWeight');
    r.log = log && log.tag;
    if(log) fireAction(a, 'click', fakeEl(log.data));
    const pet = find(c => c.data.action === 'progSubTab' && c.data.sub === 'pet');
    if(pet) fireAction(a, 'click', fakeEl(pet.data));
    const plog = find(c => c.data.action === 'logPetWeight');
    r.plog = plog && { tag: plog.tag, data: plog.data };
    if(plog) fireAction(a, 'click', fakeEl(plog.data));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: the Progress sub-tabs and both Log buttons route through the dispatcher',
     !threw && r.subs.length === 5 && r.subs.every(x => x.startsWith('button:')) && r.strengthActive
       && r.log === 'button' && JSON.stringify(weights) === '[[]]'
       && !!r.plog && r.plog.tag === 'button' && JSON.stringify(pets) === '[["pet-input","pet-date"]]', { threw, r, weights, pets });
}
/* logPetWeight(elId, dateElId) is shared with Today's weigh-in row (plan 05-05), whose control names
   only its input. A control with no data-date-el must pass exactly one argument, never an undefined
   second one. Today is not converted yet, so the element here is a stand-in with that shape. */
{
  const a = loadApp(APP_PATH);
  const calls = spyOn(a, 'logPetWeight');
  let threw = null;
  try {
    fireAction(a, 'click', fakeEl({ action: 'logPetWeight', input: 'today-pet' }));
    fireAction(a, 'click', fakeEl({ action: 'logPetWeight', input: 'pet-input', dateEl: 'pet-date' }));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: the shared logPetWeight action passes one argument when the control names no date element',
     !threw && calls.length === 2 && calls[0].length === 1 && calls[0][0] === 'today-pet'
       && JSON.stringify(calls[1]) === '["pet-input","pet-date"]', { threw, calls });
}
{
  const a = f2Progress('strength');
  const r = {};
  let threw = null;
  const sels = spyOn(a, 'selectExercise');
  let prs = [];
  try {
    const html = f2AppHtml(a);
    const cs = controlsIn(html);
    const sel = cs.find(c => c.data.action === 'selectExercise');
    r.sel = sel && { tag: sel.tag, events: Object.keys(a.ACTIONS.selectExercise || {}) };
    const opts = [...html.matchAll(/<option value="([^"]*)"/g)].map(m => m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    r.value = opts[opts.length - 1];
    if(sel){
      const el = fakeEl(sel.data, { value: r.value });
      fireAction(a, 'click', el); fireAction(a, 'input', el);
      fireAction(a, 'change', el);
    }
    r.sels = JSON.stringify(sels);
    prs = spyOn(a, 'selectPR');
    const pr = cs.find(c => c.data.action === 'selectPR');
    r.pr = pr && pr.tag;
    if(pr) fireAction(a, 'click', fakeEl(pr.data));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: picking an exercise and a PR row select through the dispatcher',
     !threw && !!r.sel && r.sel.tag === 'select' && JSON.stringify(r.sel.events) === '["change"]'
       && !!r.value && r.sels === JSON.stringify([[r.value]])
       && r.pr === 'button' && prs.length === 1 && prs[0].length === 1 && prs[0][0] === 0, { threw, r, prs });
}
{
  const a = f2Progress();
  const r = {};
  let threw = null;
  const rm = spyOn(a, 'rmWeight'), rmp = spyOn(a, 'rmPetWeight');
  try {
    const w = controlsIn(f2AppHtml(a)).find(c => c.data.action === 'rmWeight');
    r.w = w && w.tag;
    if(w) fireAction(a, 'click', fakeEl(w.data));
    a.__sandbox.progSubTab('pet');
    r.pets = a.DB.petWeights.filter(x => !x.deletedAt).length;
    const p = controlsIn(f2AppHtml(a)).find(c => c.data.action === 'rmPetWeight');
    r.p = p && p.tag;
    if(p) fireAction(a, 'click', fakeEl(p.data));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: deleting a weigh-in passes a numeric index',
     !threw && r.w === 'button' && JSON.stringify(rm) === '[[2]]' && typeof rm[0][0] === 'number'
       && r.pets > 0 && r.p === 'button' && JSON.stringify(rmp) === '[[1]]' && typeof rmp[0][0] === 'number', { threw, r, rm, rmp });
}
/* T-5-02: a cardio id arrives from a Strava import, sync or a backup. It used to sit inside the
   inline handler's single quotes, where esc() does not reach. */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.DB.cardio = [{ id: HOSTILE, date: dayOff(-1), type: 'Longboard', minutes: 20, distanceKm: 0, note: '', mtime: 1 },
                 { id: 'c2', date: dayOff(-2), type: 'Walk', minutes: 30, distanceKm: 0, note: '', mtime: 1 }];
  const r = {};
  let threw = null;
  try {
    a.go('train'); a.setSub('cardio');
    const html = a.__sandbox.viewCardio();
    r.rawB = html.includes('<b>');
    const del = controlsIn(html).filter(c => c.data.action === 'removeCardio');
    r.ids = del.map(c => c.data.id);
    const h = del.find(c => c.data.id === HOSTILE);
    r.tag = h && h.tag;
    if(h) fireAction(a, 'click', fakeEl(h.data));
    r.hostileDeleted = !!a.DB.cardio.find(c => c.id === HOSTILE).deletedAt;
    r.c2Live = !a.DB.cardio.find(c => c.id === 'c2').deletedAt;
  } catch(e){ threw = e.message; }
  ok('D-03: a hostile cardio id round-trips through data-id and deletes the right session',
     !threw && !r.rawB && r.ids.length === 2 && r.tag === 'button' && r.hostileDeleted && r.c2Live, { threw, r });
}
/* The picker button clicks the hidden file input inside the tap; the input acts on change alone, so
   the synthesized click does nothing and a chosen file imports once. */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  const r = {};
  let threw = null;
  let picks = [], files = [], adds = [];
  try {
    a.go('train'); a.setSub('cardio');
    const cs = controlsIn(f2AppHtml(a));
    picks = spyOn(a, 'pickCardioFile'); files = spyOn(a, 'handleCardioFile'); adds = spyOn(a, 'addCardio');
    const pick = cs.find(c => c.data.action === 'pickCardioFile');
    const inp = cs.find(c => c.data.action === 'handleCardioFile');
    r.pick = pick && pick.tag; r.inp = inp && { tag: inp.tag, type: inp.type };
    if(pick) fireAction(a, 'click', fakeEl(pick.data));
    r.afterPick = [picks.length, files.length];
    if(inp){
      const el = fakeEl(inp.data);
      fireAction(a, 'change', el);
      r.sameEl = files.length === 1 && files[0].length === 1 && files[0][0] === el;
      fireAction(a, 'click', el);
    }
    r.after = [picks.length, files.length];
    const add = cs.find(c => c.data.action === 'addCardio');
    r.add = add && add.tag;
    if(add) fireAction(a, 'click', fakeEl(add.data));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: the Strava file picker opens from its button, and choosing a file runs the handler once',
     !threw && r.pick === 'button' && !!r.inp && r.inp.tag === 'input' && r.inp.type === 'file'
       && JSON.stringify(r.afterPick) === '[1,0]' && r.sameEl && JSON.stringify(r.after) === '[1,1]'
       && r.add === 'button' && JSON.stringify(adds) === '[[]]', { threw, r, adds });
}

/* ── Plan 05-05: Today ── */
/* The frozen clock is Friday 12:00 Chicago: a workout day, and the afternoon card order (no week
   card; the weigh-in card is closed until toggled). populatedDB's last live session is PUSH 2, so
   the fixed next workout is LEGS 2. */
function f2Today(seed){
  const a = loadApp(APP_PATH);
  a.DB = populatedDB(a);
  if(seed) seed(a);
  a.go('today');
  return a;
}
/* 4-day mode with a Pull day last: nextWorkout() returns SPECIALIZED, so the card offers the five
   focus options. */
/* This instance's clock at 20:00 Chicago on the frozen calendar day (the evening card order). */
function f2Evening(a){
  const ms = Date.parse('2026-08-08T01:00:00Z'), Base = a.__sandbox.Date;
  function Evening(...args){
    if(!new.target) return new Base(ms).toString();
    return args.length ? new Base(...args) : new Base(ms);
  }
  Evening.prototype = Base.prototype;
  Evening.now = () => ms; Evening.parse = Base.parse; Evening.UTC = Base.UTC;
  a.__sandbox.Date = Evening;
}
function f2SeedSpecialized(a){
  a.DB.routineMode = '4day';
  a.DB.sessions.push({ id:'s6', workout:'PULL 1', date:dayOff(-1), endedAt:6, extras:{},
    entries:[{ name:'Barbell row', sets:[{ w:'135', r:'8', skipped:false }] }] });
}
{
  const r = {};
  let threw = null;
  let starts = [], skips = [], sStarts = [], sSkips = [];
  try {
    const a = f2Today();
    starts = spyOn(a, 'startWorkout'); skips = spyOn(a, 'skipDay');
    const cs = controlsIn(f2AppHtml(a));
    r.next = a.__sandbox.nextWorkout();
    const st = cs.filter(c => c.data.action === 'startWorkout'), sk = cs.filter(c => c.data.action === 'skipDay');
    r.fixed = { st: st.map(c => c.tag + ':' + c.data.name), sk: sk.map(c => c.tag + ':' + c.data.name) };
    st.forEach(c => fireAction(a, 'click', fakeEl(c.data)));
    sk.forEach(c => fireAction(a, 'click', fakeEl(c.data)));

    const b = f2Today(f2SeedSpecialized);
    sStarts = spyOn(b, 'startWorkout'); sSkips = spyOn(b, 'skipDay');
    const bs = controlsIn(f2AppHtml(b));
    r.sNext = b.__sandbox.nextWorkout();
    const opts = bs.filter(c => c.data.action === 'startWorkout');
    r.opts = opts.map(c => c.tag + ':' + c.data.name);
    opts.forEach(c => fireAction(b, 'click', fakeEl(c.data)));
    bs.filter(c => c.data.action === 'skipDay').forEach(c => fireAction(b, 'click', fakeEl(c.data)));
    r.PROGRAM = Object.keys(b.PROGRAM || {});
  } catch(e){ threw = e.message; }
  const inProgram = n => (r.PROGRAM || []).includes(n);
  const optNames = (r.opts || []).map(x => x.slice(x.indexOf(':') + 1));
  ok('DELEG-02: Start and Skip on Today pass the workout name through data-name',
     !threw && r.next === 'LEGS 2' && JSON.stringify(r.fixed.st) === '["button:LEGS 2"]' && JSON.stringify(r.fixed.sk) === '["button:LEGS 2"]'
       && JSON.stringify(starts) === '[["LEGS 2"]]' && JSON.stringify(skips) === '[["LEGS 2"]]' && inProgram('LEGS 2')
       && r.sNext === 'SPECIALIZED' && optNames.length === 6 && new Set(optNames).size === 6 && optNames.includes('SPECIALIZED — JOINTS')
       && optNames.every(n => n.indexOf('SPECIALIZED — ') === 0 && inProgram(n)) && r.opts.every(x => x.startsWith('button:'))
       && optNames.includes('SPECIALIZED — CHEST & TRICEPS')
       && JSON.stringify(sStarts) === JSON.stringify(optNames.map(n => [n])) && JSON.stringify(sSkips) === '[["SPECIALIZED"]]',
     { threw, r, starts, skips, sStarts, sSkips });
}
{
  const r = {};
  let threw = null;
  try {
    const a = f2Today(a => { a.DB.draft = fullDraft(a, 'PUSH 1'); });
    a.subState.train = 'history';   /* so "opens the Log sub" is not the default passing */
    r.before = a.TAB;
    const res =controlsIn(f2AppHtml(a)).filter(c => c.data.action === 'goSub' && c.data.tab === 'train' && c.data.sub === 'log');
    r.res = res.map(c => c.tag);
    if(res[0]) fireAction(a, 'click', fakeEl(res[0].data));
    r.tab = a.TAB; r.sub = a.subState.train;
  } catch(e){ threw = e.message; }
  ok('DELEG-02: with a workout in progress, Resume opens the Log tab',
     !threw && r.before === 'today' && JSON.stringify(r.res) === '["button"]' && r.tab === 'train' && r.sub === 'log', { threw, r });
}
{
  const r = {};
  let threw = null;
  let shuffles = [], dids = [], selects = [];
  try {
    const a = f2Today();
    const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
    const prod = find(c => c.data.action === 'setPickCat' && c.data.cat === 'productivity');
    r.prodBefore = prod && prod.cls;
    if(prod) fireAction(a, 'click', fakeEl(prod.data));
    const prod2 = find(c => c.data.action === 'setPickCat' && c.data.cat === 'productivity');
    const hobby2 = find(c => c.data.action === 'setPickCat' && c.data.cat === 'hobby');
    r.prodAfter = prod2 && prod2.cls; r.hobbyAfter = hobby2 && hobby2.cls;
    r.segTags = [prod2 && prod2.tag, hobby2 && hobby2.tag];
    shuffles = spyOn(a, 'shufflePick'); dids = spyOn(a, 'didPick'); selects = spyOn(a, 'selectPick');
    const sh = find(c => c.data.action === 'shufflePick'), dn = find(c => c.data.action === 'didPick');
    const sel = find(c => c.data.action === 'selectPick');
    r.tags = [sh && sh.tag, dn && dn.tag, sel && sel.tag];
    if(sh) fireAction(a, 'click', fakeEl(sh.data));
    if(dn) fireAction(a, 'click', fakeEl(dn.data));
    if(sel){
      const el = fakeEl(sel.data, { value: 'Laundry' });
      fireAction(a, 'click', el); fireAction(a, 'input', el); fireAction(a, 'change', el);
    }
    r.selKeys = Object.keys((a.ACTIONS || {}).selectPick || {});
  } catch(e){ threw = e.message; }
  const active = s => String(s || '').split(/\s+/).includes('active');
  ok('DELEG-02: the pick-a-thing card routes category, shuffle, done and the selector through the dispatcher',
     !threw && r.prodBefore != null && !active(r.prodBefore) && active(r.prodAfter) && !active(r.hobbyAfter)
       && JSON.stringify(r.segTags) === '["button","button"]' && JSON.stringify(r.tags) === '["button","button","select"]'
       && JSON.stringify(shuffles) === '[[]]' && JSON.stringify(dids) === '[[]]'
       && JSON.stringify(selects) === '[["Laundry"]]' && JSON.stringify(r.selKeys) === '["change"]',
     { threw, r, shuffles, dids, selects });
}
{
  const r = {};
  let threw = null;
  try {
    const a = f2Today();
    const box = controlsIn(f2AppHtml(a)).filter(c => c.data.action === 'saveJournal');
    r.box = box.map(c => c.tag);
    if(box[0]){
      const el = fakeEl(box[0].data, { value: 'a good day' });
      fireAction(a, 'click', el);
      r.afterClick = a.DB.journal[a.todayISO()];
      fireAction(a, 'input', el);
    }
    r.saved = a.DB.journal[a.todayISO()];
  } catch(e){ threw = e.message; }
  ok('DELEG-02: the journal box saves on input through the dispatcher',
     !threw && JSON.stringify(r.box) === '["textarea"]' && r.afterClick === '' && r.saved === 'a good day', { threw, r });
}
/* The afternoon order has no week card, so the only train/history shortcut on Today is the link
   under the journal box. */
{
  const r = {};
  let threw = null;
  try {
    const a = f2Today();
    const links = controlsIn(f2AppHtml(a)).filter(c => c.data.action === 'goSub' && c.data.tab === 'train' && c.data.sub === 'history');
    r.links = links.map(c => c.tag + ':' + c.cls);
    if(links[0]) fireAction(a, 'click', fakeEl(links[0].data));
    r.tab = a.TAB; r.sub = a.subState.train;
  } catch(e){ threw = e.message; }
  ok('DELEG-06: the week link under the journal box is an inline button that opens History',
     !threw && JSON.stringify(r.links) === '["button:tap-inline"]' && r.tab === 'train' && r.sub === 'history', { threw, r });
}
/* The week card renders only in the evening order. Moves this instance's clock to 20:00 Chicago on
   the same calendar day; every other instance keeps the frozen midday. */
{
  const r = {};
  let threw = null;
  try {
    const a = f2Today(f2Evening);
    const cs = controlsIn(f2AppHtml(a)).filter(c => c.data.action === 'goSub' && c.data.tab === 'train' && c.data.sub === 'history');
    r.hist = cs.map(c => c.tag + ':' + c.cls);
    r.evening = /Good evening/.test(f2AppHtml(a));
    const card = cs.find(c => c.cls.split(/\s+/).includes('card')) || null;
    if(card) fireAction(a, 'click', fakeEl(card.data));
    r.tab = a.TAB; r.sub = a.subState.train;
  } catch(e){ threw = e.message; }
  ok("DELEG-06: Today's evening week card is a whole-card button that opens History",
     !threw && r.evening && r.hist.includes('button:card tap') && r.hist.includes('button:tap-inline') && r.hist.length === 2
       && r.tab === 'train' && r.sub === 'history', { threw, r });
}
/* A blank DB on Today: nobody has weighed in, and the afternoon card is closed until toggled, which
   renders both log rows. */
function f2TodayWeighIn(){
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.go('today');
  a.toggleAcc('weighin');
  return a;
}
/* The decoded value of `attr` on the <input> whose id is `id` in rendered `html`, or null. A value
   that broke out of its quotes ends the start tag early, so what is left no longer carries it. */
function f2InputAttr(html, id, attr){
  const tag = String(html || '').match(new RegExp('<input\\b[^>]*\\sid="' + id + '"[^>]*>'));
  const m = tag ? tag[0].match(new RegExp('\\s' + attr + '="([^"]*)"')) : null;
  return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&') : null;
}
/* Enter-to-log (RESEARCH Pitfall 3). The box's action is keydown-only and forwards Enter to the Log
   button's click handler; the button has no keydown handler, so Enter on the focused button (whose
   click the browser synthesizes) cannot log a second time. Fired through the app's own listeners. */
{
  const r = {};
  let threw = null;
  let calls = [];
  try {
    const a = f2TodayWeighIn();
    calls = spyOn(a, 'logWeight');
    const cs = controlsIn(f2AppHtml(a));
    const box = cs.find(c => c.data.action === 'enter' && c.data.enter === 'logWeight') || null;
    const btn = cs.find(c => c.data.action === 'logWeight') || null;
    r.box = box && box.tag; r.btn = btn && btn.tag;
    if(box){
      const el = fakeEl(box.data, { tagName: 'INPUT' });
      fireListener(a, 'keydown', el, { key: 'Enter' }); r.enter = calls.length;
      fireListener(a, 'keydown', el, { key: 'a' });     r.otherKey = calls.length;
      fireListener(a, 'click', el);                      r.clickBox = calls.length;
    }
    if(btn){
      const el = fakeEl(btn.data, { tagName: 'BUTTON' });
      fireListener(a, 'click', el);                      r.click = calls.length;
      fireListener(a, 'keydown', el, { key: 'Enter' }); r.enterOnButton = calls.length;
    }
  } catch(e){ threw = e.message; }
  ok('DELEG-02: Enter in the weigh-in box logs once, and the Log button logs once',
     !threw && r.box === 'input' && r.btn === 'button' && r.enter === 1 && r.otherKey === 1 && r.clickBox === 1
       && r.click === 2 && r.enterOnButton === 2 && calls.every(c => c.length === 0), { threw, r, calls });
}
{
  const r = {};
  let threw = null;
  let calls = [];
  try {
    const a = f2TodayWeighIn();
    calls = spyOn(a, 'logPetWeight');
    const html = f2AppHtml(a);
    const petHint = name => name + "'s weight (" + a.DB.unit + ')';
    r.hint = f2InputAttr(html, 'pet-input', 'placeholder') === petHint(a.DB.petName);
    r.doubled = /&amp;(#39|quot|lt|gt|amp);/.test(html);
    const cs = controlsIn(html);
    const box = cs.find(c => c.data.action === 'enter' && c.data.enter === 'logPetWeight') || null;
    const btn = cs.find(c => c.data.action === 'logPetWeight') || null;
    r.box = box && box.tag; r.btn = btn && btn.tag;
    if(box) fireListener(a, 'keydown', fakeEl(box.data, { tagName: 'INPUT' }), { key: 'Enter' });
    r.afterEnter = JSON.stringify(calls);
    if(btn) fireListener(a, 'click', fakeEl(btn.data, { tagName: 'BUTTON' }));
    /* T-5-02: the pet name reaches the placeholder escaped exactly once: it decodes back to itself. */
    a.DB.petName = 'Fr"><b>x';
    a.render();
    const hostile = f2AppHtml(a);
    r.hostileRaw = hostile.includes('<b>x'); r.hostileEsc = f2InputAttr(hostile, 'pet-input', 'placeholder') === petHint('Fr"><b>x');
  } catch(e){ threw = e.message; }
  ok("DELEG-02: Enter in Today's pet weigh-in box passes one argument, as before",
     !threw && r.hint && !r.doubled && r.box === 'input' && r.btn === 'button'
       && r.afterEnter === '[["pet-input"]]' && JSON.stringify(calls) === '[["pet-input"],["pet-input"]]'
       && !r.hostileRaw && r.hostileEsc, { threw, r, calls });
}
/* D-02: the old handler was two statements (set the Progress view, then navigate). One action runs
   the chain. */
{
  const r = {};
  let threw = null;
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.go('today');
    const chart = prog => controlsIn(f2AppHtml(a)).find(c => c.data.action === 'openChart' && c.data.prog === prog) || null;
    const pet = chart('pet');
    r.pet = pet && pet.tag;
    if(pet) fireAction(a, 'click', fakeEl(pet.data));
    r.petTab = a.TAB; r.petSub = a.subState.train;
    r.petShown = f2AppHtml(a).includes('id="pet-input"') && !f2AppHtml(a).includes('id="wt-input"');
    a.go('today');
    const body = chart('body');
    r.body = body && body.tag;
    if(body) fireAction(a, 'click', fakeEl(body.data));
    r.bodyTab = a.TAB; r.bodySub = a.subState.train;
    r.bodyShown = f2AppHtml(a).includes('id="wt-input"') && !f2AppHtml(a).includes('id="pet-input"');
  } catch(e){ threw = e.message; }
  ok('DELEG-02: a Chart button sets the Progress view and opens it (D-02 chain)',
     !threw && r.pet === 'button' && r.petTab === 'train' && r.petSub === 'progress' && r.petShown
       && r.body === 'button' && r.bodyTab === 'train' && r.bodySub === 'progress' && r.bodyShown, { threw, r });
}
/* Pitfall 5: the checkbox sits inside a <label>, and a tap on the label clicks the checkbox. The
   action is on the checkbox's change alone, so the forwarded click never toggles it a second time.
   CLAUDE.md: absence never means "off", so un-ticking stores an explicit false. */
{
  const r = {};
  let threw = null;
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.go('today');
    const t = a.todayISO();
    const head = controlsIn(f2AppHtml(a)).find(c => c.data.action === 'toggleAcc' && c.data.key === 'mob-today') || null;
    r.head = head && head.tag;
    r.closed = !controlsIn(f2AppHtml(a)).some(c => c.data.action === 'toggleMobility');
    if(head) fireAction(a, 'click', fakeEl(head.data));
    const cs = controlsIn(f2AppHtml(a));
    const box = cs.find(c => c.data.action === 'toggleMobility') || null;
    r.box = box && { tag: box.tag, type: box.type, i: box.data.i };
    r.labels = cs.filter(c => c.tag === 'label').length;
    r.before = JSON.stringify((a.DB.mobilityLog || {})[t] || null);
    if(box){
      const el = fakeEl(box.data);
      fireAction(a, 'click', el);
      r.afterClick = JSON.stringify((a.DB.mobilityLog || {})[t] || null);
      fireAction(a, 'change', el);
      const m1 = Object.assign({}, a.DB.mobilityLog[t]);
      r.on = Object.keys(m1).length === 1 && Object.values(m1)[0] === true;
      fireAction(a, 'change', el);
      const m2 = a.DB.mobilityLog[t];
      r.off = Object.keys(m2).length === 1 && Object.values(m2)[0] === false;
    }
  } catch(e){ threw = e.message; }
  ok("DELEG-02: a mobility checkbox toggles once per change, never on the label's forwarded click",
     !threw && r.head === 'button' && r.closed && !!r.box && r.box.tag === 'input' && r.box.type === 'checkbox'
       && r.labels === 0 && r.afterClick === r.before && r.on && r.off, { threw, r });
}
/* The session button: no argument, as before, and the real toggle logs 'yoga' then an explicit
   false (never a deleted key). */
{
  const r = {};
  let threw = null;
  let calls = [];
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.go('today');
    a.toggleAcc('mob-today');
    const t = a.todayISO();
    const find = () => controlsIn(f2AppHtml(a)).find(c => c.data.action === 'toggleMobSession') || null;
    const b1 = find();
    r.tag = b1 && b1.tag;
    if(b1) fireAction(a, 'click', fakeEl(b1.data));
    r.on = a.DB.mobilityLog && a.DB.mobilityLog[t] ? a.DB.mobilityLog[t].__session : undefined;
    const b2 = find();
    if(b2) fireAction(a, 'click', fakeEl(b2.data));
    r.off = a.DB.mobilityLog && a.DB.mobilityLog[t] && '__session' in a.DB.mobilityLog[t] ? a.DB.mobilityLog[t].__session : 'absent';
    calls = spyOn(a, 'toggleMobSession');
    const b3 = find();
    if(b3) fireAction(a, 'click', fakeEl(b3.data));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: the mobility session button toggles through the dispatcher with no argument',
     !threw && r.tag === 'button' && r.on === 'yoga' && r.off === false && JSON.stringify(calls) === '[[]]', { threw, r, calls });
}
/* The shortcut cards and the two headers are real buttons (DELEG-06, D-11). Midday shows the
   weather and cardio cards; the week card renders only in the evening order. */
{
  const r = {};
  let threw = null;
  const tap = c => !!c && c.tag === 'button' && c.cls.split(/\s+/).includes('tap');
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    setup(a, {});
    a.go('today');
    const html = f2AppHtml(a), cs = controlsIn(html);
    r.weigh = tap(cs.find(c => c.data.action === 'toggleAcc' && c.data.key === 'weighin'));
    r.mob = tap(cs.find(c => c.data.action === 'toggleAcc' && c.data.key === 'mob-today'));
    const lawn = cs.filter(c => c.data.action === 'goSub' && c.data.tab === 'care' && c.data.sub === 'lawn');
    r.lawn = lawn.length >= 2 && lawn.every(tap);
    /* the weather card itself: a card button carrying the temperature */
    r.weather = (html.match(/<button class="card tap"[^>]*data-sub="lawn">[\s\S]*?<\/button>/g) || []).some(s => /°/.test(s) && /Lawn →/.test(s));
    const cardio = cs.filter(c => c.data.action === 'goSub' && c.data.tab === 'train' && c.data.sub === 'cardio');
    r.cardio = cardio.length === 1 && cardio.every(tap) && cardio[0].cls.split(/\s+/).includes('card');
    const b = loadApp(APP_PATH);
    b.DB = b.blank();
    f2Evening(b);
    b.go('today');
    const week = controlsIn(f2AppHtml(b)).filter(c => c.data.action === 'goSub' && c.data.tab === 'train' && c.data.sub === 'history'
      && c.cls.split(/\s+/).includes('card'));
    r.week = week.length === 1 && week.every(tap);
  } catch(e){ threw = e.message; }
  ok("DELEG-06: Today's weigh-in and mobility headers and the weather, week and cardio cards are buttons",
     !threw && r.weigh && r.mob && r.lawn && r.weather && r.cardio && r.week, { threw, r });
}

/* Enter-to-add on the to-do box: the box forwards Enter to addTodo's click, which reads the box's
   value itself. The harness's getElementById hands back the same element across renders, so the
   box is emptied by hand between steps (a real re-render gives a fresh, empty box). */
{
  const r = {};
  let threw = null;
  let dones = [], adds = [];
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.go('today');
    const inp = a.__sandbox.document.getElementById('todo-input');
    const texts = () => a.liveTodos().map(t => t.text);
    const cs0 = controlsIn(f2AppHtml(a));
    const box = cs0.find(c => c.data.action === 'enter' && c.data.enter === 'addTodo') || null;
    const add = cs0.find(c => c.data.action === 'addTodo') || null;
    r.box = box && box.tag; r.add = add && add.tag;
    if(box){
      const el = fakeEl(box.data, { tagName: 'INPUT' });
      inp.value = 'buy milk';
      fireListener(a, 'keydown', el, { key: 'a' });     r.otherKey = texts();
      fireListener(a, 'click', el);                      r.clickBox = texts();
      fireListener(a, 'keydown', el, { key: 'Enter' }); r.enter = texts();
      inp.value = '';
      fireListener(a, 'keydown', el, { key: 'Enter' }); r.empty = texts();
    }
    if(add){ inp.value = 'call the vet'; fireListener(a, 'click', fakeEl(add.data, { tagName: 'BUTTON' })); inp.value = ''; }
    r.added = texts();
    const cs = controlsIn(f2AppHtml(a));
    const done = cs.filter(c => c.data.action === 'doneTodo'), rm = cs.filter(c => c.data.action === 'removeTodo');
    r.done = done.map(c => c.tag + ':' + c.type + ':' + c.data.i); r.rm = rm.map(c => c.tag + ':' + c.data.i);
    if(done[0]){
      const el = fakeEl(done[0].data);
      fireAction(a, 'click', el); r.afterClick = texts();
      fireAction(a, 'change', el); r.afterChange = texts();
      r.journal = /buy milk/.test(a.DB.journal[a.todayISO()] || '');
    }
    const rm2 = controlsIn(f2AppHtml(a)).find(c => c.data.action === 'removeTodo') || null;
    if(rm2) fireAction(a, 'click', fakeEl(rm2.data));
    r.afterRemove = texts();
    r.soft = a.DB.todos.length === 2 && a.DB.todos.every(t => t.deletedAt);
    dones = spyOn(a, 'doneTodo');
    fireAction(a, 'change', fakeEl({ action: 'doneTodo', i: '0' }));
    /* addTodo reads the box itself and takes no argument, from either path */
    adds = spyOn(a, 'addTodo');
    if(add) fireListener(a, 'click', fakeEl(add.data, { tagName: 'BUTTON' }));
    if(box) fireListener(a, 'keydown', fakeEl(box.data, { tagName: 'INPUT' }), { key: 'Enter' });
  } catch(e){ threw = e.message; }
  const J = x => JSON.stringify(x);
  ok('DELEG-02: Enter in the to-do box adds one to-do, and ticking one fires once with a numeric index',
     !threw && r.box === 'input' && r.add === 'button' && J(r.otherKey) === '[]' && J(r.clickBox) === '[]'
       && J(r.enter) === '["buy milk"]' && J(r.empty) === '["buy milk"]' && J(r.added) === '["buy milk","call the vet"]'
       && J(r.done) === '["input:checkbox:0","input:checkbox:1"]' && J(r.rm) === '["button:0","button:1"]'
       && J(r.afterClick) === '["buy milk","call the vet"]' && J(r.afterChange) === '["call the vet"]' && r.journal
       && J(r.afterRemove) === '[]' && r.soft && J(dones) === '[[0]]' && typeof (dones[0] || [])[0] === 'number'
       && J(adds) === '[[],[]]',
     { threw, r, dones, adds });
}
{
  const r = {};
  let threw = null;
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.DB.todos = Array.from({ length: 7 }, (_, k) => ({ text: 'task ' + k, created: dayOff(-k), mtime: 1 }));
    a.go('today');
    const count = () => controlsIn(f2AppHtml(a)).filter(c => c.data.action === 'doneTodo').length;
    const more = () => controlsIn(f2AppHtml(a)).find(c => c.data.action === 'toggleAcc' && c.data.key === 'todos-all') || null;
    r.before = count();
    const m1 = more();
    r.tag = m1 && m1.tag;
    if(m1) fireAction(a, 'click', fakeEl(m1.data));
    r.expanded = count();
    const m2 = more();
    if(m2) fireAction(a, 'click', fakeEl(m2.data));
    r.collapsed = count();
  } catch(e){ threw = e.message; }
  ok('DELEG-02: Show more expands the to-do list through toggleAcc',
     !threw && r.tag === 'button' && r.before === 5 && r.expanded === 7 && r.collapsed === 5, { threw, r });
}
/* A blank DB has never been backed up, so the backup banner shows. The storage banner is reached the
   way a full device reaches it: localStorage.setItem throws a quota error, save() falls back to
   handleQuotaFailure(), and that re-renders with the banner. */
{
  const r = {};
  let threw = null;
  let exports = [], snoozes = [];
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.go('today');
    exports = spyOn(a, 'exportData'); snoozes = spyOn(a, 'snoozeBackup');
    const cs = controlsIn(f2AppHtml(a));
    r.banner = /Back up your data/.test(f2AppHtml(a));
    const exp = cs.filter(c => c.data.action === 'exportData'), later = cs.filter(c => c.data.action === 'snoozeBackup');
    const sync = cs.filter(c => c.data.action === 'go' && c.data.tab === 'settings');
    r.tags = [exp, later, sync].map(l => l.map(c => c.tag).join(','));
    exp.forEach(c => fireAction(a, 'click', fakeEl(c.data)));
    later.forEach(c => fireAction(a, 'click', fakeEl(c.data)));
    r.exports = exports.length; r.snoozes = snoozes.length;
    if(sync[0]) fireAction(a, 'click', fakeEl(sync[0].data));
    r.tab = a.TAB;

    const b = loadApp(APP_PATH);
    b.DB = b.blank();
    b.DB.lastBackupAt = Date.now();          /* only the storage banner, so its buttons are the only ones */
    b.go('today');
    const ls = b.__sandbox.localStorage, setItem = ls.setItem;
    ls.setItem = () => { const e = new Error('QuotaExceededError'); e.name = 'QuotaExceededError'; throw e; };
    try { b.__sandbox.save(); } finally { ls.setItem = setItem; }
    b.go('today');
    const bh = f2AppHtml(b), bs = controlsIn(bh);
    r.quota = /This device is out of storage/.test(bh) && !/Back up your data/.test(bh);
    const qExports = spyOn(b, 'exportData');
    const qExp = bs.filter(c => c.data.action === 'exportData'), qSet = bs.filter(c => c.data.action === 'go' && c.data.tab === 'settings');
    r.qTags = [qExp, qSet].map(l => l.map(c => c.tag).join(','));
    qExp.forEach(c => fireAction(b, 'click', fakeEl(c.data)));
    r.qExports = JSON.stringify(qExports);
    if(qSet[0]) fireAction(b, 'click', fakeEl(qSet[0].data));
    r.qTab = b.TAB;
  } catch(e){ threw = e.message; }
  ok("DELEG-02: the backup and storage banners' buttons route through the dispatcher",
     !threw && r.banner && JSON.stringify(r.tags) === '["button","button","button"]' && r.exports === 1 && r.snoozes === 1
       && JSON.stringify(exports) === '[[]]' && JSON.stringify(snoozes) === '[[]]' && r.tab === 'settings'
       && r.quota && JSON.stringify(r.qTags) === '["button","button"]' && r.qExports === '[[]]' && r.qTab === 'settings',
     { threw, r, exports, snoozes });
}

/* ── Plan 05-06: the Log tab ── */
/* The screen Ian is standing in front of mid-set. The stopwatch bar is static markup, so its controls
   are read from the file, and every tap goes through the listener the app registered. */
function f2StaticControl(name){
  return controlsIn(f2Static(F2_RAW)).find(c => c.data.action === name) || null;
}
/* Train → Log on a fresh instance. With no draft this is the picker. */
function f2Log(seed){
  const a = loadApp(APP_PATH);
  a.DB = populatedDB(a);
  if(seed) seed(a);
  a.go('train'); a.setSub('log');
  return a;
}
/* swGuard, through the app's own non-passive pointerdown listener: with the keyboard up the tap is
   preventDefault'ed, so focus stays in the weight or reps box; with it down, the focused element is
   blurred, so the keyboard stays down. */
{
  const r = {};
  let threw = null;
  try {
    ['swToggle', 'swClear'].forEach(name => {
      const c = f2StaticControl(name);
      r[name] = { tag: c && c.tag };
      if(!c) return;
      const a = loadApp(APP_PATH);
      let blurred = 0;
      a.__sandbox.document.activeElement = { blur(){ blurred++; } };
      a.__sandbox.visualViewport = { height: 400, offsetTop: 0 };
      const up = fireListener(a, 'pointerdown', fakeEl(c.data));
      r[name].up = up.defaultPrevented; r[name].blurUp = blurred;
      delete a.__sandbox.visualViewport;
      const down = fireListener(a, 'pointerdown', fakeEl(c.data));
      r[name].down = down.defaultPrevented; r[name].blurDown = blurred;
    });
  } catch(e){ threw = e.message; }
  ok('DELEG-02: the stopwatch holds focus with the keyboard up and lets it go with the keyboard down (swGuard through the dispatcher)',
     !threw && ['swToggle', 'swClear'].every(n => r[n] && r[n].tag === 'button' && r[n].up === true && r[n].blurUp === 0
       && r[n].down === false && r[n].blurDown === 1), { threw, r });
}
{
  const r = {};
  let threw = null;
  let toggles = [], clears = [];
  try {
    const a = loadApp(APP_PATH);
    toggles = spyOn(a, 'swToggle'); clears = spyOn(a, 'swClear');
    const t = f2StaticControl('swToggle'), c = f2StaticControl('swClear');
    r.found = [!!t, !!c];
    [t, c].forEach(x => { if(x) fireListener(a, 'pointerdown', fakeEl(x.data)); });
    r.afterPointerdown = [toggles.length, clears.length];
    if(t) fireListener(a, 'click', fakeEl(t.data));
    if(c) fireListener(a, 'click', fakeEl(c.data));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: a stopwatch tap toggles once, and Clear clears once',
     !threw && JSON.stringify(r.found) === '[true,true]' && JSON.stringify(r.afterPointerdown) === '[0,0]'
       && JSON.stringify(toggles) === '[[]]' && JSON.stringify(clears) === '[[]]', { threw, r, toggles, clears });
}
{
  const r = {};
  let threw = null;
  try {
    const a = f2Log();
    const rows = a.__sandbox.previewRows('PUSH 1');
    const shown = () => f2AppHtml(a).includes(rows);
    const bodies = () => f2AppHtml(a).split('<div class="phase-body">').length - 1;
    const find = pred => controlsIn(f2AppHtml(a)).find(pred) || null;
    const pv = find(c => c.data.action === 'togglePreview' && c.data.name === 'PUSH 1');
    r.pv = pv && { tag: pv.tag, cls: pv.cls };
    r.preview = [shown()];
    if(pv){ fireListener(a, 'click', fakeEl(pv.data)); r.preview.push(shown()); fireListener(a, 'click', fakeEl(pv.data)); r.preview.push(shown()); }
    const gd = find(c => c.data.action === 'toggleGuide' && c.data.i === '0');
    r.gd = gd && gd.tag;
    r.guide = [bodies()];
    if(gd){ fireListener(a, 'click', fakeEl(gd.data)); r.guide.push(bodies()); fireListener(a, 'click', fakeEl(gd.data)); r.guide.push(bodies()); }
  } catch(e){ threw = e.message; }
  ok('DELEG-02: a program preview and a guide section open and close through the dispatcher',
     !threw && r.pv && r.pv.tag === 'button' && /(^|\s)tap(\s|$)/.test(r.pv.cls) && JSON.stringify(r.preview) === '[false,true,false]'
       && r.gd === 'button' && JSON.stringify(r.guide) === '[0,1,0]', { threw, r });
}
/* Every Start and Skip on the picker, in both routine modes, passes its own card's name: the fixed
   cards their workout, the Specialized options theirs, and every Specialized Skip SPECIALIZED.
   4-day is the default mode (blank() and migration 11), so the 3-day instance sets it explicitly. */
{
  const r = {};
  let threw = null;
  let starts = [], skips = [], sStarts = [], sSkips = [];
  try {
    const a = f2Log(a => { a.DB.routineMode = '3day'; });   /* the fixed cards alone */
    starts = spyOn(a, 'startWorkout'); skips = spyOn(a, 'skipDay');
    const cs = controlsIn(f2AppHtml(a));
    const st = cs.filter(c => c.data.action === 'startWorkout'), sk = cs.filter(c => c.data.action === 'skipDay');
    r.st = st.map(c => c.tag + ':' + c.data.name); r.sk = sk.map(c => c.tag + ':' + c.data.name);
    st.forEach(c => fireAction(a, 'click', fakeEl(c.data)));
    sk.forEach(c => fireAction(a, 'click', fakeEl(c.data)));

    const b = f2Log(b => { b.DB.routineMode = '4day'; });
    sStarts = spyOn(b, 'startWorkout'); sSkips = spyOn(b, 'skipDay');
    const bs = controlsIn(f2AppHtml(b));
    const sst = bs.filter(c => c.data.action === 'startWorkout' && c.data.name.indexOf('SPECIALIZED') === 0);
    const ssk = bs.filter(c => c.data.action === 'skipDay' && c.data.name.indexOf('SPECIALIZED') === 0);
    r.sst = sst.map(c => c.tag + ':' + c.data.name); r.ssk = ssk.map(c => c.tag + ':' + c.data.name);
    sst.forEach(c => fireAction(b, 'click', fakeEl(c.data)));
    ssk.forEach(c => fireAction(b, 'click', fakeEl(c.data)));
    r.PROGRAM = Object.keys(a.PROGRAM || {});
  } catch(e){ threw = e.message; }
  const names = l => (l || []).map(x => x.slice(x.indexOf(':') + 1));
  const FIXED = ['PUSH 1', 'LEGS 1', 'PULL 1', 'PUSH 2', 'LEGS 2', 'PULL 2'];
  const sNames = names(r.sst);
  ok("DELEG-02: Start and Skip on the Log picker reuse Today's actions",
     !threw && JSON.stringify(names(r.st)) === JSON.stringify(FIXED) && JSON.stringify(names(r.sk)) === JSON.stringify(FIXED)
       && [r.st, r.sk, r.sst, r.ssk].every(l => (l || []).length && l.every(x => x.startsWith('button:')))
       && JSON.stringify(starts) === JSON.stringify(FIXED.map(n => [n])) && JSON.stringify(skips) === JSON.stringify(FIXED.map(n => [n]))
       && starts[0][0] === 'PUSH 1' && skips[0][0] === 'PUSH 1'
       && sNames.length === 6 && new Set(sNames).size === 6 && sNames.includes('SPECIALIZED — JOINTS') && sNames.every(n => r.PROGRAM.includes(n))
       && sNames.includes('SPECIALIZED — CHEST & TRICEPS')
       && JSON.stringify(sStarts) === JSON.stringify(sNames.map(n => [n]))
       && names(r.ssk).every(n => n === 'SPECIALIZED') && JSON.stringify(sSkips) === JSON.stringify(names(r.ssk).map(n => [n])),
     { threw, r, starts, skips, sStarts, sSkips });
}
/* The two documents the next agent learns from. CLAUDE.md must name the registry, the attribute and
   the dispatcher the suite enforces, and each must exist in index.html: names only, never wording
   (observation 18: two files agreeing on a name is a value comparison). The collection recipe is the
   page a new collection's UI is copied from, so it must prescribe the delegated pattern and carry no
   inline on-event attribute anywhere, scanned with the same scanner that guards index.html. */
{
  const claudeMdPath = APP_PATH.replace(/index\.html$/, 'CLAUDE.md');
  const claudeMd = fs.existsSync(claudeMdPath) ? fs.readFileSync(claudeMdPath, 'utf8') : '';
  const named = ['ACTIONS', 'data-action', 'dispatchAction'].map(n => ({ n, inDoc: claudeMd.includes(n) }));
  const live = { ACTIONS: !!f2app.ACTIONS && typeof f2app.ACTIONS === 'object', dispatchAction: typeof f2app.dispatchAction === 'function',
                 dataAction: F2_RAW.includes('data-action="') };
  ok('F2 rule: CLAUDE.md names the registry the suite enforces, and it exists in index.html',
     named.every(x => x.inDoc) && Object.values(live).every(Boolean), { named, live });
}
{
  const recipePath = APP_PATH.replace(/index\.html$/, 'docs/adding-a-collection.md');
  const recipe = fs.existsSync(recipePath) ? fs.readFileSync(recipePath, 'utf8') : '';
  const scan = typeof scanInlineHandlers === 'function' ? scanInlineHandlers : null;
  /* The scanner wants whitespace before `on`; in Markdown the attribute usually follows a backtick or a
     bracket, so a space goes in front of every `on<letters>=` that is not inside a longer word. */
  const loosen = t => String(t).replace(/(?<![\w$-])(?=on[A-Za-z]+\s*=)/g, ' ');
  const rows = scan ? scan(loosen(recipe)) : null;
  const synthetic = scan ? scan(loosen('a checkbox `onchange="toggleX(i)"`')).length === 1 && scan(loosen('(onclick="x()")')).length === 1
    && scan(loosen('button``data-action="x" and the phrase "on-event" and "reason="')).length === 0 : false;
  ok('F2 rule: the collection recipe prescribes no inline on-event attribute',
     recipe.length > 0 && Array.isArray(rows) && rows.length === 0 && recipe.includes('data-action') && synthetic,
     { rows: (rows || []).slice(0, 5).map(r => r.event + '=' + r.was), mentionsDataAction: recipe.includes('data-action'), synthetic });
}

/* The active workout. Every check starts from populatedDB with a full local draft of PUSH 1 and
   updatedAt 1000, on Train → Log. `seed(d, a)` edits the DB before it is installed. */
function f2Mid(seed){
  const a = loadApp(APP_PATH);
  const d = populatedDB(a);
  d.draft = fullDraft(a, 'PUSH 1');
  d.updatedAt = 1000;
  if(seed) seed(d, a);
  a.DB = d;
  a.go('train'); a.setSub('log');
  return a;
}
/* A baseline and three flat sessions in PUSH 1 slot 0: populatedDB's s1 (dayOff(-9), 135×8 and
   135×7) is the baseline, and these three repeat it exactly — the same weight with no extra rep, each
   compared with the session before. That is 3 flat in a row, so isStalledSlot() is true for slot 0
   and the card offers the coach's Deload button. */
function f2Stall(d, a){
  const name = d.draft.entries[0].name;
  [-8, -6, -4].forEach((off, n) => {
    d.sessions.push({ id: 'st' + n, workout: 'PUSH 1', date: dayOff(off), endedAt: 10 + n, extras: {},
      entries: [{ name, sets: [{ w: '135', r: '8', skipped: false }, { w: '135', r: '7', skipped: false }] }] });
  });
  d.sessions.sort((x, y) => x.date < y.date ? -1 : x.date > y.date ? 1 : 0);
}
const f2Find = (a, pred) => controlsIn(f2AppHtml(a)).find(pred) || null;
const f2At = (action, i, k) => c => c.data.action === action && (i === undefined || c.data.i === String(i)) && (k === undefined || c.data.k === String(k));
{
  const r = {};
  let threw = null;
  try {
    const a = f2Mid();
    const spy = spyPushes(a);
    const w = f2Find(a, f2At('setWeight', 0, 0)), rp = f2Find(a, f2At('setReps', 0, 0));
    r.tags = [w && w.tag, rp && rp.tag];
    if(w) fireListener(a, 'input', fakeEl(w.data, { value: '100' }));
    if(rp) fireListener(a, 'input', fakeEl(rp.data, { value: '8' }));
    const st = a.__stored();
    r.stored = st && st.draft ? { w: st.draft.entries[0].sets[0].w, r: st.draft.entries[0].sets[0].r } : null;
    r.updatedAt = a.DB.updatedAt; r.pushes = spy.n;
  } catch(e){ threw = e.message; }
  ok('DELEG-02: typing a weight stores it on this device and pushes nothing',
     !threw && JSON.stringify(r.tags) === '["input","input"]' && r.stored && r.stored.w === '100' && r.stored.r === '8'
       && r.updatedAt === 1000 && r.pushes === 0, { threw, r });
}
{
  const r = {};
  let threw = null;
  const three = d => { d.draft.entries[0].sets = [0, 1, 2].map(() => ({ w: '', r: '', skipped: false, reason: '' })); };
  try {
    const a = f2Mid(three);
    const w = f2Find(a, f2At('setWeight', 0, 0));
    if(w) fireListener(a, 'input', fakeEl(w.data, { value: '100' }));
    r.afterInput = a.DB.draft.entries[0].sets.map(s => s.w);
    const b = f2Mid(three);
    const bw = f2Find(b, f2At('setWeight', 0, 0));
    if(bw) fireListener(b, 'change', fakeEl(bw.data, { value: '100' }));
    r.afterChange = b.DB.draft.entries[0].sets.map(s => s.w);
    r.found = !!w && !!bw;
  } catch(e){ threw = e.message; }
  ok('DELEG-02: leaving the weight box rolls the weight into the empty sets below',
     !threw && r.found && JSON.stringify(r.afterInput) === '["100","",""]' && JSON.stringify(r.afterChange) === '["100","100","100"]',
     { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = f2Mid();
    const prompts = [];
    a.__sandbox.prompt = msg => { prompts.push(msg); return null; };
    const sel = f2Find(a, f2At('pickEx', 0));
    r.tag = sel && sel.tag;
    const before = a.DB.draft.entries[0].name;
    const other = a.PROGRAM['PUSH 1'].slots[0].examples.find(x => x !== before);
    if(sel){
      fireListener(a, 'input', fakeEl(sel.data, { value: other }));
      r.afterInput = a.DB.draft.entries[0].name;
      fireListener(a, 'change', fakeEl(sel.data, { value: other }));
      r.afterChange = a.DB.draft.entries[0].name;
      const sel2 = f2Find(a, f2At('pickEx', 0));
      fireListener(a, 'input', fakeEl(sel2.data, { value: '__custom' }));
      r.promptsAfterInput = prompts.length;
      fireListener(a, 'change', fakeEl(sel2.data, { value: '__custom' }));
      r.promptsAfterChange = prompts.length;
    }
    r.before = before; r.other = other;
  } catch(e){ threw = e.message; }
  ok('DELEG-02: swapping an exercise runs on change only, once',
     !threw && r.tag === 'select' && !!r.other && r.afterInput === r.before && r.afterChange === r.other
       && r.promptsAfterInput === 0 && r.promptsAfterChange === 1, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = f2Mid(d => { d.draft.entries[0].sets = [0, 1].map(() => ({ w: '', r: '', skipped: false, reason: '' })); });
    const prompts = [];
    a.__sandbox.prompt = msg => { prompts.push(msg); return 'tired'; };
    const sk = f2Find(a, f2At('skipSet', 0, 1));
    r.tag = sk && sk.tag;
    if(sk) fireListener(a, 'click', fakeEl(sk.data));
    r.prompts = prompts.slice();
    r.skipped = a.DB.draft.entries[0].sets.map(s => s.skipped);
    const un = f2Find(a, f2At('unskipSet', 0, 1));
    r.unTag = un && un.tag;
    if(un) fireListener(a, 'click', fakeEl(un.data));
    r.restored = a.DB.draft.entries[0].sets.map(s => s.skipped);
  } catch(e){ threw = e.message; }
  ok('DELEG-02: skipping a set asks about set 2, never set 11 (numeric index)',
     !threw && r.tag === 'button' && r.prompts.length === 1 && /set 2\b/.test(r.prompts[0]) && !/set 11/.test(r.prompts[0])
       && JSON.stringify(r.skipped) === '[false,true]' && r.unTag === 'button' && JSON.stringify(r.restored) === '[false,false]',
     { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = f2Mid();
    const collapsedCard = () => f2Find(a, c => f2At('toggleExCollapse', 0)(c) && /(^|\s)tap(\s|$)/.test(c.cls));
    const head = f2Find(a, c => f2At('toggleExCollapse', 0)(c) && !/(^|\s)tap(\s|$)/.test(c.cls));
    r.head = head && head.tag;
    r.before = !!collapsedCard();
    if(head) fireListener(a, 'click', fakeEl(head.data));
    const card = collapsedCard();
    r.card = card && { tag: card.tag, cls: card.cls };
    r.summary = /▾ expand/.test(f2AppHtml(a));
    if(card) fireListener(a, 'click', fakeEl(card.data));
    r.after = !!collapsedCard();
    r.expanded = !!f2Find(a, f2At('setWeight', 0, 0));
  } catch(e){ threw = e.message; }
  ok('DELEG-02: a collapsed exercise expands and collapses again through the dispatcher',
     !threw && r.head === 'button' && r.before === false && r.card && r.card.tag === 'button' && /(^|\s)tap(\s|$)/.test(r.card.cls)
       && r.summary && r.after === false && r.expanded, { threw, r });
}
/* Every active-workout control, fired once, calls its function with exactly the arguments the inline
   handler passed: numbers where it passed numbers, the element where it passed `this`, nothing where
   it passed nothing. Two instances between them render every control: a stalled slot 0 with set 1
   skipped, slot 1 collapsed and slot 2 deloaded; then a backdated draft with the stair stepper skipped. */
const f2LogSpied = ['setVal', 'updTargetBadge', 'updPlates', 'rollWeight', 'repCheck', 'skipSet', 'rmSet', 'unskipSet',
  'toggleExCollapse', 'pickEx', 'addSet', 'toggleWarm', 'setNote', 'stairVal', 'stairTimeSet', 'unskipStairs', 'skipStairs',
  'setDraftDate', 'setDraftDur', 'setSessionNote', 'finishWorkout', 'discardWorkout', 'deloadExercise', 'undeloadExercise',
  'exSet', 'exRoll', 'exRmSet', 'exPick', 'exAddSet', 'toggleAcc'];
function f2MidBusy(d, a){
  f2Stall(d, a);
  d.draft.entries[0].sets = [{ w: '', r: '', skipped: false, reason: '' }, { w: '', r: '', skipped: true, reason: 'tired' }];
  d.draft.entries[2].deload = true;
}
function f2MidPast(d){
  d.draft.historical = true; d.draft.startedAt = null; d.draft.durationMin = '';
  d.draft.stairs.skipped = true; d.draft.stairs.reason = 'knees';
}
{
  const got = {}, missing = [];
  let threw = null, busyStalled = null;
  const run = (a, spies, label, pick, type, value) => {
    const c = f2Find(a, pick);
    if(!c){ missing.push(label); return; }
    Object.values(spies).forEach(l => { l.length = 0; });
    const el = fakeEl(c.data, { value: value === undefined ? '' : value });
    fireListener(a, type, el);
    const out = {};
    Object.keys(spies).forEach(n => { if(spies[n].length) out[n] = spies[n].map(args => args.map(x => x === el ? '<el>' : x)); });
    got[label] = { tag: c.tag, calls: out };
  };
  try {
    const a = f2Mid(f2MidBusy);
    busyStalled = a.__sandbox.isStalledSlot(a.DB.draft.entries[0].name, 'PUSH 1', 0);
    a.__sandbox.toggleExCollapse(1);   /* slot 1 collapsed, re-rendered before any spy goes in */
    const s = {}; f2LogSpied.forEach(n => { s[n] = spyOn(a, n); });
    run(a, s, 'weight input', f2At('setWeight', 0, 0), 'input', '100');
    run(a, s, 'weight change', f2At('setWeight', 0, 0), 'change', '100');
    run(a, s, 'weight click', f2At('setWeight', 0, 0), 'click', '100');
    run(a, s, 'reps input', f2At('setReps', 0, 0), 'input', '8');
    run(a, s, 'reps change', f2At('setReps', 0, 0), 'change', '8');
    run(a, s, 'skip set', f2At('skipSet', 0, 0), 'click');
    run(a, s, 'remove set', f2At('rmSet', 0, 0), 'click');
    run(a, s, 'undo skipped set', f2At('unskipSet', 0, 1), 'click');
    run(a, s, 'collapse header', c => f2At('toggleExCollapse', 0)(c) && !/(^|\s)tap(\s|$)/.test(c.cls), 'click');
    run(a, s, 'collapsed card', c => f2At('toggleExCollapse', 1)(c) && /(^|\s)tap(\s|$)/.test(c.cls), 'click');
    run(a, s, 'exercise select change', f2At('pickEx', 0), 'change', 'DB bench press');
    run(a, s, 'exercise select input', f2At('pickEx', 0), 'input', 'DB bench press');
    run(a, s, 'add set', f2At('addSet', 0), 'click');
    run(a, s, 'warm-up', f2At('toggleWarm', 0), 'click');
    run(a, s, 'exercise note', f2At('setNote', 0), 'input', 'felt good');
    run(a, s, 'deload', f2At('deloadExercise', 0), 'click');
    run(a, s, 'undo deload', f2At('undeloadExercise', 2), 'click');
    run(a, s, 'stairs level', c => c.data.action === 'stairVal' && c.data.field === 'level', 'input', '7');
    run(a, s, 'stairs minutes', c => c.data.action === 'stairTimeSet' && c.data.part === 'm', 'input', '3');
    run(a, s, 'stairs seconds', c => c.data.action === 'stairTimeSet' && c.data.part === 's', 'input', '20');
    run(a, s, 'skip stairs', f2At('skipStairs'), 'click');
    run(a, s, 'session note', f2At('setSessionNote'), 'input', 'solid');
    run(a, s, 'finish', f2At('finishWorkout'), 'click');
    run(a, s, 'discard', f2At('discardWorkout'), 'click');
    const b = f2Mid(f2MidPast);
    const t = {}; f2LogSpied.forEach(n => { t[n] = spyOn(b, n); });
    run(b, t, 'undo skipped stairs', f2At('unskipStairs'), 'click');
    run(b, t, 'backdated date', f2At('setDraftDate'), 'input', '2026-08-01');
    run(b, t, 'backdated minutes', f2At('setDraftDur'), 'input', '45');
  } catch(e){ threw = e.message; }
  const want = {
    'weight input': ['input', { setVal: [[0, 0, 'w', '100']], updTargetBadge: [[0, 0]], updPlates: [[0]] }],
    'weight change': ['input', { rollWeight: [[0, 0, '100']] }],
    'weight click': ['input', {}],
    'reps input': ['input', { setVal: [[0, 0, 'r', '8']], updTargetBadge: [[0, 0]] }],
    'reps change': ['input', { repCheck: [[0, 0]] }],
    'skip set': ['button', { skipSet: [[0, 0]] }],
    'remove set': ['button', { rmSet: [[0, 0]] }],
    'undo skipped set': ['button', { unskipSet: [[0, 1]] }],
    'collapse header': ['button', { toggleExCollapse: [[0]] }],
    'collapsed card': ['button', { toggleExCollapse: [[1]] }],
    'exercise select change': ['select', { pickEx: [[0, '<el>']] }],
    'exercise select input': ['select', {}],
    'add set': ['button', { addSet: [[0]] }],
    'warm-up': ['button', { toggleWarm: [[0]] }],
    'exercise note': ['input', { setNote: [[0, 'felt good']] }],
    'deload': ['button', { deloadExercise: [[0]] }],
    'undo deload': ['button', { undeloadExercise: [[2]] }],
    'stairs level': ['input', { stairVal: [['level', '7']] }],
    'stairs minutes': ['input', { stairTimeSet: [['m', '3']] }],
    'stairs seconds': ['input', { stairTimeSet: [['s', '20']] }],
    'skip stairs': ['button', { skipStairs: [[]] }],
    'session note': ['textarea', { setSessionNote: [['solid']] }],
    'finish': ['button', { finishWorkout: [[]] }],
    'discard': ['button', { discardWorkout: [[]] }],
    'undo skipped stairs': ['button', { unskipStairs: [[]] }],
    'backdated date': ['input', { setDraftDate: [['2026-08-01']] }],
    'backdated minutes': ['input', { setDraftDur: [['45']] }],
  };
  const wrong = Object.keys(want).filter(k => !got[k] || got[k].tag !== want[k][0] || JSON.stringify(got[k].calls) !== JSON.stringify(want[k][1]))
    .map(k => ({ control: k, want: want[k], got: got[k] || null }));
  ok('DELEG-02: every active-workout control calls its function with exactly the arguments the inline handler passed',
     !threw && busyStalled === true && missing.length === 0 && wrong.length === 0, { threw, busyStalled, missing, wrong: wrong.slice(0, 4) });
}
/* D-09. Built from ordinary characters so no escaping in this file can mask the payload. */
const EVIL = String.fromCharCode(34) + '><img src=x onerror=alert(1)>';
{
  const r = {};
  let threw = null;
  try {
    const a = f2Mid(d => {
      d.draft.entries[0].sets[0].w = EVIL; d.draft.entries[0].sets[0].r = EVIL;
      d.draft.stairs.level = EVIL;
      d.draft.historical = true; d.draft.date = EVIL; d.draft.durationMin = EVIL;
    });
    const html = a.viewActive();
    r.img = /<img/i.test(html);
    r.escaped = html.split('&quot;&gt;&lt;img').length - 1;
  } catch(e){ threw = e.message; }
  ok('D-09: a hostile set, stairs, date or duration value renders escaped in the Log tab',
     !threw && r.img === false && r.escaped >= 5, { threw, r });
}

/* The accessories. PUSH 1's assigned extra is `abs`, which is load-bearing (it has a weight column),
   so one card exercises both setExtraWeight and setExtraReps. */
{
  const r = {};
  let threw = null;
  try {
    const a = f2Mid();
    const spy = spyPushes(a);
    r.def = a.ACCESSORIES && a.ACCESSORIES.abs ? { days: a.ACCESSORIES.abs.days.includes('PUSH 1'), sec: a.ACCESSORIES.abs.unit === 'sec' } : null;
    const hdr = f2Find(a, c => c.data.action === 'toggleAcc' && c.data.key === 'abs');
    r.hdr = hdr && hdr.tag;
    r.closed = !f2Find(a, c => c.data.action === 'exPick' && c.data.id === 'abs');
    if(hdr) fireListener(a, 'click', fakeEl(hdr.data));
    const at = (action, k) => f2Find(a, c => c.data.action === action && c.data.id === 'abs' && (k === undefined || c.data.k === String(k)));
    const sel = at('exPick');
    r.sel = sel && sel.tag;
    const reps = at('setExtraReps', 0), wt = at('setExtraWeight', 0);
    r.inputs = [reps && reps.tag, wt && wt.tag];
    if(reps) fireListener(a, 'input', fakeEl(reps.data, { value: '12' }));
    if(wt){ fireListener(a, 'input', fakeEl(wt.data, { value: '50' })); fireListener(a, 'change', fakeEl(wt.data, { value: '50' })); }
    const st = a.__stored();
    r.stored = st && st.draft && st.draft.extras.abs ? st.draft.extras.abs.sets.map(s => s.w + '/' + s.r) : null;
    r.pushes = spy.n; r.updatedAt = a.DB.updatedAt;
    const n0 = a.DB.draft.extras.abs.sets.length;
    const add = at('exAddSet');
    if(add) fireListener(a, 'click', fakeEl(add.data));
    const n1 = a.DB.draft.extras.abs.sets.length;
    const rm = at('exRmSet', n1 - 1);
    if(rm) fireListener(a, 'click', fakeEl(rm.data));
    r.counts = [n0, n1, a.DB.draft.extras.abs.sets.length];
    const before = a.DB.draft.extras.abs.name;
    const other = a.ACCESSORIES.abs.examples.find(x => x !== before);
    const sel2 = at('exPick');
    if(sel2){
      fireListener(a, 'input', fakeEl(sel2.data, { value: other }));
      r.afterInput = a.DB.draft.extras.abs.name === before;
      fireListener(a, 'change', fakeEl(sel2.data, { value: other }));
      r.afterChange = a.DB.draft.extras.abs.name === other;
      r.pickEntry = Object.keys(a.ACTIONS.exPick || {});
    }
  } catch(e){ threw = e.message; }
  ok("DELEG-02: an accessory's weight, reps, exercise and set buttons route through the dispatcher",
     !threw && r.def && r.def.days && !r.def.sec && r.hdr === 'button' && r.closed && r.sel === 'select'
       && JSON.stringify(r.inputs) === '["input","input"]'
       && JSON.stringify(r.stored) === '["50/12","50/","50/"]' && r.pushes === 0 && r.updatedAt === 1000
       && JSON.stringify(r.counts) === '[3,4,3]' && r.afterInput && r.afterChange && JSON.stringify(r.pickEntry) === '["change"]',
     { threw, r });
}
/* Exact arguments for every accessory control: the accordion headers (accItem), the extras card's
   header, boxes, select and buttons. The id is a string key; the set index is a number. */
{
  const got = {}, missing = [];
  let threw = null;
  try {
    const a = f2Mid();
    a.__sandbox.toggleAcc('abs');
    const s = {}; f2LogSpied.forEach(n => { s[n] = spyOn(a, n); });
    const fire = (label, pick, type, value) => {
      const c = f2Find(a, pick);
      if(!c){ missing.push(label); return; }
      Object.values(s).forEach(l => { l.length = 0; });
      const el = fakeEl(c.data, { value: value === undefined ? '' : value });
      fireListener(a, type, el);
      const out = {};
      Object.keys(s).forEach(n => { if(s[n].length) out[n] = s[n].map(args => args.map(x => x === el ? '<el>' : x)); });
      got[label] = { tag: c.tag, calls: out };
    };
    const ex = (action, k) => c => c.data.action === action && c.data.id === 'abs' && (k === undefined || c.data.k === String(k));
    fire('warm-up accordion', c => c.data.action === 'toggleAcc' && c.data.key === 'warmup', 'click');
    fire('cool-down accordion', c => c.data.action === 'toggleAcc' && c.data.key === 'stretch', 'click');
    fire('extras header', c => c.data.action === 'toggleAcc' && c.data.key === 'abs', 'click');
    fire('extra weight input', ex('setExtraWeight', 1), 'input', '50');
    fire('extra weight change', ex('setExtraWeight', 1), 'change', '50');
    fire('extra reps input', ex('setExtraReps', 1), 'input', '12');
    fire('extra reps change', ex('setExtraReps', 1), 'change', '12');
    fire('extra remove set', ex('exRmSet', 1), 'click');
    fire('extra select change', ex('exPick'), 'change', 'Cable crunch');
    fire('extra select input', ex('exPick'), 'input', 'Cable crunch');
    fire('extra add set', ex('exAddSet'), 'click');
  } catch(e){ threw = e.message; }
  const want = {
    'warm-up accordion': ['button', { toggleAcc: [['warmup']] }],
    'cool-down accordion': ['button', { toggleAcc: [['stretch']] }],
    'extras header': ['button', { toggleAcc: [['abs']] }],
    'extra weight input': ['input', { exSet: [['abs', 1, 'w', '50']] }],
    'extra weight change': ['input', { exRoll: [['abs', 1, '50']] }],
    'extra reps input': ['input', { exSet: [['abs', 1, 'r', '12']] }],
    'extra reps change': ['input', {}],
    'extra remove set': ['button', { exRmSet: [['abs', 1]] }],
    'extra select change': ['select', { exPick: [['abs', '<el>']] }],
    'extra select input': ['select', {}],
    'extra add set': ['button', { exAddSet: [['abs']] }],
  };
  const wrong = Object.keys(want).filter(k => !got[k] || got[k].tag !== want[k][0] || JSON.stringify(got[k].calls) !== JSON.stringify(want[k][1]))
    .map(k => ({ control: k, want: want[k], got: got[k] || null }));
  ok('DELEG-02: every accessory control calls its function with exactly the arguments the inline handler passed',
     !threw && missing.length === 0 && wrong.length === 0, { threw, missing, wrong: wrong.slice(0, 4) });
}
{
  const r = {};
  let threw = null;
  try {
    const a = f2Mid(d => { d.draft.extras.abs.sets[0].w = EVIL; d.draft.extras.abs.sets[0].r = EVIL; });
    a.__sandbox.toggleAcc('abs');
    const html = a.viewActive();
    r.open = /data-action="exPick"/.test(html);
    r.img = /<img/i.test(html);
    r.escaped = html.split('&quot;&gt;&lt;img').length - 1;
  } catch(e){ threw = e.message; }
  ok('D-09: a hostile accessory value renders escaped', !threw && r.open && r.img === false && r.escaped >= 2, { threw, r });
}

/* ── Phase 5 code review (05-REVIEW.md) ── */
/* WR-01. Nothing constrains DB.unit: validateBackup() accepts any value and normalize() keeps it. It
   lands in the placeholder of every weigh-in box, on Today and on both Progress pages. A hostile unit
   must stay inside that attribute, and Today's boxes must keep their Enter-to-log action (a break-out
   pushes data-action out of the tag). */
{
  const r = {};
  let threw = null;
  try {
    const a = f2TodayWeighIn();
    a.DB.unit = EVIL;
    a.render();
    const holds = (html, id) => (f2InputAttr(html, id, 'placeholder') || '').includes(EVIL);
    const home = f2AppHtml(a), cs = controlsIn(home);
    r.todayWt = holds(home, 'wt-input'); r.todayPet = holds(home, 'pet-input');
    r.enterWt = !!cs.find(c => c.tag === 'input' && c.data.action === 'enter' && c.data.enter === 'logWeight');
    r.enterPet = !!cs.find(c => c.tag === 'input' && c.data.action === 'enter' && c.data.enter === 'logPetWeight');
    a.go('train'); a.setSub('progress'); a.__sandbox.progSubTab('body');
    r.body = holds(f2AppHtml(a), 'wt-input');
    a.__sandbox.progSubTab('pet');
    r.pet = holds(f2AppHtml(a), 'pet-input');
  } catch(e){ threw = e.message; }
  ok('D-09: a hostile weight unit stays inside every weigh-in placeholder, and Enter still logs from Today',
     !threw && Object.values(r).length === 6 && Object.values(r).every(v => v === true), { threw, r });
}
/* WR-02. A merged backup keeps any string in a logged set's w and r, in durationMin and in workout
   (validateBackup() checks shape, normalize() coerces none of them). fmtSet() returns them as they
   are, so every place its text is put into markup escapes it. The duration payload closes the History
   row's button, which would push the rest of the row out of the tap target. */
const CLOSER = '</button>' + EVIL;
function f2HostileSession(id, workout, date, name){
  return { id, workout, date, endedAt: 50, startedAt: 40, durationMin: CLOSER, extras: {},
    entries: [{ name, sets: [{ w: EVIL, r: EVIL, skipped: false }] }] };
}
{
  const r = {};
  let threw = null;
  try {
    const a = f2History();
    a.DB.sessions.push(f2HostileSession('hx', EVIL, dayOff(-1), 'Barbell bench press'));
    a.__sandbox.toggleHist(a.DB.sessions.length - 1);
    const html = f2AppHtml(a);
    r.open = html.includes('data-action="changeSessionDate" data-idx="' + (a.DB.sessions.length - 1) + '"');
    r.img = /<img/i.test(html);
    r.closer = html.split('&lt;/button&gt;').length - 1;
    r.escaped = html.split('&quot;&gt;&lt;img').length - 1;
  } catch(e){ threw = e.message; }
  ok('D-09: a hostile logged set, duration or workout name renders escaped in History',
     !threw && r.open && r.img === false && r.closer >= 2 && r.escaped >= 5, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = f2Log(a => {
      a.DB.sessions.push(f2HostileSession('px', 'PUSH 1', dayOff(-1), a.PROGRAM['PUSH 1'].slots[0].examples[0]));
    });
    a.__sandbox.togglePreview('PUSH 1');
    const html = f2AppHtml(a);
    r.open = /Last: /.test(html);
    r.img = /<img/i.test(html);
    r.escaped = html.split('&quot;&gt;&lt;img').length - 1;
  } catch(e){ threw = e.message; }
  ok("D-09: a hostile logged set renders escaped in the picker preview's last-time line",
     !threw && r.open && r.img === false && r.escaped >= 2, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    /* Slot 0 has an exact match in PUSH 1; slot 1's exercise was last done in another workout, so its
       line takes the "elsewhere" branch. */
    const a = f2Mid(d => {
      d.sessions.push(f2HostileSession('ax', 'PUSH 1', dayOff(-1), d.draft.entries[0].name));
      d.sessions.push(f2HostileSession('bx', 'LEGS 1', dayOff(-1), d.draft.entries[1].name));
    });
    const html = a.viewActive();
    r.exact = /Last time \([^)]*\):/.test(html);
    r.elsewhere = /Last time \([^)]*· LEGS 1\):/.test(html);
    r.img = /<img/i.test(html);
    r.escaped = html.split('&quot;&gt;&lt;img').length - 1;
  } catch(e){ threw = e.message; }
  ok("D-09: a hostile logged set renders escaped in the active workout's last-time lines",
     !threw && r.exact && r.elsewhere && r.img === false && r.escaped >= 4, { threw, r });
}
/* WR-03. The converted-button reset gives button.tap width:100%. That is harmless on a button that is
   itself the card, the row or the list item, but when the button is a flex ITEM that width becomes its
   flex basis: it claims the whole row and squeezes its siblings to min-content (the Log picker's
   "Start ▶" wrapped onto two lines). The suite has no layout engine, so this resolves the basis the
   way the cascade does (inline style over the zero-specificity reset) for every tap button that is a
   direct child of a flex container, on every rendered screen. Which classes are flex containers is
   read from the app's own CSS. */
function f2Decls(body){
  const out = {};
  String(body || '').split(';').forEach(d => { const i = d.indexOf(':'); if(i > 0) out[d.slice(0, i).trim().toLowerCase()] = d.slice(i + 1).trim().toLowerCase(); });
  return out;
}
const F2_RULES = f2CssRules(F2_RAW);
const F2_FLEX_CLASSES = F2_RULES.filter(r => /^\.[\w-]+$/.test(r.selector) && /^(inline-)?flex$/.test(f2Decls(r.body).display || ''))
  .map(r => r.selector.slice(1));
const F2_TAP_WIDTH = (F2_RULES.filter(r => r.selector === ':where(button.tap)').map(r => f2Decls(r.body).width).pop()) || 'auto';
function f2FlexItemTapProblems(html){
  const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;
  const attr = (s, n) => { const m = s.match(new RegExp('\\s' + n + '="([^"]*)"')); return m ? m[1] : ''; };
  const stack = [], bad = [];
  const TAG = /<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let m;
  while((m = TAG.exec(String(html || '')))){
    const [, close, name, rest] = m, tag = name.toLowerCase();
    if(close){ const i = stack.map(x => x.tag).lastIndexOf(tag); if(i >= 0) stack.length = i; continue; }
    const cls = attr(rest, 'class').split(/\s+/).filter(Boolean), style = f2Decls(attr(rest, 'style'));
    const node = { tag, flex: /^(inline-)?flex$/.test(style.display || '') || cls.some(c => F2_FLEX_CLASSES.includes(c)) };
    const parent = stack[stack.length - 1];
    if(tag === 'button' && cls.includes('tap') && parent && parent.flex){
      const flex = (style.flex || '').split(/\s+/).filter(Boolean);
      const basis = style['flex-basis'] || (flex.length === 3 ? flex[2] : '') || style.width || F2_TAP_WIDTH;
      if(basis === '100%') bad.push(`<button class="${cls.join(' ')}" data-action="${attr(rest, 'data-action')}">`);
    }
    if(!VOID.test(tag) && !/\/\s*$/.test(rest)) stack.push(node);
  }
  return bad;
}
{
  const bad = [];
  f2Corpus().forEach(({ label, html }) => f2FlexItemTapProblems(html).forEach(b => bad.push(label + ': ' + b)));
  const picker = [];
  ['with data', 'fresh install'].forEach(state => {
    const shot = f2Corpus().find(c => c.label === `${state}: Train → Log`) || f2Corpus().find(c => c.label.startsWith(state + ':') && /togglePreview/.test(c.html));
    picker.push(!!shot && /data-action="togglePreview"/.test(shot.html));
  });
  const synthetic = {
    squeezed: f2FlexItemTapProblems('<div class="row"><button class="tap" data-action="x">a</button><div>b</div></div>').length === 1,
    inlineFlex: f2FlexItemTapProblems('<span style="display:flex"><button class="tap">a</button></span>').length === 1,
    contentWidth: f2FlexItemTapProblems('<div class="row"><button class="tap" style="width:auto">a</button></div>').length === 0,
    autoBasis: f2FlexItemTapProblems('<div class="row"><button class="tap" style="flex:1 1 auto">a</button></div>').length === 0,
    blockParent: f2FlexItemTapProblems('<div class="card"><button class="row tap">a</button></div>').length === 0,
  };
  ok('WR-03: no converted button that sits in a flex row takes the full-width reset as its flex basis (the Log picker keeps Start on one line)',
     F2_FLEX_CLASSES.includes('row') && F2_TAP_WIDTH === '100%' && picker.every(Boolean) && bad.length === 0 && Object.values(synthetic).every(Boolean),
     { bad: bad.slice(0, 5), picker, flexClasses: F2_FLEX_CLASSES.length, tapWidth: F2_TAP_WIDTH, synthetic });
}
/* WR-04. The dispatcher checks the action NAME as an own key of ACTIONS; the handler for the event
   must be an own key of that action too. With an event handler planted on the app's own
   Object.prototype, a click on a change-only control and a change on a click-only control must run
   nothing, fired through the app's own listeners. The real event still works alongside, so the check
   is not passing on a dead control. */
{
  const a = loadApp(APP_PATH);
  const proto = a.ACTIONS ? Object.getPrototypeOf(a.ACTIONS) : null;
  const planted = [];
  const r = {};
  let threw = null;
  const done = spyOn(a, 'toggleIdeaDone'), removed = spyOn(a, 'removeIdea');
  try {
    if(proto){ proto.click = () => { planted.push('click'); }; proto.change = () => { planted.push('change'); }; }
    const tick = fakeEl({ action: 'toggleIdeaDone', id: 'i1' }, { tagName: 'INPUT' });
    fireListener(a, 'click', tick);
    fireListener(a, 'change', tick);
    const rm = fakeEl({ action: 'removeIdea', id: 'i2' }, { tagName: 'BUTTON' });
    fireListener(a, 'change', rm);
    fireListener(a, 'click', rm);
  } catch(e){ threw = e.message; }
  finally { if(proto){ delete proto.click; delete proto.change; } }
  r.clean = !proto || (!Object.prototype.hasOwnProperty.call(proto, 'click') && !Object.prototype.hasOwnProperty.call(proto, 'change'));
  ok('F2: an event handler inherited through Object.prototype never runs, even on a control whose action exists',
     !threw && !!proto && planted.length === 0 && JSON.stringify(done) === '[["i1"]]' && JSON.stringify(removed) === '[["i2"]]' && r.clean,
     { threw, planted, done, removed, r });
}

/* The phase's two closing properties, stated with no count. Every inventoried call site is an
   action, and nothing in index.html (any event, any quoting, comments included) is an inline
   on-event attribute any more. The synthetic line proves the scanner still sees one. */
{
  const unmapped = F2_INV.filter(r => !(r && (r.action || (Array.isArray(r.actions) && r.actions.length))));
  ok('DELEG-02: every inventoried call site is now a delegated action',
     !F2_INV_ERR && F2_INV.length > 0 && unmapped.length === 0,
     unmapped.slice(0, 5).map(r => r && [r.fn, r.event, r.was].join(' | ')));
}
{
  const scan = typeof scanInlineHandlers === 'function' ? scanInlineHandlers : null;
  const rows = scan ? scan(F2_RAW) : null;
  const synthetic = scan ? scan('<b onmouseover="x()">').length === 1 : false;
  ok('DELEG-04: index.html has no inline on-event attribute left',
     Array.isArray(rows) && rows.length === 0 && synthetic,
     { rows: (rows || []).slice(0, 5).map(r => [r.fn, r.event, r.was].join(' | ')), synthetic });
}

/* ── PROG: add weight and stall follow what was lifted ──
   Ian's rule (Sep 21): "each lift needs to have all sets done for me to progress." These checks drive
   the real flow (latRun seeds history, startWorkout builds the next draft, viewActive renders the card,
   finishWorkout stores the row) on an instance of their own, so the shared `app` state never moves.
   The builders are reused by 08-02 for the stall rule:
     latSess(date, sets, o)  one session with an entry for every slot of o.workout (default PUSH 1); the
                             target slot (o.slot, default the DB lateral raise slot) gets the [w, r,
                             skipped] triples, every other slot `sets: []`. Options: name, deload,
                             skippedDay, blankSets, exId, workout, slot.
     latRun(list)            replaces P.DB with those sessions, seeded at _schema:16 so the registry
                             migration stamps real exercise ids.
     latCard(i, workout)     rebuilds the draft from history and returns the i-th exercise card. */
console.log('\n── PROG: add weight and stall follow what was lifted (PROG-01..05) ──');
{
  const P = loadApp(APP_PATH); spyPushes(P);
  const LW = 'PUSH 1';
  const LAT = P.PROGRAM[LW].slots.findIndex(s => s.examples.includes('DB lateral raise'));
  let latN = 0;
  const latSess = (date, sets, o = {}) => {
    const wk = o.workout || LW, slotIdx = o.slot != null ? o.slot : LAT;
    return { id: 'prog' + (latN++), workout: wk, date, endedAt: 1, extras: {}, skipped: !!o.skippedDay,
      entries: P.PROGRAM[wk].slots.map((s, i) => i !== slotIdx ? { name: s.examples[0], sets: [] }
        : Object.assign({ name: o.name || 'DB lateral raise',
            sets: sets.map(([w, r, sk]) => ({ w: sk ? '' : String(w), r: sk ? '' : String(r), skipped: !!sk, reason: '' })) },
          o.deload ? { deload: true } : {}, o.blankSets != null ? { blankSets: o.blankSets } : {}, o.exId ? { exId: o.exId } : {})) };
  };
  const latRun = list => { P.DB = P.normalize(Object.assign(P.blank(), { _schema: 16, sessions: list, draft: null, unit: 'lb' })); };
  const latCard = (i, workout = LW) => {
    P.DB.draft = null;
    P.__sandbox.startWorkout(workout);
    return P.viewActive().split('<div class="ex-card">')[i + 1] || '';
  };
  const flagOf = card => { const m = /<span class="flag">([\s\S]*?)<\/span>/.exec(card); return m ? m[1] : null; };
  const draftW = (i = LAT) => P.DB.draft.entries[i].sets.map(x => x.w);
  const todayRow = () => P.DB.sessions.find(s => s.workout === LW && s.date === P.todayISO() && !s.deletedAt);

  const S = P.__sandbox;
  ok('PROG: the progression helpers exist',
     ['addWeightVerdict', 'lastAttemptEntry', 'weightStep', 'workedSets', 'setWeightNum', 'addWeightInfo'].every(n => typeof S[n] === 'function'),
     ['addWeightVerdict', 'lastAttemptEntry', 'weightStep', 'workedSets', 'setWeightNum', 'addWeightInfo'].filter(n => typeof S[n] !== 'function'));

  /* Positive control: every set done, at 25 and at the top of 15-20, earns the bump to 27.5. DB lateral
     raise is a dumbbell, so since Phase 9 it moves by the rack's 2.5 below 60, not a flat 5 (EQUIP-04). */
  latRun([ latSess(dayOff(-7), [[25, 20], [25, 20], [25, 20]]) ]);
  {
    const card = latCard(LAT), flag = flagOf(card);
    ok('PROG-01: every set at the top earns ⬆ Add weight with the next weight, and the prefill bumps (EQUIP-04: 25 → 27.5)',
       LAT >= 0 && flag !== null && flag.includes('27.5') && draftW().length === 3 && draftW().every(w => w === '27.5'),
       { LAT, flag, w: draftW() });
  }

  // The reported bug, end to end: two sets at the top plus one skipped set, then the next workout.
  {
    let threw = null;
    try{
      P.setVal(LAT, 0, 'w', '25');
      P.setVal(LAT, 0, 'r', '20');
      P.setVal(LAT, 1, 'w', '25');
      P.setVal(LAT, 1, 'r', '20');
      S.skipSet(LAT, 2);
      P.finishWorkout();
    }catch(e){ threw = String(e && e.stack || e); }
    const row = todayRow(), e = row && row.entries[LAT];
    const worked = e ? e.sets.filter(x => !x.skipped) : [];
    ok('PROG-01: the finished row stores LAT as 25×20, 25×20 plus one skipped set',
       !threw && !!e && worked.length === 2 && worked.every(x => x.w === '25' && x.r === '20') &&
       e.sets.filter(x => x.skipped === true).length === 1,
       { threw, sets: e && e.sets });
    const card = latCard(LAT);
    const aw = S.addWeightInfo(LW, LAT, 'DB lateral raise');
    ok('PROG-01: a skipped set means no ⬆ Add weight next time, and the prefill keeps last time\'s 25',
       !card.includes('class="flag"') && draftW().every(w => w === '25') && !!aw && aw.allTop === false,
       { flag: flagOf(card), w: draftW(), aw });
  }

  /* D-01: a blank set is recorded at finish as an entry-level blankSets count, because finishWorkout
     drops blank rows. Each case starts from one all-top baseline and finishes today's LAT through
     the real draft functions. `rows` holds [w, r] per set on the card; null leaves that set blank. */
  const clone = v => JSON.parse(JSON.stringify(v));
  const TOP3 = [[25, 20], [25, 20], [25, 20]];
  const finishLat = (rows, before) => {
    latRun([ latSess(dayOff(-7), TOP3) ]);
    latCard(LAT);
    if(before) before();
    rows.forEach((v, k) => { if(v){ P.setVal(LAT, k, 'w', String(v[0])); P.setVal(LAT, k, 'r', String(v[1])); } });
    P.finishWorkout();
    return todayRow();
  };
  {
    const row = finishLat([[25, 20], [25, 20], null]), e = row && row.entries[LAT];
    const card = latCard(LAT);
    ok('D-01: a set left blank at finish is stored as blankSets 1, and the next LAT card has no ⬆ Add weight',
       !!e && e.blankSets === 1 && e.sets.length === 2 && !card.includes('class="flag"'),
       { blankSets: e && e.blankSets, sets: e && e.sets.length, flag: flagOf(card) });
  }
  {
    const row = finishLat(TOP3), e = row && row.entries[LAT];
    ok('D-01: a workout with every set filled stores no blankSets key',
       !!e && !('blankSets' in e) && e.sets.length === 3, e);
  }
  {
    finishLat([[25, 20], [25, 20], [25, 20], [25, 20]], () => S.addSet(LAT));
    const flag = flagOf(latCard(LAT));
    ok('D-01: a set added with + Add set counts: four sets at the top earn ⬆ Add weight → 27.5 (EQUIP-04)',
       flag !== null && flag.includes('27.5'), flag);
    finishLat([[25, 20], [25, 20], [25, 20], [25, 19]], () => S.addSet(LAT));
    const card = latCard(LAT);
    ok('D-01: an added set below the top blocks ⬆ Add weight',
       !card.includes('class="flag"'), flagOf(card));
  }
  {
    const row = finishLat([[25, 20], [25, 20]], () => S.rmSet(LAT, 2)), e = row && row.entries[LAT];
    const flag = flagOf(latCard(LAT));
    ok('D-01: a set removed with rmSet is not missing: two sets at the top earn ⬆ Add weight → 27.5 (EQUIP-04), with no blankSets',
       !!e && !('blankSets' in e) && e.sets.length === 2 && flag !== null && flag.includes('27.5'),
       { e, flag });
  }
  {
    const row = finishLat([[25, 20], [25, 20], null]);
    const id = row && row.id;
    let threw = null, draftRows = null, draftBlank = -1;
    try{
      S.editSession(P.DB.sessions.findIndex(s => s.id === id));
      draftRows = P.DB.draft.entries[LAT].sets.length;
      // A restored blank row has no reps; it takes the last worked weight (WR-03), so only r is blank.
      draftBlank = P.DB.draft.entries[LAT].sets.filter(x => !x.skipped && x.r === '').length;
      P.finishWorkout();
    }catch(e){ threw = String(e && e.stack || e); }
    const same = P.DB.sessions.filter(s => s.id === id && !s.deletedAt);
    const e = same.length === 1 ? same[0].entries[LAT] : null;
    const card = latCard(LAT);
    ok('D-01: editSession shows the blank set again, and re-saving keeps blankSets 1 on the same row with no ⬆ Add weight',
       !threw && draftRows === 3 && draftBlank === 1 && same.length === 1 && !!e && e.blankSets === 1 && !card.includes('class="flag"'),
       { threw, draftRows, draftBlank, rows: same.length, blankSets: e && e.blankSets, flag: flagOf(card) });
  }

  /* D-09: the verdict judges the latest attempt on the card, even one with nothing worked, while the
     Last time line keeps showing the last real attempt. */
  const lastTop = [P.__sandbox.fmtSet('25', '20'), P.__sandbox.fmtSet('25', '20'), P.__sandbox.fmtSet('25', '20')].join(',  ');
  {
    latRun([ latSess(dayOff(-14), TOP3), latSess(dayOff(-7), [[0, 0, true], [0, 0, true], [0, 0, true]]) ]);
    const card = latCard(LAT);
    ok('D-09: a later LAT entry with every set skipped gives no ⬆ Add weight, and Last time still shows the all-top sets',
       !card.includes('class="flag"') && card.includes(lastTop), { flag: flagOf(card) });
  }
  {
    latRun([ latSess(dayOff(-14), TOP3), latSess(dayOff(-7), [], { blankSets: 3 }) ]);
    const card = latCard(LAT);
    ok('D-09: a later LAT entry left fully blank (sets [] and blankSets 3) gives no ⬆ Add weight, and Last time still shows the all-top sets',
       !card.includes('class="flag"') && card.includes(lastTop), { flag: flagOf(card) });
  }
  {
    latRun([ latSess(dayOff(-14), TOP3), latSess(dayOff(-7), []) ]);
    const flag = flagOf(latCard(LAT));
    ok('D-07/D-09: a legacy later entry with sets [] and no blankSets was never on the card, so the all-top attempt still earns ⬆ Add weight (→ 27.5, EQUIP-04)',
       flag !== null && flag.includes('27.5'), flag);
  }

  // D-01 / T-8-04: sessions merge as whole rows by mtime, so a stale copy cannot drop the marker.
  {
    const base = latSess(dayOff(-3), [[25, 20], [25, 20]], { blankSets: 1 });
    const localRow = Object.assign(clone(base), { mtime: 2000 });
    const staleRow = Object.assign(clone(base), { mtime: 1000 }); delete staleRow.entries[LAT].blankSets;
    const local = Object.assign(P.blank(), { sessions: [localRow], updatedAt: 100 });
    const stale = Object.assign(P.blank(), { sessions: [staleRow], updatedAt: 9000 });
    const keeps = db => { const rows = (db.sessions || []).filter(s => s.id === base.id);
      return rows.length === 1 && rows[0].entries[LAT].blankSets === 1; };
    const once = P.mergeDB(clone(stale), clone(local));
    const twice = P.mergeDB(clone(stale), clone(once));
    ok('D-01: a stale-device merge replay keeps blankSets 1, and replaying the stale copy again still keeps it',
       keeps(once) && keeps(twice),
       { once: (once.sessions || []).map(s => s.entries[LAT].blankSets), twice: (twice.sessions || []).map(s => s.entries[LAT].blankSets) });
  }

  // T-8-02: blankSets from a hand-edited backup or an old sync can hold anything.
  {
    const verdictFor = bs => { latRun([ latSess(dayOff(-7), TOP3, { blankSets: bs }) ]); return flagOf(latCard(LAT)); };
    const abc = verdictFor('abc'), neg = verdictFor(-2), huge = verdictFor(1e9);
    ok('T-8-02: a garbage blankSets of \'abc\' or -2 does not block ⬆ Add weight, and 1e9 blocks it',
       abc !== null && neg !== null && huge === null, { abc, neg, huge });
    let threw = null, added = -1;
    try{
      const idx = P.DB.sessions.findIndex(s => s.workout === LW && s.entries && s.entries[LAT] && s.entries[LAT].blankSets === 1e9);
      S.editSession(idx);
      added = P.DB.draft.entries[LAT].sets.filter(x => !x.skipped && x.r === '').length;
    }catch(e){ threw = String(e && e.stack || e); }
    ok('T-8-02: editSession on a blankSets 1e9 row adds at most 20 blank rows and does not throw',
       !threw && added > 0 && added <= 20, { threw, added });
    P.DB.draft = null;
  }

  // D-02: every worked set must be at the working weight (the heaviest set).
  {
    latRun([ latSess(dayOff(-7), [[30, 20], [30, 20], [25, 20]]) ]);
    const card = latCard(LAT), aw = S.addWeightInfo(LW, LAT, 'DB lateral raise');
    ok('D-02: 30/30/25 lb all at the top gives no ⬆ Add weight',
       !card.includes('class="flag"') && !!aw && aw.allTop === false, { flag: flagOf(card), aw });
    latRun([ latSess(dayOff(-7), [[30, 20], [30, 20], [30, 20]]) ]);
    const flag = flagOf(latCard(LAT));
    ok('D-02: 30/30/30 lb all at the top gives ⬆ Add weight → 32.5 (EQUIP-04)', flag !== null && flag.includes('32.5'), flag);
  }

  // PROG-05 / D-08: bodyweight (weight 0 or blank) at the top gets a belt or a harder variation, no number.
  [['0', 'weight 0'], ['', 'a blank weight']].forEach(([w, label]) => {
    latRun([ latSess(dayOff(-7), [[w, 20], [w, 20], [w, 20]]) ]);
    const flag = flagOf(latCard(LAT));
    ok(`PROG-05/D-08: bodyweight at the top (${label}) suggests a belt or a harder variation with no number, and the prefill writes none`,
       flag !== null && flag.includes('belt') && flag.includes('harder variation') && !/[0-9]/.test(flag) && draftW().every(x => x === w),
       { flag, w: draftW() });
  });
  {
    latRun([ latSess(dayOff(-7), [['0', 20], ['0', 20], ['0', 19]]) ]);
    const card = latCard(LAT);
    ok('PROG-05/D-08: bodyweight at 20, 20 and 19 gives no add-weight flag', !card.includes('class="flag"'), flagOf(card));
  }

  // T-8-01: the flag escapes what it prints.
  {
    latRun([ latSess(dayOff(-7), TOP3) ]);
    P.DB.unit = '<img src=x>';
    const flag = flagOf(latCard(LAT));
    P.DB.unit = 'lb';
    ok('T-8-01: a hostile unit renders escaped inside the add-weight flag',
       flag !== null && flag.includes('&lt;img') && !flag.includes('<img'), flag);
  }

  // T-8-03: garbage weights from a hand-edited backup never throw or print NaN.
  {
    let threw = null, card = '';
    try{
      latRun([ latSess(dayOff(-7), [['abc', 20], ['abc', 20], ['abc', 20]]) ]);
      card = latCard(LAT);
    }catch(e){ threw = String(e && e.stack || e); }
    ok('T-8-03: LAT sets with weight \'abc\' do not throw, and the card prints no NaN',
       !threw && card.length > 0 && !card.includes('NaN'), { threw, flag: flagOf(card) });
  }

  /* ── the stall rule (08-02): progress is judged session to session ──
     A session is progress when its working weight went up, or stayed the same with at least +1 total
     rep. Three flat sessions in a row after a baseline is a stall. `latStall(list)` seeds the history
     and asks the real rule for the LAT slot. */
  const LATN = 'DB lateral raise';
  const latStall = list => { latRun(list); return S.isStalledSlot(LATN, LW, LAT); };
  const latDays = (seq, o) => seq.map((sets, n) => latSess(dayOff(-40 + 3 * n), sets, (o && o[n]) || {}));
  const w25 = reps => reps.map(r => [25, r]);
  ok('PROG: the stall helpers exist, and the old e1RM series helper is gone',
     ['sessionSummary', 'compareSessions', 'slotHistory', 'stallStreak', 'isStalledSlot'].every(n => typeof S[n] === 'function') && typeof S.slotE1rmSeries !== 'function',
     ['sessionSummary', 'compareSessions', 'slotHistory', 'stallStreak', 'isStalledSlot'].filter(n => typeof S[n] !== 'function'));

  // PROG-03, the reported false warning: reps gained only on sets 2 and 3.
  {
    const stalled = latStall(latDays([w25([20, 17, 15]), w25([20, 18, 15]), w25([20, 18, 16]), w25([20, 19, 16])]));
    const card = latCard(LAT);
    ok('PROG-03: DB lateral raise at 25 lb, 20/17/15 → 20/18/15 → 20/18/16 → 20/19/16, is not stalled and its card shows no ⚠ Stalled',
       stalled === false && card.length > 0 && !card.includes('coach stall'), { stalled, streak: S.stallStreak(LW, LAT, LATN) });
  }
  // PROG-03 / D-06: a baseline and three flats is a stall, with the Deload button on the card.
  {
    const B = w25([20, 18, 16]);
    const stalled = latStall(latDays([B, B, B, B]));
    const card = latCard(LAT);
    ok('PROG-03/D-06: a baseline plus 3 flat sessions (25 lb, 20/18/16 four times) is stalled, and the card shows ⚠ Stalled with Deload −10%',
       stalled === true && card.includes('coach stall') && card.includes('data-action="deloadExercise"'),
       { stalled, streak: S.stallStreak(LW, LAT, LATN) });
    ok('PROG-03: the stall banner says why, and names the workout',
       /no extra rep or weight for 3 sessions in a row on PUSH 1/.test(card), (/<div class="coach stall">([\s\S]*?)<button/.exec(card) || [])[1]);
    ok('PROG-03/D-06: a baseline plus 2 flats is not stalled', latStall(latDays([B, B, B])) === false, S.stallStreak(LW, LAT, LATN));
  }
  // PROG-02: the comparison itself.
  {
    const c = S.compareSessions;
    const got = [c({W:25,reps:50}, {W:30,reps:40}), c({W:25,reps:50}, {W:25,reps:51}), c({W:25,reps:50}, {W:25,reps:50}), c({W:25,reps:50}, {W:20,reps:60})];
    ok('PROG-02: heavier is progress, the same weight with +1 total rep is progress, the same total is flat, and lighter is lighter',
       got.join() === 'progress,progress,flat,lighter', got);
  }

  /* Pauses and restarts. B is a baseline of 20/18/16 at 25 lb (54 reps); a flat repeats it. A pause
     neither counts as flat nor breaks the streak, and the next counted session is compared with the
     last counted one. */
  {
    const B = w25([20, 18, 16]);
    const SKIP = [[25, 20], [25, 18], [0, 0, true]];
    const streak = () => S.stallStreak(LW, LAT, LATN);
    const seq = (list, opts) => { const s = latStall(latDays(list, opts)); return { stalled: s, streak: streak() }; };

    let r = seq([B, B, SKIP, B, B]);
    ok('D-10: B, F, a session with a skipped set, F, F is stalled — the skipped-set session paused the streak, it did not break it',
       r.stalled === true && r.streak === 3, r);
    r = seq([B, B, B, SKIP]);
    ok('D-10: B, F, F, then a session with a skipped set is not stalled (only 2 flats)', r.stalled === false && r.streak === 2, r);
    r = seq([B, B, B, [[25, 20], [25, 20], [0, 0, true]], B]);
    ok('D-10: after a skipped-set session at 20/20, the next 54 is compared with the last counted 54, never the 40, so it is the third flat',
       r.stalled === true && r.streak === 3, r);
    r = seq([B, B, B, [[25, 20], [25, 20]], B], { 3: { blankSets: 1 } });
    ok('D-10/D-01: a session with a set left blank (blankSets 1) pauses the same way, so the sequence is stalled',
       r.stalled === true && r.streak === 3, r);

    r = seq([B, B, [[20, 20], [20, 18], [20, 16]], B, B], { 2: { deload: true } });
    ok('D-05: B, F, a deload at 20 lb, F, F is stalled — the deload paused', r.stalled === true && r.streak === 3, r);
    r = seq([B, B, B, B, B], { 2: { skippedDay: true } });
    ok('D-05: B, F, a skipped day, F, F is stalled — the skipped day paused', r.stalled === true && r.streak === 3, r);
    r = seq([B, B, [], B, B]);
    ok('D-05: an entry with sets [] and no marker in the middle pauses: B, F, empty, F, F is stalled', r.stalled === true && r.streak === 3, r);

    const L = [[20, 20], [20, 18], [20, 16]];
    r = seq([B, L, L, L]);
    ok('D-03: B at 25, then 20 lb (lighter, a restart), then 2 flats at 20 is not stalled', r.stalled === false && r.streak === 2, r);
    r = seq([B, L, L, L, L]);
    ok('D-03: a third flat at 20 after the restart is stalled', r.stalled === true && r.streak === 3, r);
    r = seq([B, [[30, 15], [30, 15], [30, 15]]]);
    ok('D-03: heavier with fewer reps is progress (B at 25, then 30×15×3 gives a streak of 0)', r.streak === 0, r);

    const B1 = w25([20, 18, 17]);
    r = seq([B, B, B, B]);
    const stalledFirst = r.stalled;
    r = seq([B, B, B, B, B1]);
    const clearedBy1 = r.stalled === false && r.streak === 0;
    r = seq([B, B, B, B, B1, B1, B1, B1]);
    ok('D-06: one session of progress clears the warning: B and 3 F is stalled, +1 rep clears it, and 3 more F stall again',
       stalledFirst === true && clearedBy1 && r.stalled === true && r.streak === 3, { stalledFirst, clearedBy1, last: r });
    r = seq([[[40, 20], [40, 20], [40, 20]], w25([15, 15, 15]), w25([16, 15, 15]), w25([16, 16, 15]), w25([16, 16, 16])]);
    ok('D-06: never compared with the all-time best — 40 lb at 20/20/20, then 25 lb gaining 1 rep each time is not stalled',
       r.stalled === false && r.streak === 0, r);
  }

  /* Identity, separate slots, bodyweight, soft delete, hostile data, and nothing stored. */
  {
    const B = w25([20, 18, 16]);
    const FLAT4 = [B, B, B, B];

    // D-04: each workout and slot keeps its own streak.
    const P2 = 'PUSH 2', LAT2 = P.PROGRAM[P2].slots.findIndex(s => s.examples.includes(LATN));
    latRun(latDays(FLAT4).concat([latSess(dayOff(-2), B, { workout: P2, slot: LAT2 })]));
    const s1 = S.isStalledSlot(LATN, LW, LAT), s2 = S.isStalledSlot(LATN, P2, LAT2);
    ok('D-04: 3 flats after a baseline in PUSH 1 stall PUSH 1\'s lateral raise, and PUSH 2\'s own slot is not stalled',
       LAT2 >= 0 && s1 === true && s2 === false, { LAT2, s1, s2 });

    // PROG-04: alias spellings that resolve to one exKey share one streak.
    const ALT = '  db LATERAL   Raise ';
    latRun(latDays(FLAT4, [{}, { name: ALT }, {}, { name: ALT }]));
    const sameKey = P.exKey(ALT) === P.exKey(LATN);
    ok('PROG-04: a baseline plus 3 flats whose entries alternate between spellings of one exKey is stalled',
       sameKey && S.isStalledSlot(LATN, LW, LAT) === true, { sameKey, keys: [P.exKey(ALT), P.exKey(LATN)], streak: S.stallStreak(LW, LAT, LATN) });

    /* PROG-04: a renamed exercise keeps its registry id, so its history follows the new name. Seeded
       on settled data, the way a rename really happens: the boot's registry migration stamps exId
       from the typed name, so a fixture seeded at _schema:16 cannot carry a pre-set id through it.
       The two older entries keep their old typed name under the same exId, and the registry row is
       renamed the way renameExercise does it. */
    latRun(latDays(FLAT4));
    const latId = P.exIdByName(LATN);
    const OLD = 'Dumbbell side raise (old name)', NEW = 'Side raise';
    P.DB.sessions.slice(0, 2).forEach(s => { s.entries[LAT].name = OLD; });
    const row = P.exRow(latId);
    if(row){ row.name = NEW; row.aliases.push(P.normEx(NEW)); }
    ok('PROG-04: a baseline plus 3 flats where the older entries carry the same exId under an old display name is stalled under the current name',
       !!latId && P.DB.sessions[0].entries[LAT].exId === latId && P.exKey(NEW) === latId && S.isStalledSlot(NEW, LW, LAT) === true,
       { latId, exId0: P.DB.sessions[0].entries[LAT].exId, key: P.exKey(NEW), streak: S.stallStreak(LW, LAT, NEW) });

    // PROG-04: merging two exercises joins their streaks.
    const OTHER = 'Lean-away lateral raise';
    latRun(latDays(FLAT4, [{}, {}, { name: OTHER }, { name: OTHER }]));
    const keepId = P.exIdByName(LATN), secondId = P.exEnsure(OTHER);
    const before = S.isStalledSlot(LATN, LW, LAT);
    const merged = P.exMerge(secondId, keepId);
    const after = S.isStalledSlot(LATN, LW, LAT);
    ok('PROG-04: a baseline and 1 flat, then 2 flats under a second exercise, is not stalled until exMerge folds the second into the first',
       !!keepId && !!secondId && keepId !== secondId && merged === true && before === false && after === true,
       { keepId, secondId, merged, before, after });

    // PROG-05 / D-08: bodyweight stalls on reps alone, and +1 rep clears it.
    [['0', 'weight 0'], ['', 'a blank weight']].forEach(([w, label]) => {
      const BW = [[w, 12], [w, 12], [w, 12]], BW1 = [[w, 13], [w, 12], [w, 12]];
      const stalled = latStall(latDays([BW, BW, BW, BW]));
      const cleared = latStall(latDays([BW, BW, BW, BW, BW1]));
      ok(`PROG-05/D-08: bodyweight (${label}) at 12/12/12 four times is stalled, and a session with +1 rep clears it`,
         stalled === true && cleared === false, { stalled, cleared });
    });

    // T-8-10: a soft-deleted session never counts toward a streak.
    {
      const list = latDays(FLAT4);
      Object.assign(list[2], { deletedAt: Date.now(), mtime: Date.now() });
      const stalled = latStall(list);
      ok('T-8-10: a baseline plus 3 flats with one flat soft-deleted is not stalled (liveSessions only)',
         stalled === false && S.stallStreak(LW, LAT, LATN) === 2, { stalled, streak: S.stallStreak(LW, LAT, LATN) });
    }

    /* T-8-08: garbage from a hand-edited backup never throws, never prints NaN, and gives a boolean.
       WR-04: the non-array sets sits on the LATEST session too, so lastRealEntry and lastAnywhere,
       which scan from the newest session, actually read it; an accessory whose sets is not an array
       reaches sessionExercises the same way. */
    {
      let threw = null, res = null, card = '', any = 'unset', accIn = null;
      try{
        const list = latDays([[['abc', 20], [25, 'x'], [25, 18]], B, B, B]);
        list[1].entries[LAT].sets = 'not an array';
        list[list.length - 1].entries[LAT].sets = 'not an array';
        list[list.length - 1].extras = { abs: { name: LATN, sets: 'not an array' } };
        latRun(list);
        res = S.isStalledSlot(LATN, LW, LAT);
        any = S.lastAnywhere(LATN);
        const last = P.DB.sessions[P.DB.sessions.length - 1];
        accIn = P.sessionExercises(last).some(e => e.sets === 'not an array' && e === (last.extras || {}).abs);
        card = latCard(LAT);
      }catch(e){ threw = String(e && e.stack || e); }
      ok('T-8-08/WR-04: weight \'abc\', reps \'x\' and a latest entry and accessory whose sets is not an array give a boolean, no throw, no NaN on the card, and sessionExercises leaves the accessory out',
         !threw && typeof res === 'boolean' && any !== 'unset' && accIn === false && card.length > 0 && !card.includes('NaN'), { threw, res, accIn });
    }

    // D-07: the verdict is computed, never stored, and a boot rewrites no pre-phase session.
    {
      latRun(latDays(FLAT4));
      latCard(LAT);
      const snap = canon(clone(P.DB.sessions));
      let threw = null;
      try{
        S.isStalledSlot(LATN, LW, LAT);
        S.addWeightInfo(LW, LAT, LATN);
        P.viewActive();
      }catch(e){ threw = String(e && e.stack || e); }
      ok('D-07: isStalledSlot, addWeightInfo and viewActive leave every session unchanged — no verdict is stored',
         !threw && canon(P.DB.sessions) === snap, { threw });

      P.DB.draft = null;
      const settled = clone(P.DB);
      const booted = P.normalize(clone(settled));
      const noBlank = settled.sessions.every(s => s.entries.every(e => !('blankSets' in e)));
      ok('D-07: booting data already at the current SCHEMA rewrites no session — no blankSets added, no mtime changed',
         settled._schema === P.SCHEMA && noBlank && canon(booted.sessions) === canon(settled.sessions),
         { schema: settled._schema, SCHEMA: P.SCHEMA, noBlank });
    }
  }

  // The in-app guide states the rules the code applies.
  {
    const line = (rawHtml.split('\n').find(l => l.includes('t:"How to progress"')) || '');
    ok('PROG: the guide\'s How to progress states the stall rule, that a blank set blocks Add weight, and the bodyweight belt',
       /3 sessions/.test(line) && /left blank/.test(line) && /belt/.test(line) && /lighter/.test(line), line.slice(0, 80));
  }

  /* WR-01: a Finish that throws part-way leaves the draft as it was. If finishWorkout dropped the blank
     row from the draft before the throw, the retry would count no blank set, store no blankSets, and
     the workout with a set left blank would earn ⬆ Add weight. exercisePRs throws once here. */
  {
    latRun([ latSess(dayOff(-7), TOP3) ]);
    latCard(LAT);
    P.setVal(LAT, 0, 'w', '25'); P.setVal(LAT, 0, 'r', '20');
    P.setVal(LAT, 1, 'w', '25'); P.setVal(LAT, 1, 'r', '20');
    const realPRs = S.exercisePRs;
    let calls = 0, first = null, retry = null, draftAfter = null;
    S.exercisePRs = function(){ if(calls++ === 0) throw new Error('exercisePRs failed once'); return realPRs.apply(this, arguments); };
    try{ P.finishWorkout(); }catch(e){ first = String(e && e.message || e); }
    const de = P.DB.draft && P.DB.draft.entries[LAT];
    draftAfter = de ? { rows: de.sets.length, blankSets: 'blankSets' in de } : null;
    try{ P.finishWorkout(); }catch(e){ retry = String(e && e.stack || e); }
    S.exercisePRs = realPRs;
    const row = todayRow(), e = row && row.entries[LAT];
    const card = latCard(LAT);
    ok('WR-01: a Finish that throws part-way leaves the draft with its 3 rows and no blankSets, and the retry stores blankSets 1 with no ⬆ Add weight next time',
       first !== null && !!draftAfter && draftAfter.rows === 3 && draftAfter.blankSets === false &&
       !retry && !!e && e.blankSets === 1 && e.sets.length === 2 && !card.includes('class="flag"'),
       { first, draftAfter, retry, blankSets: e && e.blankSets, sets: e && e.sets.length, flag: flagOf(card) });
  }

  /* WR-03: a row the draft creates or restores takes a weight from its neighbours. A blank weight reads
     as bodyweight, so under D-02 a row Ian fills with reps only would quietly block ⬆ Add weight.
     History is all-top at 25, so the draft prefills 27.5 (a dumbbell's 2.5 step, EQUIP-04) and Ian types
     reps only. */
  {
    // 27.5 lb beats the 25 lb history, so these finishes are PRs; the stub keeps the canvas out of it.
    const realConfetti = S.confettiBurst; S.confettiBurst = () => {};
    const repsOnly = n => { for(let k = 0; k < n; k++) P.setVal(LAT, k, 'r', '20'); };
    latRun([ latSess(dayOff(-7), TOP3) ]);
    latCard(LAT);
    S.addSet(LAT);
    const added = P.DB.draft.entries[LAT].sets[3].w;
    repsOnly(4);
    P.finishWorkout();
    const flag = flagOf(latCard(LAT));
    ok('WR-03: + Add set takes the weight above it (27.5), so four sets with only reps typed earn ⬆ Add weight → 30 (EQUIP-04)',
       added === '27.5' && flag !== null && flag.includes('30'), { added, flag });

    latRun([ latSess(dayOff(-7), TOP3) ]);
    latCard(LAT);
    S.skipSet(LAT, 2);
    S.unskipSet(LAT, 2);
    const restored = P.DB.draft.entries[LAT].sets[2].w;
    repsOnly(3);
    P.finishWorkout();
    const flag2 = flagOf(latCard(LAT));
    ok('WR-03: undoing a skip gives the set its weight back (27.5), so three sets with only reps typed earn ⬆ Add weight → 30 (EQUIP-04)',
       restored === '27.5' && flag2 !== null && flag2.includes('30'), { restored, flag: flag2 });

    const row = finishLat([[25, 20], [25, 20], null]);
    const id = row && row.id;
    let threw = null, blankW = null, e = null;
    try{
      S.editSession(P.DB.sessions.findIndex(s => s.id === id));
      blankW = P.DB.draft.entries[LAT].sets[2].w;
      P.setVal(LAT, 2, 'r', '20');
      P.finishWorkout();
      const same = P.DB.sessions.filter(s => s.id === id && !s.deletedAt);
      e = same.length === 1 ? same[0].entries[LAT] : null;
    }catch(err){ threw = String(err && err.stack || err); }
    const flag3 = flagOf(latCard(LAT));
    ok('WR-03: editSession restores a blank row at the last worked weight (25), so filling its reps stores 25×20 three times and earns ⬆ Add weight → 27.5 (EQUIP-04)',
       !threw && blankW === '25' && !!e && !('blankSets' in e) && e.sets.length === 3 && e.sets.every(x => x.w === '25' && x.r === '20') &&
       flag3 !== null && flag3.includes('27.5'),
       { threw, blankW, sets: e && e.sets, flag: flag3 });
    S.confettiBurst = realConfetti;
  }
  P.DB.draft = null;
}

/* ── EQUIP: equipment and weight steps (Phase 9) ──
   Every exercise-registry row carries one synced equipment type, and ⬆ Add weight moves by that type's
   step. Shared builders, reused by the later Phase 9 plans:
     eqNorm(s) / eqSlug(s)      the app's normEx / slugEx, retyped here so a fixture names its row id
                                without reaching into the app.
     eqRow(name, mtime, extra)  one registry row as a schema-18 device stored it (no equip).
     eqSeed18(rows, extra)      a stored blob at _schema 18 holding those rows: the device that updates.
     eqSess(id, workout, date, slotIdx, name, sets, o)
                                one session with an entry for every slot of that workout; the target
                                slot gets the [w, r] pairs, every other slot its first example with
                                sets []. Options: exId, deload, skippedDay.
     eqCard(a, workout, i)      rebuilds the draft from history and returns the i-th exercise card.
     eqRun(a, sessions, extra)  replaces a.DB with those sessions seeded at _schema 16, so migration 17
                                stamps real ids and migration 19 stamps types: the path real history
                                took. A fixture that needs a specific stored equip or mtime sets it on
                                a.DB.exercises AFTER this call, because the migrations rewrite both. */
function eqNorm(s){ return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' '); }
function eqSlug(s){ return eqNorm(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'ex'; }
function eqRow(name, mtime, extra){ return Object.assign({ id: eqSlug(name), name, aliases: [eqNorm(name)], mtime }, extra); }
function eqSeed18(rows, extra){
  return Object.assign(app.blank(), { _schema: 18, draft: null, unit: 'lb', sessions: [], exercises: rows }, extra);
}
function eqSess(id, workout, date, slotIdx, name, sets, o){
  o = o || {};
  return { id, workout, date, endedAt: 1, extras: {}, skipped: !!o.skippedDay,
    entries: app.PROGRAM[workout].slots.map((s, i) => i !== slotIdx ? { name: s.examples[0], sets: [] }
      : Object.assign({ name, sets: sets.map(([w, r]) => ({ w: String(w), r: String(r), skipped: false, reason: '' })) },
          o.exId ? { exId: o.exId } : {}, o.deload ? { deload: true } : {})) };
}
function eqCard(a, workout, i){
  a.DB.draft = null;
  a.__sandbox.startWorkout(workout);
  return a.viewActive().split('<div class="ex-card">')[i + 1] || '';
}
function eqRun(a, sessions, extra){
  a.DB = a.normalize(Object.assign(a.blank(), { _schema: 16, sessions, draft: null, unit: 'lb' }, extra));
}
function eqFlag(card){ const m = /<span class="flag">([\s\S]*?)<\/span>/.exec(card); return m ? m[1] : null; }
console.log('\n── EQUIP: equipment and weight steps (EQUIP-01..06) ──');
{
  /* The tracer, end to end on a device that updates: a schema-18 blob boots, migration 19 types every
     registry row, the boot save stores it, and the card's ⬆ Add weight moves by the type's step. */
  const W = 'PUSH 1';
  const LAT = app.PROGRAM[W].slots.findIndex(s => s.examples.includes('DB lateral raise'));
  const BENCH = app.PROGRAM[W].slots.findIndex(s => s.examples.includes('Barbell bench press'));
  const benchTop = app.PROGRAM[W].slots[BENCH].hi;
  const seed = eqSeed18([ eqRow('DB lateral raise', 1000), eqRow('Barbell bench press', 1000), eqRow('Lunges', 1000) ], {
    sessions: [
      eqSess('eq-lat', W, dayOff(-7), LAT, 'DB lateral raise', [[25, 20], [25, 20], [25, 20]], { exId: 'db-lateral-raise' }),
      eqSess('eq-bench', W, dayOff(-6), BENCH, 'Barbell bench press', [[155, benchTop], [155, benchTop], [155, benchTop]], { exId: 'barbell-bench-press' }),
    ] });
  const EQ = loadApp(APP_PATH, seed); spyPushes(EQ);
  const stored = EQ.__stored() || {};
  const rows = Array.isArray(stored.exercises) ? stored.exercises : [];
  const types = EQ.EQUIP_TYPES || [];
  const lat = rows.find(r => r && r.id === 'db-lateral-raise');
  ok('EQUIP-02/D-14: a schema-18 device boots into the current schema, and every STORED registry row carries a valid equip, mtime old + 1 and equipAt 0',
     stored._schema === app.SCHEMA && rows.length === 3 && rows.every(r => types.indexOf(r.equip) >= 0 && r.mtime === 1001 && r.equipAt === 0) &&
     !!lat && lat.equip === 'dumbbell',
     { schema: stored._schema, rows });

  const latCard = eqCard(EQ, W, LAT), latFlag = eqFlag(latCard);
  const latW = EQ.DB.draft.entries[LAT].sets.map(x => x.w);
  ok('EQUIP-04: DB lateral raise at 25×20 three times earns ⬆ Add weight → 27.5, and the next draft prefills 27.5',
     latFlag !== null && latFlag.includes('27.5') && latW.length === 3 && latW.every(w => w === '27.5'),
     { flag: latFlag, w: latW });

  const benchFlag = eqFlag(eqCard(EQ, W, BENCH));
  ok('EQUIP-04: Barbell bench press at 155 at the top still moves +5 → 160 (the barbell control)',
     benchFlag !== null && benchFlag.includes('160'), benchFlag);
  EQ.DB.draft = null;
}

/* Every exercise name in Ian's 2026-10-10 export, with the type a locked decision gives it (D-01, D-02,
   D-03, D-06). Listed literally: the export itself never enters the repo. */
const EQ_EXPORT_NAMES = [
  ['Barbell bench press','barbell'], ['Romanian deadlift','barbell'], ['Barbell row','barbell'], ['Standing OHP','barbell'],
  ['Barbell incline press','barbell'], ['Barbell curl','barbell'], ['Meadows row','barbell'],
  ['Chest Supported T-Bar Row','barbell'], ['T-bar Row','barbell'],
  ['Rear delt fly','dumbbell'], ['Overhead triceps extension','dumbbell'], ['DB incline press','dumbbell'],
  ['DB lateral raise','dumbbell'], ['Deficit sumo squat','dumbbell'], ['DB fly','dumbbell'], ['DB shoulder press','dumbbell'],
  ['Bulgarian split squat','dumbbell'], ['Hammer curl','dumbbell'], ['Wrist curls','dumbbell'],
  ['Triceps pushdown','cable'], ['Lat pulldown','cable'], ['Straight-arm pulldown','cable'], ['Seated cable row','cable'],
  ['EZ-bar curl','ez'], ['Preacher curl','ez'],
  ['Calf raise machine','machine'], ['Leg press','machine'], ['Reverse pec deck','machine'], ['Seated Fly','machine'],
  ['Seated Flys','machine'], ['Machine crunch','machine'],
  ['Nordic hamstring curl','bodyweight'], ['Lunges','bodyweight'], ['Dead hang','bodyweight'], ['Hanging leg raise','bodyweight'],
  ['Chin-up','bodyweight'], ['Pull-up','bodyweight'], ['Diamond push-ups','bodyweight'],
];
{
  /* The default table and migration 19 on every edge (EQUIP-01, EQUIP-02). */
  const E = loadApp(APP_PATH); spyPushes(E);
  const S = E.__sandbox, types = E.EQUIP_TYPES || [];
  const guess = n => S.equipGuess(n), known = n => S.equipKnown(n);

  const pickable = [];
  Object.keys(E.PROGRAM).forEach(w => (E.PROGRAM[w].slots || []).forEach(s => (s.examples || []).forEach(n => pickable.push(n))));
  Object.keys(E.ACCESSORIES).forEach(id => (E.ACCESSORIES[id].examples || []).forEach(n => pickable.push(n)));
  const unknown = pickable.filter(n => !known(n) || types.indexOf(guess(n)) < 0);
  ok('EQUIP-01: every PROGRAM and ACCESSORIES example has its own row in the default table and a valid type',
     pickable.length > 40 && unknown.length === 0, { count: pickable.length, unknown });

  const wrong = EQ_EXPORT_NAMES.filter(([n, t]) => guess(n) !== t).map(([n, t]) => ({ n, want: t, got: guess(n) }));
  ok('D-01/D-02/D-03/D-06: all 38 names in Ian\'s 2026-10-10 export map to their locked type (Preacher curl EZ bar, Rear delt fly dumbbell, Chest Supported T-Bar Row barbell, Seated Flys machine, Lunges bodyweight)',
     EQ_EXPORT_NAMES.length === 38 && wrong.length === 0, wrong);

  ok('EQUIP-01: the default lookup normalises names the way exKey does (trim, lower-case, collapse whitespace)',
     ['Preacher Curl ', '  PREACHER   curl', 'preacher curl'].every(n => guess(n) === 'ez') && known('  PREACHER   curl'),
     ['Preacher Curl ', '  PREACHER   curl', 'preacher curl'].map(guess));
  ok('EQUIP-01: \'T bar row\' and \'Tbar row\' fall to the T-bar rule and read as barbell',
     guess('T bar row') === 'barbell' && guess('Tbar row') === 'barbell', [guess('T bar row'), guess('Tbar row')]);

  const order = [['DB spider curl', 'dumbbell'], ['Cable preacher curl', 'cable'], ['Machine preacher curl', 'machine'],
                 ['Landmine press', 'barbell'], ['Archer push-ups', 'bodyweight'], ['Zercher carry', 'machine']];
  const misordered = order.filter(([n, t]) => guess(n) !== t).map(([n, t]) => ({ n, want: t, got: guess(n) }));
  ok('EQUIP-01: the name rules run in their fixed order, first match wins (cable and machine beat preacher\'s EZ), and an unknown name falls back to machine',
     misordered.length === 0, misordered);

  const hostile = ['', '   ', null, 'constructor', '__proto__', 'toString'];
  ok('T-9-04: an empty, whitespace or prototype name (constructor, __proto__, toString) reads as machine and is not a known name',
     hostile.every(n => guess(n) === 'machine' && known(n) === false),
     hostile.map(n => ({ n, guess: typeof guess(n) === 'string' ? guess(n) : typeof guess(n), known: known(n) })));

  // equipOf: a stored value counts only when it is one of EQUIP_TYPES.
  const withPreacher = equip => {
    E.DB = E.normalize(E.blank());
    const row = { id: 'preacher-curl', name: 'Preacher curl', aliases: ['preacher curl'], mtime: 1 };
    if(equip !== undefined) row.equip = equip;
    E.DB.exercises = [row];
    return S.equipOf('Preacher curl');
  };
  const junk = [undefined, '', 'laser', '"><img src=x>', {}];
  const read = junk.map(withPreacher);
  ok('T-9-03/EQUIP-01: a missing, empty, unknown, markup or object stored equip reads as the name\'s guess (Preacher curl → ez)',
     read.every(t => t === 'ez'), read.map(t => typeof t === 'string' ? t : typeof t));
  ok('EQUIP-01: a valid stored equip wins over the guess', withPreacher('cable') === 'cable', withPreacher('cable'));

  // Two spellings that normalise to one exKey share one row and one type.
  E.DB = E.normalize(E.blank());
  const sfId = E.exEnsure('Seated Fly');
  ok('EQUIP-01: two spellings of one name share one row and one type',
     E.exKey('  seated   FLY ') === E.exKey('Seated Fly') && E.exKey('Seated Fly') === sfId &&
     S.equipOf('  seated   FLY ') === 'machine' && S.equipOf('Seated Fly') === 'machine' && E.DB.exercises.length === 1,
     { a: E.exKey('  seated   FLY '), b: E.exKey('Seated Fly'), rows: E.DB.exercises });
  eqRun(E, [ eqSess('sf1', 'PUSH 1', dayOff(-9), 2, 'Seated Fly', [[100, 12]]),
             eqSess('sf2', 'PUSH 1', dayOff(-8), 2, 'Seated Flys', [[100, 12]]) ]);
  const sfRows = E.DB.exercises.filter(r => r && (r.aliases || []).some(k => k === 'seated fly' || k === 'seated flys'));
  ok('EQUIP-01: \'Seated Fly\' and \'Seated Flys\' logged at schema 16 migrate to one registry row with one type, machine',
     sfRows.length === 1 && E.exKey('Seated Flys') === E.exKey('Seated Fly') &&
     S.equipOf('Seated Flys') === 'machine' && S.equipOf('Seated Fly') === 'machine' && sfRows[0].equip === 'machine',
     sfRows);

  E.DB = E.normalize(E.blank());
  const zId = E.exEnsure('Zercher carry'), zRow = E.exRow(zId);
  ok('EQUIP-01: a row exEnsure creates carries the guess and equipAt 0 (Zercher carry → machine)',
     !!zRow && zRow.equip === 'machine' && zRow.equipAt === 0, zRow);

  // Migration 19 settles: replaying it on migrated rows rewrites nothing.
  const seed = eqSeed18([ eqRow('DB lateral raise', 1000), eqRow('Preacher curl', 2000), eqRow('Lunges', 'abc') ]);
  const once = app.normalize(clone(seed));
  const twice = app.normalize(clone(once));
  const replayed = app.normalize(Object.assign(clone(once), { _schema: 18 }));
  ok('EQUIP-02/T-9-05: migration 19 is idempotent — a second normalize, and migration 19 replayed on its own output, change no row\'s mtime, equip or equipAt',
     canon(once.exercises) === canon(twice.exercises) && canon(once.exercises) === canon(replayed.exercises),
     { once: once.exercises, replayed: replayed.exercises });
  const abc = once.exercises.find(r => r.id === 'lunges');
  ok('D-14: a row whose mtime is not a number gets mtime 1, never now', !!abc && abc.mtime === 1 && abc.equip === 'bodyweight', abc);

  const empty = app.normalize(eqSeed18([]));
  ok('EQUIP-02: an empty registry stays empty and still reaches the current schema',
     Array.isArray(empty.exercises) && empty.exercises.length === 0 && empty._schema === app.SCHEMA, { ex: empty.exercises, schema: empty._schema });
  const typedRows = [ eqRow('Preacher curl', 7, { equip: 'cable', equipAt: 5 }), eqRow('DB fly', 7, { equip: 'dumbbell', equipAt: 5 }) ];
  const typed = app.normalize(eqSeed18(clone(typedRows)));
  ok('EQUIP-02/T-9-05: rows that already hold a valid equip come back byte-identical',
     JSON.stringify(typed.exercises) === JSON.stringify(typedRows), typed.exercises);
  const tomb = eqRow('Pec deck', 40, { deletedAt: 50 });
  const tombed = app.normalize(eqSeed18([clone(tomb)]));
  ok('EQUIP-02: a tombstoned row is left exactly as it was',
     JSON.stringify(tombed.exercises) === JSON.stringify([tomb]), tombed.exercises);

  const tooNew = app.normalize(eqSeed18([ eqRow('DB fly', 3) ], { _schema: app.SCHEMA + 1 }));
  ok('EQUIP-02: _schema never goes down — a blob from a newer build keeps its number', tooNew._schema === app.SCHEMA + 1, tooNew._schema);

  // D-03: migration 19 rewrites registry rows only, so the June Rear delt fly sessions stay where they are.
  const RD = app.PROGRAM['PULL 1'].slots.findIndex(s => s.examples.includes('Rear delt fly'));
  const rdSessions = [
    Object.assign(eqSess('rd1', 'PULL 1', '2026-06-08', RD, 'Rear delt fly', [[40, 15], [40, 15]], { exId: 'rear-delt-fly' }), { mtime: 500 }),
    Object.assign(eqSess('rd2', 'PULL 1', '2026-06-15', RD, 'Rear delt fly', [[55, 15], [55, 15]], { exId: 'rear-delt-fly' }), { mtime: 500 }),
  ];
  const rdOut = app.normalize(eqSeed18([ eqRow('Rear delt fly', 300) ], { sessions: clone(rdSessions) }));
  ok('D-03: migration 19 touches no session — both Rear delt fly sessions are unchanged and still say Rear delt fly',
     canon(rdOut.sessions) === canon(rdSessions) && rdOut.sessions.every(s => s.entries[RD].name === 'Rear delt fly'),
     rdOut.sessions.map(s => ({ id: s.id, mtime: s.mtime, name: s.entries[RD].name })));
}
{
  /* Steps follow Ian's rack and stacks (EQUIP-04, amended by D-08, D-10, D-17). */
  const F = loadApp(APP_PATH); spyPushes(F);
  const S = F.__sandbox, step = (n, w) => S.weightStep(n, w);
  F.DB = F.normalize(F.blank());
  const lbTable = {
    bench: step('Barbell bench press', 100), ez: step('EZ-bar curl', 60), press: step('Leg press', 300),
    cable: step('Triceps pushdown', 25),
    db575: step('DB incline press', 57.5), db60: step('DB incline press', 60), db65: step('DB incline press', 65),
    db0: step('DB incline press', 0), dbU: step('DB incline press', undefined),
    chin: step('Chin-up', 25), lunges: step('Lunges', 0),
  };
  ok('EQUIP-04/D-08: with no registry rows the guess decides — barbell, EZ and machine +5, cable +2.5, a dumbbell +2.5 below 60 and +5 from 60, bodyweight no number',
     F.DB.exercises.length === 0 &&
     lbTable.bench === 5 && lbTable.ez === 5 && lbTable.press === 5 && lbTable.cable === 2.5 &&
     lbTable.db575 === 2.5 && lbTable.db60 === 5 && lbTable.db65 === 5 && lbTable.db0 === 2.5 && lbTable.dbU === 2.5 &&
     lbTable.chin === null && lbTable.lunges === null,
     lbTable);
  ok('D-17 (A3 reading): a suggestion landing at or under 60 never comes from +5 (57.5 → 60), and a dumbbell AT 60 moves to 65',
     57.5 + step('DB incline press', 57.5) === 60 && 60 + step('DB incline press', 60) === 65 && 65 + step('DB incline press', 65) === 70,
     [57.5 + step('DB incline press', 57.5), 60 + step('DB incline press', 60), 65 + step('DB incline press', 65)]);

  const PUSH = 'PUSH 1', PULL = 'PULL 1';
  const INC = app.PROGRAM[PUSH].slots.findIndex(s => s.examples.includes('DB incline press'));
  const TRI = app.PROGRAM[PUSH].slots.findIndex(s => s.examples.includes('Triceps pushdown'));
  const BENCH = app.PROGRAM[PUSH].slots.findIndex(s => s.examples.includes('Barbell bench press'));
  const CHIN = app.PROGRAM[PULL].slots.findIndex(s => s.examples.includes('Chin-up'));
  const top = (w, slot, n) => { const hi = app.PROGRAM[w].slots[slot].hi; return [[n, hi], [n, hi], [n, hi]]; };
  const cardAt = (w, slot, name, load, extra) => {
    eqRun(F, [ eqSess('st-' + slot + '-' + load, w, dayOff(-7), slot, name, top(w, slot, load)) ], extra);
    const card = eqCard(F, w, slot);
    return { card, flag: eqFlag(card), draft: F.DB.draft.entries[slot].sets.map(x => x.w), name: F.DB.draft.entries[slot].name };
  };
  const ladder = [[57.5, '60'], [60, '65'], [65, '70']].map(([w, want]) => {
    const c = cardAt(PUSH, INC, 'DB incline press', w);
    return { w, want, name: c.name, flag: c.flag, draft: c.draft,
             good: c.flag !== null && c.flag.includes('→ ' + want + ' lb') && c.draft.length > 0 && c.draft.every(x => x === want) };
  });
  ok('D-08/D-17: on the card, DB incline press all at the top shows → 60 from 57.5, → 65 from 60 and → 70 from 65, and the prefill matches',
     ladder.every(x => x.good), ladder.map(({ w, name, flag, draft }) => ({ w, name, flag, draft })));
  {
    const c = cardAt(PUSH, TRI, 'Triceps pushdown', 25);
    ok('EQUIP-04: a cable stack moves 2.5 — Triceps pushdown all at the top at 25 shows → 27.5, and the prefill matches',
       c.flag !== null && c.flag.includes('→ 27.5 lb') && c.draft.every(x => x === '27.5'), { flag: c.flag, draft: c.draft });
  }
  {
    const c = cardAt(PULL, CHIN, 'Chin-up', 25);
    ok('Phase 8 D-08/EQUIP-04: a bodyweight lift logged with a load at the top shows (belt) or harder variation with no number, keeps the prefill at 25, and never prints NaN',
       c.flag !== null && c.flag.includes('(belt) or harder variation') && !/\d/.test(c.flag) &&
       c.draft.every(x => x === '25') && !c.card.includes('NaN'),
       { name: c.name, flag: c.flag, draft: c.draft, nan: c.card.includes('NaN') });
  }

  // D-10: kg keeps a flat 2.5 for every non-bodyweight type.
  F.DB = F.normalize(F.blank()); F.DB.unit = 'kg';
  const kgTable = { bench: step('Barbell bench press', 100), db65: step('DB incline press', 65),
                    cable: step('Triceps pushdown', 25), chin: step('Chin-up', 25) };
  ok('D-10: in kg every non-bodyweight type moves a flat 2.5, and bodyweight still gets no number',
     kgTable.bench === 2.5 && kgTable.db65 === 2.5 && kgTable.cable === 2.5 && kgTable.chin === null, kgTable);
  {
    const c = cardAt(PUSH, BENCH, 'Barbell bench press', 100, { unit: 'kg' });
    ok('D-10: a Barbell bench press all at the top at 100 kg shows → 102.5 kg',
       c.flag !== null && c.flag.includes('→ 102.5 kg') && c.draft.every(x => x === '102.5'), { flag: c.flag, draft: c.draft });
  }

  // A stored choice beats the guess (set on the row after the migrations ran).
  eqRun(F, [ eqSess('st-own', PUSH, dayOff(-7), BENCH, 'Barbell bench press', top(PUSH, BENCH, 100)) ]);
  const benchRow = F.exRow('barbell-bench-press');
  if(benchRow){ benchRow.equip = 'dumbbell'; benchRow.equipAt = 1; }
  ok('EQUIP-04: a stored type beats the guess — Barbell bench press stored as a dumbbell moves 5 at 100 and 2.5 at 50',
     !!benchRow && step('Barbell bench press', 100) === 5 && step('Barbell bench press', 50) === 2.5,
     { row: benchRow, at100: step('Barbell bench press', 100), at50: step('Barbell bench press', 50) });

  // T-9-04: a hostile unit never indexes INCREMENT, so the step stays a number.
  eqRun(F, [ eqSess('st-hostile', PUSH, dayOff(-7), BENCH, 'Barbell bench press', top(PUSH, BENCH, 100)) ]);
  F.DB.unit = '__proto__';
  const hostileStep = step('Barbell bench press', 100);
  const hostileCard = eqCard(F, PUSH, BENCH);
  ok('T-9-04: a unit of __proto__ still gives a numeric step, and the card shows no [object',
     typeof hostileStep === 'number' && !hostileCard.includes('[object'), { hostileStep: typeof hostileStep, flag: eqFlag(hostileCard) });
  F.DB.unit = 'lb';
  F.DB.draft = null;
}

/* ── EQUIP sync: the registry merges per row (Phase 9, plan 09-02) ──
   DB.exercises used to ride along whole from the side with the newer updatedAt, so an equipment
   choice made on one device was lost on the other device's next save. These checks replay that. */
/* The setExEquip select for `id` in rendered Settings HTML: its options and the selected one. */
function eqSelectOf(html, id){
  const re = /<select\b[^>]*data-action="setExEquip"[^>]*>([\s\S]*?)<\/select>/g;
  let m;
  while((m = re.exec(String(html || '')))){
    const idm = /data-id="([^"]*)"/.exec(m[0]);
    if(!idm || idm[1] !== id) continue;
    const opts = [];
    const ore = /<option value="([^"]*)"([^>]*)>([\s\S]*?)<\/option>/g;
    let o;
    while((o = ore.exec(m[1]))) opts.push({ value: o[1], selected: /\bselected\b/.test(o[2]), label: o[3] });
    return { tag: m[0].slice(0, m[0].indexOf('>') + 1), opts, selected: (opts.find(x => x.selected) || {}).value || null };
  }
  return null;
}
const EQ_PULL2 = 'PULL 2';
const EQ_PC = app.PROGRAM[EQ_PULL2].slots.findIndex(s => s.examples.includes('Preacher curl'));
asyncBlock('EQUIP-03 tracer: an equipment choice in Settings reaches the cloud past a newer device', async () => {
  const seed = eqSeed18([eqRow('Preacher curl', 1000)], {
    sessions: [eqSess('pc1', EQ_PULL2, dayOff(-5), EQ_PC, 'Preacher curl', [[35, 12], [35, 12], [35, 12]], { exId: 'preacher-curl' })] });
  const a = loadApp(APP_PATH, seed);
  const spy = spyPushes(a);
  try{
    /* Device B, the cloud: the same history, a newer updatedAt, and one weigh-in A never saw. */
    const remote = a.normalize(clone(seed));
    remote.updatedAt = Date.now() + 60000;
    remote.weights = (remote.weights || []).concat([{ date: dayOff(-1), value: 190, mtime: 5 }]);
    const html = a.__sandbox.exercisesCardHTML();
    const sel = eqSelectOf(html, 'preacher-curl');
    const ctl = controlsIn(html).find(c => c.data.action === 'setExEquip' && c.data.id === 'preacher-curl');
    ok('EQUIP-03 tracer: Settings → Exercises shows one equipment select for Preacher curl, six options in EQUIP_TYPES order, EZ bar selected',
       !!sel && !!ctl && ctl.tag === 'select' && sel.opts.length === 6 &&
         sel.opts.map(o => o.value).join() === (a.EQUIP_TYPES || []).join() && sel.selected === 'ez',
       sel);
    fireAction(a, 'change', fakeEl({ action: 'setExEquip', id: 'preacher-curl' }, { value: 'dumbbell' }));
    const row = (a.DB.exercises || []).find(r => r && r.id === 'preacher-curl') || {};
    ok('EQUIP-03 tracer: the change stores dumbbell on the registry row with a positive equipAt, and pushes once',
       row.equip === 'dumbbell' && typeof row.equipAt === 'number' && row.equipAt > 0 && spy.n === 1,
       { equip: row.equip, equipAt: row.equipAt, pushes: spy.n });
    const cloud = fakeCloud(a, remote, { signedIn: true });
    await a.pushNow(true);
    const last = cloud.writes.length ? JSON.parse(cloud.writes[cloud.writes.length - 1].blob) : null;
    const wRow = last && (last.exercises || []).find(r => r && r.id === 'preacher-curl');
    ok('EQUIP-03 tracer: the blob written to the cloud past the newer device says dumbbell for Preacher curl',
       !!wRow && wRow.equip === 'dumbbell', { writes: cloud.writes.length, row: wRow, status: a.SYNC.status });
    ok('EQUIP-03 tracer: the same push keeps the other device\'s weigh-in (union, never overwrite)',
       !!last && (last.weights || []).some(w => w && w.date === dayOff(-1) && +w.value === 190),
       last && last.weights);
  } finally { a.SYNC.docRef = null; a.SYNC.user = null; }
});
{
  /* Two devices, every order, replayed twice (EQUIP-02, D-14, EQUIP-03). A registry row's fields come
     from the copy with the newest mtime, and its equip from the copy with the newest valid equipAt. */
  const M = app.mergeDB, types = app.EQUIP_TYPES || [];
  const rowOf = (db, id) => ((db && db.exercises) || []).find(x => x && x.id === id) || null;
  const allTyped = db => ((db && db.exercises) || []).length > 0 && db.exercises.every(x => types.indexOf(x.equip) >= 0);
  const regDB = (rows, updatedAt) => Object.assign(app.blank(), { exercises: rows, updatedAt });
  /* Runs fn(a, b) on fresh clones, and reports whether either input was changed by the call. */
  const pure = (a, b, fn) => { const ca = canon(a), cb = canon(b); const out = fn(a, b); return { out, intact: canon(a) === ca && canon(b) === cb }; };
  let intact = true;
  const merge = (a, b) => { const p = pure(a, b, M); if(!p.intact) intact = false; return p.out; };

  // EQUIP-02: an older device that never ran migration 19, newer by updatedAt.
  const seedRows = () => [eqRow('Preacher curl', 1000), eqRow('DB lateral raise', 1000)];
  const L = app.normalize(clone(eqSeed18(seedRows())));
  const S = clone(eqSeed18(seedRows())); S.updatedAt = 9e12;
  const sl = merge(S, L), ls = merge(L, S), slAgain = merge(clone(S), sl), lsAgain = merge(ls, clone(S));
  ok('EQUIP-02/D-14: the migrated copy\'s rows are at mtime old + 1, so the stale un-migrated copy (no equip, mtime 1000, newer updatedAt) loses on every row',
     L.exercises.every(x => x.mtime === 1001) && S.exercises.every(x => x.mtime === 1000 && !('equip' in x)),
     { L: L.exercises, S: S.exercises });
  ok('EQUIP-02: merging the stale un-migrated device in both orders, then replaying it again, leaves every exercise\'s type in place',
     [sl, ls, slAgain, lsAgain].every(allTyped) &&
       [sl, ls, slAgain, lsAgain].every(db => rowOf(db, 'preacher-curl').equip === 'ez' && rowOf(db, 'db-lateral-raise').equip === 'dumbbell'),
     [sl, ls, slAgain, lsAgain].map(db => db.exercises));

  // D-14: a rename made on the stale device later than the migration still wins, and keeps the type.
  const S2 = clone(S);
  Object.assign(rowOf(S2, 'preacher-curl'), { name: 'EZ preacher curl', aliases: ['preacher curl', 'ez preacher curl'], mtime: 5000 });
  const rn = [merge(S2, L), merge(L, S2)];
  rn.push(merge(clone(S2), rn[0]), merge(rn[1], clone(S2)));
  ok('D-14: a rename on the un-migrated device with a later mtime wins its name AND keeps a valid type, in both orders, replayed twice',
     rn.every(db => { const x = rowOf(db, 'preacher-curl'); return !!x && x.name === 'EZ preacher curl' && types.indexOf(x.equip) >= 0; }) && rn.every(allTyped),
     rn.map(db => rowOf(db, 'preacher-curl')));

  // EQUIP-03: Ian's choice on A against a later rename of the same row on B.
  const A = regDB([eqRow('Preacher curl', 7000, { equip: 'dumbbell', equipAt: 7000 })], 100);
  const B = regDB([{ id: 'preacher-curl', name: 'EZ preacher curl', aliases: ['preacher curl', 'ez preacher curl'], mtime: 9000, equip: 'ez', equipAt: 0 }], 200);
  const ch = [merge(A, B), merge(B, A)];
  ch.push(merge(clone(A), ch[0]), merge(ch[1], clone(B)), merge(clone(B), ch[0]), merge(ch[1], clone(A)));
  ok('EQUIP-03: Ian\'s choice (dumbbell, equipAt 7000) survives a later rename on the other device: the merged row has the rename AND the choice, both orders, replayed twice',
     ch.every(db => { const x = rowOf(db, 'preacher-curl'); return !!x && x.name === 'EZ preacher curl' && x.equip === 'dumbbell' && x.equipAt === 7000; }),
     ch.map(db => rowOf(db, 'preacher-curl')));

  // EQUIP-03: a row created on one device survives the other device being newer.
  const NA = regDB([eqRow('Preacher curl', 100, { equip: 'ez', equipAt: 0 }), eqRow('Zercher carry', 50, { equip: 'machine', equipAt: 0 })], 100);
  const NB = regDB([eqRow('Preacher curl', 100, { equip: 'ez', equipAt: 0 })], 9e12);
  const nr = [merge(NA, NB), merge(NB, NA)];
  ok('EQUIP-03: a registry row created on one device (Zercher carry) survives the other device being newer, in both orders',
     nr.every(db => !!rowOf(db, 'zercher-carry') && rowOf(db, 'zercher-carry').equip === 'machine'), nr.map(db => db.exercises));

  // T-9-10: hostile clocks. B wins the row on mtime but its equip clock is no clock at all.
  const HA = regDB([eqRow('Preacher curl', 100, { equip: 'ez', equipAt: 0 })], 100);
  const HL = regDB([eqRow('Preacher curl', 200, { equip: 'laser', equipAt: 9e15 })], 200);
  const HC = regDB([eqRow('Preacher curl', 200, { equip: 'cable', equipAt: 'abc' })], 200);
  const hl = [merge(HA, HL), merge(HL, HA)], hc = [merge(HA, HC), merge(HC, HA)];
  ok('T-9-10: an equip of \'laser\' at equipAt 9e15 never replaces the other device\'s valid ez, in both orders',
     hl.every(db => rowOf(db, 'preacher-curl').equip === 'ez'), hl.map(db => rowOf(db, 'preacher-curl')));
  ok('T-9-10: an equipAt of \'abc\' counts as no clock, so equipAt 0 ez wins the field even though the other row wins on mtime',
     hc.every(db => { const x = rowOf(db, 'preacher-curl'); return x.equip === 'ez' && x.equipAt === 0 && x.mtime === 200; }),
     hc.map(db => rowOf(db, 'preacher-curl')));

  // A tie on equipAt goes to the type that sorts first, whichever side is remote and whichever copy
  // won the row (IN-02 supersedes 09-02's "the mtime winner's own equip", which was not associative).
  const TA = regDB([eqRow('Preacher curl', 100, { equip: 'cable', equipAt: 500 })], 100);
  const TB = regDB([eqRow('Preacher curl', 200, { equip: 'machine', equipAt: 500 })], 200);
  const tie = [merge(TA, TB), merge(TB, TA)];
  ok('EQUIP-03/IN-02: two copies at the same equipAt take the type that sorts first (cable over machine), in both orders',
     tie.every(db => rowOf(db, 'preacher-curl').equip === 'cable' && rowOf(db, 'preacher-curl').equipAt === 500), tie.map(db => rowOf(db, 'preacher-curl')));

  // T-9-13: the newer side's order, then the older side's new rows, never sorted.
  const ON = regDB([eqRow('x', 10), eqRow('y', 11)], 200), OO = regDB([eqRow('z', 12), eqRow('x', 9)], 100);
  const ord = [merge(ON, OO), merge(OO, ON)].map(db => db.exercises.map(x => x.id).join());
  ok('T-9-13: the merged registry keeps the newer side\'s order, then the older side\'s new rows, in both orders (never sorted)',
     ord.every(s => s === 'x,y,z'), ord);

  // The merge laws, on three devices with overlapping ids, distinct mtimes and distinct equipAts.
  const content = db => canon(((db && db.exercises) || []).reduce((o, x) => { o[x.id] = x; return o; }, {}));
  const D1 = regDB([eqRow('Preacher curl', 110, { equip: 'ez', equipAt: 0 }), eqRow('Lunges', 300, { equip: 'bodyweight', equipAt: 20 }),
    eqRow('Face pull', 140, { equip: 'cable', equipAt: 40 })], 100);
  const D2 = regDB([eqRow('Preacher curl', 220, { equip: 'machine', equipAt: 60 }), eqRow('Lunges', 230, { equip: 'dumbbell', equipAt: 80 }),
    eqRow('Zercher carry', 240, { equip: 'barbell', equipAt: 10 })], 200);
  const D3 = regDB([eqRow('Preacher curl', 330, { equip: 'cable', equipAt: 30 }), eqRow('Face pull', 340, { equip: 'machine', equipAt: 5 }),
    eqRow('Zercher carry', 350, { equip: 'machine', equipAt: 90 }), eqRow('Lunges', 360, { equip: 'barbell', equipAt: 1 })], 300);
  const laws = {
    idempotent: [D1, D2, D3].every(d => content(merge(d, clone(d))) === content(d)),
    commutative: [[D1, D2], [D1, D3], [D2, D3]].every(([p, q]) => content(merge(p, q)) === content(merge(q, p))),
    associative: content(merge(merge(D1, D2), D3)) === content(merge(D1, merge(D2, D3))) &&
                 content(merge(merge(D3, D1), D2)) === content(merge(D3, merge(D1, D2))),
  };
  ok('EQUIP-03: the registry merge is idempotent, commutative and associative on registry fixtures', laws.idempotent && laws.commutative && laws.associative, laws);
  ok('T-9-13: no registry merge above mutated either of its inputs', intact, intact);
}
{
  /* A merged-away exercise stays merged (EQUIP-03, CLAUDE.md soft deletes). Now that the registry
     unions per row, a hard delete would be resurrected by any device still holding the live row. */
  const W = 'PUSH 1';
  const seed = eqSeed18([eqRow('Seated fly', 1000), eqRow('Pec deck', 1000)], { sessions: [
    eqSess('fly1', W, dayOff(-9), 0, 'Seated fly', [[100, 12]], { exId: 'seated-fly' }),
    eqSess('pec1', W, dayOff(-8), 0, 'Pec deck', [[110, 12]], { exId: 'pec-deck' }),
  ] });
  const A = loadApp(APP_PATH, seed); spyPushes(A);
  const live = id => (A.DB.exercises || []).find(x => x && x.id === id) || null;
  /* B: a stale copy taken before the merge, where pec-deck is live with its alias, newer by updatedAt. */
  const B = clone(A.DB); B.draft = null; B.updatedAt = Date.now() + 60000;
  const bPec = (B.exercises || []).find(x => x && x.id === 'pec-deck') || {};
  const label = A.exLabel('seated-fly');
  const merged = A.exMerge('pec-deck', 'seated-fly');
  const tomb = live('pec-deck');
  ok('EQUIP-03: exMerge leaves a tombstone — the merged row stays in DB.exercises with a numeric deletedAt, mergedInto, empty aliases and a touched mtime',
     merged === true && !!tomb && typeof tomb.deletedAt === 'number' && tomb.mergedInto === 'seated-fly' &&
       Array.isArray(tomb.aliases) && tomb.aliases.length === 0 && tomb.mtime > 1001,
     tomb);
  ok('EQUIP-03: exRow reads live rows only — the tombstone reads as no row, and the survivor\'s label is unchanged',
     A.exRow('pec-deck') === null && A.exLabel('seated-fly') === label && A.exIdByName('Pec deck') === 'seated-fly',
     { exRow: A.exRow('pec-deck'), label: A.exLabel('seated-fly'), resolves: A.exIdByName('Pec deck') });

  const R = loadApp(APP_PATH); spyPushes(R);
  const adopted = db => { R.DB = db; return { tomb: !!(db.exercises || []).find(x => x && x.id === 'pec-deck' && x.deletedAt),
    resolves: R.exIdByName('Pec deck'), row: R.exRow('pec-deck') }; };
  const ba = A.mergeDB(clone(B), clone(A.DB)), ab = A.mergeDB(clone(A.DB), clone(B));
  const res = [ba, ab, A.mergeDB(clone(B), clone(ba)), A.mergeDB(clone(ab), clone(B))].map(adopted);
  ok('EQUIP-03: a stale device whose pec-deck is still live (alias \'pec deck\', mtime 1001, newer updatedAt) cannot resurrect it — both orders, replayed twice',
     bPec.mtime === 1001 && (bPec.aliases || []).indexOf('pec deck') >= 0 && !bPec.deletedAt &&
       res.every(x => x.tomb && x.resolves === 'seated-fly' && x.row === null),
     res);

  // The better type carries into the survivor; a worse one never replaces it.
  const T = loadApp(APP_PATH); spyPushes(T);
  T.DB.exercises = [eqRow('Seated fly', 100, { equip: 'machine', equipAt: 0 }), eqRow('Pec deck', 100, { equip: 'cable', equipAt: 7000 })];
  T.exMerge('pec-deck', 'seated-fly');
  const up = T.exRow('seated-fly');
  T.DB.exercises = [eqRow('Seated fly', 100, { equip: 'cable', equipAt: 7000 }), eqRow('Pec deck', 100, { equip: 'machine', equipAt: 0 })];
  T.exMerge('pec-deck', 'seated-fly');
  const keep = T.exRow('seated-fly');
  ok('EQUIP-03: exMerge carries the higher-equipAt type into the survivor (machine at 0 ← cable at 7000), and a lower one never replaces it',
     !!up && up.equip === 'cable' && up.equipAt === 7000 && !!keep && keep.equip === 'cable' && keep.equipAt === 7000,
     { up, keep });

  // A tombstoned id is never reused.
  T.DB.exercises = [eqRow('Foo', 100, { equip: 'machine', equipAt: 0 }), eqRow('Bar', 100, { equip: 'machine', equipAt: 0 })];
  T.exMerge('foo', 'bar');
  const fooId = T.exEnsure('Foo!');
  ok('EQUIP-03: after foo is merged into bar, exEnsure(\'Foo!\') makes a new row foo-2, never reusing the tombstoned foo',
     fooId === 'foo-2' && T.DB.exercises.filter(x => x.id === 'foo').length === 1 && !!T.DB.exercises.find(x => x.id === 'foo').deletedAt,
     { fooId, rows: T.DB.exercises.map(x => x.id) });

  // Refusals: a tombstone, a type outside EQUIP_TYPES, an unknown id. No write, no push, no toast.
  const spy = spyPushes(A);
  let toasts = 0; const realToast = A.__sandbox.toast; A.__sandbox.toast = () => { toasts++; };
  const before = canon(A.DB.exercises);
  const setEq = A.__sandbox.setExerciseEquip;
  if(typeof setEq === 'function'){ setEq('pec-deck', 'machine'); setEq('seated-fly', 'laser'); setEq('constructor', 'cable'); }
  A.__sandbox.toast = realToast;
  ok('T-9-10: setExerciseEquip refuses a tombstoned id, a type outside EQUIP_TYPES and an unknown id, with no write, no push and no toast',
     typeof setEq === 'function' && canon(A.DB.exercises) === before && spy.n === 0 && toasts === 0,
     { fn: typeof setEq, changed: canon(A.DB.exercises) !== before, pushes: spy.n, toasts });

  const html = A.__sandbox.exercisesCardHTML();
  ok('EQUIP-03: after the merge, Settings → Exercises renders no control for the merged-away pec-deck',
     !controlsIn(html).some(c => c.data.id === 'pec-deck') && !html.includes('data-id="pec-deck"'), controlsIn(html).map(c => c.data));
}
{
  /* CR-01 (09-REVIEW): a merged-away id can still arrive after the merge. exMerge restamps every row
     it can see, but two kinds of entry escape it: a session the other device finished before it heard
     about the merge, and this device's own draft, which adoptMerged keeps exactly as it was (the
     draft never crosses the wire). Identity follows the tombstone's mergedInto, so either one lists
     under the survivor and the lift keeps one history. Both orders, replayed twice. */
  const W = 'PUSH 1';
  const pair = r => r.id === 'db-curl' || r.id === 'dumbbell-curl';
  const seed = eqSeed18([eqRow('DB curl', 1000), eqRow('Dumbbell curl', 1000)], { sessions: [
    eqSess('cr-a', W, dayOff(-9), 0, 'DB curl', [[30, 10]], { exId: 'db-curl' }),
    eqSess('cr-b', W, dayOff(-8), 0, 'Dumbbell curl', [[30, 11]], { exId: 'dumbbell-curl' }),
  ] });
  const A = loadApp(APP_PATH, seed); spyPushes(A);
  /* B: the other device, copied before the merge, which then finishes a session under db-curl. */
  const B = clone(A.DB); B.draft = null;
  A.exMerge('db-curl', 'dumbbell-curl');
  B.sessions.push(Object.assign(eqSess('cr-c', W, dayOff(-1), 0, 'DB curl', [[30, 12]], { exId: 'db-curl' }), { mtime: Date.now() }));
  B.updatedAt = Date.now() + 60000;
  const ba = A.mergeDB(clone(B), clone(A.DB)), ab = A.mergeDB(clone(A.DB), clone(B));
  const R = loadApp(APP_PATH); spyPushes(R);
  const view = db => { R.DB = db; return { rows: R.__sandbox.exListRows().filter(pair), key: R.exKey({ name: 'DB curl', exId: 'db-curl' }) }; };
  const res = [ba, ab, A.mergeDB(clone(B), clone(ba)), A.mergeDB(clone(ab), clone(B))].map(view);
  ok('CR-01: a session the other device logged under the merged-away db-curl lists as one exercise, Dumbbell curl, 3 sessions — both orders, replayed twice',
     res.every(x => x.rows.length === 1 && x.rows[0].id === 'dumbbell-curl' && x.rows[0].name === 'Dumbbell curl' && x.rows[0].n === 3 && x.key === 'dumbbell-curl'),
     res);

  /* This device's own draft, started before the merge arrived: still db-curl when Ian finishes it. */
  const D = loadApp(APP_PATH, seed); spyPushes(D);
  D.__sandbox.startWorkout(W);
  D.DB.draft.entries[0] = { name: 'DB curl', exId: 'db-curl', note: '', sets: [{ w: '30', r: '12', skipped: false, reason: '' }] };
  const C = loadApp(APP_PATH, seed); spyPushes(C);
  C.exMerge('db-curl', 'dumbbell-curl');
  const remote = clone(C.DB); remote.draft = null; remote.updatedAt = Date.now() + 60000;
  D.adoptMerged(D.mergeDB(remote, clone(D.DB)), 'test');
  const draftId = D.DB.draft && D.DB.draft.entries[0].exId;
  D.finishWorkout();
  const dRows = D.__sandbox.exListRows().filter(pair);
  ok('CR-01: this device\'s draft, kept through adoptMerged with the merged-away db-curl, lists under Dumbbell curl once finished — one row, 3 sessions',
     draftId === 'db-curl' && dRows.length === 1 && dRows[0].id === 'dumbbell-curl' && dRows[0].n === 3, { draftId, rows: dRows });
  ok('CR-01: every listed row can be renamed and merged — exRow finds each one, so neither control returns silently',
     dRows.length > 0 && dRows.every(r => !!D.exRow(r.id)), dRows.map(r => ({ id: r.id, row: !!D.exRow(r.id) })));

  /* A hostile chain cannot loop: a two-row cycle, a self-loop and a non-string mergedInto all return,
     and both members of the cycle resolve to the same id, so one history is never split in two. */
  R.DB = R.normalize(R.blank());
  R.DB.exercises = [{ id: 'a', name: 'A', aliases: [], deletedAt: 1, mergedInto: 'b' }, { id: 'b', name: 'B', aliases: [], deletedAt: 1, mergedInto: 'a' },
    { id: 'c', name: 'C', aliases: [], deletedAt: 1, mergedInto: 'c' }, { id: 'd', name: 'D', aliases: [], deletedAt: 1, mergedInto: { x: 1 } },
    { id: 'e', name: 'E', aliases: [], deletedAt: 1, mergedInto: 'f' }, { id: 'f', name: 'F', aliases: ['f'], mtime: 5 }];
  const ks = ['a', 'b', 'c', 'd', 'e'].map(id => R.exKey({ name: id.toUpperCase(), exId: id }));
  ok('CR-01: exKey follows a chain to the live row (e → f), resolves a cycle\'s members to one id, and stops on a self-loop or a non-string mergedInto',
     ks[0] === ks[1] && (ks[0] === 'a' || ks[0] === 'b') && ks[2] === 'c' && ks[3] === 'd' && ks[4] === 'f', ks);
}
{
  /* WR-01 (09-REVIEW): the per-row registry union must not bring a merged-away row back to life. Three
     ways it could: a merge made by a pre-Phase-9 build, which spliced the row out and left no
     tombstone, against a device that still holds the row; Import → Merge of a backup older than such
     a merge; and a later rename or type change on a device that had not heard about the merge yet.
     A tombstone keeps winning, and two live rows never share a spelling. Both orders, replayed twice. */
  const M = app.mergeDB;
  const R = loadApp(APP_PATH); spyPushes(R);
  const regDB = (rows, updatedAt) => Object.assign(app.blank(), { exercises: rows, updatedAt });
  const rowOf = (db, id) => (db.exercises || []).find(x => x && x.id === id) || null;
  const owners = (db, k) => (db.exercises || []).filter(x => x && !x.deletedAt && (x.aliases || []).indexOf(k) >= 0).map(x => x.id);
  const content = db => canon((db.exercises || []).reduce((o, x) => { o[x.id] = x; return o; }, {}));
  /* P and Q merged in both orders, then each result replayed against P and against Q. */
  const replay = (P, Q) => { const pq = M(clone(P), clone(Q)), qp = M(clone(Q), clone(P));
    return { all: [pq, qp, M(clone(P), clone(pq)), M(clone(qp), clone(P)), M(clone(Q), clone(pq)), M(clone(qp), clone(Q))],
             commutes: content(pq) === content(qp) }; };
  const see = db => { R.DB = clone(db); return { curl: rowOf(db, 'db-curl'), owners: owners(db, 'db curl'),
    byName: R.exIdByName('DB curl'), key: R.exKey({ name: 'DB curl', exId: 'db-curl' }), live: !!R.exRow('db-curl') }; };
  const merged = x => !!x.curl && !!x.curl.deletedAt && x.curl.mergedInto === 'dumbbell-curl' && !x.live &&
    JSON.stringify(x.owners) === '["dumbbell-curl"]' && x.byName === 'dumbbell-curl' && x.key === 'dumbbell-curl';

  // 1. A pre-Phase-9 merge: the cloud has no db-curl row at all, and the survivor owns its spelling.
  const cloud = regDB([eqRow('Dumbbell curl', 2000, { aliases: ['dumbbell curl', 'db curl'], equip: 'dumbbell', equipAt: 0 })], 100);
  const stale = regDB([eqRow('DB curl', 1001, { equip: 'dumbbell', equipAt: 0 }), eqRow('Dumbbell curl', 1001, { equip: 'dumbbell', equipAt: 0 })], 9e12);
  const r1 = replay(cloud, stale), p1 = r1.all.map(see);
  ok('WR-01: a device still holding a row an older build merged away (no tombstone) cannot bring it back live — it tombstones into the survivor, which alone owns "db curl", both orders, replayed twice',
     r1.commutes && p1.every(merged), p1);

  // 2. Import → Merge of a backup taken before that merge: mergeDB(backup, DB, true), imported twice.
  const once = M(clone(stale), clone(cloud), true);
  const p2 = [once, M(clone(stale), clone(once), true)].map(see);
  ok('WR-01: Import → Merge of a backup taken before an older build\'s merge leaves db-curl merged, imported twice',
     p2.every(merged), p2);

  // 3. A later live edit: B renames db-curl and sets its type after A merged it, before B heard.
  const A3 = regDB([eqRow('DB curl', 100, { aliases: [], deletedAt: 100, mergedInto: 'dumbbell-curl', equip: 'dumbbell', equipAt: 0 }),
                    eqRow('Dumbbell curl', 100, { aliases: ['dumbbell curl', 'db curl'], equip: 'dumbbell', equipAt: 0 })], 100);
  const B3 = regDB([eqRow('DB curl', 200, { name: 'DB curls', aliases: ['db curl', 'db curls'], equip: 'cable', equipAt: 200 }),
                    eqRow('Dumbbell curl', 50, { equip: 'dumbbell', equipAt: 0 })], 200);
  const r3 = replay(A3, B3), p3 = r3.all.map(see);
  ok('WR-01: a rename and a type change on a device that had not heard of the merge (mtime 200 against the tombstone\'s 100) do not revive db-curl, both orders, replayed twice',
     r3.commutes && p3.every(merged), p3);

  /* Two devices merge the same pair opposite ways at once. The later merge decides, and the pair never
     ends as two tombstones, which would leave the lift with no live row to rename or merge. */
  const O1 = regDB([eqRow('DB curl', 300, { aliases: [], deletedAt: 300, mergedInto: 'dumbbell-curl' }),
                    eqRow('Dumbbell curl', 300, { aliases: ['dumbbell curl', 'db curl'] })], 300);
  const O2 = regDB([eqRow('Dumbbell curl', 400, { aliases: [], deletedAt: 400, mergedInto: 'db-curl' }),
                    eqRow('DB curl', 400, { aliases: ['db curl', 'dumbbell curl'] })], 400);
  const ro = replay(O1, O2);
  const po = ro.all.map(db => { R.DB = clone(db); const t = rowOf(db, 'dumbbell-curl');
    return { live: !!R.exRow('db-curl'), tomb: !!t && !!t.deletedAt && t.mergedInto === 'db-curl',
             keys: [R.exKey({ exId: 'db-curl' }), R.exKey({ exId: 'dumbbell-curl' })], byName: R.exIdByName('Dumbbell curl') }; });
  ok('WR-01: two devices merging one pair opposite ways keep the later merge — db-curl live, dumbbell-curl a tombstone into it, both ids resolving to db-curl, both orders, replayed twice',
     ro.commutes && po.every(x => x.live && x.tomb && x.keys.every(k => k === 'db-curl') && x.byName === 'db-curl'), po);

  /* A live row that shares one spelling with a newer row loses only that spelling and stays live. */
  const K1 = regDB([eqRow('Curl', 500, { aliases: ['curl', 'db curl'] })], 100);
  const K2 = regDB([eqRow('DB curl', 600, { aliases: ['db curl'] })], 200);
  const rk = replay(K1, K2);
  const pk = rk.all.map(db => ({ curl: rowOf(db, 'curl'), owners: owners(db, 'db curl') }));
  ok('WR-01: two live rows sharing "db curl" leave it on the newer row only; the older keeps "curl" and stays live, both orders, replayed twice',
     rk.commutes && pk.every(x => !!x.curl && !x.curl.deletedAt && JSON.stringify(x.curl.aliases) === '["curl"]' && JSON.stringify(x.owners) === '["db-curl"]'), pk);
}
{
  /* WR-07 (09-REVIEW, iteration 2): a stale edit of the survivor must not drop the merged-away row's
     spellings. A merged X into Y (Y gained "x"); B, not yet synced, renamed Y or set its type, which
     made B's copy of Y the newest without "x". Every copy's aliases count, live or tombstone, and a
     tombstone's spellings go to its survivor, so "X" still resolves to y. Both orders, replayed twice. */
  const M = app.mergeDB;
  const R = loadApp(APP_PATH); spyPushes(R);
  const regDB = (rows, updatedAt) => Object.assign(app.blank(), { exercises: rows, updatedAt });
  const runs = (P, Q) => { const pq = M(clone(P), clone(Q)), qp = M(clone(Q), clone(P));
    return [pq, qp, M(clone(P), clone(pq)), M(clone(qp), clone(P)), M(clone(Q), clone(pq)), M(clone(qp), clone(Q))]; };
  const resolve = (db, names) => { R.DB = clone(db); return names.map(n => R.exIdByName(n)); };
  const A = regDB([eqRow('X', 100, { aliases: [], deletedAt: 100, mergedInto: 'y' }), eqRow('Y', 100, { aliases: ['y', 'x'] })], 100);
  const Brename = regDB([eqRow('X', 50), eqRow('Y', 200, { name: 'Y2', aliases: ['y', 'y2'] })], 300);
  const Bretype = regDB([eqRow('X', 50), eqRow('Y', 200, { equip: 'cable', equipAt: 200 })], 300);
  const Bfoo = regDB([eqRow('X', 250, { aliases: ['x', 'foo'] }), eqRow('Y', 50)], 300);
  const rn = runs(A, Brename).map(db => resolve(db, ['X', 'Y', 'Y2']));
  ok('WR-07: A merged X into Y; B renamed Y before it heard — "X", "Y" and "Y2" all still resolve to y, both orders, replayed twice',
     rn.every(r => r.every(id => id === 'y')), rn);
  const rt = runs(A, Bretype).map(db => resolve(db, ['X', 'Y']));
  ok('WR-07: A merged X into Y; B set Y\'s type before it heard — "X" and "Y" still resolve to y, both orders, replayed twice',
     rt.every(r => r.every(id => id === 'y')), rt);
  const rf = runs(A, Bfoo).map(db => resolve(db, ['X', 'Foo', 'Y']));
  ok('WR-07: B renamed the merged-away X to add "foo" before it heard — "foo" goes with X to y instead of vanishing, both orders, replayed twice',
     rf.every(r => r.every(id => id === 'y')), rf);
}
/* Registry content for the merge laws: rows by id, with aliases and lost read as sets (their order
   carries no meaning: exIdByName needs one live owner per spelling, not a position). */
function eqRegContent(db){
  const o = {};
  ((db && db.exercises) || []).forEach(x => { if(!x || typeof x !== 'object') return;
    const y = Object.assign({}, x);
    if(Array.isArray(y.aliases)) y.aliases = y.aliases.slice().sort();
    if(Array.isArray(y.lost)) y.lost = y.lost.slice().sort();
    o[x.id] = y; });
  return canon(o);
}
/* Every way to merge three copies: each order of P, Q, R, grouped both ways. */
function eqAllAssoc(M, P, Q, R){
  const perms = [[P, Q, R], [P, R, Q], [Q, P, R], [Q, R, P], [R, P, Q], [R, Q, P]];
  const out = [];
  perms.forEach(([a, b, c]) => {
    out.push(M(clone(M(clone(a), clone(b))), clone(c)));
    out.push(M(clone(a), clone(M(clone(b), clone(c)))));
  });
  return out;
}
{
  /* WR-08 (09-REVIEW, iteration 2): the registry merge must not depend on the order three copies meet.
     A tombstone the one-owner pass makes (a row that lost every spelling) used to be as sticky as one
     exMerge made, so a stale copy meeting first could fold a row into another for good, while a later
     rename meeting first kept them apart. */
  const M = app.mergeDB;
  const R = loadApp(APP_PATH); spyPushes(R);
  const regDB = (rows, updatedAt) => Object.assign(app.blank(), { exercises: rows, updatedAt });
  const P = regDB([eqRow('Y', 100, { aliases: ['y', 'k'] })], 100);
  const Q = regDB([eqRow('X', 50, { aliases: ['k'] })], 50);
  const Rr = regDB([eqRow('X', 300, { aliases: ['k', 'k2'] })], 300);
  const all = eqAllAssoc(M, P, Q, Rr);
  const contents = all.map(eqRegContent);
  const view = all.map(db => { R.DB = clone(db); const x = (db.exercises || []).find(e => e.id === 'x');
    return { x: x && { deletedAt: x.deletedAt || null, aliases: x.aliases }, k: R.exIdByName('k'), k2: R.exIdByName('k2'), y: R.exIdByName('y') }; });
  ok('WR-08: P (y owns k), a stale Q (x claims k) and a later rename R (x claims k, k2) give one result in all 12 association orders — x live with k and k2, y with y',
     contents.every(c => c === contents[0]) && view.every(v => v.x && !v.x.deletedAt && v.k === 'x' && v.k2 === 'x' && v.y === 'y'), view);

  /* The merge laws, property-style: 400 seeded trials of three replicas mixing stale and later live
     copies, exMerge tombstones and contested spellings over ids a, b and c (c is the merge target and
     stays live). Every mtime and equipAt is distinct here; ties are IN-02's check below. */
  let seed = 9091;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let clock = 0;
  const tick = () => (clock += 1 + Math.floor(rnd() * 3));
  const shared = ['k', 'm'];
  const replica = () => {
    const rows = [eqRow('C', tick(), { aliases: ['c'].concat(shared.filter(() => rnd() < 0.2)), equip: 'machine', equipAt: tick() })];
    ['a', 'b'].forEach(id => {
      const roll = rnd();
      if(roll < 0.2) return;
      if(roll < 0.45){ const t = tick(); rows.push({ id, name: id.toUpperCase(), aliases: [], deletedAt: t, mergedInto: 'c', mtime: t, equip: 'cable', equipAt: tick() }); return; }
      rows.push({ id, name: id.toUpperCase(), aliases: [id].filter(() => rnd() < 0.8).concat(shared.filter(() => rnd() < 0.5)), mtime: tick(),
                  equip: rnd() < 0.5 ? 'dumbbell' : 'barbell', equipAt: tick() });
    });
    return regDB(rows, tick());
  };
  const bad = { commutative: [], associative: [], idempotent: [], dropped: [], resurrected: [], owners: [] };
  for(let n = 0; n < 400; n++){
    const reps = [replica(), replica(), replica()];
    const all3 = eqAllAssoc(M, reps[0], reps[1], reps[2]), c3 = all3.map(eqRegContent);
    if(c3.some(c => c !== c3[0])) bad.associative.push(n);
    if(eqRegContent(M(clone(reps[0]), clone(reps[1]))) !== eqRegContent(M(clone(reps[1]), clone(reps[0])))) bad.commutative.push(n);
    const out = all3[0];
    if(eqRegContent(M(clone(out), clone(out))) !== c3[0]) bad.idempotent.push(n);
    const inRows = [].concat(...reps.map(d => d.exercises));
    const outRows = out.exercises;
    const ids = new Set(inRows.map(x => x.id));
    if([...ids].some(id => !outRows.some(x => x.id === id))) bad.dropped.push(n);
    const merged = new Set(inRows.filter(x => x.deletedAt && !x.autoMerged).map(x => x.id));
    if(outRows.some(x => merged.has(x.id) && (!x.deletedAt || x.autoMerged))) bad.resurrected.push(n);
    const spellings = new Set([].concat(...inRows.map(x => (x.aliases || []).concat(x.lost || []))));
    const liveRows = outRows.filter(x => !x.deletedAt);
    if([...spellings].some(k => liveRows.filter(x => (x.aliases || []).indexOf(k) >= 0).length !== 1)) bad.owners.push(n);
  }
  ok('WR-08: over 400 seeded three-replica trials the registry merge is commutative, associative in all 12 orders, and idempotent',
     !bad.commutative.length && !bad.associative.length && !bad.idempotent.length,
     { commutative: bad.commutative.slice(0, 5), associative: bad.associative.slice(0, 5), idempotent: bad.idempotent.slice(0, 5) });
  ok('WR-08: over the same trials no row is dropped, no merged-away row comes back live, and every spelling has exactly one live owner',
     !bad.dropped.length && !bad.resurrected.length && !bad.owners.length,
     { dropped: bad.dropped.slice(0, 5), resurrected: bad.resurrected.slice(0, 5), owners: bad.owners.slice(0, 5) });
}
{
  /* IN-02 (09-REVIEW): a tie on equipAt must not make the merge depend on grouping. The reviewer's
     three copies: D1 ez@50 (mtime 1), D2 cable@50 (mtime 2), D3 machine@0 (mtime 3). */
  const M = app.mergeDB;
  const regDB = (rows, updatedAt) => Object.assign(app.blank(), { exercises: rows, updatedAt });
  const D1 = regDB([eqRow('Preacher curl', 1, { equip: 'ez', equipAt: 50 })], 10);
  const D2 = regDB([eqRow('Preacher curl', 2, { equip: 'cable', equipAt: 50 })], 20);
  const D3 = regDB([eqRow('Preacher curl', 3, { equip: 'machine', equipAt: 0 })], 30);
  const all = eqAllAssoc(M, D1, D2, D3);
  const eqs = all.map(db => { const x = db.exercises.find(e => e.id === 'preacher-curl'); return x.equip + '@' + x.equipAt; });
  ok('IN-02: the reviewer\'s tied copies give cable@50 (the tied type that sorts first) in all 12 association orders',
     eqs.every(e => e === 'cable@50') && all.map(eqRegContent).every(c => c === eqRegContent(all[0])), eqs);

  /* Property-style: 300 seeded trials of three copies of one row whose equipAt is drawn from {0, 5},
     so ties are the common case, with distinct mtimes and every type. */
  let seed = 4242;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let clock = 0;
  const types = app.EQUIP_TYPES;
  const copy = () => regDB([eqRow('Preacher curl', (clock += 1 + Math.floor(rnd() * 3)),
    { equip: types[Math.floor(rnd() * types.length)], equipAt: rnd() < 0.5 ? 0 : 5 })], (clock += 1));
  const badAssoc = [], badComm = [];
  for(let n = 0; n < 300; n++){
    const [p, q, r] = [copy(), copy(), copy()];
    const c = eqAllAssoc(M, p, q, r).map(eqRegContent);
    if(c.some(x => x !== c[0])) badAssoc.push(n);
    if(eqRegContent(M(clone(p), clone(q))) !== eqRegContent(M(clone(q), clone(p)))) badComm.push(n);
  }
  ok('IN-02: over 300 seeded trials with equipAt ties the registry merge is commutative and associative in all 12 orders',
     !badAssoc.length && !badComm.length, { associative: badAssoc.slice(0, 5), commutative: badComm.slice(0, 5) });
}

/* ── EQUIP rounding: deloads, warm-ups and the suggest line follow the exercise's own ladder (Phase 9,
   plan 09-03, EQUIP-05). A 15 lb dumbbell deload used to round back to 15 through a flat 5-lb rounding,
   so it was no deload at all. ── */
{
  /* The tracer: history → stall → Deload −10% through the dispatcher → the draft weights and the card. */
  const D = loadApp(APP_PATH); spyPushes(D);
  const stallAt = (workout, slot, name, sets) => {
    eqRun(D, [0, 1, 2, 3].map(n => eqSess('dl-' + slot + '-' + n, workout, dayOff(-20 + 3 * n), slot, name, sets)));
    const card = eqCard(D, workout, slot);
    const ctl = controlsIn(card).find(c => c.data.action === 'deloadExercise');
    const entry = D.DB.draft.entries[slot];
    const keysBefore = Object.keys(entry).sort();
    if(ctl) fireAction(D, 'click', fakeEl(ctl.data));
    const after = D.DB.draft.entries[slot];
    const card2 = D.viewActive().split('<div class="ex-card">')[slot + 1] || '';
    const want = Array.from(new Set(keysBefore.concat(['deload']))).sort();
    return { ctl: !!ctl, name: after.name, w: after.sets.filter(x => !x.skipped).map(x => x.w), deload: after.deload,
             card: card2, keysOk: JSON.stringify(Object.keys(after).sort()) === JSON.stringify(want),
             keys: Object.keys(after).sort() };
  };
  const PUSH = 'PUSH 1', PULL = 'PULL 1';
  const LAT = app.PROGRAM[PUSH].slots.findIndex(s => s.examples.includes('DB lateral raise'));
  const ROW = app.PROGRAM[PULL].slots.findIndex(s => s.examples.includes('Barbell row'));
  const coachOf = card => { const m = /<div class="coach deload">([\s\S]*?)<\/div>/.exec(card); return m ? m[1] : null; };

  const lat = stallAt(PUSH, LAT, 'DB lateral raise', [[15, 20], [15, 18], [15, 16]]);
  ok('EQUIP-05/D-11 tracer: a stalled 15 lb DB lateral raise\'s Deload −10% fills 12.5 into every unskipped set, not 15',
     lat.ctl && lat.name === 'DB lateral raise' && lat.w.length > 0 && lat.w.every(w => w === '12.5') && lat.deload === true,
     { ctl: lat.ctl, name: lat.name, w: lat.w, deload: lat.deload });
  ok('EQUIP-05 tracer: the re-rendered card shows the standard "Deloaded −10%" coach line with its undo',
     (coachOf(lat.card) || '').includes('Deloaded −10% this session') && (coachOf(lat.card) || '').includes('data-action="undeloadExercise"'),
     coachOf(lat.card));
  ok('T-9-20 tracer: the deload adds no field to the draft entry except deload (finishWorkout copies every field)',
     lat.keysOk, lat.keys);

  const row = stallAt(PULL, ROW, 'Barbell row', [[45, 12], [45, 10], [45, 9]]);
  const rowCoach = coachOf(row.card) || '';
  ok('D-15 tracer: a stalled Barbell row at the empty 45 lb bar keeps 45 in every set',
     row.ctl && row.w.length > 0 && row.w.every(w => w === '45') && row.deload === true,
     { ctl: row.ctl, w: row.w, deload: row.deload });
  ok('D-15 tracer: the card says exactly "Already at the empty bar — cut a set or reps instead." followed by the undo control',
     /Already at the empty bar — cut a set or reps instead\. <button class="coach-btn" data-action="undeloadExercise"/.test(rowCoach) &&
     !rowCoach.includes('Deloaded −10%'),
     rowCoach);
  ok('T-9-20 tracer: the empty-bar case adds no field to the draft entry either (computed at render)', row.keysOk, row.keys);
  D.DB.draft = null;

  /* Direct checks on deloadPlan: down to the ladder, always a step lighter, the bar clamp (D-11, D-15). */
  const P = (n, w) => { const f = D.__sandbox.deloadPlan; const p = typeof f === 'function' ? f(n, w) : null; return p ? p : { w: 'missing', atBar: null }; };
  D.DB = D.normalize(D.blank()); D.DB.unit = 'lb';
  const d11 = [['DB lateral raise', 15, 12.5], ['DB lateral raise', 10, 7.5], ['Barbell bench press', 135, 120],
               ['DB incline press', 70, 60], ['DB incline press', 65, 57.5], ['DB incline press', 60, 52.5], ['DB lateral raise', 5, 2.5]]
    .map(([n, w, want]) => ({ n, w, want, got: P(n, w) }));
  ok('D-11: deloads round DOWN to the exercise\'s ladder — 15 DB → 12.5, 10 DB → 7.5, 135 BB → 120, 70 DB → 60 (0.9×70 float drift), 65 DB → 57.5',
     d11.every(x => x.got.w === x.want && x.got.atBar === false), d11);
  const lighter = [['Triceps pushdown', 25, 22.5], ['Barbell bench press', 155, 135], ['Leg press', 90, 80]]
    .map(([n, w, want]) => ({ n, w, want, got: P(n, w) }));
  ok('D-11: a deload is always at least one step lighter — 25 cable → 22.5, 155 BB → 135, 90 sled → 80 (a sled is never clamped)',
     lighter.every(x => x.got.w === x.want && x.got.atBar === false), lighter);
  const meadows = P('Meadows row', 47.5);
  ok('D-15: Meadows row 47.5 → 40 is raised to the 45 lb bar, which is still lighter (atBar false)',
     meadows.w === 45 && meadows.atBar === false, meadows);
  const atBar = P('Barbell row', 45);
  ok('D-15: Barbell row at 45 is at the empty bar — the weight stays 45 and atBar is true', atBar.w === 45 && atBar.atBar === true, atBar);
  const tiny = P('DB lateral raise', 2.5), none = P('DB lateral raise', 0);
  /* WR-03 (09-REVIEW) supersedes 09-03's '' here: a deload keeps the lightest weight instead of blanking it. */
  ok('D-11/WR-03: 2.5 DB has nothing lighter, so it stays 2.5 and says so (atFloor); no load gives no weight to write, also atFloor',
     tiny.w === 2.5 && tiny.atBar === false && tiny.atFloor === true && none.w === '' && none.atBar === false && none.atFloor === true, { tiny, none });
  D.DB.unit = 'kg';
  const kgBench = P('Barbell bench press', 60), kgLat = P('DB lateral raise', 10);
  ok('D-10/D-11: in kg the ladder is 2.5 and no bar clamp applies — Barbell bench press 60 → 52.5, DB lateral raise 10 → 7.5',
     kgBench.w === 52.5 && kgBench.atBar === false && kgLat.w === 7.5 && kgLat.atBar === false, { kgBench, kgLat });
  D.DB.unit = 'lb';
}
{
  /* Plate math follows the type (EQUIP-06, D-06, D-07). Preacher curl is an EZ-bar lift, and Ian's
     original report was "I've been doing ezbar, but I don't see the plate math". */
  const E = loadApp(APP_PATH); spyPushes(E);
  E.DB = E.normalize(E.blank()); E.DB.unit = 'lb';
  ok('EQUIP-06: Preacher curl is an EZ-bar lift — barStyle ez, a 25 lb bar, and isBarbell',
     E.barStyle('Preacher curl') === 'ez' && E.barWeight('Preacher curl') === 25 && E.isBarbell('Preacher curl') === true,
     { style: E.barStyle('Preacher curl'), bar: E.barWeight('Preacher curl') });
  const pt = (t) => E.platesText(t, 25, 'ez');
  ok('EQUIP-06: on the 25 lb EZ bar, 35 is "Per side: 1×5" and 30 is "Per side: 1×2.5"',
     pt(35).includes('Per side: 1×5') && pt(30).includes('Per side: 1×2.5'), { at35: pt(35), at30: pt(30) });
  ok('D-07: the EZ plate line is silent at the bar (25), under it (a 20 lb preset bar) and when it can\'t be loaded (27)',
     pt(25) === '' && pt(20) === '' && pt(27) === '', { at25: pt(25), at20: pt(20), at27: pt(27) });

  const styles = {
    sled: ['Leg press', 'Hack squat'].map(n => [n, E.barStyle(n), E.barWeight(n)]),
    landmine: ['T-bar row', 'Meadows row', 'Chest Supported T-Bar Row'].map(n => [n, E.barStyle(n), E.barWeight(n)]),
    straight: ['Barbell row', 'Standing OHP'].map(n => [n, E.barStyle(n), E.barWeight(n)]),
    none: ['Deficit sumo squat', 'Triceps pushdown', 'Chin-up', 'Seated OHP'].map(n => [n, E.barStyle(n), E.barWeight(n)]),
  };
  ok('D-06: the type decides the bar — Leg press and Hack squat are sleds (bar 0); T-bar, Meadows and Chest Supported T-Bar rows are landmines (45); Barbell row and Standing OHP are straight',
     styles.sled.every(([, s, b]) => s === 'sled' && b === 0) && styles.landmine.every(([, s, b]) => s === 'landmine' && b === 45) &&
     styles.straight.every(([, s, b]) => s === 'straight' && b === 45), styles);
  ok('D-06: a dumbbell, cable, bodyweight or non-sled machine lift has no bar — Deficit sumo squat, Triceps pushdown, Chin-up, Seated OHP',
     styles.none.every(([, s, b]) => s === null && b === null), styles.none);

  const PULL2 = 'PULL 2';
  const PC = app.PROGRAM[PULL2].slots.findIndex(s => s.examples.includes('Preacher curl'));
  const plateDiv = card => { const m = /<div class="muted" id="plates-\d+"[^>]*>([\s\S]*?)<\/div>/.exec(card); return m ? m[1] : null; };
  const pcCard = w => { eqRun(E, [ eqSess('pc-' + w, PULL2, dayOff(-7), PC, 'Preacher curl', [[w, 12], [w, 12], [w, 12]]) ]); return eqCard(E, PULL2, PC); };
  const at35 = plateDiv(pcCard(35));
  ok('EQUIP-06: the Preacher curl card last logged at 35 shows "Per side: 1×5"', at35 !== null && at35.includes('Per side: 1×5'), at35);
  const at20 = plateDiv(pcCard(20));
  ok('D-07: the Preacher curl card at a 20 lb preset bar keeps its plate div, and it is empty', at20 === '', at20);

  pcCard(35);
  const setEq = E.__sandbox.setExerciseEquip;
  if(typeof setEq === 'function') setEq('preacher-curl', 'dumbbell');
  const asDb = E.viewActive().split('<div class="ex-card">')[PC + 1] || '';
  if(typeof setEq === 'function') setEq('preacher-curl', 'ez');
  const asEz = E.viewActive().split('<div class="ex-card">')[PC + 1] || '';
  ok('EQUIP-06: changing Preacher curl to dumbbell in Settings removes its plate line, and changing it back to EZ bar restores it',
     typeof setEq === 'function' && !asDb.includes('id="plates-') && asEz.includes('id="plates-') && (plateDiv(asEz) || '').includes('Per side: 1×5'),
     { fn: typeof setEq, db: asDb.includes('id="plates-'), ez: plateDiv(asEz) });
  E.DB.draft = null;

  const dp = E.__sandbox.deloadPlan;
  const ez25 = typeof dp === 'function' ? dp('Preacher curl', 25) : null, ez35 = typeof dp === 'function' ? dp('Preacher curl', 35) : null;
  const ez20 = typeof dp === 'function' ? dp('Preacher curl', 20) : null;
  /* WR-02 (09-REVIEW) supersedes 09-03's "a 20 lb preset stays 20": a preset bar under 25 is not the
     empty 25 lb bar, and a lighter preset exists (D-07), so it deloads on the EZ ladder like any load. */
  ok('D-15 on EZ: Preacher curl at the 25 lb bar is atBar, 35 deloads to 30, and a 20 lb preset bar deloads to 15 (WR-02: lighter, never atBar)',
     !!ez25 && ez25.atBar === true && ez25.w === 25 && !!ez35 && ez35.w === 30 && ez35.atBar === false &&
     !!ez20 && ez20.atBar === false && ez20.w === 15,
     { ez25, ez35, ez20 });
}
{
  /* Warm-up rungs land on the exercise's own ladder with an honest note (D-12), and the "→ suggest"
     line floors to the step and escapes its unit (D-13, IN-04). */
  const W = loadApp(APP_PATH); spyPushes(W);
  W.DB = W.normalize(W.blank()); W.DB.unit = 'lb';
  const ramp = (name, w, n) => {
    const f = W.__sandbox.warmRampHTML;
    const entry = { name, note: '', sets: Array.from({ length: n || 3 }, () => ({ w: w === '' ? '' : String(w), r: '', skipped: false, reason: '' })) };
    const html = typeof f === 'function' ? String(f(entry)) : '';
    const r50 = /~50% — ([^ <]+) /.exec(html), r75 = /~75% — ([^ <]+) /.exec(html);
    const note = /<div class="muted" style="font-size:11px;padding-top:4px">([\s\S]*?)<\/div>/.exec(html);
    return { html, r50: r50 ? r50[1] : null, r75: r75 ? r75[1] : null, note: note ? note[1] : null };
  };
  const rungPlates = (html, pct) => new RegExp('~' + pct + '% — [^<]*<div class="warm-plates">🏋️ Per side').test(html);
  const bench = ramp('Barbell bench press', 135);
  ok('D-12: Barbell bench press at 135 warms up at 65 (67.5 is a tie, so it goes down) and 100, each rung with its Per side plates, and no rounding note',
     bench.r50 === '65' && bench.r75 === '100' && rungPlates(bench.html, 50) && rungPlates(bench.html, 75) && bench.note === null,
     { r50: bench.r50, r75: bench.r75, note: bench.note });
  const table = [
    ['DB bench press', 65, '32.5', '47.5', 'Rounded to the nearest dumbbell — 2.5 lb steps up to 60, 5 lb above.'],
    ['Cable fly', 25, '12.5', '17.5', 'Rounded to the nearest 2.5 lb.'],
    ['Seated OHP', 50, '25', '35', 'Rounded to the nearest 5 lb.'],
    ['Weighted push-up', 25, '12.5', '17.5', 'Rounded to the nearest 2.5 lb.'],
  ].map(([n, w, a, b, note]) => { const r = ramp(n, w); return { n, w, want: [a, b, note], got: [r.r50, r.r75, r.note] }; });
  ok('D-12: rungs round to the nearest loadable weight with ties going down, and the note names the real step — DB 65 → 32.5/47.5, cable 25 → 12.5/17.5, machine 50 → 25/35, weighted push-up 25 → 12.5/17.5',
     table.every(x => JSON.stringify(x.want) === JSON.stringify(x.got)), table);
  W.DB.unit = 'kg';
  const kg = ramp('DB bench press', 30);
  W.DB.unit = 'lb';
  ok('D-10/D-12: in kg, DB bench press at 30 warms up at 15 and 22.5, noted "Rounded to the nearest 2.5 kg."',
     kg.r50 === '15' && kg.r75 === '22.5' && kg.note === 'Rounded to the nearest 2.5 kg.', kg);
  const row = ramp('Barbell row', 45);
  ok('D-12: Barbell row at 45 never warms up under the bar — both rungs are 45', row.r50 === '45' && row.r75 === '45', { r50: row.r50, r75: row.r75 });
  const pc = ramp('Preacher curl', 35);
  ok('D-12: Preacher curl at 35 starts at "Empty bar — 25 lb" and both rungs are the 25 lb bar',
     pc.html.includes('Empty bar — 25 lb') && pc.r50 === '25' && pc.r75 === '25', { r50: pc.r50, r75: pc.r75 });
  const preset = ramp('Preacher curl', 20);
  ok('D-12: an EZ preset bar at 20 gets no warm-up rung above 20',
     preset.r50 !== null && preset.r75 !== null && +preset.r50 <= 20 && +preset.r75 <= 20, { r50: preset.r50, r75: preset.r75 });
  const sled = ramp('Leg press', 90);
  ok('D-12: Leg press at 90 warms up at 45 and 65 (67.5 is a tie, so it goes down), with no rounding note',
     sled.r50 === '45' && sled.r75 === '65' && sled.note === null, { r50: sled.r50, r75: sled.r75, note: sled.note });
  const empty = ramp('DB bench press', '');
  ok('D-12: with no working weight the ramp says "Enter a working weight first"', empty.html.includes('Enter a working weight first'), empty.html);
  const allRamps = [bench, row, pc, preset, sled, kg].concat(table.map(x => ramp(x.n, x.w))).map(r => r.html).join('');
  ok('D-12: no warm-up output mentions a kettlebell, and neither does the app',
     !/kettlebell/i.test(allRamps) && !/kettlebell/i.test(fs.readFileSync(APP_PATH, 'utf8')), null);

  const tl = W.__sandbox.translateLoad;
  const tls = typeof tl === 'function' ? [tl(30, 20, 8, 'DB incline press'), tl(135, 5, 12, 'Barbell bench press'), tl(0, 10, 8, 'Chin-up')] : [];
  ok('D-13: translateLoad floors to the exercise\'s own step — DB 30×20 for 8 → 37.5 (a flat 5 gave 35), BB 135×5 for 12 → 110, and no load gives null',
     tls[0] === 37.5 && tls[1] === 110 && tls[2] === null, tls);

  const PUSH1 = 'PUSH 1', PUSH2 = 'PUSH 2';
  const INC1 = app.PROGRAM[PUSH1].slots.findIndex(s => s.examples.includes('DB incline press'));
  const INC2 = app.PROGRAM[PUSH2].slots.findIndex(s => s.examples.includes('DB incline press'));
  eqRun(W, [ eqSess('sug-1', PUSH2, dayOff(-7), INC2, 'DB incline press', [[30, 20], [30, 20], [30, 20]]) ]);
  eqCard(W, PUSH1, INC1);
  W.DB.draft.entries[INC1].name = 'DB incline press';
  const sugCard = () => W.viewActive().split('<div class="ex-card">')[INC1 + 1] || '';
  const sugOf = card => { const m = /→ suggest <strong>([\s\S]*?)<\/strong>/.exec(card); return m ? m[1] : null; };
  const sc = sugCard();
  const draftW = W.DB.draft.entries[INC1].sets.map(x => x.w);
  ok('D-13: DB incline press logged only on PUSH 2 at 30×20 suggests 37.5 lb on PUSH 1 (8–12), and never fills a set',
     sc.includes('→ suggest') && sugOf(sc) === '37.5 lb' && draftW.length > 0 && draftW.every(w => w === ''),
     { sug: sugOf(sc), draftW });
  W.DB.unit = '<img src=x>';
  const hostile = sugOf(sugCard());
  W.DB.unit = 'lb';
  ok('IN-04/T-9-16: a hostile unit in the suggest line is escaped — &lt;img, never a raw <img',
     hostile !== null && hostile.includes('&lt;img') && !hostile.includes('<img'), hostile);
  W.DB.draft = null;
}
{
  /* WR-02 (09-REVIEW): a working weight under the bar is a preset or fixed bar (D-07: Ian's gym has
     preset EZ bars under 25 lb), not the loaded bar. The ramp must not open with a heavier "Empty bar"
     rung, and the deload must not claim the empty bar when a lighter bar exists. */
  const U = loadApp(APP_PATH); spyPushes(U);
  U.DB = U.normalize(U.blank()); U.DB.unit = 'lb';
  const ramp = (name, w) => String(U.__sandbox.warmRampHTML({ name, note: '', sets: [0, 1, 2].map(() => ({ w: String(w), r: '', skipped: false, reason: '' })) }));
  const loads = html => [...html.matchAll(/— (\d+(?:\.\d+)?) lb/g)].map(m => +m[1]);
  const under = [['Preacher curl', 20], ['Barbell curl', 40]].map(([n, w]) => { const h = ramp(n, w); return { n, w, loads: loads(h),
    emptyBar: h.includes('Empty bar'), plates: h.includes('warm-plates') || h.includes('Under bar weight') }; });
  ok('WR-02: under the bar (Preacher curl at a 20 lb preset, Barbell curl at a 40 lb fixed bar) no warm-up rung is heavier than the working weight, none says "Empty bar", and none prints plates',
     under.every(x => x.loads.length >= 3 && x.loads.every(v => v <= x.w) && !x.emptyBar && !x.plates), under);
  const atBar = ramp('Preacher curl', 25), onBar = ramp('Preacher curl', 35);
  ok('WR-02: at and above the bar the ramp still opens with "Empty bar — 25 lb"',
     atBar.includes('Empty bar — 25 lb') && onBar.includes('Empty bar — 25 lb'), null);

  const dp = U.__sandbox.deloadPlan;
  const plans = [['Preacher curl', 20], ['Barbell curl', 40]].map(([n, w]) => ({ n, w, p: dp(n, w) }));
  ok('WR-02: under the bar a deload steps down the type\'s ladder — Preacher curl 20 → 15, Barbell curl 40 → 35 — and never claims the empty bar',
     plans[0].p.w === 15 && plans[1].p.w === 35 && plans.every(x => x.p.atBar === false), plans);

  /* The card: a stalled Preacher curl at a 20 lb preset bar, Deload −10% through the dispatcher. */
  eqRun(U, [0, 1, 2, 3].map(n => eqSess('wr2-' + n, EQ_PULL2, dayOff(-20 + 3 * n), EQ_PC, 'Preacher curl', [[20, 12], [20, 12], [20, 12]])));
  const card = eqCard(U, EQ_PULL2, EQ_PC);
  const ctl = controlsIn(card).find(c => c.data.action === 'deloadExercise');
  if(ctl) fireAction(U, 'click', fakeEl(ctl.data));
  const ws = U.DB.draft.entries[EQ_PC].sets.filter(x => !x.skipped).map(x => x.w);
  const after = U.viewActive().split('<div class="ex-card">')[EQ_PC + 1] || '';
  ok('WR-02: a stalled Preacher curl at a 20 lb preset bar deloads to 15 in every set and says "Deloaded −10%", never "Already at the empty bar"',
     !!ctl && ws.length > 0 && ws.every(w => w === '15') && after.includes('Deloaded −10% this session') && !after.includes('Already at the empty bar'),
     { ctl: !!ctl, ws });
  U.DB.draft = null;
}
{
  /* WR-03 (09-REVIEW): a deload on a light load used to return '' whenever 90% floored to 0, and
     deloadExercise then blanked every set while the card still claimed −10%. It keeps the lightest
     loadable weight now, and the card says it cannot go lighter. */
  const V = loadApp(APP_PATH); spyPushes(V);
  V.DB = V.normalize(V.blank()); V.DB.unit = 'lb';
  const dp = V.__sandbox.deloadPlan;
  const floors = [['DB curl', 2.5], ['Triceps pushdown', 2.5], ['Seated OHP', 5]].map(([n, w]) => ({ n, w, p: dp(n, w) }));
  ok('WR-03: 2.5 lb dumbbell, 2.5 lb cable stack and 5 lb machine keep their weight and say atFloor, never \'\'',
     floors.every(x => x.p.w === x.w && x.p.atFloor === true && x.p.atBar === false), floors);
  const between = dp('Seated OHP', 5.5);
  ok('WR-03: a 5.5 lb machine load, which 90% floors to 0, deloads to the lightest stack weight, 5 — lighter, so not atFloor',
     between.w === 5 && !between.atFloor, between);
  const names = ['DB curl', 'Triceps pushdown', 'Seated OHP', 'Barbell row', 'Preacher curl', 'Leg press', 'Chin-up'];
  const bad = [];
  ['lb', 'kg'].forEach(u => { V.DB.unit = u; names.forEach(n => { for(let w = 0.5; w <= 60; w += 0.5){ const p = dp(n, w);
    if(p.w === '' || !(+p.w > 0) || +p.w > w + 1e-9) bad.push({ u, n, w, p }); } }); });
  V.DB.unit = 'lb';
  ok('WR-03: for every load from 0.5 to 60 in both units on every type, the deload weight is a positive number never above the load', bad.length === 0, bad.slice(0, 5));

  /* The card, through the dispatcher: a stalled 2.5 lb DB lateral raise, and a bodyweight Pull-up at 0. */
  const stall = (workout, slot, name, w) => {
    eqRun(V, [0, 1, 2, 3].map(n => eqSess('wr3-' + slot + '-' + n, workout, dayOff(-20 + 3 * n), slot, name, [[w, 12], [w, 12], [w, 12]])));
    const ctl = controlsIn(eqCard(V, workout, slot)).find(c => c.data.action === 'deloadExercise');
    if(ctl) fireAction(V, 'click', fakeEl(ctl.data));
    const card = V.viewActive().split('<div class="ex-card">')[slot + 1] || '';
    return { ctl: !!ctl, ws: V.DB.draft.entries[slot].sets.filter(x => !x.skipped).map(x => x.w), deload: V.DB.draft.entries[slot].deload,
             coach: (/<div class="coach deload">([\s\S]*?)<\/div>/.exec(card) || [])[1] || null };
  };
  const LAT = app.PROGRAM['PUSH 1'].slots.findIndex(s => s.examples.includes('DB lateral raise'));
  const lat = stall('PUSH 1', LAT, 'DB lateral raise', 2.5);
  ok('WR-03: a stalled 2.5 lb DB lateral raise keeps 2.5 in every set on Deload, and the card says "Already at the lightest weight — cut a set or reps instead." with its undo',
     lat.ctl && lat.deload === true && lat.ws.length > 0 && lat.ws.every(w => w === '2.5') &&
       /Already at the lightest weight — cut a set or reps instead\. <button class="coach-btn" data-action="undeloadExercise"/.test(lat.coach || '') && !(lat.coach || '').includes('−10%'),
     lat);
  const pu = stall('PULL 1', 0, 'Pull-up', 0);
  ok('WR-03: a stalled bodyweight Pull-up logged at 0 keeps its prefilled 0 on Deload instead of blanking it, and does not claim −10%',
     pu.ctl && pu.deload === true && pu.ws.length > 0 && pu.ws.every(w => w === '0') && !(pu.coach || '').includes('−10%'), pu);
  V.DB.draft = null;
}
{
  /* WR-04 (09-REVIEW): ⬆ Add weight moves to the next weight the exercise can actually load. Adding the
     step to an off-ladder weight gave numbers nobody can pick up (a 62 lb dumbbell → 67), and
     startWorkout prefills that number, so it could become a logged one. */
  const X = loadApp(APP_PATH); spyPushes(X);
  const PUSH = 'PUSH 1';
  const INC = app.PROGRAM[PUSH].slots.findIndex(s => s.examples.includes('DB incline press'));
  const BENCH = app.PROGRAM[PUSH].slots.findIndex(s => s.examples.includes('Barbell bench press'));
  const TRI = app.PROGRAM[PUSH].slots.findIndex(s => s.examples.includes('Triceps pushdown'));
  const cardAt = (slot, name, load) => {
    const hi = app.PROGRAM[PUSH].slots[slot].hi;
    eqRun(X, [ eqSess('wr4-' + slot + '-' + load, PUSH, dayOff(-7), slot, name, [[load, hi], [load, hi], [load, hi]]) ]);
    const card = eqCard(X, PUSH, slot);
    return { name, load, flag: eqFlag(card), draft: X.DB.draft.entries[slot].sets.map(x => x.w) };
  };
  const cases = [[INC, 'DB incline press', 62, '65'], [INC, 'DB incline press', 22, '22.5'], [BENCH, 'Barbell bench press', 47, '50'],
                 [TRI, 'Triceps pushdown', 26, '27.5'],
                 [INC, 'DB incline press', 57.5, '60'], [INC, 'DB incline press', 60, '65'], [BENCH, 'Barbell bench press', 135, '140']]
    .map(([slot, name, load, want]) => { const c = cardAt(slot, name, load); return Object.assign(c, { want,
      good: c.flag !== null && c.flag.includes('→ ' + want + ' lb') && c.draft.length > 0 && c.draft.every(x => x === want) }); });
  ok('WR-04: ⬆ Add weight snaps an off-ladder load up to the next loadable weight — 62 DB → 65, 22 DB → 22.5, 47 BB → 50, 26 cable → 27.5 — on-ladder loads move one step as before, and the prefill matches',
     cases.every(x => x.good), cases.map(({ name, load, want, flag, draft }) => ({ name, load, want, flag, draft })));
  X.DB.draft = null;
}
{
  /* WR-05 (09-REVIEW): every equipment control shows the type of the row it writes to. Settings used to
     read the type by the row's label and write it by id, and the card read it by the entry's name while
     the picker wrote to the entry's exId. When the two resolve to different rows (curl-a still labelled
     "Curl" after the newer curl row took the "curl" spelling, WR-01), a choice appeared to do nothing. */
  const Y = loadApp(APP_PATH); spyPushes(Y);
  const PUSH = 'PUSH 1';
  Y.DB = Y.normalize(Y.blank()); Y.DB.unit = 'lb';
  Y.DB.exercises = [ { id: 'curl-a', name: 'Curl', aliases: ['old curl'], mtime: 10, equip: 'cable', equipAt: 5 },
                     { id: 'curl', name: 'Curl', aliases: ['curl'], mtime: 20, equip: 'dumbbell', equipAt: 5 } ];
  Y.DB.sessions = [ eqSess('wr5-a', PUSH, dayOff(-9), 0, 'Curl', [[35, 10]], { exId: 'curl-a' }),
                    eqSess('wr5-b', PUSH, dayOff(-8), 0, 'Curl', [[30, 10]], { exId: 'curl' }) ];
  const html = Y.__sandbox.exercisesCardHTML();
  const selA = eqSelectOf(html, 'curl-a'), selB = eqSelectOf(html, 'curl');
  ok('WR-05: Settings → Exercises selects each row\'s own stored type, even when its label spells the other row\'s alias — curl-a cable, curl dumbbell',
     !!selA && selA.selected === 'cable' && !!selB && selB.selected === 'dumbbell', { a: selA && selA.selected, b: selB && selB.selected });
  fireAction(Y, 'change', fakeEl({ action: 'setExEquip', id: 'curl-a' }, { value: 'ez' }));
  const after = eqSelectOf(Y.__sandbox.exercisesCardHTML(), 'curl-a');
  ok('WR-05: choosing EZ bar for curl-a stores it and the re-rendered select shows EZ bar, instead of snapping back to the other row\'s type',
     !!after && after.selected === 'ez' && Y.exRow('curl-a').equip === 'ez', { selected: after && after.selected, stored: Y.exRow('curl-a').equip });

  /* The card, for a draft entry whose exId is curl-a and whose name spells the other row's alias. */
  Y.__sandbox.startWorkout(PUSH);
  Y.DB.draft.entries[0] = { name: 'Curl', exId: 'curl-a', note: '', sets: [0, 1, 2].map(() => ({ w: '35', r: '', skipped: false, reason: '' })) };
  const card = eqUiCard(Y, 0);
  const plates = (/<div class="muted" id="plates-0"[^>]*>([\s\S]*?)<\/div>/.exec(card) || [])[1] || null;
  const ramp = String(Y.__sandbox.warmRampHTML(Y.DB.draft.entries[0]));
  const live = Y.__sandbox.document.getElementById('equip-tag-0'); live.textContent = 'stale'; Y.__sandbox.updPlates(0);
  const dl = Y.__sandbox.deloadPlan(Y.DB.draft.entries[0], 25);
  const ezTag = app.EQUIP_LABEL.ez + ' · +5';
  ok('WR-05: the card follows curl-a\'s type (EZ bar), not the name\'s row — tag "EZ bar · +5" rendered and live, "Per side: 1×5" at 35, a ramp from the 25 lb bar, and 25 is the empty bar',
     eqTagOf(card, 0) === ezTag && live.textContent === ezTag && (plates || '').includes('Per side: 1×5') && ramp.includes('Empty bar — 25 lb') && dl.atBar === true,
     { tag: eqTagOf(card, 0), live: live.textContent, plates, ramp: ramp.includes('Empty bar — 25 lb'), dl });
  Y.equipAsk.add('curl-a');
  const pk = eqPickerOf(eqUiCard(Y, 0));
  ok('WR-05: the first-time picker for curl-a highlights curl-a\'s own type (EZ bar), the row it writes to',
     pk.length === 6 && pk.every(b => b.id === 'curl-a') && pk.filter(b => b.active).map(b => b.equip).join() === 'ez', pk.filter(b => b.active));
  Y.equipAsk.clear();
  Y.DB.draft = null;
  /* Passing an entry instead of a name keeps the loading style the name decides: sled, landmine, straight, EZ. */
  const styleNames = ['Leg press', 'Hack squat', 'T-bar row', 'Meadows row', 'Chest Supported T-Bar Row', 'Barbell row', 'Preacher curl', 'DB curl'];
  const styles = styleNames.map(n => ({ n, byName: Y.barStyle(n), byEntry: Y.barStyle({ name: n, sets: [] }) }));
  ok('WR-05: an entry gets the same loading style as its name — sled, landmine, straight, EZ bar and none',
     styles.every(x => x.byName === x.byEntry) && styles.map(x => x.byEntry).join() === 'sled,sled,landmine,landmine,landmine,straight,ez,', styles);
}
{
  /* IN-09 (09-REVIEW, iteration 2): ⬆ Add weight and the "→ suggest" line step on the ladder of the row
     the card's tag shows (the entry's exId), while history is still matched by name, as before. curl-a
     is EZ bar (5 lb steps); the name "Curl" spells the dumbbell row (2.5 lb steps). */
  const Z = loadApp(APP_PATH); spyPushes(Z);
  const PUSH1 = 'PUSH 1', PUSH2 = 'PUSH 2';
  const rows = () => [ { id: 'curl-a', name: 'Curl', aliases: ['old curl'], mtime: 10, equip: 'ez', equipAt: 5 },
                       { id: 'curl', name: 'Curl', aliases: ['curl'], mtime: 20, equip: 'dumbbell', equipAt: 5 } ];
  const split = () => ({ name: 'Curl', exId: 'curl-a', note: '', sets: [0, 1, 2].map(() => ({ w: '', r: '', skipped: false, reason: '' })) });

  /* The flag: Curl all at the top of PUSH 1 slot 0 (5–8) at 35, history matched by name. */
  Z.DB = Z.normalize(Z.blank()); Z.DB.unit = 'lb'; Z.DB.exercises = rows();
  Z.DB.sessions = [ eqSess('in9-a', PUSH1, dayOff(-7), 0, 'Curl', [[35, 8], [35, 8], [35, 8]], { exId: 'curl' }) ];
  Z.__sandbox.startWorkout(PUSH1);
  Z.DB.draft.entries[0] = split();
  const card = eqUiCard(Z, 0);
  ok('IN-09: the card whose tag says EZ bar suggests ⬆ Add weight → 40 lb (35 + 5 on the EZ ladder), not the dumbbell row\'s 37.5',
     (eqFlag(card) || '').includes('→ 40 lb') && eqTagOf(card, 0) === app.EQUIP_LABEL.ez + ' · +5', { flag: eqFlag(card), tag: eqTagOf(card, 0) });
  Z.DB.draft = null;

  /* The suggest line: Curl logged only on PUSH 2 at 30×20, shown on PUSH 1 slot 1 (8–12). 30×20 → 39.5
     before flooring: 35 on the EZ ladder, 37.5 on the dumbbell rack. */
  Z.DB = Z.normalize(Z.blank()); Z.DB.unit = 'lb'; Z.DB.exercises = rows();
  Z.DB.sessions = [ eqSess('in9-b', PUSH2, dayOff(-7), 0, 'Curl', [[30, 20], [30, 20], [30, 20]], { exId: 'curl' }) ];
  Z.__sandbox.startWorkout(PUSH1);
  Z.DB.draft.entries[1] = split();
  const sug = (/→ suggest <strong>([\s\S]*?)<\/strong>/.exec(eqUiCard(Z, 1)) || [])[1] || null;
  ok('IN-09: the "→ suggest" line on that card floors to the EZ ladder — 35 lb, not the dumbbell row\'s 37.5',
     sug === '35 lb', sug);
  Z.DB.draft = null;
}

/* ── EQUIP UI: the first-time picker, the card tag, Settings states (Phase 9, plan 09-04) ──
   Ian rejected silent guessing for a name the default table cannot place (D-04, D-16): a brand-new
   exercise asks for its type once, with the guess highlighted, and one tap stores it on the synced
   registry row. Every main card then says which type and step it is using (D-05), so a wrong type
   is easy to spot at the rack. equipAsk is in-memory UI state only and never stored. */
console.log('\n── EQUIP UI: the first-time picker and the card tag (D-04, D-05, D-16) ──');
/* The i-th main exercise card of the current draft. */
function eqUiCard(a, i){ return a.viewActive().split('<div class="ex-card">')[i + 1] || ''; }
/* The pickExEquip buttons in rendered html, in order: { id, equip, active, pressed, label }. */
function eqPickerOf(html){
  const out = [];
  const re = /<button\b([^>]*)data-action="pickExEquip"([^>]*)>([\s\S]*?)<\/button>/g;
  let m;
  while((m = re.exec(String(html || '')))){
    const attrs = m[1] + m[2];
    const at = n => { const x = new RegExp('\\b' + n + '="([^"]*)"').exec(attrs); return x ? x[1] : null; };
    out.push({ id: at('data-id'), equip: at('data-equip'), active: /\bclass="[^"]*\bactive\b/.test(attrs),
               pressed: at('aria-pressed'), label: m[3] });
  }
  return out;
}
/* The text inside the card's equip-tag element, or null when the card has none. */
function eqTagOf(card, i){
  const m = new RegExp('<div class="ex-meta" id="equip-tag-' + i + '"[^>]*>([\\s\\S]*?)</div>').exec(String(card || ''));
  return m ? m[1] : null;
}
{
  /* The tracer, end to end: "+ Custom…" on card 0 → exEnsureAsk → the picker on the card with the
     guess highlighted → one tap through the dispatcher → setExerciseEquip → save → the picker is
     gone and the tag shows the choice. */
  const U = loadApp(APP_PATH);
  const spy = spyPushes(U);
  U.DB = populatedDB(U);
  U.DB.draft = fullDraft(U, 'PUSH 1');
  U.__sandbox.prompt = () => 'Zercher carry';
  fireAction(U, 'change', fakeEl({ action: 'pickEx', i: '0' }, { value: '__custom' }));
  const rowOf = id => (U.DB.exercises || []).find(x => x && x.id === id) || null;
  const r0 = rowOf('zercher-carry');
  const asked = !!(U.equipAsk && U.equipAsk.has('zercher-carry'));
  ok('D-16 tracer: "+ Custom…" with a name the table cannot place stores the guess (machine, equipAt 0) and asks for the type',
     !!r0 && r0.equip === 'machine' && r0.equipAt === 0 && asked, { row: r0, asked });
  const c0 = eqUiCard(U, 0);
  const pk = eqPickerOf(c0);
  ok('D-16 tracer: card 0 shows six pickExEquip buttons for zercher-carry, in EQUIP_TYPES order, with the guess (machine) active and pressed, and no tag',
     pk.length === 6 && pk.every(b => b.id === 'zercher-carry')
       && JSON.stringify(pk.map(b => b.equip)) === JSON.stringify(app.EQUIP_TYPES)
       && pk.every(b => (b.equip === 'machine') === (b.active && b.pressed === 'true'))
       && pk.filter(b => b.pressed === 'false').length === 5
       && !c0.includes('id="equip-tag-0"'), pk);
  const pushesBefore = spy.n;
  fireAction(U, 'click', fakeEl({ action: 'pickExEquip', id: 'zercher-carry', equip: 'dumbbell' }));
  const r1 = rowOf('zercher-carry');
  const stillAsked = !!(U.equipAsk && U.equipAsk.has('zercher-carry'));
  ok('D-04 tracer: one tap stores dumbbell with a positive equipAt, pushes once (two in all with pickEx), and stops asking',
     !!r1 && r1.equip === 'dumbbell' && r1.equipAt > 0 && spy.n === pushesBefore + 1 && spy.n === 2 && !stillAsked,
     { row: r1, pushes: spy.n, before: pushesBefore, stillAsked });
  const c1 = eqUiCard(U, 0);
  ok('D-05 tracer: card 0 then has no picker, and its tag reads "dumbbell · +2.5"',
     eqPickerOf(c1).length === 0 && eqTagOf(c1, 0) === 'dumbbell · +2.5', { picker: eqPickerOf(c1).length, tag: eqTagOf(c1, 0) });
  ok('T-9-27: equipAsk is never stored', !JSON.stringify(U.__stored()).includes('equipAsk'), null);
  U.DB.draft = null;
}
{
  /* Every path: the picker asks only for a genuinely new name the table cannot place, and only on a
     weighted card; the tag states the step for the type and unit, live. */
  const W1 = 'PUSH 1', PL1 = 'PULL 1';
  const LAT = app.PROGRAM[W1].slots.findIndex(s => s.examples.includes('DB lateral raise'));
  const FLY = app.PROGRAM[W1].slots.findIndex(s => s.examples.includes('DB fly'));
  const asks = (a, id) => !!(a.equipAsk && a.equipAsk.has(id));
  const custom = (a, i, typed, keep) => {
    a.__sandbox.prompt = () => typed;
    a.__sandbox.confirm = () => !keep;
    fireAction(a, 'change', fakeEl({ action: 'pickEx', i: String(i) }, { value: '__custom' }));
    a.__sandbox.confirm = () => true;
  };

  /* A program name on a fresh install: the row is made, and the table knows the name. */
  const F = loadApp(APP_PATH);
  spyPushes(F);
  F.DB = F.blank();
  F.DB.draft = fullDraft(F, W1);
  fireAction(F, 'change', fakeEl({ action: 'pickEx', i: String(LAT) }, { value: 'Cable lateral raise' }));
  const fRow = (F.DB.exercises || []).find(x => x && x.id === 'cable-lateral-raise');
  ok('D-16: picking the program name "Cable lateral raise" on a fresh install makes its row and never asks',
     !!fRow && !asks(F, 'cable-lateral-raise') && eqPickerOf(eqUiCard(F, LAT)).length === 0,
     { row: fRow, asks: asks(F, 'cable-lateral-raise') });

  /* A typed name that already has a row. */
  const H = loadApp(APP_PATH);
  spyPushes(H);
  eqRun(H, [ eqSess('ui-lat', W1, dayOff(-7), LAT, 'DB lateral raise', [[25, 12], [25, 12], [25, 12]]),
             eqSess('ui-fly', W1, dayOff(-14), FLY, 'Seated Fly', [[100, 12], [100, 12], [100, 12]]) ]);
  eqCard(H, W1, LAT);
  custom(H, LAT, 'DB lateral raise');
  ok('D-16: "+ Custom…" typing "DB lateral raise", which already has a row, never asks',
     H.DB.draft.entries[LAT].exId === 'db-lateral-raise' && H.equipAsk.size === 0 && eqPickerOf(eqUiCard(H, LAT)).length === 0,
     { exId: H.DB.draft.entries[LAT].exId, asked: [...(H.equipAsk || [])] });

  /* "Did you mean": confirming resolves to the existing row, keeping it separate makes a new one. */
  custom(H, FLY, 'Seated Flyy');
  ok('D-16: "Seated Flyy" confirmed as "Seated Fly" resolves to the existing row and never asks',
     H.DB.draft.entries[FLY].exId === 'seated-fly' && H.equipAsk.size === 0 && eqPickerOf(eqUiCard(H, FLY)).length === 0,
     { exId: H.DB.draft.entries[FLY].exId, asked: [...(H.equipAsk || [])] });
  custom(H, FLY, 'Seated Flyy', true);
  const flyy = H.DB.draft.entries[FLY].exId;
  const flyyPk = eqPickerOf(eqUiCard(H, FLY));
  ok('D-16: "Seated Flyy" kept separate makes a new row and the picker shows for it',
     flyy === 'seated-flyy' && asks(H, 'seated-flyy') && flyyPk.length === 6 && flyyPk.every(b => b.id === 'seated-flyy'),
     { exId: flyy, picker: flyyPk.length });
  H.equipAsk.clear();

  /* Accessory cards: a weighted one asks inside the card, a time-based one never does. */
  const AC = loadApp(APP_PATH);
  spyPushes(AC);
  AC.DB = populatedDB(AC);
  AC.DB.draft = fullDraft(AC, W1);
  AC.accOpen.add('abs');
  AC.__sandbox.prompt = () => 'Zercher sit-up';
  fireAction(AC, 'change', fakeEl({ action: 'exPick', id: 'abs' }, { value: '__custom' }));
  const absCard = AC.extraCard('abs');
  const absPk = eqPickerOf(absCard);
  const selAt = absCard.indexOf('data-action="exPick"'), askAt = absCard.indexOf('class="equip-ask"');
  ok('D-16: "+ Custom…" on the open abs card with "Zercher sit-up" shows the picker inside that card, after its exPick select',
     absPk.length === 6 && absPk.every(b => b.id === 'zercher-sit-up') && selAt >= 0 && askAt > selAt,
     { picker: absPk.length, selAt, askAt });
  AC.DB.draft = fullDraft(AC, PL1);
  AC.accOpen.add('deadhang');
  AC.__sandbox.prompt = () => 'Bar hang hold';
  fireAction(AC, 'change', fakeEl({ action: 'exPick', id: 'deadhang' }, { value: '__custom' }));
  const hangRow = (AC.DB.exercises || []).find(x => x && x.id === 'bar-hang-hold');
  const hangCard = AC.extraCard('deadhang');
  ok('D-16: "+ Custom…" on the time-based dead-hang card makes the row but shows no picker there',
     !!hangRow && hangCard.includes('data-action="exPick"') && eqPickerOf(hangCard).length === 0 && !hangCard.includes('equip-ask'),
     { row: !!hangRow, picker: eqPickerOf(hangCard).length });
  ok('D-05: no accessory card carries an equipment tag', !AC.extraCard('deadhang').includes('equip-tag-') && !absCard.includes('equip-tag-'), null);
  AC.equipAsk.clear(); AC.accOpen.clear(); AC.DB.draft = null;

  /* Two new names on two cards: two pickers, each for its own id, and a tap on one leaves the other. */
  const T = loadApp(APP_PATH);
  spyPushes(T);
  T.DB = populatedDB(T);
  T.DB.draft = fullDraft(T, W1);
  custom(T, 0, 'Zercher carry', true);
  custom(T, 1, 'Viking press', true);
  const pk0 = eqPickerOf(eqUiCard(T, 0)), pk1 = eqPickerOf(eqUiCard(T, 1));
  ok('zero-one-many: two new names on cards 0 and 1 give two pickers, each with its own id',
     pk0.length === 6 && pk0.every(b => b.id === 'zercher-carry') && pk1.length === 6 && pk1.every(b => b.id === 'viking-press'),
     { pk0: pk0.map(b => b.id), pk1: pk1.map(b => b.id) });
  fireAction(T, 'click', fakeEl({ action: 'pickExEquip', id: 'zercher-carry', equip: 'dumbbell' }));
  const after0 = eqUiCard(T, 0), after1 = eqPickerOf(eqUiCard(T, 1));
  ok('zero-one-many: a tap on card 0\'s dumbbell answers card 0 and leaves card 1\'s picker in place',
     eqPickerOf(after0).length === 0 && eqTagOf(after0, 0) === 'dumbbell · +2.5'
       && after1.length === 6 && after1.every(b => b.id === 'viking-press') && asks(T, 'viking-press'),
     { tag0: eqTagOf(after0, 0), pk1: after1.length });
  T.equipAsk.clear(); T.DB.draft = null;

  /* Tags. Each case puts a name and its weights on the LAT card and reads the rendered tag. */
  const G = loadApp(APP_PATH);
  spyPushes(G);
  eqRun(G, [ eqSess('tag-lat', W1, dayOff(-7), LAT, 'DB lateral raise', [[25, 12], [25, 12], [25, 12]]) ]);
  eqCard(G, W1, LAT);
  const tagFor = (name, ws) => {
    const e = G.DB.draft.entries[LAT];
    e.name = name; delete e.exId;
    e.sets = ws.map(w => ({ w: String(w), r: '', skipped: false }));
    return eqTagOf(eqUiCard(G, LAT), LAT);
  };
  const lbTags = {
    lat25: tagFor('DB lateral raise', [25, 25, 25]),
    bench: tagFor('Barbell bench press', [135, 135]),
    push: tagFor('Triceps pushdown', [50]),
    ohp: tagFor('Seated OHP', [90]),
    chin: tagFor('Chin-up', ['', '']),
    blank: tagFor('DB lateral raise', ['', '', '']),
  };
  ok('D-05: the tag reads dumbbell · +2.5, barbell · +5, cable · +2.5, machine · +5, bodyweight, and dumbbell · +2.5 with no weight entered',
     lbTags.lat25 === 'dumbbell · +2.5' && lbTags.bench === 'barbell · +5' && lbTags.push === 'cable · +2.5'
       && lbTags.ohp === 'machine · +5' && lbTags.chin === 'bodyweight' && lbTags.blank === 'dumbbell · +2.5', lbTags);

  /* Live: the weight input's updPlates rewrites the tag with no re-render, on a card with no plate line. */
  tagFor('DB lateral raise', ['', '', '']);
  const liveEl = G.__sandbox.document.getElementById('equip-tag-' + LAT);
  liveEl.textContent = 'stale';
  G.setVal(LAT, 0, 'w', '65'); G.__sandbox.updPlates(LAT);
  const at65 = liveEl.textContent;
  G.setVal(LAT, 0, 'w', '25'); G.__sandbox.updPlates(LAT);
  const at25 = liveEl.textContent;
  ok('D-05: typing 65 on a DB lateral raise card flips its tag to "dumbbell · +5", and 25 flips it back to "dumbbell · +2.5", live',
     at65 === 'dumbbell · +5' && at25 === 'dumbbell · +2.5', { at65, at25 });

  /* kg: every non-bodyweight type moves 2.5 (D-10). */
  G.DB.unit = 'kg';
  const kgTags = { bench: tagFor('Barbell bench press', [60]), lat65: tagFor('DB lateral raise', [65]), chin: tagFor('Chin-up', ['']) };
  G.DB.unit = 'lb';
  ok('D-10: in kg the tag reads barbell · +2.5, dumbbell · +2.5 at 65, and bodyweight',
     kgTags.bench === 'barbell · +2.5' && kgTags.lat65 === 'dumbbell · +2.5' && kgTags.chin === 'bodyweight', kgTags);

  /* A hostile stored type renders as the guess, and nothing it holds reaches the card. */
  const latRow = G.DB.exercises.find(x => x && x.id === 'db-lateral-raise');
  latRow.equip = '"><img src=x>';
  const hostileTag = tagFor('DB lateral raise', [25]);
  const hostileCard = eqUiCard(G, LAT);
  ok('T-9-24: a hostile stored equip on DB lateral raise tags the card "dumbbell · +2.5", and the card holds no <img',
     hostileTag === 'dumbbell · +2.5' && !hostileCard.includes('<img'), hostileTag);
  latRow.equip = 'dumbbell';

  /* Collapsed cards keep their one-line summary and carry no tag. */
  tagFor('DB lateral raise', [25]);
  G.__sandbox.toggleExCollapse(LAT);
  const collapsed = eqUiCard(G, LAT);
  ok('D-05: a collapsed card carries no tag and no picker',
     collapsed.includes('expand') && !collapsed.includes('equip-tag-') && eqPickerOf(collapsed).length === 0, null);
  G.DB.draft = null;
}
{
  /* Settings → Exercises in every state (S1), and every new surface escapes what it prints. */
  console.log('\n── EQUIP UI: Settings → Exercises states and the hostile-name sweep (EQUIP-01, EQUIP-03) ──');
  const S = loadApp(APP_PATH);
  const spy = spyPushes(S);
  const card = () => S.__sandbox.exercisesCardHTML();
  const sess = (id, date, names) => ({ id, workout: 'PUSH 1', date, endedAt: 1, extras: {},
    entries: names.map(n => ({ name: n, sets: [{ w: '50', r: '10', skipped: false, reason: '' }] })) });

  /* Empty: nothing logged, so nothing to set. */
  eqRun(S, []);
  const empty = card();
  ok('EQUIP-01: with nothing logged, Settings → Exercises says so, names equipment, and has no equipment select',
     empty.includes('Log a workout and your exercises show up here to rename, merge or set their equipment.')
       && !empty.includes('data-action="setExEquip"'), empty);

  /* Populated: three exercises used 3, 2 and 1 times. */
  const BB = 'Barbell bench press', DL = 'DB lateral raise', TP = 'Triceps pushdown';
  eqRun(S, [ sess('st-1', dayOff(-9), [BB, DL, TP]), sess('st-2', dayOff(-6), [BB, DL]), sess('st-3', dayOff(-3), [BB]) ]);
  const pop = card();
  ok('EQUIP-01: the intro paragraph says the equipment under each name sets its weight step and plate math',
     pop.includes('<p class="muted" style="margin-bottom:10px">Two spellings of the same lift split its history in two. Rename one, or merge them — your logged sets are never changed, only the label they sit under. The equipment under each name sets its weight step and plate math.</p>'),
     (/<p class="muted"[^>]*>([\s\S]*?)<\/p>/.exec(pop) || [])[1]);
  const ids = [...pop.matchAll(/<select\b[^>]*data-action="setExEquip"[^>]*data-id="([^"]*)"/g)].map(m => m[1]);
  const sels = ids.map(id => eqSelectOf(pop, id));
  const want = [BB, DL, TP].map(n => S.__sandbox.equipOf(n));
  ok('EQUIP-01: three logged exercises give three equipment selects in use order, six options each, the current type selected',
     JSON.stringify(ids) === JSON.stringify(['barbell-bench-press', 'db-lateral-raise', 'triceps-pushdown'])
       && sels.every(s => s && s.opts.length === 6 && JSON.stringify(s.opts.map(o => o.value)) === JSON.stringify(app.EQUIP_TYPES))
       && JSON.stringify(sels.map(s => s.selected)) === JSON.stringify(want)
       && JSON.stringify(want) === JSON.stringify(['barbell', 'dumbbell', 'cable']),
     { ids, selected: sels.map(s => s && s.selected), want });
  ok('EQUIP-01: the session count keeps its plural — "1 session" and "2 sessions"',
     pop.includes('· 1 session<') && pop.includes('· 2 sessions<') && pop.includes('· 3 sessions<'), null);

  /* Layout markup (S1, S2): the select sits on its own line under the name, inside the wrapping
     column; the picker prompt is a wrapping <p>; the grid and the 44px tap target are in the CSS. */
  const colOk = ids.every(id => new RegExp('<span style="min-width:0;flex:1">(?:(?!</span>\\s*<button)[\\s\\S])*?<select\\b[^>]*data-id="' + id + '"[^>]*style="display:block').test(pop));
  const picker = S.__sandbox.equipPickerHTML('x', 'Long exercise name that wraps');
  const css = fs.readFileSync(APP_PATH, 'utf8');
  const btnRule = (/\.equip-grid \.day-btn \{([^}]*)\}/.exec(css) || [])[1] || '';
  ok('long-text/overflow: each Settings select is display:block inside the flex:1, min-width:0 column; the prompt is a <p> inside .equip-ask; the grid is auto-fit 88px and buttons are 44px tall',
     colOk && /<div class="equip-ask"[^>]*>\s*<p>What equipment is/.test(picker)
       && /\.equip-grid \{[^}]*repeat\(auto-fit, minmax\(88px, 1fr\)\)/.test(css) && /min-height: 44px/.test(btnRule),
     { colOk, btnRule });

  /* Partial: a logged key with no registry row shows its guessed type as text, with no select. */
  S.DB.sessions.push({ id: 'st-ghost', workout: 'PUSH 1', date: dayOff(-2), endedAt: 1, extras: {},
    entries: [{ name: 'Ghost lift', exId: 'ghost-lift', sets: [{ w: '40', r: '10', skipped: false, reason: '' }] }] });
  const part = card();
  const ghostRow = (/<strong style="font-size:13px">ghost-lift<\/strong>[\s\S]*?<\/span>\s*<button/.exec(part) || [''])[0];
  const ghostLabel = app.EQUIP_LABEL[S.__sandbox.equipOf('ghost-lift')];
  ok('partial: a logged key with no registry row renders its guessed type as a muted line and no select',
     !!ghostRow && eqSelectOf(part, 'ghost-lift') === null && !ghostRow.includes('<select')
       && ghostRow.includes(`<div class="muted" style="font-size:12px;margin-top:8px">${ghostLabel}</div>`),
     { ghostRow, ghostLabel });
  S.DB.sessions = S.DB.sessions.filter(s => s.id !== 'st-ghost');

  /* Error, refused: a type outside EQUIP_TYPES from a control writes nothing and says nothing. */
  const toastEl = S.__sandbox.document.getElementById('toast');
  toastEl.textContent = 'sentinel';
  const rowsBefore = JSON.stringify(S.DB.exercises), pushesBefore = spy.n;
  S.equipAsk.add('barbell-bench-press');
  fireAction(S, 'change', fakeEl({ action: 'setExEquip', id: 'barbell-bench-press' }, { value: 'laser' }));
  fireAction(S, 'click', fakeEl({ action: 'pickExEquip', id: 'barbell-bench-press', equip: 'toString' }));
  ok('EQUIP-03: setExEquip "laser" and pickExEquip "toString" change no row, push nothing and show no toast',
     JSON.stringify(S.DB.exercises) === rowsBefore && spy.n === pushesBefore && toastEl.textContent === 'sentinel',
     { pushes: spy.n - pushesBefore, toast: toastEl.textContent });
  S.equipAsk.clear();

  /* Error, rendered: a hostile stored type reads as the guess, in Settings and on the card. */
  const bbRow = S.DB.exercises.find(x => x && x.id === 'barbell-bench-press');
  bbRow.equip = '"><img src=x>';
  const hostileSettings = card();
  eqCard(S, 'PUSH 1', 0);
  S.DB.draft.entries[0].name = BB; delete S.DB.draft.entries[0].exId;
  const hostileMain = eqUiCard(S, 0);
  ok('EQUIP-03: a hostile stored equip selects the guess (barbell) in Settings, and neither Settings nor the card holds <img',
     (eqSelectOf(hostileSettings, 'barbell-bench-press') || {}).selected === 'barbell'
       && !hostileSettings.includes('<img') && !hostileMain.includes('<img') && eqTagOf(hostileMain, 0) === 'barbell · +5',
     { selected: (eqSelectOf(hostileSettings, 'barbell-bench-press') || {}).selected, tag: eqTagOf(hostileMain, 0) });
  bbRow.equip = 'barbell';
  S.DB.draft = null;

  /* Hostile name: every new surface escapes it. */
  const HN = 'Fly <img src=x onerror=1> "q"';
  eqRun(S, [ sess('st-h', dayOff(-4), [HN]) ]);
  const hostId = S.exIdByName(HN);
  const hs = card();
  const hsSel = eqSelectOf(hs, hostId);
  eqCard(S, 'PUSH 1', 0);
  S.__sandbox.prompt = () => HN + ' 2';
  S.__sandbox.confirm = () => false;
  fireAction(S, 'change', fakeEl({ action: 'pickEx', i: '0' }, { value: '__custom' }));
  S.__sandbox.confirm = () => true;
  const hostPickId = S.DB.draft.entries[0].exId;
  const hc = eqUiCard(S, 0);
  const ask = (/<div class="equip-ask"[\s\S]*?<\/div>\s*<\/div>/.exec(hc) || [''])[0];
  const escName = 'Fly &lt;img src=x onerror=1&gt; &quot;q&quot;';
  ok('T-9-23: a hostile exercise name renders escaped in the Settings name, the select\'s aria-label, the picker prompt and the picker\'s aria-label',
     !!hostId && !!hsSel && hs.includes(`<strong style="font-size:13px">${escName}</strong>`)
       && hsSel.tag.includes(`aria-label="Equipment for ${escName}"`)
       && !!hostPickId && S.equipAsk.has(hostPickId)
       && ask.includes(`aria-label="Equipment for ${escName} 2"`) && ask.includes(`<p>What equipment is “${escName} 2”?`)
       && !hs.includes('<img') && !hc.includes('<img') && !hs.includes(' "q"') && !hc.includes(' "q"'),
     { hostId, hostPickId, sel: hsSel && hsSel.tag, ask });
  S.equipAsk.clear();
  S.DB.draft = null;
}

/* ── LOG: history and skip on the workout card (Phase 10, LOG-01..05) ──
   The helpers are top-level function declarations, so 10-02 and 10-03 reuse them. They read only their
   arguments. Fixtures are built at the current schema through blank(), so no migration rewrites them.
     lgLat(a)                          the PUSH 1 slot whose examples include 'DB lateral raise' (range 15-20).
     lgSess(a, id, date, slot, sets, o) one finished session: slot `slot` gets the [w, r, skipped, reason]
                                       sets (a skipped set stores w '' and r ''), every other slot `sets: []`.
                                       Options: workout (default PUSH 1), endedAt (default 1), name, deload,
                                       note, blankSets, and the exercise marker skipped/reason.
     lgRun(a, list)                    replaces a.DB with those sessions and no draft.
     lgCard(a, i, workout)             rebuilds the draft from history and returns the i-th exercise card. */
console.log('\n── LOG: history and skip on the workout card (LOG-01..05) ──');
function lgLat(a){
  return a.PROGRAM['PUSH 1'].slots.findIndex(s => s.examples.includes('DB lateral raise'));
}
function lgSess(a, id, date, slot, sets, o){
  o = o || {};
  const wk = o.workout || 'PUSH 1';
  return { id, workout: wk, date, endedAt: o.endedAt != null ? o.endedAt : 1, extras: {},
    entries: a.PROGRAM[wk].slots.map((s, i) => i !== slot ? { name: s.examples[0], sets: [] }
      : Object.assign({ name: o.name || 'DB lateral raise',
          sets: sets.map(([w, r, sk, why]) => ({ w: sk ? '' : String(w), r: sk ? '' : String(r), skipped: !!sk, reason: sk && why ? String(why) : '' })) },
        o.deload ? { deload: true } : {},
        o.note != null ? { note: o.note } : {},
        o.blankSets != null ? { blankSets: o.blankSets } : {},
        o.skipped ? { skipped: o.skipped, reason: o.reason != null ? o.reason : '' } : {})) };
}
function lgRun(a, list){
  a.DB = a.normalize(Object.assign(a.blank(), { sessions: list, draft: null, unit: 'lb' }));
}
function lgCard(a, i, workout){
  a.DB.draft = null;
  a.__sandbox.startWorkout(workout || 'PUSH 1');
  return a.viewActive().split('<div class="ex-card">')[i + 1] || '';
}
/* Tracer (LOG-03, LOG-04, LOG-05): skip the lateral raise from its header icon, see the one-line card,
   Undo it, skip it again, finish, and the next PUSH 1 card offers no Add weight. Each step is its own
   check so a red names the step that broke. */
{
  const a = loadApp(APP_PATH), S = a.__sandbox, spy = spyPushes(a), LAT = lgLat(a);
  const r = {};
  const step = (k, fn) => { if(r.threw) return; try{ fn(); }catch(e){ r.threw = k + ': ' + (e && e.stack || e); } };
  const latCardNow = () => a.viewActive().split('<div class="ex-card">')[LAT + 1] || '';
  step('a', () => {
    lgRun(a, [lgSess(a, 't0', dayOff(-7), LAT, [[25, 20], [25, 20], [25, 20]])]);
    S.startWorkout('PUSH 1');
    r.flagBefore = latCardNow().includes('class="flag"');
  });
  ok('LOG-05 tracer (a): the positive control, three sets at the top earn the Add weight flag before any skip',
     !r.threw && r.flagBefore === true, r);
  step('b', () => {
    r.u = a.DB.updatedAt; r.n = spy.n;
    r.cardsBefore = a.viewActive().split('<div class="ex-card">').length;
    r.before = canon(a.DB.draft.entries[LAT].sets);
    const ctrl = f2Find(a, f2At('skipExercise', LAT));
    r.tag = ctrl && ctrl.tag;
    S.prompt = () => 'shoulder';
    if(ctrl) fireListener(a, 'click', fakeEl(ctrl.data));
    const e = a.DB.draft.entries[LAT];
    r.b = { skipped: e.skipped, reason: e.reason, sets: e.sets.map(x => [x.skipped, x.w, x.r]),
            snap: e._preSkip && Array.isArray(e._preSkip.sets) ? e._preSkip.sets.length : null,
            u: a.DB.updatedAt, n: spy.n, stored: canon((a.__stored() || {}).draft) === canon(a.DB.draft) };
  });
  ok('LOG-03 tracer (b): the header skip button skips every unfinished set with the reason, on this device only',
     !r.threw && r.tag === 'button' && r.b && r.b.skipped === true && r.b.reason === 'shoulder'
       && r.b.sets.length === 3 && r.b.sets.every(([sk, w, rp]) => sk === true && w === '' && rp === '')
       && r.b.snap === 3 && r.b.u === r.u && r.b.n === r.n && r.b.stored === true,
     r);
  step('c', () => {
    const card = latCardNow();
    r.c = { notes: (card.match(/class="skip-note"/g) || []).length,
            text: card.includes('<strong>DB lateral raise</strong> · skipped: <em>shoulder</em>'),
            undo: controlsIn(card).filter(c => c.data.action === 'unskipExercise').map(c => [c.tag, c.data.i]),
            cards: a.viewActive().split('<div class="ex-card">').length };
  });
  ok('LOG-03 tracer (c): the skipped card is one note with the name, the reason and an Undo button, and no card shifts',
     !r.threw && r.c && r.c.notes === 1 && r.c.text && JSON.stringify(r.c.undo) === JSON.stringify([['button', String(LAT)]])
       && r.c.cards === r.cardsBefore,
     r.c || r);
  step('d', () => {
    const ctrl = f2Find(a, f2At('unskipExercise', LAT));
    if(ctrl) fireListener(a, 'click', fakeEl(ctrl.data));
    const e = a.DB.draft.entries[LAT];
    r.d = { same: canon(e.sets) === r.before, keys: ['_preSkip', 'skipped', 'reason'].filter(k => k in e) };
  });
  ok('LOG-04 tracer (d): Undo restores the sets exactly and leaves no snapshot or marker on the entry',
     !r.threw && r.d && r.d.same && r.d.keys.length === 0, r.d || r);
  step('e', () => {
    const ctrl = f2Find(a, f2At('skipExercise', LAT));
    S.prompt = () => 'shoulder';
    if(ctrl) fireListener(a, 'click', fakeEl(ctrl.data));
    const n = spy.n;
    S.finishWorkout();
    const row = a.DB.sessions.find(s => s.workout === 'PUSH 1' && s.date === a.todayISO() && !s.deletedAt);
    const e = row && row.entries[LAT];
    r.e = { row: !!row, skipped: e && e.skipped, reason: e && e.reason,
            allSkipped: !!e && e.sets.length > 0 && e.sets.every(x => x.skipped === true),
            under: e ? Object.keys(e).filter(k => k.charAt(0) === '_').concat(...e.sets.map(x => Object.keys(x).filter(k => k.charAt(0) === '_'))) : null,
            pushed: spy.n - n };
  });
  ok('LOG-05 tracer (e): the finished session keeps the skip marker and per-set flags, with no draft-only field',
     !r.threw && r.e && r.e.row && r.e.skipped === true && r.e.reason === 'shoulder' && r.e.allSkipped
       && Array.isArray(r.e.under) && r.e.under.length === 0 && r.e.pushed >= 1,
     r.e || r);
  step('f', () => {
    const card = lgCard(a, LAT);
    r.f = { flag: card.includes('class="flag"'), last: card.includes('Last time (') };
  });
  ok('LOG-05 tracer (f): the next PUSH 1 card offers no Add weight for the skipped exercise and still shows Last time',
     !r.threw && r.f && r.f.flag === false && r.f.last === true, r.f || r);
  a.DB.draft = null;
}

/* The skip rules mid-workout (D-08, D-10, D-11, D-12, D-13, D-22, D-25). Most checks start from f2Mid():
   populatedDB with a full PUSH 1 draft, every slot holding one blank set, on Train → Log. */
const lgRaw = a => a.__sandbox.localStorage.getItem('ppl_tracker_v1');
const lgCardOf = (a, i) => a.viewActive().split('<div class="ex-card">')[i + 1] || '';
const lgTry = fn => { try{ return fn(); }catch(e){ return { threw: String(e && e.stack || e) }; } };
/* Rendered-markup structure, read by property rather than wording (G-10-5). divOpenAt gives the start
   index of the innermost <div> still open at `at`, or -1; divElement gives the balanced element text
   from a <div start. Both stack-scan the <div and </div> tokens only. */
function divOpenAt(html, at){
  const stack = [], re = /<div\b|<\/div>/g;
  let m;
  while((m = re.exec(html)) && m.index < at){
    if(m[0] === '</div>') stack.pop(); else stack.push(m.index);
  }
  return stack.length ? stack[stack.length - 1] : -1;
}
function divElement(html, start){
  const re = /<div\b|<\/div>/g;
  re.lastIndex = start;
  let depth = 0, m;
  while((m = re.exec(html))){
    depth += m[0] === '</div>' ? -1 : 1;
    if(depth === 0) return html.slice(start, m.index + 6);
  }
  return html.slice(start);
}
const tagStart = (html, needle) => { const i = html.indexOf(needle); return i < 0 ? -1 : html.lastIndexOf('<', i); };
{
  const r = lgTry(() => {
    const a = f2Mid(d => {
      d.draft.entries[0].sets = [{ w: '135', r: '8', skipped: false, reason: '' }];
      d.draft.entries[1].sets = [{ w: '100', r: '8', skipped: false, reason: '' }, { w: '100', r: '', skipped: false, reason: '' }];
    });
    a.__sandbox.prompt = () => '';
    a.__sandbox.skipSet(1, 1);
    const cs = controlsIn(f2AppHtml(a));
    const card = lgCardOf(a, 2);
    const hs = card.indexOf('<div class="ex-head"'), head = hs < 0 ? '' : divElement(card, hs);
    const sk = tagStart(card, 'data-action="skipExercise"'), ca = tagStart(card, 'data-action="toggleExCollapse"');
    const inHead = x => hs >= 0 && x > hs && x < hs + head.length;
    return { s0: cs.some(f2At('skipExercise', 0)), s1: cs.some(f2At('skipExercise', 1)), s2: cs.some(f2At('skipExercise', 2)),
             order: inHead(sk) && inHead(ca) && sk < ca && card.includes('class="range-badge"') };
  });
  ok('D-12: the skip button shows only on a card with an unfinished set, first in the header column, ahead of the caret and the range badge',
     !r.threw && r.s0 === false && r.s1 === false && r.s2 === true && r.order === true, r);
}
{
  /* Ian's G-10-5 decision: skip and collapse are one tight pair on the header's first row, kept apart from
     the rep-range badge and the Add weight flag. When nothing is left to skip the pair is just the caret. */
  const r = lgTry(() => {
    const a = f2Mid(d => { d.draft.entries[0].sets = [{ w: '135', r: '8', skipped: false, reason: '' }]; });
    const group = card => {
      const sk = tagStart(card, 'data-action="skipExercise"'), ca = tagStart(card, 'data-action="toggleExCollapse"');
      const g = ca < 0 ? -1 : divOpenAt(card, ca);
      const el = g < 0 ? '' : divElement(card, g);
      return { sk, ca, g, skG: sk < 0 ? null : divOpenAt(card, sk), el,
               controls: controlsIn(el).map(c => c.data.action) };
    };
    const live = group(lgCardOf(a, 2)), done = group(lgCardOf(a, 0));
    return { live: { same: live.sk >= 0 && live.skG === live.g && live.g >= 0, badge: live.el.includes('class="range-badge"'),
                     flag: live.el.includes('class="flag"'), controls: live.controls },
             done: { skip: done.sk, controls: done.controls } };
  });
  ok('G-10-5: the skip and collapse controls sit together as one pair in the card header, apart from the rep range and the Add weight flag',
     !r.threw && r.live.same && !r.live.badge && !r.live.flag
       && JSON.stringify(r.live.controls) === JSON.stringify(['skipExercise', 'toggleExCollapse'])
       && r.done.skip === -1 && JSON.stringify(r.done.controls) === JSON.stringify(['toggleExCollapse']), r);
}
{
  /* The header's second row is the rep-range badge with ⬆ Add weight beside it, under the first row and
     above the exercise picker. The flag used to be pushed onto its own line by a <br> (G-10-5). */
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), LAT = lgLat(a);
    lgRun(a, [lgSess(a, 't0', dayOff(-7), LAT, [[25, 20], [25, 20], [25, 20]])]);
    a.__sandbox.startWorkout('PUSH 1');
    const card = lgCardOf(a, LAT);
    const hs = card.indexOf('<div class="ex-head"'), headEnd = hs < 0 ? -1 : hs + divElement(card, hs).length;
    const rb = tagStart(card, 'class="range-badge"'), fl = tagStart(card, 'class="flag"');
    const sel = card.indexOf('<select');
    const row = rb < 0 ? -1 : divOpenAt(card, rb);
    const out = { flag: fl >= 0, row, flagRow: fl < 0 ? null : divOpenAt(card, fl), headEnd, sel,
                  br: hs >= 0 && sel > hs && /<br\b/i.test(card.slice(hs, sel)) };
    a.DB.draft = null;
    return out;
  });
  ok('G-10-5: the rep range and ⬆ Add weight share their own row under the header, with no forced line break',
     !r.threw && r.flag && r.row >= 0 && r.flagRow === r.row && r.headEnd > 0 && r.row >= r.headEnd && r.row < r.sel
       && r.br === false, r);
}
{
  const r = lgTry(() => {
    const a = f2Mid(d => {
      d.draft.entries[0].sets = [{ w: '135', r: '8', skipped: false, reason: '' }];
      Object.assign(d.draft.entries[3], { skipped: true, reason: 'x', sets: [{ w: '', r: '', skipped: false, reason: '' }] });
    });
    let calls = 0;
    a.__sandbox.prompt = () => { calls++; return 'x'; };
    a.saveLocal();
    const blob = lgRaw(a);
    a.__sandbox.skipExercise(0);
    const allDone = { calls, same: lgRaw(a) === blob };
    a.__sandbox.skipExercise(3);
    return { allDone, already: { calls, same: lgRaw(a) === blob } };
  });
  ok('D-12: a stale tap on a card with nothing left to skip, or on a skipped card, asks nothing and writes nothing',
     !r.threw && r.allDone.calls === 0 && r.allDone.same && r.already.calls === 0 && r.already.same, r);
}
{
  const r = lgTry(() => {
    const out = {};
    const a = f2Mid();
    a.saveLocal();
    const blob = lgRaw(a);
    let asked = null;
    a.__sandbox.prompt = (q, def) => { asked = [q, def]; return null; };
    a.__sandbox.skipExercise(0);
    const e0 = a.DB.draft.entries[0];
    out.cancel = { same: lgRaw(a) === blob, keys: ['skipped', 'reason', '_preSkip'].filter(k => k in e0),
                   asked: asked && asked[0] === `Why skipping ${e0.name}? (optional)` && asked[1] === '' };
    a.__sandbox.prompt = () => '   ';
    a.__sandbox.skipExercise(0);
    const card = lgCardOf(a, 0);
    out.blank = { reason: a.DB.draft.entries[0].reason,
                  text: card.includes(`<strong>${a.esc(e0.name)}</strong> · skipped</span>`), em: card.includes('<em>') };
    a.__sandbox.prompt = () => '  knee  ';
    a.__sandbox.skipExercise(1);
    out.trim = a.DB.draft.entries[1].reason;
    return out;
  });
  ok('D-10: the reason prompt asks by name; Cancel writes nothing, a blank answer skips with no reason, and a reason is stored trimmed',
     !r.threw && r.cancel.same && r.cancel.keys.length === 0 && r.cancel.asked
       && r.blank.reason === '' && r.blank.text && r.blank.em === false && r.trim === 'knee', r);
}
{
  const r = lgTry(() => {
    const a = f2Mid(d => {
      d.draft.entries[0].sets = [{ w: '120', r: '10', skipped: false, reason: '' }, { w: '120', r: '9', skipped: false, reason: '' },
                                 { w: '120', r: '', skipped: false, reason: '' }];
    });
    const S = a.__sandbox, e = a.DB.draft.entries[0];
    const s0 = canon(e.sets[0]), s1 = canon(e.sets[1]);
    S.prompt = () => 'shoulder';
    S.skipExercise(0);
    const card = lgCardOf(a, 0);
    return { kept: canon(e.sets[0]) === s0 && canon(e.sets[1]) === s1,
             third: canon(e.sets[2]) === canon({ w: '', r: '', skipped: true, reason: '', exSkip: true }),   // exSkip: the skip's own mark (WR-03)
             text: card.includes(`<strong>${a.esc(e.name)}</strong> · ${a.esc(S.fmtSet('120', '10'))}, ${a.esc(S.fmtSet('120', '9'))} · rest skipped: <em>shoulder</em>`) };
  });
  ok('D-08/D-11: a skip after two done sets keeps them exactly and the card reads "{name} · 120×10, 120×9 · rest skipped: shoulder"',
     !r.threw && r.kept && r.third && r.text, r);
}
{
  const r = lgTry(() => {
    const a = f2Mid(d => { d.draft.entries[0].sets = [0, 1].map(() => ({ w: '', r: '', skipped: false, reason: '' })); });
    const S = a.__sandbox;
    S.prompt = () => 'elbow'; S.skipSet(0, 0);
    S.prompt = () => 'shoulder'; S.skipExercise(0);
    const e = a.DB.draft.entries[0];
    return { reasons: e.sets.map(x => x.reason), entry: e.reason };
  });
  ok('D-08: a set skipped earlier keeps its own reason, and the exercise reason lives on the entry only',
     !r.threw && JSON.stringify(r.reasons) === '["elbow",""]' && r.entry === 'shoulder', r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    lgRun(a, [lgSess(a, 't0', dayOff(-7), LAT, [[25, 20], [25, 20], [25, 20]])]);
    S.startWorkout('PUSH 1');
    S.deloadExercise(LAT);
    S.prompt = () => '';
    S.skipExercise(LAT);
    const e = a.DB.draft.entries[LAT];
    const none = { deload: e.deload, snap: e._preSkip && e._preSkip.deload };
    S.unskipExercise(LAT);
    none.undone = a.DB.draft.entries[LAT].deload;
    a.setVal(LAT, 0, 'r', '18');
    S.skipExercise(LAT);
    return { none, oneDone: a.DB.draft.entries[LAT].deload };
  });
  ok('D-22: a skip that leaves no done set clears deload (the snapshot keeps it, Undo brings it back); with a done set deload stays',
     !r.threw && r.none.deload === false && r.none.snap === true && r.none.undone === true && r.oneDone === true, r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    lgRun(a, [lgSess(a, 't0', dayOff(-7), LAT, [[25, 20], [25, 20], [25, 20]])]);
    S.startWorkout('PUSH 1');
    a.setVal(LAT, 0, 'w', '30');
    a.setVal(LAT, 0, 'r', '18');
    S.prompt = () => 'elbow'; S.skipSet(LAT, 2);
    const before = canon(a.DB.draft.entries[LAT].sets), deload = !!a.DB.draft.entries[LAT].deload;
    S.prompt = () => 'shoulder'; S.skipExercise(LAT);
    const b = loadApp(APP_PATH, a.__stored());
    const eb = b.DB.draft && b.DB.draft.entries[LAT];
    const out = { reloaded: !!eb && canon(eb) === canon(a.DB.draft.entries[LAT]) && !!eb._preSkip,
                  s2: (b.viewActive().split('<div class="ex-card">')[LAT + 1] || '').includes('data-action="unskipExercise"') };
    b.__sandbox.unskipExercise(LAT);
    const e = b.DB.draft.entries[LAT];
    out.exact = canon(e.sets) === before && !!e.deload === deload;
    out.prefill = e.sets[1] && e.sets[1].w === '27.5';
    out.elbow = e.sets[2] && e.sets[2].skipped === true && e.sets[2].reason === 'elbow';
    out.keys = ['_preSkip', 'skipped', 'reason'].filter(k => k in e);
    return out;
  });
  ok('D-13/LOG-04: the skip survives a reload, and Undo after the reload restores typed and prefilled weights, an earlier single skip and the deload exactly',
     !r.threw && r.reloaded && r.s2 && r.exact && r.prefill && r.elbow && r.keys.length === 0, r);
}
{
  const r = lgTry(() => {
    const seed = d => { d.draft.entries[0].sets = [{ w: '100', r: '8', skipped: false, reason: '' }, { w: '100', r: '', skipped: false, reason: '' }]; };
    const a1 = f2Mid(seed), a2 = f2Mid(seed);
    a1.__sandbox.prompt = a2.__sandbox.prompt = () => 'x';
    a1.__sandbox.skipExercise(0); a1.__sandbox.unskipExercise(0); a1.__sandbox.skipExercise(0);
    a2.__sandbox.skipExercise(0);
    return { same: canon(a1.DB.draft.entries[0]) === canon(a2.DB.draft.entries[0]),
             order: a1.DB.draft.entries[0].sets.map(x => x.r) };
  });
  ok('LOG-03/LOG-04: skip, Undo, skip ends in the same entry as a single skip, set order unchanged',
     !r.threw && r.same && JSON.stringify(r.order) === '["8",""]', r);
}
{
  const r = lgTry(() => {
    const a = f2Mid(d => {
      d.draft.entries[0] = { name: d.draft.entries[0].name, note: '', deload: false, skipped: true, reason: 'x',
        sets: [{ w: '100', r: '8', skipped: false, reason: '' }, { w: '', r: '', skipped: true, reason: '' }, { w: '', r: '', skipped: true, reason: 'elbow' }] };
    });
    a.__sandbox.unskipExercise(0);
    const e = a.DB.draft.entries[0];
    return { s1: canon(e.sets[1]) === canon({ w: '100', r: '', skipped: false, reason: '' }),
             s2: canon(e.sets[2]) === canon({ w: '', r: '', skipped: true, reason: 'elbow' }),
             keys: ['_preSkip', 'skipped', 'reason'].filter(k => k in e) };
  });
  ok('D-25: Undo with no snapshot un-skips each set with no reason of its own at the nearest weight, and leaves a set skipped with its own reason',
     !r.threw && r.s1 && r.s2 && r.keys.length === 0, r);
}
{
  const r = lgTry(() => {
    const a = f2Mid();
    a.saveLocal();
    const blob = lgRaw(a), entry = canon(a.DB.draft.entries[0]);
    a.__sandbox.unskipExercise(0);
    return { same: lgRaw(a) === blob && canon(a.DB.draft.entries[0]) === entry };
  });
  ok('LOG-04: Undo on an exercise that is not skipped does nothing', !r.threw && r.same, r);
}
{
  const r = lgTry(() => {
    const a = f2Mid(), S = a.__sandbox;
    S.prompt = () => '';
    S.toggleExCollapse(0);
    const collapsed = lgCardOf(a, 0).includes('▾ expand');
    S.skipExercise(0);
    const sk = lgCardOf(a, 0);
    const skipped = sk.includes('class="skip-note"') && !sk.includes('▾ expand');
    S.unskipExercise(0);
    return { collapsed, skipped, back: lgCardOf(a, 0).includes('▾ expand') };
  });
  ok('S2 over collapse: a skipped card ignores its collapsed state without clearing it, so Undo brings back the collapsed card',
     !r.threw && r.collapsed && r.skipped && r.back, r);
}
{
  const r = lgTry(() => {
    const a = f2Mid(), S = a.__sandbox;
    S.prompt = () => '';
    S.skipExercise(0); S.skipExercise(1); S.unskipExercise(0);
    const c0 = lgCardOf(a, 0), c1 = lgCardOf(a, 1);
    const b = f2Mid();
    b.__sandbox.prompt = () => '';
    b.__sandbox.skipExercise(1);
    const c2 = b.viewActive().split('<div class="ex-card">')[3] || '';
    return { full0: c0.includes('class="ex-head"') && !c0.includes('data-action="unskipExercise"'),
             still1: c1.includes('data-action="unskipExercise"') && a.DB.draft.entries[1].skipped === true,
             index: c2.includes('data-i="2"') && !c2.includes('data-i="1"') };
  });
  ok('S2 across cards: several skips each keep their own Undo by slot, undoing one leaves the others, and later cards keep their index',
     !r.threw && r.full0 && r.still1 && r.index, r);
}
{
  const r = lgTry(() => {
    const a = f2Mid();
    a.__sandbox.prompt = () => '';
    a.__sandbox.skipExercise(1);
    const skipCalls = spyOn(a, 'skipExercise'), undoCalls = spyOn(a, 'unskipExercise');
    const s1 = f2Find(a, f2At('skipExercise', 2)), u1 = f2Find(a, f2At('unskipExercise', 1));
    if(s1) fireListener(a, 'click', fakeEl(s1.data));
    if(u1) fireListener(a, 'click', fakeEl(u1.data));
    return { tags: [s1 && s1.tag, u1 && u1.tag], skip: skipCalls, undo: undoCalls };
  });
  ok('LOG-03/LOG-04: the skip and Undo controls are buttons that call skipExercise(2) and unskipExercise(1) with exactly the slot',
     !r.threw && JSON.stringify(r.tags) === '["button","button"]' && JSON.stringify(r.skip) === '[[2]]' && JSON.stringify(r.undo) === '[[1]]', r);
}
{
  const r = lgTry(() => {
    const a = f2Mid();
    a.__sandbox.prompt = () => EVIL;
    a.__sandbox.skipExercise(0);
    const card = lgCardOf(a, 0);
    const b = f2Mid(d => { d.draft.entries[0].name = EVIL; });
    b.__sandbox.prompt = () => '';
    b.__sandbox.skipExercise(0);
    const nameCard = lgCardOf(b, 0);
    return { em: card.includes('<em>' + a.esc(EVIL) + '</em>') && card.includes('&quot;&gt;&lt;img'), img: card.includes('<img'),
             attrs: JSON.stringify(controlsIn(card)).includes('img'),
             name: nameCard.includes('<strong>' + b.esc(EVIL) + '</strong>') && !nameCard.includes('<img') };
  });
  ok('T-10-01: a hostile reason or name renders escaped as text in the skipped card and in no attribute',
     !r.threw && r.em && r.img === false && r.attrs === false && r.name, r);
}
{
  const r = lgTry(() => {
    const a = f2Mid(), long = 'abcdefghij'.repeat(30);
    a.__sandbox.prompt = () => long;
    a.__sandbox.skipExercise(0);
    const m = /<div class="skip-note"[^>]*><span>([\s\S]*?)<\/span>(<button[^>]*>Undo<\/button>)<\/div>/.exec(lgCardOf(a, 0));
    return { whole: !!m && m[1].includes('<em>' + long + '</em>'), undo: !!m && m[2].includes('data-action="unskipExercise"') };
  });
  ok('long text: a 300-character reason sits whole inside the note\'s first span, and Undo stays a separate button',
     !r.threw && r.whole && r.undo, r);
}

/* The finished session (D-09, D-13, D-16, D-18, D-22, D-23, LOG-05). finishWorkout's save() is the one
   sanctioned copy from the draft into synced data: the per-set flags and the exercise marker go across,
   nothing whose name starts with `_` does. */
const lgToday = a => a.DB.sessions.find(s => s.workout === 'PUSH 1' && s.date === a.todayISO() && !s.deletedAt) || null;
const lgUnderscored = row => {
  const bad = [];
  (row && Array.isArray(row.entries) ? row.entries : []).forEach((e, i) => {
    Object.keys(e).filter(k => k.charAt(0) === '_').forEach(k => bad.push(i + '.' + k));
    (Array.isArray(e.sets) ? e.sets : []).forEach((x, k) => Object.keys(x || {}).filter(n => n.charAt(0) === '_').forEach(n => bad.push(i + '.sets.' + k + '.' + n)));
  });
  return bad;
};
const lgHist = (a, LAT) => [lgSess(a, 'h0', dayOff(-7), LAT, [[25, 20], [25, 20], [25, 20]])];
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox;
    spyPushes(a);
    S.confettiBurst = () => {};   // a first-time lift is a PR, and the harness canvas has no 2D context
    lgRun(a, []);
    S.startWorkout('PUSH 1');
    S.prompt = () => '';
    a.DB.draft.entries.forEach((_, i) => S.skipExercise(i));
    let alerts = 0;
    S.alert = () => { alerts++; };
    S.finishWorkout();
    const row = lgToday(a);
    return { alerts, row: !!row, n: row ? row.entries.length : 0,
             every: !!row && row.entries.every(e => e.skipped === true && Array.isArray(e.sets) && e.sets.some(x => x && x.skipped === true)) };
  });
  ok('D-16: a workout with every exercise skipped finishes as a normal session, every entry marked and holding a skipped set',
     !r.threw && r.alerts === 0 && r.row && r.n > 0 && r.every, r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    S.confettiBurst = () => {};   // a first-time lift is a PR, and the harness canvas has no 2D context
    lgRun(a, lgHist(a, LAT));
    S.startWorkout('PUSH 1');
    a.setVal(0, 0, 'w', '100'); a.setVal(0, 0, 'r', '8');
    a.DB.draft.entries[0].sets[0]._cel = true;
    S.prompt = () => 'shoulder';
    S.skipExercise(LAT);
    const had = { cel: a.DB.draft.entries[0].sets[0]._cel === true, snap: !!a.DB.draft.entries[LAT]._preSkip };
    S.finishWorkout();
    return { had, bad: lgUnderscored(lgToday(a)), row: !!lgToday(a) };
  });
  ok('T-10-02: no field starting with `_` survives on any entry or set of the finished session (_cel and _preSkip included)',
     !r.threw && r.had.cel && r.had.snap && r.row && r.bad.length === 0, r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox;
    spyPushes(a);
    S.confettiBurst = () => {};   // a first-time lift is a PR, and the harness canvas has no 2D context
    lgRun(a, []);
    S.startWorkout('PUSH 1');
    Object.assign(a.DB.draft.entries[0], { skipped: 'true', reason: 'x', sets: [{ w: '100', r: '8', skipped: false, reason: '' }] });
    Object.assign(a.DB.draft.entries[1], { skipped: true, reason: 42, sets: [{ w: '', r: '', skipped: true, reason: '' }] });
    S.finishWorkout();
    const row = lgToday(a);
    return { e0: row && ['skipped', 'reason'].filter(k => k in row.entries[0]), e1: row && [row.entries[1].skipped, row.entries[1].reason] };
  });
  ok('T-10-04: a marker that is not the boolean true is dropped with its reason, and a non-string reason is stored as ""',
     !r.threw && Array.isArray(r.e0) && r.e0.length === 0 && JSON.stringify(r.e1) === '[true,""]', r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    S.confettiBurst = () => {};   // a first-time lift is a PR, and the harness canvas has no 2D context
    const flat = [-13, -11, -9, -7].map((off, n) => lgSess(a, 'f' + n, dayOff(off), LAT, [[25, 18], [25, 18], [25, 18]], { endedAt: 10 + n }));
    lgRun(a, flat);
    const streak0 = S.stallStreak('PUSH 1', LAT, 'DB lateral raise');
    S.startWorkout('PUSH 1');
    S.prompt = () => 'shoulder';
    S.skipExercise(LAT);
    S.finishWorkout();
    const row = lgToday(a), e = row && row.entries[LAT];
    const w1 = S.addWeightInfo('PUSH 1', LAT, 'DB lateral raise'), s1 = S.stallStreak('PUSH 1', LAT, 'DB lateral raise');
    const marked = !!e && e.skipped === true;
    delete e.skipped; delete e.reason;
    const w2 = S.addWeightInfo('PUSH 1', LAT, 'DB lateral raise'), s2 = S.stallStreak('PUSH 1', LAT, 'DB lateral raise');
    return { streak0, marked, top: [w1 && w1.allTop, w2 && w2.allTop], streak: [s1, s2] };
  });
  ok('D-09: with the marker deleted (what an older build sees) Add weight stays blocked and the stall streak is unchanged',
     !r.threw && r.streak0 >= 3 && r.marked && JSON.stringify(r.top) === '[false,false]' && r.streak[0] === r.streak[1], r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    S.confettiBurst = () => {};   // a first-time lift is a PR, and the harness canvas has no 2D context
    lgRun(a, lgHist(a, LAT));
    const before = lgCard(a, LAT).includes('class="flag"');
    S.deloadExercise(LAT);
    S.prompt = () => '';
    S.skipExercise(LAT);
    S.finishWorkout();
    const row = lgToday(a);
    return { before, deload: row && row.entries[LAT].deload, flag: lgCard(a, LAT).includes('class="flag"') };
  });
  ok('D-22/LOG-05: deload then skip with nothing done still blocks Add weight next time',
     !r.threw && r.before === true && r.deload === false && r.flag === false, r);
}
let lgExportApp = null;
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    S.confettiBurst = () => {};   // a first-time lift is a PR, and the harness canvas has no 2D context
    lgRun(a, lgHist(a, LAT));
    S.startWorkout('PUSH 1');
    a.setVal(LAT, 0, 'w', '27.5'); a.setVal(LAT, 0, 'r', '20');
    S.prompt = () => 'shoulder';
    S.skipExercise(LAT);
    S.finishWorkout();
    lgExportApp = a;
    const e = lgToday(a).entries[LAT];
    return { sets: e.sets.map(x => [x.skipped, x.r]), flag: lgCard(a, LAT).includes('class="flag"') };
  });
  ok('LOG-05: a partial skip (one set at the top, the rest skipped) blocks Add weight next time',
     !r.threw && JSON.stringify(r.sets) === '[[false,"20"],[true,""],[true,""]]' && r.flag === false, r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), LAT = lgLat(a);
    const row = lgSess(a, 'bk', dayOff(-1), LAT, [[0, 0, true], [0, 0, true]], { skipped: true, reason: 'shoulder' });
    const valid = a.validateBackup(Object.assign(a.blank(), { sessions: [row] }));
    const plain = JSON.parse(JSON.stringify(row));
    delete plain.entries[LAT].skipped; delete plain.entries[LAT].reason;
    const local = Object.assign(a.blank(), { sessions: [Object.assign(plain, { mtime: 1000 })], updatedAt: 1000 });
    const remote = Object.assign(a.blank(), { sessions: [Object.assign(JSON.parse(JSON.stringify(row)), { mtime: 2000 })], updatedAt: 2000 });
    const pick = db => { const s = db.sessions.find(z => z.id === 'bk'); return s ? [s.entries[LAT].skipped, s.entries[LAT].reason] : null; };
    const merged = a.mergeDB(remote, JSON.parse(JSON.stringify(local)), false);
    const replay = a.mergeDB(JSON.parse(JSON.stringify(merged)), JSON.parse(JSON.stringify(local)), false);
    const reverse = a.mergeDB(JSON.parse(JSON.stringify(local)), JSON.parse(JSON.stringify(merged)), false);
    return { valid, merged: pick(merged), replay: pick(replay), reverse: pick(reverse), schema: a.SCHEMA };
  });
  ok('D-09/D-23: validateBackup accepts the marker, the newer copy keeps it through the merge and a stale-device replay',
     !r.threw && r.valid === null && JSON.stringify(r.merged) === '[true,"shoulder"]' && JSON.stringify(r.replay) === '[true,"shoulder"]'
       && JSON.stringify(r.reverse) === '[true,"shoulder"]', r);
}
{
  const r = lgTry(() => {
    const a = lgExportApp, LAT = lgLat(a);
    const md = a.buildMarkdownExport();
    const lat = md.split('\n').filter(l => l.includes(a.todayISO()) && l.includes('DB lateral raise'));
    const dashed = lat.filter(l => /\|\s*—\s*\|\s*—\s*\|\s*$/.test(l));
    return { skipped: lgToday(a).entries[LAT].sets.filter(x => x.skipped).length, lat: lat.length, dashed: dashed.length,
             leak: ['_preSkip', '_cel', 'rest skipped', 'exSkip', 'skipClearedDeload'].filter(s => md.includes(s)), sample: lat.slice(0, 3) };
  });
  ok('D-18/D-23: the export lists each skipped set as a row of — cells and carries no draft-only field or skip copy',
     !r.threw && r.skipped === 2 && r.lat === 3 && r.dashed === 2 && r.leak.length === 0, r);
}

/* After the workout (D-15, D-17, D-24, D-25). Workout history names the skip and its reason, and the next
   card keeps the last real numbers on its Last time line and adds one muted note saying when and why it
   was skipped. The Last time element is found by its class, never by the literal `<div class="lasttime">`,
   because 10-03 turns it into a button on a card with real history. */
const lgLastTime = card => { const m = /class="lasttime[^"]*"[^>]*>([\s\S]*?)<\/(div|button)>/.exec(card); return m ? m[1] : null; };
const LG_NOTE = '<span class="muted" style="display:block;font-size:12px">';
const lgNote = card => { const lt = lgLastTime(card), i = lt == null ? -1 : lt.indexOf(LG_NOTE); return i < 0 ? null : lt.slice(i); };
const lgLastTop = (a, sets) => sets.map(([w, r]) => a.__sandbox.fmtSet(String(w), String(r))).join(',  ');
/* Tracer (D-15, D-17, LOG-05): skip from the header icon, finish, open the row in Workout history, then
   start the next PUSH 1. Each read is its own check so a red names the surface that broke. */
{
  const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
  spyPushes(a);
  S.confettiBurst = () => {};   // the harness canvas has no 2D context
  const r = lgTry(() => {
    lgRun(a, [lgSess(a, 't0', dayOff(-7), LAT, [[25, 20], [25, 20], [25, 20]])]);
    S.startWorkout('PUSH 1');
    S.prompt = () => 'shoulder';
    const ctrl = f2Find(a, f2At('skipExercise', LAT));
    if(ctrl) fireListener(a, 'click', fakeEl(ctrl.data));
    S.finishWorkout();
    const R = lgToday(a);
    if(R) S.toggleHist(a.DB.sessions.indexOf(R));
    return { ctrl: !!ctrl, row: !!R, hist: a.viewHistory(), card: lgCard(a, LAT) };
  });
  const card = r.card || '', note = lgNote(card);
  ok('D-15 tracer (a): Workout history reads the exercise as skipped, with the reason',
     !r.threw && r.ctrl && r.row && r.hist.includes('<strong>DB lateral raise</strong> — <span class="muted">skipped: <em>shoulder</em></span>'),
     r.threw || (r.hist || '').match(/<strong>DB lateral raise<\/strong>[^<]*(<span[^>]*>[\s\S]{0,120})?/));
  ok('D-17 tracer (b): the next card keeps the last real numbers on its Last time line',
     !r.threw && card.includes('Last time (' + a.fmtDate(dayOff(-7)) + '): <strong>' + lgLastTop(a, [[25, 20], [25, 20], [25, 20]]) + '</strong>'),
     r.threw || lgLastTime(card));
  ok('D-17 tracer (c): the Last time element ends with the skip note, its icon and "Skipped {date}: reason"',
     !r.threw && note != null && note.startsWith(LG_NOTE + '<svg class="ph lead"')
       && note.endsWith('Skipped ' + a.fmtDate(a.todayISO()) + ': <em>shoulder</em></span>'),
     r.threw || lgLastTime(card));
  ok('LOG-05 tracer (d): the next card shows no Add weight flag beside the skip note',
     !r.threw && card.length > 0 && !card.includes('class="flag"'), r.threw || null);
  a.DB.draft = null;
}

/* Every after-workout variant (D-15, D-17, D-24). Each case is a fresh instance holding only the sessions
   it lists. lgHistLine cuts one exercise's line out of the open Workout history row. */
const lgHistLine = (html, name) => {
  const l = String(html).split(/<br>|<div class="hist-detail">/).find(p => p.startsWith('<strong>' + name + '</strong>'));
  return l == null ? null : l.split('<div')[0];
};
const lgOpen = (a, id) => { a.__sandbox.toggleHist(a.DB.sessions.findIndex(s => s.id === id)); return a.viewHistory(); };
const lgCase = (list, fn) => lgTry(() => {
  const a = loadApp(APP_PATH), LAT = lgLat(a);
  spyPushes(a);
  a.__sandbox.confettiBurst = () => {};   // the harness canvas has no 2D context
  lgRun(a, list(a, LAT));
  return fn(a, LAT);
});
const LG_TROPHY = String.fromCodePoint(0x1F3C6);
const LG_EVIL_EM = '<em>&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</em>';
const lgReal = (a, LAT) => lgSess(a, 'h0', dayOff(-7), LAT, [[25, 20], [25, 20], [25, 20]], { endedAt: 1 });
{
  const r = lgCase((a, LAT) => [lgSess(a, 'p0', dayOff(-2), LAT, [[27.5, 20], [0, 0, true], [0, 0, true]], { skipped: true, reason: 'shoulder' })],
    a => ({ line: lgHistLine(lgOpen(a, 'p0'), 'DB lateral raise'), want: '<strong>DB lateral raise</strong> — <span class="muted">' + a.__sandbox.fmtSet('27.5', '20') + ' ' + LG_TROPHY + ' · rest skipped: <em>shoulder</em></span>' }));
  ok('D-15: a partial skip reads the done set with its PR trophy, then "rest skipped" and the reason',
     !r.threw && r.line === r.want, r);
}
{
  const r = lgCase((a, LAT) => [lgReal(a, LAT), lgSess(a, 'n0', dayOff(-2), LAT, [[0, 0, true], [0, 0, true], [0, 0, true]], { skipped: true, reason: '', endedAt: 2 })],
    a => ({ line: lgHistLine(lgOpen(a, 'n0'), 'DB lateral raise') }));
  ok('D-15: a skip with no reason reads "skipped", with no colon and no <em>',
     !r.threw && r.line === '<strong>DB lateral raise</strong> — <span class="muted">skipped</span>', r);
}
{
  const r = lgCase((a, LAT) => [lgReal(a, LAT), lgSess(a, 'd0', dayOff(-2), LAT, [[0, 0, true], [0, 0, true]], { skipped: true, reason: 'shoulder', deload: true, note: 'tweaked', endedAt: 2 })],
    a => ({ line: lgHistLine(lgOpen(a, 'd0'), 'DB lateral raise') }));
  ok('D-15: a skipped entry keeps its deload and note parts after the skip text',
     !r.threw && r.line === '<strong>DB lateral raise</strong> — <span class="muted">skipped: <em>shoulder</em></span> <em>(deload)</em> <span class="muted">· tweaked</span>', r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), LAT = lgLat(a);
    a.DB = populatedDB(a);
    const bench = lgHistLine(lgOpen(a, 's1'), 'Barbell bench press');
    const b = loadApp(APP_PATH);
    lgRun(b, [lgSess(b, 'o0', dayOff(-2), LAT, [[25, 20], [0, 0, true, 'elbow'], [25, 19]])]);
    const one = lgHistLine(lgOpen(b, 'o0'), 'DB lateral raise');
    return { bench, one, want: '<strong>Barbell bench press</strong> — ' + a.__sandbox.fmtSet('135', '8') };
  });
  ok('D-15: an entry without the marker keeps today\'s line, a single skipped set still reading <em>skip</em>',
     !r.threw && r.bench && r.bench.startsWith(r.want) && !r.bench.includes('skipped')
       && r.one && r.one.includes(', <em>skip</em>, ') && !r.one.includes('<span class="muted">skipped') && !r.one.includes('rest skipped'), r);
}
{
  const d3 = list => lgCase((a, LAT) => [lgReal(a, LAT), list(a, LAT)], (a, LAT) => ({ note: lgNote(lgCard(a, LAT)), date: a.fmtDate(dayOff(-3)) }));
  const rs = d3((a, LAT) => lgSess(a, 'r0', dayOff(-3), LAT, [[25, 20], [0, 0, true], [0, 0, true]], { skipped: true, reason: 'shoulder', endedAt: 2 }));
  const rn = d3((a, LAT) => lgSess(a, 'r1', dayOff(-3), LAT, [[25, 20], [0, 0, true], [0, 0, true]], { skipped: true, reason: '', endedAt: 2 }));
  const sn = d3((a, LAT) => lgSess(a, 'r2', dayOff(-3), LAT, [[0, 0, true], [0, 0, true], [0, 0, true]], { skipped: true, reason: '', endedAt: 2 }));
  ok('D-17: a skip after a done set reads "Rest skipped {date}: reason"',
     !rs.threw && rs.note != null && rs.note.endsWith('Rest skipped ' + rs.date + ': <em>shoulder</em></span>'), rs);
  ok('D-17: "Rest skipped {date}" with no reason has no colon',
     !rn.threw && rn.note != null && rn.note.endsWith('>Rest skipped ' + rn.date + '</span>'), rn);
  ok('D-17: an all-skipped attempt with no reason reads "Skipped {date}"',
     !sn.threw && sn.note != null && sn.note.endsWith('>Skipped ' + sn.date + '</span>') && !sn.note.includes('Rest'), sn);
}
{
  const later = lgCase((a, LAT) => [lgSess(a, 'k0', dayOff(-7), LAT, [[0, 0, true], [0, 0, true], [0, 0, true]], { skipped: true, reason: 'shoulder', endedAt: 1 }),
                                    lgSess(a, 'k1', dayOff(-3), LAT, [[25, 18], [25, 18], [25, 18]], { endedAt: 2 })],
    (a, LAT) => { const card = lgCard(a, LAT); return { note: lgNote(card), last: card.includes('Last time (' + a.fmtDate(dayOff(-3)) + ')') }; });
  ok('D-17: a later real attempt in the slot removes the skip note',
     !later.threw && later.note === null && later.last, later);
  /* WR-02: a deload skipped part-way keeps its deload (D-22) and still counts as the slot's attempt, so the
     note shows and Add weight stays off. A deload with no marker is still passed over. */
  const dl = lgCase((a, LAT) => [lgReal(a, LAT),
                                 lgSess(a, 'k2', dayOff(-3), LAT, [[22.5, 20], [0, 0, true], [0, 0, true]], { deload: true, skipped: true, reason: 'shoulder', endedAt: 2 })],
    (a, LAT) => { const card = lgCard(a, LAT); return { note: lgNote(card), flag: card.includes('class="flag"'), date: a.fmtDate(dayOff(-3)) }; });
  ok('WR-02/D-17: a deloaded attempt carrying the marker gives the "Rest skipped" note and no Add weight flag',
     !dl.threw && dl.note != null && dl.note.endsWith('Rest skipped ' + dl.date + ': <em>shoulder</em></span>') && dl.flag === false, dl);
  const dn = lgCase((a, LAT) => [lgReal(a, LAT),
                                 lgSess(a, 'k3', dayOff(-3), LAT, [[22.5, 20], [22.5, 20], [22.5, 20]], { deload: true, endedAt: 2 })],
    (a, LAT) => ({ note: lgNote(lgCard(a, LAT)) }));
  ok('D-17: a deloaded attempt without the marker produces no skip note',
     !dn.threw && dn.note === null, dn);
}
/* WR-02 through the real path: deload, one set done, the rest skipped for the shoulder, Finish, then the
   next PUSH 1 card. The positive control is the Add weight flag the earlier 25×20 ×3 earns before it. */
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    S.confettiBurst = () => {};   // the harness canvas has no 2D context
    lgRun(a, lgHist(a, LAT));
    const before = lgCard(a, LAT).includes('class="flag"');
    S.deloadExercise(LAT);
    a.setVal(LAT, 0, 'r', '20');
    S.prompt = () => 'shoulder';
    S.skipExercise(LAT);
    S.finishWorkout();
    const e = lgToday(a) && lgToday(a).entries[LAT];
    const card = lgCard(a, LAT);
    return { before, saved: e && [e.deload, e.skipped], flag: card.includes('class="flag"'), note: lgNote(card), today: a.fmtDate(a.todayISO()) };
  });
  ok('WR-02/D-22: deload, one set, skip the rest, finish: the deload stays, and the next card shows the skip note and no Add weight',
     !r.threw && r.before === true && JSON.stringify(r.saved) === '[true,true]' && r.flag === false
       && r.note != null && r.note.endsWith('Rest skipped ' + r.today + ': <em>shoulder</em></span>'), r);
}
{
  const sk = lgCase((a, LAT) => [lgSess(a, 'z0', dayOff(-3), LAT, [[0, 0, true], [0, 0, true], [0, 0, true]], { skipped: true, reason: 'shoulder' })],
    (a, LAT) => { const card = lgCard(a, LAT); return { card, note: lgNote(card), date: a.fmtDate(dayOff(-3)) }; });
  ok('D-24: with only a skipped attempt the plain Last time element says "No previous data", then the skip note',
     !sk.threw && sk.card.includes('<div class="lasttime"><span class="muted">No previous data — set your baseline.</span>' + LG_NOTE)
       && sk.note != null && sk.note.endsWith('>Skipped ' + sk.date + ': <em>shoulder</em></span>'), { threw: sk.threw, lt: lgLastTime(sk.card || '') });
  const dl = lgCase((a, LAT) => [lgSess(a, 'z1', dayOff(-3), LAT, [[22.5, 20], [22.5, 20], [22.5, 20]], { deload: true })],
    (a, LAT) => { const card = lgCard(a, LAT); return { lt: lgLastTime(card), note: lgNote(card) }; });
  ok('D-24: with only a deloaded attempt the line says "No previous data" and there is no note',
     !dl.threw && dl.lt === '<span class="muted">No previous data — set your baseline.</span>' && dl.note === null, dl);
}
{
  const r = lgCase((a, LAT) => [lgReal(a, LAT), lgSess(a, 'e0', dayOff(-3), LAT, [[25, 20], [0, 0, true], [0, 0, true]], { skipped: true, reason: EVIL, endedAt: 2 })],
    (a, LAT) => {
      const hist = lgOpen(a, 'e0'), card = lgCard(a, LAT);
      const attr = [hist, card].map(h => controlsIn(h).filter(c => /img/i.test(c.cls) || Object.values(c.data).some(v => /img/i.test(v))).length);
      return { line: lgHistLine(hist, 'DB lateral raise'), note: lgNote(card), img: [/<img/i.test(hist), /<img/i.test(card)], attr };
    });
  ok('T-10-10: a hostile reason renders escaped inside <em> in Workout history and the Last time note, in no attribute, with no <img',
     !r.threw && r.line && r.line.includes(LG_EVIL_EM) && r.note && r.note.includes(LG_EVIL_EM)
       && JSON.stringify(r.img) === '[false,false]' && JSON.stringify(r.attr) === '[0,0]', r);
}
{
  const r = lgCase((a, LAT) => [lgReal(a, LAT), lgSess(a, 'm0', dayOff(-3), LAT, [[0, 0, true], [0, 0, true], [0, 0, true]], { skipped: 'true', reason: 'shoulder', endedAt: 2 })],
    (a, LAT) => {
      const stored = a.DB.sessions.find(s => s.id === 'm0').entries[LAT].skipped;
      const line = lgHistLine(lgOpen(a, 'm0'), 'DB lateral raise');
      const card = lgCard(a, LAT);
      return { stored, line, note: lgNote(card), skippedText: (lgLastTime(card) || '').includes('Skipped ') };
    });
  ok('T-10-11: a marker stored as the string "true" renders as an ordinary entry and gives no Last time note',
     !r.threw && r.stored === 'true' && r.line && r.line.includes('<em>skip</em>') && !r.line.includes(' — <span class="muted">skipped')
       && r.note === null && r.skippedText === false, r);
}
{
  const LONG = ('the left shoulder pinched on the way up so I stopped ').repeat(6).slice(0, 300);
  const r = lgCase((a, LAT) => [lgReal(a, LAT), lgSess(a, 'l0', dayOff(-3), LAT, [[25, 20], [0, 0, true], [0, 0, true]], { skipped: true, reason: LONG, endedAt: 2 })],
    (a, LAT) => ({ line: lgHistLine(lgOpen(a, 'l0'), 'DB lateral raise'), note: lgNote(lgCard(a, LAT)) }));
  const clipped = s => /nowrap|ellipsis|overflow/i.test(s || '');
  ok('D-15/D-17: a 300-character reason appears whole in the history line and the note, with nothing that clips it',
     !r.threw && LONG.length === 300 && r.line && r.line.includes('<em>' + LONG + '</em>') && r.note && r.note.includes('<em>' + LONG + '</em>')
       && !clipped(r.line) && !clipped(r.note), r.threw || { line: (r.line || '').length, note: (r.note || '').length });
}

/* Re-editing a finished workout keeps the skip (D-25, LOG-04). editSession carries the marker and its
   reason onto the draft entry, with no `_preSkip`, so Undo there takes the no-snapshot path. The skip is
   reached through the real path: one set done at the prefilled weight, then the header skip. */
{
  const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
  spyPushes(a);
  S.confettiBurst = () => {};   // 27.5×20 is a PR, and the harness canvas has no 2D context
  const r = {};
  const step = (k, fn) => { if(r.threw) return; try{ fn(); }catch(e){ r.threw = k + ': ' + (e && e.stack || e); } };
  const latNow = () => a.viewActive().split('<div class="ex-card">')[LAT + 1] || '';
  const sets = e => e.sets.map(x => ({ w: x.w, r: x.r, skipped: x.skipped, reason: x.reason }));
  step('setup', () => {
    lgRun(a, [lgSess(a, 'h0', dayOff(-7), LAT, [[25, 20], [25, 20], [25, 20]])]);
    S.startWorkout('PUSH 1');
    r.pre = a.DB.draft.entries[LAT].sets[0].w;
    a.setVal(LAT, 0, 'r', '20');
    S.prompt = () => 'shoulder';
    S.skipExercise(LAT);
    S.finishWorkout();
    r.rid = lgToday(a) && lgToday(a).id;
  });
  step('edit', () => {
    S.editSession(a.DB.sessions.findIndex(s => s.id === r.rid));
    const e = a.DB.draft.entries[LAT], card = latNow();
    r.edit = { skipped: e.skipped, reason: e.reason, snap: '_preSkip' in e, sets: JSON.stringify(sets(e)),
               note: card.includes('<strong>DB lateral raise</strong> · ' + S.fmtSet(r.pre, '20') + ' · rest skipped: <em>shoulder</em>'),
               undo: controlsIn(card).filter(c => c.data.action === 'unskipExercise').length };
    r.want = JSON.stringify([{ w: r.pre, r: '20', skipped: false, reason: '' }, { w: '', r: '', skipped: true, reason: '' }, { w: '', r: '', skipped: true, reason: '' }]);
  });
  ok('D-25: editSession carries the skip marker and reason onto the draft, with no _preSkip, and the card shows the skip note with Undo',
     !r.threw && r.pre !== '' && r.rid && r.edit.skipped === true && r.edit.reason === 'shoulder' && r.edit.snap === false
       && r.edit.sets === r.want && r.edit.note && r.edit.undo === 1, r);
  step('resave', () => {
    S.finishWorkout();
    const same = a.DB.sessions.filter(s => s.id === r.rid && !s.deletedAt), e = same.length === 1 ? same[0].entries[LAT] : null;
    r.resave = { rows: same.length, skipped: e && e.skipped, reason: e && e.reason, draft: a.DB.draft };
  });
  ok('D-25: re-saving without Undo keeps the marker on the same row id',
     !r.threw && r.resave.rows === 1 && r.resave.skipped === true && r.resave.reason === 'shoulder' && r.resave.draft == null, r.resave || r);
  step('undo', () => {
    S.editSession(a.DB.sessions.findIndex(s => s.id === r.rid));
    const ctrl = f2Find(a, f2At('unskipExercise', LAT));
    r.ctrl = !!ctrl;
    if(ctrl) fireListener(a, 'click', fakeEl(ctrl.data));
    const e = a.DB.draft.entries[LAT];
    r.undo = { keys: ['_preSkip', 'skipped', 'reason'].filter(k => k in e), sets: JSON.stringify(sets(e)) };
    r.wantUndo = JSON.stringify([{ w: r.pre, r: '20', skipped: false, reason: '' }, { w: r.pre, r: '', skipped: false, reason: '' }, { w: r.pre, r: '', skipped: false, reason: '' }]);
    S.finishWorkout();
    const same = a.DB.sessions.filter(s => s.id === r.rid && !s.deletedAt), saved = same.length === 1 ? same[0].entries[LAT] : null;
    r.saved = saved && { rows: same.length, marker: 'skipped' in saved, blankSets: saved.blankSets, sets: saved.sets.length };
  });
  ok('D-25/LOG-04: Undo on a re-edited skip takes the no-snapshot path, giving the sets back blank at the nearest weight',
     !r.threw && r.ctrl && r.undo.keys.length === 0 && r.undo.sets === r.wantUndo, r.undo || r);
  ok('D-25/LOG-04: re-saving after that Undo writes no marker, and the two empty sets count as blankSets 2',
     !r.threw && r.saved && r.saved.rows === 1 && r.saved.marker === false && r.saved.blankSets === 2 && r.saved.sets === 1, r.saved || r);
  a.DB.draft = null;
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    lgRun(a, [lgSess(a, 'o1', dayOff(-2), LAT, [[25, 20], [0, 0, true], [0, 0, true, 'elbow']], { skipped: true, reason: 'shoulder' })]);
    S.editSession(a.DB.sessions.findIndex(s => s.id === 'o1'));
    const before = a.DB.draft.entries[LAT].skipped;
    S.unskipExercise(LAT);
    const e = a.DB.draft.entries[LAT];
    return { before, sets: e.sets.map(x => [x.w, x.r, x.skipped, x.reason]), marker: 'skipped' in e };
  });
  ok('D-25: Undo on a re-edited skip keeps a set skipped with its own reason, and brings the others back',
     !r.threw && r.before === true && r.marker === false
       && JSON.stringify(r.sets) === JSON.stringify([['25', '20', false, ''], ['25', '', false, ''], ['', '', true, 'elbow']]), r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox;
    spyPushes(a);
    a.DB = populatedDB(a);
    S.editSession(a.DB.sessions.findIndex(s => s.id === 's1'));
    return { carried: a.DB.draft.entries.map((e, i) => ['skipped', 'reason'].filter(k => k in e).map(k => i + '.' + k)).flat() };
  });
  ok('D-25: editing a session with no marker puts no skipped or reason key on any draft entry',
     !r.threw && r.carried.length === 0, r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    lgRun(a, [lgSess(a, 'm1', dayOff(-2), LAT, [[25, 20], [0, 0, true], [0, 0, true]], { skipped: 'true', reason: 'shoulder' })]);
    const stored = a.DB.sessions[0].entries[LAT].skipped;
    S.editSession(0);
    const e = a.DB.draft.entries[LAT];
    return { stored, keys: ['skipped', 'reason'].filter(k => k in e) };
  });
  ok('T-10-11/D-25: a marker stored as the string "true" is not carried onto the draft by editSession',
     !r.threw && r.stored === 'true' && r.keys.length === 0, r);
}
/* WR-01 (D-05): editing the newest session, whose lateral raise was skipped, then tapping Undo. The skip
   note must not report the skip being edited. The positive control is the same history on a fresh card. */
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    lgRun(a, [lgReal(a, LAT), lgSess(a, 'w1', dayOff(-3), LAT, [[25, 20], [0, 0, true], [0, 0, true]], { skipped: true, reason: 'shoulder', endedAt: 2 })]);
    const fresh = lgNote(lgCard(a, LAT));
    a.DB.draft = null;
    S.editSession(a.DB.sessions.findIndex(s => s.id === 'w1'));
    S.unskipExercise(LAT);
    const card = a.viewActive().split('<div class="ex-card">')[LAT + 1] || '';
    return { fresh, edited: lgNote(card), lt: lgLastTime(card), shoulder: card.includes('shoulder') };
  });
  ok('WR-01/D-05: editing the newest skipped session and tapping Undo shows no skip note for that same session',
     !r.threw && r.fresh != null && r.fresh.includes('<em>shoulder</em>') && r.lt != null && r.edited === null && r.shoulder === false, r);
}
/* WR-03, cause 1: a deload skipped with nothing done is saved with deload false (D-22). Re-edited, Undo must
   give the deload back, so the sets Ian then fills in at the deload weight are saved as a deload, never as
   a lighter baseline. */
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    S.confettiBurst = () => {};   // the harness canvas has no 2D context
    lgRun(a, lgHist(a, LAT));
    S.startWorkout('PUSH 1');
    S.deloadExercise(LAT);
    S.prompt = () => '';
    S.skipExercise(LAT);
    S.finishWorkout();
    const id = lgToday(a).id, first = lgToday(a).entries[LAT].deload;
    S.editSession(a.DB.sessions.findIndex(s => s.id === id));
    S.unskipExercise(LAT);
    const draftDeload = a.DB.draft.entries[LAT].deload;
    [0, 1, 2].forEach(k => { a.setVal(LAT, k, 'w', '22.5'); a.setVal(LAT, k, 'r', '20'); });
    S.finishWorkout();
    const same = a.DB.sessions.filter(s => s.id === id && !s.deletedAt), e = same.length === 1 ? same[0].entries[LAT] : null;
    return { first, draftDeload, saved: e && { deload: e.deload, marks: ['skipped', 'reason', 'skipClearedDeload'].filter(k => k in e),
             exSkip: e.sets.filter(x => 'exSkip' in x).length, sets: e.sets.map(x => [x.w, x.r]) },
             last: S.lastRealEntry('PUSH 1', LAT, 'DB lateral raise') };
  });
  ok('WR-03/D-22: Undo on a re-edited deload skip with nothing done gives the deload back, and the filled sets save as a deload that never becomes the baseline',
     !r.threw && r.first === false && r.draftDeload === true && r.saved && r.saved.deload === true && r.saved.marks.length === 0
       && r.saved.exSkip === 0 && JSON.stringify(r.saved.sets) === '[["22.5","20"],["22.5","20"],["22.5","20"]]'
       && r.last && r.last.date === dayOff(-7), r.threw || r);
}
/* WR-03, cause 2: a set Ian skipped on its own with no reason, then the exercise skip for the rest. Re-edited,
   Undo brings back only the set the exercise skip marked; the single skip stays skipped. */
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox, LAT = lgLat(a);
    spyPushes(a);
    S.confettiBurst = () => {};   // the harness canvas has no 2D context
    lgRun(a, lgHist(a, LAT));
    S.startWorkout('PUSH 1');
    a.setVal(LAT, 0, 'r', '20');
    S.prompt = () => ''; S.skipSet(LAT, 1);
    S.prompt = () => 'shoulder'; S.skipExercise(LAT);
    S.finishWorkout();
    const id = lgToday(a).id;
    const stored = lgToday(a).entries[LAT].sets.map(x => x.exSkip === true);
    S.editSession(a.DB.sessions.findIndex(s => s.id === id));
    S.unskipExercise(LAT);
    const e = a.DB.draft.entries[LAT];
    const undone = e.sets.map(x => [x.r, x.skipped, 'exSkip' in x]);
    S.finishWorkout();
    const saved = a.DB.sessions.find(s => s.id === id && !s.deletedAt).entries[LAT];
    return { stored, undone, saved: { sets: saved.sets.map(x => [x.r, x.skipped]), blankSets: saved.blankSets, marker: 'skipped' in saved } };
  });
  ok('WR-03: Undo on a re-edited skip un-skips only the sets the exercise skip marked, keeping a reasonless single-set skip',
     !r.threw && JSON.stringify(r.stored) === '[false,false,true]'
       && JSON.stringify(r.undone) === '[["20",false,false],["",true,false],["",false,false]]'
       && JSON.stringify(r.saved.sets) === '[["20",false],["",true]]' && r.saved.blankSets === 1 && r.saved.marker === false, r);
}

/* LOG-01 and LOG-02 (plan 10-03): the Last time line opens the exercise's last sessions on the card, the
   panel links to its chart in Progress → Strength, and Back to workout lands on the Log tab at the spot
   Ian left, with nothing in the workout changed. The open panel and the return point are screen-only
   lets, read through the harness getters. A scroll recorder replaces the sandbox's scrollTo, which
   window.scrollTo resolves to at call time. */
const lgScroll = a => { const sc = []; a.__sandbox.scrollTo = (x, y) => { sc.push([x, y]); }; return sc; };
const lgLatCard = (a, LAT) => f2AppHtml(a).split('<div class="ex-card">')[LAT + 1] || '';
/* Tracer (LOG-01, LOG-02, D-01, D-06, D-19, D-20, D-21): one round trip that leaves the workout untouched.
   Each step is its own check, so a red names the step that broke. */
{
  const a = loadApp(APP_PATH), S = a.__sandbox, spy = spyPushes(a), LAT = lgLat(a);
  const sc = lgScroll(a), r = {};
  const step = (k, fn) => { if(r.threw) return; try{ fn(); }catch(e){ r.threw = k + ': ' + (e && e.stack || e); } };
  const card = () => lgLatCard(a, LAT);
  const same = () => canon(a.DB.draft) === r.before && JSON.stringify(a.__stored()) === r.blob
    && a.DB.updatedAt === r.u && spy.n === r.n;
  step('setup', () => {
    lgRun(a, [
      lgSess(a, 'h1', dayOff(-9), LAT, [[22.5, 20], [22.5, 19], [22.5, 18]]),
      lgSess(a, 'h3', dayOff(-5), 0, [[20, 15], [20, 15]], { workout: 'PULL 1' }),
      lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20], [25, 20], [25, 18]]),
    ]);
    S.startWorkout('PUSH 1');
    r.before = canon(a.DB.draft); r.blob = JSON.stringify(a.__stored()); r.u = a.DB.updatedAt; r.n = spy.n;
    S.scrollY = 640;
  });
  step('a', () => {
    const ctl = f2Find(a, f2At('toggleExHist', LAT));
    r.a = { tag: ctl && ctl.tag, closed: card().includes('aria-expanded="false"'), panel: card().includes('class="exh"') };
    r.ctl = ctl;
  });
  ok('LOG-01 tracer (a): the Last time line is a closed toggleExHist button and no panel shows',
     !r.threw && r.a && r.a.tag === 'button' && r.a.closed && !r.a.panel, r.threw || r.a);
  step('b', () => {
    if(r.ctl) fireListener(a, 'click', fakeEl(r.ctl.data));
    const c = card(), rows = c.split('class="exh-row"').slice(1);
    r.b = { open: c.includes('aria-expanded="true"'), panels: c.split('<div class="exh">').length - 1,
            label: c.includes('Last 3 sessions · any workout'), rows: rows.length,
            dates: rows.map(x => [dayOff(-2), dayOff(-5), dayOff(-9)].findIndex(d => x.includes('<span class="exh-date">' + a.fmtDate(d) + '</span>'))),
            pull: rows.length === 3 && rows[1].includes('>PULL 1</span>'),
            slot: a.openExHist === LAT, tab: a.TAB, sub: a.subState.train, same: same() };
  });
  ok('LOG-01/D-01/D-06 tracer (b): tapping the line opens the panel with 3 rows from any workout, newest first, and writes nothing',
     !r.threw && r.b && r.b.open && r.b.panels === 1 && r.b.label && r.b.rows === 3
       && JSON.stringify(r.b.dates) === '[0,1,2]' && r.b.pull && r.b.slot
       && r.b.tab === 'train' && r.b.sub === 'log' && r.b.same, r.threw || r.b);
  step('c', () => {
    const link = f2Find(a, f2At('openExChart', LAT));
    r.key = a.exKey(a.DB.draft.entries[LAT]);
    if(link) fireListener(a, 'click', fakeEl(link.data));
    const html = f2AppHtml(a), back = f2Find(a, f2At('backToWorkout'));
    r.c = { tag: link && link.tag, tab: a.TAB, sub: a.subState.train,
            selected: html.includes('<option value="' + a.esc(r.key) + '" selected>'),
            back: !!back && back.tag === 'button', scroll: sc[sc.length - 1], ret: canon(a.logReturn) === canon({ y: 640 }) };
    r.back = back;
  });
  ok('LOG-02/D-19/D-20 tracer (c): Full chart in Strength opens the exercise in Strength with Back to workout, and records the scroll',
     !r.threw && r.c && r.c.tag === 'button' && r.c.tab === 'train' && r.c.sub === 'progress' && r.c.selected
       && r.c.back && JSON.stringify(r.c.scroll) === '[0,0]' && r.c.ret, r.threw || r.c);
  step('d', () => {
    if(r.back) fireListener(a, 'click', fakeEl(r.back.data));
    const c = card();
    r.d = { tab: a.TAB, sub: a.subState.train, scroll: sc[sc.length - 1], ret: a.logReturn,
            open: c.includes('aria-expanded="true"') && c.includes('class="exh"'), same: same() };
  });
  ok('LOG-02/D-21 tracer (d): Back to workout lands on Log at the recorded scroll, the panel still open, the workout untouched',
     !r.threw && r.d && r.d.tab === 'train' && r.d.sub === 'log' && JSON.stringify(r.d.scroll) === '[0,640]'
       && r.d.ret === null && r.d.open && r.d.same, r.threw || r.d);
  a.DB.draft = null;
}

/* The history panel's rows and the toggle, rule by rule (LOG-01, D-01 to D-07, D-24). Each case is a fresh
   instance holding only the sessions it lists, in stored order, with a PUSH 1 draft started over them.
   lgRows cuts the open panel's rows out of a card; a row holds spans only, never a <div>. */
const lgRows = card => [...String(card).matchAll(/<div class="exh-row"[^>]*>([\s\S]*?)<\/div>/g)].map(m => m[1]);
const lgPanelCard = (a, i) => { a.__sandbox.toggleExHist(i); return a.viewActive().split('<div class="ex-card">')[i + 1] || ''; };
const lgRowHead = (a, date, wk) => '<span class="exh-date">' + a.esc(a.fmtDate(date)) + '</span> · <span class="muted" style="font-size:12px">' + a.esc(wk) + '</span> — ';
const lgPanelCase = (list, fn) => lgCase(list, (a, LAT) => { a.__sandbox.startWorkout('PUSH 1'); return fn(a, LAT); });
const LG_DELOAD = '<span class="muted" style="font-size:12px"> ↓ deload</span>';
const LG_MEMO = String.fromCodePoint(0x1F4DD);
{
  const D = [-14, -12, -10, -8, -6, -4, -2];
  const r = lgPanelCase((a, LAT) => D.map((d, k) => lgSess(a, 'o' + (k + 1), dayOff(d), LAT, [[20 + k, 20]])), (a, LAT) => {
    const card = lgPanelCard(a, LAT), rows = lgRows(card);
    return { label: card.includes('<div class="exh-label">Last 5 sessions · any workout</div>'), n: rows.length,
             order: rows.map(x => D.findIndex(d => x.startsWith(lgRowHead(a, dayOff(d), 'PUSH 1')))),
             ids: a.__sandbox.exerciseRecent(a.exKey('DB lateral raise'), 5).map(x => x.s.id) };
  });
  ok('D-01: seven sessions give exactly 5 rows, newest first, under "Last 5 sessions · any workout"',
     !r.threw && r.label && r.n === 5 && JSON.stringify(r.order) === '[6,5,4,3,2]', r);
  ok('D-01: exerciseRecent returns the same five sessions in the same order',
     !r.threw && JSON.stringify(r.ids) === JSON.stringify(['o7', 'o6', 'o5', 'o4', 'o3']), r);
}
{
  const r = lgPanelCase((a, LAT) => [lgSess(a, 't1', dayOff(-3), LAT, [[20, 20]], { endedAt: 1 }), lgSess(a, 't2', dayOff(-3), LAT, [[22.5, 20]], { endedAt: 2 })],
    (a, LAT) => ({ ids: a.__sandbox.exerciseRecent(a.exKey('DB lateral raise'), 5).map(x => x.s.id),
                   rows: lgRows(lgPanelCard(a, LAT)), w: a.__sandbox.fmtSet('22.5', '20') }));
  ok('D-01: two sessions on one date list the later-ended one first',
     !r.threw && JSON.stringify(r.ids) === '["t2","t1"]' && r.rows.length === 2 && r.rows[0].includes(r.w), r);
}
{
  const ALIAS = '  db LATERAL   Raise ';
  const r = lgPanelCase((a, LAT) => [lgSess(a, 'p1', dayOff(-6), 0, [[20, 15]], { workout: 'PULL 1' }),
                                lgSess(a, 'al', dayOff(-4), LAT, [[22.5, 20]], { name: ALIAS }),
                                lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20]])], (a, LAT) => {
    const rows = lgRows(lgPanelCard(a, LAT));
    return { same: a.exKey(ALIAS) === a.exKey(a.DB.draft.entries[LAT]), n: rows.length,
             pull: rows.length === 3 && rows[2].startsWith(lgRowHead(a, dayOff(-6), 'PULL 1')),
             alias: rows.length === 3 && rows[1].startsWith(lgRowHead(a, dayOff(-4), 'PUSH 1')) };
  });
  ok('D-01: a PULL 1 session holding the exercise gives a row labelled PULL 1, and an alias spelling of the same exKey counts',
     !r.threw && r.same && r.n === 3 && r.pull && r.alias, r);
}
{
  const r = lgPanelCase((a, LAT) => [lgSess(a, 'lw', dayOff(-5), LAT, [[20, 20]], { name: 'Lean-away lateral raise' }),
                                lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20]])], (a, LAT) => {
    const before = lgRows(lgPanelCard(a, LAT)).length;
    const merged = a.exMerge(a.exEnsure('Lean-away lateral raise'), a.exEnsure('DB lateral raise'));
    a.render();
    const after = lgRows(a.viewActive().split('<div class="ex-card">')[LAT + 1] || '');
    return { before, merged, after: after.length, lw: after.length === 2 && after[1].startsWith(lgRowHead(a, dayOff(-5), 'PUSH 1')) };
  });
  ok('D-01/PROG-04: an exercise folded in by exMerge gives rows only after the merge',
     !r.threw && r.before === 1 && r.merged === true && r.after === 2 && r.lw, r);
}
{
  /* D-02/D-03 markers. The oldest session is the heaviest, so no later set takes the trophy. */
  const r = lgPanelCase((a, LAT) => [
    lgSess(a, 'd', dayOff(-10), LAT, [[30, 20], [30, 20]], { deload: true }),
    lgSess(a, 'k1', dayOff(-8), LAT, [[0, 0, true], [0, 0, true]], { skipped: true, reason: 'shoulder' }),
    lgSess(a, 'k2', dayOff(-6), LAT, [[25, 20], [0, 0, true]], { skipped: true, reason: 'shoulder' }),
    lgSess(a, 's1', dayOff(-4), LAT, [[25, 20], [0, 0, true, 'elbow'], [0, 0, true]]),
    lgSess(a, 'b', dayOff(-2), LAT, [], { blankSets: 3 }),
  ], (a, LAT) => ({ rows: lgRows(lgPanelCard(a, LAT)), set: a.__sandbox.fmtSet('25', '20'),
                    h: [-2, -4, -6, -8].map(d => lgRowHead(a, dayOff(d), 'PUSH 1')) }));
  const R = r.rows || [], h = r.h || [];
  ok('D-02/D-03: a deload entry\'s row ends its sets with the muted ↓ deload marker',
     !r.threw && R.length === 5 && R[4].endsWith(LG_DELOAD), r);
  ok('D-02: an all-skipped entry with a reason reads "— skipped: <em>shoulder</em>"',
     !r.threw && R[3] === h[3] + 'skipped: <em>shoulder</em>', r);
  ok('D-02: one done set then the marker reads the set, then "· rest skipped: <em>shoulder</em>"',
     !r.threw && R[2] === h[2] + r.set + ' · rest skipped: <em>shoulder</em>', r);
  ok('D-02: a single skipped set reads <em>skip: elbow</em> in its place, and one with no reason <em>skip</em>',
     !r.threw && R[1] === h[1] + r.set + ', <em>skip: elbow</em>, <em>skip</em>', r);
  ok('D-02: an entry with blank sets only reads "— no sets logged"',
     !r.threw && R[0] === h[0] + 'no sets logged', r);
}
{
  const r = lgPanelCase((a, LAT) => [lgSess(a, 'p1', dayOff(-4), LAT, [[20, 20]]),
                                lgSess(a, 'p2', dayOff(-2), LAT, [[25, 20], [22.5, 20]], { note: 'felt heavy' })], (a, LAT) => {
    const S = a.__sandbox, idx = a.prSetIndex(), byId = id => a.DB.sessions.find(s => s.id === id);
    const p1 = byId('p1'), p2 = byId('p2');
    const pr = [idx.isPR(p2, p2.entries[LAT], 0), idx.isPR(p2, p2.entries[LAT], 1), idx.isPR(p1, p1.entries[LAT], 0)];
    const t = (w, rp, on) => S.fmtSet(w, rp) + (on ? ' ' + LG_TROPHY : '');
    return { pr, rows: lgRows(lgPanelCard(a, LAT)),
             want: [lgRowHead(a, dayOff(-2), 'PUSH 1') + t('25', '20', pr[0]) + ', ' + t('22.5', '20', pr[1])
                      + '<span class="exh-note">' + LG_MEMO + ' felt heavy</span>',
                    lgRowHead(a, dayOff(-4), 'PUSH 1') + t('20', '20', pr[2])] };
  });
  ok('D-02: a set prSetIndex marks carries the trophy, a set it does not mark has none, and the note sits on its own line',
     !r.threw && JSON.stringify(r.pr) === '[true,false,true]' && JSON.stringify(r.rows) === JSON.stringify(r.want), r);
}
{
  const r = lgPanelCase((a, LAT) => {
    const del = lgSess(a, 'gone', dayOff(-5), LAT, [[40, 20]]); del.deletedAt = 1;
    const day = lgSess(a, 'sday', dayOff(-3), LAT, [[45, 20]]); day.skipped = true; day.reason = 'sick';
    return [lgSess(a, 'h1', dayOff(-9), LAT, [[20, 20]]), del, day, lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20]])];
  }, (a, LAT) => {
    const raw = a.DB.sessions.filter(s => (s.entries[LAT].sets || []).length).map(s => s.id);
    const rows = lgRows(lgPanelCard(a, LAT));
    return { raw, n: rows.length, dates: rows.map(x => [-2, -3, -5, -9].findIndex(d => x.startsWith(lgRowHead(a, dayOff(d), 'PUSH 1')))) };
  });
  ok('D-04: a soft-deleted session and a skipped day that carries the exercise give no row',
     !r.threw && JSON.stringify(r.raw) === '["h1","gone","sday","h2"]' && r.n === 2 && JSON.stringify(r.dates) === '[0,3]', r);
}
{
  const r = lgCase((a, LAT) => [lgSess(a, 'h1', dayOff(-9), LAT, [[20, 20]]), lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20]])], (a, LAT) => {
    a.__sandbox.editSession(a.DB.sessions.findIndex(s => s.id === 'h2'));
    const card = lgPanelCard(a, LAT), rows = lgRows(card);
    return { edit: a.DB.draft && a.DB.draft.editRef, label: card.includes('<div class="exh-label">Last session · any workout</div>'),
             n: rows.length, h1: rows.length === 1 && rows[0].startsWith(lgRowHead(a, dayOff(-9), 'PUSH 1')) };
  });
  ok('D-05: the session being edited is left out, and one row reads "Last session · any workout"',
     !r.threw && r.edit === 'h2' && r.label && r.n === 1 && r.h1, r);
}
{
  const r = lgCase((a, LAT) => [lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20]])], (a, LAT) => {
    a.__sandbox.editSession(0);
    const card = lgPanelCard(a, LAT);
    return { label: card.includes('exh-label'),
             empty: card.includes('<div class="exh-row" style="border-top:0">No other sessions of this exercise yet.</div>'),
             link: controlsIn(card).filter(c => c.data.action === 'openExChart' && c.tag === 'button').length };
  });
  ok('D-05: editing the one session that holds the exercise shows no label, the empty copy, and the chart link',
     !r.threw && !r.label && r.empty && r.link === 1, r);
}
{
  /* D-06: one panel at a time, and no tap writes. Slot 0 and the lateral raise both have history. */
  const r = lgPanelCase((a, LAT) => [lgSess(a, 's0', dayOff(-3), 0, [[100, 8]], { name: a.PROGRAM['PUSH 1'].slots[0].examples[0] }),
                                lgSess(a, 'l0', dayOff(-2), LAT, [[25, 20]])], (a, LAT) => {
    const spy = spyPushes(a);
    const base = { blob: JSON.stringify(a.__stored()), d: canon(a.DB.draft), u: a.DB.updatedAt, n: spy.n };
    const same = () => JSON.stringify(a.__stored()) === base.blob && canon(a.DB.draft) === base.d
      && a.DB.updatedAt === base.u && spy.n === base.n && a.TAB === 'train' && a.subState.train === 'log';
    const tap = i => { const c = f2Find(a, f2At('toggleExHist', i)); if(c) fireListener(a, 'click', fakeEl(c.data)); return !!c; };
    const out = { lat: LAT };
    out.t1 = tap(0); out.s1 = same();
    out.t2 = tap(LAT); out.s2 = same();
    const v = a.viewActive(), c0 = v.split('<div class="ex-card">')[1] || '';
    out.trues = v.split('aria-expanded="true"').length - 1;
    out.a = { closed: c0.includes('aria-expanded="false"'), panel: c0.includes('class="exh"') };
    out.t3 = tap(LAT); out.s3 = same();
    out.zero = a.viewActive().split('aria-expanded="true"').length - 1;
    return out;
  });
  ok('D-06: opening a second card\'s panel closes the first, so exactly one aria-expanded="true" renders',
     !r.threw && r.lat !== 0 && r.t1 && r.t2 && r.trues === 1 && r.a.closed && !r.a.panel, r);
  ok('D-06: tapping the open line again leaves no panel open',
     !r.threw && r.t3 && r.zero === 0, r);
  ok('D-06/LOG-01: no tap writes the stored blob, the draft or updatedAt, pushes, or leaves Train → Log',
     !r.threw && r.s1 && r.s2 && r.s3, r);
}
{
  const r = lgPanelCase((a, LAT) => [lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20]])], (a, LAT) => {
    const path = nm => (new RegExp("'" + nm + "':'(<path d=\"[^\"]*\")").exec(a.__src) || [])[1] || null;
    const cue = card => { const k = card.indexOf('<span class="muted" style="font-size:12px;margin-left:4px">'); return k < 0 ? '' : card.slice(k, card.indexOf('</span>', k)); };
    const closed = cue(a.viewActive().split('<div class="ex-card">')[LAT + 1] || ''), open = cue(lgPanelCard(a, LAT));
    const up = path('caret-up'), down = path('caret-down');
    return { up: !!up, down: !!down, closed: [closed.includes(down), closed.includes(up)], open: [open.includes(up), open.includes(down)] };
  });
  ok('D-06: the closed line\'s cue is the caret-down icon and the open line\'s is caret-up',
     !r.threw && r.up && r.down && JSON.stringify(r.closed) === '[true,false]' && JSON.stringify(r.open) === '[true,false]', r);
}
{
  /* D-07/D-24: no real history means no control and no panel, even when openExHist names the slot. */
  const plain = (a, i) => {
    const card = lgLatCard(a, i), ctl = f2Find(a, f2At('toggleExHist', i));
    a.__sandbox.toggleExHist(i);
    return { div: card.includes('<div class="lasttime">'), copy: card.includes('No previous data — set your baseline.'),
             ctl: !!ctl, panel: lgLatCard(a, i).includes('class="exh"') };
  };
  const isPlain = x => x && x.div && x.copy && !x.ctl && !x.panel;
  const ex0 = (a, LAT) => a.PROGRAM['PUSH 1'].slots[LAT].examples[0];
  const r0 = lgPanelCase((a, LAT) => [lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20]])], a => plain(a, 0));
  ok('D-07: a slot with no history keeps the plain "No previous data" line, has no toggleExHist control, and a direct toggle opens no panel',
     !r0.threw && isPlain(r0), r0);
  const rs = lgPanelCase((a, LAT) => [lgSess(a, 'k', dayOff(-3), LAT, [[0, 0, true], [0, 0, true]], { name: ex0(a, LAT), skipped: true, reason: 'x' })],
    (a, LAT) => Object.assign(plain(a, LAT), { name: a.DB.draft.entries[LAT].name === ex0(a, LAT) }));
  ok('D-24: a slot whose only history is one all-skipped attempt is not tappable and opens no panel',
     !rs.threw && rs.name && isPlain(rs), rs);
  const rd = lgPanelCase((a, LAT) => [lgSess(a, 'd', dayOff(-3), LAT, [[20, 20]], { name: ex0(a, LAT), deload: true })],
    (a, LAT) => Object.assign(plain(a, LAT), { name: a.DB.draft.entries[LAT].name === ex0(a, LAT) }));
  ok('D-24: a slot whose only history is one deloaded attempt is not tappable and opens no panel',
     !rd.threw && rd.name && isPlain(rd), rd);
  const rp = lgPanelCase((a, LAT) => [lgSess(a, 'x1', dayOff(-3), 0, [[15, 15]], { workout: 'PULL 1', name: ex0(a, LAT) })], (a, LAT) => {
    const ctl = f2Find(a, f2At('toggleExHist', LAT));
    if(ctl) fireListener(a, 'click', fakeEl(ctl.data));
    const rows = lgRows(lgLatCard(a, LAT));
    return { tag: ctl && ctl.tag, n: rows.length, pull: rows.length === 1 && rows[0].startsWith(lgRowHead(a, dayOff(-3), 'PULL 1')) };
  });
  ok('D-07: history found only in PULL 1 makes the PUSH 1 line a toggleExHist button, and its panel lists the PULL 1 row',
     !rp.threw && rp.tag === 'button' && rp.n === 1 && rp.pull, rp);
}
{
  const r = lgPanelCase((a, LAT) => [lgSess(a, 'h2', dayOff(-4), LAT, [[25, 20]]),
                                lgSess(a, 'o1', dayOff(-2), 0, [[60, 10]], { workout: 'PULL 1', name: a.PROGRAM['PULL 1'].slots[0].examples[0] })], (a, LAT) => {
    a.__sandbox.toggleExHist(LAT);
    a.DB.draft.entries[LAT].name = a.PROGRAM['PULL 1'].slots[0].examples[0]; a.render();
    const c1 = lgLatCard(a, LAT), rows = lgRows(c1);
    const other = { panel: c1.includes('class="exh"'), n: rows.length, pull: rows.length === 1 && rows[0].startsWith(lgRowHead(a, dayOff(-2), 'PULL 1')),
                    ctl: !!f2Find(a, f2At('toggleExHist', LAT)) };
    a.DB.draft.entries[LAT].name = 'Never logged zz lift'; a.render();
    const c2 = lgLatCard(a, LAT);
    return { other, none: { panel: c2.includes('class="exh"'), ctl: !!f2Find(a, f2At('toggleExHist', LAT)) } };
  });
  ok('LOG-01: the panel follows the slot, showing a swapped-in exercise\'s rows, and nothing for one never logged',
     !r.threw && r.other.panel && r.other.n === 1 && r.other.pull && r.other.ctl && !r.none.panel && !r.none.ctl, r);
}
{
  const r = lgPanelCase((a, LAT) => [lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20]])], (a, LAT) => {
    const S = a.__sandbox, fire = (act, i) => { const c = f2Find(a, f2At(act, i)); if(c) fireListener(a, 'click', fakeEl(c.data)); return !!c; };
    const view = () => { const c = lgLatCard(a, LAT); return { panel: c.includes('class="exh"'), open: c.includes('aria-expanded="true"'), slot: a.openExHist }; };
    S.toggleExHist(LAT);
    S.prompt = () => 'x';
    const sk = fire('skipExercise', LAT), skipped = view();
    const un = fire('unskipExercise', LAT), back = view();
    S.toggleExCollapse(LAT);
    const collapsed = view();
    const ex = fire('toggleExCollapse', LAT), expanded = view();
    return { sk, un, ex, skipped, back, collapsed, expanded };
  });
  ok('LOG-01: a skipped card shows no panel and keeps openExHist, and Undo brings the panel back open',
     !r.threw && r.sk && r.un && !r.skipped.panel && r.skipped.slot === r.back.slot && r.back.panel && r.back.open, r);
  ok('LOG-01: a collapsed card shows no panel and keeps openExHist, and expanding it brings the panel back open',
     !r.threw && r.ex && !r.collapsed.panel && r.collapsed.slot !== -1 && r.expanded.panel && r.expanded.open, r);
}
{
  const r = lgPanelCase((a, LAT) => [lgSess(a, 'h1', dayOff(-4), LAT, [[22.5, 20]], { workout: 'PULL 1' }), lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20]])], (a, LAT) => {
    const closed = a.viewActive().split('<div class="ex-card">').length;
    const card = lgPanelCard(a, LAT);
    return { closed, open: a.viewActive().split('<div class="ex-card">').length, panel: card.includes('class="exh"'),
             pin: /Last time \([^)]*\):/.test(card), text: card.includes('Last time (') };
  });
  ok('LOG-01: an open panel holds no card opener, so every card splits where it did, and the Last time pins still match',
     !r.threw && r.panel && r.open === r.closed && r.pin && r.text, r);
}
{
  const r = lgPanelCase((a, LAT) => {
    const w = lgSess(a, 'e4', dayOff(-2), LAT, [[25, 20]]); w.workout = EVIL;
    return [lgSess(a, 'e1', dayOff(-8), LAT, [[25, 20]], { note: EVIL }),
            lgSess(a, 'e2', dayOff(-6), LAT, [[25, 20], [0, 0, true, EVIL]]),
            lgSess(a, 'e3', dayOff(-4), LAT, [[25, 20], [0, 0, true]], { skipped: true, reason: EVIL }), w];
  }, (a, LAT) => {
    const card = lgPanelCard(a, LAT), rows = lgRows(card), E = a.esc(EVIL);
    return { n: rows.length, esc: card.includes('&quot;&gt;&lt;img'), img: card.includes('<img'),
             attr: JSON.stringify(controlsIn(card)).includes('img'),
             fields: [rows.some(x => x.includes('<span class="muted" style="font-size:12px">' + E + '</span>')),
                      rows.some(x => x.includes('<em>skip: ' + E + '</em>')),
                      rows.some(x => x.includes('rest skipped: <em>' + E + '</em>')),
                      rows.some(x => x.includes('<span class="exh-note">' + LG_MEMO + ' ' + E + '</span>'))] };
  });
  ok('T-10-20/LOG-01: a hostile workout label, note, set reason and skip reason render as escaped text in the panel, never as markup or in an attribute',
     !r.threw && r.n === 4 && r.esc && !r.img && !r.attr && JSON.stringify(r.fields) === '[true,true,true,true]', r);
}
{
  const LONG = 'Felt heavy & slow on the last set, shoulder fine. '.repeat(7).slice(0, 300);
  const r = lgPanelCase((a, LAT) => {
    const key = Object.keys(a.PROGRAM).find(k => k.includes('&'));
    const s = lgSess(a, 'lg2', dayOff(-2), LAT, [[25, 20]]); s.workout = key;
    return [lgSess(a, 'lg1', dayOff(-4), LAT, [[25, 20]], { note: LONG }), s];
  }, (a, LAT) => {
    const key = Object.keys(a.PROGRAM).find(k => k.includes('&')), card = lgPanelCard(a, LAT);
    return { key, len: LONG.length, label: card.includes('<span class="muted" style="font-size:12px">' + a.esc(key) + '</span>'),
             note: card.includes('<span class="exh-note">' + LG_MEMO + ' ' + a.esc(LONG) + '</span>') };
  });
  ok('LOG-01: a long workout label with & and a 300-character note render whole in the panel',
     !r.threw && !!r.key && r.len === 300 && r.label && r.note, r);
}

/* The chart link and the way back, rule by rule (LOG-02, D-19, D-20, D-21). lgTrip starts from the tracer's
   fixture on Train → Log with a PUSH 1 draft, the page scrolled to 640 and a scroll recorder in place. */
const lgFire = (a, pred) => { const c = f2Find(a, pred); if(c) fireListener(a, 'click', fakeEl(c.data)); return c; };
const lgLast = sc => JSON.stringify(sc[sc.length - 1] || null);
const lgTrip = fn => lgTry(() => {
  const a = loadApp(APP_PATH), S = a.__sandbox, spy = spyPushes(a), LAT = lgLat(a);
  S.confettiBurst = () => {};   // the harness canvas has no 2D context
  lgRun(a, [
    lgSess(a, 'h1', dayOff(-9), LAT, [[22.5, 20], [22.5, 19], [22.5, 18]]),
    lgSess(a, 'h3', dayOff(-5), 0, [[20, 15], [20, 15]], { workout: 'PULL 1' }),
    lgSess(a, 'h2', dayOff(-2), LAT, [[25, 20], [25, 20], [25, 18]]),
  ]);
  S.startWorkout('PUSH 1');
  S.scrollY = 640;
  const sc = lgScroll(a);
  return fn(a, LAT, sc, spy);
});
{
  const r = lgCase((a, LAT) => [lgSess(a, 'bw', dayOff(-3), LAT, [[0, 12], [0, 10]], { name: 'Hanging knee raise' })], (a, LAT) => {
    a.__sandbox.startWorkout('PUSH 1');
    a.__sandbox.toggleExHist(LAT);
    const link = lgFire(a, f2At('openExChart', LAT));
    const html = f2AppHtml(a), open = '<option value="' + a.esc(a.exKey('Hanging knee raise')) + '" selected>';
    const k = html.indexOf(open), opt = k < 0 ? '' : html.slice(k, html.indexOf('</option>', k) + '</option>'.length);
    return { link: !!link, name: a.DB.draft.entries[LAT].name, opt };
  });
  ok('D-19: a bodyweight-only exercise opens Strength with its "(reps)" option selected',
     !r.threw && r.link && r.name === 'Hanging knee raise' && r.opt.endsWith(' (reps)</option>'), r);
}
{
  const r = lgTry(() => {
    const a = loadApp(APP_PATH), S = a.__sandbox;
    spyPushes(a);
    lgRun(a, []);
    S.startWorkout('PUSH 1');
    S.openExerciseChart(0);
    const html = f2AppHtml(a);
    return { sub: a.subState.train, empty: html.includes('Log a few workouts'), broke: html.includes('Something broke on this screen'),
             back: !!f2Find(a, f2At('backToWorkout')) };
  });
  ok('D-19: with nothing to chart, the link opens Strength\'s "Log a few workouts" state with Back to workout, and nothing throws',
     !r.threw && r.sub === 'progress' && r.empty && !r.broke && r.back, r);
}
{
  const r = lgTrip((a, LAT) => {
    a.go('today');
    const before = { tab: a.TAB, ret: a.logReturn };
    a.DB.draft = null;
    let threw = null;
    try{ a.__sandbox.openExerciseChart(LAT); }catch(e){ threw = String(e); }
    return { threw2: threw, before, after: { tab: a.TAB, ret: a.logReturn } };
  });
  ok('D-19: with no workout open, the link does nothing: no throw, same screen, no return point',
     !r.threw && r.threw2 === null && r.before.tab === 'today' && r.after.tab === 'today' && r.before.ret === null && r.after.ret === null, r);
}
{
  const r = lgTrip((a, LAT) => {
    const S = a.__sandbox, has = () => !!f2Find(a, f2At('backToWorkout'));
    a.setSub('progress'); S.progSubTab('strength');
    const direct = has();
    S.toggleExHist(LAT);
    a.setSub('log');
    lgFire(a, f2At('openExChart', LAT));
    const ctls = controlsIn(f2AppHtml(a)), firstAfterSeg = ctls.find(c => c.data.action !== 'setSub');
    const first = firstAfterSeg ? { action: firstAfterSeg.data.action, tag: firstAfterSeg.tag } : null;
    const others = ['body', 'volume', 'cardio', 'pet'].map(t => { S.progSubTab(t); return has(); });
    S.progSubTab('strength');
    const again = has();
    a.DB.draft = null; a.render();
    return { direct, first, others, again, noDraft: has() };
  });
  ok('D-20: Strength reached without the link shows no Back to workout',
     !r.threw && r.direct === false, r);
  ok('D-20: after the link, Back to workout is a button and the first control after the section switcher',
     !r.threw && r.first && r.first.action === 'backToWorkout' && r.first.tag === 'button', r);
  ok('D-20: Weight, Volume, Cardio and the pet tab show no Back to workout, Strength shows it again, and no draft means none',
     !r.threw && JSON.stringify(r.others) === '[false,false,false,false]' && r.again === true && r.noDraft === false, r);
}
{
  const r = lgTrip((a, LAT, sc, spy) => {
    const S = a.__sandbox;
    const base = { blob: JSON.stringify(a.__stored()), d: canon(a.DB.draft), u: a.DB.updatedAt, n: spy.n };
    S.toggleExCollapse(0);
    S.toggleExHist(LAT);
    lgFire(a, f2At('openExChart', LAT));
    const sw = lgFire(a, c => c.data.action === 'setSub' && c.data.sub === 'log');
    const html = f2AppHtml(a), cards = html.split('<div class="ex-card">');
    return { sw: !!sw, sub: a.subState.train, scroll: lgLast(sc), ret: a.logReturn,
             open: (cards[LAT + 1] || '').includes('aria-expanded="true"'), collapsed: (cards[1] || '').includes('▾ expand'),
             same: JSON.stringify(a.__stored()) === base.blob && canon(a.DB.draft) === base.d && a.DB.updatedAt === base.u && spy.n === base.n };
  });
  ok('D-21/LOG-02: Train → Log through the section switcher after the link lands at the recorded scroll, the panel open, collapsed cards collapsed, nothing written',
     !r.threw && r.sw && r.sub === 'log' && r.scroll === '[0,640]' && r.ret === null && r.open && r.collapsed && r.same, r);
}
{
  const r = lgTrip((a, LAT, sc) => {
    a.__sandbox.toggleExHist(LAT);
    lgFire(a, f2At('openExChart', LAT));
    a.go('today');
    const today = { scroll: lgLast(sc), kept: canon(a.logReturn) === canon({ y: 640 }) };
    const resume = lgFire(a, c => c.data.action === 'goSub' && c.data.tab === 'train' && c.data.sub === 'log');
    return { today, resume: !!resume, sub: a.subState.train, scroll: lgLast(sc), ret: a.logReturn };
  });
  ok('D-21: Today keeps the return point and lands at the top, and its Resume button lands on Log at the recorded scroll',
     !r.threw && r.today.scroll === '[0,0]' && r.today.kept && r.resume && r.sub === 'log' && r.scroll === '[0,640]' && r.ret === null, r);
}
{
  const r = lgTrip((a, LAT, sc) => {
    a.__sandbox.toggleExHist(LAT);
    lgFire(a, f2At('openExChart', LAT));
    a.go('train');
    return { tab: a.TAB, sub: a.subState.train, scroll: lgLast(sc), kept: canon(a.logReturn) === canon({ y: 640 }) };
  });
  ok('D-21: the Train tab button after the link stays on Progress, lands at the top, and keeps the return point',
     !r.threw && r.tab === 'train' && r.sub === 'progress' && r.scroll === '[0,0]' && r.kept, r);
}
{
  const r = lgTrip((a, LAT, sc) => {
    a.__sandbox.toggleExHist(LAT);
    lgFire(a, f2At('openExChart', LAT));
    lgFire(a, f2At('backToWorkout'));
    const first = { scroll: lgLast(sc), ret: a.logReturn };
    a.setSub('history'); a.setSub('log');
    return { first, scroll: lgLast(sc), ret: a.logReturn };
  });
  ok('D-21: the return point is used once, and the next arrival at Log lands at the top',
     !r.threw && r.first.scroll === '[0,640]' && r.first.ret === null && r.scroll === '[0,0]' && r.ret === null, r);
}
{
  const r = lgTrip((a, LAT) => {
    delete a.__sandbox.scrollY;
    a.__sandbox.toggleExHist(LAT);
    let threw = null;
    try{ lgFire(a, f2At('openExChart', LAT)); }catch(e){ threw = String(e); }
    return { threw2: threw, ret: canon(a.logReturn) === canon({ y: 0 }), sub: a.subState.train };
  });
  ok('D-21: with no scrollY on the page, the link records 0 and throws nothing',
     !r.threw && r.threw2 === null && r.ret && r.sub === 'progress', r);
}
{
  /* Each reset starts from: panel open on LAT, link followed, back on Log through the switcher, then the link
     followed again so a return point is set when the reset runs. */
  const resets = {
    discardWorkout: (a, S) => { S.confirm = () => true; S.discardWorkout(); },
    'startWorkout(PULL 1)': (a, S) => { S.confirm = () => true; S.startWorkout('PULL 1'); },
    'startBackdate(PULL 1)': (a, S) => { S.confirm = () => true; S.startBackdate('PULL 1'); },
    finishWorkout: (a, S, LAT) => { a.setVal(LAT, 0, 'r', '20'); S.finishWorkout(); },
    editSession: (a, S) => { S.confirm = () => true; S.editSession(a.DB.sessions.findIndex(s => s.id === 'h1')); },
  };
  Object.keys(resets).forEach(name => {
    const r = lgTrip((a, LAT) => {
      const S = a.__sandbox;
      S.toggleExHist(LAT);
      S.openExerciseChart(LAT);
      a.setSub('log');
      S.openExerciseChart(LAT);
      const set = { ret: canon(a.logReturn) === canon({ y: 640 }), slot: a.openExHist === LAT };
      resets[name](a, S, LAT);
      return { set, ret: a.logReturn, slot: a.openExHist };
    });
    ok('D-21: ' + name + ' clears the return point and the open panel',
       !r.threw && r.set.ret && r.set.slot && r.ret === null && r.slot === -1, r);
  });
}
{
  const r = lgTrip((a, LAT) => {
    const S = a.__sandbox, realOpen = S.openExerciseChart;
    S.toggleExHist(LAT);
    const line = f2Find(a, f2At('toggleExHist', LAT)), link = f2Find(a, f2At('openExChart', LAT));
    const calls = { toggleExHist: spyOn(a, 'toggleExHist'), openExerciseChart: spyOn(a, 'openExerciseChart'), backToWorkout: spyOn(a, 'backToWorkout') };
    if(line) fireListener(a, 'click', fakeEl(line.data));
    if(link) fireListener(a, 'click', fakeEl(link.data));
    realOpen(LAT);
    const back = f2Find(a, f2At('backToWorkout'));
    if(back) fireListener(a, 'click', fakeEl(back.data));
    return { lat: LAT, tags: [line, link, back].map(c => c && c.tag), calls };
  });
  ok('LOG-02: the line, the link and Back to workout are buttons whose wrappers pass exactly [LAT], [LAT] and []',
     !r.threw && JSON.stringify(r.tags) === '["button","button","button"]'
       && JSON.stringify(r.calls.toggleExHist) === JSON.stringify([[r.lat]])
       && JSON.stringify(r.calls.openExerciseChart) === JSON.stringify(r.calls.toggleExHist)
       && JSON.stringify(r.calls.backToWorkout) === '[[]]', r);
}
{
  const a = loadApp(APP_PATH);
  const names = ['toggleExHist', 'openExerciseChart', 'backToWorkout', 'landingY', 'exerciseRecent', 'exhRowHTML', 'exhPanelHTML'];
  const bad = names.filter(n => {
    const f = a.__sandbox[n];
    if(typeof f !== 'function') return true;
    const src = f2StripJs(Function.prototype.toString.call(f));
    return /\bsave(Local)?\(/.test(src) || /DB\.draft[\w.\[\]]*\s*=[^=]/.test(src);
  });
  ok('D-06/D-21: the seven history and return functions never save and never assign into the draft',
     bad.length === 0, bad);
}

console.log('\n── LAWN: lawn, journal and weather loop (LAWN-01..07) ──');
/* Phase 11 helpers. The harness fetch settles on a macrotask (setImmediate), so "let the app run"
   means turning the event loop, never a microtask flush. */
function lwTicks(n){
  let p = Promise.resolve();
  for(let i = 0; i < n; i++) p = p.then(() => new Promise(r => setImmediate(r)));
  return p;
}
/* An opts.fetch that answers every request with `data` as its JSON body. */
function lwRes(data, extra){
  return () => Object.assign({ ok:true, status:200, json: async () => data }, extra);
}
/* A location, so the weather paths run. */
function lwLawn(a){
  a.DB.lawn = { lat:44.94, lon:-93.36, label:'St. Louis Park' };
  return a;
}

/* LAWN-06/07 tracer: offline with no cache on Care → Lawn, the app used to fetch, fail, render and
   fetch again on every turn of the event loop (41 fetches in 40 turns). Now one failure waits. */
asyncBlock('LAWN-06/07 tracer: offline Care → Lawn', async () => {
  const a = loadApp(APP_PATH);
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.go('care'); a.setSub('lawn');
  await lwTicks(40);
  ok('LAWN-06/07 tracer: offline, Care → Lawn fetches once and then waits',
     a.__fetchCalls() === 1 && a.WXFAIL.n === 1 && a.WXFAIL.retryAt === Date.now() + 300000 && a.weatherFetching === false,
     { calls: a.__fetchCalls(), n: a.WXFAIL.n, waitMs: a.WXFAIL.retryAt - Date.now() });
  a.render(); await lwTicks(40);
  ok('LAWN-06: the renders after a failure start no second fetch', a.__fetchCalls() === 1, a.__fetchCalls());
  a.WXFAIL.retryAt = 0; a.render(); await lwTicks(40);
  ok('D-14: once the wait has passed, the next render fetches once more',
     a.__fetchCalls() === 2 && a.WXFAIL.n === 2, { calls: a.__fetchCalls(), n: a.WXFAIL.n });

  const b = loadApp(APP_PATH, null, { fetch: lwRes(makeWx({ todayISO: today }).data) });
  b.DB = b.blank(); lwLawn(b); b.DB.wx = null;
  b.WXFAIL.n = 2; b.WXFAIL.retryAt = 0;
  b.go('care'); b.setSub('lawn');
  await lwTicks(40);
  ok('D-14: one success resets the backoff',
     b.__fetchCalls() === 1 && b.WXFAIL.n === 0 && b.WXFAIL.retryAt === 0 && !!b.DB.wx && b.DB.wx.at === Date.now(),
     { calls: b.__fetchCalls(), n: b.WXFAIL.n, retryAt: b.WXFAIL.retryAt, at: b.DB.wx && b.DB.wx.at });
});

/* D-12: Today fetches whenever a location is set, all year (it used to fetch only in season). The
   lawn card on Today still hides off-season. Season is overridden through the vm global, the way
   RESEARCH Pattern 7 does it, because the frozen clock is always summer. */
asyncBlock('D-12: Today fetches all year', async () => {
  const a = loadApp(APP_PATH);
  a.__sandbox.lawnSeason = () => null;
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.go('today');
  await lwTicks(40);
  ok('D-12: off-season, Today with a location and no cache fetches the forecast exactly once',
     a.__fetchCalls() === 1, a.__fetchCalls());
  ok('D-12: off-season, Today\'s lawn card stays hidden', a.cLawnCard() === '', a.cLawnCard());
});

/* LAWN-06, Today half: offline with a stale cache, Today fetches once over 40 turns, not once per
   render. */
asyncBlock('LAWN-06: Today backs off', async () => {
  const a = loadApp(APP_PATH);
  setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 2, wx: {} });
  a.go('today');
  await lwTicks(40);
  ok('LAWN-06: offline on Today with a stale cache, one fetch over 40 turns', a.__fetchCalls() === 1, a.__fetchCalls());
  a.render(); await lwTicks(40);
  ok('LAWN-06: on Today, the renders after a failure start no second fetch', a.__fetchCalls() === 1, a.__fetchCalls());
});

/* D-14 steps: 5, then 15, then 60 minutes, and 60 for every later failure. */
asyncBlock('D-14: backoff steps', async () => {
  const a = loadApp(APP_PATH);
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.go('care'); a.setSub('lawn');
  await lwTicks(10);
  const waits = [a.WXFAIL.retryAt - Date.now()];
  for(let i = 0; i < 3; i++){
    a.WXFAIL.retryAt = 0; a.render(); await lwTicks(10);
    waits.push(a.WXFAIL.retryAt - Date.now());
  }
  ok('D-14: consecutive failures wait 5, 15, 60 and then 60 minutes',
     JSON.stringify(waits) === JSON.stringify([300000, 900000, 3600000, 3600000]) && a.__fetchCalls() === 4,
     { waits, calls: a.__fetchCalls() });
});

/* LAWN-06: every kind of failure backs off and leaves the last cached forecast exactly as it was, and
   weatherFetching never stays latched (RESEARCH Pitfall 10). */
[
  ['a body with no daily.time', lwRes({})],
  ['HTTP 429', lwRes(null, { ok:false, status:429 })],
  ['HTTP 500', lwRes(null, { ok:false, status:500 })],
  ['a body that is not JSON', lwRes(null, { json: async () => { throw new SyntaxError('Unexpected token <'); } })],
].forEach(([kind, fetchFn]) => {
  asyncBlock('LAWN-06: ' + kind + ' backs off', async () => {
    const a = loadApp(APP_PATH, null, { fetch: fetchFn });
    setup(a, { wx: {} });
    const before = JSON.stringify(a.DB.wx);
    a.go('care'); a.setSub('lawn');
    await lwTicks(40);
    ok('LAWN-06: ' + kind + ' counts as a failure, backs off, and leaves the cached forecast as it was',
       a.__fetchCalls() === 1 && a.WXFAIL.n === 1 && JSON.stringify(a.DB.wx) === before,
       { calls: a.__fetchCalls(), n: a.WXFAIL.n, cacheKept: JSON.stringify(a.DB.wx) === before });
    ok('LAWN-06 (Pitfall 10): after ' + kind + ', weatherFetching is false', a.weatherFetching === false, a.weatherFetching);
  });
});

/* D-14 online retry: the window `online` event retries at once, but only after a failure and only
   while Today or Care → Lawn is showing. Anywhere else a render would rebuild the screen, and on
   Train → Log that is the workout Ian is mid-set on (RESEARCH Pitfall 5). */
function lwOnline(a){
  return ((a.__winListeners && a.__winListeners.online) || []).filter(fn => fn === a.__sandbox.retryWeather);
}
asyncBlock('D-14: online retry', async () => {
  const a = loadApp(APP_PATH);
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.go('care'); a.setSub('lawn');
  await lwTicks(10);
  const listeners = lwOnline(a);
  ok('D-14: the window online event is wired to retryWeather', typeof a.__sandbox.retryWeather === 'function' && listeners.length === 1,
     listeners.length);
  const c0 = a.__fetchCalls();
  listeners.forEach(fn => fn());
  await lwTicks(10);
  ok('D-14: online on Care → Lawn after a failure makes exactly one more fetch', a.__fetchCalls() === c0 + 1, { before: c0, after: a.__fetchCalls() });

  const b = loadApp(APP_PATH);
  b.DB = b.blank(); lwLawn(b); b.DB.wx = null;
  b.go('care'); b.setSub('lawn');
  await lwTicks(10);
  b.go('train'); b.setSub('log');
  const c1 = b.__fetchCalls();
  lwOnline(b).forEach(fn => fn());
  await lwTicks(10);
  ok('D-14: online on Train → Log after a failure makes no fetch (the workout is never rebuilt)',
     b.WXFAIL.n > 0 && lwOnline(b).length === 1 && b.__fetchCalls() === c1, { n: b.WXFAIL.n, before: c1, after: b.__fetchCalls() });

  const c = loadApp(APP_PATH);
  setup(c, { wx: {} });
  c.DB.wx.lat = c.DB.lawn.lat; c.DB.wx.lon = c.DB.lawn.lon;       // fresh and for this place: no automatic fetch
  c.go('care'); c.setSub('lawn');
  await lwTicks(10);
  const c2 = c.__fetchCalls();
  lwOnline(c).forEach(fn => fn());
  await lwTicks(10);
  ok('D-14: online on Care → Lawn with no failure makes no fetch',
     c.WXFAIL.n === 0 && lwOnline(c).length === 1 && c.__fetchCalls() === c2 && c2 === 0, { n: c.WXFAIL.n, before: c2, after: c.__fetchCalls() });
});

/* Edge LAWN-06 concurrency, and D-14's manual bypass: during the wait a manual fetch goes through
   once, and while any fetch is in flight nothing starts a second one. */
asyncBlock('LAWN-06: one fetch at a time', async () => {
  const a = loadApp(APP_PATH);
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.go('care'); a.setSub('lawn');
  await lwTicks(10);
  const c0 = a.__fetchCalls();
  a.fetchWeather();
  await lwTicks(10);
  ok('D-14: a manual fetchWeather during the wait makes exactly one fetch',
     a.WXFAIL.retryAt > Date.now() && a.__fetchCalls() === c0 + 1, { before: c0, after: a.__fetchCalls() });
  const c1 = a.__fetchCalls();
  a.__sandbox.retryWeather(); a.__sandbox.retryWeather(); a.fetchWeather(); a.render();
  await lwTicks(10);
  ok('LAWN-06: while a fetch is in flight, retryWeather twice, a manual fetch and a render start only one',
     a.__fetchCalls() === c1 + 1, { before: c1, after: a.__fetchCalls() });
});

/* The plan's prohibitions, read from the functions' own source with comments stripped (fetchWeather's
   comment says "NOT save()"): the weather cache stays saveLocal(), no timer retries the weather, and
   the backoff never reaches DB or storage. */
asyncBlock('LAWN-06: the backoff stays in memory', async () => {
  const a = loadApp(APP_PATH);
  const src = n => f2StripJs(Function.prototype.toString.call(a.__sandbox[n] || ''));
  const fns = ['fetchWeather', 'maybeFetchWeather', 'retryWeather', 'weatherScreenShowing', 'wxTodayIndex'];
  const bad = fns.filter(n => typeof a.__sandbox[n] !== 'function' || /\bsave\(|\bset(Timeout|Interval)\(|DB\.\w*(wxfail|retry)/i.test(src(n)));
  ok('LAWN-06: fetchWeather keeps saveLocal() and never save(), and no weather function sets a timer or writes the backoff into DB',
     bad.length === 0 && /\bsaveLocal\(\)/.test(src('fetchWeather')), bad);
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.go('care'); a.setSub('lawn');
  await lwTicks(10);
  a.saveLocal();
  const stored = JSON.stringify(a.__stored()), mem = JSON.stringify(a.DB);
  ok('LAWN-06: after a failure, the backoff is in neither DB nor the stored blob',
     a.WXFAIL.n === 1 && !/retryAt|WXFAIL/.test(stored) && !/retryAt|WXFAIL/.test(mem), { n: a.WXFAIL.n });
});

/* D-15 and RESEARCH Pattern 8: what Lawn and Today show while the weather is failing. Copy is built
   with \u escapes: U+2019 (’), U+2026 (…), U+2014 (—). */
const LW_COULDNT = 'Couldn’t load weather';
const LW_S6_BODY = 'Check your connection, then tap Retry weather. It also tries again on its own.';
const LW_OFFLINE = 'Offline — weather from ';
const LW_RETRYING = 'Retrying…';
/* Today's weather card: the goSub button to Care → Lawn that leads with a temperature. */
function lwTodayCard(html){
  return /data-sub="lawn"><span class="row">[\s\S]{0,200}?-?\d+° · /.test(String(html));
}
/* Every start tag of a control that runs fetchWeather. */
function lwFetchTags(html){
  return String(html).match(/<button[^>]*data-action="fetchWeather"[^>]*>/g) || [];
}
{
  /* Pattern 8: a cache whose daily.time does not hold today is not usable. The old fallback read
     index 1 and labelled a day two weeks old as today. */
  const a = loadApp(APP_PATH);
  a.DB = a.blank(); lwLawn(a); setLog(a, { mowedDaysAgo: 3 });
  a.DB.wx = makeWx({ todayISO: dayOff(-14) });
  a.WXFAIL.retryAt = Date.now() + 3600000;                 // no automatic fetch while we read
  const html = a.viewLawn();
  const ctl = loadApp(APP_PATH);
  ctl.DB = ctl.blank(); setup(ctl, { mowedDaysAgo: 3 });
  const ctlHtml = ctl.viewLawn();
  ok('Pattern 8: a cache without today shows no temperature and no Lawn outlook on Lawn (a usable cache shows both)',
     !/stat-big/.test(html) && !/Lawn outlook/.test(html) && /stat-big/.test(ctlHtml) && /Lawn outlook/.test(ctlHtml),
     { stale: /stat-big/.test(html), outlook: /Lawn outlook/.test(html) });
  ok('Pattern 8: wxGlance() returns null for a cache without today (and a glance for a usable one)',
     typeof a.wxGlance === 'function' && a.wxGlance() === null && !!ctl.wxGlance(),
     typeof a.wxGlance === 'function' ? a.wxGlance() : 'wxGlance not exported');
  a.go('today');
  ctl.WXFAIL.retryAt = Date.now() + 3600000; ctl.go('today');
  const appHtml = a.__sandbox.document.getElementById('app').innerHTML;
  const ctlApp = ctl.__sandbox.document.getElementById('app').innerHTML;
  ok('Pattern 8: Today shows no weather card from a cache without today (a usable cache shows it)',
     !lwTodayCard(appHtml) && lwTodayCard(ctlApp), { stale: lwTodayCard(appHtml), usable: lwTodayCard(ctlApp) });
}
{
  /* S6: no usable cache. Never tried, in flight, and failed. */
  const a = loadApp(APP_PATH);
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  let html = a.viewLawn();
  const loadTags = lwFetchTags(html);
  ok('D-15: no cache and no failure keeps the Load weather button, and nothing else changes',
     loadTags.length === 1 && /data-action="fetchWeather">Load weather<\/button>/.test(html) && html.indexOf(LW_COULDNT) < 0,
     { tags: loadTags.length });
  a.WXFAIL.n = 1;
  html = a.viewLawn();
  const ctls = controlsIn(html).filter(c => c.data.action === 'fetchWeather');
  ok('D-15: no cache after a failure shows Couldn’t load weather, its body copy and one Retry weather button',
     html.indexOf('<div style="font-size:13px;font-weight:700;color:var(--text-2)">' + LW_COULDNT + '</div>') >= 0 &&
     html.indexOf('<div class="muted" style="font-size:11px;line-height:1.5;margin-top:4px">' + LW_S6_BODY + '</div>') >= 0 &&
     ctls.length === 1 && ctls[0].tag === 'button' && /\bbtn-sm\b/.test(ctls[0].cls) &&
     /data-action="fetchWeather">Retry weather<\/button>/.test(html) && html.indexOf('Load weather') < 0,
     { controls: ctls.length });
}
asyncBlock('D-15: S6 loading and Retry weather', async () => {
  const a = loadApp(APP_PATH);
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.WXFAIL.n = 1; a.WXFAIL.retryAt = Date.now() + 300000;
  a.fetchWeather();                                          // in flight until the stub rejects
  const html = a.viewLawn();
  ok('D-15: no cache while a fetch is in flight shows Loading weather… and no button',
     html.indexOf('Loading weather…') >= 0 && lwFetchTags(html).length === 0 && html.indexOf(LW_COULDNT) < 0,
     { fetching: a.weatherFetching, tags: lwFetchTags(html).length });
  await lwTicks(10);
  const c0 = a.__fetchCalls();
  fireAction(a, 'click', fakeEl({ action: 'fetchWeather' }));
  await lwTicks(10);
  ok('D-15: tapping Retry weather fetches once, even while the backoff wait is running',
     a.WXFAIL.retryAt > Date.now() && a.__fetchCalls() === c0 + 1, { before: c0, after: a.__fetchCalls() });
});
asyncBlock('D-15: S5 offline note', async () => {
  const a = loadApp(APP_PATH);
  a.DB = a.blank(); setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 2 });
  a.DB.wx.lat = a.DB.lawn.lat; a.DB.wx.lon = a.DB.lawn.lon;
  const time = new Date(Date.now()).toLocaleTimeString('en-US', { hour:'numeric', minute:'2-digit' });
  const outlook = h => /Lawn outlook/.test(h) && /stat-big/.test(h);

  let html = a.viewLawn();
  ok('D-15: after a success there is no offline note, and the forecast and outlook render',
     html.indexOf(LW_OFFLINE) < 0 && html.indexOf(LW_RETRYING) < 0 && outlook(html));

  a.WXFAIL.n = 1;
  html = a.viewLawn();
  ok('D-15: a usable cache after a failure shows "Offline — weather from {time}" in a muted 11px note, with the forecast and outlook still there',
     html.indexOf('<div class="muted" style="font-size:11px;margin-top:4px">' + LW_OFFLINE + time + '</div>') >= 0 && outlook(html),
     { time, note: (html.match(/Offline[^<]*/) || [])[0] });

  const yesterday = Date.now() - 86400000;
  a.DB.wx.at = yesterday;
  html = a.viewLawn();
  const wd = new Date(yesterday).toLocaleDateString('en-US', { weekday:'short' });
  ok('D-15: a cache fetched on an earlier day puts the short weekday first ("Offline — weather from Thu 12:00 PM")',
     html.indexOf(LW_OFFLINE + wd + ' ' + time + '</div>') >= 0 && outlook(html),
     { note: (html.match(/Offline[^<]*/) || [])[0] });
  a.DB.wx.at = Date.now();

  a.fetchWeather();                                          // a retry in flight
  html = a.viewLawn();
  ok('D-15: while a retry is in flight the note reads Retrying… and the offline text is gone',
     a.weatherFetching === true && html.indexOf(LW_RETRYING) >= 0 && html.indexOf(LW_OFFLINE) < 0 && outlook(html),
     { fetching: a.weatherFetching, note: (html.match(/(Offline|Retrying)[^<]*/) || [])[0] });
  await lwTicks(10);

  const refresh = lwFetchTags(a.viewLawn()).filter(t => /title="Refresh weather"/.test(t) && /aria-label="Refresh weather"/.test(t));
  ok('D-15: the refresh button carries title and aria-label "Refresh weather"', refresh.length === 1, lwFetchTags(a.viewLawn()));

  /* S7: Today keeps its weather card after a failure and shows no offline note. */
  a.WXFAIL.n = 1; a.WXFAIL.retryAt = Date.now() + 300000;
  a.go('today');
  const today_ = a.__sandbox.document.getElementById('app').innerHTML;
  ok('D-15 (S7): Today with a usable cache after a failure keeps its weather card and shows no Offline note',
     lwTodayCard(today_) && today_.indexOf('Offline') < 0, { card: lwTodayCard(today_) });
});

/* LAWN-02 tracer: the weather fetch saves every finished day's rainfall in rainLog, quietly. The rows
   are stamped by touch(), persisted with saveLocal() (updatedAt never moves) and sent by one
   schedulePush(), which merges through pushNow's transaction (D-01, D-02, D-03, D-05). */
asyncBlock('LAWN-02 tracer', async () => {
  const wx = makeWx({ todayISO: today, pastDays: 14, precipByOffset: { '-1': 0.42, 0: 0.3 } });
  const a = loadApp(APP_PATH, null, { fetch: lwRes(wx.data) });
  const spy = spyPushes(a);
  a.DB = a.blank(); a.DB.updatedAt = 1000; lwLawn(a); a.DB.wx = null; a.saveLocal();
  a.go('care'); a.setSub('lawn');
  await lwTicks(40);
  const url = a.__fetchUrls()[0] || '';
  const live = a.liveOf('rainLog');
  const want = []; for(let n = -14; n <= -1; n++) want.push(dayOff(n));
  const dates = live.map(r => r.date).sort();
  const y = live.find(r => r.date === dayOff(-1));
  const stored = a.__stored() || {};
  const storedDates = (stored.rainLog || []).map(r => r.date).sort();
  ok('LAWN-02 tracer: a fetch saves every finished day, yesterday at 0.42, never today, with no updatedAt bump and one push',
     url.indexOf('https://api.open-meteo.com/') === 0 && url.indexOf('past_days=14') >= 0
       && JSON.stringify(dates) === JSON.stringify(want)
       && !!y && y.inches === 0.42 && y.mtime === Date.now()
       && !live.some(r => r.date >= today)
       && JSON.stringify(storedDates) === JSON.stringify(want)
       && a.DB.updatedAt === 1000 && stored.updatedAt === 1000
       && spy.n === 1,
     { url, dates, y, storedDates, updatedAt: a.DB.updatedAt, storedUpdatedAt: stored.updatedAt, pushes: spy.n });

  const cloud = fakeCloud(a, Object.assign(a.blank(), { updatedAt: 500 }), { signedIn: true });
  try{
    await a.pushNow(true);
  } finally {
    a.SYNC.docRef = null; a.SYNC.user = null;
  }
  const blob = cloud.writes.length ? JSON.parse(cloud.writes[0].blob) : {};
  const cy = (blob.rainLog || []).find(r => r.date === dayOff(-1));
  ok('LAWN-02 tracer: pushNow\'s transaction carries the rows to the cloud and keeps updatedAt at max(remote, local)',
     cloud.writes.length === 1 && !!cy && cy.inches === 0.42 && blob.updatedAt === 1000,
     { writes: cloud.writes.length, row: cy, updatedAt: blob.updatedAt });
});

/* ── LAWN-02: rainLog ships with the collection recipe's checks (CLAUDE.md "Adding a new tracked thing") ──
   Copies the sleep blocks' structure: migration 20 rewrites nothing and settles, a deleted row
   survives a stale device, one row per date, backups refused or accepted by shape, no consumer names
   rainLog, and the export derives itself. */
/* A populated schema-19 fixture: one row (carrying an mtime) in every legacy list, one day in every
   legacy map, the rainLog key deleted, and _schema 19 — the shape migration 20 must leave untouched. */
function lwRain19(tag, mtime){
  const d = populatedLegacyDB(tag, mtime);
  delete d.rainLog;
  d._schema = 19;
  return d;
}

ok('LAWN-02: blank() has an empty rainLog list', Array.isArray(app.blank().rainLog) && app.blank().rainLog.length === 0, app.blank().rainLog);

{
  const before = lwRain19('m20a', 42);
  before.sleep = [{ id:'sl-m20', date:'2026-08-01', hours:7, quality:4, note:'', mtime:42 }];
  const legacyBefore = {}; LEGACY_COLLECTIONS.forEach(name => { legacyBefore[name] = canon(before[name]); });
  const mtimesBefore = JSON.stringify(LEGACY_LISTS.reduce((acc, name) => acc.concat((before[name] || []).map(r => r.mtime)), []).sort());
  const after = app.normalize(clone(before));
  const legacyUnchanged = LEGACY_COLLECTIONS.every(name => legacyBefore[name] === canon(after[name]));
  const mtimesAfter = JSON.stringify(LEGACY_LISTS.reduce((acc, name) => acc.concat((after[name] || []).map(r => r.mtime)), []).sort());
  const sleepUnchanged = canon(after.sleep) === canon(before.sleep);
  ok('LAWN-02: migration 20 rewrites no existing row and gives a schema-19 blob an empty rainLog',
     legacyUnchanged && mtimesBefore === mtimesAfter && sleepUnchanged
       && Array.isArray(after.rainLog) && after.rainLog.length === 0 && after._schema === app.SCHEMA,
     { legacyUnchanged, mtimesBefore, mtimesAfter, sleepUnchanged, rainLog: after.rainLog, schema: after._schema });
}

{
  const booted = loadApp(APP_PATH, lwRain19('m20b', 7));
  const stored = booted.__stored() || {};
  ok('LAWN-02: a schema-19 device boots with an empty rainLog in the STORED blob and _schema 20',
     JSON.stringify(stored.rainLog) === '[]' && stored._schema === 20, { rainLog: stored.rainLog, schema: stored._schema });
}

{
  const withRain = lwRain19('m20c', 5);
  withRain.rainLog = [{ date:'2026-08-01', inches:0.2, mtime:99 }];
  const migrated = app.normalize(clone(withRain));
  ok('LAWN-02: migration 20 keeps an existing rainLog list',
     canon(migrated.rainLog) === canon(withRain.rainLog), { before: withRain.rainLog, after: migrated.rainLog });
}

{
  const x = lwRain19('m20d', 3);
  const once = app.MIGRATIONS[20](clone(x));
  const twice = app.MIGRATIONS[20](app.MIGRATIONS[20](clone(x)));
  const norm = app.normalize(clone(x));
  const reset = clone(norm); reset._schema = 19;
  const renorm = app.normalize(reset);
  ok('LAWN-02: migration 20 is idempotent (applied twice, and a normalized blob reset to 19 settles to the same canon)',
     canon(once) === canon(twice) && canon(norm) === canon(renorm), { step: canon(once) === canon(twice), renorm: canon(norm) === canon(renorm) });
}

{
  const tooNew = Object.assign(app.blank(), { _schema: app.SCHEMA + 1 });
  const normKept = app.normalize(clone(tooNew))._schema === app.SCHEMA + 1;
  const s19 = Object.assign(app.blank(), { _schema:19, updatedAt:100 }); delete s19.rainLog;
  const s20 = Object.assign(app.blank(), { _schema:20, updatedAt:200 });
  const mergeStamped = app.mergeDB(clone(s19), clone(s20), false)._schema === app.SCHEMA
    && app.mergeDB(clone(s20), clone(s19), false)._schema === app.SCHEMA;
  ok('LAWN-02: _schema never goes down across migration 20', normKept && mergeStamped, { normKept, mergeStamped });
}

{
  const oldSide = Object.assign(app.blank(), { _schema:19, updatedAt:500 }); delete oldSide.rainLog;
  const newSide = Object.assign(app.blank(), { _schema:20, updatedAt:100, rainLog:[{ date:'2026-08-01', inches:0.2, mtime:1 }] });
  const m1 = app.mergeDB(clone(oldSide), clone(newSide), false);
  const m2 = app.mergeDB(clone(newSide), clone(oldSide), false);
  ok('LAWN-02: a schema-19 device merged with a schema-20 device keeps every rain row',
     canon(m1.rainLog) === canon(newSide.rainLog) && canon(m2.rainLog) === canon(newSide.rainLog), { m1: m1.rainLog, m2: m2.rainLog });
}

{
  const A = Object.assign(app.blank(), { updatedAt:100, rainLog:[{ date:'2026-08-01', inches:0.2, deletedAt:900, mtime:900 }] });
  const B = Object.assign(app.blank(), { updatedAt:500, rainLog:[{ date:'2026-08-01', inches:0.2, mtime:100 }] });
  const stillDeleted = r => { const rows = (r.rainLog || []).filter(x => x.date === '2026-08-01'); return rows.length === 1 && !!rows[0].deletedAt; };
  const results = [
    app.mergeDB(clone(A), clone(B), false),
    app.mergeDB(clone(B), clone(A), false),
    app.mergeDB(clone(A), clone(B), true),
    app.mergeDB(clone(B), clone(A), true),
  ];
  ok('D-04: a deleted rain row is not resurrected by a stale device, in either order or either localWins',
     results.every(stillDeleted), results.map(r => r.rainLog));
  const replay = app.mergeDB(clone(results[0]), clone(B), false);
  ok('D-04: replaying the stale device again keeps the rain row deleted', stillDeleted(replay), replay.rainLog);
}

{
  const A = Object.assign(app.blank(), { updatedAt:100, rainLog:[{ date:'2026-08-01', inches:0.2, deletedAt:900, mtime:900 }] });
  const B = Object.assign(app.blank(), { updatedAt:500 }); delete B.rainLog;
  const kept = r => { const rows = (r.rainLog || []).filter(x => x.date === '2026-08-01'); return rows.length === 1 && !!rows[0].deletedAt; };
  const out1 = app.mergeDB(clone(A), clone(B), false);
  const out2 = app.mergeDB(clone(B), clone(A), false);
  ok('D-04: a device without any rainLog list cannot resurrect or remove a deleted rain row',
     kept(out1) && kept(out2), { out1: out1.rainLog, out2: out2.rainLog });
}

{
  const older = Object.assign(app.blank(), { updatedAt:900, rainLog:[{ date:'2026-08-01', inches:0.2, mtime:100 }] });
  const newer = Object.assign(app.blank(), { updatedAt:100, rainLog:[{ date:'2026-08-01', inches:0.42, mtime:200 }] });
  const out1 = app.mergeDB(clone(older), clone(newer), false);
  const out2 = app.mergeDB(clone(newer), clone(older), false);
  const one = r => { const rows = r.rainLog.filter(x => x.date === '2026-08-01'); return rows.length === 1 && rows[0].inches === 0.42; };
  ok('LAWN-02: the same date on two devices merges to one row, and the newer mtime\'s amount wins in both orders',
     one(out1) && one(out2), { out1: out1.rainLog, out2: out2.rainLog });
}

{
  const stale = Object.assign(app.blank(), { updatedAt:100, rainLog:[{ date:'2026-08-01', inches:0.2, mtime:500 }] });
  const fresh = Object.assign(app.blank(), { updatedAt:900, rainLog:[{ date:'2026-08-01', inches:0.42, mtime:500 }] });
  const out1 = app.mergeDB(clone(stale), clone(fresh), false);
  const out2 = app.mergeDB(clone(fresh), clone(stale), false);
  const won = r => r.rainLog.length === 1 && r.rainLog[0].inches === 0.42;
  ok('LAWN-02: on an exact mtime tie the newer device decides the rain amount, in both orders',
     won(out1) && won(out2), { out1: out1.rainLog, out2: out2.rainLog });
}

{
  const a = Object.assign(app.blank(), { updatedAt:100, rainLog:[{ date:'2026-08-03', inches:0.1, mtime:1 }] });
  const b = Object.assign(app.blank(), { updatedAt:100, rainLog:[{ date:'2026-08-01', inches:0.2, mtime:1 }, { date:'2026-08-02', inches:0, mtime:1 }] });
  const want = JSON.stringify(['2026-08-01','2026-08-02','2026-08-03']);
  const m1 = app.mergeDB(clone(a), clone(b), false).rainLog.map(r => r.date);
  const m2 = app.mergeDB(clone(b), clone(a), false).rainLog.map(r => r.date);
  ok('LAWN-02: merged rain rows come back date-sorted, in both orders',
     JSON.stringify(m1) === want && JSON.stringify(m2) === want, { m1, m2 });
}

{
  const base = Object.assign(app.blank(), {
    sessions: [{ id:'x', workout:'PUSH 1', date:'2026-07-15', endedAt:1, extras:{}, entries:[] }],
    weights: [{ date:'2026-07-15', value:190 }],
  });
  const damaged = clone(base); damaged.rainLog = 'x';
  ok('LAWN-02: a damaged rainLog section is refused',
     app.validateBackup(damaged) === 'The rainLog section is damaged (expected a list).', app.validateBackup(damaged));
  const older = clone(base); delete older.rainLog; older._schema = 12;
  ok('LAWN-02: an older backup without rainLog is accepted', app.validateBackup(older) === null, app.validateBackup(older));
}

{
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const consumers = { blank: app.blank, liveOf: app.liveOf, validateBackup: app.validateBackup, mergeCollections: app.mergeCollections, mergeDB: app.mergeDB };
  const hits = Object.keys(consumers).filter(name => stripComments(consumers[name].toString()).indexOf('rainLog') >= 0);
  ok('LAWN-02: no derived consumer mentions rainLog', hits.length === 0, hits);
  ok('LAWN-02: there is no liveRainLog wrapper', !/function\s+liveRainLog\s*\(/.test(app.__src));
}

{
  const X = loadApp(APP_PATH);
  X.DB = X.blank();
  X.DB.rainLog = [{ date:'2026-08-01', inches:0.42, mtime:1 }, { date:'2026-07-31', inches:0, mtime:1 }];
  /* liveOf throws for a list that is not soft, so a throw here is a named FAIL, never a crash. */
  let text = '', threw = null;
  try{ text = X.buildMarkdownExport(); }catch(e){ threw = String(e && e.message || e); }
  const rain = mdSections(text)['Rainfall'];
  const dates = rain ? rain.rows.map(r => r[0]) : [];
  ok('LAWN-02: the export derives a Rainfall section, oldest first, with a rainfall (in) column, and no exporter edit',
     !threw && !!rain && !rain.empty && JSON.stringify(dates) === JSON.stringify(['2026-07-31','2026-08-01'])
       && JSON.stringify(rain.header) === JSON.stringify(['date','rainfall (in)'])
       && rain.rows.some(r => r[1] === '0.42'),
     { threw, header: rain && rain.header, rows: rain && rain.rows });
}

/* ── LAWN-02: the rain writer's rules (D-03, D-04) and the quiet push (D-01, D-11) ──
   recordRain() is called directly on fresh instances with a daily series from makeWx. The harness
   clock is frozen, so a later call cannot produce a larger mtime by waiting: rows that must show a
   change are seeded at mtime 1 (RESEARCH Pitfall 8). */
{
  const wxd = () => makeWx({ todayISO: today, pastDays: 14, precipByOffset: { '-1': 0.42, 0: 0.3 } }).data.daily;
  const want = []; for(let n = -14; n <= -1; n++) want.push(dayOff(n));

  const a = loadApp(APP_PATH); a.DB = a.blank();
  const first = a.__sandbox.recordRain(wxd());
  const live = a.liveOf('rainLog');
  const dry = live.find(r => r.date === dayOff(-2));
  ok('D-03: the first call saves the 14 finished days, none today or later, and a dry day is a row at 0',
     first === true && live.length === 14 && JSON.stringify(live.map(r => r.date).sort()) === JSON.stringify(want)
       && !live.some(r => r.date >= today) && !!dry && dry.inches === 0,
     { first, n: live.length, dates: live.map(r => r.date), dry });

  const b = loadApp(APP_PATH); b.DB = b.blank();
  b.DB.rainLog = live.map(r => ({ date: r.date, inches: r.inches, mtime: 1 }));
  const again = b.__sandbox.recordRain(wxd());
  ok('D-03: a day already saved with the same amount is not rewritten (returns false, every mtime stays 1)',
     again === false && b.DB.rainLog.length === 14 && b.DB.rainLog.every(r => r.mtime === 1),
     { again, mtimes: b.DB.rainLog.map(r => r.mtime) });

  const c = loadApp(APP_PATH); c.DB = c.blank();
  c.DB.rainLog = [{ date: dayOff(-1), inches: 0.2, mtime: 1 }];
  const changed = c.__sandbox.recordRain(wxd());
  const yRows = c.DB.rainLog.filter(r => r.date === dayOff(-1));
  ok('D-03: a changed amount updates the row in place with mtime Date.now(), and the date keeps one row',
     changed === true && yRows.length === 1 && yRows[0].inches === 0.42 && yRows[0].mtime === Date.now(),
     { changed, yRows });

  const d = loadApp(APP_PATH); d.DB = d.blank();
  const daily = wxd(); daily.precipitation_sum[daily.time.indexOf(dayOff(-2))] = 0.5;
  d.DB.rainLog = [{ date: dayOff(-2), inches: 0.1, deletedAt: 5, mtime: 5 }];
  d.__sandbox.recordRain(daily);
  const dRows = d.DB.rainLog.filter(r => r.date === dayOff(-2));
  ok('D-04: a soft-deleted rain row stays deleted: a fetch never revives it or adds a second live row for its date',
     dRows.length === 1 && dRows[0].inches === 0.1 && dRows[0].deletedAt === 5 && dRows[0].mtime === 5
       && !d.liveOf('rainLog').some(r => r.date === dayOff(-2)),
     dRows);
}

{
  /* Hostile and boundary amounts, one finished day each. */
  const cases = [[null, null], ['', null], ['0.25', null], [NaN, null], [Infinity, null], [-0.1, null], [40.01, null],
                 [40, 40], [0.4249, 0.425], [0.0004, 0]];
  const a = loadApp(APP_PATH); a.DB = a.blank();
  const time = cases.map((_, i) => dayOff(-(i + 1)));
  a.__sandbox.recordRain({ time, precipitation_sum: cases.map(x => x[0]) });
  const got = cases.map((x, i) => { const row = a.DB.rainLog.find(r => r.date === time[i]); return row ? row.inches : null; });
  const expected = cases.map(x => x[1]);
  const b = loadApp(APP_PATH); b.DB = b.blank();
  b.DB.rainLog = [{ date: dayOff(-1), inches: 0.425, mtime: 1 }];
  const same = b.__sandbox.recordRain({ time: [dayOff(-1)], precipitation_sum: [0.42501] });
  ok('LAWN-02: an amount is saved only as a finite number from 0 to 40, rounded half-up to 3 decimals; 0.42501 against a stored 0.425 is unchanged',
     JSON.stringify(got) === JSON.stringify(expected) && same === false && b.DB.rainLog[0].mtime === 1 && b.DB.rainLog[0].inches === 0.425,
     { got, expected, same, row: b.DB.rainLog[0] });
}

{
  const a = loadApp(APP_PATH); a.DB = a.blank();
  const dates = ['2026-8-1', '', 12345, null, '2026-08-01T00:00'];
  const r = a.__sandbox.recordRain({ time: dates, precipitation_sum: dates.map(() => 0.3) });
  ok('LAWN-02: a date is accepted only as a zero-padded YYYY-MM-DD string', r === false && a.DB.rainLog.length === 0, { r, rows: a.DB.rainLog });
}

{
  const a = loadApp(APP_PATH); a.DB = a.blank();
  a.DB.rainLog = [{ date: '2026-08-01', inches: 0.2, mtime: 9 }];
  const before = canon(a.DB.rainLog);
  const shapes = [undefined, {}, { time: 'x' }, { time: [today], precipitation_sum: null }];
  const out = shapes.map(s => { try{ return a.__sandbox.recordRain(s); }catch(e){ return 'threw: ' + e.message; } });
  ok('LAWN-02: a missing or malformed daily object saves nothing and throws nothing',
     out.every(x => x === false) && canon(a.DB.rainLog) === before, { out, rows: a.DB.rainLog });
}

{
  const a = loadApp(APP_PATH); a.DB = a.blank();
  a.DB.rainLog = [{ date: dayOff(-3), inches: 0.1, deletedAt: 5, mtime: 5 }];
  a.__sandbox.recordRain(makeWx({ todayISO: today, pastDays: 14, precipByOffset: { '-1': 0.42, '-3': 0.7 } }).data.daily);
  a.__sandbox.recordRain(makeWx({ todayISO: today, pastDays: 14, precipByOffset: { '-1': 0.5 } }).data.daily);
  const allowed = ['date', 'inches', 'mtime', 'deletedAt'];
  const extra = a.DB.rainLog.filter(r => Object.keys(r).some(k => allowed.indexOf(k) < 0));
  ok('LAWN-02: a saved rain row holds only date, inches and mtime (and deletedAt when deleted) — no location',
     a.DB.rainLog.length === 14 && extra.length === 0, extra);
}

asyncBlock('D-03: an unchanged fetch writes nothing', async () => {
  const wx = makeWx({ todayISO: today, pastDays: 14, precipByOffset: { '-1': 0.42 } });
  const a = loadApp(APP_PATH, null, { fetch: lwRes(wx.data) });
  const spy = spyPushes(a);
  a.DB = a.blank(); a.DB.updatedAt = 1000; lwLawn(a); a.DB.wx = null; a.saveLocal();
  a.go('care'); a.setSub('lawn');
  await lwTicks(40);
  const pushes1 = spy.n, rows1 = canon((a.__stored() || {}).rainLog);
  a.WXFAIL.n = 0; a.WXFAIL.retryAt = 0; a.DB.wx.at = 0;
  a.render(); await lwTicks(40);
  const stored = a.__stored() || {};
  ok('D-03: a second fetch whose amounts all match schedules no push and leaves the stored rainLog and updatedAt unchanged',
     a.__fetchCalls() === 2 && pushes1 === 1 && spy.n === 1 && canon(stored.rainLog) === rows1 && stored.updatedAt === 1000 && a.DB.updatedAt === 1000,
     { calls: a.__fetchCalls(), pushes1, pushes: spy.n, same: canon(stored.rainLog) === rows1, updatedAt: stored.updatedAt });
});

asyncBlock('LAWN-02: a location moved mid-fetch', async () => {
  const wx = makeWx({ todayISO: today, pastDays: 14, precipByOffset: { '-1': 0.42 } });
  let a = null;
  a = loadApp(APP_PATH, null, { fetch: () => { a.DB.lawn = { lat: 40.71, lon: -74.01, label: 'Elsewhere' }; return lwRes(wx.data)(); } });
  const spy = spyPushes(a);
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.go('settings');
  await a.fetchWeather();
  ok('LAWN-02: when the saved location changes while a fetch is in flight, that response writes no rain rows (Pitfall 7)',
     a.__fetchCalls() === 1 && a.liveOf('rainLog').length === 0 && spy.n === 0,
     { calls: a.__fetchCalls(), rows: a.DB.rainLog, pushes: spy.n });
});

asyncBlock('D-11: rain is saved all year', async () => {
  const wx = makeWx({ todayISO: today, pastDays: 14, precipByOffset: { '-1': 0.42 } });
  const a = loadApp(APP_PATH, null, { fetch: lwRes(wx.data) });
  spyPushes(a);
  a.__sandbox.lawnSeason = () => null;
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.go('care'); a.setSub('lawn');
  await lwTicks(40);
  ok('D-11: off-season, a fetch from Care → Lawn still writes the 14 finished days', a.liveOf('rainLog').length === 14, a.liveOf('rainLog').length);
});

/* D-01: the quiet push. A stale device (updatedAt 1000) writes rain and pushes to a cloud at 2000.
   The rows go up, but the map collections still go to the newer side. The control calls save()
   instead, which bumps updatedAt, and the stale lawnLog day wins: the 2026-07-25 shape. */
async function lwQuietPush(useSave){
  const d = dayOff(-3);
  const wx = makeWx({ todayISO: today, pastDays: 14, precipByOffset: { '-1': 0.42 } });
  const a = loadApp(APP_PATH, null, { fetch: lwRes(wx.data) });
  spyPushes(a);
  a.DB = a.blank(); a.DB.updatedAt = 1000; lwLawn(a); a.DB.wx = null;
  a.DB.lawnLog[d] = { mowed: true, watered: false };
  a.DB.mobilityLog[d] = { x: false };
  a.saveLocal();
  a.go('care'); a.setSub('lawn');
  await lwTicks(40);
  const remote = Object.assign(a.blank(), { updatedAt: 2000 });
  remote.lawnLog[d] = { mowed: false, watered: true };
  remote.mobilityLog[d] = { x: true };
  const cloud = fakeCloud(a, remote, { signedIn: true });
  try{
    if(useSave) a.__sandbox.save();
    await a.pushNow(true);
  } finally {
    a.SYNC.docRef = null; a.SYNC.user = null;
  }
  const blob = cloud.writes.length ? JSON.parse(cloud.writes[cloud.writes.length - 1].blob) : {};
  return { d, remote, blob, writes: cloud.writes.length };
}
asyncBlock('D-01: the quiet push', async () => {
  const q = await lwQuietPush(false);
  const lawnDay = q.blob.lawnLog && q.blob.lawnLog[q.d], mobDay = q.blob.mobilityLog && q.blob.mobilityLog[q.d];
  const rain = (q.blob.rainLog || []).find(r => r.date === dayOff(-1));
  ok('D-01: a stale device that writes rain and pushes keeps the cloud\'s lawnLog and mobilityLog days and updatedAt 2000, and adds the rain rows',
     q.writes === 1 && canon(lawnDay) === canon(q.remote.lawnLog[q.d]) && canon(mobDay) === canon(q.remote.mobilityLog[q.d])
       && q.blob.updatedAt === 2000 && !!rain && rain.inches === 0.42,
     { writes: q.writes, lawnDay, mobDay, updatedAt: q.blob.updatedAt, rain });
  const c = await lwQuietPush(true);
  const cLawn = c.blob.lawnLog && c.blob.lawnLog[c.d];
  ok('LAWN-02 control: a rain write through save() would flip the lawnLog day',
     c.writes === 1 && canon(cLawn) === canon({ mowed: true, watered: false }), { writes: c.writes, lawnDay: cLawn, updatedAt: c.blob.updatedAt });
});

{
  const srcs = { fetchWeather: app.__sandbox.fetchWeather, recordRain: app.__sandbox.recordRain };
  const bad = Object.keys(srcs).filter(name => {
    const s = f2StripJs(typeof srcs[name] === 'function' ? srcs[name].toString() : '');
    return !s || /(^|[^\w.])save\(/.test(s) || ['fbDb', 'SYNC', 'runTransaction'].some(w => s.indexOf(w) >= 0);
  });
  ok('D-01: fetchWeather and recordRain call no save( and reach no fbDb, SYNC or runTransaction (the only remote write is pushNow\'s transaction)',
     bad.length === 0, bad);
}

{
  /* CLAUDE.md is where the next agent learns the quiet push. Names only, never the wording. */
  const claudeMdPath = APP_PATH.replace(/index\.html$/, 'CLAUDE.md');
  const claudeMd = fs.existsSync(claudeMdPath) ? fs.readFileSync(claudeMdPath, 'utf8') : '';
  const named = [
    { n: 'recordRain', inDoc: claudeMd.includes('recordRain'), isFn: typeof app.recordRain === 'function' },
    { n: 'schedulePush', inDoc: claudeMd.includes('schedulePush'), isFn: typeof app.__sandbox.schedulePush === 'function' },
  ];
  ok('D-01 rule: CLAUDE.md names recordRain and schedulePush, and both are functions in index.html',
     named.every(x => x.inDoc && x.isFn), named);
}

/* ── LAWN-01 / LAWN-04: one watering verdict, and the outlook marks the next watering day ──
   The frozen clock is Fri 7 Aug 2026, an odd date with an odd address, so k = 1, 3 and 5 are held by
   the city rule and the watering day can never be k = 1 here. Glyphs are built from escapes so the
   test source never depends on how an editor saves an emoji. */
const LW3_DROP = '\u{1F4A7}', LW3_UMB = '\u2614', LW3_TRACTOR = '\u{1F69C}', LW3_FIRE = '\u{1F525}';
const LW3_CELL = '<div style="text-align:center;flex:1;min-width:42px;padding:6px 2px;border-radius:8px;';
/* The outlook strip's cells, index k. Empty when the strip is hidden or the card is absent. */
function lwStrip(a){
  const html = typeof a.mowOutlookHTML === 'function' ? a.mowOutlookHTML() : '';
  return html.split(LW3_CELL).slice(1);
}
/* nextWaterDay() through the export, so a missing function fails a check by name, never the run. */
function lw3Next(a){
  return typeof a.nextWaterDay === 'function' ? a.nextWaterDay() : 'nextWaterDay is not exported';
}
function lw3Drops(s){ return s.split(LW3_DROP).length - 1; }
const lw3App = loadApp(APP_PATH);

{
  const a = lw3App;
  setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: { hiByOffset: { 0: 54 } } });
  const w = a.lawnStatus().water, nd = a.nextDueDay('water'), cells = lwStrip(a);
  const got = {
    text: w.text, hard: w.hard, recommend: w.recommend, next: lw3Next(a), nextDue: nd,
    drops: cells.map(lw3Drops), card: a.cLawnCard(true).includes(a.esc('Cool day (high 54°F) — hold off')),
  };
  ok('LAWN-01/04 tracer: a cool day holds watering and the outlook marks Sunday',
     got.text === 'Cool day (high 54°F) — hold off' && got.hard === true && got.recommend === false
       && got.next === 2 && !!nd && nd.off === 2 && nd.label === 'Sun'
       && cells.length === 7 && got.drops.join() === '0,0,1,0,0,0,0' && got.card === true, got);
}

/* Today's watering status for one fixture, on lw3App. */
function lw3Water(o, k){ setup(lw3App, o); return lw3App.lawnStatus(k || 0).water; }
/* Write one day's high straight into the cached daily array, which makeWx cannot do for null. */
function lw3SetHigh(a, k, v){
  const dy = a.DB.wx.data.daily, i = dy.time.indexOf(dayOff(k));
  dy.temperature_2m_max[i] = v;
  return i;
}
/* Every surface that names a watering day, against nextWaterDay(). An empty list means they agree. */
function lw3Agree(a){
  const k = lw3Next(a), cells = lwStrip(a), nd = a.nextDueDay('water'), w = a.lawnStatus().water, card = a.cLawnCard();
  const drops = cells.map(lw3Drops), total = drops.reduce((s, n) => s + n, 0), bad = [];
  if(k !== null && typeof k !== 'number') bad.push(String(k));
  if(cells.length && total !== (k == null ? 0 : 1)) bad.push('droplets in the strip: ' + total);
  if(cells.length && k != null && drops[k] !== 1) bad.push('no droplet on day ' + k + ': ' + drops.join());
  if(k != null && k >= 1 && !(nd && nd.off === k)) bad.push('nextDueDay: ' + JSON.stringify(nd));
  const markWatered = controlsIn(card).some(c => c.data.action === 'toggleLawnLog' && c.data.which === 'watered');
  if(!w.unknown && w.recommend !== (k === 0)) bad.push('card recommend: ' + w.recommend);
  if(!w.unknown && markWatered !== (k === 0)) bad.push('Mark watered on the card: ' + markWatered);
  if(k !== 1 && card.includes('Watering tomorrow')) bad.push('the heads-up says Watering tomorrow');
  return bad;
}

{
  /* LAWN-01 boundary: the high as the weather card shows it, rounded to a whole °F, against 60. */
  const rows = [[59, true], [59.4, true], [59.5, false], [60, false], [61, false]].map(([hi, holds]) => {
    const w = lw3Water({ mowedDaysAgo: 3, wateredDaysAgo: 4, wx: { hiByOffset: { 0: hi } } });
    const pass = holds ? (w.text === 'Cool day (high 59°F) — hold off' && w.recommend === false && w.hard === true)
                       : (/^Time to water/.test(w.text) && w.recommend === true);
    return { hi, pass, text: w.text, hard: w.hard };
  });
  rows.forEach(r => ok(`LAWN-01: a high of ${r.hi}°F ${r.hi < 59.5 ? 'holds as a cool day (high 59°F), hard' : 'waters as before'}`, r.pass, r));
  /* Pitfall 4: a gap in the forecast is never a cool day. */
  [['null', null], ['the string \'54\'', '54'], ['NaN', NaN], ['-Infinity', -Infinity]].forEach(([label, v]) => {
    setup(lw3App, { mowedDaysAgo: 3, wateredDaysAgo: 4, wx: {} });
    const i = lw3SetHigh(lw3App, 0, v), w = lw3App.lawnStatus().water;
    ok(`LAWN-01 (Pitfall 4): a high of ${label} is not a cool day, and watering is decided as before`,
       i >= 0 && w.recommend === true && /^Time to water/.test(w.text), { i, text: w.text });
  });
  /* D-09: Ian's per-day Override still waters on a cool day. */
  setup(lw3App, { mowedDaysAgo: 3, wateredDaysAgo: 4, wx: { hiByOffset: { 0: 54 } } });
  lw3App.DB.lawnLog[today] = Object.assign(lw3App.DB.lawnLog[today] || {}, { overrideWater: true });
  const ov = lw3App.lawnStatus().water;
  ok('D-09: the Override still waters on a cool day', ov.text === 'Watering anyway (override)' && ov.recommend === true, ov);
}

{
  /* LAWN-04: the day's own forecast holds watering at the season's rainSkip or a 60% chance. Hard. */
  const at = wx => lw3Water({ mowedDaysAgo: 3, wateredDaysAgo: 4, wx });
  const r029 = at({ precipByOffset: { 0: 0.29 } }), r03 = at({ precipByOffset: { 0: 0.3 } });
  const c59 = at({ probByOffset: { 0: 59 } }), c60 = at({ probByOffset: { 0: 60 } });
  ok('LAWN-04: in summer, 0.29" of own-day rain still waters', r029.recommend === true, r029.text);
  ok('LAWN-04: in summer, 0.3" of own-day rain holds, hard', r03.text === 'Rain in the forecast (~0.30") — hold off' && r03.hard === true, r03);
  ok('LAWN-04: a 59% chance still waters', c59.recommend === true, c59.text);
  ok('LAWN-04: a 60% chance holds, hard', c60.text === '60% chance of rain — hold off' && c60.hard === true, c60);
  const both = at({ precipByOffset: { 0: 0.4 }, probByOffset: { 0: 70 } });
  ok('LAWN-01/04: the cool and wet holds are hard holds',
     both.hard === true && lw3Water({ mowedDaysAgo: 3, wateredDaysAgo: 4, wx: { hiByOffset: { 0: 54 } } }).hard === true, both);
}

{
  /* LAWN-04 in spring: rainSkip is 0.5. A fresh instance, because lawnSeason is replaced on it. */
  const sp = loadApp(APP_PATH);
  sp.__sandbox.lawnSeason = () => 'spring';
  setup(sp, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: { precipByOffset: { 0: 0.49 } } });
  const s049 = sp.lawnStatus();
  setup(sp, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: { precipByOffset: { 0: 0.5 } } });
  const s05 = sp.lawnStatus();
  ok('LAWN-04: in spring, 0.49" of own-day rain still waters', s049.season === 'spring' && s049.water.recommend === true, { season: s049.season, text: s049.water.text });
  ok('LAWN-04: in spring, 0.5" of own-day rain holds', s05.season === 'spring' && s05.water.text === 'Rain in the forecast (~0.50") — hold off', { season: s05.season, text: s05.water.text });
}

{
  /* D-08: the precedence documented above waterVerdict, one pair at a time. */
  const t = (o, k) => lw3Water(o, k).text;
  const cases = [
    ['watered recently beats a wet forecast', t({ mowedDaysAgo: 3, wateredDaysAgo: 0, wx: { precipByOffset: { 0: 0.4 } } }), 'Watered today — hold off'],
    ['the day\'s own forecast beats rain that already fell', t({ mowedDaysAgo: 3, wateredDaysAgo: 4, wx: { precipByOffset: { 0: 0.4, '-1': 0.4 } } }), 'Rain in the forecast (~0.40") — hold off'],
    ['rain that already fell beats rain tomorrow', t({ mowedDaysAgo: 3, wateredDaysAgo: 4, wx: { precipByOffset: { '-1': 0.4, 1: 0.6 } } }), 'Rained recently (~0.40") — hold off'],
    ['rain tomorrow beats a cool day', t({ mowedDaysAgo: 3, wateredDaysAgo: 4, wx: { precipByOffset: { 1: 0.6 }, hiByOffset: { 0: 54 } } }), 'Holding off — ~0.60" of rain expected tomorrow'],
    ['a cool day beats the city rule (tomorrow is an even date)', t({ mowedDaysAgo: 3, wateredDaysAgo: 4, wx: { hiByOffset: { 1: 54 } } }, 1), 'Cool day (high 54°F) — hold off'],
  ];
  cases.forEach(([label, got, want]) => ok('D-08: ' + label, got === want, got));
}

{
  /* D-07: the droplet skips held days and is absent when nothing qualifies or nothing is logged.
     The chance fixture mows on day 1 with an older mow, so its 60% day is "too soon" rather than a
     wet mow day; the wet-mark-beside-the-droplet case is the Lawn outlook checks' to make. */
  const fixtures = [
    ['the tracer (54°F today)',              { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: { hiByOffset: { 0: 54 } } },                 2],
    ['cool on days 0 and 2',                 { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: { hiByOffset: { 0: 54, 2: 54 } } },          4],
    ['cool on day 0, a 60% chance on day 2', { mowedDaysAgo: 2, wateredDaysAgo: 7, wx: { hiByOffset: { 0: 54 }, probByOffset: { 2: 60 } } }, 4],
    ['cool on every odd date',               { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: { hiByOffset: { 0: 54, 2: 54, 4: 54, 6: 54 } } }, null],
    ['watering never logged',                { mowedDaysAgo: 3, wateredDaysAgo: null, wx: {} },                                     null],
    ['plain weather, watered a week ago',    { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: {} },                                         0],
  ];
  fixtures.forEach(([label, o, want]) => {
    setup(lw3App, o);
    const k = lw3Next(lw3App), drops = lwStrip(lw3App).map(lw3Drops);
    ok(`D-07: ${label} → the next watering day is ${want}`, k === want, { k, drops: drops.join() });
    if(want === null) ok(`D-07: ${label} → no droplet anywhere in the strip`, drops.length === 7 && drops.every(n => n === 0), drops.join());
    ok(`D-08: ${label} → the strip, the card, the heads-up and the next line agree`, lw3Agree(lw3App).length === 0, lw3Agree(lw3App));
  });
  setup(lw3App, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: {} });
  const card = lw3App.cLawnCard();
  ok('D-08: when nextWaterDay() is 0, Today\'s card holds the Watering block\'s Mark watered button',
     lw3Next(lw3App) === 0 && controlsIn(card).some(c => c.data.action === 'toggleLawnLog' && c.data.which === 'watered'),
     { k: lw3Next(lw3App) });
}

/* ── D-06: the Lawn outlook. One strip cell, read as its mark row, its label and its colour. ── */
function lw3Cell(cell){
  const mark = (/<div style="font-size:16px;margin:3px 0">([\s\S]*?)<\/div>/.exec(cell || '') || [])[1];
  const lab = /<div style="font-size:9px;font-weight:700;color:([^"]*)">([^<]*)<\/div>/.exec(cell || '') || [];
  const span = /<span style="([^"]*)">([^<]*)<\/span>/.exec(mark || '');
  return { mark, color: lab[1], label: lab[2], pairStyle: span ? span[1] : null, pairText: span ? span[2] : null,
           highlighted: (cell || '').includes('var(--accent-muted)') };
}
/* The phrase the outlook's water line opens with: the same `drop` icon the heads-up uses. */
const lw3DropIcon = require('vm').runInContext("ph('drop','lead')", lw3App.__sandbox);

{
  const a = lw3App;
  setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: { hiByOffset: { 0: 54 } } });
  const html = a.mowOutlookHTML();
  ok('D-06: the strip\'s kicker reads Lawn outlook', html.includes('Lawn outlook') && !html.includes('Mowing outlook'), html.slice(0, 120));

  /* A wet mow day that is not the water day: UMBRELLA, "wet", no droplet. */
  setup(a, { mowedDaysAgo: 9, wateredDaysAgo: 0, wx: { probByOffset: { 0: 55 } } });
  const wet0 = lw3Cell(lwStrip(a)[0]);
  ok('D-06: a wet day that is not the water day shows UMBRELLA labelled wet, with no droplet',
     lw3Next(a) === 2 && a.mowForecast().days[0].blocked === 'wet' && wet0.mark === LW3_UMB && wet0.label === 'wet'
       && wet0.color === 'var(--chart)' && lw3Drops(lwStrip(a)[0] || '') === 0, wet0);
  ok('D-08: with a wet mow day in the strip, the strip, the card, the heads-up and the next line still agree', lw3Agree(a).length === 0, lw3Agree(a));

  /* Pair cells. Watered today, so the water day is day 2; mowed 6 days ago, so day 2 is the mow day
     unless the weather blocks it. */
  const pairs = [
    ['a mow day',            {},                          'ok',   LW3_TRACTOR, 'both',  'var(--flag-fg)'],
    ['a wet mow-blocked day', { probByOffset: { 2: 55 } }, 'wet',  LW3_UMB,     'water', 'var(--pull-fg)'],
    ['a hot mow-blocked day', { hotFrom: { 2: 8 } },       'hot',  LW3_FIRE,    'water', 'var(--pull-fg)'],
  ];
  pairs.forEach(([label, wx, mowState, icon, want, color]) => {
    setup(a, { mowedDaysAgo: 6, wateredDaysAgo: 0, wx });
    const d2 = a.mowForecast().days[2], c = lw3Cell(lwStrip(a)[2]);
    const isState = mowState === 'ok' ? d2.ok === true : d2.blocked === mowState;
    ok(`D-06: ${label} that is also the water day pairs its mark with the droplet at 12px, nowrap, labelled ${want}`,
       lw3Next(a) === 2 && isState && c.pairText === icon + LW3_DROP && /(^|;)font-size:12px(;|$)/.test(c.pairStyle || '')
         && /(^|;)white-space:nowrap(;|$)/.test(c.pairStyle || '') && c.label === want && c.color === color,
       { next: lw3Next(a), mow: d2.ok ? 'ok' : d2.blocked, cell: c });
    ok(`D-08: ${label} paired with the water day → the surfaces agree`, lw3Agree(a).length === 0, lw3Agree(a));
  });

  /* A water day with no mow mark: the droplet alone at 16px. The tracer's day 2 is "not due". */
  setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: { hiByOffset: { 0: 54 } } });
  const alone = lw3Cell(lwStrip(a)[2]);
  ok('D-06: a water day with no mow mark shows the droplet alone at 16px, labelled water in var(--pull-fg)',
     alone.mark === LW3_DROP && alone.label === 'water' && alone.color === 'var(--pull-fg)', alone);
  /* The next-mow highlight stays on the mow day (day 5 here) and never moves to the water day. */
  const lit = lwStrip(a).map((c, k) => lw3Cell(c).highlighted ? k : -1).filter(k => k >= 0);
  ok('D-06: the next-mow highlight sits on exactly one cell, the next mow day, never the water day',
     lit.length === 1 && lit[0] === a.mowForecast().next.k && lit[0] !== lw3Next(a), { lit, mow: a.mowForecast().next.k, water: lw3Next(a) });

  /* S1 water line, after the mow line, with the drop icon. */
  const line = '<div style="font-size:13px;line-height:1.5;margin-top:4px">' + lw3DropIcon;
  const sun = a.mowOutlookHTML();
  ok('D-07: the water line reads Expect to water Sunday (Aug 9), after the mow line, with the drop icon',
     sun.includes(line + 'Expect to water <strong>Sunday</strong> (Aug 9) — before noon or after 6pm</div>')
       && sun.indexOf('Expect to water') > sun.indexOf('Expect to mow') && sun.indexOf('Expect to mow') >= 0,
     sun.replace(/<svg[\s\S]*?<\/svg>/g, '').slice(0, 400));
  setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: {} });
  const tod = a.mowOutlookHTML();
  ok('D-07: on a watering day the line reads today, with no date',
     lw3Next(a) === 0 && tod.includes(line + 'Expect to water <strong>today</strong> — before noon or after 6pm</div>'),
     tod.replace(/<svg[\s\S]*?<\/svg>/g, '').slice(0, 400));
  setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: { hiByOffset: { 0: 54, 2: 54, 4: 54, 6: 54 } } });
  ok('D-07: with no watering day in the forecast there is no water line', lw3Next(a) === null && !a.mowOutlookHTML().includes('Expect to water'), lw3Next(a));

  /* UI-SPEC Open Question 1: no mow ever logged hides the strip, and the water line still shows. */
  setup(a, { mowedDaysAgo: null, wateredDaysAgo: 7, wx: {} });
  const unk = a.mowOutlookHTML();
  ok('LAWN-04: with no mow ever logged the strip stays hidden and the water line still renders',
     unk.includes('Lawn outlook') && lwStrip(a).length === 0 && unk.includes('Expect to water <strong>today</strong>'),
     unk.replace(/<svg[\s\S]*?<\/svg>/g, '').slice(0, 400));

  /* S1 footnote: its numbers come from the constants and SEASON_RULES. */
  setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: {} });
  const foot = a.mowOutlookHTML();
  const summerBits = ['high under ' + a.COOL_DAY_F + '°F', 'rain of 0.3"', a.WET_CHANCE_PCT + '% chance', '85°F window'];
  ok('D-06: the summer footnote states the cool-day, rain, chance and heat rules',
     a.COOL_DAY_F === 60 && a.WET_CHANCE_PCT === 60 && summerBits.every(b => foot.includes(b)), summerBits.filter(b => !foot.includes(b)));
}

{
  const fa = loadApp(APP_PATH);
  fa.__sandbox.lawnSeason = () => 'fall';
  setup(fa, { mowedDaysAgo: 3, wateredDaysAgo: 7, wx: {} });
  const foot = fa.mowOutlookHTML();
  ok('D-06: the fall footnote states rain of 0.5" and the heat window', foot.includes('rain of 0.5"') && foot.includes('heat window'),
     foot.replace(/<svg[\s\S]*?<\/svg>/g, '').slice(-500));
}

/* ── LAWN-03 / LAWN-05: the rain, mowing and watering Ian logged, where he looks back at his days ──
   Under the frozen clock (Fri 7 Aug 2026) Week in Review shows Mon 3 Aug to Sun 9 Aug: row 3 is
   yesterday (Thu 6 Aug), row 4 is today and rows 5 and 6 are future. Lawn history lists today first,
   then the 13 days before it. Glyphs are built from escapes. */
const LW4_RAIN = '\u{1F327}\uFE0F';
const LW4_WEEK_ROW = '<div style="padding:9px 0;border-bottom:1px solid var(--border-3)">';
/* The seven day rows of renderWeekReview(), Mon … Sun. Empty when the view is not exported. */
function lwWeekRows(a){
  const html = typeof a.renderWeekReview === 'function' ? a.renderWeekReview() : '';
  return html.split(LW4_WEEK_ROW).slice(1);
}
/* The 14 .hist-item rows of lawnHistory(), today first. Each string starts just after `class="hist-item"`. */
function lwHistRows(a){
  return a.lawnHistory().split('<div class="hist-item"').slice(1);
}
/* The three Week in Review tags, exactly as S4 writes them. */
const LW4_MOWED = '<span style="font-size:11px">' + LW3_TRACTOR + ' Mowed</span>';
const LW4_WATERED = '<span style="font-size:11px">' + LW3_DROP + ' Watered</span>';
function lw4RainTag(amt){ return '<span style="font-size:11px" title="Estimated rainfall">' + LW4_RAIN + ' ' + amt + '"</span>'; }

{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  a.DB.lawnLog[dayOff(-1)] = { mowed: true, watered: true };
  a.DB.lawnLog[dayOff(-2)] = { mowed: 'false', watered: false, overrideWater: true };
  a.DB.rainLog = [{ date: dayOff(-1), inches: 0.42, mtime: 1 }];
  const rows = lwWeekRows(a), thu = rows[3] || '', wed = rows[2] || '';
  const iM = thu.indexOf(LW4_MOWED), iW = thu.indexOf(LW4_WATERED), iR = thu.indexOf(lw4RainTag('0.42'));
  const wedHas = [' Mowed', ' Watered', LW4_RAIN].filter(s => wed.includes(s));
  ok('LAWN-05 tracer: a logged mow, a watering and a saved rain row show in Week in Review',
     rows.length === 7 && iM >= 0 && iW > iM && iR > iW && wedHas.length === 0,
     { rows: rows.length, iM, iW, iR, wedHas });
}

/* Lawn history's rain mark and its source note (UI-SPEC S3), as the contract writes them. */
const LW4_HIST_MARK = '<span style="font-size:11px;color:var(--text-2);white-space:nowrap" title="Estimated rainfall">';
const LW4_NOTE = LW4_RAIN + ' is each day\u2019s rainfall from the weather service (an estimate, not a rain gauge), saved once the day is over.';
const LW4_NOTE_P = '<p class="muted" style="font-size:11px;margin:-4px 0 8px">';
const lw4A = loadApp(APP_PATH);
/* A blank DB on lw4A with rain rows { dayOffset: inches } and lawnLog days { iso: day }. */
function lw4Set(rain, lawn){
  lw4A.DB = lw4A.blank();
  Object.keys(rain || {}).forEach(k => lw4A.DB.rainLog.push({ date: dayOff(+k), inches: rain[k], mtime: 1 }));
  Object.assign(lw4A.DB.lawnLog, lawn || {});
  return lw4A;
}
/* The history mark for an amount, exactly as S3 writes it. */
function lw4HistMark(amt){ return LW4_HIST_MARK + LW4_RAIN + ' ' + amt + '"</span>'; }

{
  const a = lw4Set({ '-1': 0.42, '-3': 0.1 });
  const h = lwHistRows(a), html = a.lawnHistory();
  ok('LAWN-03: Lawn history shows 0.42" beside yesterday in an 11px, var(--text-2), nowrap span titled Estimated rainfall',
     (h[1] || '').includes(lw4HistMark('0.42')), (h[1] || '').replace(/<button[\s\S]*?<\/button>/g, '').slice(0, 400));
  ok('LAWN-03: a day of exactly 0.1" shows 0.10"', (h[3] || '').includes(lw4HistMark('0.10')),
     (h[3] || '').replace(/<button[\s\S]*?<\/button>/g, '').slice(0, 400));
  const introEnd = html.indexOf('(* = logged against an override.)</p>') + '(* = logged against an override.)</p>'.length;
  const noteAt = html.indexOf(LW4_NOTE_P + LW4_NOTE + '</p>');
  ok('LAWN-03: the source note renders exactly once, directly under the intro paragraph',
     html.split(LW4_NOTE).length - 1 === 1 && noteAt > 0 && /^\s*$/.test(html.slice(introEnd, noteAt)),
     { count: html.split(LW4_NOTE).length - 1, introEnd, noteAt });
  const LEFT = '<span style="display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;min-width:0">';
  const PILLS = '<span style="display:flex;gap:6px;flex:none">';
  const bad = h.map((r, i) => (/^ style="gap:8px">/.test(r) && r.includes(LEFT) && r.includes(PILLS) && r.indexOf(LEFT) < r.indexOf(PILLS)) ? null : i)
    .filter(i => i !== null);
  ok('LAWN-03: each history row has gap:8px, a wrapping left group (date and mark) and a flex:none pills group',
     h.length === 14 && bad.length === 0, { rows: h.length, bad });
  ok('LAWN-03: the mark sits in the left group, before the pills', (h[1] || '').indexOf(LW4_RAIN) > (h[1] || '').indexOf(LEFT)
     && (h[1] || '').indexOf(LW4_RAIN) < (h[1] || '').indexOf(PILLS));
  ok('LAWN-03: history rows stay newest first, each mark in its own day\'s row',
     h.map(r => r.includes(LW4_RAIN) ? 1 : 0).join('') === '01010000000000', h.map(r => r.includes(LW4_RAIN) ? 1 : 0).join(''));
}

/* The 0.1" boundary on both surfaces, decided on the stored number before toFixed(2). */
[[0.096, null], [0.099, null], [0.1, '0.10'], [0.11, '0.11']].forEach(([v, want]) => {
  const a = lw4Set({ '-1': v });
  const hist = lwHistRows(a)[1] || '', week = lwWeekRows(a)[3] || '';
  const got = { hist: hist.includes(LW4_RAIN), week: week.includes(LW4_RAIN),
                histAmt: !!want && hist.includes(lw4HistMark(want)), weekAmt: !!want && week.includes(lw4RainTag(want)) };
  ok('LAWN-03: ' + v + '" ' + (want ? 'is marked ' + want + '"' : 'shows no mark') + ' in Lawn history and Week in Review',
     want ? got.histAmt && got.weekAmt : !got.hist && !got.week, got);
});
{
  const a = lw4Set({ '-1': 0.05 });
  const html = a.lawnHistory(), week = a.renderWeekReview();
  ok('LAWN-03: a 0.05" row is kept but unmarked, and with no mark there is no source note',
     a.DB.rainLog.length === 1 && a.DB.rainLog[0].inches === 0.05 && !html.includes(LW4_RAIN) && !week.includes(LW4_RAIN)
       && !html.includes('is each day'), { rows: a.DB.rainLog.length, note: html.includes('is each day') });
  const none = lw4Set({}).lawnHistory();
  ok('LAWN-03: with no rain rows at all there is no mark and no source note', !none.includes(LW4_RAIN) && !none.includes('is each day'));
  const t = lw4Set({ '0': 0.5 });
  ok('LAWN-03: a row dated today at 0.5" never marks today\'s history row', !(lwHistRows(t)[0] || '').includes(LW4_RAIN)
     && !t.lawnHistory().includes('is each day'));
}

/* D-04: a soft-deleted row shows nothing on either surface. */
{
  const a = lw4Set({});
  a.DB.rainLog = [{ date: dayOff(-1), inches: 0.5, mtime: 1, deletedAt: 5 }];
  ok('D-04: a soft-deleted rain row at 0.5" shows no mark in Lawn history and no tag in Week in Review',
     !(lwHistRows(a)[1] || '').includes(LW4_RAIN) && !(lwWeekRows(a)[3] || '').includes(LW4_RAIN));
}

/* T-11-30: a hand-edited backup can put anything in a row; none of it reaches the screen. */
[['a markup string', EVIL], ['NaN', NaN], ['Infinity', Infinity], ['-1', -1], ['41', 41]].forEach(([name, v]) => {
  const a = lw4Set({});
  a.DB.rainLog = [{ date: dayOff(-1), inches: v, mtime: 1 }];
  const html = a.lawnHistory(), week = a.renderWeekReview();
  ok('D-13: a rain amount of ' + name + ' shows no mark or tag and no raw markup',
     !html.includes(LW4_RAIN) && !week.includes(LW4_RAIN) && !html.includes('<img') && !week.includes('<img'),
     { hist: html.includes(LW4_RAIN), week: week.includes(LW4_RAIN), img: html.includes('<img') || week.includes('<img') });
});
{
  const a = lw4Set({});
  a.DB.rainLog = [{ date: EVIL, inches: 0.5, mtime: 1 }];
  const html = a.lawnHistory(), week = a.renderWeekReview();
  ok('D-13: a rain row whose date is a markup string puts nothing in either output',
     !html.includes(LW4_RAIN) && !week.includes(LW4_RAIN) && !html.includes('<img') && !week.includes('<img') && !html.includes('onerror') && !week.includes('onerror'));
}

/* D-13: only an explicit true shows a lawn tag. */
[['an explicit false', { mowed: false, watered: false }], ['the override keys', { overrideMow: true, overrideWater: true }],
 ['a non-object day', 'x'], ['a missing day', undefined], ['stored strings and numbers', { mowed: 'false', watered: 1 }]].forEach(([name, day]) => {
  const a = lw4Set({}, day === undefined ? {} : { [dayOff(-1)]: day });
  const w = lwWeekRows(a)[3] || '';
  ok('D-13: ' + name + ' renders no Mowed or Watered tag', !w.includes(' Mowed</span>') && !w.includes(' Watered</span>'),
     w.replace(/<svg[\s\S]*?<\/svg>/g, '').slice(0, 300));
});
{
  const a = lw4Set({ '1': 0.5 }, { [dayOff(1)]: { mowed: true, watered: true } });
  const w = lwWeekRows(a)[5] || '';
  ok('D-13: a future day with a mow, a watering and 0.5" of rain shows no tag',
     !w.includes(' Mowed</span>') && !w.includes(' Watered</span>') && !w.includes(LW4_RAIN));
}

/* LAWN-05: all three, in order, after the existing tags. */
{
  const a = lw4Set({ '-1': 0.42 }, { [dayOff(-1)]: { mowed: true, watered: true } });
  a.DB.hobbyLog.push({ date: dayOff(-1), item: 'Chess', mtime: 1 });
  a.DB.weights.push({ date: dayOff(-1), value: 180, mtime: 1 });
  const w = lwWeekRows(a)[3] || '';
  const at = { hobby: w.indexOf('Chess'), weight: w.indexOf('\u2696'), mowed: w.indexOf(LW4_MOWED),
               watered: w.indexOf(LW4_WATERED), rain: w.indexOf(lw4RainTag('0.42')) };
  ok('LAWN-05: a day that is mowed, watered and rainy shows all three tags, in that order, after the existing tags',
     at.hobby >= 0 && at.weight > at.hobby && at.mowed > at.weight && at.watered > at.mowed && at.rain > at.watered, at);
}

/* D-11: the tags show all year; the Lawn history list stays hidden off-season. */
{
  const a = loadApp(APP_PATH);
  setup(a, { mowedDaysAgo: 3, wx: {} });
  a.DB.lawnLog[dayOff(-1)] = { mowed: true, watered: true };
  a.DB.rainLog = [{ date: dayOff(-1), inches: 0.42, mtime: 1 }];
  const inSeason = a.viewLawn().includes('Past 2 weeks');
  a.__sandbox.lawnSeason = () => null;
  const w = lwWeekRows(a)[3] || '';
  ok('D-11: off-season, Week in Review still shows Mowed, Watered and the rain',
     w.includes(LW4_MOWED) && w.includes(LW4_WATERED) && w.includes(lw4RainTag('0.42')));
  ok('D-11: off-season, Care → Lawn keeps the Lawn history list hidden (it shows in season)',
     inSeason && !a.viewLawn().includes('Past 2 weeks'), { inSeason });
}

/* T-11-32: no tag or mark is a control. */
{
  const a = lw4Set({ '-1': 0.42, '-3': 0.1 }, { [dayOff(-1)]: { mowed: true, watered: true } });
  const pills = controlsIn(a.lawnHistory()).filter(c => c.data.action === 'toggleLawnLog' && c.data.which === 'watered');
  const withData = { hist: controlsIn(a.lawnHistory()).length, week: controlsIn(a.renderWeekReview()).length };
  const b = lw4Set({});
  const without = { hist: controlsIn(b.lawnHistory()).length, week: controlsIn(b.renderWeekReview()).length };
  ok('D-13: the 14 watered pills still count 14 with distinct dates, and the tags and marks add no control',
     pills.length === 14 && new Set(pills.map(c => c.data.iso)).size === 14
       && withData.hist === without.hist && withData.week === without.week, { pills: pills.length, withData, without });
}

/* LAWN-05 idempotency: a render writes nothing. */
{
  const a = lw4Set({ '-1': 0.42 }, { [dayOff(-1)]: { mowed: true, watered: true } });
  a.saveLocal();
  const realPush = a.__sandbox.schedulePush, spy = spyPushes(a);
  const blob = JSON.stringify(a.__stored()), up = a.DB.updatedAt;
  const w1 = a.renderWeekReview(), w2 = a.renderWeekReview(), h1 = a.lawnHistory(), h2 = a.lawnHistory();
  ok('LAWN-05: rendering Week in Review and Lawn history twice gives identical HTML, and nothing is stored or pushed',
     w1 === w2 && h1 === h2 && JSON.stringify(a.__stored()) === blob && a.DB.updatedAt === up && spy.n === 0,
     { week: w1 === w2, hist: h1 === h2, blob: JSON.stringify(a.__stored()) === blob, updatedAt: a.DB.updatedAt === up, pushes: spy.n });
  a.__sandbox.schedulePush = realPush;
}

/* LAWN-05 concurrency: data arriving by sync shows on the next render; nothing is cached. */
{
  const a = lw4Set({});
  const before = { week: lwWeekRows(a)[3] || '', hist: lwHistRows(a)[1] || '' };
  const other = clone(a.DB);
  other.updatedAt = (+a.DB.updatedAt || 0) + 1000;
  other.rainLog.push({ date: dayOff(-1), inches: 0.42, mtime: 2 });
  other.lawnLog[dayOff(-1)] = { mowed: true };
  a.DB = a.mergeDB(clone(a.DB), other, false);
  const w = lwWeekRows(a)[3] || '', h = lwHistRows(a)[1] || '';
  ok('LAWN-05: a rain row and a mow that arrive by sync show on the next render',
     !before.week.includes(LW4_RAIN) && !before.hist.includes(LW4_RAIN)
       && w.includes(LW4_MOWED) && w.includes(lw4RainTag('0.42')) && h.includes(lw4HistMark('0.42')),
     { mowed: w.includes(LW4_MOWED), tag: w.includes(lw4RainTag('0.42')), mark: h.includes(lw4HistMark('0.42')) });
}

/* D-04: one reader. Comments stripped, so a sentence about DB.rainLog cannot pass or fail this. */
{
  const strip = f => String(f).replace(/\/\*[\s\S]*?\*\//g, '');
  const wk = strip(lw4A.renderWeekReview), hi = strip(lw4A.lawnHistory), rd = strip(lw4A.rainByDate);
  ok('D-04: Week in Review and Lawn history read rain only through rainByDate(), which reads liveOf(\'rainLog\')',
     !/DB\.rainLog/.test(wk) && !/DB\.rainLog/.test(hi) && /rainByDate\(\)/.test(wk) && /rainByDate\(\)/.test(hi)
       && rd.includes("liveOf('rainLog')") && !/DB\.rainLog/.test(rd),
     { wk: /DB\.rainLog/.test(wk), hi: /DB\.rainLog/.test(hi), rd: rd.slice(0, 120) });
  ok('D-13: no render path writes: rainByDate, renderWeekReview and lawnHistory call no save(), saveLocal() or touch()',
     [wk, hi, rd].every(s => !/\b(save|saveLocal|touch)\(/.test(s)));
}

console.log('\n── Phase 11 code review fixes (11-REVIEW.md) ──');
/* WR-01 (D-07, D-08): a cache fetched yesterday, kept on screen while the fetch backs off (D-15),
   covers only today through today+5. With every covered day held, the projections used to fall
   through to day 6, which has no forecast at all, and name it as a watering day. */
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank();
  const wet = {}; for(let n = -3; n <= 6; n++) wet[n] = 70;
  setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 4, wx: { todayISO: dayOff(-1), probByOffset: wet } });
  const html = a.mowOutlookHTML();
  const got = { covered: [0, 1, 2, 3, 4, 5, 6].map(k => a.lawnStatus(k).havewx).join(), next: lw3Next(a),
                nextDue: a.nextDueDay('water'), waterLine: html.includes('Expect to water'), drops: lw3Drops(html), agree: lw3Agree(a) };
  ok('Phase 11 WR-01 (D-07): with every covered day held, nextWaterDay, nextDueDay and the water line stay silent past a yesterday cache',
     got.covered === 'true,true,true,true,true,true,false' && got.next === null && got.nextDue === null
       && !got.waterLine && got.drops === 0 && got.agree.length === 0, got);
  /* Guard: the last day the cache covers is still named. Day 4 (an odd date) is dry; 0..3 are wet. */
  const dry = {}; for(let n = -3; n <= 4; n++) dry[n] = 70;
  setup(a, { mowedDaysAgo: 3, wateredDaysAgo: 4, wx: { todayISO: dayOff(-1), probByOffset: dry } });
  const nd = a.nextDueDay('water');
  ok('Phase 11 WR-01 guard: the last day a yesterday cache covers is still the next watering day, on every surface',
     lw3Next(a) === 4 && !!nd && nd.off === 4 && a.mowOutlookHTML().includes('Expect to water') && lw3Agree(a).length === 0,
     { next: lw3Next(a), nextDue: nd, agree: lw3Agree(a) });
}

/* WR-02 (RESEARCH Pitfall 5, widened by D-12): Today fetches all year and is the landing tab, so Ian
   can open the app and tap Train → Log while the fetch is in flight. When it settled, fetchWeather
   rendered whatever tab was open, rebuilding the workout mid-set. Renders are counted through the
   vm global, which every internal render() call resolves through. */
function lwCountRenders(a){
  const real = a.__sandbox.render, log = [];
  a.__sandbox.render = function(){ log.push(a.TAB); return real.apply(this, arguments); };
  return log;
}
asyncBlock('Phase 11 WR-02: a weather fetch never rebuilds Train → Log', async () => {
  const a = loadApp(APP_PATH, null, { fetch: lwRes(makeWx({ todayISO: today, pastDays: 14 }).data) });
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  const renders = lwCountRenders(a);
  a.go('today');
  const started = a.weatherFetching;
  a.go('train'); a.setSub('log');
  renders.length = 0;
  await lwTicks(10);
  ok('Phase 11 WR-02: a fetch started on Today that settles on Train → Log does not render the Log tab',
     started === true && a.__fetchCalls() === 1 && a.weatherFetching === false && !!a.DB.wx && renders.length === 0,
     { started, calls: a.__fetchCalls(), cached: !!a.DB.wx, renders });

  /* Guard: a fetch that settles on a weather screen still renders it, so the forecast appears. */
  const b = loadApp(APP_PATH, null, { fetch: lwRes(makeWx({ todayISO: today, pastDays: 14 }).data) });
  b.DB = b.blank(); lwLawn(b); b.DB.wx = null;
  const bRenders = lwCountRenders(b);
  b.go('care'); b.setSub('lawn');
  bRenders.length = 0;
  await lwTicks(10);
  ok('Phase 11 WR-02 guard: a fetch that settles on Care → Lawn renders it once with the forecast',
     b.__fetchCalls() === 1 && !!b.DB.wx && bRenders.length >= 1 && bRenders.every(t => t === 'care'),
     { calls: b.__fetchCalls(), renders: bRenders });
});

/* WR-03 (D-14): coming back online away from a weather screen made no fetch, rightly, but left the
   backoff armed, so the next visit to Care → Lawn or Today refused to retry for up to 60 minutes. */
asyncBlock('Phase 11 WR-03: online away from a weather screen retries on the next visit', async () => {
  let online = false;
  const body = makeWx({ todayISO: today, pastDays: 14 }).data;
  const a = loadApp(APP_PATH, null, { fetch: () => { if(!online) throw new TypeError('offline'); return { ok:true, status:200, json: async () => body }; } });
  a.DB = a.blank(); lwLawn(a); a.DB.wx = null;
  a.go('care'); a.setSub('lawn'); await lwTicks(10);
  a.WXFAIL.retryAt = 0; a.render(); await lwTicks(10);
  a.WXFAIL.retryAt = 0; a.render(); await lwTicks(10);
  const failed = { n: a.WXFAIL.n, waitMin: (a.WXFAIL.retryAt - Date.now()) / 60000 };
  a.go('train'); a.setSub('log');
  online = true;
  const c0 = a.__fetchCalls();
  lwOnline(a).forEach(fn => fn());
  await lwTicks(10);
  const onLog = a.__fetchCalls() - c0;
  a.go('care'); a.setSub('lawn'); await lwTicks(10);
  ok('Phase 11 WR-03: online on Train → Log fetches nothing there, and the next Care → Lawn visit retries at once and succeeds',
     failed.n === 3 && failed.waitMin === 60 && onLog === 0 && a.__fetchCalls() === c0 + 1 && a.WXFAIL.n === 0 && !!a.DB.wx,
     { failed, onLog, after: a.__fetchCalls() - c0, n: a.WXFAIL.n, cached: !!a.DB.wx });

  /* Guard: with no failure, going online anywhere leaves the hourly gate alone. */
  const b = loadApp(APP_PATH);
  setup(b, { wx: {} });
  b.DB.wx.lat = b.DB.lawn.lat; b.DB.wx.lon = b.DB.lawn.lon;
  b.go('train'); b.setSub('log');
  lwOnline(b).forEach(fn => fn());
  await lwTicks(10);
  b.go('care'); b.setSub('lawn'); await lwTicks(10);
  ok('Phase 11 WR-03 guard: online with no failure makes no fetch on the next visit to a fresh cache',
     b.WXFAIL.n === 0 && b.WXFAIL.retryAt === 0 && b.__fetchCalls() === 0, { n: b.WXFAIL.n, calls: b.__fetchCalls() });
});

/* IN-02 (D-13): Week in Review reads a lawn flag only when it is exactly true, but the Lawn history
   pills, the scheduler (daysSinceLawn, the overrides), the card's buttons and the toggles read it as
   truthy. A hand-edited backup storing 'false' or 1 read as logged in one place and not the other.
   Every reader now agrees with Week in Review and the export. */
function lwFlagReads(a){
  const hist = lwHistRows(a), st = a.lawnStatus(), card = a.cLawnCard(true), week = a.renderWeekReview();
  const pillsOn = r => (r || '').split('background:var(--accent-muted)').length - 1;
  return { histToday: pillsOn(hist[0]), histYesterday: pillsOn(hist[1]),
           weekMowed: week.includes(' Mowed</span>'), weekWatered: week.includes(' Watered</span>'),
           dsWatered: a.__sandbox.daysSinceLawn('watered'), dsMowed: a.__sandbox.daysSinceLawn('mowed'),
           overrideWater: st.water.override, overrideMow: st.mow.override,
           markWatered: card.includes('Mark watered'), markMowed: card.includes('Mark mowed') };
}
{
  const a = loadApp(APP_PATH);
  a.DB = a.blank(); lwLawn(a); a.DB.wx = makeWx({ todayISO: today });
  a.DB.lawnLog = { [dayOff(-1)]: { mowed: 'false', watered: 1 }, [today]: { overrideWater: 'false', overrideMow: 1, watered: 'yes' } };
  const got = lwFlagReads(a);
  ok('Phase 11 IN-02 (D-13): a stored \'false\', 1 or \'yes\' reads as not logged in Lawn history, the scheduler, the overrides, the card and Week in Review',
     got.histToday === 0 && got.histYesterday === 0 && !got.weekMowed && !got.weekWatered
       && got.dsWatered === Infinity && got.dsMowed === Infinity && got.overrideWater === false && got.overrideMow === false
       && got.markWatered && got.markMowed, got);
  a.toggleLawnLog('watered');
  a.__sandbox.document.getElementById('lawn-past-date').value = dayOff(-1);
  a.__sandbox.logLawnPastDate('mowed');
  ok('Phase 11 IN-02: tapping Mark watered on a stored \'yes\' logs it, and the date picker logs over a stored \'false\'',
     a.DB.lawnLog[today].watered === true && a.DB.lawnLog[dayOff(-1)].mowed === true,
     { today: a.DB.lawnLog[today], yesterday: a.DB.lawnLog[dayOff(-1)] });

  /* Guard: an explicit true still reads as logged everywhere. */
  a.DB.lawnLog = { [dayOff(-1)]: { mowed: true, watered: true }, [today]: { overrideWater: true, overrideMow: true } };
  const on = lwFlagReads(a);
  ok('Phase 11 IN-02 guard: an explicit true still reads as logged in every reader',
     on.histYesterday === 2 && on.weekMowed && on.weekWatered && on.dsWatered === 1 && on.dsMowed === 1
       && on.overrideWater === true && on.overrideMow === true, on);
}

/* IN-03: rainByDate coerced the stored amount, so true read as 1.00" and '0.42' or [0.42] as 0.42,
   while recordRain only ever writes a number. The reader now refuses what the writer would refuse,
   in both views that show rain, and a fetch replaces such a row with the real reading. */
[['true', true], ['the string \'0.42\'', '0.42'], ['the array [0.42]', [0.42]]].forEach(([name, v]) => {
  const a = lw4Set({});
  a.DB.rainLog = [{ date: dayOff(-1), inches: v, mtime: 1 }];
  const html = a.lawnHistory(), week = a.renderWeekReview();
  ok('Phase 11 IN-03: a stored rain amount of ' + name + ' is refused by rainByDate and shows in neither Lawn history nor Week in Review',
     !a.rainByDate().has(dayOff(-1)) && !html.includes(LW4_RAIN) && !week.includes(LW4_RAIN),
     { read: a.rainByDate().get(dayOff(-1)), hist: html.includes(LW4_RAIN), week: week.includes(LW4_RAIN) });
});
{
  const a = lw4Set({});
  a.DB.rainLog = [{ date: dayOff(-1), inches: '0.42', mtime: 1 }];
  const daily = makeWx({ todayISO: today, precipByOffset: { '-1': 0.42 } }).data.daily;
  const changed = a.recordRain(daily), row = a.DB.rainLog.find(r => r.date === dayOff(-1));
  ok('Phase 11 IN-03: a fetch replaces a stored \'0.42\' with the number 0.42 and touches it, so the day shows again',
     changed === true && row.inches === 0.42 && row.mtime > 1 && a.rainByDate().get(dayOff(-1)) === 0.42
       && (lwHistRows(a)[1] || '').includes(lw4HistMark('0.42')),
     { changed, row });
  /* Guard (D-03): a stored number that matches the reading writes nothing. */
  const b = lw4Set({});
  b.DB.rainLog = [-3, -2, -1].map(k => ({ date: dayOff(k), inches: k === -1 ? 0.42 : 0, mtime: 1 }));
  const same = b.recordRain(daily), brow = b.DB.rainLog.find(r => r.date === dayOff(-1));
  ok('Phase 11 IN-03 guard: an unchanged numeric amount writes nothing, and a stored 0.42 still reads and shows',
     same === false && brow.mtime === 1 && b.rainByDate().get(dayOff(-1)) === 0.42 && (lwHistRows(b)[1] || '').includes(lw4HistMark('0.42')),
     { same, row: brow });
}

/* REG-01: nothing in the whole suite run — boot, merge, render, the smoke-draw — may ever mutate
   COLLECTIONS. Recompute the same snapshot taken right after boot and diff it against
   REGISTRY_AT_START, naming only the collections that differ. */
{
  const endSnapshot = JSON.parse(snapshotRegistry(app.COLLECTIONS));
  const startSnapshot = JSON.parse(REGISTRY_AT_START);
  const diffNames = Object.keys(startSnapshot).filter(name => JSON.stringify(startSnapshot[name]) !== JSON.stringify(endSnapshot[name]));
  ok('registry: never mutated by boot, merge or render (REG-01)', diffNames.length === 0, diffNames);
}

console.log('\n── JNT: joint and tendon resilience day (JNT-01..06) ──');
/* Phase 11.1. Every Joints draft here is built through the app's own startWorkout (draftFor gives one
   blank set per slot and never sets `_off`). Cards are found by their pickEx data-i, never by position:
   the optional throw draws first. populatedDB never gains a Joints session; each check seeds its own. */
const JN = 'SPECIALIZED — JOINTS';
function jnCard(html, i){
  return String(html || '').split('<div class="ex-card">').find(c => c.includes(`data-action="pickEx" data-i="${i}"`)) || '';
}
function jnQuiet(html){
  return String(html || '').split('<div class="ex-card">').find(c => c.includes('data-action="addOptionalSlot"')) || '';
}
function jnApp(seed){
  const a = loadApp(APP_PATH);
  a.DB = populatedDB(a);
  a.DB.routineMode = '4day';
  if(seed) seed(a);
  return a;
}
function jnStart(a){
  a.DB.draft = null;
  a.__sandbox.startWorkout(JN);
  return a.DB.draft;
}
/* One app instance whose inline script has its first `find` replaced by `replace`. `changed` says the
   text was there to replace, so a renamed substring fails the check instead of passing it. */
function jnMutant(find, replace){
  let changed = false;
  const a = loadApp(APP_PATH, null, { transform: code => {
    const i = code.indexOf(find);
    if(i < 0) return code;
    changed = true;
    return code.slice(0, i) + replace + code.slice(i + find.length);
  } });
  return { a, changed };
}
/* A finished Joints session as a stored row: an id, a dayOff date, an endedAt and empty extras. */
function jnSession(id, n, entries){
  return { id, workout: JN, date: dayOff(n), endedAt: 100 + id.length, extras: {}, entries };
}
const jnLiveAliases = a => (a.DB.exercises || []).filter(r => r && !r.deletedAt).flatMap(r => r.aliases || []);

{
  const r = {};
  let threw = null;
  try {
    const a = f2Today(f2SeedSpecialized);
    const st = controlsIn(f2AppHtml(a)).filter(c => c.data.action === 'startWorkout');
    r.names = st.map(c => c.data.name);
    const last = st[st.length - 1];
    if(last) fireAction(a, 'click', fakeEl(last.data));
    const d = a.DB.draft;
    r.workout = d && d.workout;
    r.entries = d ? d.entries.length : 0;
    r.offAt = d ? d.entries.map((e, i) => e._off === true ? i : -1).filter(i => i >= 0) : [];
    const html = a.viewActive();
    const adds = controlsIn(html).filter(c => c.data.action === 'addOptionalSlot');
    r.adds = adds.map(c => c.data.i);
    r.quietFirst = html.indexOf('data-action="addOptionalSlot"') >= 0 && html.indexOf('data-action="addOptionalSlot"') < html.indexOf('data-action="pickEx"');
    const q = jnQuiet(html);
    r.quiet = q.includes('Medicine-ball throw') && q.includes('off by default');
    d.entries[2].sets[0].r = '10';
    a.__sandbox.finishWorkout();
    const idx = a.DB.sessions.findIndex(s => s && s.workout === JN && !s.deletedAt);
    const s = a.DB.sessions[idx];
    r.saved = s ? s.entries.length : -1;
    r.throwSaved = s ? s.entries.some(e => e.name === 'Medicine-ball rotational throw') : null;
    r.offKey = s ? s.entries.some(e => '_off' in e) : null;
    r.registry = jnLiveAliases(a).includes('medicine-ball rotational throw');
    a.__sandbox.toggleHist(idx);
    const hist = a.viewHistory();
    r.pill = hist.includes(`<span class="pill acc-cardio">${JN}</span>`);
    r.histThrow = hist.includes('Medicine-ball');
  } catch(e){ threw = e.message; }
  ok('JNT-01 tracer: Joints is the sixth option on Today, starts with the throw off, and saves a six-entry session History shows in orchid',
     !threw && (r.names || []).length === 6 && new Set(r.names).size === 6 && r.names[5] === JN
       && r.names.every(n => n.indexOf('SPECIALIZED — ') === 0)
       && r.workout === JN && r.entries === 7 && JSON.stringify(r.offAt) === '[6]'
       && JSON.stringify(r.adds) === '["6"]' && r.quietFirst && r.quiet
       && r.saved === 6 && r.pill,
     { threw, r });
  ok('JNT-01: a throw left off leaves no saved entry, no _off key, no registry row and no History line',
     !threw && r.saved === 6 && r.throwSaved === false && r.offKey === false && r.registry === false && r.histThrow === false,
     { threw, r });
}
{
  let r = null, threw = null;
  try {
    const a = jnApp();
    r = { joints: [a.accClass('joints'), a.barClass('joints')],
          others: ['push', 'legs', 'pull', 'weird'].map(g => a.accClass(g)) };
  } catch(e){ threw = e.message; }
  ok('JNT-01: the Joints group is orchid (acc-cardio, acc-bar-cardio) and every other group keeps its colour',
     !threw && r && JSON.stringify(r.joints) === '["acc-cardio","acc-bar-cardio"]'
       && JSON.stringify(r.others) === '["acc-push","acc-legs","acc-pull","acc-pull"]',
     { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const run = pull => {
      const a = jnApp(b => {
        b.DB.sessions.push({ id: 'jr1', workout: pull, date: dayOff(-2), endedAt: 20, extras: {},
          entries: [{ name: 'Barbell row', sets: [{ w: '135', r: '8', skipped: false }] }] });
        b.DB.sessions.push(jnSession('jr2', -1, [{ name: 'Pallof press', sets: [{ w: '20', r: '10', skipped: false }] }]));
      });
      return a.__sandbox.nextWorkout();
    };
    r.after1 = run('PULL 1');
    r.after2 = run('PULL 2');
  } catch(e){ threw = e.message; }
  ok('JNT-01 rotation: PUSH 2 follows a Joints day after PULL 1, and PUSH 1 one after PULL 2',
     !threw && r.after1 === 'PUSH 2' && r.after2 === 'PUSH 1', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jnStart(a);
    const html0 = a.viewActive();
    const add = controlsIn(html0).find(c => c.data.action === 'addOptionalSlot');
    if(add) fireAction(a, 'click', fakeEl(add.data));
    r.off = '_off' in a.DB.draft.entries[6];
    const html = a.viewActive();
    r.card = jnCard(html, 6).length > 0;
    r.adds = controlsIn(html).filter(c => c.data.action === 'addOptionalSlot').length;
    a.DB.draft.entries[6].sets[0].r = '4';
    a.__sandbox.finishWorkout();
    const s = a.DB.sessions.find(x => x && x.workout === JN && !x.deletedAt);
    r.saved = s ? s.entries.length : -1;
    r.name6 = s && s.entries[6] ? s.entries[6].name : null;
    r.offKey = s ? s.entries.some(e => '_off' in e) : null;
    /* The prohibition: nothing remembers that last week's throw was on. */
    const d2 = jnStart(a);
    r.nextOff = d2 && d2.entries[6] ? d2.entries[6]._off : null;
  } catch(e){ threw = e.message; }
  ok('JNT-01 Add it: the throw becomes a full card, and finishing with a set on it stores seven entries',
     !threw && r.off === false && r.card && r.adds === 0 && r.saved === 7 && r.name6 === 'Medicine-ball rotational throw' && r.offKey === false,
     { threw, r });
  ok('JNT-01 (never remembered): a new Joints draft after a seven-entry session starts with the throw off again',
     !threw && r.nextOff === true, { threw, r });
}

{
  let r = null, threw = null;
  try {
    const a = jnApp();
    r = a.PROGRAM[JN].slots.map(s => s.examples);
  } catch(e){ threw = e.message; }
  const want = [
    ['Step-down', 'Partial-range leg extension', 'Spanish squat (shallow)'],
    ['45° back extension', 'Reverse hyper', 'Bird dog'],
    ['Pallof press', 'Band Pallof press', 'Half-kneeling band hold'],
    ['Cable hip abduction', 'Hip abduction machine', 'Side-lying or banded abduction'],
    ['Cable external rotation', 'Side-lying dumbbell rotation', 'Band external rotation', 'Wall slide'],
    ['Side plank', 'Knees-bent side plank', 'Dead bug'],
    ['Medicine-ball rotational throw', 'Cable rotation (fast, light)', 'Band rotation (fast)'],
  ];
  ok('JNT-02: every Joints slot offers its spec alternates in order, primary first',
     !threw && JSON.stringify(r) === JSON.stringify(want), { threw, r });
}
{
  let r = null, threw = null;
  try {
    const a = jnApp();
    const sl = a.PROGRAM[JN].slots, rg = (i, n) => { const x = a.effRange(sl[i], n); return x.lo + '-' + x.hi; };
    r = { bird: rg(1, 'Bird dog'), dead: rg(5, 'Dead bug'), spanish: rg(0, 'Spanish squat (shallow)'),
          knees: rg(5, 'Knees-bent side plank'), reverse: rg(1, 'Reverse hyper'), band: rg(2, 'Band Pallof press') };
  } catch(e){ threw = e.message; }
  ok('JNT-02: Bird dog and Dead bug take 6–10 through the override, and every other alternate keeps its slot range',
     !threw && r.bird === '6-10' && r.dead === '6-10' && r.spanish === '6-10' && r.knees === '20-45'
       && r.reverse === '8-15' && r.band === '8-12', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const names = a.PROGRAM[JN].slots.flatMap(s => s.examples);
    r.unknown = names.filter(n => !a.__sandbox.equipKnown(n));
    r.badType = names.filter(n => a.EQUIP_TYPES.indexOf(a.__sandbox.equipGuess(n)) < 0);
    jnStart(a);
    a.PROGRAM[JN].slots.forEach((s, i) => s.examples.forEach(n => a.__sandbox.pickEx(i, { value: n })));
    r.asked = Array.from(a.equipAsk || []);
    r.count = names.length;
  } catch(e){ threw = e.message; }
  ok('JNT-02: every Joints alternate has a known equipment type, and swapping to any of them never opens the first-time picker',
     !threw && r.count === 22 && r.unknown.length === 0 && r.badType.length === 0 && r.asked.length === 0, { threw, r });
}
{
  let r = null, threw = null;
  try {
    const a = jnApp();
    r = [a.exKey('Band rotation (fast)'), a.exKey('Band external rotation')];
  } catch(e){ threw = e.message; }
  ok("JNT-02: 'Band rotation (fast)' and 'Band external rotation' are two exercise identities, each with its own history",
     !threw && r && r[0] && r[1] && r[0] !== r[1], { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(b => {
      b.DB.sessions.push(jnSession('jh1', -6, [
        { name: 'Step-down', sets: [{ w: '8', r: '8', skipped: false }] },
        { name: 'Reverse hyper', sets: [{ w: '50', r: '10', skipped: false }] }]));
      b.DB.sessions.push(jnSession('jh22', -2, [
        { name: 'Step-down', sets: [{ w: '8', r: '9', skipped: false }] },
        { name: '45° back extension', sets: [{ w: '0', r: '12', skipped: false }] }]));
    });
    const d = jnStart(a);
    r.slot1 = d.entries[1].name;
    a.__sandbox.pickEx(1, { value: 'Reverse hyper' });
    const c1 = jnCard(a.viewActive(), 1);
    r.reverse = { own: c1.includes('50×10'), other: c1.includes('BW×12') };
    a.__sandbox.pickEx(1, { value: 'Bird dog' });
    const c2 = jnCard(a.viewActive(), 1);
    r.bird = { empty: c2.includes('No previous data — set your baseline.'), own: c2.includes('50×10'), other: c2.includes('BW×12') };
  } catch(e){ threw = e.message; }
  ok("JNT-02 own history: swapping to an alternate shows that exercise's Last time, never the slot's previous exercise",
     !threw && r.slot1 === '45° back extension' && r.reverse.own && !r.reverse.other
       && r.bird.empty && !r.bird.own && !r.bird.other, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const d = jnStart(a);
    r.names = d.entries.map(e => e.name);
    const html = a.viewActive();
    r.cards = a.PROGRAM[JN].slots.map((s, i) => i).filter(i => i !== 6)
      .map(i => jnCard(html, i).includes('No previous data — set your baseline.'));
    a.__sandbox.addOptionalSlot(6);
    r.throwCard = jnCard(a.viewActive(), 6).includes('No previous data — set your baseline.');
  } catch(e){ threw = e.message; }
  ok("JNT-01 empty: with no Joints history, a new draft takes each slot's first example and every card says to set a baseline",
     !threw && JSON.stringify(r.names) === JSON.stringify((loadApp(APP_PATH).PROGRAM[JN] || { slots: [] }).slots.map(s => s.examples[0]))
       && r.cards.length === 6 && r.cards.every(Boolean) && r.throwCard, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    a.DB.draft = null;
    a.__sandbox.startBackdate(JN);
    r.backdate = a.DB.draft && a.DB.draft.entries[6] ? a.DB.draft.entries[6]._off : null;
    r.backdateOthers = a.DB.draft ? a.DB.draft.entries.filter(e => '_off' in e).length : -1;
  } catch(e){ threw = e.message; }
  ok('JNT-01: a backdated Joints draft starts with the throw off',
     !threw && r.backdate === true && r.backdateOthers === 1, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const six = ['Step-down', '45° back extension', 'Pallof press', 'Cable hip abduction', 'Cable external rotation', 'Side plank']
      .map(name => ({ name, note: '', sets: [{ w: '0', r: '8', skipped: false }] }));
    const a = jnApp(b => {
      b.DB.sessions.push(jnSession('je6', -2, six));
      b.DB.sessions.push(jnSession('je77', -1, six.concat([{ name: 'Medicine-ball rotational throw', note: '', sets: [{ w: '6', r: '4', skipped: false }] }])));
    });
    a.DB.draft = null;
    a.__sandbox.editSession(a.DB.sessions.findIndex(s => s.id === 'je6'));
    const d6 = a.DB.draft;
    r.six = { off: d6.entries[6]._off, sets: d6.entries[6].sets.length, others: d6.entries.filter(e => '_off' in e).length };
    a.__sandbox.addOptionalSlot(6);
    r.added = { off: '_off' in a.DB.draft.entries[6], sets: a.DB.draft.entries[6].sets.map(s => s.w + '|' + s.r).join(',') };
    a.DB.draft = null;
    a.__sandbox.editSession(a.DB.sessions.findIndex(s => s.id === 'je77'));
    r.seven = a.DB.draft.entries.filter(e => '_off' in e).length;
    r.sevenName = a.DB.draft.entries[6].name;
  } catch(e){ threw = e.message; }
  ok('JNT-01: editing a six-entry Joints session brings the throw back off, Add it fills its two sets, and a seven-entry session keeps its throw on',
     !threw && r.six.off === true && r.six.sets === 0 && r.six.others === 1
       && r.added.off === false && r.added.sets === '|,|'
       && r.seven === 0 && r.sevenName === 'Medicine-ball rotational throw', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    a.go('train'); a.setSub('log');
    const html = a.viewPicker();
    const cardOf = name => html.split('<div class="card" style="padding:14px">')
      .find(c => c.includes(`data-action="togglePreview" data-name="${a.esc(name)}"`)) || '';
    const meta = c => { const m = c.match(/(\d+) exercises/); return m ? +m[1] : null; };
    r.joints = { pill: cardOf(JN).includes('pill acc-cardio'), n: meta(cardOf(JN)) };
    r.others = a.SPECIALIZED_OPTIONS.filter(o => o.name !== JN).map(o => meta(cardOf(o.name)));
  } catch(e){ threw = e.message; }
  ok("JNT-01: Train's Joints card is orchid and reads 6 exercises, and the other Specialized cards keep 5, 4, 3, 3 and 5",
     !threw && r.joints.pill && r.joints.n === 6 && JSON.stringify(r.others) === '[5,4,3,3,5]', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    a.go('train'); a.setSub('history');
    a.__sandbox.toggleBackdate();
    const st = controlsIn(a.viewHistory()).filter(c => c.data.action === 'startBackdate').map(c => c.data.name);
    r.spec = st.filter(n => n.indexOf('SPECIALIZED — ') === 0);
  } catch(e){ threw = e.message; }
  ok('JNT-01: History → Add a past workout offers Joints, last among the Specialized days',
     !threw && r.spec.length === 6 && new Set(r.spec).size === 6 && r.spec[5] === JN, { threw, r });
}
{
  let r = null, threw = null;
  try {
    r = jnApp().PROGRAM[JN].slots.map(s => s.muscle);
  } catch(e){ threw = e.message; }
  ok('JNT-01 (prohibition): no Joints slot aims at the elbow, wrist or forearm',
     !threw && r.length === 7 && !r.some(m => ['Elbow', 'Wrist', 'Forearm', 'Forearms'].includes(m)), { threw, r });
}

/* The four daily stretches, true: yesterday's day is complete under the daily rule. */
const JN_DAILY = ['Half-kneeling hip flexor stretch', 'Knee-to-chest stretch', 'Cat-cow', "Child's pose"];
const jnDailyDay = () => JN_DAILY.reduce((o, n) => { o[n] = true; return o; }, {});
{
  let r = null, threw = null;
  try {
    const a = jnApp();
    const M = a.MOBILITY;
    r = { last3: M.slice(-3), bedtime: M.filter(x => x.g === 'bedtime').length, names: M.map(x => x.n),
          stretch: a.STRETCH_ITEMS.map(x => x.n) };
  } catch(e){ threw = e.message; }
  ok('JNT-06: the three bedtime stretches are the last MOBILITY rows, in their own group, and STRETCH_ITEMS is still the four daily stretches',
     !threw && JSON.stringify(r.last3) === JSON.stringify([
         { n: 'Knee-to-wall ankle stretch', t: '30s per side', g: 'bedtime' },
         { n: 'Figure-four stretch', t: '30s per side', g: 'bedtime' },
         { n: 'Supported deep squat hold', t: '30–45s, heels down if you can', g: 'bedtime' }])
       && r.bedtime === 3 && new Set(r.names).size === r.names.length
       && r.names.includes('Figure-four stretch') && !r.names.includes('Figure-four glute stretch')
       && r.names.filter(n => n === 'Half-kneeling hip flexor stretch').length === 1
       && JSON.stringify(r.stretch) === JSON.stringify(JN_DAILY),
     { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    const html = a.__sandbox.mobilityRows();
    const iDaily = html.indexOf('Stretches · daily'), iBed = html.indexOf('Stretches · bedtime, 4–5 nights a week'), iAct = html.indexOf('Activation · optional');
    r.order = iDaily >= 0 && iBed > iDaily && iAct > iBed;
    const boxes = [...html.matchAll(/<input type="checkbox" (checked)?\s*data-action="toggleMobility" data-i="(\d+)">/g)]
      .map(m => ({ i: +m[2], checked: !!m[1] }));
    const bedIdx = a.MOBILITY.map((x, i) => x.g === 'bedtime' ? i : -1).filter(i => i >= 0);
    r.bed = bedIdx.map(i => boxes.filter(b => b.i === i).map(b => b.checked));
    r.names = ['Knee-to-wall ankle stretch', 'Figure-four stretch', 'Supported deep squat hold'].map(n => html.split(`>${n}<`).length - 1);
    r.between = bedIdx.every(i => { const at = html.indexOf(`data-i="${i}"`); return at > iBed && at < iAct; });
  } catch(e){ threw = e.message; }
  ok("JNT-06: Core & mobility shows 'Stretches · bedtime, 4–5 nights a week' between the daily and activation sections, every bedtime row unchecked on a blank day",
     !threw && r.order && JSON.stringify(r.bed) === '[[false],[false],[false]]' && JSON.stringify(r.names) === '[1,1,1]' && r.between,
     { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.DB.mobilityLog = { [dayOff(-1)]: jnDailyDay() };
    r.yComplete = a.__sandbox.dayComplete(dayOff(-1));
    r.streak0 = a.__sandbox.mobStreak();
    a.__sandbox.toggleMobility(a.MOBILITY.findIndex(x => x.n === 'Figure-four stretch'));
    r.logged = (a.DB.mobilityLog[today] || {})['Figure-four stretch'];
    r.tComplete = a.__sandbox.dayComplete(today);
    r.streak1 = a.__sandbox.mobStreak();
    a.go('today');
    r.card = f2AppHtml(a).includes('Stretches 0/4');
  } catch(e){ threw = e.message; }
  ok('JNT-06 boundary: ticking a bedtime stretch leaves the daily /4 count, the day and the streak exactly as they were',
     !threw && r.yComplete === true && r.streak0 === 1 && r.logged === true && r.tComplete === false && r.streak1 === 1 && r.card,
     { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.DB.mobilityLog = { '2026-07-07': { 'Supported deep squat hold': true }, '2026-07-06': { 'Knee-to-chest stretch': true } };
    r.strict = a.__sandbox.dayComplete('2026-07-07');
    r.legacy = a.__sandbox.dayComplete('2026-07-06');
  } catch(e){ threw = e.message; }
  ok('JNT-06 strict boundary: from 2026-07-07 a day with only a bedtime tick is not complete, and the legacy any-item rule still holds the day before',
     !threw && r.strict === false && r.legacy === true, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(b => { b.DB.sessions.push(jnSession('jm1', -2, [{ name: 'Pallof press', sets: [{ w: '20', r: '10', skipped: false }] }])); });
    r.noLog = !(a.DB.mobilityLog || {})[dayOff(-2)];
    a.__sandbox.toggleHist(a.DB.sessions.findIndex(s => s.id === 'jm1'));
    const html = a.viewHistory();
    r.opened = html.includes('Pallof press');
    r.mob = html.includes('done that day') || html.includes('🧎 Mobility');
  } catch(e){ threw = e.message; }
  ok('JNT-06 empty: a session on a day with no mobility log adds no History mobility line',
     !threw && r.noLog && r.opened && r.mob === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const m = jnMutant("g:'bedtime'", "g:'stretch'");
    r.changed = m.changed;
    m.a.DB = m.a.blank();
    m.a.DB.mobilityLog = { [dayOff(-1)]: jnDailyDay() };
    r.items = m.a.STRETCH_ITEMS.length;
    r.complete = m.a.__sandbox.dayComplete(dayOff(-1));
  } catch(e){ threw = e.message; }
  ok("JNT-06 mutant: a bedtime row moved into the 'stretch' group would break yesterday's four-stretch day (the guard has teeth)",
     !threw && r.changed === true && r.items === 5 && r.complete === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    r.list = a.STRETCHES.joints;
    a.__sandbox.toggleAcc('stretch');
    const cd = a.__sandbox.accessoryBlocks('joints', JN).cooldown;
    r.cooldown = (r.list || []).map(n => cd.includes(`>${n}<`));
    a.go('train'); a.setSub('log');
    a.__sandbox.toggleGuide(0);
    const guide = a.viewPicker();
    r.guide = [guide.includes('Legs, or Joints) based on'), guide.includes('or Joints for knee, back and shoulder resilience')];
    a.go('settings');
    r.settings = f2AppHtml(a).includes('Legs, or Joints fresh each time');
  } catch(e){ threw = e.message; }
  ok('JNT-01 copy: the Joints cool-down lists its four stretches, and the 4-day guide and Settings name all six options',
     !threw && JSON.stringify(r.list) === JSON.stringify(['Knee-to-wall ankle stretch', 'Half-kneeling hip flexor stretch', 'Figure-four stretch', 'Supported deep squat hold'])
       && r.cooldown.length === 4 && r.cooldown.every(Boolean) && r.guide.every(Boolean) && r.settings,
     { threw, r });
}

/* ── JNT-03: the Log card speaks cm, seconds and "each side" (Phase 11.1, plan 02) ──
   exKind, exSide, sideLabel and fmtSetFor are function declarations, reached through __sandbox with a
   typeof guard, so a missing one fails by name instead of crashing the run. History is seeded as a
   plain stored session with the exercise at its Joints slot index; the slots before it carry their
   first example with no sets, which no reader counts as history. */
const jnFn = (a, n) => (a && a.__sandbox && typeof a.__sandbox[n] === 'function') ? a.__sandbox[n] : null;
function jnHist(a, id, n, slot, name, pairs){
  const slots = a.PROGRAM[JN].slots;
  const entries = slots.slice(0, slot).map(s => ({ name: s.examples[0], sets: [] }));
  entries.push({ name, sets: pairs.map(p => ({ w: String(p[0]), r: String(p[1]), skipped: false })) });
  a.DB.sessions.push(jnSession(id, n, entries));
}
function jnSpan(c, open){
  const at = String(c || '').indexOf(open);
  return at < 0 ? null : c.slice(at + open.length, c.indexOf('</span>', at));
}
const jnFlag = c => jnSpan(c, '<span class="flag">');
const jnBadge = c => jnSpan(c, '<span class="range-badge">');
const jnHeads = c => String(c || '').split('<span class="colhead">').slice(1).map(x => x.slice(0, x.indexOf('</span>')));
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(b => jnHist(b, 'jt1', -3, 0, 'Step-down', [[8, 10], [8, 10]]));
    const d = jnStart(a);
    r.prefill = d.entries[0].sets.map(x => x.w);
    const c = jnCard(a.viewActive(), 0);
    r.missing = ['Knee · Step-down · each leg', '6–10 reps each leg', '3 s down', 'Step cm', 'Reps/leg',
                 'placeholder="cm"', 'step height · cm', '8 cm×10', '⬆ Higher step'].filter(t => !c.includes(t));
    r.ramp = c.includes('Warm-up ramp');
    r.flag = jnFlag(c);
    fireAction(a, 'input', fakeEl({ action: 'setWeight', i: '0', k: '0' }, { value: '10' }));
    r.tag = a.__sandbox.document.getElementById('equip-tag-0').textContent;
    r.w = d.entries[0].sets[0].w;
  } catch(e){ threw = e.message; }
  ok('JNT-03 tracer: a step-down reads cm on its card, keeps its last height, and flags ⬆ Higher step with no lb and no warm-up ramp',
     !threw && JSON.stringify(r.prefill) === '["8","8"]' && r.missing.length === 0 && r.ramp === false
       && r.flag === '⬆ Higher step', { threw, r });
  ok("JNT-03 tracer (live tag): typing a height keeps the equipment line at 'step height · cm'",
     !threw && r.w === '10' && r.tag === 'step height · cm', { threw, r });
}
{
  let c = '', threw = null;
  try {
    const a = jnApp(b => jnHist(b, 'jt2', -3, 0, 'Step-down', [[8, 10], [8, 9]]));
    jnStart(a);
    c = jnCard(a.viewActive(), 0);
  } catch(e){ threw = e.message; }
  ok('JNT-03 boundary: a step-down with one set at 9 of 10 has no flag',
     !threw && c.includes('8 cm×10') && c.includes('8 cm×9') && !c.includes('class="flag"'), { threw, flag: jnFlag(c) });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const k0 = jnFn(a, 'exKind'), k = k0 && (x => k0(x, JN));
    r.plain = k ? [k('Step-down'), k('  step-DOWN ')] : null;
    /* WR-01: off a Joints-day slot there is no kind, whatever the name says. */
    r.offDay = k0 ? [k0('Step-down'), k0('Side plank', 'PUSH 1'), k0('Side plank', ''), k0('Side plank', 'constructor'), k0('Side plank', null)] : null;
    a.DB.exercises = [{ id: 'step-down', name: 'Box step-down', aliases: ['step-down', 'box step-down'], equip: 'bodyweight', equipAt: 0 }];
    r.renamed = k ? k({ name: 'Box step-down', exId: 'step-down' }) : null;
    r.none = k ? [k('Back squat'), k(null), k(42), k('constructor'), k({ name: '__proto__' })] : null;
  } catch(e){ threw = e.message; }
  ok('JNT-03 identity: on a Joints-day slot exKind reads cm through any spelling, a renamed registry row and its aliases, nothing for other or hostile input, and nothing at all off the Joints day (WR-01)',
     !threw && JSON.stringify(r.plain) === '["cm","cm"]' && r.renamed === 'cm'
       && JSON.stringify(r.none) === '["","","","",""]' && JSON.stringify(r.offDay) === '["","","","",""]', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const f0 = jnFn(a, 'fmtSetFor'), f = f0 && ((x, w, rr) => f0(x, w, rr, JN));
    r.cm = f ? [f('Step-down', '8', '10'), f('Step-down', '7.5', '10'), f('Step-down', '', '10')] : null;
    r.loaded = f ? f('Back squat', '135', '5') : null;
    r.plain = a.__sandbox.fmtSet('135', '5');
    a.DB.unit = 'kg';
    r.kg = f ? f('Step-down', '8', '10') : null;
  } catch(e){ threw = e.message; }
  ok('JNT-03 precision and empty: a height shows exactly as typed in cm in either unit, a blank height shows reps only, and a loaded set formats as before',
     !threw && JSON.stringify(r.cm) === '["8 cm×10","7.5 cm×10","10"]' && r.kg === '8 cm×10'
       && r.loaded === r.plain && r.plain === '135×5', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const names = new Set(a.PROGRAM[JN].slots.flatMap(s => s.examples).map(a.normEx));
    r.kind = a.EX_KIND ? Object.keys(a.EX_KIND).filter(k => !names.has(k)) : null;
    r.side = a.EX_SIDE ? Object.keys(a.EX_SIDE).filter(k => !names.has(k)) : null;
    r.sizes = [a.EX_KIND && Object.keys(a.EX_KIND).length, a.EX_SIDE && Object.keys(a.EX_SIDE).length];
  } catch(e){ threw = e.message; }
  ok('JNT-03 maps: every EX_KIND and EX_SIDE key is the normalised name of a Joints example (no typo key)',
     !threw && Array.isArray(r.kind) && r.kind.length === 0 && Array.isArray(r.side) && r.side.length === 0
       && r.sizes[0] === 3 && r.sizes[1] === 16, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    a.DB.draft = null;
    a.__sandbox.startWorkout('PUSH 1');
    const c = jnCard(a.viewActive(), 0);
    r.heads = jnHeads(c);
    r.badge = jnBadge(c);
    r.ramp = c.includes('Warm-up ramp');
    r.placeholder = c.includes('placeholder="0=BW"');
  } catch(e){ threw = e.message; }
  ok('JNT-03 no regression: a PUSH 1 card keeps Weight and Reps, a plain reps badge and the warm-up ramp',
     !threw && JSON.stringify(r.heads) === '["Weight","Reps"]' && typeof r.badge === 'string'
       && / reps$/.test(r.badge) && !r.badge.includes('each') && r.ramp && r.placeholder, { threw, r });
}
const JN_SEC_COLS = 'grid-template-columns:20px 1fr 16px 24px 24px';
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const d = jnStart(a);
    const c = jnCard(a.viewActive(), 5);
    r.name = d.entries[5].name;
    r.missing = ['Trunk · Side plank · each side', '20–45 sec each side', 'knees bent if needed', 'Sec/side',
                 'timed hold · seconds', 'No previous data — set your baseline.'].filter(t => !c.includes(t));
    r.cols = c.split(JN_SEC_COLS).length - 1;
    r.weightInputs = c.split('data-action="setWeight"').length - 1;
    r.heads = jnHeads(c);
    r.w = d.entries[5].sets.map(x => x.w);
  } catch(e){ threw = e.message; }
  ok('JNT-03 seconds: a side plank card has no weight column, one Sec/side head, a sec each-side badge and the timed-hold line',
     !threw && r.name === 'Side plank' && r.missing.length === 0 && r.cols >= 3 && r.weightInputs === 0
       && JSON.stringify(r.heads) === '["Sec/side"]' && JSON.stringify(r.w) === '["",""]', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const top = jnApp(b => jnHist(b, 'js1', -3, 5, 'Side plank', [['', 45], ['', 45]]));
    jnStart(top);
    const c1 = jnCard(top.viewActive(), 5);
    r.top = { last: c1.includes('<strong>45 s,  45 s</strong>'), flag: jnFlag(c1) };
    const under = jnApp(b => jnHist(b, 'js2', -3, 5, 'Side plank', [['', 45], ['', 44]]));
    jnStart(under);
    const c2 = jnCard(under.viewActive(), 5);
    r.under = { last: c2.includes('<strong>45 s,  44 s</strong>'), flag: c2.includes('class="flag"') };
  } catch(e){ threw = e.message; }
  ok('JNT-03 seconds boundary: 45 s on both sets flags ⬆ Harder variation, and 45 s plus 44 s has no flag',
     !threw && r.top.last && r.top.flag === '⬆ Harder variation' && r.under.last && r.under.flag === false, { threw, r });
}
{
  let c = '', threw = null;
  try {
    const a = jnApp();
    jnStart(a);
    c = jnCard(a.viewActive(), 2);
  } catch(e){ threw = e.message; }
  ok('JNT-03 per side: the Pallof press reads each side in its meta, badge and reps head, and keeps the weight column',
     !threw && c.includes('Trunk · Anti-rotation · each side') && jnBadge(c) === '8–12 reps each side'
       && JSON.stringify(jnHeads(c)) === '["Weight","Reps/side"]', { threw, heads: jnHeads(c), badge: jnBadge(c) });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jnStart(a);
    a.__sandbox.pickEx(1, { value: '45° back extension' });
    a.__sandbox.pickEx(5, { value: 'Dead bug' });
    a.__sandbox.pickEx(0, { value: 'Spanish squat (shallow)' });
    const html = a.viewActive();
    const c1 = jnCard(html, 1), c5 = jnCard(html, 5), c0 = jnCard(html, 0);
    r.back = { badge: jnBadge(c1), heads: jnHeads(c1) };
    r.dead = { badge: jnBadge(c5), heads: jnHeads(c5), weight: c5.includes('data-action="setWeight"'), tag: c5.includes('timed hold') };
    r.spanish = { heads: jnHeads(c0), bw: c0.includes('placeholder="0=BW"'), cm: c0.includes('placeholder="cm"'), tag: c0.includes('step height') };
  } catch(e){ threw = e.message; }
  ok('JNT-03 follows the exercise: a two-sided alternate reads plain reps, Dead bug on the side-plank slot reads reps each side, and Spanish squat reads Weight',
     !threw && r.back.badge === '8–15 reps' && JSON.stringify(r.back.heads) === '["Weight","Reps"]'
       && r.dead.badge === '6–10 reps each side' && JSON.stringify(r.dead.heads) === '["Weight","Reps/side"]' && r.dead.weight && !r.dead.tag
       && JSON.stringify(r.spanish.heads) === '["Weight","Reps"]' && r.spanish.bw && !r.spanish.cm && !r.spanish.tag, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const bw = jnApp(b => jnHist(b, 'jf1', -3, 1, '45° back extension', [[0, 15], [0, 15]]));
    jnStart(bw);
    r.bw = jnFlag(jnCard(bw.viewActive(), 1));
    const loaded = jnApp(b => jnHist(b, 'jf2', -3, 2, 'Pallof press', [[15, 12], [15, 12]]));
    jnStart(loaded);
    r.loaded = jnFlag(jnCard(loaded.viewActive(), 2));
    const push = jnApp(b => {
      const slots = b.PROGRAM['PUSH 2'].slots;
      const entries = slots.slice(0, 5).map(s => ({ name: s.examples[0], sets: [] }));
      entries.push({ name: 'Dips', sets: [0, 1, 2].map(() => ({ w: '0', r: '15', skipped: false })) });
      b.DB.sessions.push({ id: 'jf3', workout: 'PUSH 2', date: dayOff(-1), endedAt: 104, extras: {}, entries });
    });
    push.DB.draft = null;
    push.__sandbox.startWorkout('PUSH 2');
    r.push = jnFlag(jnCard(push.viewActive(), 5));
  } catch(e){ threw = e.message; }
  ok('JNT-03 flags: a Joints bodyweight row says small plate or harder variation, a loaded one names the next weight, and PUSH 2 keeps the belt words',
     !threw && r.bw === '⬆ Small plate or harder variation' && r.loaded === '⬆ Add weight → 17.5 lb'
       && r.push === '⬆ Add weight (belt) or harder variation', { threw, r });
}
{
  let r = null, threw = null;
  try {
    const a = jnApp();
    const f = jnFn(a, 'exSide'), l = jnFn(a, 'sideLabel');
    r = f && l ? [f({ name: 'Dead bug' }, 'PUSH 1'), f({ name: 'Dead bug' }, JN), f('Step-down', JN), f('Step-down', 'constructor'),
                  f('Step-down', null), l('leg'), l('side'), l('x')] : null;
  } catch(e){ threw = e.message; }
  ok('JNT-03 scope: the side label applies on the Joints day only, so the abs Dead bug keeps plain reps',
     !threw && JSON.stringify(r) === '["","side","leg","","","each leg","each side",""]', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(b => jnHist(b, 'jr1', -3, 0, 'Step-down', [[8, 10], [8, 10]]));
    const d = jnStart(a);
    d.entries[0].sets[0].w = '8';
    d.entries[0].sets[0].r = '10';
    r.title = a.setStatus(0, 0)[2];
    a.__sandbox.toggleExCollapse(0);
    const col = String(a.viewActive()).split('<div class="ex-card">')
      .find(c => c.includes('data-action="toggleExCollapse" data-i="0"') && c.includes('▾ expand')) || '';
    r.collapsed = col.includes('✓ 8 cm×10');
    const s = a.DB.sessions.find(x => x.id === 'jr1');
    r.exh = a.__sandbox.exhRowHTML(s, s.entries[0], { isPR: () => false });
    r.skip = a.__sandbox.skipTailHTML({ name: 'Step-down', skipped: true, reason: '',
      sets: [{ w: '8', r: '10', skipped: false }, { w: '', r: '', skipped: false }] }, null, JN);
  } catch(e){ threw = e.message; }
  ok('JNT-03 readers: the badge title, the collapsed summary, the history row and the skipped line all read 8 cm×10',
     !threw && typeof r.title === 'string' && r.title.includes('(8 cm×10)') && r.collapsed
       && r.exh.includes('8 cm×10, 8 cm×10') && r.skip.includes('8 cm×10 · rest skipped'), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const stalled = jnApp(b => [-12, -9, -6, -3].forEach((n, k) => jnHist(b, 'jg' + k, n, 0, 'Step-down', [[8, 9], [8, 9]])));
    jnStart(stalled);
    r.stallCount = stalled.__sandbox.isStalledSlot('Step-down', JN, 0);
    const c1 = jnCard(stalled.viewActive(), 0);
    r.stall = c1.includes('Stalled') || c1.includes('Deload');
    const away = jnApp(b => b.DB.sessions.push({ id: 'jg9', workout: 'PUSH 1', date: dayOff(-1), endedAt: 109, extras: {},
      entries: [{ name: 'Step-down', sets: [{ w: '8', r: '15', skipped: false }] }] }));
    jnStart(away);
    const c2 = jnCard(away.viewActive(), 0);
    /* Logged on a PUSH 1 slot, so it reads as that day logged it, a weight (WR-01). */
    r.anywhere = c2.includes('8×15') && !c2.includes('8 cm×15');
    r.suggest = c2.includes('suggest');
    const bar = jnApp();
    const id = bar.__sandbox.exEnsure('Step-down');
    bar.exRow(id).equip = 'barbell';
    const d = jnStart(bar);
    d.entries[0].sets[0].w = '10';
    r.isBar = bar.isBarbell(d.entries[0]);
    const c3 = jnCard(bar.viewActive(), 0);
    r.plates = c3.includes('plates-0') || c3.includes('Per side');
  } catch(e){ threw = e.message; }
  ok('JNT-03 guards (stall): a step-down with three flat sessions shows no Stalled hint and no Deload −10% button',
     !threw && r.stallCount === true && r.stall === false, { threw, r });
  ok('JNT-03 guards (suggest): a step-down last done on another day reads as that day logged it (8×15, WR-01) and, outside the range, gets no suggested lb load on the Joints card',
     !threw && r.anywhere === true && r.suggest === false, { threw, r });
  ok('JNT-03 guards (plates): a step-down retyped to barbell still has no plate line',
     !threw && r.isBar === true && r.plates === false, { threw, r });
}
/* WR-03 (11.1-REVIEW): repeating the same dose is what the Joints day prescribes, so no station there shows
   the stall coaching, kinded or not. A Pallof press (no kind) at 15 lb × 10, 10 four times is stalled by the
   counter's own rule, and its card still shows no Stalled line and no Deload −10% control. The PROG-03/D-06
   checks above keep the stall hint on the other days. */
{
  const r = {};
  let threw = null;
  try {
    const slot = jnApp().PROGRAM[JN].slots.findIndex(s => s.examples.includes('Pallof press'));
    r.slot = slot;
    const a = jnApp(b => [-12, -9, -6, -3].forEach((n, k) => jnHist(b, 'jw' + k, n, slot, 'Pallof press', [[15, 10], [15, 10]])));
    const d = jnStart(a);
    r.name = d.entries[slot].name;
    r.kind = a.__sandbox.exKind(d.entries[slot], JN);
    r.stallCount = a.__sandbox.isStalledSlot('Pallof press', JN, slot);
    const c = jnCard(a.viewActive(), slot);
    r.card = c.length > 0;
    r.stall = c.includes('Stalled');
    r.deload = controlsIn(c).some(x => x.data.action === 'deloadExercise');
  } catch(e){ threw = e.message; }
  ok('JNT-05 WR-03 Joints stall: a Pallof press flat for four Joints days is stalled by the counter, yet its card shows no Stalled line and no Deload −10% control',
     !threw && r.slot >= 0 && r.name === 'Pallof press' && r.kind === '' && r.stallCount === true && r.card
     && r.stall === false && r.deload === false, { threw, r });
}
/* WR-04 (11.1-REVIEW): a side plank set can keep a weight the card hides (the slot was switched from a
   weighted exercise). Last time was a 45 s hold; this time the set carries a hidden 30, heavier than the
   25 hidden last time. The badge and the rep aim must read the seconds alone, exactly as with no weight. */
{
  const r = {};
  let threw = null;
  try {
    const slot = jnApp().PROGRAM[JN].slots.findIndex(s => s.examples.includes('Side plank'));
    const a = jnApp(b => jnHist(b, 'jh1', -3, slot, 'Side plank', [[25, 45]]));
    const d = jnStart(a);
    r.name = d.entries[slot].name;
    const st = d.entries[slot].sets[0];
    const at = (w, reps) => { st.w = w; st.r = reps; return [a.setStatus(slot, 0)[0], a.__sandbox.repHint(slot, 0)]; };
    r.hidden = { under: at('30', '20'), tie: at('30', '45'), beat: at('30', '50') };
    r.blank = { under: at('', '20'), tie: at('', '45'), beat: at('', '50') };
    /* Guard: a step height is still compared, so a higher step with fewer reps beats last time. */
    const b = jnApp(x => jnHist(x, 'jh2', -3, 0, 'Step-down', [[8, 10]]));
    const db = jnStart(b);
    db.entries[0].sets[0].w = '10'; db.entries[0].sets[0].r = '8';
    r.higherStep = b.setStatus(0, 0)[0];
  } catch(e){ threw = e.message; }
  ok('JNT-03 WR-04 hidden weight: a side plank with a hidden heavier weight gets no ✓ for a 20 s hold after 45 s, = at 45 s, ✓ at 50 s, and the same rep aim as with no weight at all, while a higher step at 10 cm × 8 still beats 8 cm × 10',
     !threw && r.name === 'Side plank' && r.hidden.under[0] !== '✓' && r.hidden.tie[0] === '=' && r.hidden.beat[0] === '✓'
     && canon(r.hidden) === canon(r.blank) && r.higherStep === '✓', { threw, r });
}
{
  let c = '', threw = null;
  try {
    const a = jnApp(b => jnHist(b, 'jx1', -3, 0, 'Step-down', [['<img src=x>', 10]]));
    jnStart(a);
    c = jnCard(a.viewActive(), 0);
  } catch(e){ threw = e.message; }
  ok('JNT-03 hostile: a stored height holding markup renders escaped in cm and never as a raw tag',
     !threw && c.includes('&lt;img src=x&gt; cm×10') && !c.includes('<img'), { threw, at: c.indexOf('img') });
}
{
  let callers = null, threw = null;
  try {
    const a = loadApp(APP_PATH);
    callers = Object.keys(a.__sandbox).filter(k => {
      const f = a.__sandbox[k];
      if(typeof f !== 'function' || k === 'fmtSet' || k === 'fmtSetFor') return false;
      return /\bfmtSet\(/.test(f2StripJs(Function.prototype.toString.call(f)));
    }).sort();
  } catch(e){ threw = e.message; }
  ok('JNT-03 sweep: no function but fmtSetFor calls the plain set formatter, so a new reader that skips the kind formatter is named here',
     !threw && JSON.stringify(callers) === '[]', { threw, callers });
}
/* The two guards Ian cannot see fail, each mutated in one app instance through the harness transform. */
function jnMutApp(find, replace, seed){
  const m = jnMutant(find, replace);
  m.a.DB = populatedDB(m.a);
  m.a.DB.routineMode = '4day';
  if(seed) seed(m.a);
  return m;
}
function jnRetype(a, equip){ a.exRow(a.__sandbox.exEnsure('Step-down')).equip = equip; }
{
  const r = {};
  let threw = null;
  try {
    const seed = b => { jnHist(b, 'jm1', -3, 0, 'Step-down', [[10, 10], [10, 10]]); jnRetype(b, 'machine'); };
    const real = jnApp(seed);
    const d = jnStart(real);
    r.real = { prefill: d.entries[0].sets.map(x => x.w), flag: jnFlag(jnCard(real.viewActive(), 0)) };
    const m = jnMutApp("const noLoadKind = exKind(eq, workout) !== '';", 'const noLoadKind = false;', seed);
    r.changed = m.changed;
    r.mutant = jnStart(m.a).entries[0].sets.map(x => x.w);
  } catch(e){ threw = e.message; }
  ok('JNT-03 mutant (addWeightInfo guard): a step-down retyped to machine keeps its 10 cm height, and without the guard it jumps to 15',
     !threw && JSON.stringify(r.real.prefill) === '["10","10"]' && r.real.flag === '⬆ Higher step'
       && r.changed === true && JSON.stringify(r.mutant) === '["15","15"]', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const type = a => {
      jnStart(a);
      fireAction(a, 'input', fakeEl({ action: 'setWeight', i: '0', k: '0' }, { value: '10' }));
      return a.__sandbox.document.getElementById('equip-tag-0').textContent;
    };
    r.real = type(jnApp());
    const m = jnMutApp("if(tagKind === 'cm')", 'if(false)');
    r.changed = m.changed;
    r.mutant = type(m.a);
  } catch(e){ threw = e.message; }
  ok("JNT-03 mutant (equipTagText kind branch): without it the first keystroke turns 'step height · cm' back into 'bodyweight'",
     !threw && r.real === 'step height · cm' && r.changed === true && r.mutant === 'bodyweight', { threw, r });
}

/* ── JNT-03: History, PRs and the toast never read a step height as a load (Phase 11.1, plan 03) ──
   Session A holds a step-down at 8 cm and session B one at 10 cm. The Pallof press beside them is the
   loaded control: it must still earn its PR, so a guard that dropped every Joints row fails too. */
function jn3Pair(a, opts){
  const o = opts || {};
  const set = (w, r) => ({ w: String(w), r: String(r), skipped: false });
  const mk = (id, n, h, p, at) => {
    const entries = [{ name: 'Step-down', sets: [set(h, 10), set(h, 10)] }, { name: '45° back extension', sets: [] }];
    if(!o.noPallof) entries.push({ name: 'Pallof press', sets: [set(p, 10)] });
    const s = jnSession(id, n, entries);
    s.endedAt = at;
    return s;
  };
  const A = mk('jA', -8, 8, 15, 200), B = mk('jB', -1, 10, 17.5, 300);
  a.DB.sessions.push(A, B);
  a.__sandbox.sortSessions();
  return { A, B };
}
/* One History line: from its exercise's <strong> name to the next <strong>. */
function jn3Line(html, name){
  const s = String(html || ''), at = s.indexOf(`<strong>${name}</strong>`);
  if(at < 0) return null;
  const next = s.indexOf('<strong>', at + 8);
  return s.slice(at, next < 0 ? s.length : next);
}
function jn3Open(a, s){ a.__sandbox.toggleHist(a.DB.sessions.indexOf(s)); return a.viewHistory(); }
const JN3_PR_GUARD = "if(exKind(e, entryWorkout(s, e)) !== '') return;   // a step height or a hold time is never a load (JNT-03)";
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const { B } = jn3Pair(a);
    const h = jn3Open(a, B);
    r.step = jn3Line(h, 'Step-down');
    r.pallof = jn3Line(h, 'Pallof press');
  } catch(e){ threw = e.message; }
  ok("JNT-03 tracer: History reads the 10 cm step-down as '10 cm×10, 10 cm×10 · each leg' with no trophy, and the Pallof press line says each side",
     !threw && !!r.step && r.step.includes('10 cm×10, 10 cm×10 <span class="muted">· each leg</span>') && !r.step.includes('🏆')
       && !!r.pallof && r.pallof.includes('<span class="muted">· each side</span>'), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const { B } = jn3Pair(a);
    const prs = a.exercisePRs();
    r.step = prs.filter(p => p.id === a.exKey('Step-down')).length;
    const pal = prs.find(p => p.id === a.exKey('Pallof press'));
    r.pallof = pal ? pal.v : null;
    const idx = a.prSetIndex();
    r.isStep = idx.isPR(B, B.entries[0], 0);
    r.isPallof = idx.isPR(B, B.entries[2], 0);
  } catch(e){ threw = e.message; }
  ok('JNT-03 PRs: a step-down at 10 cm after 8 cm is in neither exercisePRs nor prSetIndex, and the Pallof press beside it keeps its 17.5 PR and trophy',
     !threw && r.step === 0 && r.pallof === 17.5 && r.isStep === false && r.isPallof === true, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jn3Pair(a);
    const d = jnStart(a);
    d.entries[0].sets = [{ w: '12', r: '10', skipped: false }];
    a.__sandbox.confettiBurst = () => {};   // the harness canvas has no 2D context, and a wrong PR would fire it
    a.finishWorkout();
    r.toast = a.__sandbox.document.getElementById('toast').textContent;
    const saved = a.DB.sessions.find(s => s.workout === JN && s.id !== 'jA' && s.id !== 'jB');
    r.saved = !!saved;
    r.prs = saved ? (saved.prs || []) : null;
  } catch(e){ threw = e.message; }
  ok('JNT-03 toast: finishing a Joints workout with a 12 cm step-down, higher than every earlier step, toasts no Step-down PR and stamps none',
     !threw && r.saved === true && typeof r.toast === 'string' && r.toast.length > 0 && !r.toast.includes('Step-down')
       && Array.isArray(r.prs) && !r.prs.includes('Step-down'), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    a.DB.routineMode = '4day';
    jn3Pair(a, { noPallof: true });
    const html = a.renderWeekReview();
    r.joints = html.includes(JN);
    r.pr = html.includes('🏆 PR');
  } catch(e){ threw = e.message; }
  ok("JNT-03 Week in Review: a Joints week whose only higher number is a step height gets no PR tag",
     !threw && r.joints === true && r.pr === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const s = jnSession('jO', -2, [{ name: 'Step-down', sets: [] }, { name: '45° back extension', sets: [] },
      { name: 'Pallof press', deload: true, note: 'felt fine', sets: [{ w: '12', r: '10', skipped: false }] }]);
    s.endedAt = 250;
    a.DB.sessions.push(s);
    a.__sandbox.sortSessions();
    r.line = jn3Line(jn3Open(a, s), 'Pallof press');
    r.at = ['12×10', '· each side', '(deload)', 'felt fine'].map(t => r.line ? r.line.indexOf(t) : -1);
  } catch(e){ threw = e.message; }
  ok('JNT-03 order: a Joints entry reads its sets, then · each side, then the deload mark, then the note',
     !threw && r.at.every(n => n >= 0) && r.at.every((n, i) => i === 0 || n > r.at[i - 1]), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const s = { id: 'jP', workout: 'PUSH 1', date: dayOff(-2), endedAt: 260,
      entries: [{ name: 'Barbell bench press', sets: [{ w: '135', r: '8', skipped: false }] }],
      extras: { abs: { name: 'Dead bug', sets: [{ w: '0', r: '10', skipped: false }] } } };
    a.DB.sessions.push(s);
    a.__sandbox.sortSessions();
    const h = jn3Open(a, s);
    r.deadBug = h.includes('Dead bug</strong> — BW×10');
    r.side = h.includes('each side') || h.includes('each leg');
  } catch(e){ threw = e.message; }
  ok("JNT-03 scope: the abs accessory 'Dead bug' on a PUSH day keeps plain reps in History, with no each-side words",
     !threw && r.deadBug === true && r.side === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const real = jnApp();
    jn3Pair(real);
    r.once = real.__src.split(JN3_PR_GUARD).length - 1;
    r.real = real.exercisePRs().filter(p => p.id === real.exKey('Step-down')).length;
    const m = jnMutApp(JN3_PR_GUARD, 'if(false) return;', b => jn3Pair(b));
    r.changed = m.changed;
    const sd = m.a.exercisePRs().find(p => p.id === m.a.exKey('Step-down'));
    r.mutant = sd ? sd.v : null;
  } catch(e){ threw = e.message; }
  ok('JNT-03 mutant (exercisePRs kind guard): without it the 10 cm step-down is listed as a 10 lb PR',
     !threw && r.once === 1 && r.real === 0 && r.changed === true && r.mutant === 10, { threw, r });
}
/* WR-01 (11.1-REVIEW): the kinds belong to a Joints-day slot, never to the name. A "Side plank" logged as
   the PUSH day's abs accessory, one set at bodyweight and one with 10 lb (12 reps each, inside the abs
   range), reads as weight × reps in every reader: History, the history panel, Progress, the PRs and the
   export. A Joints side plank held the same week still reads seconds, so the two contexts never bleed
   into each other, and an extra stored on the Joints session itself (a backup can hold one) is still
   an extra: weight × reps. */
function wr01Seed(a){
  const set = (w, r) => ({ w, r, skipped: false });
  a.DB.sessions.push({ id: 'wr1-abs', workout: 'PUSH 1', date: dayOff(-3), endedAt: 101, extras: { abs: { name: 'Side plank', sets: [set('', '12'), set('10', '12')] } },
    entries: [{ name: 'Barbell bench', sets: [set('135', '8')] }] });
  const slots = a.PROGRAM[JN].slots, at = slots.findIndex(s => s.examples.includes('Side plank'));
  const entries = slots.slice(0, at).map(s => ({ name: s.examples[0], sets: [] }));
  entries.push({ name: 'Side plank', sets: [set('25', '45')] });
  const jn = jnSession('wr1-jn', -2, entries);
  jn.extras = { abs: { name: 'Side plank', sets: [set('15', '12')] } };
  a.DB.sessions.push(jn);
  a.__sandbox.sortSessions();
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(wr01Seed);
    const key = a.exKey('Side plank');
    const abs = a.DB.sessions.find(s => s.id === 'wr1-abs'), jn = a.DB.sessions.find(s => s.id === 'wr1-jn');
    const h = jn3Open(a, abs);
    r.history = (h.match(/Side plank<\/strong> — ([^<]*)/) || [])[1];
    const hj = jn3Open(a, jn);
    r.historyJn = (hj.match(/<strong>Side plank<\/strong> — ([^<]*)/) || [])[1];
    r.historyJnExtra = (hj.match(/ — Side plank<\/strong> — ([^<]*)/) || [])[1];
    r.panel = a.__sandbox.exhRowHTML(abs, abs.extras.abs, { isPR: () => false });
    r.panelJn = a.__sandbox.exhRowHTML(jn, jn.entries[jn.entries.length - 1], { isPR: () => false });
    r.export = a.sessionRows(abs).filter(x => x.exercise === 'Side plank').map(x => [x.weight, x.reps]);
    r.exportJn = a.sessionRows(jn).filter(x => x.exercise === 'Side plank').map(x => [x.weight, x.reps]);
    r.loaded = a.__sandbox.exercisesWithData().includes(key);
    r.series = a.__sandbox.exerciseSeries(key).map(p => p.date);
    const pr = a.exercisePRs().find(p => p.id === key);
    r.pr = pr ? [pr.v, pr.r] : null;
    r.recent = a.__sandbox.exerciseHistory(key).map(x => x.setsStr);
    r.secKeys = a.__sandbox.secondsKeys().has(key);
  } catch(e){ threw = e.message; }
  ok('WR-01 abs side plank: History (with the trophy on the 10 lb set), the history panel, the export, Progress and the PRs all read the abs Side plank as weight × reps (12, 10×12), an extra stored on a Joints session reads 15×12 and takes the PR, and the Joints side plank the same week still reads 45 s',
     !threw && r.history === '12, 10×12 🏆' && r.panel.includes('12, 10×12')
     && canon(r.export) === canon([['', '12'], ['10', '12']])
     && r.loaded === true && canon(r.series) === canon([dayOff(-3), dayOff(-2)]) && canon(r.pr) === canon([15, '12'])
     && canon(r.recent) === canon(['45 s', '15×12', '12, 10×12'])
     && /^45 s/.test(String(r.historyJn)) && r.historyJnExtra === '15×12 🏆' && r.panelJn.includes('45 s')
     && canon(r.exportJn) === canon([['', '45 s each side'], ['15', '12']])
     && r.secKeys === true, { threw, r });
}
/* Progress: a Joints session with a step-down, a side plank and the loaded Pallof press. The 45 s hold
   carries a hidden weight of 25, the one a weight typed on Dead bug leaves behind when the slot is
   switched to Side plank: only a kind guard, never a blank-weight test, keeps it out of the e1RM list. */
function jn3Progress(a){
  const set = (w, r) => ({ w: String(w), r: String(r), skipped: false });
  const s = jnSession('jS', -2, [{ name: 'Step-down', sets: [set(8, 10)] }, { name: '45° back extension', sets: [] },
    { name: 'Pallof press', sets: [set(15, 10)] }, { name: 'Cable hip abduction', sets: [] },
    { name: 'Cable external rotation', sets: [] }, { name: 'Side plank', sets: [set('', 30), set(25, 45)] }]);
  s.endedAt = 270;
  s.entries.forEach(e => { if(e.sets.length) e.exId = a.__sandbox.exEnsure(e.name); });   // finishWorkout stamps these
  a.DB.sessions.push(s);
  a.__sandbox.sortSessions();
  return s;
}
function jn3Strength(a, name){
  if(name) a.__sandbox.selectExercise(a.exKey(name));
  return a.viewStrength('');
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jn3Progress(a);
    const k = n => a.exKey(n);
    const load = a.exercisesWithData(), bw = a.__sandbox.bwExercisesWithData();
    r.load = { pallof: load.includes(k('Pallof press')), step: load.includes(k('Step-down')), plank: load.includes(k('Side plank')) };
    r.bw = { step: bw.includes(k('Step-down')), plank: bw.includes(k('Side plank')) };
  } catch(e){ threw = e.message; }
  ok('JNT-03 e1RM: the Pallof press is in the e1RM list, the step-down and the side plank (even with a hidden weight) are not, and both are in the reps list',
     !threw && r.load.pallof === true && r.load.step === false && r.load.plank === false && r.bw.step === true && r.bw.plank === true,
     { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jn3Progress(a);
    const h = jn3Strength(a);
    r.step = h.includes('>Step-down (reps)</option>');
    r.plank = h.includes('>Side plank (seconds)</option>');
  } catch(e){ threw = e.message; }
  ok("JNT-03 labels: Progress lists 'Step-down (reps)' and 'Side plank (seconds)'",
     !threw && r.step === true && r.plank === true, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jn3Progress(a);
    const h = jn3Strength(a, 'Side plank');
    r.missing = ['Total seconds per session', 'best seconds', '>75 s</span>', '30 s, 45 s'].filter(t => !h.includes(t));
    r.reps = h.includes('75 reps');
  } catch(e){ threw = e.message; }
  ok("JNT-03 seconds view: a side plank charts 'Total seconds per session', 'best seconds', and a history row of '30 s, 45 s' totalling '75 s'",
     !threw && r.missing.length === 0 && r.reps === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jn3Progress(a);
    const h = jn3Strength(a, 'Step-down');
    r.missing = ['Total reps per session', '8 cm×10'].filter(t => !h.includes(t));
    r.e1rm = h.includes('Estimated 1-rep max per exercise');
  } catch(e){ threw = e.message; }
  ok("JNT-03 cm view: a step-down charts 'Total reps per session' and its history row reads '8 cm×10'",
     !threw && r.missing.length === 0 && r.e1rm === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(b => jnHist(b, 'jv1', -3, 0, 'Step-down', [[8, 10], [8, 10]]));
    a.__sandbox.togglePreview(JN);
    const h = a.viewPicker();
    r.missing = ['2×6–10/leg', '2×8–12/side', '2×20–45 s/side', '2×8–15</span>',
                 'Power · Rotational throw · each side · optional, off by default', 'Last: 8 cm×10, 8 cm×10'].filter(t => !h.includes(t));
  } catch(e){ threw = e.message; }
  ok('JNT-03 preview: the Joints preview reads /leg, /side and s/side, marks the throw optional and each side, and shows the last step-down in cm',
     !threw && r.missing.length === 0, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    a.__sandbox.togglePreview('PUSH 1');
    const push = a.viewPicker();
    r.push = ['3×5–8</span>', 'Chest · Horizontal push</div>'].filter(t => !push.includes(t));
    a.__sandbox.togglePreview('LEGS 1');
    const legs = a.viewPicker();
    r.legs = legs.includes('Glutes · Lunges · each leg</div>');
    r.side = push.includes('/side') || push.includes('each side') || legs.includes('/leg') || legs.includes('each side');
  } catch(e){ threw = e.message; }
  ok("JNT-03 no regression: the PUSH 1 preview still reads '3×5–8' and 'Chest · Horizontal push', and the LEGS 1 lunges row says each leg from its slot note only",
     !threw && r.push.length === 0 && r.legs === true && r.side === false, { threw, r });
}
/* The export: one Joints session as a stored row. `plankW` is the side plank's stored weight, blank
   unless a check needs the hidden weight a switched slot leaves behind. */
function jn3Export(plankW){
  const set = (w, r) => ({ w: String(w), r: String(r), skipped: false });
  return jnSession('jE', -2, [{ name: 'Step-down', sets: [set(8, 10)] }, { name: '45° back extension', sets: [set(0, 12)] },
    { name: 'Pallof press', sets: [set(15, 12)] }, { name: 'Cable hip abduction', sets: [] },
    { name: 'Cable external rotation', sets: [] }, { name: 'Side plank', sets: [set(plankW || '', 30)] }]);
}
const jn3Cells = (rows, name) => rows.filter(x => x.exercise === name).map(x => [x.weight, x.reps]);
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const rows = a.sessionRows(jn3Export());
    r.cells = ['Step-down', 'Side plank', 'Pallof press', '45° back extension'].map(n => jn3Cells(rows, n));
    const want = JSON.stringify(a.COLLECTIONS.sessions.columns.map(c => c.field));
    r.keys = rows.length === 4 && rows.every(x => JSON.stringify(Object.keys(x)) === want);
  } catch(e){ threw = e.message; }
  ok("JNT-03 export: the step-down exports '8 cm' and '10 each leg', the side plank '30 s each side', the Pallof press '12 each side', the back extension plain '12', and every row keeps the sessions columns",
     !threw && JSON.stringify(r.cells) === JSON.stringify([[['8 cm', '10 each leg']], [['', '30 s each side']], [['15', '12 each side']], [['0', '12']]])
       && r.keys === true, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    r.cells = jn3Cells(a.sessionRows(jn3Export('25')), 'Side plank');
  } catch(e){ threw = e.message; }
  ok("JNT-03 export (hidden weight): a side plank's leftover weight from a switched slot never reaches the export",
     !threw && JSON.stringify(r.cells) === JSON.stringify([['', '30 s each side']]), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    /* The Pallof press picked into a PUSH slot is a main entry on another day: the day gate, not the
       main-entry test, is what keeps its reps plain. */
    const s = { id: 'jQ', workout: 'PUSH 1', date: dayOff(-2), endedAt: 280,
      entries: [{ name: 'Barbell bench press', sets: [{ w: '135', r: '8', skipped: false }] },
                { name: 'Pallof press', sets: [{ w: '15', r: '10', skipped: false }] }],
      extras: { abs: { name: 'Dead bug', sets: [{ w: '0', r: '10', skipped: false }] } } };
    const rows = a.sessionRows(s);
    r.cells = jn3Cells(rows, 'Dead bug');
    r.pallof = jn3Cells(rows, 'Pallof press');
  } catch(e){ threw = e.message; }
  ok("JNT-03 export scope: off the Joints day the abs 'Dead bug' and a Pallof press picked into a PUSH slot export plain reps",
     !threw && JSON.stringify(r.cells) === JSON.stringify([['0', '10']]) && JSON.stringify(r.pallof) === JSON.stringify([['15', '10']]),
     { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    a.DB.sessions.push(jn3Export());
    a.__sandbox.sortSessions();
    const md = a.buildMarkdownExport();
    r.cm = md.includes('8 cm');
    r.sec = md.includes('30 s each side');
  } catch(e){ threw = e.message; }
  ok("JNT-03 export file: the Markdown export of a Joints session says '8 cm' and '30 s each side'",
     !threw && r.cm === true && r.sec === true, { threw, r });
}


/* ── JNT-04: the after-session check on the Joints day (Phase 11.1, plan 04) ──
   Pain 0–10 for four areas and "bowled in the last 48 hours", typed on the Log screen as draft-only
   edits, copied onto the finished session as one top-level `jointCheck`, and read back in History.
   Every stored row here is built with jnSession; the bone emoji is built from its code point. */
const JN4_BONE = String.fromCodePoint(0x1F9B4);
const JN4_WARM = v => `<span style="color:var(--warm-fg);font-weight:700">${v}</span>`;
/* The History joint-check line: from its <strong> to the next <br> or <div, whichever comes first. */
function jn4Line(html){
  const s = String(html || ''), at = s.indexOf(`<strong>${JN4_BONE} Joint check</strong>`);
  if(at < 0) return null;
  const ends = ['<br>', '<div'].map(t => s.indexOf(t, at)).filter(i => i >= 0);
  return s.slice(at, ends.length ? Math.min(...ends) : s.length);
}
/* The S6 card's markup: from its kicker to the Session note card. */
function jn4Card(html){
  const s = String(html || ''), at = s.indexOf('After-session check'), end = s.indexOf('Session note', at);
  return at < 0 ? '' : s.slice(at, end < 0 ? s.length : end);
}
/* Every S6 pain input, as { area, id, value, placeholder } read from its own tag. */
function jn4Inputs(html){
  return (String(html || '').match(/<input[^>]*data-action="setJointPain"[^>]*>/g) || []).map(t => {
    const at = n => { const m = t.match(new RegExp(`\\s${n}="([^"]*)"`)); return m ? m[1] : null; };
    return { area: at('data-area'), id: at('id'), value: at('value'), placeholder: at('placeholder') };
  });
}
/* A stored Joints session with one worked Pallof press set and the given check (undefined = none). */
function jn4Stored(a, id, jc, n){
  const s = jnSession(id, n === undefined ? -3 : n, [{ name: 'Step-down', sets: [] }, { name: '45° back extension', sets: [] },
    { name: 'Pallof press', sets: [{ w: '15', r: '10', skipped: false }] }]);
  if(jc !== undefined) s.jointCheck = jc;
  a.DB.sessions.push(s);
  a.__sandbox.sortSessions();
  return s;
}
/* Finish the open Joints draft with one Pallof press rep logged and return the saved row. */
function jn4Finish(a){
  a.DB.draft.entries[2].sets[0].r = '10';
  a.__sandbox.finishWorkout();
  return a.DB.sessions.filter(s => s && s.workout === JN && !s.deletedAt).sort((x, y) => (y.endedAt || 0) - (x.endedAt || 0))[0] || null;
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jnStart(a);
    const html = a.viewActive();
    r.count = html.split('After-session check').length - 1;
    const cool = html.indexOf('Cool-down stretches'), chk = html.indexOf('After-session check'), note = html.indexOf('Session note');
    r.order = cool >= 0 && chk > cool && note > chk;
    const card = jn4Card(html);
    r.areas = controlsIn(card).filter(c => c.data.action === 'setJointPain').map(c => c.data.area);
    r.labels = (card.match(/<label for="jc-[a-z]+">[^<]*<\/label>/g) || []).map(t => t.replace(/<[^>]*>/g, ''));
    r.placeholders = jn4Inputs(card).map(x => x.placeholder);
    r.ids = jn4Inputs(card).map(x => x.id);
  } catch(e){ threw = e.message; }
  ok("JNT-04 tracer: a Joints draft's Log screen holds one After-session check card between the cool-down and the Session note, with Knee, Elbow, Wrist and Low back inputs (0–10)",
     !threw && r.count === 1 && r.order === true
     && JSON.stringify(r.areas) === JSON.stringify(['knee', 'elbow', 'wrist', 'back'])
     && JSON.stringify(r.labels) === JSON.stringify(['Knee', 'Elbow', 'Wrist', 'Low back'])
     && JSON.stringify(r.placeholders) === JSON.stringify(['0–10', '0–10', '0–10', '0–10'])
     && JSON.stringify(r.ids) === JSON.stringify(['jc-knee', 'jc-elbow', 'jc-wrist', 'jc-back']), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jnStart(a);
    a.DB.updatedAt = 1000;
    const spy = spyPushes(a);
    const knee = controlsIn(a.viewActive()).find(c => c.data.action === 'setJointPain' && c.data.area === 'knee');
    r.found = !!knee;
    if(knee) fireAction(a, 'change', fakeEl(knee.data, { value: '4' }));
    r.draft = a.DB.draft && a.DB.draft.jointCheck;
    r.pushes = spy.n;
    r.updatedAt = a.DB.updatedAt;
    const stored = a.__stored();
    r.stored = stored && stored.draft && stored.draft.jointCheck;
    const s = jn4Finish(a);
    r.saved = s && s.jointCheck;
    const line = jn4Line(jn3Open(a, s));
    r.line = line;
  } catch(e){ threw = e.message; }
  ok('JNT-04 tracer: knee 4 typed on the Log screen is a draft-only edit, lands on the saved session as jointCheck {knee:4}, and History reads it back',
     !threw && r.found === true && canon(r.draft) === canon({ knee: 4 }) && r.pushes === 0 && r.updatedAt === 1000
     && canon(r.stored) === canon({ knee: 4 }) && canon(r.saved) === canon({ knee: 4 })
     && typeof r.line === 'string' && r.line.includes(`${JN4_BONE} Joint check`) && r.line.includes('knee ' + JN4_WARM(4)), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jnStart(a);
    const s = jn4Finish(a);
    r.saved = !!s;
    r.own = s ? Object.prototype.hasOwnProperty.call(s, 'jointCheck') : null;
    r.hist = jn3Open(a, s).includes('Joint check');
  } catch(e){ threw = e.message; }
  ok('JNT-04 empty: a Joints workout finished with nothing answered saves no jointCheck key and shows no Joint check line',
     !threw && r.saved === true && r.own === false && r.hist === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    a.DB.draft = fullDraft(a, 'PUSH 1');
    const push = a.viewActive();
    r.push = push.includes('data-action="setJointPain"') || push.includes('After-session check');
    a.DB.draft = null;
    a.__sandbox.startBackdate(JN);
    r.backdated = a.DB.draft && a.DB.draft.historical === true;
    r.backdatedCard = controlsIn(a.viewActive()).filter(c => c.data.action === 'setJointPain').length;
  } catch(e){ threw = e.message; }
  ok('JNT-04 scope: a PUSH 1 draft shows no after-session check, and a backdated Joints draft shows its four inputs',
     !threw && r.push === false && r.backdated === true && r.backdatedCard === 4, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const full = jn4Stored(a, 'jL1', { knee: 4, elbow: 0, wrist: 1, back: 2, bowled: true, morning: false }, -3);
    full.stairs = { level: '6', seconds: '300', skipped: false, reason: '' };
    a.DB.mobilityLog = a.DB.mobilityLog || {};
    a.DB.mobilityLog[full.date] = { __session: true };
    const h1 = jn3Open(a, full);
    r.full = jn4Line(h1);
    const stair = h1.indexOf('Stair Stepper'), chk = h1.indexOf('Joint check'), mob = h1.indexOf('Mobility</strong>');
    r.order = stair >= 0 && chk > stair && mob > chk;
    const morn = jn4Stored(a, 'jL2', { knee: 1, morning: true }, -5);
    a.__sandbox.toggleHist(-1);
    r.morn = jn4Line(jn3Open(a, morn));
    const bowledNo = jn4Stored(a, 'jL3', { bowled: false }, -7);
    a.__sandbox.toggleHist(-1);
    r.bowledNo = jn3Open(a, bowledNo).includes('Joint check');
  } catch(e){ threw = e.message; }
  const want = `<strong>${JN4_BONE} Joint check</strong> — knee ${JN4_WARM(4)} · elbow 0 · wrist 1 · low back 2 · bowled in the last 48 h · next morning: ${JN4_WARM('not back to normal')}`;
  ok("JNT-04 line: History's Joint check line sits between the Stair Stepper and Mobility lines, bolds 3 or more and 'not back to normal', and a lone bowled 'No' draws no line",
     !threw && r.full === want && r.order === true
     && r.morn === `<strong>${JN4_BONE} Joint check</strong> — knee 1 · next morning: back to normal` && r.bowledNo === false, { threw, r, want });
}

/* The S6 card's draft actions, called directly on a fresh Joints draft. `jc` is the draft's check after
   the calls; `stored` is the stored draft's copy (a draft action saves locally every time). */
function jn4After(calls, seed){
  const a = jnApp();
  jnStart(a);
  if(seed) a.DB.draft.jointCheck = JSON.parse(JSON.stringify(seed));
  a.__sandbox.saveLocal();
  calls.forEach(([fn, ...args]) => a.__sandbox[fn].apply(null, args));
  const stored = a.__stored();
  return { a, jc: a.DB.draft.jointCheck, stored: stored && stored.draft ? stored.draft.jointCheck : undefined };
}
{
  const r = {};
  let threw = null;
  try {
    ['12', '-2', '3.5', 'x', ''].forEach(v => { r[v === '' ? 'empty' : v] = canon(jn4After([['setJointPain', 'knee', v]], { knee: 7 }).jc); });
    const toes = jn4After([['setJointPain', 'toes', '5']], { knee: 2 });
    r.toes = canon(toes.stored);
    const proto = jn4After([['setJointPain', '__proto__', '5']], { knee: 2 });
    r.proto = canon(proto.stored);
    r.protoOwn = Object.keys(proto.a.DB.draft.jointCheck);
  } catch(e){ threw = e.message; }
  ok("JNT-04 clamps: '12' stores 10, '-2' stores 0, '3.5' stores 4, 'x' and an empty box clear the area, and 'toes' or '__proto__' change nothing",
     !threw && r['12'] === canon({ knee: 10 }) && r['-2'] === canon({ knee: 0 }) && r['3.5'] === canon({ knee: 4 })
     && r.x === canon({}) && r.empty === canon({}) && r.toes === canon({ knee: 2 }) && r.proto === canon({ knee: 2 })
     && JSON.stringify(r.protoOwn) === JSON.stringify(['knee']), { threw, r });
}
/* WR-02 (11.1-REVIEW): `change` fires as focus moves to the next box, so a render() there destroyed the
   box Ian had just tapped and closed the phone's keyboard (measured in headless Chrome, see
   11.1-REVIEW-FIX.md). The harness has no focus, so the check encodes the mechanism: the change wrapper
   leaves #app as it was, writes the stored value back into its own box, and redraws only #jc-hint. */
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jnStart(a);
    a.go('train');
    const doc = a.__sandbox.document, app = doc.getElementById('app');
    r.container = jn4Card(a.viewActive()).includes('<div id="jc-hint"></div>');
    const fire = v => fireAction(a, 'change', fakeEl({ action: 'setJointPain', area: 'knee' }, { value: v }));
    app.innerHTML = 'UNTOUCHED';
    doc.getElementById('jc-knee').value = '4';
    fire('4');
    r.app = app.innerHTML;
    r.knee = a.DB.draft.jointCheck.knee;
    r.hint4 = doc.getElementById('jc-hint').innerHTML;
    doc.getElementById('jc-knee').value = '12';
    fire('12');
    r.box12 = doc.getElementById('jc-knee').value;
    r.hint12 = doc.getElementById('jc-hint').innerHTML;
    doc.getElementById('jc-knee').value = '';
    fire('');
    r.hintEmpty = doc.getElementById('jc-hint').innerHTML;
    r.appAfter = app.innerHTML;
    r.stored = canon(a.__stored().draft.jointCheck);
    /* The full card still draws the same hint on the next render. */
    a.DB.draft.jointCheck = { knee: 4 };
    r.rendered = jn4Card(a.viewActive()).includes('<div id="jc-hint"><div class="coach"');
  } catch(e){ threw = e.message; }
  ok('JNT-04 WR-02 pain change: typing a pain value redraws only the hint (3–4, then 5 or more, then none) and the clamped value in its own box, never re-renders the Log screen, and still saves the draft',
     !threw && r.container && r.app === 'UNTOUCHED' && r.appAfter === 'UNTOUCHED' && r.knee === 4
     && r.hint4.includes('Pain 3–4') && r.box12 === '10' && r.hint12.includes('Pain 5 or more') && r.hintEmpty === ''
     && r.stored === canon({}) && r.rendered, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    r.fill = canon(jn4After([['fillJointZeros']], { knee: 3, bowled: true }).jc);
    r.fillStored = canon(jn4After([['fillJointZeros']], { knee: 3, bowled: true }).stored);
    const fireable = jn4After([], { knee: 3 });
    const btn = controlsIn(jn4Card(fireable.a.viewActive())).find(c => c.data.action === 'fillJointZeros');
    r.button = !!btn && btn.tag === 'button';
    if(btn) fireAction(fireable.a, 'click', fakeEl(btn.data));
    r.fired = canon(fireable.a.DB.draft.jointCheck);
  } catch(e){ threw = e.message; }
  const want = canon({ knee: 3, elbow: 0, wrist: 0, back: 0, bowled: true });
  ok('JNT-04 fill: Fill blanks with 0 fills only the empty areas and leaves bowled alone, from the call and from a tap',
     !threw && r.fill === want && r.fillStored === want && r.button === true && r.fired === canon({ knee: 3, elbow: 0, wrist: 0, back: 0 }), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    r.yes = canon(jn4After([['setJointBowled', '1']]).jc);
    r.again = canon(jn4After([['setJointBowled', '1'], ['setJointBowled', '1']]).jc);
    const no = jn4After([['setJointBowled', '0']]);
    r.no = canon(no.jc);
    r.noStored = canon(no.stored);
    r.junk = canon(jn4After([['setJointBowled', '0'], ['setJointBowled', 'x']]).jc);
  } catch(e){ threw = e.message; }
  ok("JNT-04 bowled: Yes stores true, Yes again clears it, No stores an explicit false, and 'x' changes nothing",
     !threw && r.yes === canon({ bowled: true }) && r.again === canon({}) && r.no === canon({ bowled: false })
     && r.noStored === canon({ bowled: false }) && r.junk === canon({ bowled: false }), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const no = jn4After([['setJointBowled', '0']]);
    const tags = jn4Card(no.a.viewActive()).match(/<button[^>]*data-action="setJointBowled"[^>]*>[^<]*<\/button>/g) || [];
    r.tags = tags;
    const noTag = tags.find(t => />No</.test(t)) || '', yesTag = tags.find(t => />Yes</.test(t)) || '';
    r.order = tags.length === 2 && />No</.test(tags[0]) && />Yes</.test(tags[1]);
    r.noActive = /class="active"/.test(noTag) && /aria-pressed="true"/.test(noTag) && /data-v="0"/.test(noTag);
    r.yesIdle = !/class="active"/.test(yesTag) && /aria-pressed="false"/.test(yesTag) && /data-v="1"/.test(yesTag);
    const tap = jn4After([]);
    const yesBtn = controlsIn(jn4Card(tap.a.viewActive())).find(c => c.data.action === 'setJointBowled' && c.data.v === '1');
    if(yesBtn) fireAction(tap.a, 'click', fakeEl(yesBtn.data));
    r.tapped = canon(tap.a.DB.draft.jointCheck);
  } catch(e){ threw = e.message; }
  ok('JNT-04 bowled segments: No and Yes render in that order, the stored answer is the active, pressed one, and a tap on Yes stores true',
     !threw && r.order === true && r.noActive === true && r.yesIdle === true && r.tapped === canon({ bowled: true }), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const card = v => jn4Card(jn4After([['setJointPain', 'knee', v]]).a.viewActive());
    const c4 = card('4'), c6 = card('6'), c2 = card('2');
    r.four = c4.includes('Pain 3–4: next Joints day repeats the same dose, with no ⬆ Add weight.') && !c4.includes('Pain 5 or more');
    r.six = c6.includes('Pain 5 or more: next Joints day, lower the load, range, step or sets for whatever hurts. Sharp or catching pain, new weakness or numbness: stop that exercise and get seen.') && !c6.includes('Pain 3–4');
    r.two = !c2.includes('Pain 3–4') && !c2.includes('Pain 5 or more') && !c2.includes('class="coach"');
    r.warm = /<div class="coach" style="background:var\(--warm-bg\);border:1px solid var\(--warm-bd\)">/.test(c4);
  } catch(e){ threw = e.message; }
  ok('JNT-04 hints: a highest pain of 3–4 shows the repeat-the-dose hint, 5 or more the step-back hint, and 0–2 no hint at all',
     !threw && r.four === true && r.six === true && r.two === true && r.warm === true, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const t = jn4After([['setJointPain', 'knee', '0'], ['setJointBowled', '0']]);
    const s = jn4Finish(t.a);
    r.saved = s && s.jointCheck;
  } catch(e){ threw = e.message; }
  ok('JNT-04 explicit false: knee 0 and bowled No are stored on the session as {knee:0, bowled:false}, never dropped as empty',
     !threw && canon(r.saved) === canon({ knee: 0, bowled: false }), { threw, r });
}
/* Edit a stored Joints session, optionally answer next morning on the STORED row while the edit is open
   (as Today would), then re-save. Returns the draft's check, the knee input's value and the saved check. */
function jn4EditResave(a, jc, morningAfterOpen){
  const s = jn4Stored(a, 'jE1', jc, -2);
  a.DB.draft = null;
  a.__sandbox.editSession(a.DB.sessions.indexOf(s));
  const out = { draft: a.DB.draft ? JSON.parse(JSON.stringify(a.DB.draft.jointCheck || null)) : 'no draft' };
  if(!a.DB.draft) return out;
  const knee = jn4Inputs(jn4Card(a.viewActive())).find(x => x.area === 'knee');
  out.kneeValue = knee ? knee.value : null;
  if(morningAfterOpen !== undefined){
    const row = a.DB.sessions.find(z => z.id === 'jE1');
    row.jointCheck.morning = morningAfterOpen;
  }
  a.__sandbox.finishWorkout();
  const saved = a.DB.sessions.filter(z => z.id === 'jE1');
  out.rows = saved.length;
  out.saved = saved[0] && saved[0].jointCheck;
  return out;
}
{
  const r = {};
  let threw = null;
  try {
    Object.assign(r, jn4EditResave(jnApp(), { knee: 4, bowled: true, morning: false }));
  } catch(e){ threw = e.message; }
  ok('JNT-04 edit: editing a finished Joints session prefills knee 4 and bowled (never the morning answer), and the re-save keeps all three',
     !threw && canon(r.draft) === canon({ knee: 4, bowled: true }) && r.kneeValue === '4'
     && r.rows === 1 && canon(r.saved) === canon({ knee: 4, bowled: true, morning: false }), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    Object.assign(r, jn4EditResave(jnApp(), { knee: 2 }, true));
  } catch(e){ threw = e.message; }
  ok('JNT-04 edit ordering: a next-morning answer given while an edit is open survives the re-save (Pitfall 7)',
     !threw && r.rows === 1 && canon(r.saved) === canon({ knee: 2, morning: true }), { threw, r });
}
const JN4_STORED_ROW = '(DB.sessions||[]).find(z=> z && z.id === d.editRef)';
{
  const r = {};
  let threw = null;
  try {
    const m = jnMutant(JN4_STORED_ROW, 'null');
    r.changed = m.changed;
    m.a.DB = populatedDB(m.a);
    m.a.DB.routineMode = '4day';
    Object.assign(r, jn4EditResave(m.a, { knee: 2 }, true));
  } catch(e){ threw = e.message; }
  ok("JNT-04 mutant: without finishWorkout's stored-row lookup, the Pitfall-7 re-save loses the next-morning answer",
     !threw && r.changed === true && canon(r.saved) === canon({ knee: 2 }), { threw, r });
}

const JN4_FULL = () => ({ knee: 4, elbow: 0, wrist: 1, back: 2, bowled: true, morning: false });
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const fields = a.COLLECTIONS.sessions.columns.map(c => c.field);
    const full = jn4Stored(a, 'jX1', JN4_FULL(), -3);
    const rows = a.__sandbox.sessionRows(full);
    const last = rows[rows.length - 1];
    r.last = last;
    r.keys = JSON.stringify(Object.keys(last || {})) === JSON.stringify(fields);
    r.count = rows.filter(x => String(x.exercise).startsWith('After-session check')).length;
    const morn = a.__sandbox.sessionRows(jn4Stored(a, 'jX2', { morning: true }, -5));
    r.morn = morn[morn.length - 1] && morn[morn.length - 1].exercise;
    r.none = a.__sandbox.sessionRows(jn4Stored(a, 'jX3', undefined, -7)).some(x => String(x.exercise).includes('After-session check'));
  } catch(e){ threw = e.message; }
  const label = 'After-session check: knee 4, elbow 0, wrist 1, low back 2; bowled in last 48 h: yes; next morning back to normal: no';
  ok('JNT-04 export: a Joints session with a check ends in one After-session check row with no set, weight or reps, an unanswered part is left out, and no check means no row',
     !threw && !!r.last && r.last.exercise === label && r.last.set === null && r.last.weight === null && r.last.reps === null
     && r.last.workout === JN && r.keys === true && r.count === 1
     && r.morn === 'After-session check: next morning back to normal: yes' && r.none === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    jn4Stored(a, 'jX1', JN4_FULL(), -3);
    r.md = a.buildMarkdownExport().split('\n').filter(l => l.includes('After-session check: knee 4'));
  } catch(e){ threw = e.message; }
  ok("JNT-04 export file: the Markdown export writes the check as one Workouts row whose set, weight and reps cells are '—'",
     !threw && r.md.length === 1 && /\|\s*—\s*\|\s*—\s*\|\s*—\s*\|\s*$/.test(r.md[0]), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const backup = jc => {
      const s = jnSession('jB1', -3, [{ name: 'Pallof press', sets: [{ w: '15', r: '10', skipped: false }] }]);
      if(jc !== undefined) s.jointCheck = jc;
      return JSON.parse(JSON.stringify(Object.assign(a.__sandbox.blank(), { sessions: [s] })));
    };
    r.with = a.validateBackup(backup(JN4_FULL()));
    r.junk = a.validateBackup(backup('x'));
    r.without = a.validateBackup(backup(undefined));
  } catch(e){ threw = e.message; }
  ok('JNT-04 backups: validateBackup accepts a backup with a check, one whose check is junk, and one without any',
     !threw && r.with === null && r.junk === null && r.without === null, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const m = jnMutant('"SPECIALIZED — JOINTS": { group:"joints"', '"SPECIALIZED — JOINTS (older build)": { group:"joints"');
    r.changed = m.changed;
    const a = m.a;
    a.DB = populatedDB(a);
    a.DB.routineMode = '4day';
    const s = jnSession('jO1', -3, [{ name: 'Step-down', sets: [] }, { name: '45° back extension', sets: [] },
      { name: 'Pallof press', sets: [{ w: '15', r: '10', skipped: false }] }]);
    s.jointCheck = JN4_FULL();
    s.mtime = Date.now();
    a.DB.sessions.push(s);
    a.__sandbox.sortSessions();
    const idx = () => a.DB.sessions.findIndex(z => z.id === 'jO1');
    a.DB.draft = null;
    a.__sandbox.editSession(idx());
    r.draft = a.DB.draft;
    const stale = JSON.parse(JSON.stringify(a.DB));
    const old = stale.sessions.find(z => z.id === 'jO1');
    delete old.jointCheck;
    old.mtime = s.mtime - 60000;
    stale.updatedAt = (a.DB.updatedAt || 0) + 60000;
    const merged = a.mergeDB(stale, JSON.parse(JSON.stringify(a.DB)));
    const mrow = merged.sessions.find(z => z.id === 'jO1');
    r.merge = mrow && mrow.jointCheck;
    a.__sandbox.changeSessionDate(idx(), dayOff(-2));
    r.date = a.DB.sessions[idx()].date === dayOff(-2);
    r.dated = a.DB.sessions[idx()].jointCheck;
    const from = a.__sandbox.exEnsure('Pallof press'), into = a.__sandbox.exEnsure('Band Pallof press');
    a.DB.sessions[idx()].entries[2].exId = from;
    r.merged = a.__sandbox.exMerge(from, into);
    r.renamed = a.DB.sessions[idx()].entries[2].name;
    r.exm = a.DB.sessions[idx()].jointCheck;
  } catch(e){ threw = e.message; }
  const want = canon(JN4_FULL());
  ok('JNT-04 older build: a build without the Joints program refuses to edit the session but keeps its jointCheck through mergeDB, changeSessionDate and exMerge',
     !threw && r.changed === true && r.draft === null && canon(r.merge) === want && r.date === true && canon(r.dated) === want
     && r.merged === true && r.renamed === 'Band Pallof press' && canon(r.exm) === want, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const s = jn4Stored(a, 'jP1', JN4_FULL(), -60);
    s.deletedAt = Date.now() - 40 * 86400000;
    const kept = jn4Stored(a, 'jP2', JN4_FULL(), -50);
    kept.deletedAt = Date.now() - 5 * 86400000;
    const noAnswer = jn4Stored(a, 'jP3', { knee: 3, bowled: false }, -60);
    noAnswer.deletedAt = s.deletedAt;
    a.__sandbox.pruneDeleted();
    r.left = s.jointCheck;
    r.noAnswer = 'jointCheck' in noAnswer;
    r.entries = s.entries.length;
    r.stub = !!a.DB.sessions.find(z => z.id === 'jP1');
    r.recent = canon(kept.jointCheck) === canon(JN4_FULL());
    /* A stub holding only the answer is left as it is: a second prune changes nothing. */
    const before = canon(a.DB.sessions);
    a.__sandbox.pruneDeleted();
    r.stable = canon(a.DB.sessions) === before;
  } catch(e){ threw = e.message; }
  ok('JNT-04 prune: a Joints session deleted 40 days ago loses its pain values and bowled with its entries but keeps its stub and its next-morning answer (CR-01: the merge would only put it back), one with no answer keeps no jointCheck, a second prune changes nothing, and one deleted 5 days ago keeps its check',
     !threw && canon(r.left) === canon({ morning: false }) && r.noAnswer === false && r.entries === 0 && r.stub === true
     && r.recent === true && r.stable === true, { threw, r });
}
{
  const r = { cases: [] };
  let threw = null;
  try {
    [['string', 'x'], ['array', []], ['object', { knee: '<img src=x onerror=alert(1)>', back: 11, bowled: 'yes', morning: 1 }]].forEach(([name, jc], i) => {
      const a = jnApp();
      const s = jn4Stored(a, 'jH' + i, jc, -3);
      const hist = jn3Open(a, s);
      const rows = a.__sandbox.sessionRows(s);
      a.DB.draft = null;
      a.__sandbox.editSession(a.DB.sessions.indexOf(s));
      const draft = a.DB.draft ? a.DB.draft.jointCheck : 'no draft';
      const inputs = jn4Inputs(jn4Card(a.viewActive()));
      r.cases.push({ name,
        line: hist.includes('Joint check'), img: hist.includes('<img'),
        row: rows.some(x => String(x.exercise).includes('After-session check')),
        draft: canon(draft), values: inputs.map(x => x.value) });
    });
  } catch(e){ threw = e.message; }
  ok('JNT-04 hostile: a string, an array or junk values in jointCheck draw no History line, no raw <img, no export row, an empty edit draft and empty inputs',
     !threw && r.cases.length === 3 && r.cases.every(c => c.line === false && c.img === false && c.row === false
       && c.draft === canon({}) && JSON.stringify(c.values) === JSON.stringify(['', '', '', ''])), { threw, r });
}
{
  const a = jnApp();
  ok('JNT-04 schema: the after-session check needs no schema bump, SCHEMA is still 20', a.SCHEMA === 20, a.SCHEMA);
}

/* ── JNT-04 (11.1-05): "Back to normal this morning?" on Today, the day after a Joints session ──
   Every session here is a plain object with an id, a dayOff date, an endedAt and an entries array,
   pushed onto the instance's own DB; populatedDB never gains one. The harness clock is Friday
   7 Aug 2026 12:00 Chicago (afternoon), so yesterday is dayOff(-1). */
const JN5_Q = 'Back to normal this morning?';
const JN5_YES = 'Back to normal — logged.';
const JN5_NO = 'Not back to normal yet — ease off whatever still hurts next Joints day.';
function jn5Add(a, id, extra){
  const s = Object.assign({ id, workout: JN, date: dayOff(-1), endedAt: 9, mtime: 1000, extras: {},
    entries: [{ name: 'Pallof press', sets: [{ w: '15', r: '10', skipped: false }] }] }, extra);
  a.DB.sessions.push(s);
  a.__sandbox.sortSessions();
  return s;
}
const jn5Row = (db, id) => (db.sessions || []).find(s => s && s.id === id) || null;
const jn5Html = a => a.__sandbox.document.getElementById('app').innerHTML || '';
const jn5Toast = a => a.__sandbox.document.getElementById('toast').textContent;
const jn5Ctrls = html => controlsIn(html).filter(c => c.data.action === 'setMorningCheck').map(c => ({ id: c.data.id, v: c.data.v }));
/* A stored jointCheck without the answer's own clock (CR-01), so a check can compare what Ian answered;
   the clock is asserted separately wherever it matters. A clock that is not a positive number stays in,
   so a broken stamp still fails the comparison. */
const jn5Plain = jc => {
  if(!jc || typeof jc !== 'object' || Array.isArray(jc)) return jc;
  const c = Object.assign({}, jc);
  if(typeof c.morningAt === 'number' && c.morningAt > 0) delete c.morningAt;
  return c;
};
/* Fire the setMorningCheck control on Today whose data-id and data-v match; false when none rendered. */
function jn5Tap(a, id, v){
  const c = controlsIn(a.viewToday()).find(x => x.data.action === 'setMorningCheck' && x.data.id === id && x.data.v === v);
  if(c) fireAction(a, 'click', fakeEl(c.data));
  return !!c;
}
/* Today's cards in order after the greeting, the backup and storage banners left out. */
function jn5Cards(html){
  const s = String(html || ''), h = s.indexOf('</h1>');
  return s.slice(h < 0 ? 0 : h).split('<div class="card"').slice(1)
    .filter(c => !c.includes('Back up your data') && !c.includes('This device is out of storage'));
}
/* One Joints session yesterday on populatedDB (4-day mode), answered by a tap on Today; returns the
   app, the push spy and the stale copy a second device still holds (the row before the answer,
   updatedAt a minute past this instance's frozen clock, so the stale side is the newer one). */
function jn5Answer(a, v){
  jn5Add(a, 'jn-y', { jointCheck: { knee: 2 } });
  a.DB.updatedAt = 1000;
  a.go('today');
  const spy = spyPushes(a);
  const tapped = jn5Tap(a, 'jn-y', v);
  const local = clone(a.DB);
  const stale = clone(local);
  const sr = jn5Row(stale, 'jn-y');
  if(sr){ sr.jointCheck = { knee: 2 }; sr.mtime = 1000; }
  stale.updatedAt = a.__sandbox.Date.now() + 60000;
  const once = a.mergeDB(clone(stale), clone(local));
  const twice = a.mergeDB(clone(stale), clone(once));
  return { tapped, spy, local, stale, once, twice };
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(x => jn5Add(x, 'jn-y', { jointCheck: { knee: 2 } }));
    const html = a.viewToday();
    r.q = html.indexOf(JN5_Q);
    r.start = html.indexOf('data-action="startWorkout"');
    r.first = (jn5Cards(html)[0] || '').includes(JN5_Q);
    r.ctrls = jn5Ctrls(html);
    r.labels = (html.match(/<button[^>]*data-action="setMorningCheck"[^>]*>[^<]*<\/button>/g) || []).map(t => t.replace(/<[^>]*>/g, ''));
    r.kicker = html.includes('Joints day · next morning');
    r.helper = html.includes('Knee, elbow, wrist and low back, after yesterday’s Joints day.');
  } catch(e){ threw = e.message; }
  ok('JNT-04 tracer: the day after a Joints session, Today asks "Back to normal this morning?" first, ahead of the workout card, with Not yet (0) and Yes, back to normal (1) on that session',
     !threw && r.q >= 0 && r.start > r.q && r.first && r.kicker && r.helper
     && canon(r.ctrls) === canon([{ id: 'jn-y', v: '0' }, { id: 'jn-y', v: '1' }])
     && canon(r.labels) === canon(['Not yet', 'Yes, back to normal']), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const before = 1000;
    const out = jn5Answer(a, '1');
    const row = jn5Row(a.DB, 'jn-y');
    r.tapped = out.tapped;
    r.jc = row && row.jointCheck;
    r.mtime = row && row.mtime;
    r.now = a.__sandbox.Date.now();
    r.pushes = out.spy.n;
    r.updated = a.DB.updatedAt !== before;
    r.toast = jn5Toast(a);
    const html = jn5Html(a), cards = jn5Cards(html);
    r.logged = (cards[cards.length - 1] || '').includes(JN5_YES);
    r.question = html.includes(JN5_Q);
    r.ctrls = jn5Ctrls(html);
    r.after = html.indexOf('Change answer') > html.indexOf('What did you do today?') && html.indexOf('What did you do today?') >= 0;
  } catch(e){ threw = e.message; }
  ok('JNT-04 tracer (tap): Yes stores morning true on that session with its own clock (morningAt, the row mtime left alone, CR-01) and save() (one push, updatedAt bumped), toasts, and the card moves to the end reading "Back to normal — logged." with Change answer (0)',
     !threw && r.tapped && canon(jn5Plain(r.jc)) === canon({ knee: 2, morning: true }) && r.jc.morningAt === r.now && r.mtime === 1000 && r.pushes === 1 && r.updated
     && r.toast === 'Logged: back to normal' && r.logged && !r.question && r.after
     && canon(r.ctrls) === canon([{ id: 'jn-y', v: '0' }]), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const out = jn5Answer(jnApp(), '1');
    r.staleNewer = out.stale.updatedAt > out.local.updatedAt;
    r.once = jn5Row(out.once, 'jn-y') && jn5Row(out.once, 'jn-y').jointCheck;
    r.twice = jn5Row(out.twice, 'jn-y') && jn5Row(out.twice, 'jn-y').jointCheck;
  } catch(e){ threw = e.message; }
  ok('JNT-04 tracer (replay): a stale device holding the unanswered row (mtime 1000, newer updatedAt) never overwrites morning true, and replaying it again still keeps it',
     !threw && r.staleNewer && canon(jn5Plain(r.once)) === canon({ knee: 2, morning: true }) && canon(jn5Plain(r.twice)) === canon({ knee: 2, morning: true }), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp();
    const out = jn5Answer(a, '0');
    const row = jn5Row(a.DB, 'jn-y');
    r.tapped = out.tapped;
    r.jc = row && row.jointCheck;
    r.explicit = !!row && !!row.jointCheck && row.jointCheck.morning === false;
    r.pushes = out.spy.n;
    r.toast = jn5Toast(a);
    r.text = jn5Html(a).includes(JN5_NO);
    r.once = jn5Row(out.once, 'jn-y') && jn5Row(out.once, 'jn-y').jointCheck;
    r.twice = jn5Row(out.twice, 'jn-y') && jn5Row(out.twice, 'jn-y').jointCheck;
  } catch(e){ threw = e.message; }
  ok('JNT-04 explicit false: Not yet stores morning as an explicit false, toasts, and the stale-device merge and its replay both keep false',
     !threw && r.tapped && r.explicit && canon(jn5Plain(r.jc)) === canon({ knee: 2, morning: false }) && r.pushes === 1
     && r.toast === 'Logged: not back to normal' && r.text
     && canon(jn5Plain(r.once)) === canon({ knee: 2, morning: false }) && canon(jn5Plain(r.twice)) === canon({ knee: 2, morning: false }), { threw, r });
}
const JN5_MERGE_CALL = 'out.sessions = mergeMorningAnswers(r, l, out.sessions);';
{
  const r = {};
  let threw = null;
  try {
    const m = jnMutant(JN5_MERGE_CALL, '');
    r.changed = m.changed;
    m.a.DB = populatedDB(m.a);
    m.a.DB.routineMode = '4day';
    const out = jn5Answer(m.a, '1');
    r.local = jn5Row(out.local, 'jn-y') && jn5Row(out.local, 'jn-y').jointCheck;
    r.mtime = jn5Row(out.local, 'jn-y') && jn5Row(out.local, 'jn-y').mtime;
    r.once = jn5Row(out.once, 'jn-y') && jn5Row(out.once, 'jn-y').jointCheck;
  } catch(e){ threw = e.message; }
  ok("JNT-04 mutant (CR-01): without mergeDB's call to mergeMorningAnswers, the row keeps mtime 1000, the newer stale copy wins the tie, and the morning answer is lost",
     !threw && r.changed === true && canon(jn5Plain(r.local)) === canon({ knee: 2, morning: true }) && r.mtime === 1000
     && canon(r.once) === canon({ knee: 2 }), { threw, r });
}
{
  const a = jnApp();
  const f = a.__sandbox.setMorningCheck;
  const src = typeof f === 'function' ? Function.prototype.toString.call(f) : '';
  const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const pushers = Object.keys(a.__sandbox).filter(k => {
    const g = a.__sandbox[k];
    if(typeof g !== 'function') return false;
    const s = stripComments(Function.prototype.toString.call(g));
    return /\bDB\.draft\b/.test(s) && /(?<![\w.$])save\(\)/.test(s);
  }).sort();
  ok('JNT-04 draft-free: setMorningCheck exists, its source (comments included) never names DB.draft, and the draft pushers are still exactly exPick, finishWorkout and pickEx',
     typeof f === 'function' && !/DB\.draft/.test(src) && canon(pushers) === canon(DRAFT_PUSHERS), { type: typeof f, pushers });
}
/* This instance's clock at 08:00 Chicago on the frozen calendar day (the morning card order), built
   the same way as f2Evening. */
function jnMorning(a){
  const ms = Date.parse('2026-08-07T13:00:00Z'), Base = a.__sandbox.Date;
  function Morning(...args){
    if(!new.target) return new Base(ms).toString();
    return args.length ? new Base(...args) : new Base(ms);
  }
  Morning.prototype = Base.prototype;
  Morning.now = () => ms; Morning.parse = Base.parse; Morning.UTC = Base.UTC;
  a.__sandbox.Date = Morning;
}
{
  const r = {};
  let threw = null;
  try {
    const a = loadApp(APP_PATH);
    a.DB = a.blank();
    jn5Add(a, 'jn-y');
    jnMorning(a);
    const cards = jn5Cards(a.viewToday());
    r.count = cards.length;
    r.first = (cards[0] || '').includes('Morning weigh-in');
    r.second = (cards[1] || '').includes(JN5_Q);
    r.rest = cards.slice(2).every(c => !c.includes(JN5_Q) && !c.includes('Morning weigh-in'));
  } catch(e){ threw = e.message; }
  ok('JNT-04 placement (morning, not weighed): Morning weigh-in leads, the S7 question comes right after it, before every other card',
     !threw && r.count > 2 && r.first && r.second && r.rest, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(x => jn5Add(x, 'jn-y'));
    jnMorning(a);
    const html = a.viewToday(), cards = jn5Cards(html);
    r.first = (cards[0] || '').includes(JN5_Q);
    r.weighLast = /weigh-in/i.test(cards[cards.length - 1] || '');
    r.beforeWorkout = html.indexOf(JN5_Q) < html.indexOf('data-action="startWorkout"');
  } catch(e){ threw = e.message; }
  ok('JNT-04 placement (morning, weighed): once both are weighed in, the S7 question is the first card, ahead of the weather and workout cards',
     !threw && r.first && r.weighLast && r.beforeWorkout, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(x => jn5Add(x, 'jn-y'));
    f2Evening(a);
    const cards = jn5Cards(a.viewToday());
    r.first = (cards[0] || '').includes(JN5_Q);
    r.second = (cards[1] || '').includes('What did you do today?');
  } catch(e){ threw = e.message; }
  ok('JNT-04 placement (evening): the S7 question is still asked all evening, first, ahead of "What did you do today?"',
     !threw && r.first && r.second, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(x => jn5Add(x, 'jn-y', { jointCheck: { morning: true } }));
    const cards = jn5Cards(a.viewToday());
    r.last = (cards[cards.length - 1] || '').includes(JN5_YES);
    r.before = (cards[cards.length - 2] || '').includes('What did you do today?');
    r.once = cards.filter(c => c.includes('Joints day · next morning')).length;
  } catch(e){ threw = e.message; }
  ok('JNT-04 answered placement: once answered, the S7 card moves after "What did you do today?" to the end of Today',
     !threw && r.last && r.before && r.once === 1, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(x => { jn5Add(x, 'jn-b', { endedAt: 20 }); jn5Add(x, 'jn-a', { endedAt: 10, jointCheck: { knee: 1 } }); });
    r.ctrls = jn5Ctrls(a.viewToday());
    r.tapped = jn5Tap(a, 'jn-b', '1');
    r.b = jn5Row(a.DB, 'jn-b').jointCheck;
    r.a = jn5Row(a.DB, 'jn-a').jointCheck;
    r.aMtime = jn5Row(a.DB, 'jn-a').mtime;
  } catch(e){ threw = e.message; }
  ok('JNT-04 two sessions: with two Joints sessions yesterday the card asks about the later one (endedAt 20), and answering it leaves the other untouched',
     !threw && canon(r.ctrls) === canon([{ id: 'jn-b', v: '0' }, { id: 'jn-b', v: '1' }]) && r.tapped
     && canon(jn5Plain(r.b)) === canon({ morning: true }) && canon(r.a) === canon({ knee: 1 }) && r.aMtime === 1000, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const shows = seed => { const a = jnApp(seed); return a.viewToday().includes(JN5_Q); };
    r.twoDays = shows(x => jn5Add(x, 'jn-2', { date: dayOff(-2) }));
    r.skipped = shows(x => jn5Add(x, 'jn-s', { skipped: true, entries: [] }));
    r.deleted = shows(x => jn5Add(x, 'jn-d', { deletedAt: 5 }));
    r.pull = shows(x => jn5Add(x, 'p-y', { workout: 'PULL 1', entries: [{ name: 'Pull-up', sets: [{ w: '0', r: '8', skipped: false }] }] }));
    r.today = shows(x => jn5Add(x, 'jn-t', { date: dayOff(0) }));
    r.noCheck = shows(x => jn5Add(x, 'jn-n'));
  } catch(e){ threw = e.message; }
  ok('JNT-04 no card: a Joints session two days ago or today, a skipped or deleted one, or a Pull day yesterday asks nothing; yesterday\'s Joints session without a check still asks',
     !threw && !r.twoDays && !r.skipped && !r.deleted && !r.pull && !r.today && r.noCheck, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(x => {
      jn5Add(x, 'jn-y');
      jn5Add(x, 'jn-d', { deletedAt: 5 });
      jn5Add(x, 'jn-s', { skipped: true, entries: [] });
      jn5Add(x, 'p-y', { workout: 'PULL 1', entries: [{ name: 'Pull-up', sets: [{ w: '0', r: '8', skipped: false }] }] });
    });
    const spy = spyPushes(a);
    const before = canon(a.DB.sessions);
    const f = a.__sandbox.setMorningCheck;
    [['nope', '1'], ['jn-d', '1'], ['jn-y', '2'], ['jn-y', 1], ['jn-y', undefined], ['p-y', '1'], ['jn-s', '1'], [undefined, '1']]
      .forEach(([id, v]) => f(id, v));
    r.same = canon(a.DB.sessions) === before;
    r.pushes = spy.n;
    jn5Row(a.DB, 'jn-y').deletedAt = 7;
    r.gone = !a.viewToday().includes(JN5_Q);
  } catch(e){ threw = e.message; }
  ok('JNT-04 refusals: an unknown, deleted or skipped id, a Pull session, or a value other than \'0\'/\'1\' changes no session and pushes nothing; a deleted session\'s card is gone on the next render',
     !threw && r.same && r.pushes === 0 && r.gone, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(x => jn5Add(x, 'jn-y', { jointCheck: { morning: true } }));
    a.go('today');
    r.tapped = jn5Tap(a, 'jn-y', '0');
    const row = jn5Row(a.DB, 'jn-y');
    r.explicit = row.jointCheck.morning === false;
    r.toast = jn5Toast(a);
    const html = jn5Html(a);
    r.text = html.includes(JN5_NO);
    r.ctrls = jn5Ctrls(html);
    r.label = /data-action="setMorningCheck"[^>]*>Change answer<\/button>/.test(html);
  } catch(e){ threw = e.message; }
  ok('JNT-04 change answer: from back to normal, Change answer stores an explicit false, toasts, and the card reads the not-yet line with Change answer (1)',
     !threw && r.tapped && r.explicit && r.toast === 'Logged: not back to normal' && r.text && r.label
     && canon(r.ctrls) === canon([{ id: 'jn-y', v: '1' }]), { threw, r });
}
const JN5_HOSTILE_ID = 'j"><img src=x>';
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(x => jn5Add(x, JN5_HOSTILE_ID));
    const html = a.viewToday();
    r.raw = html.includes('"><img');
    r.ids = jn5Ctrls(html).map(c => c.id);
    r.tapped = jn5Tap(a, JN5_HOSTILE_ID, '1');
    r.jc = jn5Row(a.DB, JN5_HOSTILE_ID).jointCheck;
  } catch(e){ threw = e.message; }
  ok('JNT-04 hostile id: a session id carrying markup is escaped into the double-quoted data-id, decodes back to the exact id, and answers that session',
     !threw && !r.raw && r.ids.length === 2 && r.ids.every(i => i === JN5_HOSTILE_ID) && r.tapped && canon(jn5Plain(r.jc)) === canon({ morning: true }), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    /* A card whose data-id could never find its session again (a number, an empty or a missing id)
       would be a question nobody can answer, so none is drawn. */
    r.cases = [42, '', null].map(id => {
      const a = jnApp(x => jn5Add(x, 'tmp', { id }));
      return a.viewToday().includes(JN5_Q);
    });
  } catch(e){ threw = e.message; }
  ok('JNT-04 unusable id: yesterday\'s Joints session with a numeric, empty or missing id draws no card',
     !threw && canon(r.cases) === canon([false, false, false]), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    r.cases = ['x', ['morning'], { morning: 'yes' }, { morning: 1 }].map(jc => {
      const a = jnApp(x => jn5Add(x, 'jn-h', { jointCheck: jc }));
      const html = a.viewToday();
      const tapped = jn5Tap(a, 'jn-h', '1');
      return { q: html.includes(JN5_Q), tapped, jc: jn5Row(a.DB, 'jn-h').jointCheck };
    });
  } catch(e){ threw = e.message; }
  ok('JNT-04 hostile jointCheck: a string, an array or a non-boolean morning renders the unanswered card without throwing, and answering stores a clean morning true',
     !threw && r.cases.length === 4 && r.cases.every(c => c.q && c.tapped && c.jc && c.jc.morning === true)
     && canon(jn5Plain(r.cases[0].jc)) === canon({ morning: true }) && canon(jn5Plain(r.cases[1].jc)) === canon({ morning: true }), { threw, r });
}

/* ── CR-01 (11.1-REVIEW): the next-morning answer merges apart from its session row ──
   Two devices change the same Joints session before they sync: one answers on Today through the real
   setMorningCheck, the other re-saves an edit through the real editSession and finishWorkout. Both
   changes must survive in either merge order, and replaying either stale copy must change nothing. */
function cr01Base(){
  return { id: 'jY', workout: JN, date: dayOff(-1), startedAt: null, endedAt: 2000, durationMin: 30, extras: {}, note: '',
    stairs: null, entries: [{ name: 'Step-down', sets: [{ w: '8', r: '8', skipped: false }] }], jointCheck: { knee: 3 }, mtime: 1000 };
}
function cr01Device(){
  const a = jnApp();
  a.DB.sessions.push(clone(cr01Base()));
  a.__sandbox.sortSessions();
  return a;
}
const cr01Row = db => (db.sessions || []).find(s => s && s.id === 'jY') || null;
/* The edit: reps 8 to 9 and knee to `knee`, re-saved through the real edit path. */
function cr01Edit(a, knee){
  a.DB.draft = null;
  a.__sandbox.editSession(a.DB.sessions.indexOf(cr01Row(a.DB)));
  a.DB.draft.entries[0].sets[0].r = '9';
  a.DB.draft.jointCheck = Object.assign({}, a.DB.draft.jointCheck, { knee });
  a.__sandbox.finishWorkout();
  return clone(a.DB);
}
const cr01Pick = db => { const s = cr01Row(db); return s ? { r: s.entries[0].sets[0].r, jc: jn5Plain(s.jointCheck) } : null; };
{
  const r = {};
  let threw = null;
  try {
    /* Direction 1: A answers "Not yet"; B, which never received it, re-saves an edit (knee 3 to 1, so only
       the answer pauses the next Joints day). */
    const A = cr01Device(), B = cr01Device();
    A.__sandbox.setMorningCheck('jY', '0');
    const a1 = clone(A.DB), b1 = cr01Edit(B, 1);
    const m1 = A.mergeDB(clone(a1), clone(b1)), m2 = A.mergeDB(clone(b1), clone(a1));
    r.d1 = [cr01Pick(m1), cr01Pick(m2)];
    r.d1Replay = [A.mergeDB(clone(a1), clone(m1)), A.mergeDB(clone(m1), clone(b1)), A.mergeDB(clone(m1), clone(m1))].map(cr01Pick);
    A.DB = A.mergeDB(clone(b1), clone(a1));
    const gate = A.__sandbox.jointGate(JN, null);
    r.gate = gate && { paused: gate.paused, morningFalse: gate.morningFalse, max: gate.max };
    /* Direction 2: B's edit lands a minute before A, still holding the old copy, taps "Yes". */
    const C = cr01Device(), D = cr01Device();
    const d2 = cr01Edit(D, 4);
    cr01Row(d2).mtime = C.__sandbox.Date.now() - 60000;
    C.__sandbox.setMorningCheck('jY', '1');
    const c2 = clone(C.DB);
    r.tapMtime = cr01Row(c2).mtime;
    const n1 = C.mergeDB(clone(c2), clone(d2)), n2 = C.mergeDB(clone(d2), clone(c2));
    r.d2 = [cr01Pick(n1), cr01Pick(n2)];
    r.d2Replay = [C.mergeDB(clone(c2), clone(n1)), C.mergeDB(clone(n1), clone(c2)), C.mergeDB(clone(d2), clone(n2))].map(cr01Pick);
  } catch(e){ threw = e.message; }
  const want1 = canon({ r: '9', jc: { knee: 1, morning: false } }), want2 = canon({ r: '9', jc: { knee: 4, morning: true } });
  ok('JNT-04 CR-01 concurrent: an answer on one device and an edit re-saved on another both survive, in either merge order, and replaying either stale copy changes nothing',
     !threw && r.d1.concat(r.d1Replay).every(x => canon(x) === want1) && r.d2.concat(r.d2Replay).every(x => canon(x) === want2), { threw, r });
  ok("JNT-04 CR-01 concurrent (gate): after the merge, the dropped-by-overwrite \"Not yet\" still pauses the next Joints day's ⬆ Add weight",
     !threw && canon(r.gate) === canon({ paused: true, morningFalse: true, max: 1 }), { threw, r });
  ok('JNT-04 CR-01 concurrent (no re-stamp): the tap leaves the row mtime at 1000, so a stale copy can never carry its sets over a newer edit',
     !threw && r.tapMtime === 1000, { threw, r });
}
/* An answer as the merge reads it, computed here independently of the app: the clock is a positive
   finite number or 0, and on a tie false beats true. */
function cr01Ans(s){
  const jc = s && s.jointCheck;
  if(!jc || typeof jc !== 'object' || Array.isArray(jc) || typeof jc.morning !== 'boolean') return null;
  const at = typeof jc.morningAt === 'number' && isFinite(jc.morningAt) && jc.morningAt > 0 ? jc.morningAt : 0;
  return { v: jc.morning, at };
}
const cr01Over = (a, b) => a.at !== b.at ? a.at > b.at : (a.v === false && b.v === true);
function cr01Db(cr, row, updatedAt){
  const d = cr.blank();
  d.sessions = row ? [row] : [];
  d.updatedAt = updatedAt;
  return d;
}
const cr01Perms = xs => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => cr01Perms(xs.slice(0, i).concat(xs.slice(i + 1))).map(p => [x].concat(p)));
{
  /* Seeded three-replica laws (overlay #97, #95): every order and both groupings give the answer that is the
     maximum over every copy, the rest of the row from the copy with the newest mtime (all distinct here),
     and a merge of the result with itself or with any input changes nothing. Copies may lack the row (a
     hard delete), be tombstones, carry no answer, or carry a clock that is missing, zero or not a number. */
  const cr = loadApp(APP_PATH);
  const rand = mulberry32(20261213);
  const AT = [undefined, 0, 5, 5, 9, '9e99', -1, null];
  const fails = [];
  let checked = 0;
  for(let n = 0; n < 150; n++){
    const mt = [100, 200, 300].sort(() => rand() - 0.5);
    const reps = [];
    const dbs = [0, 1, 2].map(i => {
      if(rand() < 0.15) return cr01Db(cr, null, 10 + i);
      const row = { id: 'jL', workout: JN, date: dayOff(-1), endedAt: 5, extras: {}, mtime: mt[i],
        entries: [{ name: 'Step-down', sets: [{ w: '8', r: String(10 + i), skipped: false }] }] };
      if(rand() < 0.25) row.deletedAt = 50;
      const p = rand();
      if(p < 0.7){
        row.jointCheck = { knee: i, morning: rand() < 0.5 };
        const at = AT[Math.floor(rand() * AT.length)];
        if(at !== undefined) row.jointCheck.morningAt = at;
      } else if(p < 0.85) row.jointCheck = { knee: i };
      reps.push(row);
      return cr01Db(cr, row, 10 + i);
    });
    if(!reps.length) continue;
    const answers = reps.map(cr01Ans).filter(Boolean);
    const want = answers.length ? answers.reduce((b, x) => cr01Over(x, b) ? x : b) : null;
    const top = reps.reduce((b, x) => x.mtime > b.mtime ? x : b);
    cr01Perms([0, 1, 2]).forEach(([x, y, z]) => [false, true].forEach(lw => {
      const g1 = cr.mergeDB(cr.mergeDB(clone(dbs[x]), clone(dbs[y]), lw), clone(dbs[z]), lw);
      const g2 = cr.mergeDB(clone(dbs[x]), cr.mergeDB(clone(dbs[y]), clone(dbs[z]), lw), lw);
      [g1, g2].forEach((g, gi) => {
        checked++;
        const s = (g.sessions || []).find(q => q && q.id === 'jL');
        const got = cr01Ans(s);
        const okAns = want ? (got && got.v === want.v && got.at === want.at) : got === null;
        const okRow = s && s.entries[0].sets[0].r === top.entries[0].sets[0].r && !!s.deletedAt === !!top.deletedAt
          && (s.jointCheck && 'knee' in s.jointCheck ? s.jointCheck.knee : null) === (top.jointCheck && 'knee' in top.jointCheck ? top.jointCheck.knee : null);
        const again = [g].concat(dbs).every(d => canon((cr.mergeDB(clone(d), clone(g), lw).sessions || []).find(q => q && q.id === 'jL')) === canon(s)
          && canon((cr.mergeDB(clone(g), clone(d), lw).sessions || []).find(q => q && q.id === 'jL')) === canon(s));
        if(!(okAns && okRow && again) && fails.length < 3) fails.push({ n, order: [x, y, z], lw, gi, want, got, okRow, again });
      });
    }));
  }
  ok('JNT-04 CR-01 laws: over 150 seeded three-replica fixtures, every order and both groupings give the newest answer across every copy (false wins a clock tie, a missing answer never erases one), the rest of the row from the newest mtime, and re-merging the result with itself or any input changes nothing',
     checked > 1000 && fails.length === 0, { checked, fails });
}
{
  const cr = loadApp(APP_PATH);
  const row = (mtime, jc, extra) => Object.assign({ id: 'jT', workout: JN, date: dayOff(-1), endedAt: 5, extras: {}, mtime,
    entries: [{ name: 'Step-down', sets: [{ w: '8', r: String(mtime), skipped: false }] }] }, jc ? { jointCheck: jc } : {}, extra || {});
  const answerIn = db => cr01Ans((db.sessions || []).find(q => q && q.id === 'jT'));
  const everyWay = dbs => {
    const out = [];
    cr01Perms([0, 1, 2]).forEach(([x, y, z]) => [false, true].forEach(lw => {
      out.push(cr.mergeDB(cr.mergeDB(clone(dbs[x]), clone(dbs[y]), lw), clone(dbs[z]), lw));
      out.push(cr.mergeDB(clone(dbs[x]), cr.mergeDB(clone(dbs[y]), clone(dbs[z]), lw), lw));
    }));
    return out;
  };
  /* A tie on every clock the merge compares: the same row mtime, the same updatedAt, the same answer clock. */
  const tie = [true, false, true].map(v => cr01Db(cr, row(500, { morning: v, morningAt: 7 }), 900));
  const tieAns = everyWay(tie).map(answerIn);
  ok('JNT-04 CR-01 tie: three copies tied on the row mtime, updatedAt and the answer clock give "Not yet" in every order and grouping',
     tieAns.length === 24 && tieAns.every(x => x && x.v === false && x.at === 7), tieAns.slice(0, 3));
  /* Answered on A, deleted on B without the answer, restored on C from B's copy: the restored row keeps it. */
  const restore = [cr01Db(cr, row(1, { morning: false, morningAt: 5 }), 10), cr01Db(cr, row(2, null, { deletedAt: 2 }), 20), cr01Db(cr, row(3), 30)];
  const restored = everyWay(restore).map(db => (db.sessions || []).find(q => q && q.id === 'jT'));
  ok('JNT-04 CR-01 tombstone: an answer given before a delete survives a newer tombstone and a newer restore that never held it, in every order and grouping',
     restored.length === 24 && restored.every(s => s && !s.deletedAt && s.entries[0].sets[0].r === '3' && s.jointCheck && s.jointCheck.morning === false && s.jointCheck.morningAt === 5),
     restored.slice(0, 2));
  /* A copy from before the answer had a clock (row touched, no morningAt) against a clocked answer on an
     older row: the newer row stays, and the clocked answer wins it. */
  const legacy = cr.mergeDB(cr01Db(cr, row(5000, { morning: true }), 10), cr01Db(cr, row(1000, { morning: false, morningAt: 3000 }), 20));
  const ls = (legacy.sessions || []).find(q => q && q.id === 'jT');
  ok('JNT-04 CR-01 unclocked answer: an answer stored without morningAt loses to any stamped one, and the row still comes from the newer mtime',
     !!ls && ls.entries[0].sets[0].r === '5000' && ls.jointCheck.morning === false && ls.jointCheck.morningAt === 3000, ls && ls.jointCheck);
  /* An older build merges whole rows (the frozen mergeDB_legacy stands in for it): its copy without the
     answer can win the cloud, and the next merge on a current build puts the answer back. */
  const cloud = cr01Db(cr, row(1000, { knee: 2, morning: true, morningAt: 4000 }), 100);
  const oldDevice = cr01Db(cr, row(1000, { knee: 2 }), 200);
  const oldWrite = cr.mergeDB_legacy(clone(cloud), clone(oldDevice));
  const healed = cr.mergeDB(clone(oldWrite), clone(cloud));
  const oldRow = (oldWrite.sessions || []).find(q => q && q.id === 'jT'), healedRow = (healed.sessions || []).find(q => q && q.id === 'jT');
  ok('JNT-04 CR-01 older build: a whole-row merge from a build without the answer clock can drop the answer from the cloud, and the next current merge puts it back',
     !!oldRow && !!healedRow && canon(oldRow.jointCheck) === canon({ knee: 2 }) && canon(healedRow.jointCheck) === canon({ knee: 2, morning: true, morningAt: 4000 }),
     { old: oldRow && oldRow.jointCheck, healed: healedRow && healedRow.jointCheck });
}
{
  const r = {};
  let threw = null;
  try {
    /* A stored clock that runs ahead (another device, or a hand-edited backup): Change answer still wins. */
    const a = jnApp(x => jn5Add(x, 'jn-f', { jointCheck: { morning: true, morningAt: 1e15 } }));
    const other = clone(a.DB);
    a.__sandbox.setMorningCheck('jn-f', '0');
    r.at = jn5Row(a.DB, 'jn-f').jointCheck.morningAt;
    const m = a.mergeDB(clone(other), clone(a.DB));
    r.merged = jn5Row(m, 'jn-f').jointCheck;
    /* A re-saved edit keeps the stored clock exactly, so an old answer never looks new. */
    Object.assign(r, { resave: jn4EditResave(jnApp(), { knee: 2, morning: true, morningAt: 4242 }).saved });
  } catch(e){ threw = e.message; }
  ok('JNT-04 CR-01 clock: Change answer moves the clock past a stored one that runs ahead and wins the merge, and a re-saved edit keeps the stored clock unchanged',
     !threw && r.at === 1e15 + 1 && canon(r.merged) === canon({ morning: false, morningAt: 1e15 + 1 })
     && canon(r.resave) === canon({ knee: 2, morning: true, morningAt: 4242 }), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(x => { jn5Add(x, 'jn-2', { date: dayOff(-2), jointCheck: { knee: 1 } }); jn5Add(x, 'jn-3', { date: dayOff(-3) }); });
    const spy = spyPushes(a);
    a.go('today'); a.viewToday();
    jnMorning(a); a.viewToday();
    f2Evening(a); a.viewToday();
    const two = jn5Row(a.DB, 'jn-2'), three = jn5Row(a.DB, 'jn-3');
    r.two = two.jointCheck; r.three = 'jointCheck' in three; r.mtimes = [two.mtime, three.mtime]; r.pushes = spy.n;
  } catch(e){ threw = e.message; }
  ok('JNT-04 missed morning: Today never records an answer Ian did not tap; a Joints session from an earlier day keeps no morning answer at all',
     !threw && canon(r.two) === canon({ knee: 1 }) && r.three === false && canon(r.mtimes) === canon([1000, 1000]) && r.pushes === 0, { threw, r });
}
{
  /* The F2 escape, decode and button checks only cover S7 if these two corpus states really draw it. */
  const states = f2Corpus().filter(c => c.label.startsWith("Today: yesterday's Joints session"));
  const open = states[0] ? states[0].html : '', done = states[1] ? states[1].html : '';
  ok('JNT-04 corpus: the two F2 Today states draw the S7 card, open with both answers and answered with Change answer',
     states.length === 2 && open.includes(JN5_Q) && jn5Ctrls(open).length === 2
     && done.includes(JN5_NO) && canon(jn5Ctrls(done)) === canon([{ id: 'jn-f2', v: '1' }]), states.map(c => c.label));
}

/* ── JNT-05: pain on one Joints day pauses ⬆ Add weight on the next (Phase 11.1, plan 06) ──
   jn6Hist seeds one finished Joints session: the back extension at bodyweight 0×15, 0×15 in slot 1 and
   the Pallof press at 15×12, 15×12 in slot 2 (both at the top of their range), with the given jointCheck.
   Sessions are pushed and then sorted, so array order is date order, as finishWorkout leaves it. */
const JN6_COACH = '<div class="coach" style="background:var(--warm-bg);border:1px solid var(--warm-bd)">';
const JN6_REPEAT = 'Last Joints day: pain 3–4 (knee 4). <strong>⬆ Add weight is paused today</strong> — repeat the same dose.';
const JN6_PAUSED = 'Add weight is paused today';
function jn6Hist(b, id, n, jc, extra){
  const set = (w, r) => ({ w: String(w), r: String(r), skipped: false });
  const s = jnSession(id, n, [
    { name: 'Step-down', sets: [] },
    { name: '45° back extension', sets: [set(0, 15), set(0, 15)] },
    { name: 'Pallof press', sets: [set(15, 12), set(15, 12)] },
  ]);
  if(jc !== undefined) s.jointCheck = jc;
  if(extra) Object.assign(s, extra);
  b.DB.sessions.push(s);
  b.__sandbox.sortSessions();
}
/* A fresh Joints draft over the seeded history, rendered. */
function jn6Render(seed){
  const a = jnApp(seed);
  jnStart(a);
  return { a, html: a.viewActive() };
}
{
  const r = {};
  let threw = null;
  try {
    const { html } = jn6Render(b => jn6Hist(b, 'jg-1', -7, { knee: 4 }));
    r.banner = html.includes(JN6_REPEAT);
    const at = html.indexOf(JN6_REPEAT), coachAt = html.lastIndexOf(JN6_COACH, at);
    r.inCoach = at > 0 && coachAt >= 0 && !html.slice(coachAt, at).includes('</div>');
    r.beforeWarm = at > 0 && at < html.indexOf('data-key="warmup"');
    r.flags = html.split('class="flag"').length - 1;
  } catch(e){ threw = e.message; }
  ok('JNT-05 tracer: pain 4 in the knee last Joints day puts the warm "repeat the same dose" banner above the Warm-up and takes every ⬆ flag off the Log screen',
     !threw && r.banner && r.inCoach && r.beforeWarm && r.flags === 0, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const { html } = jn6Render(b => jn6Hist(b, 'jg-1', -7, { knee: 1 }));
    r.banner = html.includes(JN6_PAUSED);
    r.flag2 = jnFlag(jnCard(html, 2));
    r.flag1 = jnFlag(jnCard(html, 1));
  } catch(e){ threw = e.message; }
  ok('JNT-05 clean control: pain 1 last Joints day shows no banner, and the Pallof press card keeps "⬆ Add weight → 17.5 lb"',
     !threw && r.banner === false && r.flag2 === '⬆ Add weight → 17.5 lb' && r.flag1 === '⬆ Small plate or harder variation', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(b => jn6Hist(b, 'jg-1', -7, { knee: 9 }));
    a.DB.draft = null;
    a.__sandbox.startWorkout('PUSH 1');
    const html = a.viewActive();
    r.workout = a.DB.draft && a.DB.draft.workout;
    r.banner = html.includes(JN6_PAUSED);
    const g = jnFn(a, 'jointGate');
    r.gate = g ? g('PUSH 1', null) : 'missing';
    r.own = g ? g('toString', null) : 'missing';
    r.joints = g ? !!(g(JN, null) || {}).paused : 'missing';
  } catch(e){ threw = e.message; }
  ok('JNT-05 scope: a PUSH 1 draft never shows the banner, and jointGate answers null for any workout that is not an own Joints key',
     !threw && r.workout === 'PUSH 1' && r.banner === false && r.gate === null && r.own === null && r.joints === true, { threw, r });
}
/* The S3 banner rows (UI-SPEC S3). JN6_LOWER is the step-back tail every row but "repeat the dose" ends with. */
const JN6_LOWER = ' <strong>⬆ Add weight is paused today.</strong> Lower the load, range, step or sets for whatever hurt.';
const JN6_MORNING = 'Last Joints day: not back to normal the next morning.' + JN6_LOWER;
/* What a jointCheck on the last Joints day draws on the next one: the banner sentence after the
   warning icon (or '' when there is none) and how many ⬆ flags the Log screen holds. */
function jn6State(jc){
  const { html } = jn6Render(b => jn6Hist(b, 'jg-1', -7, jc));
  const at = html.indexOf(JN6_COACH);
  const coach = at < 0 ? '' : html.slice(at + JN6_COACH.length, html.indexOf('</div>', at));
  const text = coach.includes('Last Joints day') ? coach.slice(coach.indexOf('Last Joints day')) : '';
  return { text, flags: html.split('class="flag"').length - 1, flag2: jnFlag(jnCard(html, 2)) };
}
{
  const r = {};
  let threw = null;
  try {
    r.five = jn6State({ knee: 5 });
    r.fourNo = jn6State({ knee: 4, morning: false });
    r.fourYes = jn6State({ knee: 4, morning: true });
  } catch(e){ threw = e.message; }
  ok('JNT-05 bands: pain 5 reads "5 or more" with the step-back tail; pain 4 with a "Not yet" morning reads "3–4 …, and not back to normal the next morning" with the tail; pain 4 with a good morning stays "repeat the same dose"',
     !threw && r.five.text === 'Last Joints day: pain 5 or more (knee 5).' + JN6_LOWER && r.five.flags === 0
     && r.fourNo.text === 'Last Joints day: pain 3–4 (knee 4), and not back to normal the next morning.' + JN6_LOWER && r.fourNo.flags === 0
     && r.fourYes.text === JN6_REPEAT && r.fourYes.flags === 0, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    r.low = jn6State({ knee: 1, morning: false });
    r.only = jn6State({ morning: false });
    r.fine = jn6State({ knee: 1, morning: true });
  } catch(e){ threw = e.message; }
  ok('JNT-05 morning: a "Not yet" answer alone pauses (pain 1 or no pain at all) with the "not back to normal" banner; pain 1 and back to normal shows no banner and keeps the flags',
     !threw && r.low.text === JN6_MORNING && r.low.flags === 0 && r.only.text === JN6_MORNING && r.only.flags === 0
     && r.fine.text === '' && r.fine.flag2 === '⬆ Add weight → 17.5 lb', { threw, r });
}
{
  const r = {};
  let threw = null;
  try { r.s = jn6State({ knee: 4, elbow: 2, wrist: 3, back: 6 }); } catch(e){ threw = e.message; }
  ok('JNT-05 areas: only the areas at 3 or more are named, in knee, elbow, wrist, low back order, and the highest sets the band',
     !threw && r.s.text === 'Last Joints day: pain 5 or more (knee 4, wrist 3, low back 6).' + JN6_LOWER, { threw, r });
}
{
  const r = {};
  let threw = null;
  try { r.three = jn6State({ knee: 3 }); r.two = jn6State({ knee: 2 }); } catch(e){ threw = e.message; }
  ok('JNT-05 boundary: pain of exactly 3 pauses with the 3–4 banner; pain 2 does not, and the flag stays',
     !threw && r.three.text === 'Last Joints day: pain 3–4 (knee 3). <strong>⬆ Add weight is paused today</strong> — repeat the same dose.'
     && r.three.flags === 0 && r.two.text === '' && r.two.flag2 === '⬆ Add weight → 17.5 lb', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const w = jc => { const d = jnStart(jnApp(b => jn6Hist(b, 'jg-1', -7, jc))); return d.entries[2].sets.map(x => x.w).concat(d.entries[1].sets.map(x => x.w)); };
    r.paused = w({ knee: 4 });
    r.morning = w({ morning: false });
    r.clean = w({ knee: 1 });
  } catch(e){ threw = e.message; }
  ok('JNT-05 prefill: while paused the Pallof press starts at the last weight, 15 (never raised, never lowered); after a clean day it starts at 17.5',
     !threw && canon(r.paused) === canon(['15', '15', '0', '0']) && canon(r.morning) === canon(['15', '15', '0', '0'])
     && canon(r.clean) === canon(['17.5', '17.5', '0', '0']), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const older = (b, jc) => jn6Hist(b, 'jg-old', -14, jc);
    r.behind = jn6Render(b => { older(b, { knee: 6 }); jn6Hist(b, 'jg-new', -7, { knee: 1 }); }).html.includes(JN6_PAUSED);
    const sk = jn6Render(b => { older(b, { knee: 6 }); b.DB.sessions.push({ id: 'jg-skip', workout: JN, date: dayOff(-3), skipped: true, reason: '', entries: [], stairs: null }); b.__sandbox.sortSessions(); }).html;
    r.skipped = sk.includes('Last Joints day: pain 5 or more (knee 6).' + JN6_LOWER);
  } catch(e){ threw = e.message; }
  ok('JNT-05 ordering: an older painful Joints day behind a newer clean one does not pause; a newer skipped Joints day is passed over and the painful one still does',
     !threw && r.behind === false && r.skipped === true, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(b => { jn6Hist(b, 'jg-old', -14, { knee: 6 }); jn6Hist(b, 'jg-new', -7, { knee: 1 }); });
    a.DB.draft = null;
    a.__sandbox.editSession(a.DB.sessions.findIndex(s => s.id === 'jg-new'));
    r.editRef = a.DB.draft && a.DB.draft.editRef;
    const html = a.viewActive();
    r.banner = html.includes('Last Joints day: pain 5 or more (knee 6).' + JN6_LOWER);
    r.flags = html.split('class="flag"').length - 1;
    const g = jnFn(a, 'jointGate');
    r.unskipped = g ? !!(g(JN, null) || {}).paused : 'missing';
  } catch(e){ threw = e.message; }
  ok('JNT-05 edit: editing the newer clean Joints day judges it by the older painful one, never by itself (the 5-or-more banner, no flags)',
     !threw && r.editRef === 'jg-new' && r.banner && r.flags === 0 && r.unskipped === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(b => jn6Hist(b, 'jg-1', -7, { knee: 1 }));
    const d = jnStart(a);
    d.jointCheck = { knee: 8, back: 9 };
    const html = a.viewActive();
    r.banner = html.includes(JN6_PAUSED);
    r.flag2 = jnFlag(jnCard(html, 2));
    const g = jnFn(a, 'jointGate');
    const src = g ? Function.prototype.toString.call(g).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '') : '';
    r.draftFree = !!g && !/DB\.draft/.test(src) && !/\bdraft\b/.test(src);
  } catch(e){ threw = e.message; }
  ok('JNT-05 live: pain typed into today\'s own check never hides today\'s flags, and jointGate\'s source never reads the draft',
     !threw && r.banner === false && r.flag2 === '⬆ Add weight → 17.5 lb' && r.draftFree, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const first = jn6Render(null);
    r.firstBanner = first.html.includes(JN6_PAUSED);
    const g = jnFn(first.a, 'jointGate');
    r.firstGate = g ? g(JN, null) : 'missing';
    r.noCheck = jn6State(undefined);
  } catch(e){ threw = e.message; }
  ok('JNT-05 empty: the first Joints day ever has no gate and no banner; a Joints day after one with no check stored shows no banner and the normal flags',
     !threw && r.firstBanner === false && r.firstGate === null && r.noCheck.text === '' && r.noCheck.flag2 === '⬆ Add weight → 17.5 lb', { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    r.states = [{ knee: '9' }, 'x', ['9'], null, { knee: 9.5, back: -1, morning: 'false' }, { knee: '<b>9</b>' }].map(jc => {
      const s = jn6State(jc);
      const d = jnStart(jnApp(b => jn6Hist(b, 'jg-1', -7, jc)));
      return { text: s.text, flag2: s.flag2, w: d.entries[2].sets[0].w };
    });
  } catch(e){ threw = e.message; }
  ok('JNT-05 hostile: a jointCheck of strings, an array, null, out-of-range numbers or markup pauses nothing, throws nothing, and prefills the raise',
     !threw && r.states.every(s => s.text === '' && s.flag2 === '⬆ Add weight → 17.5 lb' && s.w === '17.5'), { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const m = jnMutApp('paused: max >= 3 ||', 'paused: max > 3 ||', b => jn6Hist(b, 'jg-1', -7, { knee: 3 }));
    r.changed = m.changed;
    jnStart(m.a);
    r.mutBanner = m.a.viewActive().includes(JN6_PAUSED);
    r.realBanner = jn6State({ knee: 3 }).text !== '';
  } catch(e){ threw = e.message; }
  ok('JNT-05 mutant: with the threshold made strict (">" for ">="), pain of exactly 3 no longer pauses, so the boundary check would catch it',
     !threw && r.changed === true && r.mutBanner === false && r.realBanner === true, { threw, r });
}
/* ── JNT-05: the Joints day says "never to failure" and carries the step-back guidance (D-04) ── */
const JN6_WARM = '<p>5 minutes of easy cardio, then a few hip hinges and shallow step-downs. No ramp: this day stays light.</p>';
const JN6_EXCEPTION = '<p>The Joints day is the exception: never to failure there. See <strong>The Joints day</strong> below.</p>';
const JN6_ABOUT = '<p>About 40–45 minutes with the finisher. One station at a time: all sets of an exercise before moving on.</p>';
/* A live draft of `workout` in a fresh app, with the given accordions open, rendered. */
function jn6Log(workout, open){
  const a = jnApp(null);
  (open || []).forEach(k => a.accOpen.add(k));
  a.DB.draft = null;
  a.__sandbox.startWorkout(workout);
  return { a, html: a.viewActive() };
}
/* The program guide's sections as {t, b}: b is null while the section is closed. */
function jn6Guide(html){
  return String(html || '').split('<div class="phase-card">').slice(1).map(c => {
    const t0 = c.indexOf('<span class="phase-title" style="font-size:14px">'), t1 = c.indexOf('</span>', t0);
    const b0 = c.indexOf('<div class="phase-body">');
    return { t: c.slice(t0 + '<span class="phase-title" style="font-size:14px">'.length, t1),
             b: b0 < 0 ? null : c.slice(b0 + '<div class="phase-body">'.length, c.lastIndexOf('</div>', c.lastIndexOf('</div>') - 1)) };
  });
}
{
  const r = {};
  let threw = null;
  try {
    const j = jn6Log(JN), p = jn6Log('PUSH 1');
    const sub = h => { const i = h.indexOf('<p class="subtitle">'); return i < 0 ? null : h.slice(i + '<p class="subtitle">'.length, h.indexOf('</p>', i)); };
    r.joints = sub(j.html); r.want = j.a.fmtDate(j.a.DB.draft.date) + ' · never to failure';
    r.jointsBeat = j.html.includes('beat last by');
    r.push = sub(p.html); r.pushWant = p.a.fmtDate(p.a.DB.draft.date) + ' · beat last by ≥1 rep';
    const b = jnApp(null);
    b.DB.draft = null;
    b.__sandbox.startBackdate(JN);
    const bh = b.viewActive();
    r.past = bh.includes('· past entry') && !bh.includes('never to failure') && !bh.includes('beat last by');
  } catch(e){ threw = e.message; }
  ok('JNT-05 header: a live Joints day reads "{date} · never to failure" with no "beat last by"; PUSH 1 still reads "· beat last by ≥1 rep"; a backdated Joints day keeps "· past entry"',
     !threw && r.joints === r.want && r.jointsBeat === false && r.push === r.pushWant && r.past, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const j = jn6Log(JN, ['warmup']).html, p = jn6Log('PUSH 1', ['warmup']).html;
    r.body = j.includes(JN6_WARM);
    r.noBar = !j.includes('empty bar');
    r.pushBar = p.includes('empty bar') && !p.includes(JN6_WARM);
  } catch(e){ threw = e.message; }
  ok('JNT-05 warm-up: the Joints Warm-up reads easy cardio, hip hinges and step-downs with no ramp and no empty bar; PUSH 1 keeps its empty-bar ramp',
     !threw && r.body && r.noBar && r.pushBar, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const shut = jn6Log(JN).html, open = jn6Log(JN, ['jointguide']);
    const G = open.a.JOINT_GUIDE_HTML;
    r.type = typeof G;
    const ctl = controlsIn(shut).filter(c => c.data.action === 'toggleAcc' && c.data.key === 'jointguide');
    r.ctl = ctl.length;
    const at = shut.indexOf('data-key="jointguide"');
    r.title = at > 0 && shut.slice(at, shut.indexOf('</button>', at)).includes('How hard, and when to step back');
    r.order = at > shut.indexOf('data-key="warmup"') && shut.indexOf('data-key="warmup"') > 0 && at < shut.indexOf('<div class="ex-card">');
    r.closed = typeof G === 'string' && G.length > 0 && !shut.includes(G);
    r.opened = typeof G === 'string' && G.length > 0 && open.html.includes('<div class="phase-body">' + G + '</div>');
    r.push = jn6Log('PUSH 1', ['jointguide']).html.includes('jointguide');
  } catch(e){ threw = e.message; }
  ok('JNT-05 guidance: "How hard, and when to step back" sits after the Warm-up and before the first card, closed by default, opens to JOINT_GUIDE_HTML, and PUSH 1 has none',
     !threw && r.ctl === 1 && r.title && r.order && r.closed && r.opened && r.push === false, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(null);
    const go = a.guideOpen;
    r.exported = !!go;
    if(go){ go.add(1); go.add(3); }
    const secs = jn6Guide(a.viewPicker());
    r.titles = secs.map(s => s.t);
    r.rep = secs[1] && secs[1].b === a.GUIDE[1].b + JN6_EXCEPTION;
    r.joints = secs[3] && secs[3].t === 'The Joints day' && secs[3].b === JN6_ABOUT + a.JOINT_GUIDE_HTML;
  } catch(e){ threw = e.message; }
  ok('JNT-05 guide (4-day): "Rep ranges & how hard to push" ends with the Joints exception, and "The Joints day" follows "How to progress" with the timing line and the guidance',
     !threw && r.exported && canon(r.titles) === canon(['The split & schedule', 'Rep ranges & how hard to push', 'How to progress', 'The Joints day', 'Warm-up', 'Cardio', 'Optional add-ons'])
     && r.rep && r.joints, { threw, r });
}
{
  const r = {};
  let threw = null;
  try {
    const a = jnApp(null);
    a.DB.routineMode = '3day';
    if(a.guideOpen) for(let i = 0; i < 8; i++) a.guideOpen.add(i);
    const html = a.viewPicker(), secs = jn6Guide(html);
    r.titles = secs.map(s => s.t);
    r.gtitles = (a.GUIDE || []).map(s => s.t);
    r.none = !html.includes('The Joints day') && !html.includes('never to failure');
    r.rep = secs[1] && secs[1].b === a.GUIDE[1].b;
  } catch(e){ threw = e.message; }
  ok('JNT-05 guide (3-day): the guide is GUIDE as written, with no Joints section and no exception paragraph',
     !threw && r.titles.length > 0 && canon(r.titles) === canon(r.gtitles) && r.none && r.rep, { threw, r });
}
{
  const G = app.JOINT_GUIDE_HTML;
  ok('JNT-05 not medical advice: the Joints guidance says the pain numbers are a tracking convention, not a tested safety line, and never to failure',
     typeof G === 'string' && G.includes('The pain numbers are a tracking convention, not a tested safety line.') && G.includes('Never to failure on this day.'), typeof G);
}
/* Every async block must settle before the summary prints or the process exits; asyncBlock()
   already turns a throw or a timeout into a FAIL, so Promise.all here never rejects. */
Promise.all(pendingAsync).then(async () => {
  /* LAWN-07: the fetch ledger. Every instance the suite created has had its event-loop turns by now;
     50 more let any loop that is still running pile up. One instance on a weather screen makes one
     fetch per backoff window, so a count past 25 can only be a fetch-render loop. */
  await lwTicks(50);
  const counts = fetchCallCounts();
  const maxFetches = Math.max(0, ...counts);
  ok('LAWN-07: no app instance in the whole run made more than 25 weather fetches (a fetch-render loop fails here)',
     maxFetches <= 25, { max: maxFetches, instances: counts.length });

  if(WRITE){
    const dir = path.dirname(GOLDEN_PATH);
    if(!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const sorted = {};
    Object.keys(GOLDEN_OUT).sort().forEach(k => { sorted[k] = GOLDEN_OUT[k]; });
    const json = JSON.stringify(sorted, null, 2).replace(/\r\n/g, '\n') + '\n';
    fs.writeFileSync(GOLDEN_PATH, json);
    console.log(`\nWrote ${Object.keys(sorted).length} golden hashes to ${GOLDEN_PATH}`);
  }

  console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped`);
  process.exit(fail ? 1 : 0);
});
