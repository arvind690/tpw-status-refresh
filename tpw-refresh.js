// TPW status refresh for the "DN Master ULA" sheet: cloud version of the TPW bookmarklet.
//
// 1. Reads every row from the DN Master web app (row, ref, oldO, oldP, oldQ).
// 2. Opens the public TPWODL "View Status" page in headless Chrome and lets the page get
//    its own guest token (by doing one normal Reference Number search), same as the bookmarklet.
// 3. Skips rows already at SERVICE RELEASED (final step) and looks up the rest.
// 4. Writes changed Status (O), Release date (P) and Change date (Q) back through the web app,
//    then tells the web app the run is finished (the Delivery sheet refreshes after that).
//
// Env: WEBAPP_URL, TPW_SECRET (required). Optional: CONCURRENCY.
// Logs never contain reference numbers (this repository is public).
'use strict';
process.env.TZ = process.env.TZ || 'Asia/Kolkata';

const { chromium } = require('playwright');

const WEBAPP_URL = process.env.WEBAPP_URL;
const SECRET = process.env.TPW_SECRET;
const PORTAL = 'https://tpwodlwss.tpodisha.com/cportal/#/registrationStatus';
const API = 'https://tpwodlcis.tpodisha.com/fgcis-ms-2.0.0/v1/ViewStatus/getDetailsByNo?regOrRefNo=';
const CONCURRENCY = Number(process.env.CONCURRENCY || 8);
const POST_EVERY = 200;
const REFRESH_BEFORE_EXPIRY = 6 * 60 * 1000; // portal tokens live ~30 min
const NO_RECORD_STREAK = 8;                   // this many "no record" replies in a row => new token
const RUN_DEADLINE = 38 * 60 * 1000;          // stop starting lookups after 38 min (job limit 45)
const SKIP_STATUS = 'SERVICE RELEASED';

if (!WEBAPP_URL || !SECRET) {
  console.error('Missing WEBAPP_URL or TPW_SECRET (add them under Settings > Secrets and variables > Actions).');
  process.exit(1);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad = n => String(n).padStart(2, '0');
const norm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toUpperCase();
const todayStamp = (() => { const t = new Date(); return pad(t.getDate()) + '-' + pad(t.getMonth() + 1) + '-' + t.getFullYear(); })();

// Same date handling as the bookmarklet: always dd-MM-yyyy
function fmtDate(v) {
  if (v === null || v === undefined || v === '') return '';
  const s = String(v).trim();
  let m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/); if (m) return s;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return m[3] + '-' + m[2] + '-' + m[1];
  m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/); if (m) return m[1] + '-' + m[2] + '-' + m[3];
  const d = new Date(s);
  if (!isNaN(d.getTime()) && /\d{4}/.test(s)) return pad(d.getDate()) + '-' + pad(d.getMonth() + 1) + '-' + d.getFullYear();
  return '';
}

// Expiry time (ms) written inside the portal's token, 0 if unreadable
function tokenExpiry(auth) {
  try {
    const part = String(auth).split(' ').pop().split('.')[1];
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return claims.exp ? claims.exp * 1000 : 0;
  } catch (e) { return 0; }
}

let browser, tokenCtx, page, workCtx, workPage;
let sampleRef = '';
let token = null, tokenExp = 0, grabbing = null, noRecordRun = 0;
const failNotes = [];
const noteFail = msg => { if (failNotes.length < 8) { failNotes.push(msg); console.log('Lookup problem: ' + msg); } };

