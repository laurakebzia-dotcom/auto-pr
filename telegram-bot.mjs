/**
 * PR.Social -> Instagram Multi-Profile Headless 24/7 Worker + Telegram Bot Controller
 * Dioptimalkan untuk VPS Linux RAM 2GB (tanpa Vite / tanpa Express dashboard).
 *
 * Fitur Utama:
 *   - Multi-profil browser terisolasi (Playwright BrowserContext) jalan PARALEL bareng
 *   - Dukungan PROXY terpisah per profil (HTTP/HTTPS/SOCKS5)
 *   - Khusus tugas Instagram Follow saja
 *   - Jeda custom 5–30 detik (default 8 detik) + jitter acak hanya saat tugas sukses
 *   - IG_ACTION_BLOCKED -> cancel & cari tugas lain; 3x berturut-turut per profil -> stop profil
 *   - Screenshot otomatis ke Telegram saat error / IG_ACTION_BLOCKED / IG_CHALLENGE_REQUIRED
 *   - Warm-up scroll beranda Instagram acak di awal sesi & sela tugas
 *   - Kontrol penuh & pantauan via Telegram (terkunci khusus TELEGRAM_CHAT_ID)
 *
 * Struktur file:
 *   .env                                  -> TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, dll.
 *   profiles/<nama>/cookies-pr.json       -> Cookies PR.Social profil tersebut
 *   profiles/<nama>/cookies-instagram.json-> Cookies Instagram profil tersebut
 *   profiles/<nama>/proxy.txt             -> (Opsional) URL proxy profil tersebut
 *   profiles/<nama>/state.json            -> Statistik & status auto-save
 *
 * Kompatibilitas lama: cookies-pr.json & cookies-instagram.json di folder utama
 * otomatis terbaca sebagai profil "default".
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
const ENV_FILE = path.join(BASE_DIR, '.env');
const PROFILES_DIR = path.join(BASE_DIR, 'profiles');
const GLOBAL_STATE_FILE = path.join(BASE_DIR, 'bot-global-state.json');
const LEGACY_PR_FILE = path.join(BASE_DIR, 'cookies-pr.json');
const LEGACY_IG_FILE = path.join(BASE_DIR, 'cookies-instagram.json');
const LEGACY_STATE_FILE = path.join(BASE_DIR, 'bot-state.json');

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
const MAX_CONSECUTIVE_ACTION_BLOCKED = 3;
const RETRYABLE_START_CODES = new Set(['SLOTS_TAKEN', 'DRIP_COOLDOWN', 'ALREADY_CLAIMED', 'NOT_FOUND']);

function clampDelay(sec) {
  if (!Number.isFinite(sec)) return 8;
  return Math.min(30, Math.max(5, Math.round(sec)));
}

function sanitizeProfileName(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 24);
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

function writeSecureFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on platforms without chmod
  }
}

function readTrimmedFile(filePath) {
  if (!fs.existsSync(filePath)) return '';
  return fs.readFileSync(filePath, 'utf8').trim();
}

function parseProxyUrl(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  try {
    const u = new URL(str);
    if (!/^https?:|^socks[45]?:/i.test(u.protocol)) return null;
    const proxy = { server: `${u.protocol}//${u.host}` };
    if (u.username) proxy.username = decodeURIComponent(u.username);
    if (u.password) proxy.password = decodeURIComponent(u.password);
    return proxy;
  } catch {
    return null;
  }
}

function maskProxy(raw) {
  const p = parseProxyUrl(raw);
  return p ? p.server : 'Direct (IP VPS)';
}

// =============================================================================
// Global settings & ring-buffer logs
// =============================================================================

const defaultGlobal = {
  delaySec: DEFAULT_DELAY_SEC,
  notifyEachTask: NOTIFY_EACH_ENV,
  warmupEnabled: WARMUP_ENABLED_ENV,
};

function loadGlobalState() {
  try {
    if (fs.existsSync(GLOBAL_STATE_FILE)) {
      const p = JSON.parse(fs.readFileSync(GLOBAL_STATE_FILE, 'utf8'));
      return {
        delaySec: clampDelay(Number(p.delaySec ?? DEFAULT_DELAY_SEC)),
        notifyEachTask: typeof p.notifyEachTask === 'boolean' ? p.notifyEachTask : NOTIFY_EACH_ENV,
        warmupEnabled: typeof p.warmupEnabled === 'boolean' ? p.warmupEnabled : WARMUP_ENABLED_ENV,
      };
    }
    if (fs.existsSync(LEGACY_STATE_FILE)) {
      const p = JSON.parse(fs.readFileSync(LEGACY_STATE_FILE, 'utf8'));
      return {
        delaySec: clampDelay(Number(p.delaySec ?? DEFAULT_DELAY_SEC)),
        notifyEachTask: typeof p.notifyEachTask === 'boolean' ? p.notifyEachTask : NOTIFY_EACH_ENV,
        warmupEnabled: typeof p.warmupEnabled === 'boolean' ? p.warmupEnabled : WARMUP_ENABLED_ENV,
      };
    }
  } catch {
    // ignore corrupt state
  }
  return { ...defaultGlobal };
}

const globalState = loadGlobalState();

function saveGlobalState() {
  try {
    writeSecureFile(GLOBAL_STATE_FILE, JSON.stringify(globalState, null, 2));
  } catch {
    // ignore
  }
}

const recentLogs = [];
function log(msg, profileName = null) {
  const prefix = profileName ? `[${profileName}] ` : '';
  const line = `[${nowTimeStr()}] ${prefix}${msg}`;
  console.log(line);
  recentLogs.push(line);
  if (recentLogs.length > 60) recentLogs.shift();
}

function isFollowTask(task) {
  return task && task.platform === 'instagram' && task.action === FOLLOW_ONLY_ACTION;
}

// =============================================================================
// Cookie Helpers
// =============================================================================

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

// =============================================================================
// HTTP & PR.Social API Helpers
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

function parseBreakInfo(payload, fallbackText = '') {
  const code = String(payload?.code || '').toUpperCase();
  const safeFallback = String(fallbackText || '').trim();
  const fallbackIsJson = safeFallback.startsWith('{') || safeFallback.startsWith('[');
  const readableText = [
    fallbackIsJson ? '' : safeFallback,
    payload?.error,
    payload?.message,
    payload?.reason,
    payload?.title,
    payload?.label,
  ]
    .filter(Boolean)
    .join(' ');
  const serializedPayload = typeof payload === 'object' && payload ? JSON.stringify(payload) : '';
  const detectionText = `${safeFallback} ${readableText} ${serializedPayload}`;

  const looksLikeBreak =
    code === 'HOURLY_LIMIT' ||
    code === 'IG_FIRST_FOLLOWS' ||
    /hourly limit reached|a break to keep your accounts safe|\blimit reached\b/i.test(detectionText);

  let waitSec = 0;

  // 1. Direct numeric fields
  const secVal = Number(payload?.wait_sec ?? payload?.waitSec ?? payload?.retry_after ?? payload?.retryAfter ?? 0);
  if (Number.isFinite(secVal) && secVal > 0) waitSec = Math.max(waitSec, secVal);

  const minVal = Number(payload?.wait_min ?? payload?.waitMin ?? 0);
  if (Number.isFinite(minVal) && minVal > 0) waitSec = Math.max(waitSec, minVal * 60);

  // 2. Timestamp fields
  const tsRaw = payload?.until || payload?.reset_at || payload?.resume_at || payload?.next_at;
  if (tsRaw) {
    const parsedMs = typeof tsRaw === 'number' ? (tsRaw < 1e12 ? tsRaw * 1000 : tsRaw) : Date.parse(String(tsRaw));
    if (Number.isFinite(parsedMs) && parsedMs > Date.now()) {
      waitSec = Math.max(waitSec, (parsedMs - Date.now()) / 1000);
    }
  }

  // 3. Human-readable text pattern like "Hourly limit reached: 50.26 min" or "50:15"
  // Intentionally scans readableText only (not raw JSON keys like "wait_sec":1200).
  const clockMatch = readableText.match(/limit reached[^0-9]{0,15}(\d{1,2}):(\d{2})/i);
  if (clockMatch) {
    waitSec = Math.max(waitSec, Number(clockMatch[1]) * 60 + Number(clockMatch[2]));
  } else {
    const numMatch = readableText.match(
      /(?:hourly limit reached|limit reached|break|wait)[^0-9]{0,25}(\d+(?:[.,]\d+)?)\s*(min|mins|minute|minutes|menit|sec|secs|second|seconds|detik|hr|hrs|hour|hours|jam)?/i
    );
    if (numMatch) {
      const num = Number(String(numMatch[1]).replace(',', '.'));
      const unit = String(numMatch[2] || '').toLowerCase();
      if (Number.isFinite(num) && num > 0) {
        if (/^(hr|hrs|hour|hours|jam)$/.test(unit)) waitSec = Math.max(waitSec, num * 3600);
        else if (/^(sec|secs|second|seconds|detik)$/.test(unit)) waitSec = Math.max(waitSec, num);
        else if (unit || /limit reached/i.test(numMatch[0])) waitSec = Math.max(waitSec, num * 60);
      }
    }
  }

  // Also detect structured limits/breaks inside cabinet payload
  const igLimitObj = payload?.limits?.instagram || payload?.breaks?.instagram || payload?.cooldowns?.instagram;
  if (igLimitObj && typeof igLimitObj === 'object' && igLimitObj.active !== false && igLimitObj.reached !== false) {
    const nested = parseBreakInfo(igLimitObj, readableText);
    if (nested.isBreak) {
      return {
        isBreak: true,
        waitSec: Math.max(waitSec, nested.waitSec, 60),
        label: nested.label || 'Break PR.Social',
      };
    }
  }

  if (!looksLikeBreak) return { isBreak: false, waitSec: 0, label: '' };
  return {
    isBreak: true,
    waitSec: waitSec > 0 ? Math.ceil(waitSec) : 300,
    label: code || 'HOURLY_LIMIT',
  };
}

async function fetchFollowTasks(prCookieHeader) {
  const cab = await prFetch('/api/cabinet/tasks', prCookieHeader);
  if (cab.status === 401) {
    const err = new Error('PR_LOGIN_REQUIRED');
    err.code = 'PR_LOGIN_REQUIRED';
    throw err;
  }
  if (!cab.ok || !cab.data?.ok) {
    throw new Error(cab.data?.error || `PR.Social HTTP ${cab.status}`);
  }

  const cabBreak = parseBreakInfo(cab.data);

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

  return {
    active: cab.data.active || null,
    cooldownSec: cab.data.cooldown_sec || 5,
    today: cab.data.today || null,
    breakInfo: cabBreak,
    tasks: Array.from(uniqueMap.values()).filter(isFollowTask),
  };
}

async function cancelOrder(prCookieHeader, orderId) {
  await prFetch(`/api/tasks/${encodeURIComponent(String(orderId))}/cancel`, prCookieHeader, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).catch(() => {});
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
// Shared Low-RAM Playwright Browser + Isolated Per-Profile Contexts
// =============================================================================

const LAUNCH_ARGS = [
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
];

let sharedBrowser = null;
let sharedBrowserPromise = null;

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
  log('Browser Chromium tidak ditemukan, mengunduh chromium-headless-shell...');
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
  if (!found) {
    throw new Error('Chromium gagal diinstall. Jalankan: npx playwright install --with-deps chromium-headless-shell');
  }
  return found;
}

async function getSharedBrowser() {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = (async () => {
      const executablePath = await ensureChromiumExecutable();
      log('Meluncurkan Chromium bersama (multi-profil hemat RAM 2GB)...');
      const b = await chromium.launch({
        executablePath,
        headless: HEADLESS,
        args: LAUNCH_ARGS,
      });
      b.on('disconnected', () => {
        if (sharedBrowser === b) sharedBrowser = null;
      });
      sharedBrowser = b;
      return b;
    })().finally(() => {
      sharedBrowserPromise = null;
    });
  }
  return sharedBrowserPromise;
}

async function maybeCloseSharedBrowser() {
  const anyUsingShared = Array.from(profiles.values()).some(
    (p) => p.context && !p.dedicatedBrowser
  );
  if (!anyUsingShared && sharedBrowser) {
    const b = sharedBrowser;
    sharedBrowser = null;
    await b.close().catch(() => {});
    log('Chromium bersama ditutup (semua profil idle, RAM bebas).');
  }
}

async function closeProfileContext(p) {
  const ctx = p.context;
  const dedBrowser = p.dedicatedBrowser;
  p.context = null;
  p.page = null;
  p.dedicatedBrowser = null;
  p.tasksSinceLaunch = 0;
  if (ctx) await ctx.close().catch(() => {});
  if (dedBrowser) await dedBrowser.close().catch(() => {});
  await maybeCloseSharedBrowser();
}

async function closeAllBrowsers() {
  for (const p of profiles.values()) {
    await closeProfileContext(p);
  }
  if (sharedBrowser) {
    const b = sharedBrowser;
    sharedBrowser = null;
    await b.close().catch(() => {});
  }
  log('Semua sesi browser ditutup (RAM dibebaskan).');
}

function loadProfileCookies(p) {
  const prRaw = readTrimmedFile(p.prFile);
  const igRaw = readTrimmedFile(p.igFile);
  const proxyRaw = readTrimmedFile(p.proxyFile);
  return {
    prRaw,
    igRaw,
    proxyRaw,
    proxy: parseProxyUrl(proxyRaw),
    prHeader: prRaw ? parseCookieHeader(prRaw, ['pr.social']) : '',
    igHeader: igRaw ? parseCookieHeader(igRaw, ['instagram.com']) : '',
    igList: igRaw
      ? parseCookieArray(igRaw, '.instagram.com').filter(
          (c) => !c.domain || c.domain.toLowerCase().includes('instagram.com')
        )
      : [],
  };
}

async function getOrCreateProfilePage(p, cookies) {
  const signature = crypto
    .createHash('sha256')
    .update(JSON.stringify({ c: cookies.igList.map((c) => `${c.name}=${c.value}`), px: cookies.proxyRaw }))
    .digest('hex');

  if (
    p.context &&
    p.page &&
    p.cookieSignature === signature &&
    p.tasksSinceLaunch < BROWSER_RECYCLE_AFTER
  ) {
    try {
      if (!p.page.isClosed()) return p.page;
    } catch {
      // recreate below
    }
  }

  await closeProfileContext(p);

  let targetBrowser;
  let dedicated = null;
  if (cookies.proxy) {
    const executablePath = await ensureChromiumExecutable();
    log(`Membuka browser terisolasi dengan proxy ${cookies.proxy.server}...`, p.name);
    dedicated = await chromium.launch({
      executablePath,
      headless: HEADLESS,
      args: LAUNCH_ARGS,
      proxy: cookies.proxy,
    });
    targetBrowser = dedicated;
  } else {
    targetBrowser = await getSharedBrowser();
  }

  const context = await targetBrowser.newContext({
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
      if (route.request().resourceType() === 'media') {
        route.abort().catch(() => {});
      } else {
        route.continue().catch(() => {});
      }
    });
  }

  // Slight per-profile fingerprint variation
  const hwCores = p.name === 'default' ? 4 : randomBetween(4, 8);
  await context.addInitScript((cores) => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en', 'id'] });
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => cores });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => cores });
    Object.defineProperty(navigator, 'plugins', {
      get: () => [
        { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer' },
        { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai' },
        { name: 'Native Client', filename: 'internal-nacl-plugin' },
      ],
    });
    window.chrome = { runtime: {}, loadTimes: () => ({}), csi: () => ({}) };
  }, hwCores);

  await context.addCookies(toPlaywrightCookies(cookies.igList, '.instagram.com'));
  const page = await context.newPage();

  p.context = context;
  p.page = page;
  p.dedicatedBrowser = dedicated;
  p.cookieSignature = signature;
  p.tasksSinceLaunch = 0;
  log(`Profil browser terisolasi siap (${cookies.proxy ? cookies.proxy.server : 'Direct'}).`, p.name);
  return page;
}

// =============================================================================
// Instagram Actions, Warm-Up & Safety Detection
// =============================================================================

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
    return { blocked: true, code: 'IG_LOGIN_REQUIRED', reason: 'Sesi cookies Instagram kedaluwarsa (halaman login).' };
  }
  if (/\/challenge|\/accounts\/suspended/i.test(url)) {
    return { blocked: true, code: 'IG_CHALLENGE_REQUIRED', reason: 'Instagram meminta verifikasi keamanan / challenge.' };
  }
  const loginInputs = await page.locator('input[name="username"], input[name="password"]').count().catch(() => 0);
  if (loginInputs > 0) {
    return { blocked: true, code: 'IG_LOGIN_REQUIRED', reason: 'Form login Instagram muncul. Perbarui cookies IG.' };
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

async function captureSafeScreenshot(page) {
  if (!page) return null;
  try {
    if (page.isClosed()) return null;
    return await page.screenshot({ type: 'jpeg', quality: 72, timeout: 10000 });
  } catch {
    return null;
  }
}

function nextWarmupInterval() {
  const min = Math.max(2, WARMUP_EVERY_TASKS - 1);
  const max = Math.max(min + 1, WARMUP_EVERY_TASKS + 2);
  return randomBetween(min, max);
}

async function warmUpHomeFeed(p, page, reason = 'rutin') {
  if (!page || page.isClosed()) return;
  try {
    p.currentTaskLabel = 'Warm-up beranda IG...';
    log(`Warm-up beranda (${reason})...`, p.name);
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
      if (p.stopRequested) break;
      await page.mouse.wheel(0, randomBetween(260, 620)).catch(() => {});
      await sleep(randomBetween(1800, 3800));
      if (i === scrollSteps - 1 && Math.random() < 0.35) {
        await page.mouse.wheel(0, -randomBetween(140, 280)).catch(() => {});
        await sleep(randomBetween(1000, 2000));
      }
    }
    log(`Warm-up selesai (${scrollSteps}x scroll).`, p.name);
  } catch (err) {
    if (/IG_CHALLENGE_REQUIRED|IG_ACTION_BLOCKED|IG_LOGIN_REQUIRED/i.test(err.code || '')) {
      throw err;
    }
    log(`Warm-up dilewati: ${err.message}`, p.name);
  }
}

function formatRemainingMin(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m > 0 ? `${m}m ${s}d` : `${s}d`;
}

async function interruptibleSleep(p, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && !p.stopRequested && p.state.autoRunning && !isShuttingDown) {
    await sleep(Math.min(2000, end - Date.now()));
  }
}

async function browseReelsBriefly(p, page, breakUntilMs) {
  log('Break IG: membuka & scroll Reels...', p.name);
  await page.goto('https://www.instagram.com/reels/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(randomBetween(2800, 4500));
  const sec = await detectInstagramSecurityState(page);
  if (sec.blocked) {
    const err = new Error(sec.reason);
    err.code = sec.code;
    throw err;
  }
  const count = randomBetween(2, 5);
  for (let i = 0; i < count; i++) {
    if (Date.now() >= breakUntilMs || p.stopRequested || !p.state.autoRunning || isShuttingDown) break;
    p.currentTaskLabel = `Break IG ${formatRemainingMin(breakUntilMs - Date.now())} (Reels ${i + 1}/${count})`;
    await interruptibleSleep(p, randomBetween(8000, 20000));
    if (Date.now() >= breakUntilMs || p.stopRequested || !p.state.autoRunning || isShuttingDown) break;
    if (Math.random() < 0.7) {
      await page.keyboard.press('ArrowDown').catch(() => {});
    } else {
      await page.mouse.wheel(0, randomBetween(650, 950)).catch(() => {});
    }
    await sleep(randomBetween(900, 1800));
  }
}

async function browseExploreBriefly(p, page, breakUntilMs) {
  log('Break IG: membuka Explore...', p.name);
  await page.goto('https://www.instagram.com/explore/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(randomBetween(2500, 4200));
  const sec = await detectInstagramSecurityState(page);
  if (sec.blocked) {
    const err = new Error(sec.reason);
    err.code = sec.code;
    throw err;
  }
  const scrolls = randomBetween(2, 4);
  for (let i = 0; i < scrolls; i++) {
    if (Date.now() >= breakUntilMs || p.stopRequested || !p.state.autoRunning || isShuttingDown) break;
    p.currentTaskLabel = `Break IG ${formatRemainingMin(breakUntilMs - Date.now())} (Explore)`;
    await page.mouse.wheel(0, randomBetween(300, 680)).catch(() => {});
    await interruptibleSleep(p, randomBetween(3000, 6500));
  }
  // Occasionally open a random post/reel preview to mimic human curiosity
  if (Date.now() < breakUntilMs && !p.stopRequested && Math.random() < 0.6) {
    const posts = page.locator('a[href*="/p/"], a[href*="/reel/"]');
    const cnt = await posts.count().catch(() => 0);
    if (cnt > 0) {
      const idx = randomBetween(0, Math.min(cnt - 1, 8));
      await posts.nth(idx).click({ timeout: 5000 }).catch(() => {});
      await interruptibleSleep(p, randomBetween(5000, 12000));
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
}

async function runHumanBreakSession(p, cookies, waitSec, reason = 'HOURLY_LIMIT') {
  const bufferedSec = Math.max(60, Math.ceil(waitSec) + randomBetween(10, 25));
  const breakUntilMs = Date.now() + bufferedSec * 1000;
  const resumeClock = new Date(breakUntilMs).toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour12: false,
  });

  log(`Masuk mode BREAK (${reason}) selama ${(bufferedSec / 60).toFixed(1)} menit (selesai ~${resumeClock} WIB). IG tetap aktif!`, p.name);
  await notify(
    `☕ [${p.name}] Break PR.Social (${reason}): ${(bufferedSec / 60).toFixed(1)} menit.\nLanjut otomatis ~${resumeClock} WIB.\nSelama menunggu, sesi IG tetap aktif & santai scroll Reels, Beranda, dan Explore.`
  );

  try {
    const page = await getOrCreateProfilePage(p, cookies);

    while (Date.now() < breakUntilMs && !p.stopRequested && p.state.autoRunning && !isShuttingDown) {
      const remainingMs = breakUntilMs - Date.now();
      const pick = Math.random();

      try {
        if (pick < 0.45) {
          await browseReelsBriefly(p, page, breakUntilMs);
        } else if (pick < 0.78) {
          p.currentTaskLabel = `Break IG ${formatRemainingMin(remainingMs)} (Beranda)`;
          await warmUpHomeFeed(p, page, 'break santai');
        } else {
          await browseExploreBriefly(p, page, breakUntilMs);
        }
      } catch (err) {
        if (/IG_CHALLENGE_REQUIRED|IG_LOGIN_REQUIRED/i.test(err.code || '')) {
          const shot = await captureSafeScreenshot(page);
          p.state.autoRunning = false;
          saveProfileState(p);
          await closeProfileContext(p);
          await sendPhoto(
            shot,
            `🚨 [${p.name}] BERHENTI AMAN saat Break (${err.code}):\n${err.message}`,
            true
          );
          return;
        }
        log(`Aktivitas break dilewati: ${err.message}`, p.name);
      }

      if (Date.now() >= breakUntilMs || p.stopRequested || !p.state.autoRunning || isShuttingDown) break;
      const restMs = Math.min(breakUntilMs - Date.now(), randomBetween(25000, 75000));
      p.currentTaskLabel = `Break IG ${formatRemainingMin(breakUntilMs - Date.now())} (Santai)`;
      await interruptibleSleep(p, restMs);
    }

    if (!p.stopRequested && p.state.autoRunning && !isShuttingDown) {
      log('Waktu break selesai! Kembali memindai tugas Follow...', p.name);
      await notify(`✅ [${p.name}] Waktu break PR.Social selesai! Kembali menjalankan tugas Follow otomatis.`);
    }
  } catch (err) {
    log(`Error sesi break: ${err.message}`, p.name);
    await interruptibleSleep(p, Math.min(60000, Math.max(5000, breakUntilMs - Date.now())));
  }
}

async function executeFollowAction(p, page, order) {
  const targetUrl = normalizeIgTargetUrl(order.target_url, order.target);
  if (!targetUrl) throw new Error('URL target Instagram kosong.');
  if (order.action !== FOLLOW_ONLY_ACTION) {
    throw new Error(`Hanya tugas Follow yang didukung (ditemukan: ${order.action}).`);
  }

  log(`Membuka ${targetUrl}`, p.name);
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
  log(`Respon Follow: "${beforeText}" -> "${afterText}"`, p.name);
}

// =============================================================================
// Profile Registry & Persistence
// =============================================================================

const profiles = new Map();
const startedAt = Date.now();
let lastDigestAt = Date.now();
let isShuttingDown = false;

function defaultProfileState() {
  return {
    autoRunning: AUTO_START_ENV,
    stats: {
      completed: 0,
      failed: 0,
      skipped: 0,
      earnedUsd: 0,
      lastTaskAt: null,
      lastError: null,
    },
  };
}

function loadProfileState(stateFile) {
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const def = defaultProfileState();
      return {
        autoRunning: typeof parsed.autoRunning === 'boolean' ? parsed.autoRunning : def.autoRunning,
        stats: { ...def.stats, ...(parsed.stats || {}) },
      };
    }
  } catch {
    // ignore corrupt state
  }
  return defaultProfileState();
}

function saveProfileState(p) {
  try {
    writeSecureFile(p.stateFile, JSON.stringify(p.state, null, 2));
  } catch {
    // ignore
  }
}

function createProfileRunner(name, opts = {}) {
  const cleanName = sanitizeProfileName(name);
  const dir = opts.dir || path.join(PROFILES_DIR, cleanName);
  const prFile = opts.prFile || path.join(dir, 'cookies-pr.json');
  const igFile = opts.igFile || path.join(dir, 'cookies-instagram.json');
  const proxyFile = opts.proxyFile || path.join(dir, 'proxy.txt');
  const stateFile = opts.stateFile || path.join(dir, 'state.json');

  const runner = {
    name: cleanName,
    dir,
    prFile,
    igFile,
    proxyFile,
    stateFile,
    state: loadProfileState(stateFile),
    context: null,
    page: null,
    dedicatedBrowser: null,
    cookieSignature: '',
    tasksSinceLaunch: 0,
    tasksUntilWarmup: 0,
    currentTaskLabel: 'Idle',
    consecutiveActionBlocked: 0,
    stopRequested: false,
    skippedUntil: new Map(),
    digestCompletedSince: 0,
    loopRunning: false,
  };
  profiles.set(cleanName, runner);
  return runner;
}

function loadAllProfiles() {
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
  const entries = fs.readdirSync(PROFILES_DIR, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const clean = sanitizeProfileName(ent.name);
    if (!clean) continue;
    createProfileRunner(clean);
  }

  // Backward compatibility: auto-migrate/load root cookies as "default" if no profiles yet
  if (profiles.size === 0) {
    const defDir = path.join(PROFILES_DIR, 'default');
    fs.mkdirSync(defDir, { recursive: true });
    if (fs.existsSync(LEGACY_PR_FILE)) {
      writeSecureFile(path.join(defDir, 'cookies-pr.json'), readTrimmedFile(LEGACY_PR_FILE));
    }
    if (fs.existsSync(LEGACY_IG_FILE)) {
      writeSecureFile(path.join(defDir, 'cookies-instagram.json'), readTrimmedFile(LEGACY_IG_FILE));
    }
    if (fs.existsSync(LEGACY_STATE_FILE)) {
      try {
        const old = JSON.parse(fs.readFileSync(LEGACY_STATE_FILE, 'utf8'));
        writeSecureFile(
          path.join(defDir, 'state.json'),
          JSON.stringify(
            {
              autoRunning: typeof old.autoRunning === 'boolean' ? old.autoRunning : AUTO_START_ENV,
              stats: old.stats || defaultProfileState().stats,
            },
            null,
            2
          )
        );
      } catch {
        // ignore
      }
    }
    createProfileRunner('default');
  }
}

function ensureProfileLoop(p) {
  if (p.loopRunning) return;
  p.loopRunning = true;
  void runProfileLoop(p).finally(() => {
    p.loopRunning = false;
  });
}

// =============================================================================
// Per-Profile Concurrent Worker Loop
// =============================================================================

async function runProfileLoop(p) {
  log('Worker profil aktif (siap jalan paralel).', p.name);
  // Stagger startup slightly so simultaneous profiles don't hit API at the exact same millisecond
  await sleep(randomBetween(500, 2500));

  while (!isShuttingDown && profiles.has(p.name)) {
    if (!p.state.autoRunning) {
      p.currentTaskLabel = 'Dijeda';
      await sleep(2000);
      continue;
    }

    const cookies = loadProfileCookies(p);
    if (!cookies.prHeader || cookies.igList.length === 0) {
      p.currentTaskLabel = 'Menunggu cookies';
      p.state.stats.lastError = 'cookies-pr.json / cookies-instagram.json belum diisi';
      await sleep(15000);
      continue;
    }

    p.stopRequested = false;
    let taskSucceeded = false;

    try {
      p.currentTaskLabel = 'Scan antrean Follow...';
      const queue = await fetchFollowTasks(cookies.prHeader);

      if (queue.breakInfo?.isBreak && queue.breakInfo.waitSec >= 60) {
        await runHumanBreakSession(p, cookies, queue.breakInfo.waitSec, queue.breakInfo.label);
        continue;
      }

      if (queue.active && queue.active.platform !== 'instagram') {
        const msg = `Ada tugas aktif non-Instagram (#${queue.active.order_id} ${queue.active.platform}). Selesaikan manual dulu.`;
        log(msg, p.name);
        p.state.autoRunning = false;
        saveProfileState(p);
        await notify(`[${p.name}] PERINGATAN:\n${msg}`, true);
        continue;
      }

      let currentOrder = null;

      if (queue.active && isFollowTask(queue.active)) {
        log(`Melanjutkan tugas aktif Follow #${queue.active.order_id}`, p.name);
        currentOrder = {
          ...queue.active,
          reward: Number(queue.active.reward || 0),
          submit_after_sec: 5,
        };
      } else {
        const now = Date.now();
        const candidates = queue.tasks
          .filter((t) => now >= (p.skippedUntil.get(t.id) || 0))
          .sort((a, b) => Number(b.left || 0) - Number(a.left || 0));

        if (candidates.length === 0) {
          p.currentTaskLabel = `Standby (${globalState.delaySec}d)`;
          await sleep(globalState.delaySec * 1000);
          continue;
        }

        const loginInfo = await verifyLogins(cookies);
        const socialAccountId = loginInfo.igSocialAccount?.id;

        let didBreak = false;
        for (const next of candidates.slice(0, 10)) {
          if (p.stopRequested || isShuttingDown) break;
          log(`Mengambil Follow #${next.id} sisa=${next.left} reward=$${next.reward}`, p.name);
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
            };
            break;
          }

          const code = startRes.data?.code || '';
          log(`Gagal start #${next.id}: ${code || startRes.status} ${startRes.data?.error || ''}`, p.name);

          const startBreak = parseBreakInfo(startRes.data, startRes.rawText);
          if (startBreak.isBreak) {
            didBreak = true;
            await runHumanBreakSession(p, cookies, startBreak.waitSec, startBreak.label);
            break;
          }

          if (code === 'COOLDOWN') {
            const waitSec = Math.max(3, Number(startRes.data?.wait_sec || queue.cooldownSec || 5) + 1);
            p.currentTaskLabel = `Cooldown (${waitSec}d)`;
            await sleep(waitSec * 1000);
            continue;
          }
          if (code === 'DAILY_LIMIT') {
            p.state.autoRunning = false;
            saveProfileState(p);
            await closeProfileContext(p);
            await notify(`[${p.name}] Batas harian PR.Social tercapai. Profil dijeda otomatis.`, true);
            break;
          }
          if (RETRYABLE_START_CODES.has(code)) {
            p.skippedUntil.set(next.id, Date.now() + 2 * 60 * 1000);
            p.state.stats.skipped += 1;
            continue;
          }
          p.skippedUntil.set(next.id, Date.now() + 60 * 1000);
        }

        if (!currentOrder) {
          if (!didBreak && p.state.autoRunning) {
            p.currentTaskLabel = `Menunggu tugas (${globalState.delaySec}d)`;
            await sleep(globalState.delaySec * 1000);
          }
          continue;
        }
      }

      p.currentTaskLabel = `Follow #${currentOrder.order_id}`;
      try {
        const page = await getOrCreateProfilePage(p, cookies);

        if (globalState.warmupEnabled && p.tasksUntilWarmup <= 0) {
          const reason = p.tasksSinceLaunch === 0 ? 'awal sesi' : 'sela tugas';
          await warmUpHomeFeed(p, page, reason);
          p.tasksUntilWarmup = nextWarmupInterval();
          p.currentTaskLabel = `Follow #${currentOrder.order_id}`;
        }

        await executeFollowAction(p, page, currentOrder);
        p.tasksSinceLaunch += 1;
        if (p.tasksUntilWarmup > 0) p.tasksUntilWarmup -= 1;

        let waitMs = Math.max(3000, (currentOrder.submit_after_sec || 5) * 1000);
        if (currentOrder.send_after) {
          const rem = Date.parse(currentOrder.send_after) - Date.now() + 1200;
          if (rem > waitMs) waitMs = rem;
        }
        await sleep(Math.min(waitMs, 25000));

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
            log(`Sukses #${currentOrder.order_id}: ${lastData.approved ? 'APPROVED' : 'QUEUED'}`, p.name);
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
        p.consecutiveActionBlocked = 0;
        p.state.stats.completed += 1;
        p.digestCompletedSince += 1;
        p.state.stats.earnedUsd += Number(currentOrder.reward || 0);
        p.state.stats.lastTaskAt = `${nowTimeStr()} (#${currentOrder.order_id})`;
        p.state.stats.lastError = null;
        saveProfileState(p);

        if (globalState.notifyEachTask) {
          await notify(
            `✅ [${p.name}] #${currentOrder.order_id} Follow +$${Number(currentOrder.reward || 0).toFixed(4)} | Total: ${p.state.stats.completed} ($${p.state.stats.earnedUsd.toFixed(4)})`
          );
        }
      } catch (taskErr) {
        const errCode = taskErr.code || '';
        const errMsg = taskErr.message || String(taskErr);
        log(`Gagal #${currentOrder.order_id}: ${errCode ? `${errCode} - ` : ''}${errMsg}`, p.name);
        p.state.stats.failed += 1;
        p.state.stats.lastError = errMsg.slice(0, 180);
        saveProfileState(p);
        p.skippedUntil.set(currentOrder.order_id, Date.now() + 5 * 60 * 1000);

        const errorShot = await captureSafeScreenshot(p.page);
        await cancelOrder(cookies.prHeader, currentOrder.order_id);

        if (errCode === 'IG_ACTION_BLOCKED') {
          p.consecutiveActionBlocked += 1;
          await closeProfileContext(p);
          if (p.consecutiveActionBlocked >= MAX_CONSECUTIVE_ACTION_BLOCKED) {
            p.state.autoRunning = false;
            saveProfileState(p);
            await sendPhoto(
              errorShot,
              `🚨 [${p.name}] BERHENTI AMAN: IG_ACTION_BLOCKED ${p.consecutiveActionBlocked}x berturut-turut (#${currentOrder.order_id})\n${errMsg}\n\nCek akun IG lalu kirim /run ${p.name} jika sudah aman.`,
              true
            );
          } else {
            log(`IG_ACTION_BLOCKED (${p.consecutiveActionBlocked}/${MAX_CONSECUTIVE_ACTION_BLOCKED}) pada #${currentOrder.order_id}, lanjut cari tugas lain...`, p.name);
            await sendPhoto(
              errorShot,
              `⚠️ [${p.name}] IG_ACTION_BLOCKED (${p.consecutiveActionBlocked}/${MAX_CONSECUTIVE_ACTION_BLOCKED}) pada #${currentOrder.order_id}\n${errMsg}\nTugas dibatalkan, lanjut cari tugas lain...`
            );
          }
        } else if (/IG_CHALLENGE_REQUIRED|IG_LOGIN_REQUIRED/i.test(errCode)) {
          p.state.autoRunning = false;
          saveProfileState(p);
          await closeProfileContext(p);
          await sendPhoto(
            errorShot,
            `🚨 [${p.name}] BERHENTI AMAN (${errCode}) pada #${currentOrder.order_id}\n${errMsg}\n\nCek akun IG lalu kirim /run ${p.name} jika sudah aman.`,
            true
          );
        } else {
          if (errorShot) {
            await sendPhoto(
              errorShot,
              `⚠️ [${p.name}] Error tugas #${currentOrder.order_id}${errCode ? ` (${errCode})` : ''}\n${errMsg}`
            );
          }
          if (/target page, context or browser has been closed|browser has been closed/i.test(errMsg)) {
            await closeProfileContext(p);
          }
        }
      }
    } catch (loopErr) {
      const errCode = loopErr.code || '';
      const errMsg = loopErr.message || String(loopErr);
      log(`Loop error: ${errMsg}`, p.name);
      p.state.stats.lastError = errMsg.slice(0, 180);
      saveProfileState(p);
      if (errCode === 'PR_LOGIN_REQUIRED') {
        p.state.autoRunning = false;
        saveProfileState(p);
        await closeProfileContext(p);
        await notify(`🚨 [${p.name}] Cookie PR.Social kedaluwarsa! Kirim /setpr ${p.name} lalu /run ${p.name}.`, true);
      } else {
        await sleep(10000);
      }
    }

    // Custom delay ONLY runs after a successful task; failures skip immediately
    if (taskSucceeded && p.state.autoRunning && !isShuttingDown) {
      const waitMs = globalState.delaySec * 1000 + randomBetween(500, 3000);
      p.currentTaskLabel = `Jeda ${(waitMs / 1000).toFixed(1)}d`;
      log(`Jeda aman ${(waitMs / 1000).toFixed(1)} detik...`, p.name);
      await sleep(waitMs);
    }
  }
}

// Hourly digest watcher across all profiles
setInterval(() => {
  if (Date.now() - lastDigestAt < 60 * 60 * 1000) return;
  const totalDelta = Array.from(profiles.values()).reduce((sum, p) => sum + p.digestCompletedSince, 0);
  if (totalDelta > 0) {
    void notify(buildStatusMessage(`RINGKASAN 1 JAM (+${totalDelta} follow sukses)`));
  }
  for (const p of profiles.values()) p.digestCompletedSince = 0;
  lastDigestAt = Date.now();
}, 60 * 1000).unref();

// =============================================================================
// Telegram UI & Bot Polling
// =============================================================================

let tgOffset = 0;
let awaitingInput = null; // { type: 'pr' | 'ig', profile: string } | null

function getTotals() {
  let completed = 0;
  let failed = 0;
  let skipped = 0;
  let earned = 0;
  let running = 0;
  for (const p of profiles.values()) {
    completed += p.state.stats.completed;
    failed += p.state.stats.failed;
    skipped += p.state.stats.skipped;
    earned += p.state.stats.earnedUsd;
    if (p.state.autoRunning) running += 1;
  }
  return { completed, failed, skipped, earned, running, total: profiles.size };
}

function buildStatusMessage(extraHeader = '') {
  const mem = process.memoryUsage();
  const totalRam = os.totalmem();
  const freeRam = os.freemem();
  const usedRam = totalRam - freeRam;
  const t = getTotals();

  const lines = [];
  if (extraHeader) lines.push(extraHeader, '');
  lines.push(
    `Mode: Multi-Profil Paralel (Follow saja)`,
    `Profil Aktif: ${t.running}/${t.total} | Uptime: ${formatUptime((Date.now() - startedAt) / 1000)}`,
    `RAM Node: ${formatMemoryMb(mem.rss)} | VPS: ${formatMemoryMb(usedRam)} / ${formatMemoryMb(totalRam)}`,
    `Jeda Sukses: ${globalState.delaySec}d (+0.5–3d acak) | Warm-Up: ${globalState.warmupEnabled ? 'ON' : 'OFF'} | Notif: ${globalState.notifyEachTask ? 'ON' : 'OFF'}`,
    `Total: ✅ ${t.completed} | ❌ ${t.failed} | ⏭ ${t.skipped} | $${t.earned.toFixed(4)}`,
    ''
  );

  for (const p of profiles.values()) {
    const icon = p.state.autoRunning ? '🟢' : '⏸';
    const px = maskProxy(readTrimmedFile(p.proxyFile));
    const pxShort = px === 'Direct (IP VPS)' ? 'Direct' : 'Proxy';
    lines.push(
      `${icon} ${p.name} [${pxShort}] — ${p.currentTaskLabel} | ✅${p.state.stats.completed} $${p.state.stats.earnedUsd.toFixed(4)}`
    );
  }
  return lines.join('\n');
}

function getMainKeyboard() {
  const t = getTotals();
  return {
    inline_keyboard: [
      [
        { text: t.running < t.total ? '▶️ Start Semua' : '⏸ Pause Semua', callback_data: t.running < t.total ? 'cmd:runall' : 'cmd:stopall' },
        { text: '📊 Status', callback_data: 'cmd:status' },
      ],
      [
        { text: `👥 Profil (${t.total})`, callback_data: 'cmd:profiles' },
        { text: '💰 Cek Saldo', callback_data: 'cmd:balanceall' },
      ],
      [
        { text: `🔔 Notif: ${globalState.notifyEachTask ? 'ON' : 'OFF'}`, callback_data: 'toggle:notify' },
        { text: `🌀 Warm-Up: ${globalState.warmupEnabled ? 'ON' : 'OFF'}`, callback_data: 'toggle:warmup' },
      ],
      [
        { text: '📝 Log Terakhir', callback_data: 'cmd:log' },
        { text: '♻️ Restart Browser', callback_data: 'cmd:recycle' },
      ],
    ],
  };
}

function getProfilesKeyboard() {
  const rows = [];
  for (const p of profiles.values()) {
    rows.push([
      {
        text: `${p.state.autoRunning ? '⏸' : '▶️'} ${p.name}`,
        callback_data: p.state.autoRunning ? `pstop:${p.name}` : `prun:${p.name}`,
      },
      { text: '📸', callback_data: `pscreen:${p.name}` },
      { text: '💰', callback_data: `pbal:${p.name}` },
    ]);
  }
  rows.push([{ text: '⬅️ Kembali ke Menu', callback_data: 'cmd:status' }]);
  return { inline_keyboard: rows };
}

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

async function notify(text, withMenu = false, customMarkup = null) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const payload = {
    chat_id: TELEGRAM_CHAT_ID,
    text: String(text).slice(0, 3900),
  };
  if (customMarkup) payload.reply_markup = customMarkup;
  else if (withMenu) payload.reply_markup = getMainKeyboard();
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
    form.append('photo', new Blob([new Uint8Array(jpegBuffer)], { type: 'image/jpeg' }), 'screen.jpg');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`, {
        method: 'POST',
        body: form,
        signal: controller.signal,
      });
      if (!res.ok) await notify(caption, withMenu);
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

async function sendProfileBalance(p) {
  const cookies = loadProfileCookies(p);
  const check = await verifyLogins(cookies);
  let taskCountText = '-';
  if (check.prOk) {
    try {
      const q = await fetchFollowTasks(cookies.prHeader);
      taskCountText = String(q.tasks.length);
    } catch {
      taskCountText = 'error';
    }
  }
  const lines = [
    `[${p.name}] CEK AKUN & SALDO`,
    `PR.Social: ${check.prOk ? `OK (@${check.prUser})` : 'GAGAL'}`,
    `Saldo: ${check.prBalance != null ? `$${check.prBalance}` : '-'}`,
    `Instagram: ${check.igOk ? `OK (@${check.igUsername})` : 'GAGAL'}`,
    `Match: ${check.accountsMatch ? 'COCOK' : 'BELUM COCOK'} | Antrean Follow: ${taskCountText}`,
    `Jaringan: ${maskProxy(cookies.proxyRaw)}`,
  ];
  if (check.errors.length > 0) {
    lines.push(`Catatan: ${check.errors.join(' | ')}`);
  }
  return lines.join('\n');
}

function getProfileOrFirst(name) {
  if (name) return profiles.get(sanitizeProfileName(name)) || null;
  return profiles.get('default') || Array.from(profiles.values())[0] || null;
}

async function handleAction(actionKey, chatId) {
  if (String(chatId) !== TELEGRAM_CHAT_ID) return;

  if (actionKey === 'cmd:runall') {
    for (const p of profiles.values()) {
      p.state.autoRunning = true;
      p.stopRequested = false;
      p.consecutiveActionBlocked = 0;
      saveProfileState(p);
      ensureProfileLoop(p);
    }
    await notify(`Semua profil (${profiles.size}) DIAKTIFKAN secara paralel.`, true);
    return;
  }

  if (actionKey === 'cmd:stopall') {
    for (const p of profiles.values()) {
      p.state.autoRunning = false;
      p.stopRequested = true;
      p.currentTaskLabel = 'Dijeda';
      saveProfileState(p);
    }
    await closeAllBrowsers();
    await notify('Semua profil DIJEDA & browser ditutup untuk hemat RAM.', true);
    return;
  }

  if (actionKey === 'cmd:status') {
    await notify(buildStatusMessage('STATUS BOT MULTI-PROFIL'), true);
    return;
  }

  if (actionKey === 'cmd:profiles') {
    const lines = ['DAFTAR PROFIL BROWSER:'];
    for (const p of profiles.values()) {
      const c = loadProfileCookies(p);
      const ready = c.prHeader && c.igList.length > 0 ? 'Cookie OK' : 'Cookie Belum';
      lines.push(`- ${p.name}: ${p.state.autoRunning ? 'AKTIF' : 'JEDA'} | ${ready} | ${maskProxy(c.proxyRaw)}`);
    }
    lines.push('', 'Tambah profil: /addprofile akun2');
    await notify(lines.join('\n'), false, getProfilesKeyboard());
    return;
  }

  if (actionKey === 'cmd:balanceall') {
    const blocks = [];
    for (const p of profiles.values()) {
      blocks.push(await sendProfileBalance(p));
    }
    await notify(blocks.join('\n\n') || 'Belum ada profil.', true);
    return;
  }

  if (actionKey === 'cmd:log') {
    await notify(`LOG TERAKHIR:\n\n${recentLogs.slice(-18).join('\n') || 'Belum ada log.'}`, true);
    return;
  }

  if (actionKey === 'cmd:recycle') {
    await closeAllBrowsers();
    await notify('Semua browser di-restart untuk membebaskan RAM.', true);
    return;
  }

  if (actionKey === 'toggle:notify') {
    globalState.notifyEachTask = !globalState.notifyEachTask;
    saveGlobalState();
    await notify(`Notifikasi tiap tugas: ${globalState.notifyEachTask ? 'ON' : 'OFF'}`, true);
    return;
  }

  if (actionKey === 'toggle:warmup') {
    globalState.warmupEnabled = !globalState.warmupEnabled;
    saveGlobalState();
    await notify(`Warm-up scroll beranda: ${globalState.warmupEnabled ? 'ON' : 'OFF'}`, true);
    return;
  }

  const [prefix, pName] = actionKey.split(':');
  const p = profiles.get(pName);
  if (!p) return;

  if (prefix === 'prun') {
    p.state.autoRunning = true;
    p.stopRequested = false;
    p.consecutiveActionBlocked = 0;
    saveProfileState(p);
    ensureProfileLoop(p);
    await notify(`▶️ Profil "${p.name}" DIAKTIFKAN.`, false, getProfilesKeyboard());
  } else if (prefix === 'pstop') {
    p.state.autoRunning = false;
    p.stopRequested = true;
    p.currentTaskLabel = 'Dijeda';
    saveProfileState(p);
    await closeProfileContext(p);
    await notify(`⏸ Profil "${p.name}" DIJEDA & konteks browser ditutup.`, false, getProfilesKeyboard());
  } else if (prefix === 'pscreen') {
    const shot = await captureSafeScreenshot(p.page);
    if (!shot) await notify(`[${p.name}] Tidak ada layar aktif untuk di-screenshot.`);
    else await sendPhoto(shot, `Screenshot [${p.name}] (${nowTimeStr()})`);
  } else if (prefix === 'pbal') {
    await notify(await sendProfileBalance(p), false, getProfilesKeyboard());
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
  if (String(chatId) !== TELEGRAM_CHAT_ID) return;

  // Handle cookie file upload (.json)
  if (msg.document) {
    try {
      const content = await downloadTelegramFile(msg.document.file_id);
      if (awaitingInput) {
        const p = profiles.get(awaitingInput.profile);
        if (p) {
          const target = awaitingInput.type === 'pr' ? p.prFile : p.igFile;
          writeSecureFile(target, content.trim());
          if (awaitingInput.type === 'ig') await closeProfileContext(p);
          const lbl = awaitingInput.type === 'pr' ? 'PR.Social' : 'Instagram';
          awaitingInput = null;
          await notify(`Cookies ${lbl} untuk profil "${p.name}" tersimpan! Jalankan /check ${p.name}`, true);
          return;
        }
      }
      const def = getProfileOrFirst();
      const fname = String(msg.document.file_name || '').toLowerCase();
      if (def && fname.includes('pr')) {
        writeSecureFile(def.prFile, content.trim());
        await notify(`cookies-pr.json tersimpan ke profil "${def.name}".`, true);
      } else if (def && (fname.includes('ig') || fname.includes('instagram'))) {
        writeSecureFile(def.igFile, content.trim());
        await closeProfileContext(def);
        await notify(`cookies-instagram.json tersimpan ke profil "${def.name}".`, true);
      } else {
        await notify('Kirim /setpr <nama> atau /setig <nama> dulu sebelum mengirim file cookie.');
      }
    } catch (err) {
      await notify(`Gagal menyimpan file cookie: ${err.message}`);
    }
    return;
  }

  const text = String(msg.text || '').trim();
  if (!text) return;

  // Handle pasted cookie JSON
  if (awaitingInput && !text.startsWith('/')) {
    const p = profiles.get(awaitingInput.profile);
    if (!p) {
      awaitingInput = null;
      await notify('Profil tidak ditemukan.');
      return;
    }
    try {
      parseCookieHeader(text, awaitingInput.type === 'pr' ? ['pr.social'] : ['instagram.com']);
      const target = awaitingInput.type === 'pr' ? p.prFile : p.igFile;
      writeSecureFile(target, text);
      if (awaitingInput.type === 'ig') await closeProfileContext(p);
      const lbl = awaitingInput.type === 'pr' ? 'PR.Social' : 'Instagram';
      awaitingInput = null;
      log(`Cookies ${lbl} diperbarui via Telegram.`, p.name);
      await notify(`Cookies ${lbl} profil "${p.name}" berhasil disimpan! Cek: /check ${p.name}`, true);
    } catch (err) {
      await notify(`Format cookie tidak valid: ${err.message}. Coba lagi atau /cancel.`);
    }
    return;
  }

  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase().split('@')[0];

  switch (cmd) {
    case '/start':
    case '/menu':
    case '/status':
      await handleAction('cmd:status', chatId);
      break;
    case '/profiles':
    case '/akun':
      await handleAction('cmd:profiles', chatId);
      break;
    case '/addprofile':
    case '/addakun': {
      const name = sanitizeProfileName(args[0]);
      if (!name) {
        await notify('Gunakan: /addprofile akun2 (huruf kecil/angka/_/-)');
        break;
      }
      if (profiles.has(name)) {
        await notify(`Profil "${name}" sudah ada.`);
        break;
      }
      const p = createProfileRunner(name);
      p.state.autoRunning = false;
      saveProfileState(p);
      ensureProfileLoop(p);
      await notify(
        [
          `Profil browser baru "${name}" berhasil dibuat!`,
          `Langkah selanjutnya:`,
          `1. /setpr ${name}`,
          `2. /setig ${name}`,
          `3. (Opsional) /setproxy ${name} http://user:pass@ip:port`,
          `4. /run ${name}`,
        ].join('\n'),
        false,
        getProfilesKeyboard()
      );
      break;
    }
    case '/delprofile':
    case '/delakun': {
      const name = sanitizeProfileName(args[0]);
      const p = profiles.get(name);
      if (!p) {
        await notify(`Profil "${args[0] || ''}" tidak ditemukan.`);
        break;
      }
      if (p.state.autoRunning) {
        await notify(`Hentikan dulu dengan /stop ${name} sebelum menghapus.`);
        break;
      }
      await closeProfileContext(p);
      profiles.delete(name);
      try {
        fs.rmSync(p.dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      await notify(`Profil "${name}" dihapus.`, true);
      break;
    }
    case '/run': {
      if (!args[0]) {
        await handleAction('cmd:runall', chatId);
        break;
      }
      const p = profiles.get(sanitizeProfileName(args[0]));
      if (!p) {
        await notify(`Profil "${args[0]}" tidak ditemukan. Cek /profiles.`);
        break;
      }
      await handleAction(`prun:${p.name}`, chatId);
      break;
    }
    case '/stop':
    case '/pause': {
      if (!args[0]) {
        await handleAction('cmd:stopall', chatId);
        break;
      }
      const p = profiles.get(sanitizeProfileName(args[0]));
      if (!p) {
        await notify(`Profil "${args[0]}" tidak ditemukan. Cek /profiles.`);
        break;
      }
      await handleAction(`pstop:${p.name}`, chatId);
      break;
    }
    case '/setpr':
    case '/setig': {
      const p = getProfileOrFirst(args[0]);
      if (!p) {
        await notify(`Profil "${args[0] || ''}" tidak ditemukan. Buat dulu dengan /addprofile nama`);
        break;
      }
      awaitingInput = { type: cmd === '/setpr' ? 'pr' : 'ig', profile: p.name };
      await notify(
        `Kirim JSON array atau file cookies-${awaitingInput.type === 'pr' ? 'pr' : 'instagram'}.json untuk profil "${p.name}" sekarang (atau /cancel).`
      );
      break;
    }
    case '/setproxy': {
      const name = sanitizeProfileName(args[0]);
      const val = (args[1] || '').trim();
      const p = profiles.get(name);
      if (!p || !val) {
        await notify('Gunakan: /setproxy <nama> http://user:pass@ip:port  atau  /setproxy <nama> off');
        break;
      }
      if (val.toLowerCase() === 'off' || val.toLowerCase() === 'direct') {
        if (fs.existsSync(p.proxyFile)) fs.unlinkSync(p.proxyFile);
        await closeProfileContext(p);
        await notify(`Proxy profil "${p.name}" dimatikan (Direct IP VPS).`, true);
      } else {
        const parsed = parseProxyUrl(val);
        if (!parsed) {
          await notify('Format proxy tidak valid. Contoh: http://user:pass@ip:port atau socks5://ip:port');
          break;
        }
        writeSecureFile(p.proxyFile, val);
        await closeProfileContext(p);
        await notify(`Proxy profil "${p.name}" diset ke ${parsed.server}.`, true);
      }
      break;
    }
    case '/balance':
    case '/check': {
      if (!args[0]) {
        await handleAction('cmd:balanceall', chatId);
        break;
      }
      const p = profiles.get(sanitizeProfileName(args[0]));
      if (!p) {
        await notify(`Profil "${args[0]}" tidak ditemukan.`);
        break;
      }
      await notify(await sendProfileBalance(p), true);
      break;
    }
    case '/screen':
    case '/screenshot': {
      const p = args[0]
        ? profiles.get(sanitizeProfileName(args[0]))
        : Array.from(profiles.values()).find((x) => x.page && !x.page.isClosed()) || getProfileOrFirst();
      if (!p) {
        await notify('Profil tidak ditemukan.');
        break;
      }
      await handleAction(`pscreen:${p.name}`, chatId);
      break;
    }
    case '/log':
    case '/logs':
      await handleAction('cmd:log', chatId);
      break;
    case '/recycle':
      await handleAction('cmd:recycle', chatId);
      break;
    case '/delay': {
      if (!args[0] || !Number.isFinite(Number(args[0]))) {
        await notify(`Jeda saat ini: ${globalState.delaySec} detik. Gunakan: /delay 8 (5-30 detik).`);
        break;
      }
      globalState.delaySec = clampDelay(Number(args[0]));
      saveGlobalState();
      await notify(`Jeda sukses semua profil diubah ke ${globalState.delaySec} detik (+0.5–3d acak).`);
      break;
    }
    case '/notify': {
      const v = (args[0] || '').toLowerCase();
      if (v === 'on' || v === 'off') {
        globalState.notifyEachTask = v === 'on';
        saveGlobalState();
      }
      await notify(`Notifikasi tiap tugas: ${globalState.notifyEachTask ? 'ON' : 'OFF'}`);
      break;
    }
    case '/warmup': {
      const v = (args[0] || '').toLowerCase();
      if (v === 'on' || v === 'off') {
        globalState.warmupEnabled = v === 'on';
        saveGlobalState();
      }
      await notify(`Warm-up beranda Instagram: ${globalState.warmupEnabled ? 'ON' : 'OFF'}`);
      break;
    }
    case '/cancel':
      awaitingInput = null;
      await notify('Dibatalkan.', true);
      break;
    case '/help':
      await notify(
        [
          'PERINTAH MULTI-PROFIL:',
          '/menu - Status & tombol kontrol',
          '/profiles - Daftar & tombol tiap profil',
          '/addprofile akun2 - Buat profil browser baru',
          '/delprofile akun2 - Hapus profil',
          '/setpr akun2 - Set cookies PR.Social profil',
          '/setig akun2 - Set cookies IG profil',
          '/setproxy akun2 http://user:pass@ip:port',
          '/run [nama] - Mulai 1 / semua profil paralel',
          '/stop [nama] - Jeda 1 / semua profil',
          '/check [nama] - Cek saldo & login',
          '/screen [nama] - Screenshot layar IG',
          '/delay 8 - Jeda sukses (5-30d)',
          '/warmup on|off - Scroll beranda acak',
          '/notify on|off - Notif setiap tugas',
          '/log - Log aktivitas terakhir',
          '/recycle - Restart semua browser',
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
  log('Telegram polling aktif (multi-profil, khusus CHAT_ID terdaftar).');
  while (!isShuttingDown) {
    try {
      const res = await tgCall('getUpdates', {
        offset: tgOffset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query'],
      });
      if (res?.ok && Array.isArray(res.result)) {
        for (const upd of res.result) {
          tgOffset = Math.max(tgOffset, upd.update_id + 1);
          await handleTelegramUpdate(upd).catch((err) => log(`TG error: ${err.message}`));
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
// Graceful Shutdown & Main Entry
// =============================================================================

async function shutdown(signal) {
  isShuttingDown = true;
  log(`Menerima ${signal}, menyimpan state & menutup semua profil browser...`);
  for (const p of profiles.values()) {
    p.stopRequested = true;
    saveProfileState(p);
  }
  saveGlobalState();
  await closeAllBrowsers();
  await notify(`Bot VPS multi-profil dimatikan sementara (${signal}).`, false);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

async function main() {
  loadAllProfiles();
  log(`Memulai Multi-Profil Bot (${profiles.size} profil dimuat)...`);
  await notify(buildStatusMessage('🤖 Bot VPS MULTI-PROFIL AKTIF!'), true);
  for (const p of profiles.values()) {
    ensureProfileLoop(p);
  }
  await pollTelegramForever();
}

main().catch(async (err) => {
  log(`FATAL: ${err.message}`);
  await closeAllBrowsers();
  await notify(`FATAL ERROR Bot VPS: ${err.message}`);
  process.exit(1);
});
