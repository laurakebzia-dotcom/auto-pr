/**
 * PR.Social -> Instagram Headless 24/7 Worker + Telegram Bot Controller
 * Dioptimalkan untuk VPS Linux RAM 2GB (tanpa Vite / tanpa Express dashboard).
 *
 * File konfigurasi di folder yang sama:
 *   .env                   -> TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, dll.
 *   cookies-pr.json        -> Array JSON cookies PR.Social (atau header string)
 *   cookies-instagram.json -> Array JSON cookies Instagram (atau header string)
 *
 * Jalankan:
 *   node telegram-bot.mjs
 *
 * Atau lewat PM2 / systemd agar otomatis hidup 24 jam nonstop.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const execFileAsync = promisify(execFile);

const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.join(BASE_DIR, 'bot-state.json');
const PR_COOKIES_FILE = path.join(BASE_DIR, 'cookies-pr.json');
const IG_COOKIES_FILE = path.join(BASE_DIR, 'cookies-instagram.json');
const ENV_FILE = path.join(BASE_DIR, '.env');

// Zero-dependency .env loader
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(ENV_FILE);

const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const BROWSER_RECYCLE_AFTER = Math.max(5, Number(process.env.BROWSER_RECYCLE_AFTER || 25));
const DEFAULT_DELAY_SEC = clampDelay(Number(process.env.LOOP_DELAY_SEC || 8));
const AUTO_START_ENV = (process.env.AUTO_START_LOOP || 'true').toLowerCase() !== 'false';
const NOTIFY_EACH_ENV = (process.env.NOTIFY_EACH_TASK || 'true').toLowerCase() !== 'false';
const BLOCK_MEDIA = (process.env.BLOCK_MEDIA || 'true').toLowerCase() !== 'false';
const HEADLESS = (process.env.HEADLESS || 'true').toLowerCase() !== 'false';
const WARMUP_ENABLED_ENV = (process.env.WARMUP_ENABLED || 'true').toLowerCase() !== 'false';
const WARMUP_EVERY_TASKS = Math.max(2, Number(process.env.WARMUP_EVERY_TASKS || 5));

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const FOLLOW_ONLY_ACTION = 'follow';
const RETRYABLE_START_CODES = new Set(['SLOTS_TAKEN', 'DRIP_COOLDOWN', 'ALREADY_CLAIMED', 'NOT_FOUND']);

function clampDelay(sec) {
  if (!Number.isFinite(sec)) return 8;
  return Math.min(30, Math.max(5, Math.round(sec)));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function nowTimeStr() {
  return new Date().toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour12: false,
  });
}

function formatUptime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const parts = [];
  if (d > 0) parts.push(`${d}h`);
  if (h > 0) parts.push(`${h}j`);
  if (m > 0) parts.push(`${m}m`);
  parts.push(`${rem}d`);
  return parts.join(' ');
}

function formatMemoryMb(bytes) {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

// =============================================================================
// Persistent state & ring-buffer logs
// =============================================================================

const defaultState = {
  autoRunning: AUTO_START_ENV,
  delaySec: DEFAULT_DELAY_SEC,
  notifyEachTask: NOTIFY_EACH_ENV,
  warmupEnabled: WARMUP_ENABLED_ENV,
  stats: {
    completed: 0,
    failed: 0,
    skipped: 0,
    earnedUsd: 0,
    lastTaskAt: null,
    lastError: null,
  },
};

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      return {
        ...defaultState,
        ...parsed,
        delaySec: clampDelay(Number(parsed.delaySec ?? DEFAULT_DELAY_SEC)),
        stats: { ...defaultState.stats, ...(parsed.stats || {}) },
      };
    }
  } catch {
    // ignore corrupt state
  }
  return structuredClone(defaultState);
}

const state = loadState();
let saveTimer = null;

function saveStateNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  } catch {
    // ignore disk write error
  }
}

function saveStateSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveStateNow();
  }, 500);
}

const recentLogs = [];
function log(msg) {
  const line = `[${nowTimeStr()}] ${msg}`;
  console.log(line);
  recentLogs.push(line);
  if (recentLogs.length > 40) recentLogs.shift();
}

function isFollowTask(task) {
  return task && task.platform === 'instagram' && task.action === FOLLOW_ONLY_ACTION;
}

// =============================================================================
// Cookie Helpers (mirroring server.ts)
// =============================================================================

function readRawCookieFile(filePath) {
  if (!fs.existsSync(filePath)) return '';
  return fs.readFileSync(filePath, 'utf8').trim();
}

function writeSecureFile(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on platforms without chmod
  }
}

function parseCookieArray(input, defaultDomain = '.instagram.com') {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    }
    return trimmed
      .split(';')
      .map((part) => {
        const idx = part.indexOf('=');
        if (idx === -1) return null;
        return {
          name: part.slice(0, idx).trim(),
          value: part.slice(idx + 1).trim(),
          domain: defaultDomain,
          path: '/',
        };
      })
      .filter(Boolean);
  }
  return [];
}

function buildHeaderFromArray(items, allowedDomains) {
  const dedup = new Map();
  for (const item of items) {
    if (!item || typeof item.name !== 'string' || typeof item.value !== 'string') continue;
    if (allowedDomains && item.domain) {
      const domainLower = item.domain.toLowerCase();
      if (!allowedDomains.some((d) => domainLower.includes(d))) continue;
    }
    dedup.set(item.name, item.value);
  }
  return Array.from(dedup.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function parseCookieHeader(input, allowedDomains) {
  if (!input) return '';
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      return buildHeaderFromArray(parsed, allowedDomains);
    }
    return trimmed;
  }
  if (Array.isArray(input)) {
    return buildHeaderFromArray(input, allowedDomains);
  }
  return '';
}

function toPlaywrightCookies(items, defaultDomain) {
  return items
    .filter((c) => c && c.name && typeof c.value === 'string' && c.name !== 'wd' && c.name !== 'dpr')
    .map((c) => {
      let sameSite = 'Lax';
      if (c.sameSite === 'strict' || c.sameSite === 'Strict') sameSite = 'Strict';
      else if (c.sameSite === 'no_restriction' || c.sameSite === 'None') sameSite = 'None';
      const cookie = {
        name: c.name,
        value: c.value,
        domain: c.domain || defaultDomain,
        path: c.path || '/',
        httpOnly: Boolean(c.httpOnly),
        secure: sameSite === 'None' ? true : Boolean(c.secure ?? true),
        sameSite,
      };
      if (typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate)) {
        cookie.expires = Math.floor(c.expirationDate);
      }
      return cookie;
    });
}

function loadCookies() {
  const prRaw = (process.env.PR_COOKIES || '').trim() || readRawCookieFile(PR_COOKIES_FILE);
  const igRaw = (process.env.INSTAGRAM_COOKIES || '').trim() || readRawCookieFile(IG_COOKIES_FILE);
  return {
    prRaw,
    igRaw,
    prHeader: prRaw ? parseCookieHeader(prRaw, ['pr.social']) : '',
    igHeader: igRaw ? parseCookieHeader(igRaw, ['instagram.com']) : '',
    igList: igRaw
      ? parseCookieArray(igRaw, '.instagram.com').filter(
          (c) => !c.domain || c.domain.toLowerCase().includes('instagram.com')
        )
      : [],
  };
}

// =============================================================================
// HTTP Helpers
// =============================================================================

async function fetchJsonWithTimeout(url, options = {}) {
  const { timeoutMs = 30000, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...rest, signal: controller.signal });
    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data, rawText };
  } finally {
    clearTimeout(timer);
  }
}

async function prFetch(apiPath, prCookieHeader, options = {}) {
  return fetchJsonWithTimeout(`https://pr.social${apiPath}`, {
    ...options,
    headers: {
      Cookie: prCookieHeader,
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      ...(options.headers || {}),
    },
  });
}

// =============================================================================
// PR.Social API Functions
// =============================================================================

async function verifyLogins(cookies) {
  const report = {
    prOk: false,
    prUser: null,
    prBalance: null,
    prToday: null,
    igSocialAccount: null,
    igOk: false,
    igUsername: null,
    accountsMatch: false,
    errors: [],
  };

  if (!cookies.prHeader) {
    report.errors.push('Cookies PR.Social belum diisi.');
  } else {
    try {
      const [meRes, socialsRes, cabRes] = await Promise.all([
        prFetch('/api/auth/me', cookies.prHeader),
        prFetch('/api/profile/socials', cookies.prHeader),
        prFetch('/api/cabinet/tasks', cookies.prHeader),
      ]);
      if (meRes.status === 200 && meRes.data?.ok && meRes.data?.user) {
        report.prOk = true;
        report.prUser = meRes.data.user.username || meRes.data.user.email || 'PR User';
        report.prBalance =
          meRes.data.user.balance ?? meRes.data.user.wallet_balance ?? meRes.data.user.money ?? null;
        if (cabRes.data?.ok) {
          report.prToday = cabRes.data.today || null;
        }
        const platforms = socialsRes.data?.platforms || socialsRes.data?.socials || socialsRes.data || [];
        if (Array.isArray(platforms)) {
          const igPlat = platforms.find((p) => p.platform === 'instagram');
          const accounts = igPlat?.accounts || [];
          report.igSocialAccount = accounts.find((a) => a.is_active) || accounts[0] || null;
        }
      } else {
        report.errors.push(
          meRes.data?.error || `Cookie PR.Social tidak valid / kedaluwarsa (HTTP ${meRes.status}).`
        );
      }
    } catch (err) {
      report.errors.push(`PR.Social error: ${err.message}`);
    }
  }

  if (!cookies.igHeader) {
    report.errors.push('Cookies Instagram belum diisi.');
  } else {
    try {
      const igRes = await fetchJsonWithTimeout('https://www.instagram.com/', {
        headers: {
          Cookie: cookies.igHeader,
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
        },
      });
      const html = igRes.rawText || '';
      const dsMatch = cookies.igHeader.match(/(?:^|;\s*)ds_user_id=(\d+)/);
      const userMatch =
        html.match(/"username":"([^"]+)"/) || html.match(/"viewer":\{[^}]*"username":"([^"]+)"/);
      if (igRes.status === 200 && dsMatch && !/\/accounts\/login/i.test(html.slice(0, 5000))) {
        report.igOk = true;
        report.igUsername = userMatch ? userMatch[1] : `id:${dsMatch[1]}`;
      } else {
        report.errors.push(`Cookie Instagram tidak valid / login diperlukan (HTTP ${igRes.status}).`);
      }
    } catch (err) {
      report.errors.push(`Instagram check error: ${err.message}`);
    }
  }

  if (report.igOk && report.igSocialAccount?.username && report.igUsername) {
    const a = String(report.igSocialAccount.username).replace(/^@+/, '').toLowerCase();
    const b = String(report.igUsername).replace(/^@+/, '').toLowerCase();
    report.accountsMatch = a === b;
  }

  return report;
}

async function fetchInstagramTasks(prCookieHeader) {
  const cab = await prFetch('/api/cabinet/tasks', prCookieHeader);
  if (cab.status === 401) {
    const err = new Error('PR_LOGIN_REQUIRED');
    err.code = 'PR_LOGIN_REQUIRED';
    throw err;
  }
  if (!cab.ok || !cab.data?.ok) {
    throw new Error(cab.data?.error || `PR.Social HTTP ${cab.status}`);
  }

  const siteKinds = cab.data.site_kinds || {};
  const allRows = [];
  let page = 1;
  let pages = 1;

  while (page <= pages && page <= 10) {
    const list = await prFetch(`/api/cabinet/tasks/list?sort=reward&p=${page}&net=instagram`, prCookieHeader);
    if (!list.ok || !list.data?.ok) break;
    allRows.push(...(list.data.list?.rows || []));
    pages = Math.max(1, Number(list.data.list?.pages || 1));
    page += 1;
  }

  const uniqueMap = new Map();
  for (const r of allRows) {
    if (r && r.id != null && !uniqueMap.has(r.id)) uniqueMap.set(r.id, r);
  }

  const tasks = Array.from(uniqueMap.values()).filter(isFollowTask);

  return {
    active: cab.data.active || null,
    cooldownSec: cab.data.cooldown_sec || 5,
    today: cab.data.today || null,
    siteKinds,
    tasks,
  };
}

async function cancelOrder(prCookieHeader, orderId) {
  await prFetch(`/api/tasks/${encodeURIComponent(String(orderId))}/cancel`, prCookieHeader, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).catch(() => {});
}

async function uploadScreenshot(prCookieHeader, orderId, jpegBuffer) {
  const hash = crypto.createHash('sha256').update(jpegBuffer).digest('hex');
  const form = new FormData();
  form.append('prepared', '1');
  form.append('orig_hash', hash);
  form.append('screenshot', new Blob([new Uint8Array(jpegBuffer)], { type: 'image/jpeg' }), 'screenshot.jpg');

  const res = await fetch(`https://pr.social/api/tasks/${encodeURIComponent(String(orderId))}/submit`, {
    method: 'POST',
    headers: {
      Cookie: prCookieHeader,
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    },
    body: form,
  });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 200) };
  }
  return { ok: res.ok && data?.ok !== false, status: res.status, data };
}

function normalizeIgTargetUrl(targetUrl, target) {
  const raw = String(targetUrl || '').trim();
  if (raw) {
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
    return `https://${raw.replace(/^\/+/, '')}`;
  }
  const cleanHandle = String(target || '').trim().replace(/^@+/, '');
  return cleanHandle ? `https://www.instagram.com/${cleanHandle}/` : '';
}

// =============================================================================
// Low-RAM Playwright Chromium Session (optimized for 2GB VPS)
// =============================================================================

let activeSession = null;
let tasksSinceBrowserLaunch = 0;

function findExistingChromiumExecutable(preferredRoot) {
  const customExec = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROMIUM_PATH;
  if (customExec && fs.existsSync(customExec)) return customExec;

  if (!preferredRoot) {
    try {
      const def = chromium.executablePath();
      if (def && fs.existsSync(def)) return def;
    } catch {
      // ignore
    }
  }

  const roots = Array.from(
    new Set(
      [
        preferredRoot,
        process.env.PLAYWRIGHT_BROWSERS_PATH,
        '/ms-playwright',
        '/root/.cache/ms-playwright',
        path.join(os.homedir(), '.cache', 'ms-playwright'),
        path.join(os.tmpdir(), 'ms-playwright'),
      ].filter(Boolean)
    )
  );

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const sub of ['chrome-headless-shell-linux64', 'chrome-headless-shell-linux-arm64']) {
      const bin = path.join(root, sub, 'chrome-headless-shell');
      if (fs.existsSync(bin)) return bin;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const dir of entries.filter((e) => e.startsWith('chromium_headless_shell-')).sort().reverse()) {
      for (const sub of ['chrome-headless-shell-linux64', 'chrome-headless-shell-linux-arm64']) {
        const bin = path.join(root, dir, sub, 'chrome-headless-shell');
        if (fs.existsSync(bin)) return bin;
      }
    }
    for (const dir of entries.filter((e) => e.startsWith('chromium-')).sort().reverse()) {
      for (const sub of ['chrome-linux64', 'chrome-linux-arm64', 'chrome-linux']) {
        const bin = path.join(root, dir, sub, 'chrome');
        if (fs.existsSync(bin)) return bin;
      }
    }
  }
  return undefined;
}

async function ensureChromiumExecutable() {
  const existing = findExistingChromiumExecutable();
  if (existing) return existing;
  log('Browser Chromium tidak ditemukan, mencoba mengunduh chromium-headless-shell...');
  const targetDir = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  const cliJs = path.join(BASE_DIR, 'node_modules', 'playwright', 'cli.js');
  if (fs.existsSync(cliJs)) {
    await execFileAsync(process.execPath, [cliJs, 'install', 'chromium-headless-shell'], {
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: targetDir },
      timeout: 240000,
    });
  } else {
    await execFileAsync('npx', ['playwright', 'install', 'chromium-headless-shell'], {
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: targetDir },
      timeout: 240000,
    });
  }
  const found = findExistingChromiumExecutable(targetDir);
  if (!found) throw new Error('Chromium gagal diinstall. Jalankan: npx playwright install --with-deps chromium-headless-shell');
  return found;
}

async function closeBrowser() {
  if (!activeSession) return;
  const s = activeSession;
  activeSession = null;
  tasksSinceBrowserLaunch = 0;
  await s.browser.close().catch(() => {});
  log('Browser Chromium ditutup (RAM dibebaskan).');
}

async function getOrCreateIgPage(igCookiesList) {
  const signature = crypto
    .createHash('sha256')
    .update(JSON.stringify(igCookiesList.map((c) => `${c.name}=${c.value}`)))
    .digest('hex');

  if (
    activeSession &&
    activeSession.cookieSignature === signature &&
    tasksSinceBrowserLaunch < BROWSER_RECYCLE_AFTER
  ) {
    try {
      if (!activeSession.page.isClosed()) {
        return activeSession.page;
      }
    } catch {
      // recreate below
    }
  }

  await closeBrowser();

  const executablePath = await ensureChromiumExecutable();
  log('Meluncurkan Chromium headless (mode hemat RAM 2GB)...');

  const browser = await chromium.launch({
    executablePath,
    headless: HEADLESS,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--disable-infobars',
      '--window-size=1366,860',
    ],
  });

  const context = await browser.newContext({
    userAgent: USER_AGENT,
    viewport: { width: 1366, height: 860 },
    locale: 'en-US',
    timezoneId: 'Asia/Jakarta',
    deviceScaleFactor: 1,
    hasTouch: false,
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
    },
  });

  if (BLOCK_MEDIA) {
    await context.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'media') {
        route.abort().catch(() => {});
      } else {
        route.continue().catch(() => {});
      }
    });
  }

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en', 'id'] });
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 4 });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 4 });
    Object.defineProperty(navigator, 'plugins', {
      get: () => [
        { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer' },
        { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai' },
        { name: 'Native Client', filename: 'internal-nacl-plugin' },
      ],
    });
    window.chrome = { runtime: {}, loadTimes: () => ({}), csi: () => ({}) };
  });

  await context.addCookies(toPlaywrightCookies(igCookiesList, '.instagram.com'));
  const page = await context.newPage();

  activeSession = { cookieSignature: signature, browser, context, page };
  tasksSinceBrowserLaunch = 0;
  return page;
}

async function humanMoveAndClick(page, target) {
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await sleep(randomBetween(250, 650));
  const box = await target.boundingBox().catch(() => null);
  if (box && box.width > 0 && box.height > 0) {
    await page.mouse.move(randomBetween(120, 480), randomBetween(120, 420), { steps: randomBetween(4, 9) }).catch(() => {});
    const tx = box.x + box.width * (0.35 + Math.random() * 0.3);
    const ty = box.y + box.height * (0.35 + Math.random() * 0.3);
    await page.mouse.move(tx, ty, { steps: randomBetween(8, 16) }).catch(() => {});
    await sleep(randomBetween(180, 420));
    await page.mouse.click(tx, ty, { delay: randomBetween(45, 115) });
  } else {
    await target.click({ timeout: 10000 });
  }
}

async function detectInstagramSecurityState(page) {
  const url = page.url();
  if (/\/accounts\/login/i.test(url)) {
    return { blocked: true, code: 'IG_LOGIN_REQUIRED', reason: 'Sesi cookies Instagram kedaluwarsa (diarahkan ke halaman login).' };
  }
  if (/\/challenge|\/accounts\/suspended/i.test(url)) {
    return { blocked: true, code: 'IG_CHALLENGE_REQUIRED', reason: 'Instagram meminta verifikasi keamanan / challenge.' };
  }
  const loginInputs = await page.locator('input[name="username"], input[name="password"]').count().catch(() => 0);
  if (loginInputs > 0) {
    return { blocked: true, code: 'IG_LOGIN_REQUIRED', reason: 'Form login Instagram muncul. Perbarui cookies Instagram.' };
  }
  const bodyText = await page.locator('body').innerText().catch(() => '');
  if (/try again later|we restrict certain activity|action blocked|coba lagi nanti|kami membatasi aktivitas tertentu/i.test(bodyText)) {
    return { blocked: true, code: 'IG_ACTION_BLOCKED', reason: 'Instagram membatasi aktivitas sementara (Action Blocked / Try Again Later).' };
  }
  if (/confirm it'?s you|we suspect automated behavior|help us confirm|bantu kami mengonfirmasi/i.test(bodyText)) {
    return { blocked: true, code: 'IG_CHALLENGE_REQUIRED', reason: 'Instagram menampilkan deteksi verifikasi otomatis.' };
  }
  return { blocked: false, code: '', reason: '' };
}

async function executeInstagramAction(page, order) {
  const targetUrl = normalizeIgTargetUrl(order.target_url, order.target);
  if (!targetUrl) throw new Error('URL target Instagram kosong.');

  log(`Membuka ${targetUrl} (aksi: ${order.action})`);
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(randomBetween(3000, 4800));
  await page.mouse.wheel(0, randomBetween(80, 220)).catch(() => {});
  await sleep(randomBetween(600, 1200));

  const sec = await detectInstagramSecurityState(page);
  if (sec.blocked) {
    const err = new Error(sec.reason);
    err.code = sec.code;
    throw err;
  }

  const bodyText = await page.locator('body').innerText().catch(() => '');
  if (/sorry, this page isn'?t available|halaman ini tidak tersedia/i.test(bodyText)) {
    const err = new Error('Halaman target Instagram tidak tersedia / dihapus.');
    err.code = 'IG_TARGET_UNAVAILABLE';
    throw err;
  }

  if (order.action !== FOLLOW_ONLY_ACTION) {
    throw new Error(`Hanya tugas Follow yang diaktifkan (ditemukan: ${order.action}).`);
  }

  await page.locator('header, main').first().waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
  const restrictedText = await page.locator('body').innerText().catch(() => '');
  if (/restricted profile|must be \d+ years old|akun dibatasi/i.test(restrictedText)) {
    const err = new Error('Profil target dibatasi usia/wilayah.');
    err.code = 'IG_RESTRICTED_PROFILE';
    throw err;
  }

  const followBtn = page
    .locator('header button, main section button, button._aswp')
    .filter({
      hasText: /^\s*(Follow|Follow Back|Following|Requested|Ikuti|Ikuti Balik|Mengikuti|Diminta)\s*$/i,
    })
    .first();

  await followBtn.waitFor({ state: 'visible', timeout: 12000 });
  const beforeText = (await followBtn.innerText().catch(() => '')).trim();
  let afterText = beforeText;

  if (/^(follow|follow back|ikuti|ikuti balik)$/i.test(beforeText)) {
    await humanMoveAndClick(page, followBtn);
    for (let poll = 0; poll < 10; poll++) {
      await sleep(1000);
      const postSec = await detectInstagramSecurityState(page);
      if (postSec.blocked) {
        const err = new Error(postSec.reason);
        err.code = postSec.code;
        throw err;
      }
      const btnTexts = await page
        .evaluate(() =>
          Array.from(document.querySelectorAll('header button, main section button, button._aswp'))
            .filter((el) => el.offsetParent !== null)
            .map((el) => (el.innerText || '').trim())
        )
        .catch(() => []);
      const settled = btnTexts.find((t) => /^(following|requested|mengikuti|diminta)$/i.test(t));
      if (settled) {
        afterText = settled;
        break;
      }
      const stillFollow = btnTexts.find((t) => /^(follow|follow back|ikuti|ikuti balik)$/i.test(t));
      if (stillFollow) afterText = stillFollow;
    }
    if (!/^(following|requested|mengikuti|diminta)$/i.test(afterText)) {
      const err = new Error(`Klik Follow tidak berubah ke Following ("${afterText || 'kosong'}").`);
      err.code = 'IG_FOLLOW_NOT_APPLIED';
      throw err;
    }
  }
  log(`Respon Follow: "${beforeText}" -> "${afterText}"`);
  return null;
}

// =============================================================================
// Worker Loop (runs 24/7 nonstop when state.autoRunning === true)
// =============================================================================

let currentTaskLabel = 'Idle';
let workerBusy = false;
let stopRequested = false;
let tgOffset = 0;
let awaitingCookieType = null; // 'pr' | 'ig' | null
let lastDigestAt = Date.now();
let digestCompletedSince = 0;
let consecutiveActionBlocked = 0;
const MAX_CONSECUTIVE_ACTION_BLOCKED = 3;
let tasksUntilNextWarmup = 0; // 0 = warm-up gently on first fresh browser launch
const startedAt = Date.now();
const skippedUntil = new Map();

function nextWarmupInterval() {
  const min = Math.max(2, WARMUP_EVERY_TASKS - 1);
  const max = Math.max(min + 1, WARMUP_EVERY_TASKS + 2);
  return randomBetween(min, max);
}

async function captureSafeScreenshot(page = activeSession?.page) {
  if (!page) return null;
  try {
    if (page.isClosed()) return null;
    return await page.screenshot({ type: 'jpeg', quality: 72, timeout: 10000 });
  } catch {
    return null;
  }
}

async function warmUpHomeFeed(page, reason = 'rutin') {
  if (!page || page.isClosed()) return;
  try {
    currentTaskLabel = 'Warm-up beranda Instagram...';
    log(`Warm-up beranda Instagram dimulai (${reason})...`);
    await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(randomBetween(2500, 4200));

    const sec = await detectInstagramSecurityState(page);
    if (sec.blocked) {
      const err = new Error(sec.reason);
      err.code = sec.code;
      throw err;
    }

    const scrollSteps = randomBetween(2, 4);
    for (let i = 0; i < scrollSteps; i++) {
      if (stopRequested) break;
      const deltaY = randomBetween(260, 620);
      await page.mouse.wheel(0, deltaY).catch(() => {});
      await sleep(randomBetween(1800, 3800));
      if (i === scrollSteps - 1 && Math.random() < 0.35) {
        await page.mouse.wheel(0, -randomBetween(140, 280)).catch(() => {});
        await sleep(randomBetween(1000, 2000));
      }
    }
    log(`Warm-up beranda selesai (${scrollSteps}x scroll).`);
  } catch (err) {
    if (/IG_CHALLENGE_REQUIRED|IG_ACTION_BLOCKED|IG_LOGIN_REQUIRED/i.test(err.code || '')) {
      throw err;
    }
    log(`Warm-up beranda dilewati: ${err.message}`);
  }
}

function buildStatusMessage(extraHeader = '') {
  const mem = process.memoryUsage();
  const totalRam = os.totalmem();
  const freeRam = os.freemem();
  const usedRam = totalRam - freeRam;
  const lines = [];
  if (extraHeader) lines.push(extraHeader, '');
  lines.push(
    `Status Worker: ${state.autoRunning ? 'AKTIF (24/7)' : 'DIJEDA'}`,
    `Mode Tugas: Instagram Follow saja`,
    `Aktivitas: ${currentTaskLabel}`,
    `Uptime: ${formatUptime((Date.now() - startedAt) / 1000)}`,
    `Browser: ${activeSession ? `Aktif (${tasksSinceBrowserLaunch}/${BROWSER_RECYCLE_AFTER} tugas)` : 'Tidur (hemat RAM)'}`,
    `RAM Node: ${formatMemoryMb(mem.rss)} | VPS: ${formatMemoryMb(usedRam)} / ${formatMemoryMb(totalRam)}`,
    `Jeda Sukses: ${state.delaySec}d (+0.5–3d acak)`,
    `Notif Tiap Tugas: ${state.notifyEachTask ? 'ON' : 'OFF'}`,
    `Warm-Up Beranda: ${state.warmupEnabled ? `ON (tiap ~${WARMUP_EVERY_TASKS} tugas)` : 'OFF'}`,
    '',
    `Sukses: ${state.stats.completed} | Gagal: ${state.stats.failed} | Skip: ${state.stats.skipped}`,
    `Est. Reward Sesi: $${state.stats.earnedUsd.toFixed(4)}`,
    `Tugas Terakhir: ${state.stats.lastTaskAt || '-'}`
  );
  if (state.stats.lastError) {
    lines.push(`Error Terakhir: ${String(state.stats.lastError).slice(0, 120)}`);
  }
  return lines.join('\n');
}

function getMainKeyboard() {
  return {
    inline_keyboard: [
      [
        {
          text: state.autoRunning ? '⏸ Pause Loop' : '▶️ Start Loop',
          callback_data: state.autoRunning ? 'cmd:stop' : 'cmd:run',
        },
        { text: '📊 Status', callback_data: 'cmd:status' },
      ],
      [
        { text: '💰 Balance & Akun', callback_data: 'cmd:balance' },
        { text: '📸 Screenshot', callback_data: 'cmd:screen' },
      ],
      [
        {
          text: `🔔 Notif: ${state.notifyEachTask ? 'ON' : 'OFF'}`,
          callback_data: 'toggle:notify',
        },
        {
          text: `🌀 Warm-Up: ${state.warmupEnabled ? 'ON' : 'OFF'}`,
          callback_data: 'toggle:warmup',
        },
      ],
      [
        { text: '📝 Log Terakhir', callback_data: 'cmd:log' },
        { text: '♻️ Restart Browser', callback_data: 'cmd:recycle' },
      ],
    ],
  };
}

// =============================================================================
// Telegram Bot API (zero-dependency polling)
// =============================================================================

async function tgCall(method, body = {}) {
  if (!TELEGRAM_BOT_TOKEN) return null;
  try {
    const res = await fetchJsonWithTimeout(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        timeoutMs: 35000,
      }
    );
    return res.data;
  } catch {
    return null;
  }
}

async function notify(text, withMenu = false) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const payload = {
    chat_id: TELEGRAM_CHAT_ID,
    text: String(text).slice(0, 3900),
  };
  if (withMenu) {
    payload.reply_markup = getMainKeyboard();
  }
  await tgCall('sendMessage', payload);
}

async function sendPhoto(jpegBuffer, caption, withMenu = false) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID || !jpegBuffer) {
    if (caption) await notify(caption, withMenu);
    return;
  }
  try {
    const form = new FormData();
    form.append('chat_id', TELEGRAM_CHAT_ID);
    form.append('caption', String(caption || '').slice(0, 1000));
    if (withMenu) {
      form.append('reply_markup', JSON.stringify(getMainKeyboard()));
    }
    form.append(
      'photo',
      new Blob([new Uint8Array(jpegBuffer)], { type: 'image/jpeg' }),
      'screen.jpg'
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`, {
        method: 'POST',
        body: form,
        signal: controller.signal,
      });
      if (!res.ok) {
        await notify(caption, withMenu);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    await notify(caption, withMenu);
  }
}

async function downloadTelegramFile(fileId) {
  const info = await tgCall('getFile', { file_id: fileId });
  const filePath = info?.result?.file_path;
  if (!filePath) throw new Error('Gagal membaca file dari Telegram.');
  const res = await fetch(`https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${filePath}`);
  if (!res.ok) throw new Error(`Gagal mengunduh file (HTTP ${res.status}).`);
  return await res.text();
}

async function handleAction(actionKey, chatId) {
  if (String(chatId) !== TELEGRAM_CHAT_ID) return;

  if (actionKey === 'cmd:run') {
    state.autoRunning = true;
    stopRequested = false;
    consecutiveActionBlocked = 0;
    saveStateSoon();
    log('Loop diaktifkan dari Telegram.');
    await notify('Loop otomatis Instagram DIAKTIFKAN (24/7 nonstop).', true);
    return;
  }

  if (actionKey === 'cmd:stop') {
    state.autoRunning = false;
    stopRequested = true;
    currentTaskLabel = 'Dijeda';
    saveStateSoon();
    log('Loop dijeda dari Telegram.');
    await closeBrowser();
    await notify('Loop otomatis DIJEDA & browser ditutup untuk hemat RAM.', true);
    return;
  }

  if (actionKey === 'cmd:status') {
    await notify(buildStatusMessage('STATUS BOT VPS'), true);
    return;
  }

  if (actionKey === 'cmd:log') {
    const tail = recentLogs.slice(-15).join('\n') || 'Belum ada log.';
    await notify(`LOG TERAKHIR:\n\n${tail}`, true);
    return;
  }

  if (actionKey === 'cmd:recycle') {
    await closeBrowser();
    await notify('Browser Chromium berhasil di-restart untuk membebaskan RAM.', true);
    return;
  }

  if (actionKey === 'cmd:balance' || actionKey === 'cmd:check') {
    const cookies = loadCookies();
    const check = await verifyLogins(cookies);
    let taskCountText = '-';
    if (check.prOk) {
      try {
        const q = await fetchInstagramTasks(cookies.prHeader);
        taskCountText = String(q.tasks.length);
      } catch {
        taskCountText = 'error';
      }
    }
    const lines = [
      'CEK AKUN & SALDO',
      `PR.Social: ${check.prOk ? `OK (@${check.prUser})` : 'GAGAL'}`,
      `Saldo: ${check.prBalance != null ? `$${check.prBalance}` : '-'}`,
      `Instagram: ${check.igOk ? `OK (@${check.igUsername})` : 'GAGAL'}`,
      `Match Akun: ${check.accountsMatch ? 'COCOK' : 'BELUM COCOK'}`,
      `Antrean Tugas IG: ${taskCountText}`,
    ];
    if (check.prToday) {
      lines.push(`Hari Ini: ${JSON.stringify(check.prToday)}`);
    }
    if (check.errors.length > 0) {
      lines.push('', `Catatan:\n- ${check.errors.join('\n- ')}`);
    }
    await notify(lines.join('\n'), true);
    return;
  }

  if (actionKey === 'cmd:screen') {
    const shot = await captureSafeScreenshot();
    if (!shot) {
      await notify('Browser sedang tidur / tidak ada halaman aktif untuk di-screenshot.', true);
    } else {
      await sendPhoto(shot, `Screenshot layar Instagram saat ini (${nowTimeStr()})`, true);
    }
    return;
  }

  if (actionKey === 'toggle:notify') {
    state.notifyEachTask = !state.notifyEachTask;
    saveStateSoon();
    await notify(`Notifikasi tiap tugas: ${state.notifyEachTask ? 'ON' : 'OFF'}`, true);
    return;
  }

  if (actionKey === 'toggle:warmup') {
    state.warmupEnabled = !state.warmupEnabled;
    saveStateSoon();
    await notify(`Warm-up scroll beranda Instagram: ${state.warmupEnabled ? 'ON' : 'OFF'}`, true);
  }
}

async function handleTelegramUpdate(update) {
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat?.id ?? cb.from?.id;
    if (String(chatId) !== TELEGRAM_CHAT_ID) return;
    await tgCall('answerCallbackQuery', { callback_query_id: cb.id });
    await handleAction(cb.data, chatId);
    return;
  }

  const msg = update.message;
  if (!msg) return;
  const chatId = msg.chat?.id;
  if (String(chatId) !== TELEGRAM_CHAT_ID) {
    // Ignore unauthorized users completely
    return;
  }

  // Handle cookie file uploads (.json document)
  if (msg.document) {
    const fname = String(msg.document.file_name || '').toLowerCase();
    try {
      const content = await downloadTelegramFile(msg.document.file_id);
      if (fname.includes('pr') || awaitingCookieType === 'pr') {
        writeSecureFile(PR_COOKIES_FILE, content.trim());
        awaitingCookieType = null;
        log('cookies-pr.json diperbarui via Telegram.');
        await notify('cookies-pr.json berhasil disimpan. Ketik /check untuk verifikasi.', true);
      } else if (fname.includes('ig') || fname.includes('instagram') || awaitingCookieType === 'ig') {
        writeSecureFile(IG_COOKIES_FILE, content.trim());
        awaitingCookieType = null;
        await closeBrowser();
        log('cookies-instagram.json diperbarui via Telegram.');
        await notify('cookies-instagram.json berhasil disimpan. Ketik /check untuk verifikasi.', true);
      } else {
        await notify('Gunakan /setpr atau /setig sebelum mengirim file, atau beri nama cookies-pr.json / cookies-instagram.json.');
      }
    } catch (err) {
      await notify(`Gagal menyimpan file cookie: ${err.message}`);
    }
    return;
  }

  const text = String(msg.text || '').trim();
  if (!text) return;

  // Pending pasted cookie content
  if (awaitingCookieType && !text.startsWith('/')) {
    try {
      const target = awaitingCookieType === 'pr' ? PR_COOKIES_FILE : IG_COOKIES_FILE;
      // Validate format before overwriting
      parseCookieHeader(text, awaitingCookieType === 'pr' ? ['pr.social'] : ['instagram.com']);
      writeSecureFile(target, text);
      if (awaitingCookieType === 'ig') await closeBrowser();
      const label = awaitingCookieType === 'pr' ? 'PR.Social' : 'Instagram';
      awaitingCookieType = null;
      log(`Cookies ${label} diperbarui via Telegram.`);
      await notify(`Cookies ${label} berhasil disimpan! Jalankan /check untuk verifikasi.`, true);
    } catch (err) {
      await notify(`Format cookie tidak valid: ${err.message}. Coba lagi atau ketik /cancel.`);
    }
    return;
  }

  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase().split('@')[0];

  switch (cmd) {
    case '/start':
    case '/menu':
      await notify(buildStatusMessage('PR.SOCIAL -> INSTAGRAM BOT'), true);
      break;
    case '/run':
      await handleAction('cmd:run', chatId);
      break;
    case '/stop':
    case '/pause':
      await handleAction('cmd:stop', chatId);
      break;
    case '/status':
      await handleAction('cmd:status', chatId);
      break;
    case '/balance':
    case '/check':
      await handleAction('cmd:balance', chatId);
      break;
    case '/log':
    case '/logs':
      await handleAction('cmd:log', chatId);
      break;
    case '/screen':
    case '/screenshot':
      await handleAction('cmd:screen', chatId);
      break;
    case '/recycle':
      await handleAction('cmd:recycle', chatId);
      break;
    case '/delay': {
      const sec = clampDelay(Number(args[0]));
      if (!args[0] || !Number.isFinite(Number(args[0]))) {
        await notify(`Jeda saat ini: ${state.delaySec} detik. Gunakan: /delay 8 (rentang 5-30 detik).`);
        break;
      }
      state.delaySec = sec;
      saveStateSoon();
      await notify(`Jeda sukses diubah ke ${sec} detik (+0.5–3d acak).`);
      break;
    }
    case '/notify': {
      const v = (args[0] || '').toLowerCase();
      if (v === 'on' || v === 'off') {
        state.notifyEachTask = v === 'on';
        saveStateSoon();
      }
      await notify(`Notifikasi tiap tugas: ${state.notifyEachTask ? 'ON' : 'OFF'}`);
      break;
    }
    case '/warmup': {
      const v = (args[0] || '').toLowerCase();
      if (v === 'on' || v === 'off') {
        state.warmupEnabled = v === 'on';
        saveStateSoon();
      }
      await notify(`Warm-up beranda Instagram: ${state.warmupEnabled ? 'ON' : 'OFF'}`);
      break;
    }
    case '/setpr':
      awaitingCookieType = 'pr';
      await notify('Kirim JSON array atau file cookies-pr.json sekarang (atau /cancel).');
      break;
    case '/setig':
      awaitingCookieType = 'ig';
      await notify('Kirim JSON array atau file cookies-instagram.json sekarang (atau /cancel).');
      break;
    case '/cancel':
      awaitingCookieType = null;
      await notify('Dibatalkan.', true);
      break;
    case '/help':
      await notify(
        [
          'PERINTAH BOT:',
          '/menu - Tombol kontrol',
          '/run - Mulai loop 24/7',
          '/stop - Jeda & tutup browser',
          '/status - Status, RAM & statistik',
          '/balance - Cek saldo, login & antrean',
          '/screen - Screenshot layar IG sekarang',
          '/log - 15 log aktivitas terakhir',
          '/delay 8 - Atur jeda sukses (5-30 detik)',
          '/notify on|off - Notif setiap tugas',
          '/warmup on|off - Scroll beranda acak',
          '/setpr - Update cookies PR.Social',
          '/setig - Update cookies Instagram',
          '/recycle - Restart Chromium (bebaskan RAM)',
        ].join('\n'),
        true
      );
      break;
    default:
      await notify('Perintah tidak dikenal. Ketik /menu atau /help.');
  }
}

async function pollTelegramForever() {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    log('PERINGATAN: TELEGRAM_BOT_TOKEN atau TELEGRAM_CHAT_ID belum diset di .env. Bot Telegram nonaktif.');
    return;
  }
  log('Telegram polling aktif (hanya merespons CHAT_ID terdaftar).');
  while (true) {
    try {
      const res = await tgCall('getUpdates', {
        offset: tgOffset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query'],
      });
      if (res?.ok && Array.isArray(res.result)) {
        for (const upd of res.result) {
          tgOffset = Math.max(tgOffset, upd.update_id + 1);
          await handleTelegramUpdate(upd).catch((err) => log(`TG handler error: ${err.message}`));
        }
      } else {
        await sleep(3000);
      }
    } catch {
      await sleep(4000);
    }
  }
}

// =============================================================================
// Core Worker Loop
// =============================================================================

async function runWorkerForever() {
  while (true) {
    // Periodic hourly digest while active
    if (Date.now() - lastDigestAt > 60 * 60 * 1000) {
      if (digestCompletedSince > 0) {
        await notify(buildStatusMessage(`RINGKASAN 1 JAM (+${digestCompletedSince} tugas sukses)`));
      }
      lastDigestAt = Date.now();
      digestCompletedSince = 0;
    }

    if (!state.autoRunning) {
      currentTaskLabel = 'Dijeda';
      await sleep(2000);
      continue;
    }

    const cookies = loadCookies();
    if (!cookies.prHeader || cookies.igList.length === 0) {
      currentTaskLabel = 'Menunggu cookies';
      state.stats.lastError = 'cookies-pr.json atau cookies-instagram.json belum diisi';
      log('Cookies belum lengkap. Kirim via /setpr & /setig di Telegram atau simpan ke file JSON.');
      await sleep(15000);
      continue;
    }

    workerBusy = true;
    stopRequested = false;
    let taskSucceeded = false;

    try {
      currentTaskLabel = 'Memindai antrean tugas...';
      const queue = await fetchInstagramTasks(cookies.prHeader);

      if (queue.active && queue.active.platform !== 'instagram') {
        const msg = `Ada tugas aktif non-Instagram (#${queue.active.order_id} ${queue.active.platform}). Selesaikan manual dulu.`;
        log(msg);
        state.autoRunning = false;
        saveStateSoon();
        await notify(`PERINGATAN:\n${msg}`, true);
        continue;
      }

      let currentOrder = null;

      if (queue.active && isFollowTask(queue.active)) {
        log(`Melanjutkan tugas aktif Follow #${queue.active.order_id}`);
        currentOrder = {
          ...queue.active,
          reward: Number(queue.active.reward || 0),
          submit_after_sec: 5,
          site_check: true,
        };
      } else {
        const now = Date.now();
        const candidates = queue.tasks
          .filter((t) => now >= (skippedUntil.get(t.id) || 0))
          .sort((a, b) => Number(b.left || 0) - Number(a.left || 0));

        if (candidates.length === 0) {
          currentTaskLabel = `Standby (antrean Follow kosong, scan ulang ${state.delaySec}d)`;
          await sleep(state.delaySec * 1000);
          continue;
        }

        const loginInfo = await verifyLogins(cookies);
        const socialAccountId = loginInfo.igSocialAccount?.id;

        for (const next of candidates.slice(0, 10)) {
          if (stopRequested) break;
          log(`Mengambil Follow #${next.id} sisa=${next.left} reward=$${next.reward}`);
          const startRes = await prFetch(`/api/tasks/${next.id}/start`, cookies.prHeader, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(socialAccountId ? { social_account_id: socialAccountId } : {}),
          });

          if (startRes.ok && startRes.data?.ok) {
            currentOrder = {
              order_id: next.id,
              action: FOLLOW_ONLY_ACTION,
              target: next.target,
              target_url: startRes.data.target_url || startRes.data.task?.target_url,
              reward: Number(startRes.data.task?.worker_reward || next.reward || 0),
              send_after: startRes.data.send_after,
              submit_after_sec: Number(startRes.data.submit_after_sec || 5),
              site_check: true,
            };
            break;
          }

          const code = startRes.data?.code || '';
          log(`Gagal start #${next.id}: ${code || startRes.status} ${startRes.data?.error || ''}`);

          if (code === 'COOLDOWN') {
            const waitSec = Math.max(3, Number(startRes.data?.wait_sec || queue.cooldownSec || 5) + 1);
            currentTaskLabel = `Cooldown PR.Social (${waitSec}d)`;
            await sleep(waitSec * 1000);
            continue;
          }
          if (code === 'HOURLY_LIMIT' || code === 'IG_FIRST_FOLLOWS') {
            const waitSec = Math.max(30, Number(startRes.data?.wait_sec || 60) + 2);
            currentTaskLabel = `Batas sementara ${code} (${waitSec}d)`;
            log(`Batas sementara (${code}), menunggu ${waitSec} detik...`);
            await sleep(waitSec * 1000);
            continue;
          }
          if (code === 'DAILY_LIMIT') {
            state.autoRunning = false;
            saveStateSoon();
            await closeBrowser();
            await notify('Batas harian PR.Social tercapai. Bot otomatis dijeda hingga besok.', true);
            break;
          }
          if (RETRYABLE_START_CODES.has(code)) {
            skippedUntil.set(next.id, Date.now() + 2 * 60 * 1000);
            state.stats.skipped += 1;
            continue;
          }
          skippedUntil.set(next.id, Date.now() + 60 * 1000);
        }

        if (!currentOrder) {
          if (state.autoRunning) {
            currentTaskLabel = `Menunggu tugas baru (${state.delaySec}d)`;
            await sleep(state.delaySec * 1000);
          }
          continue;
        }
      }

      currentTaskLabel = `Eksekusi #${currentOrder.order_id} (${currentOrder.action})`;
      try {
        const page = await getOrCreateIgPage(cookies.igList);

        // Occasional natural Instagram home-feed scroll before tasks so behavior isn't monotonous
        if (state.warmupEnabled && tasksUntilNextWarmup <= 0) {
          const reason = tasksSinceBrowserLaunch === 0 ? 'awal sesi browser' : 'sela tugas';
          await warmUpHomeFeed(page, reason);
          tasksUntilNextWarmup = nextWarmupInterval();
          currentTaskLabel = `Eksekusi #${currentOrder.order_id} (${currentOrder.action})`;
        }

        const shotBuffer = await executeInstagramAction(page, currentOrder);
        tasksSinceBrowserLaunch += 1;
        if (tasksUntilNextWarmup > 0) tasksUntilNextWarmup -= 1;

        let waitMs = Math.max(3000, (currentOrder.submit_after_sec || 5) * 1000);
        if (currentOrder.send_after) {
          const rem = Date.parse(currentOrder.send_after) - Date.now() + 1200;
          if (rem > waitMs) waitMs = rem;
        }
        await sleep(Math.min(waitMs, 25000));

        if (currentOrder.site_check) {
          let verified = false;
          let lastData = {};
          for (let attempt = 1; attempt <= 4; attempt++) {
            const checkRes = await prFetch(`/api/tasks/${currentOrder.order_id}/api-check`, cookies.prHeader, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{}',
            });
            lastData = checkRes.data || {};
            if (lastData.approved || lastData.code === 'queued') {
              verified = true;
              log(`Sukses #${currentOrder.order_id} (${currentOrder.action}): ${lastData.approved ? 'APPROVED' : 'QUEUED'}`);
              break;
            }
            if (lastData.code === 'too_fast' || lastData.code === 'rechecking') {
              await sleep(Math.min((Number(lastData.wait || 6) + 1) * 1000, 15000));
              continue;
            }
            break;
          }
          if (!verified) {
            throw new Error(`Verifikasi gagal (${lastData.code || 'API_CHECK_FAILED'})`);
          }
          taskSucceeded = true;
        } else if (shotBuffer) {
          const up = await uploadScreenshot(cookies.prHeader, currentOrder.order_id, shotBuffer);
          if (!up.ok) {
            throw new Error(`Upload screenshot gagal (HTTP ${up.status})`);
          }
          log(`Sukses screenshot #${currentOrder.order_id} (${currentOrder.action})`);
          taskSucceeded = true;
        }

        if (taskSucceeded) {
          consecutiveActionBlocked = 0;
          state.stats.completed += 1;
          digestCompletedSince += 1;
          state.stats.earnedUsd += Number(currentOrder.reward || 0);
          state.stats.lastTaskAt = `${nowTimeStr()} (#${currentOrder.order_id} ${currentOrder.action})`;
          state.stats.lastError = null;
          saveStateSoon();
          if (state.notifyEachTask) {
            await notify(
              `✅ #${currentOrder.order_id} [${currentOrder.action}] +$${Number(currentOrder.reward || 0).toFixed(4)} | Total: ${state.stats.completed} ($${state.stats.earnedUsd.toFixed(4)})`
            );
          }
        }
      } catch (taskErr) {
        const errCode = taskErr.code || '';
        const errMsg = taskErr.message || String(taskErr);
        log(`Gagal #${currentOrder.order_id}: ${errCode ? `${errCode} - ` : ''}${errMsg}`);
        state.stats.failed += 1;
        state.stats.lastError = errMsg.slice(0, 180);
        saveStateSoon();
        skippedUntil.set(currentOrder.order_id, Date.now() + 5 * 60 * 1000);

        // Capture screenshot of the Instagram screen BEFORE closing browser
        const errorShot = await captureSafeScreenshot();
        await cancelOrder(cookies.prHeader, currentOrder.order_id);

        if (errCode === 'IG_ACTION_BLOCKED') {
          consecutiveActionBlocked += 1;
          await closeBrowser();
          if (consecutiveActionBlocked >= MAX_CONSECUTIVE_ACTION_BLOCKED) {
            state.autoRunning = false;
            saveStateSoon();
            await sendPhoto(
              errorShot,
              `🚨 BERHENTI AMAN: IG_ACTION_BLOCKED ${consecutiveActionBlocked}x berturut-turut (#${currentOrder.order_id})\n${errMsg}\n\nCek akun IG lalu kirim /run jika sudah aman.`,
              true
            );
          } else {
            log(
              `IG_ACTION_BLOCKED (${consecutiveActionBlocked}/${MAX_CONSECUTIVE_ACTION_BLOCKED}) pada #${currentOrder.order_id}. Tugas dibatalkan, lanjut cari tugas lain...`
            );
            await sendPhoto(
              errorShot,
              `⚠️ IG_ACTION_BLOCKED (${consecutiveActionBlocked}/${MAX_CONSECUTIVE_ACTION_BLOCKED}) pada #${currentOrder.order_id}\n${errMsg}\nTugas dibatalkan, lanjut cari tugas lain...`
            );
          }
        } else if (/IG_CHALLENGE_REQUIRED|IG_LOGIN_REQUIRED/i.test(errCode)) {
          state.autoRunning = false;
          saveStateSoon();
          await closeBrowser();
          await sendPhoto(
            errorShot,
            `🚨 BERHENTI AMAN (${errCode}) pada #${currentOrder.order_id}\n${errMsg}\n\nCek akun IG lalu kirim /run jika sudah aman.`,
            true
          );
        } else {
          if (errorShot) {
            await sendPhoto(
              errorShot,
              `⚠️ Error tugas #${currentOrder.order_id}${errCode ? ` (${errCode})` : ''}\n${errMsg}`
            );
          }
          if (/target page, context or browser has been closed|browser has been closed/i.test(errMsg)) {
            await closeBrowser();
          }
        }
      }
    } catch (loopErr) {
      const errCode = loopErr.code || '';
      const errMsg = loopErr.message || String(loopErr);
      log(`Loop error: ${errMsg}`);
      state.stats.lastError = errMsg.slice(0, 180);
      saveStateSoon();
      if (errCode === 'PR_LOGIN_REQUIRED') {
        state.autoRunning = false;
        saveStateSoon();
        await closeBrowser();
        await notify('🚨 Cookie PR.Social kedaluwarsa! Kirim /setpr untuk memperbarui lalu /run.', true);
      } else {
        await sleep(10000);
      }
    } finally {
      workerBusy = false;
    }

    // Custom delay ONLY runs after a successful task; failures skip immediately
    if (taskSucceeded && state.autoRunning) {
      const waitMs = state.delaySec * 1000 + randomBetween(500, 3000);
      currentTaskLabel = `Jeda anti-bot ${(waitMs / 1000).toFixed(1)}d`;
      log(`Jeda aman ${(waitMs / 1000).toFixed(1)} detik...`);
      await sleep(waitMs);
    }
  }
}

// =============================================================================
// Graceful Shutdown & Main Entry
// =============================================================================

async function shutdown(signal) {
  log(`Menerima ${signal}, menyimpan state & menutup browser aman...`);
  stopRequested = true;
  saveStateNow();
  await closeBrowser();
  await notify(`Bot VPS dimatikan sementara (${signal}).`, false);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

async function main() {
  log('Memulai PR.Social -> Instagram Headless Bot (24/7 VPS mode)...');
  await notify(
    buildStatusMessage('🤖 Bot VPS AKTIF!'),
    true
  );
  await Promise.all([pollTelegramForever(), runWorkerForever()]);
}

main().catch(async (err) => {
  log(`FATAL: ${err.message}`);
  await closeBrowser();
  await notify(`FATAL ERROR Bot VPS: ${err.message}`);
  process.exit(1);
});