// Load the portal like a visitor and capture the Authorization header the page itself sends
// with its own search. Every attempt uses a brand-new browser session, and the token is only
// accepted if the page's own search with it came back with a real status.
function grabToken(reason) {
  if (grabbing) return grabbing;
  grabbing = (async () => {
    console.log('Getting a new token' + (reason ? ' (' + reason + ')' : '') + '...');
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        if (tokenCtx) await tokenCtx.close().catch(() => {});
        tokenCtx = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata' });
        page = await tokenCtx.newPage();
        await page.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 90000 });
        await page.locator('mat-select, [role="combobox"]').first().click({ timeout: 60000 });
        await page.locator('mat-option, [role="option"]').filter({ hasText: /reference number/i }).first().click({ timeout: 15000 });
        const input = page.locator('input').first();
        await input.waitFor({ timeout: 15000 });
        await input.fill(sampleRef);
        const reqP = page.waitForRequest(r => r.url().includes('getDetailsByNo'), { timeout: 45000 });
        const resP = page.waitForResponse(r => r.url().includes('getDetailsByNo'), { timeout: 60000 });
        await page.locator('button').filter({ hasText: /search/i }).first().click();
        const req = await reqP;
        const auth = (await req.allHeaders())['authorization'];
        const res = await resP;
        let ok = false;
        try { const j = await res.json(); ok = !!(j && j.data && j.data.status); } catch (e) {}
        const exp = tokenExpiry(auth) || (Date.now() + 30 * 60 * 1000);
        const minsLeft = Math.round((exp - Date.now()) / 60000);
        if (auth && ok && minsLeft >= 10) {
          token = auth; tokenExp = exp; noRecordRun = 0;
          console.log('Token ready (valid ~' + minsLeft + ' min).');
          return true;
        }
        console.log('Token attempt ' + attempt + ' not usable (' + (!auth ? 'no token' : !ok ? 'test search gave no record' : 'only ' + minsLeft + ' min left') + ').');
      } catch (e) {
        console.log('Token attempt ' + attempt + ' failed: ' + e.message.split('\n')[0]);
      }
      await sleep(5000 * attempt);
    }
    throw new Error('Could not get a working token from the TPWODL View Status page.');
  })().finally(() => { grabbing = null; });
  return grabbing;
}

async function ensureFreshToken() {
  if (!token) return grabToken();
  if (tokenExp - Date.now() < REFRESH_BEFORE_EXPIRY) return grabToken('current one expires soon');
}

// The lookup runs inside a page on the portal's own site, exactly like the bookmarklet's fetch.
function pageFetch(ref) {
  return workPage.evaluate(async ({ url, tok }) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 25000);
    try {
      const res = await fetch(url, {
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/plain, */*', 'Authorization': tok },
        signal: ctl.signal,
      });
      let body = null;
      try { body = await res.json(); } catch (e) {}
      const d = body && body.data;
      return { status: res.status, data: d ? { status: d.status || null, releasedOn: d.releasedOn || null } : null };
    } catch (e) {
      return { status: 0, error: String((e && e.message) || e) };
    } finally {
      clearTimeout(timer);
    }
  }, { url: API + encodeURIComponent(ref), tok: token });
}

async function lookup(ref) {
  let regrabbed = false;
  for (let a = 0; a < 4; a++) {
    try {
      await ensureFreshToken();
      const r = await pageFetch(ref);
      if (r.status === 401 || r.status === 403) {
        noteFail('HTTP ' + r.status + ' (token refused)');
        if (!regrabbed) { regrabbed = true; token = null; } else { await sleep(800); }
        continue;
      }
      if (r.status === 0) { noteFail(r.error); await sleep(1000 + a * 1000); continue; }
      if (r.status < 200 || r.status >= 300) { noteFail('HTTP ' + r.status); await sleep(500 + a * 500); continue; }
      if (!r.data || !r.data.status) {
        noRecordRun++;
        noteFail('no record in reply (HTTP ' + r.status + ')');
        // A run of "no record" replies means the token stopped working: get a new one and retry.
        if (noRecordRun >= NO_RECORD_STREAK && !regrabbed) { regrabbed = true; noRecordRun = 0; token = null; continue; }
        return { ok: false };
      }
      noRecordRun = 0;
      return { ok: true, status: String(r.data.status).trim(), release: r.data.releasedOn || null };
    } catch (e) {
      noteFail(e.message.split('\n')[0]);
      await sleep(1000 + a * 1000);
    }
  }
  return { ok: false };
}

async function readJson(res, what) {
  const text = await res.text();
  try { return JSON.parse(text); }
  catch (e) { throw new Error(what + ' did not return JSON (HTTP ' + res.status + ')'); }
}

async function getRefs() {
  const res = await fetch(WEBAPP_URL + '?secret=' + encodeURIComponent(SECRET) + '&t=' + Date.now());
  const j = await readJson(res, 'DN Master web app (read)');
  if (j.error) throw new Error(j.error);
  return j.refs || [];
}

async function postToWebApp(payload, what) {
  for (let a = 1; a <= 3; a++) {
    try {
      const res = await fetch(WEBAPP_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(Object.assign({ secret: SECRET }, payload)),
      });
      const j = await readJson(res, what);
      if (j.error) throw new Error(j.error);
      return j;
    } catch (e) {
      if (a === 3) throw e;
      console.log(what + ' attempt ' + a + ' failed: ' + e.message + ' - retrying');
      await sleep(3000 * a);
    }
  }
}

(async () => {
  const started = Date.now();
  const deadline = started + RUN_DEADLINE;
  let exitCode = 0;
  try {
    browser = await chromium.launch();

    console.log('Reading reference numbers from DN Master...');
    const all = (await getRefs()).filter(r => r.ref);
    const rows = all.filter(r => norm(r.oldO) !== SKIP_STATUS);
    console.log(all.length + ' rows with a reference; ' + (all.length - rows.length) + ' already ' + SKIP_STATUS + ' (skipped); ' + rows.length + ' to check.');
    if (!rows.length) { console.log('Nothing to do.'); return; }
    // Test search for the token: a finished application always has a record.
    const sample = all.find(r => norm(r.oldO) === SKIP_STATUS) || all[0];
    sampleRef = sample.ref;

    await grabToken();
    // Separate session parked on the portal's own site: lookups run here, tokens come from the other one.
    workCtx = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata' });
    workPage = await workCtx.newPage();
    await workPage.goto('https://tpwodlwss.tpodisha.com/cportal/assets/i18n/en.json', { waitUntil: 'domcontentloaded', timeout: 90000 });

    let changed = 0, refreshed = 0, written = 0, notReached = 0;
    let pending = [];
    const flush = async () => {
      if (!pending.length) return;
      const batch = pending; pending = [];
      const r = await postToWebApp({ updates: batch }, 'DN Master write');
      written += r.written || 0;
      console.log('Saved ' + r.written + ' changed rows to DN Master.');
    };

    const runPass = async (list, label) => {
      let idx = 0, done = 0;
      const failed = [];
      const worker = async () => {
        while (idx < list.length) {
          if (Date.now() > deadline) { notReached += list.length - idx; idx = list.length; break; }
          const row = list[idx++];
          const r = await lookup(row.ref);
          if (!r.ok) {
            failed.push(row);
          } else {
            refreshed++;
            const nO = r.status;
            const nP = fmtDate(r.release) || row.oldP;
            if (nO !== row.oldO || nP !== row.oldP) {
              changed++;
              pending.push({ row: row.row, ref: row.ref, status: nO, release: nP, change: todayStamp });
            }
          }
          done++;
          if (pending.length >= POST_EVERY) await flush();
          if (label === 'Progress' && done >= 40 && refreshed === 0) {
            throw new Error('First 40 lookups all failed - stopping. Reasons: ' + failNotes.join(' | '));
          }
          if (done % 200 === 0 || done === list.length) {
            console.log(label + ' ' + done + '/' + list.length + ' (changed ' + changed + ', failed ' + failed.length + ')');
          }
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      await flush();
      return failed;
    };

    let failed = await runPass(rows, 'Progress');
    for (let attempt = 1; attempt <= 2 && failed.length && Date.now() < deadline; attempt++) {
      console.log('Retry ' + attempt + ' for ' + failed.length + ' failed rows...');
      await sleep(3000);
      token = null;
      failed = await runPass(failed, 'Retry ' + attempt);
    }

    const mins = ((Date.now() - started) / 60000).toFixed(1);
    console.log('DONE in ' + mins + ' min. Checked ' + refreshed + ', changed ' + changed + ', written ' + written +
      ', still failed ' + failed.length + (notReached ? ', not reached before time limit ' + notReached : '') + ' (those keep their old values).');
    if (refreshed === 0) { console.error('No lookups succeeded.'); exitCode = 1; }
    else {
      try {
        await postToWebApp({ action: 'done', summary: { checked: refreshed, changed, failed: failed.length + notReached, minutes: Number(mins) } }, 'Finished signal');
        console.log('Told DN Master the refresh is finished (the Delivery sheet refreshes next).');
      } catch (e) { console.log('Could not send the finished signal: ' + e.message); }
    }
  } catch (e) {
    console.error('ERROR: ' + e.message);
    exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    process.exit(exitCode);
  }
})();
